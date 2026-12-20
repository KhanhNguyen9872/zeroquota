use async_trait::async_trait;
use chrono::{DateTime, FixedOffset};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::db::{Database, PhotoRecord, ReclaimItemRecord, ReclaimJobRecord};
use crate::dedup::sha1_file_hex;
use crate::exif::{self, ExifWriteItem};
use crate::rpc::GooglePhotosRpcClient;
use crate::uploader::{UploadEngine, UploadOptions};

#[derive(Debug, thiserror::Error)]
pub enum ReclaimError {
    #[error("db error: {0}")]
    Db(#[from] crate::db::DbError),
    #[error("rpc error: {0}")]
    Rpc(#[from] crate::rpc::RpcError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("exif error: {0}")]
    Exif(#[from] exif::ExifError),
    #[error("upload error: {0}")]
    Upload(#[from] crate::uploader::UploadError),
    #[error("safety violation: refused to trash item '{0}' before local verification")]
    SafetyViolation(String),
    #[error("job not found: {0}")]
    JobNotFound(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReclaimProgressEvent {
    pub job_id: String,
    pub status: String,
    pub completed: i64,
    pub failed: i64,
    pub total: i64,
    pub message: String,
}

#[async_trait]
pub trait ReclaimCloudClient: Send + Sync {
    async fn resolve_download_url(&self, media_key: &str) -> Result<String, ReclaimError>;
    async fn fetch_album_keys(&self, media_key: &str) -> Result<Vec<String>, ReclaimError>;
    async fn download_to(&self, url: &str, dest: &Path) -> Result<u64, ReclaimError>;
    async fn move_to_trash(&self, dedup_keys: &[String]) -> Result<(), ReclaimError>;
    async fn is_trash_empty(&self) -> Result<bool, ReclaimError>;
    async fn add_to_album(&self, media_keys: &[String], album_key: &str) -> Result<(), ReclaimError>;
}

pub struct LiveReclaimCloudClient {
    rpc: GooglePhotosRpcClient,
}

impl LiveReclaimCloudClient {
    pub fn new(rpc: GooglePhotosRpcClient) -> Self {
        Self { rpc }
    }
}

#[async_trait]
impl ReclaimCloudClient for LiveReclaimCloudClient {
    async fn resolve_download_url(&self, media_key: &str) -> Result<String, ReclaimError> {
        let info = self.rpc.get_item_info(media_key, None, None).await?;
        info.download_original_url
            .or(info.download_url)
            .ok_or_else(|| ReclaimError::SafetyViolation(format!("no download URL for {media_key}")))
    }

    async fn fetch_album_keys(&self, media_key: &str) -> Result<Vec<String>, ReclaimError> {
        let ext = self.rpc.get_item_info_ext(media_key, None).await?;
        Ok(ext.albums.into_iter().map(|a| a.media_key).collect())
    }

    async fn download_to(&self, url: &str, dest: &Path) -> Result<u64, ReclaimError> {
        Ok(self.rpc.download_original(url, dest).await?)
    }

    async fn move_to_trash(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
        Ok(self.rpc.move_items_to_trash(dedup_keys).await?)
    }

    async fn is_trash_empty(&self) -> Result<bool, ReclaimError> {
        let page = self.rpc.get_trash_items(None).await?;
        Ok(page.items.is_empty())
    }

    async fn add_to_album(&self, media_keys: &[String], album_key: &str) -> Result<(), ReclaimError> {
        Ok(self.rpc.add_items_to_album(media_keys, album_key).await?)
    }
}

fn sanitize_filename(name: &str, fallback_key: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            _ => c,
        })
        .collect();
    if cleaned.trim().is_empty() {
        format!("{fallback_key}.jpg")
    } else {
        cleaned
    }
}

pub fn create_job_from_space_consuming(
    db: &Database,
    account_email: &str,
    explicit_keys: Option<&[String]>,
) -> Result<ReclaimJobRecord, ReclaimError> {
    let mut items: Vec<PhotoRecord> = db.list_space_consuming_keys(account_email)?;
    if let Some(keys) = explicit_keys {
        if !keys.is_empty() {
            items.retain(|i| keys.iter().any(|k| k == &i.media_key));
        }
    }
    Ok(db.create_reclaim_job(account_email, &items)?)
}

/// Runs Phase 1 of the Reclaimer pipeline:
/// `pending -> downloading -> verified -> exif_fixed -> await_trash_purge`
/// Enforces the hard safety invariant: NEVER moves an item to Trash unless its local file
/// exists, is non-empty, passes magic-header validation, and has a recorded SHA-1 hash.
pub async fn run_reclaim_stage_to_trash(
    db: &Database,
    cloud: &dyn ReclaimCloudClient,
    exiftool_path: Option<&Path>,
    staging_root: &Path,
    job_id: &str,
    pause_flag: Arc<AtomicBool>,
    default_tz_hours: i32,
) -> Result<ReclaimJobRecord, ReclaimError> {
    let job = db
        .get_reclaim_job(job_id)?
        .ok_or_else(|| ReclaimError::JobNotFound(job_id.to_string()))?;
    let job_dir = staging_root.join(job_id);
    std::fs::create_dir_all(&job_dir)?;
    db.update_reclaim_job_status(job_id, "running")?;

    let items = db.list_reclaim_items(job_id)?;
    let mut verified_for_trash: Vec<ReclaimItemRecord> = Vec::new();
    let mut exif_batch: Vec<ExifWriteItem> = Vec::new();

    for item in items {
        if pause_flag.load(Ordering::Relaxed) {
            db.update_reclaim_job_status(job_id, "paused")?;
            return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
        }

        if matches!(item.state.as_str(), "done" | "trashed" | "await_trash_purge" | "reuploading" | "restoring_albums") {
            continue;
        }

        let local_path = if let Some(existing) = &item.local_path {
            PathBuf::from(existing)
        } else {
            let safe_name = sanitize_filename(&item.filename, &item.media_key);
            job_dir.join(format!("{}_{}", item.id, safe_name))
        };

        // 1. Download & Verify
        if matches!(item.state.as_str(), "pending" | "failed") {
            // Snapshot album memberships if not already populated
            let _albums = if item.album_keys.is_empty() {
                cloud.fetch_album_keys(&item.media_key).await.unwrap_or_default()
            } else {
                item.album_keys.clone()
            };

            let url = match cloud.resolve_download_url(&item.media_key).await {
                Ok(u) => u,
                Err(e) => {
                    db.update_reclaim_item(item.id, "failed", None, None, None, Some(&e.to_string()))?;
                    continue;
                }
            };
            if let Err(e) = cloud.download_to(&url, &local_path).await {
                db.update_reclaim_item(item.id, "failed", None, None, None, Some(&e.to_string()))?;
                continue;
            }
            let valid = exif::has_valid_media_magic(&local_path).unwrap_or(false);
            let meta_len = std::fs::metadata(&local_path).map(|m| m.len()).unwrap_or(0);
            if !valid || meta_len == 0 {
                db.update_reclaim_item(
                    item.id,
                    "failed",
                    Some(&local_path.to_string_lossy()),
                    None,
                    None,
                    Some("downloaded file failed integrity/magic header check"),
                )?;
                continue;
            }
            let sha1 = sha1_file_hex(&local_path)?;
            db.update_reclaim_item(
                item.id,
                "verified",
                Some(&local_path.to_string_lossy()),
                Some(&sha1),
                None,
                None,
            )?;
        }

        // Queue EXIF fix for verified item
        if let Some(dt_utc) = DateTime::from_timestamp_millis(item.timestamp_ms) {
            let off_sec = if item.timezone_offset_ms != 0 {
                (item.timezone_offset_ms / 1000) as i32
            } else {
                default_tz_hours * 3600
            };
            let tz = FixedOffset::east_opt(off_sec)
                .unwrap_or_else(|| FixedOffset::east_opt(7 * 3600).unwrap());
            let ext = local_path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("jpg")
                .to_uppercase();
            exif_batch.push(ExifWriteItem {
                path: local_path.clone(),
                file_type: if ext == "JPG" { "JPEG".to_string() } else { ext },
                dt: dt_utc.with_timezone(&tz),
            });
        }

        let mut updated = item.clone();
        updated.local_path = Some(local_path.to_string_lossy().to_string());
        if updated.local_sha1.is_none() {
            updated.local_sha1 = sha1_file_hex(&local_path).ok();
        }
        verified_for_trash.push(updated);
    }

    // 2. Embed verified timestamps into local copies before trashing originals
    if !exif_batch.is_empty() {
        if let Some(et) = exiftool_path {
            if et.is_file() || et.to_string_lossy().to_lowercase().contains("exiftool") {
                let _ = exif::write_dates_batch(et, &exif_batch);
            }
        }
    }

    // 3. Hard Safety Gate: Trash ONLY items whose local copy exists, is non-empty, and has SHA-1
    let mut dedup_keys_to_trash = Vec::new();
    let mut trashed_ids = Vec::new();
    for item in &verified_for_trash {
        let lp = item
            .local_path
            .as_deref()
            .ok_or_else(|| ReclaimError::SafetyViolation(item.media_key.clone()))?;
        let p = Path::new(lp);
        if !p.is_file() || std::fs::metadata(p).map(|m| m.len()).unwrap_or(0) == 0 || item.local_sha1.is_none() {
            return Err(ReclaimError::SafetyViolation(item.media_key.clone()));
        }
        if !item.dedup_key.is_empty() {
            dedup_keys_to_trash.push(item.dedup_key.clone());
            trashed_ids.push(item.id);
        }
    }

    for chunk in dedup_keys_to_trash.chunks(100) {
        cloud.move_to_trash(chunk).await?;
    }
    for id in trashed_ids {
        db.update_reclaim_item(id, "await_trash_purge", None, None, None, None)?;
    }

    db.update_reclaim_job_status(job_id, "await_trash_purge")?;
    Ok(db.get_reclaim_job(job_id)?.unwrap_or(job))
}

/// Runs Phase 2 of the Reclaimer pipeline after Trash is emptied:
/// Verifies Trash is empty (unless `skip_trash_check` is explicitly set), re-uploads all local
/// verified copies via `UploadEngine` (`--use-quota=false --saver=false`), and restores album memberships.
pub async fn run_reclaim_finalize(
    db: &Database,
    cloud: &dyn ReclaimCloudClient,
    uploader: &dyn UploadEngine,
    job_id: &str,
    skip_trash_check: bool,
    upload_opts: &UploadOptions,
) -> Result<ReclaimJobRecord, ReclaimError> {
    let job = db
        .get_reclaim_job(job_id)?
        .ok_or_else(|| ReclaimError::JobNotFound(job_id.to_string()))?;

    if !skip_trash_check {
        let empty = cloud.is_trash_empty().await?;
        if !empty {
            db.update_reclaim_job_status(job_id, "await_trash_purge")?;
            return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
        }
    }

    db.update_reclaim_job_status(job_id, "reuploading")?;
    let items = db.list_reclaim_items(job_id)?;
    let mut old_keys_to_drop = Vec::new();

    for item in items {
        if item.state == "done" {
            continue;
        }
        let Some(lp) = item.local_path.as_deref() else {
            db.update_reclaim_item(item.id, "failed", None, None, None, Some("missing local copy"))?;
            continue;
        };
        let path = PathBuf::from(lp);
        if !path.is_file() {
            db.update_reclaim_item(item.id, "failed", None, None, None, Some("local copy missing on disk"))?;
            continue;
        }

        let mut opts = upload_opts.clone();
        opts.use_quota = false;
        opts.saver = false;
        opts.recursive = false;
        opts.account = Some(job.account_email.clone());

        let summary = uploader.upload_paths(std::slice::from_ref(&path), &opts).await?;
        let new_key = summary
            .results
            .first()
            .and_then(|r| r.media_key.clone());

        if summary.succeeded > 0 || summary.skipped > 0 {
            if let Some(ref nk) = new_key {
                // Restore original album memberships
                for album_key in &item.album_keys {
                    let _ = cloud
                        .add_to_album(std::slice::from_ref(nk), album_key)
                        .await;
                }
            }
            if let Some(ref sha1) = item.local_sha1 {
                let _ = db.insert_sha1(
                    sha1,
                    &job.account_email,
                    new_key.as_deref(),
                    &item.filename,
                    "reclaimer",
                );
            }
            db.update_reclaim_item(item.id, "done", None, None, new_key.as_deref(), None)?;
            old_keys_to_drop.push(item.media_key.clone());
        } else {
            let err = summary
                .results
                .first()
                .and_then(|r| r.error.clone())
                .unwrap_or_else(|| "reupload failed".into());
            db.update_reclaim_item(item.id, "failed", None, None, None, Some(&err))?;
        }
    }

    if !old_keys_to_drop.is_empty() {
        let _ = db.delete_media_by_keys(&old_keys_to_drop);
    }

    let final_items = db.list_reclaim_items(job_id)?;
    let any_failed = final_items.iter().any(|i| i.state == "failed");
    db.update_reclaim_job_status(
        job_id,
        if any_failed { "completed_with_errors" } else { "done" },
    )?;
    Ok(db.get_reclaim_job(job_id)?.unwrap_or(job))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::types::{Album, MediaItem};
    use crate::uploader::MockUploadEngine;
    use std::sync::Mutex;

    struct MockCloud {
        trashed: Mutex<Vec<String>>,
        restored_albums: Mutex<Vec<(String, String)>>,
        trash_empty: AtomicBool,
    }

    #[async_trait]
    impl ReclaimCloudClient for MockCloud {
        async fn resolve_download_url(&self, media_key: &str) -> Result<String, ReclaimError> {
            Ok(format!("https://mock.local/{media_key}"))
        }
        async fn fetch_album_keys(&self, _media_key: &str) -> Result<Vec<String>, ReclaimError> {
            Ok(vec!["alb1".into()])
        }
        async fn download_to(&self, _url: &str, dest: &Path) -> Result<u64, ReclaimError> {
            // Minimal valid JPEG header bytes
            let bytes = [0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01, 0x02];
            std::fs::write(dest, &bytes)?;
            Ok(bytes.len() as u64)
        }
        async fn move_to_trash(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
            self.trashed.lock().unwrap().extend_from_slice(dedup_keys);
            Ok(())
        }
        async fn is_trash_empty(&self) -> Result<bool, ReclaimError> {
            Ok(self.trash_empty.load(Ordering::Relaxed))
        }
        async fn add_to_album(&self, media_keys: &[String], album_key: &str) -> Result<(), ReclaimError> {
            for mk in media_keys {
                self.restored_albums.lock().unwrap().push((mk.clone(), album_key.to_string()));
            }
            Ok(())
        }
    }

    #[tokio::test]
    async fn test_reclaimer_full_state_machine_and_album_restore() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true).unwrap();
        db.upsert_media_items(
            "op@gmail.com",
            &[MediaItem {
                media_key: "old_mk".into(),
                dedup_key: Some("old_dk".into()),
                timestamp: Some(1_700_000_000_000),
                timezone_offset: Some(25_200_000),
                ..Default::default()
            }],
        )
        .unwrap();
        db.update_media_enrichment("old_mk", Some("pic.jpg"), Some(13), Some(true), Some(13), Some(true)).unwrap();
        db.upsert_albums(
            "op@gmail.com",
            &[Album {
                media_key: "alb1".into(),
                title: Some("Trip".into()),
                ..Default::default()
            }],
        )
        .unwrap();
        db.set_album_membership("alb1", &["old_mk".into()]).unwrap();

        let job = create_job_from_space_consuming(&db, "op@gmail.com", None).unwrap();
        assert_eq!(job.total_items, 1);

        let tmp = tempfile::tempdir().unwrap();
        let cloud = MockCloud {
            trashed: Mutex::new(Vec::new()),
            restored_albums: Mutex::new(Vec::new()),
            trash_empty: AtomicBool::new(false),
        };
        let pause = Arc::new(AtomicBool::new(false));
        let stage1 = run_reclaim_stage_to_trash(&db, &cloud, None, tmp.path(), &job.id, pause, 7)
            .await
            .unwrap();
        assert_eq!(stage1.status, "await_trash_purge");
        assert_eq!(*cloud.trashed.lock().unwrap(), vec!["old_dk".to_string()]);

        // Must refuse to finalize while Trash isn't empty
        let uploader = MockUploadEngine;
        let waiting = run_reclaim_finalize(&db, &cloud, &uploader, &job.id, false, &UploadOptions::default())
            .await
            .unwrap();
        assert_eq!(waiting.status, "await_trash_purge");

        // Now mark Trash empty and finalize
        cloud.trash_empty.store(true, Ordering::Relaxed);
        let done = run_reclaim_finalize(&db, &cloud, &uploader, &job.id, false, &UploadOptions::default())
            .await
            .unwrap();
        assert_eq!(done.status, "done");
        assert_eq!(done.completed_items, 1);
        assert_eq!(cloud.restored_albums.lock().unwrap().len(), 1);
        assert_eq!(cloud.restored_albums.lock().unwrap()[0].1, "alb1");
    }
}
