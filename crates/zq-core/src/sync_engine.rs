use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Mutex};
use walkdir::WalkDir;

pub type SyncEnqueueFn = Arc<dyn Fn(PathBuf, Option<String>, String, String) + Send + Sync>;

use crate::db::{Database, SyncFolderRecord};
use crate::dedup::sha1_file_hex;
use crate::uploader::UploadEngine;

const MEDIA_EXTS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "gif", "heic", "heif", "avif", "dng", "mp4", "mov", "mkv",
    "webm", "avi", "m4v", "3gp",
];

const VIDEO_EXTS: &[&str] = &["mp4", "mov", "mkv", "webm", "avi", "m4v", "3gp"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadQueueItem {
    pub id: String,
    #[serde(default)]
    pub account_email: String,
    pub path: String,
    pub filename: String,
    pub is_video: bool,
    pub size_bytes: u64,
    pub source: String,
    pub album: Option<String>,
    pub folder_id: Option<String>,
    #[serde(default)]
    pub lock_after_upload: bool,
    pub status: String,
    pub progress_pct: u8,
    pub error: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadQueueSnapshot {
    pub status: String,
    pub total: usize,
    pub completed: usize,
    pub skipped: usize,
    pub failed: usize,
    pub current_id: Option<String>,
    pub items: Vec<UploadQueueItem>,
}

impl Default for UploadQueueSnapshot {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            total: 0,
            completed: 0,
            skipped: 0,
            failed: 0,
            current_id: None,
            items: Vec::new(),
        }
    }
}

pub fn is_video_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| VIDEO_EXTS.contains(&e.to_lowercase().as_str()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEvent {
    pub folder_id: String,
    pub path: String,
    pub status: String,
    pub message: String,
}

pub fn is_supported_media(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| MEDIA_EXTS.contains(&e.to_lowercase().as_str()))
}

pub fn is_excluded(path: &Path, exclude_globs: &str) -> bool {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if name.starts_with("~$") || name.ends_with(".part") || name.ends_with(".crdownload") || name.ends_with(".tmp") {
        return true;
    }
    for pat in exclude_globs.split(',').map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()) {
        if name.contains(&pat) {
            return true;
        }
    }
    false
}

/// Checks file size stability across two readings and ensures file is readable (not exclusively locked).
pub async fn wait_until_file_stable(path: &Path, wait_ms: u64) -> bool {
    let Ok(m1) = std::fs::metadata(path) else {
        return false;
    };
    if m1.len() == 0 {
        return false;
    }
    tokio::time::sleep(Duration::from_millis(wait_ms)).await;
    let Ok(m2) = std::fs::metadata(path) else {
        return false;
    };
    if m1.len() != m2.len() {
        return false;
    }
    std::fs::File::open(path).is_ok()
}

pub struct SyncManager {
    watcher: Mutex<Option<RecommendedWatcher>>,
    running: Arc<std::sync::atomic::AtomicBool>,
    watched_paths: Mutex<HashSet<PathBuf>>,
}

impl Default for SyncManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SyncManager {
    pub fn new() -> Self {
        Self {
            watcher: Mutex::new(None),
            running: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            watched_paths: Mutex::new(HashSet::new()),
        }
    }

    pub fn is_running(&self) -> bool {
        self.running.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub async fn start(
        &self,
        db: Database,
        event_tx: tokio::sync::broadcast::Sender<SyncEvent>,
        on_file: SyncEnqueueFn,
    ) -> Result<(), String> {
        if self.is_running() {
            return self.reload_watches(&db).await;
        }

        let (tx, mut rx) = mpsc::channel::<PathBuf>(512);
        let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
            if let Ok(event) = res {
                if matches!(event.kind, EventKind::Create(_) | EventKind::Modify(_)) {
                    for p in event.paths {
                        let _ = tx.try_send(p);
                    }
                }
            }
        })
        .map_err(|e| format!("failed creating fs watcher: {e}"))?;

        let folders = db.list_sync_folders(None).map_err(|e| e.to_string())?;
        let mut set = self.watched_paths.lock().await;
        for f in folders.into_iter().filter(|f| f.enabled) {
            let p = PathBuf::from(&f.folder_path);
            if p.is_dir() {
                let mode = if f.recursive {
                    RecursiveMode::Recursive
                } else {
                    RecursiveMode::NonRecursive
                };
                if watcher.watch(&p, mode).is_ok() {
                    set.insert(p);
                }
            }
        }
        drop(set);

        *self.watcher.lock().await = Some(watcher);
        self.running.store(true, std::sync::atomic::Ordering::Relaxed);

        let running_flag = self.running.clone();
        tokio::spawn(async move {
            let mut recent: HashMap<PathBuf, Instant> = HashMap::new();
            while running_flag.load(std::sync::atomic::Ordering::Relaxed) {
                match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
                    Ok(Some(path)) => {
                        if !path.is_file() || !is_supported_media(&path) {
                            continue;
                        }
                        let now = Instant::now();
                        if recent.len() > 2000 {
                            recent.retain(|_, ts| now.duration_since(*ts) < Duration::from_secs(30));
                        }
                        if let Some(prev) = recent.get(&path) {
                            if now.duration_since(*prev) < Duration::from_secs(10) {
                                continue;
                            }
                        }
                        let folders = db.list_sync_folders(None).unwrap_or_default();
                        let matching: Vec<_> = folders
                            .into_iter()
                            .filter(|f| f.enabled && path.starts_with(Path::new(&f.folder_path)))
                            .collect();
                        if matching.is_empty() {
                            continue;
                        }
                        if !wait_until_file_stable(&path, 1500).await {
                            continue;
                        }
                        recent.insert(path.clone(), Instant::now());
                        for folder in matching {
                            if is_excluded(&path, &folder.exclude_globs) {
                                continue;
                            }
                            let album = if folder.create_album {
                                Path::new(&folder.folder_path)
                                    .file_name()
                                    .map(|n| n.to_string_lossy().to_string())
                            } else {
                                None
                            };
                            on_file(path.clone(), album, folder.id.clone(), folder.account_email.clone());
                            let _ = event_tx.send(SyncEvent {
                                folder_id: folder.id,
                                path: path.to_string_lossy().to_string(),
                                status: "queued".into(),
                                message: "Queued for upload".into(),
                            });
                        }
                    }
                    Ok(None) => break,
                    Err(_) => continue,
                }
            }
        });

        Ok(())
    }

    pub async fn stop(&self) {
        self.running.store(false, std::sync::atomic::Ordering::Relaxed);
        *self.watcher.lock().await = None;
        self.watched_paths.lock().await.clear();
    }

    pub async fn reload_watches(&self, db: &Database) -> Result<(), String> {
        let mut guard = self.watcher.lock().await;
        let Some(ref mut watcher) = *guard else {
            return Ok(());
        };
        let mut watched = self.watched_paths.lock().await;
        for old in watched.drain() {
            let _ = watcher.unwatch(&old);
        }
        let folders = db.list_sync_folders(None).map_err(|e| e.to_string())?;
        for f in folders.into_iter().filter(|f| f.enabled) {
            let p = PathBuf::from(&f.folder_path);
            if p.is_dir() {
                let mode = if f.recursive {
                    RecursiveMode::Recursive
                } else {
                    RecursiveMode::NonRecursive
                };
                if watcher.watch(&p, mode).is_ok() {
                    watched.insert(p);
                }
            }
        }
        Ok(())
    }
}

pub async fn scan_folder_now(
    db: &Database,
    uploader: &dyn UploadEngine,
    folder: &SyncFolderRecord,
    event_tx: &tokio::sync::broadcast::Sender<SyncEvent>,
) -> (usize, usize, usize) {
    let root = Path::new(&folder.folder_path);
    if !root.is_dir() {
        return (0, 0, 0);
    }
    let max_depth = if folder.recursive { usize::MAX } else { 1 };
    let mut uploaded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;

    let candidates: Vec<PathBuf> = WalkDir::new(root)
        .max_depth(max_depth)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
        .map(|e| e.path().to_path_buf())
        .filter(|p| is_supported_media(p) && !is_excluded(p, &folder.exclude_globs))
        .collect();

    // Hash candidate files in parallel on Rayon blocking pool, then batch-upload new files
    // in adaptive batches (up to 48 files / 256 MiB) using the optimal safe upload profile.
    let hashed: Vec<(PathBuf, Option<String>)> = tokio::task::spawn_blocking(move || {
        use rayon::prelude::*;
        candidates
            .into_par_iter()
            .map(|p| {
                let h = sha1_file_hex(&p).ok();
                (p, h)
            })
            .collect()
    })
    .await
    .unwrap_or_default();

    let mut pending: Vec<(PathBuf, String)> = Vec::new();
    for (p, sha_opt) in hashed {
        let Some(sha1) = sha_opt else {
            failed += 1;
            continue;
        };
        if db.has_sha1_for_account(&folder.account_email, &sha1).unwrap_or(false) {
            skipped += 1;
            continue;
        }
        pending.push((p, sha1));
    }

    if pending.is_empty() {
        return (uploaded, skipped, failed);
    }

    let settings = db.get_settings().unwrap_or_default();
    let album = if folder.create_album {
        Path::new(&folder.folder_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
    } else {
        None
    };
    let mut opts = settings.to_upload_options(Some(folder.account_email.clone()), album);
    opts.recursive = false;
    opts.threads = crate::config::OPTIMAL_UPLOAD_THREADS;
    opts.delete_from_host = folder.delete_after_upload;

    let norm_path = |s: &str| -> String { s.trim().replace('\\', "/").to_lowercase() };

    let max_items = crate::config::OPTIMAL_UPLOAD_BATCH_ITEMS;
    let max_bytes = crate::config::OPTIMAL_UPLOAD_BATCH_BYTES;
    let mut batches: Vec<Vec<(PathBuf, String)>> = Vec::new();
    let mut cur_batch: Vec<(PathBuf, String)> = Vec::with_capacity(max_items);
    let mut cur_bytes: i64 = 0;
    for entry in pending {
        let sz = std::fs::metadata(&entry.0).map(|m| m.len() as i64).unwrap_or(0);
        if !cur_batch.is_empty()
            && (cur_batch.len() >= max_items || cur_bytes.saturating_add(sz) > max_bytes)
        {
            batches.push(std::mem::take(&mut cur_batch));
            cur_bytes = 0;
        }
        cur_bytes = cur_bytes.saturating_add(sz);
        cur_batch.push(entry);
    }
    if !cur_batch.is_empty() {
        batches.push(cur_batch);
    }

    for chunk in &batches {
        let paths: Vec<PathBuf> = chunk.iter().map(|(p, _)| p.clone()).collect();
        match uploader.upload_paths(&paths, &opts).await {
            Ok(summary) => {
                let mut by_path: HashMap<String, usize> = HashMap::new();
                for (ri, r) in summary.results.iter().enumerate() {
                    if !r.path.trim().is_empty() {
                        by_path.insert(norm_path(&r.path), ri);
                    }
                }
                for (pos, (path, sha1)) in chunk.iter().enumerate() {
                    let path_str = path.to_string_lossy().to_string();
                    let fname = path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_string();
                    let matched = by_path
                        .get(&norm_path(&path_str))
                        .copied()
                        .or_else(|| (summary.results.len() == chunk.len()).then_some(pos))
                        .and_then(|ri| summary.results.get(ri));
                    if let Some(r) = matched {
                        if r.success {
                            uploaded += 1;
                            let _ = db.insert_sha1(
                                sha1,
                                &folder.account_email,
                                r.media_key.as_deref(),
                                &fname,
                                "autosync",
                            );
                            let _ = db.record_sync_history(
                                &folder.account_email,
                                &folder.id,
                                &path_str,
                                sha1,
                                "uploaded",
                                r.media_key.as_deref(),
                                None,
                            );
                            let _ = event_tx.send(SyncEvent {
                                folder_id: folder.id.clone(),
                                path: path_str,
                                status: "uploaded".into(),
                                message: format!("Uploaded {fname}"),
                            });
                        } else if r.skipped {
                            skipped += 1;
                            let _ = db.insert_sha1(
                                sha1,
                                &folder.account_email,
                                None,
                                &fname,
                                "autosync_skip",
                            );
                            let _ = db.record_sync_history(
                                &folder.account_email,
                                &folder.id,
                                &path_str,
                                sha1,
                                "skipped",
                                None,
                                None,
                            );
                        } else {
                            failed += 1;
                            let err = r.error.clone().unwrap_or_else(|| "upload failed".into());
                            let _ = db.record_sync_history(
                                &folder.account_email,
                                &folder.id,
                                &path_str,
                                sha1,
                                "failed",
                                None,
                                Some(&err),
                            );
                            let _ = event_tx.send(SyncEvent {
                                folder_id: folder.id.clone(),
                                path: path_str,
                                status: "failed".into(),
                                message: err,
                            });
                        }
                    } else if summary.failed == 0 && summary.succeeded >= chunk.len() {
                        uploaded += 1;
                    } else {
                        failed += 1;
                    }
                }
            }
            Err(e) => {
                let err = e.to_string();
                for (path, sha1) in chunk {
                    failed += 1;
                    let path_str = path.to_string_lossy().to_string();
                    let _ = db.record_sync_history(
                        &folder.account_email,
                        &folder.id,
                        &path_str,
                        sha1,
                        "failed",
                        None,
                        Some(&err),
                    );
                    let _ = event_tx.send(SyncEvent {
                        folder_id: folder.id.clone(),
                        path: path_str,
                        status: "failed".into(),
                        message: err.clone(),
                    });
                }
            }
        }
    }
    (uploaded, skipped, failed)
}
