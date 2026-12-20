use reqwest::header::{COOKIE, USER_AGENT};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, Mutex};
use walkdir::WalkDir;

use crate::config::{AppPaths, AppSettings};
use crate::db::Database;
use crate::dedup::sha1_file_hex;
use crate::keyring_store::SecretStore;
use crate::rpc::GooglePhotosRpcClient;
use crate::sync_engine::{
    is_excluded, is_supported_media, is_video_path, SyncEvent, SyncManager, UploadQueueItem,
    UploadQueueSnapshot,
};
use crate::uploader::{GotohpSidecarEngine, UploadEngine};

const THUMB_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppEvent {
    pub kind: String,
    pub payload: serde_json::Value,
}

fn sniff_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        "image/png"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else {
        "application/octet-stream"
    }
}

fn sanitize_thumb_key(key: &str) -> String {
    key.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect()
}

fn recompute_queue_stats(snap: &mut UploadQueueSnapshot) {
    snap.total = snap.items.len();
    snap.completed = snap.items.iter().filter(|i| i.status == "done").count();
    snap.skipped = snap.items.iter().filter(|i| i.status == "skipped").count();
    snap.failed = snap.items.iter().filter(|i| i.status == "failed").count();
}

pub struct AppState {
    pub paths: AppPaths,
    pub db: Database,
    pub secrets: SecretStore,
    pub uploader: Arc<dyn UploadEngine>,
    pub sync_manager: SyncManager,
    pub sync_tx: broadcast::Sender<SyncEvent>,
    pub events_tx: broadcast::Sender<AppEvent>,
    pub reclaim_pause: Arc<AtomicBool>,
    pub reclaim_stop: Arc<AtomicBool>,
    pub queue_pause: Arc<AtomicBool>,
    pub queue_stop: Arc<AtomicBool>,
    queue_running: Arc<AtomicBool>,
    queue_state: std::sync::Mutex<UploadQueueSnapshot>,
    pub web_shutdown: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    http_client: reqwest::Client,
    exiftool_ver_cache: std::sync::Mutex<Option<(String, Option<String>)>>,
}

impl AppState {
    fn build_http_client() -> reqwest::Client {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .user_agent(THUMB_UA)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    }

    pub fn init_default() -> Result<Arc<Self>, Box<dyn std::error::Error + Send + Sync>> {
        let paths = AppPaths::default_os();
        paths.ensure_dirs()?;
        let db = Database::open(&paths.db_path)?;
        let secrets = SecretStore::new(paths.fallback_secrets_path.clone());
        let sidecar = GotohpSidecarEngine::detect(paths.gotohp_config_path.clone())
            .unwrap_or_else(|| {
                GotohpSidecarEngine::new(
                    PathBuf::from("gotohp-cli"),
                    paths.gotohp_config_path.clone(),
                )
            });
        let uploader: Arc<dyn UploadEngine> = Arc::new(sidecar);
        let (sync_tx, _) = broadcast::channel(128);
        let (events_tx, _) = broadcast::channel(256);

        let state = Arc::new(Self {
            paths,
            db,
            secrets,
            uploader,
            sync_manager: SyncManager::new(),
            sync_tx,
            events_tx,
            reclaim_pause: Arc::new(AtomicBool::new(false)),
            reclaim_stop: Arc::new(AtomicBool::new(false)),
            queue_pause: Arc::new(AtomicBool::new(false)),
            queue_stop: Arc::new(AtomicBool::new(false)),
            queue_running: Arc::new(AtomicBool::new(false)),
            queue_state: std::sync::Mutex::new(UploadQueueSnapshot::default()),
            web_shutdown: Mutex::new(None),
            http_client: Self::build_http_client(),
            exiftool_ver_cache: std::sync::Mutex::new(None),
        });
        Ok(state)
    }

    pub fn for_tests(paths: AppPaths, db: Database, uploader: Arc<dyn UploadEngine>) -> Arc<Self> {
        let _ = paths.ensure_dirs();
        let secrets = SecretStore::file_only_for_tests(paths.fallback_secrets_path.clone());
        let (sync_tx, _) = broadcast::channel(64);
        let (events_tx, _) = broadcast::channel(64);
        Arc::new(Self {
            paths,
            db,
            secrets,
            uploader,
            sync_manager: SyncManager::new(),
            sync_tx,
            events_tx,
            reclaim_pause: Arc::new(AtomicBool::new(false)),
            reclaim_stop: Arc::new(AtomicBool::new(false)),
            queue_pause: Arc::new(AtomicBool::new(false)),
            queue_stop: Arc::new(AtomicBool::new(false)),
            queue_running: Arc::new(AtomicBool::new(false)),
            queue_state: std::sync::Mutex::new(UploadQueueSnapshot::default()),
            web_shutdown: Mutex::new(None),
            http_client: Self::build_http_client(),
            exiftool_ver_cache: std::sync::Mutex::new(None),
        })
    }

    pub fn emit(&self, kind: &str, payload: serde_json::Value) {
        let _ = self.events_tx.send(AppEvent {
            kind: kind.to_string(),
            payload,
        });
    }

    pub fn settings(&self) -> AppSettings {
        self.db.get_settings().unwrap_or_default()
    }

    pub fn rpc_client_for(&self, email: &str) -> Result<GooglePhotosRpcClient, String> {
        let stored = self
            .secrets
            .load_web_session(email)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("No web session saved for {email}. Sign in via Google first."))?;
        let settings = self.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
        GooglePhotosRpcClient::new(stored.cookie_header, stored.wiz, proxy).map_err(|e| e.to_string())
    }

    pub fn active_email(&self) -> Result<String, String> {
        self.db
            .active_account()
            .map_err(|e| e.to_string())?
            .map(|a| a.email)
            .ok_or_else(|| "No active account configured".to_string())
    }

    pub fn exiftool_path(&self) -> Option<PathBuf> {
        let cfg = self.settings().exiftool_path;
        if !cfg.trim().is_empty() {
            let p = PathBuf::from(cfg.trim());
            if p.is_file() || cfg.to_lowercase().contains("exiftool") {
                return Some(p);
            }
        }
        crate::exif::detect_exiftool_path()
    }

    pub fn cached_exiftool_version(&self) -> (Option<PathBuf>, Option<String>) {
        let et_path = self.exiftool_path();
        let Some(ref p) = et_path else {
            return (None, None);
        };
        let key = p.to_string_lossy().to_string();
        if let Ok(guard) = self.exiftool_ver_cache.lock() {
            if let Some((cached_key, cached_ver)) = guard.as_ref() {
                if cached_key == &key {
                    return (Some(p.clone()), cached_ver.clone());
                }
            }
        }
        let ver = crate::exif::exiftool_version(p).ok();
        if let Ok(mut guard) = self.exiftool_ver_cache.lock() {
            *guard = Some((key, ver.clone()));
        }
        (Some(p.clone()), ver)
    }

    /// Fetches a Google Photos thumbnail using saved session cookies and caches it on disk.
    pub async fn fetch_or_cache_thumb(
        &self,
        raw_media_key: &str,
        w: u32,
        h: u32,
        crop: bool,
    ) -> Result<(Vec<u8>, String), String> {
        let decoded = urlencoding::decode(raw_media_key)
            .map(|s| s.into_owned())
            .unwrap_or_else(|_| raw_media_key.to_string());
        let safe_key = sanitize_thumb_key(&decoded);
        if safe_key.is_empty() {
            return Err("Invalid media key".into());
        }
        let cw = w.clamp(64, 2048);
        let ch = h.clamp(64, 2048);
        let suffix = if crop { "c" } else { "n" };
        let cache_path = self
            .paths
            .thumb_cache_dir
            .join(format!("{safe_key}_{cw}x{ch}_{suffix}.bin"));

        if let Ok(bytes) = tokio::fs::read(&cache_path).await {
            if !bytes.is_empty() {
                let mime = sniff_image_mime(&bytes).to_string();
                return Ok((bytes, mime));
            }
        }

        let (email, base_url) = self
            .db
            .get_media_thumb(&decoded)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Thumbnail not found in cache".to_string())?;
        if base_url.trim().is_empty() {
            return Err("Empty thumbnail URL".into());
        }
        let target_url = if base_url.contains('=') {
            base_url
        } else if crop {
            format!("{base_url}=w{cw}-h{ch}-c-no")
        } else {
            format!("{base_url}=w{cw}-h{ch}-no")
        };

        let cookie_header = self
            .secrets
            .load_web_session(&email)
            .map_err(|e| e.to_string())?
            .map(|s| s.cookie_header)
            .unwrap_or_default();

        let mut req = self
            .http_client
            .get(&target_url)
            .header(USER_AGENT, THUMB_UA);
        if !cookie_header.is_empty() {
            req = req.header(COOKIE, cookie_header);
        }
        // Intentionally omit Referer header
        let resp = req.send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("Upstream thumbnail HTTP {}", resp.status()));
        }
        let content_type_hdr = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        let bytes = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
        if bytes.is_empty() {
            return Err("Empty thumbnail body".into());
        }

        let _ = tokio::fs::create_dir_all(&self.paths.thumb_cache_dir).await;
        let _ = tokio::fs::write(&cache_path, &bytes).await;

        let sniffed = sniff_image_mime(&bytes);
        let mime = if sniffed != "application/octet-stream" {
            sniffed.to_string()
        } else {
            content_type_hdr.unwrap_or_else(|| "image/jpeg".to_string())
        };
        Ok((bytes, mime))
    }

    // ---------------- Live Upload / Sync Queue ----------------

    pub fn queue_snapshot(&self) -> UploadQueueSnapshot {
        self.queue_state
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    fn emit_queue(&self) {
        let snap = self.queue_snapshot();
        self.emit("queue:updated", serde_json::to_value(&snap).unwrap_or(json!({})));
    }

    pub fn enqueue_upload_paths(
        self: &Arc<Self>,
        paths: Vec<PathBuf>,
        album: Option<String>,
        source: &str,
        folder_id: Option<String>,
    ) -> UploadQueueSnapshot {
        let settings = self.settings();
        let max_depth = if settings.recursive_upload { usize::MAX } else { 1 };
        let mut expanded = Vec::new();
        for p in paths {
            if p.is_file() {
                expanded.push(p);
            } else if p.is_dir() {
                for entry in WalkDir::new(&p)
                    .max_depth(max_depth)
                    .into_iter()
                    .filter_map(|e| e.ok())
                    .filter(|e| e.file_type().is_file())
                {
                    let ep = entry.path().to_path_buf();
                    if is_excluded(&ep, ".part,.mdm.part,.crdownload,.tmp,~$") {
                        continue;
                    }
                    if settings.disable_unsupported_filter || is_supported_media(&ep) {
                        expanded.push(ep);
                    }
                }
            }
        }

        if !expanded.is_empty() {
            let now = Database::now_ms();
            if let Ok(mut guard) = self.queue_state.lock() {
                for fp in expanded {
                    let fp_str = fp.to_string_lossy().to_string();
                    let already = guard
                        .items
                        .iter()
                        .any(|i| i.path == fp_str && matches!(i.status.as_str(), "queued" | "uploading"));
                    if already {
                        continue;
                    }
                    let size_bytes = std::fs::metadata(&fp).map(|m| m.len()).unwrap_or(0);
                    let filename = fp
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| fp_str.clone());
                    guard.items.push(UploadQueueItem {
                        id: uuid::Uuid::new_v4().to_string(),
                        path: fp_str,
                        filename,
                        is_video: is_video_path(&fp),
                        size_bytes,
                        source: source.to_string(),
                        album: album.clone(),
                        folder_id: folder_id.clone(),
                        status: "queued".to_string(),
                        progress_pct: 0,
                        error: None,
                        updated_at: now,
                    });
                }
                recompute_queue_stats(&mut guard);
            }
            self.queue_stop.store(false, Ordering::Relaxed);
            self.emit_queue();
            if self
                .queue_running
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                let st = self.clone();
                tokio::spawn(async move {
                    run_queue_worker(st).await;
                });
            }
        }
        self.queue_snapshot()
    }

    pub fn pause_queue(&self) -> UploadQueueSnapshot {
        self.queue_pause.store(true, Ordering::Relaxed);
        if let Ok(mut guard) = self.queue_state.lock() {
            if guard.status == "running" {
                guard.status = "paused".to_string();
            }
        }
        self.emit_queue();
        self.queue_snapshot()
    }

    pub fn resume_queue(self: &Arc<Self>) -> UploadQueueSnapshot {
        self.queue_pause.store(false, Ordering::Relaxed);
        self.queue_stop.store(false, Ordering::Relaxed);
        let has_queued = self
            .queue_state
            .lock()
            .map(|g| g.items.iter().any(|i| i.status == "queued"))
            .unwrap_or(false);
        if has_queued
            && self
                .queue_running
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        {
            let st = self.clone();
            tokio::spawn(async move {
                run_queue_worker(st).await;
            });
        }
        self.emit_queue();
        self.queue_snapshot()
    }

    pub fn stop_queue(&self) -> UploadQueueSnapshot {
        self.queue_stop.store(true, Ordering::Relaxed);
        self.queue_pause.store(false, Ordering::Relaxed);
        let now = Database::now_ms();
        if let Ok(mut guard) = self.queue_state.lock() {
            for item in &mut guard.items {
                if item.status == "queued" {
                    item.status = "cancelled".to_string();
                    item.updated_at = now;
                }
            }
            guard.status = "stopped".to_string();
            guard.current_id = None;
            recompute_queue_stats(&mut guard);
        }
        self.emit_queue();
        self.queue_snapshot()
    }

    pub fn clear_queue(&self) -> UploadQueueSnapshot {
        if let Ok(mut guard) = self.queue_state.lock() {
            guard
                .items
                .retain(|i| matches!(i.status.as_str(), "queued" | "uploading"));
            recompute_queue_stats(&mut guard);
            if guard.items.is_empty() {
                guard.status = "idle".to_string();
                guard.current_id = None;
            }
        }
        self.emit_queue();
        self.queue_snapshot()
    }

    /// Silently mints and stores a `photos.google.com` web session from the account's
    /// Android master token in `gotohp.config` via `weblogin` → `MergeSession`.
    pub async fn link_web_session_from_mobile(
        &self,
        email: &str,
    ) -> Result<crate::rpc::types::StorageQuota, String> {
        let settings = self.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
        let stored = crate::weblogin::mint_web_session_from_gotohp_config(
            &self.paths.gotohp_config_path,
            email,
            proxy,
        )
        .await?;
        let final_email = if !email.trim().is_empty() {
            email.trim().to_string()
        } else {
            stored.wiz.account.clone()
        };
        if final_email.is_empty() {
            return Err("Could not determine account email from web session".into());
        }
        self.secrets
            .save_web_session(&final_email, &stored)
            .map_err(|e| e.to_string())?;
        self.db
            .upsert_account(&final_email, Some(true), Some(true), true)
            .map_err(|e| e.to_string())?;

        let client = GooglePhotosRpcClient::new(stored.cookie_header, stored.wiz, proxy)
            .map_err(|e| e.to_string())?;
        let quota = client.get_storage_quota().await.unwrap_or_default();
        let _ = self.db.update_account_quota(
            &final_email,
            quota.total_used,
            quota.total_available,
            quota.used_by_gphotos,
        );
        Ok(quota)
    }
}

async fn run_queue_worker(state: Arc<AppState>) {
    loop {
        if state.queue_stop.load(Ordering::Relaxed) {
            let now = Database::now_ms();
            if let Ok(mut guard) = state.queue_state.lock() {
                for item in &mut guard.items {
                    if item.status == "queued" {
                        item.status = "cancelled".to_string();
                        item.updated_at = now;
                    }
                }
                guard.status = "stopped".to_string();
                guard.current_id = None;
                recompute_queue_stats(&mut guard);
            }
            state.emit_queue();
            break;
        }

        if state.queue_pause.load(Ordering::Relaxed) {
            if let Ok(mut guard) = state.queue_state.lock() {
                if guard.status != "paused" {
                    guard.status = "paused".to_string();
                }
            }
            state.emit_queue();
            tokio::time::sleep(Duration::from_millis(250)).await;
            continue;
        }

        let next_item = {
            let Ok(mut guard) = state.queue_state.lock() else {
                break;
            };
            let pos = guard.items.iter().position(|i| i.status == "queued");
            if let Some(idx) = pos {
                guard.status = "running".to_string();
                guard.items[idx].status = "uploading".to_string();
                guard.items[idx].progress_pct = 25;
                guard.items[idx].updated_at = Database::now_ms();
                guard.current_id = Some(guard.items[idx].id.clone());
                Some(guard.items[idx].clone())
            } else {
                guard.status = "idle".to_string();
                guard.current_id = None;
                recompute_queue_stats(&mut guard);
                None
            }
        };

        let Some(item) = next_item else {
            state.emit_queue();
            state.emit("upload:done", json!({ "queue": state.queue_snapshot() }));
            break;
        };
        state.emit_queue();

        let path = Path::new(&item.path);
        let settings = state.settings();
        let active_email = state.active_email().ok();
        let mut opts = settings.to_upload_options(active_email.clone(), item.album.clone());
        opts.recursive = false;
        opts.threads = 1;

        let sha1_opt = if item.folder_id.is_some() {
            sha1_file_hex(path).ok()
        } else {
            None
        };

        let (new_status, err_msg) = if let (Some(ref sha1), Some(ref _fid)) = (&sha1_opt, &item.folder_id) {
            if state.db.has_sha1(sha1).unwrap_or(false) && !settings.force_upload {
                ("skipped".to_string(), None)
            } else {
                match state.uploader.upload_paths(&[path.to_path_buf()], &opts).await {
                    Ok(summary) if summary.succeeded > 0 => {
                        let mk = summary.results.first().and_then(|r| r.media_key.clone());
                        if let Some(em) = active_email.as_deref() {
                            let _ = state.db.insert_sha1(sha1, em, mk.as_deref(), &item.filename, "queue");
                        }
                        if let Some(fid) = item.folder_id.as_deref() {
                            let _ = state.db.record_sync_history(fid, &item.path, sha1, "uploaded", mk.as_deref(), None);
                        }
                        ("done".to_string(), None)
                    }
                    Ok(summary) if summary.skipped > 0 => {
                        if let Some(fid) = item.folder_id.as_deref() {
                            let _ = state.db.record_sync_history(fid, &item.path, sha1, "skipped", None, None);
                        }
                        ("skipped".to_string(), None)
                    }
                    Ok(summary) => {
                        let e = summary
                            .results
                            .first()
                            .and_then(|r| r.error.clone())
                            .unwrap_or_else(|| "upload failed".into());
                        if let Some(fid) = item.folder_id.as_deref() {
                            let _ = state.db.record_sync_history(fid, &item.path, sha1, "failed", None, Some(&e));
                        }
                        ("failed".to_string(), Some(e))
                    }
                    Err(e) => {
                        let es = e.to_string();
                        if let Some(fid) = item.folder_id.as_deref() {
                            let _ = state.db.record_sync_history(fid, &item.path, sha1, "failed", None, Some(&es));
                        }
                        ("failed".to_string(), Some(es))
                    }
                }
            }
        } else {
            match state.uploader.upload_paths(&[path.to_path_buf()], &opts).await {
                Ok(summary) if summary.succeeded > 0 => ("done".to_string(), None),
                Ok(summary) if summary.skipped > 0 => ("skipped".to_string(), None),
                Ok(summary) => {
                    let e = summary
                        .results
                        .first()
                        .and_then(|r| r.error.clone())
                        .unwrap_or_else(|| "upload failed".into());
                    ("failed".to_string(), Some(e))
                }
                Err(e) => ("failed".to_string(), Some(e.to_string())),
            }
        };

        if let Ok(mut guard) = state.queue_state.lock() {
            if let Some(slot) = guard.items.iter_mut().find(|i| i.id == item.id) {
                slot.status = new_status;
                slot.progress_pct = 100;
                slot.error = err_msg;
                slot.updated_at = Database::now_ms();
            }
            recompute_queue_stats(&mut guard);
        }
        state.emit_queue();
    }
    state.queue_running.store(false, Ordering::SeqCst);
}
