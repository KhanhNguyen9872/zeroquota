use async_trait::async_trait;
use chrono::{DateTime, FixedOffset};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncWriteExt, BufWriter};

use crate::db::{Database, PhotoRecord, ReclaimItemRecord, ReclaimJobRecord};
use crate::dedup::{sha1_file_hex, sha1_files_parallel};
use crate::exif::{self, ExifWriteItem};
use crate::rpc::RpcError;
use crate::state::AppState;
use crate::uploader::{UploadEngine, UploadOptions};

const RECLAIM_DL_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// Returns a backoff delay in milliseconds when an upload error is transient (Google rate limits,
/// commit conflicts, or temporary 5xx failures) and safe to retry automatically.
fn transient_upload_retry_delay_ms(msg: &str) -> Option<u64> {
    let lower = msg.to_ascii_lowercase();
    if lower.contains("429")
        || lower.contains("rate_limit_exceeded")
        || lower.contains("quota exceeded")
    {
        return Some(18_000);
    }
    if lower.contains("status 409")
        || lower.contains("operation was aborted")
        || lower.contains("status 500")
        || lower.contains("internal error encountered")
        || lower.contains("status 502")
        || lower.contains("status 503")
    {
        return Some(2_500);
    }
    None
}

fn rpc_api_err(rpcid: &str, message: String) -> ReclaimError {
    // `AppState::rpc_with_refresh` returns an already-formatted `RpcError::Api` Display string
    // (`RPC <id> rejected (code=Some(3)): ...`). Unwrap it instead of double-wrapping `code=None`.
    if let Some(rest) = message.strip_prefix("RPC ") {
        if let Some((parsed_rpcid, after_id)) = rest.split_once(" rejected (code=") {
            if let Some((code_str, inner_msg)) = after_id.split_once("): ") {
                let parsed_code = code_str
                    .strip_prefix("Some(")
                    .and_then(|s| s.strip_suffix(')'))
                    .and_then(|s| s.parse::<i64>().ok());
                return ReclaimError::Rpc(RpcError::Api {
                    rpcid: parsed_rpcid.to_string(),
                    code: parsed_code,
                    message: inner_msg.to_string(),
                    retryable: false,
                });
            }
        }
    }
    ReclaimError::Rpc(RpcError::Api {
        rpcid: rpcid.to_string(),
        code: None,
        message,
        retryable: false,
    })
}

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
    pub item_id: Option<i64>,
    pub filename: Option<String>,
    pub is_video: bool,
    pub step: String,
    pub item_percent: u8,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub completed: i64,
    pub failed: i64,
    pub total: i64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReclaimStagingStats {
    pub job_id: String,
    pub files: usize,
    pub bytes: u64,
    pub dir_path: String,
}

/// Counts local staged files still sitting on disk for a reclaim job.
pub fn get_job_staging_stats(staging_root: &Path, job_id: &str) -> ReclaimStagingStats {
    let dir = staging_root.join(job_id);
    let mut files = 0usize;
    let mut bytes = 0u64;
    if dir.is_dir() {
        for entry in walkdir::WalkDir::new(&dir).into_iter().flatten() {
            if entry.file_type().is_file() {
                files += 1;
                bytes = bytes.saturating_add(entry.metadata().map(|m| m.len()).unwrap_or(0));
            }
        }
    }
    ReclaimStagingStats {
        job_id: job_id.to_string(),
        files,
        bytes,
        dir_path: dir.to_string_lossy().to_string(),
    }
}

/// Deletes local staged copies ONLY for items whose reclaim state is `"done"`,
/// preserving local files for any failed or incomplete items. Removes the job
/// staging directory once it is empty.
pub fn cleanup_job_staging(
    db: &Database,
    staging_root: &Path,
    job_id: &str,
) -> Result<(usize, u64), ReclaimError> {
    let items = db.list_reclaim_items(job_id)?;
    let job_dir = staging_root.join(job_id);
    let mut deleted_files = 0usize;
    let mut freed_bytes = 0u64;

    for item in &items {
        if item.state != "done" {
            continue;
        }
        let Some(ref lp) = item.local_path else {
            continue;
        };
        let path = PathBuf::from(lp);
        if path.is_file() {
            let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            if std::fs::remove_file(&path).is_ok() {
                deleted_files += 1;
                freed_bytes = freed_bytes.saturating_add(size);
            }
        }
    }

    if job_dir.is_dir() {
        let is_empty = std::fs::read_dir(&job_dir)
            .map(|mut rd| rd.next().is_none())
            .unwrap_or(false);
        if is_empty {
            let _ = std::fs::remove_dir(&job_dir);
        }
    }

    Ok((deleted_files, freed_bytes))
}

pub type ReclaimProgressCallback = Arc<dyn Fn(ReclaimProgressEvent) + Send + Sync>;

#[async_trait]
pub trait ReclaimCloudClient: Send + Sync {
    async fn resolve_download_url(&self, media_key: &str) -> Result<String, ReclaimError>;
    async fn resolve_download_url_for(
        &self,
        media_key: &str,
        _dedup_key: &str,
        _is_locked: bool,
        _is_video: bool,
        _force_refresh: bool,
    ) -> Result<String, ReclaimError> {
        self.resolve_download_url(media_key).await
    }
    async fn fetch_item_metadata(
        &self,
        media_key: &str,
    ) -> Result<(Vec<String>, Option<String>), ReclaimError>;
    async fn download_to_with_progress(
        &self,
        url: &str,
        dest: &Path,
        on_progress: Box<dyn FnMut(u64, Option<u64>) + Send>,
    ) -> Result<u64, ReclaimError>;
    async fn move_to_trash(&self, dedup_keys: &[String]) -> Result<(), ReclaimError>;
    async fn move_to_trash_locked(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
        self.move_to_trash(dedup_keys).await
    }
    async fn delete_permanently(&self, dedup_keys: &[String]) -> Result<(), ReclaimError>;
    async fn is_trash_empty(&self) -> Result<bool, ReclaimError>;
    async fn add_to_album(&self, media_keys: &[String], album_key: &str) -> Result<(), ReclaimError>;
    async fn resolve_dedup_key(&self, media_key: &str) -> Result<Option<String>, ReclaimError>;
    /// Batch-resolves `(new_media_key, optional_sha1_std_b64)` -> `(dedup_key, optional_cloud_timestamp_ms)`.
    /// Default implementation fans out `resolve_dedup_key`; `LiveReclaimCloudClient` uses 1 `swbisb` RPC.
    async fn resolve_uploaded_batch(
        &self,
        items: &[(String, Option<String>)],
    ) -> std::collections::HashMap<String, (String, Option<i64>)> {
        let mut out = std::collections::HashMap::with_capacity(items.len());
        let mut stream = futures_util::stream::iter(items.iter().cloned())
            .map(|(mk, _)| async move {
                let dk = self.resolve_dedup_key(&mk).await.ok().flatten();
                (mk, dk)
            })
            .buffer_unordered(8);
        while let Some((mk, dk)) = stream.next().await {
            if let Some(d) = dk {
                out.insert(mk, (d, None));
            }
        }
        out
    }
    /// Fallback batch lookup including Locked Folder items (`swbisb` `flag = 1`) for locked
    /// Phase-2 uploads that `flag = 0` and `VrseUb` hide (already locked or deduped into Locked Folder).
    async fn resolve_locked_uploaded_batch(
        &self,
        _items: &[(String, Option<String>)],
    ) -> std::collections::HashMap<String, (String, Option<i64>)> {
        std::collections::HashMap::new()
    }
    async fn set_favorite(&self, dedup_key: &str, favorite: bool) -> Result<(), ReclaimError>;
    async fn set_favorites_batch(
        &self,
        dedup_keys: &[String],
        favorite: bool,
    ) -> Result<(), ReclaimError> {
        for dk in dedup_keys {
            let _ = self.set_favorite(dk, favorite).await;
        }
        Ok(())
    }
    async fn set_archive(&self, dedup_key: &str, archived: bool) -> Result<(), ReclaimError>;
    async fn set_archives_batch(
        &self,
        dedup_keys: &[String],
        archived: bool,
    ) -> Result<(), ReclaimError> {
        for dk in dedup_keys {
            let _ = self.set_archive(dk, archived).await;
        }
        Ok(())
    }
    async fn set_description(&self, dedup_key: &str, description: &str) -> Result<(), ReclaimError>;
    async fn set_timestamp(
        &self,
        dedup_key: &str,
        ts_sec: i64,
        tz_sec: i64,
    ) -> Result<(), ReclaimError>;
    async fn set_timestamps_batch(
        &self,
        entries: &[(String, i64, i64)],
    ) -> Result<(), ReclaimError> {
        for (dk, ts_sec, tz_sec) in entries {
            let _ = self.set_timestamp(dk, *ts_sec, *tz_sec).await;
        }
        Ok(())
    }
    async fn move_to_locked_folder(&self, dedup_keys: &[String]) -> Result<(), ReclaimError>;
    /// Moves `dedup_keys` into Locked Folder and returns any keys rejected with `code=5 (NOT_FOUND)`.
    /// Returns `Err` if any key hits a non-`NOT_FOUND` RPC failure so callers never silently mark
    /// failed items as done.
    async fn move_to_locked_folder_checked(
        &self,
        dedup_keys: &[String],
    ) -> Result<Vec<String>, ReclaimError> {
        self.move_to_locked_folder(dedup_keys)
            .await
            .map(|()| Vec::new())
    }
    /// Lists all `dedup_key`s currently present in Locked Folder (`nMFwOc`), or `Ok(None)` when
    /// unsupported (e.g. non-live mocks that don't simulate Locked Folder storage).
    async fn list_locked_dedup_keys(
        &self,
    ) -> Result<Option<std::collections::HashSet<String>>, ReclaimError> {
        Ok(None)
    }
}

#[derive(Clone)]
pub struct LiveReclaimCloudClient {
    state: Arc<AppState>,
    email: String,
}

impl LiveReclaimCloudClient {
    pub fn new(state: Arc<AppState>, email: String) -> Self {
        Self { state, email }
    }
}

/// Selects exact normal-library `dedup_key`s to move to Trash for a Locked Folder batch.
/// Exact matches always win. When Google Photos renames an unlocked item's `dedup_key` with a
/// `:timestamp_hex` suffix (e.g. `abc` -> `abc:1a29f461846`), an unmatched key whose 20-byte SHA-1
/// prefix maps unambiguously (1:1) to a returned normal-library key is resolved to that exact key
/// only if it newly appeared after `Pp2Xxe` unlock or `live_locked` confirms the original key is
/// no longer inside Locked Folder.
fn resolve_locked_trash_targets(
    unique: &[String],
    pre_unlock_normal: &std::collections::HashSet<String>,
    post_unlock_normal: &std::collections::HashSet<String>,
    live_locked: Option<&std::collections::HashSet<String>>,
) -> Vec<String> {
    let mut exact_matched = std::collections::HashSet::new();
    let mut sha1_unique_count: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    for dk in unique {
        if post_unlock_normal.contains(dk) {
            exact_matched.insert(dk.clone());
        }
        if let Some(h) = crate::state::dedup_key_to_sha1_b64(dk) {
            *sha1_unique_count.entry(h).or_insert(0) += 1;
        }
    }

    let mut sha1_normal_candidates: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    for nk in post_unlock_normal {
        if exact_matched.contains(nk) {
            continue;
        }
        if let Some(h) = crate::state::dedup_key_to_sha1_b64(nk) {
            sha1_normal_candidates
                .entry(h)
                .or_default()
                .push(nk.clone());
        }
    }

    let mut targets = Vec::new();
    let mut seen_targets = std::collections::HashSet::new();
    for dk in unique {
        if exact_matched.contains(dk) {
            if seen_targets.insert(dk.clone()) {
                targets.push(dk.clone());
            }
            continue;
        }
        let Some(h) = crate::state::dedup_key_to_sha1_b64(dk) else {
            continue;
        };
        if sha1_unique_count.get(&h).copied().unwrap_or(0) != 1 {
            continue;
        }
        let Some(cands) = sha1_normal_candidates.get(&h) else {
            continue;
        };
        if cands.len() != 1 {
            continue;
        }
        let alias = &cands[0];
        let appeared_after_unlock = !pre_unlock_normal.contains(alias);
        let absent_from_locked = live_locked.is_some_and(|ll| !ll.contains(dk));
        if (appeared_after_unlock || absent_from_locked) && seen_targets.insert(alias.clone()) {
            targets.push(alias.clone());
        }
    }
    targets
}

#[async_trait]
impl ReclaimCloudClient for LiveReclaimCloudClient {
    async fn resolve_download_url_for(
        &self,
        media_key: &str,
        dedup_key: &str,
        is_locked: bool,
        is_video: bool,
        force_refresh: bool,
    ) -> Result<String, ReclaimError> {
        if !is_locked {
            return self.resolve_download_url(media_key).await;
        }
        // 0. Zero-RPC fast path: when item is in the local encrypted Locked Folder snapshot with a
        // live FIFE URL, download directly via `{thumb}=dv` / `{thumb}=d` (0 RPCs vs 3 sequential RPCs).
        // If that URL ever returns 404/403 (unlocked or rotated), Phase 1 retries with force_refresh=true.
        if !force_refresh {
            if let Some((_live_mk, Some(thumb))) = self
                .state
                .resolve_live_locked_item_by_dedup_key(&self.email, dedup_key, false)
                .await
            {
                let t = thumb.trim();
                if !t.is_empty() {
                    if t.contains('=') {
                        return Ok(t.to_string());
                    }
                    let suf = if is_video { "=dv" } else { "=d" };
                    return Ok(format!("{t}{suf}"));
                }
            }
        }

        // 1. Smart Reclaim unlocks space-consuming items into normal library before Phase 1.
        // Try standard normal-library VrseUb and swbisb(dedup_key) lookup.
        let mut last_err: Option<String> = match self.resolve_download_url(media_key).await {
            Ok(u) => return Ok(u),
            Err(e) => Some(e.to_string()),
        };
        let dk_trimmed = dedup_key.trim();
        if let Some(hash_b64) = crate::state::dedup_key_to_sha1_b64(dk_trimmed) {
            if let Ok(matches) = self
                .state
                .rpc_with_refresh(&self.email, move |rpc| {
                    let h = hash_b64.clone();
                    async move { rpc.get_remote_matches_by_hash(&[h]).await }
                })
                .await
            {
                if let Some(fresh_mk) = matches
                    .into_iter()
                    .find_map(|m| m.media_key)
                    .filter(|k| !k.is_empty() && k != media_key)
                {
                    if let Ok(u) = self.resolve_download_url(&fresh_mk).await {
                        return Ok(u);
                    }
                }
            }
        }

        // 2. Refresh live Locked Folder snapshot (debounced once per 30s across workers) and sign
        // via pLFTfd(/lockedfolder), falling back to fresh FIFE =dv/=d URL.
        if let Some((live_mk, live_thumb)) = self
            .state
            .resolve_live_locked_item_by_dedup_key(&self.email, dedup_key, force_refresh)
            .await
        {
            let mk_live = live_mk.clone();
            if let Ok(Some(signed)) = self
                .state
                .rpc_with_refresh(&self.email, move |rpc| {
                    let mk = mk_live.clone();
                    async move { rpc.get_download_url_locked(&[mk]).await }
                })
                .await
            {
                return Ok(signed);
            }
            if let Some(thumb) = live_thumb.filter(|t| !t.trim().is_empty()) {
                if thumb.contains('=') {
                    return Ok(thumb);
                }
                let suf = if is_video { "=dv" } else { "=d" };
                return Ok(format!("{thumb}{suf}"));
            }
        }

        // 3. Legacy fallback using the recorded media_key directly in locked context.
        let mk1 = media_key.to_string();
        match self
            .state
            .rpc_with_refresh(&self.email, move |rpc| {
                let mk = mk1.clone();
                async move { rpc.get_item_info_locked(&mk).await }
            })
            .await
        {
            Ok(info) => {
                if let Some(u) = info.download_original_url.or(info.download_url) {
                    return Ok(u);
                }
                if let Some(ref thumb) = info.thumb {
                    if !thumb.contains('=') {
                        let suf = if is_video || info.duration.unwrap_or(0) > 0 {
                            "=dv"
                        } else {
                            "=d"
                        };
                        return Ok(format!("{thumb}{suf}"));
                    }
                }
            }
            Err(e) => {
                last_err = Some(e);
            }
        }
        let mk2 = media_key.to_string();
        if let Ok(Some(signed)) = self
            .state
            .rpc_with_refresh(&self.email, move |rpc| {
                let mk = mk2.clone();
                async move { rpc.get_download_url_locked(&[mk]).await }
            })
            .await
        {
            return Ok(signed);
        }
        if let Some(eph) = self.state.ephemeral_thumb_url(media_key).await {
            if !eph.trim().is_empty() {
                if eph.contains('=') {
                    return Ok(eph);
                }
                let suf = if is_video { "=dv" } else { "=d" };
                return Ok(format!("{eph}{suf}"));
            }
        }
        Err(rpc_api_err(
            "locked_download",
            last_err.unwrap_or_else(|| format!("no download URL for locked item {media_key}")),
        ))
    }

    async fn resolve_download_url(&self, media_key: &str) -> Result<String, ReclaimError> {
        let mk = media_key.to_string();
        let info = self
            .state
            .rpc_with_refresh(&self.email, move |rpc| {
                let mk = mk.clone();
                async move { rpc.get_item_info(&mk, None, None).await }
            })
            .await
            .map_err(|m| rpc_api_err("VrseUb", m))?;
        if let Some(u) = info.download_original_url.or(info.download_url) {
            return Ok(u);
        }
        let mk_dl = media_key.to_string();
        if let Ok(Some(signed)) = self
            .state
            .rpc_with_refresh(&self.email, move |rpc| {
                let mk = mk_dl.clone();
                async move { rpc.get_download_url(&[mk], None).await }
            })
            .await
        {
            return Ok(signed);
        }
        if let Some(ref thumb) = info.thumb {
            if !thumb.contains('=') {
                let suf = if info.duration.unwrap_or(0) > 0 {
                    "=dv"
                } else {
                    "=d"
                };
                return Ok(format!("{thumb}{suf}"));
            }
        }
        if let Some(eph) = self.state.ephemeral_thumb_url(media_key).await {
            if !eph.contains('=') {
                let suf = if info.duration.unwrap_or(0) > 0 {
                    "=dv"
                } else {
                    "=d"
                };
                return Ok(format!("{eph}{suf}"));
            }
        }
        Err(ReclaimError::SafetyViolation(format!(
            "no download URL for {media_key}"
        )))
    }

    async fn fetch_item_metadata(
        &self,
        media_key: &str,
    ) -> Result<(Vec<String>, Option<String>), ReclaimError> {
        let mk = media_key.to_string();
        let ext = self
            .state
            .rpc_with_refresh(&self.email, move |rpc| {
                let mk = mk.clone();
                async move { rpc.get_item_info_ext(&mk, None).await }
            })
            .await
            .map_err(|m| rpc_api_err("fDcn4b", m))?;
        let albums = ext.albums.into_iter().map(|a| a.media_key).collect();
        Ok((albums, ext.description_full))
    }

    async fn download_to_with_progress(
        &self,
        url: &str,
        dest: &Path,
        mut on_progress: Box<dyn FnMut(u64, Option<u64>) + Send>,
    ) -> Result<u64, ReclaimError> {
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut last_err = String::new();
        for attempt in 0..2 {
            let client = self
                .state
                .ensure_media_client(&self.email, attempt == 1)
                .await
                .map_err(|m| rpc_api_err("download_client", m))?;
            let resp = match client.get(url).header(reqwest::header::USER_AGENT, RECLAIM_DL_UA).send().await {
                Ok(r) => r,
                Err(e) => {
                    last_err = e.to_string();
                    continue;
                }
            };
            let status = resp.status();
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_lowercase();
            if !status.is_success() || content_type.contains("text/html") {
                last_err = format!("HTTP {} ({})", status.as_u16(), content_type);
                let should_retry = attempt == 0
                    && status.as_u16() != 404
                    && (status.as_u16() == 401
                        || status.as_u16() == 403
                        || content_type.contains("text/html"));
                if should_retry {
                    continue;
                }
                return Err(rpc_api_err("download_original", last_err));
            }

            let total = resp.content_length();
            on_progress(0, total);
            let raw_file = tokio::fs::File::create(dest).await?;
            let mut file = BufWriter::with_capacity(256 * 1024, raw_file);
            let mut stream = resp.bytes_stream();
            let mut written = 0u64;
            let mut last_emit = 0u64;
            let mut stream_err: Option<ReclaimError> = None;

            while let Some(chunk) = stream.next().await {
                match chunk {
                    Ok(bytes) => {
                        self.state.bandwidth.download.consume(bytes.len()).await;
                        if let Err(e) = file.write_all(&bytes).await {
                            stream_err = Some(e.into());
                            break;
                        }
                        written += bytes.len() as u64;
                        if written.saturating_sub(last_emit) >= 262_144 {
                            last_emit = written;
                            on_progress(written, total);
                        }
                    }
                    Err(e) => {
                        stream_err = Some(ReclaimError::Rpc(RpcError::Http(e)));
                        break;
                    }
                }
            }
            if let Some(err) = stream_err {
                drop(file);
                let _ = tokio::fs::remove_file(dest).await;
                last_err = err.to_string();
                if attempt == 0 {
                    continue;
                }
                return Err(err);
            }
            if let Err(e) = file.flush().await {
                drop(file);
                let _ = tokio::fs::remove_file(dest).await;
                return Err(e.into());
            }
            on_progress(written, total.or(Some(written)));
            return Ok(written);
        }
        let _ = tokio::fs::remove_file(dest).await;
        Err(rpc_api_err("download_original", last_err))
    }

    async fn move_to_trash(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
        let dks = dedup_keys.to_vec();
        self.state
            .rpc_with_refresh(&self.email, move |rpc| {
                let dks = dks.clone();
                async move { rpc.move_items_to_trash(&dks).await }
            })
            .await
            .map_err(|m| rpc_api_err("XwAOJf", m))
    }

    async fn move_to_trash_locked(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
        if dedup_keys.is_empty() {
            return Ok(());
        }
        // Google Photos returns HTTP 200 without trashing when `XwAOJf` (`source-path=/`) is called
        // on items that are still inside Locked Folder. Always verify via `swbisb` which keys are
        // genuinely in the normal library first, unlock any remaining locked keys via `Pp2Xxe`,
        // confirm they appeared in the normal library, trash via `XwAOJf`, and verify removal.
        let mut unique: Vec<String> = Vec::with_capacity(dedup_keys.len());
        let mut seen = std::collections::HashSet::new();
        for dk in dedup_keys {
            let t = dk.trim();
            if !t.is_empty() && seen.insert(t.to_string()) {
                unique.push(t.to_string());
            }
        }
        if unique.is_empty() {
            return Ok(());
        }

        let lookup_normal = |keys: &[String]| {
            let this = self.clone();
            let mut req_hashes: Vec<String> = Vec::with_capacity(keys.len());
            let mut seen_hashes = std::collections::HashSet::new();
            let mut hash_to_dk: std::collections::HashMap<String, Vec<String>> =
                std::collections::HashMap::new();
            for dk in keys {
                if let Some(h) = crate::state::dedup_key_to_sha1_b64(dk) {
                    hash_to_dk.entry(h.clone()).or_default().push(dk.clone());
                    if seen_hashes.insert(h.clone()) {
                        req_hashes.push(h);
                    }
                }
            }
            async move {
                let mut found = std::collections::HashSet::new();
                for chunk in req_hashes.chunks(100) {
                    let h = chunk.to_vec();
                    let matches = this
                        .state
                        .rpc_with_refresh(&this.email, move |rpc| {
                            let h = h.clone();
                            async move { rpc.get_remote_matches_by_hash(&h).await }
                        })
                        .await
                        .map_err(|m| rpc_api_err("swbisb", m))?;
                    for m in matches {
                        if let Some(dk) = m
                            .dedup_key
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            found.insert(dk.to_string());
                        } else {
                            let norm = crate::state::dedup_key_to_sha1_b64(&m.hash)
                                .unwrap_or_else(|| crate::state::dedup_key_to_standard_b64(&m.hash));
                            if let Some(dks) = hash_to_dk.get(&m.hash).or_else(|| hash_to_dk.get(&norm))
                            {
                                if dks.len() == 1 {
                                    found.insert(dks[0].clone());
                                }
                            }
                        }
                    }
                }
                Ok::<std::collections::HashSet<String>, ReclaimError>(found)
            }
        };

        let pre_unlock_normal = lookup_normal(&unique).await?;
        let mut in_normal = pre_unlock_normal.clone();
        let need_unlock: Vec<String> = unique
            .iter()
            .filter(|dk| !in_normal.contains(*dk))
            .cloned()
            .collect();

        if !need_unlock.is_empty() {
            let _ = self
                .state
                .db
                .add_pending_relock(&self.email, &need_unlock, "reclaim_trash");
            let dks_unlock = need_unlock.clone();
            self.state
                .rpc_with_refresh(&self.email, move |rpc| {
                    let dks = dks_unlock.clone();
                    async move { rpc.remove_from_locked_folder(&dks).await }
                })
                .await
                .map_err(|m| rpc_api_err("Pp2Xxe", m))?;

            for delay_ms in [0u64, 350, 900] {
                if delay_ms > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                }
                let pending_check: Vec<String> = need_unlock
                    .iter()
                    .filter(|dk| !in_normal.contains(*dk))
                    .cloned()
                    .collect();
                if pending_check.is_empty() {
                    break;
                }
                let newly_found = lookup_normal(&pending_check).await?;
                in_normal.extend(newly_found);
            }
        }

        let mut trashed_keys = std::collections::HashSet::new();
        let to_trash =
            resolve_locked_trash_targets(&unique, &pre_unlock_normal, &in_normal, None);
        if !to_trash.is_empty() {
            self.move_to_trash(&to_trash).await?;
            // Confirm trashed keys actually left the normal library (never falsely trust HTTP 200).
            let still_normal_all = lookup_normal(&to_trash).await?;
            let still_normal_count = to_trash
                .iter()
                .filter(|k| still_normal_all.contains(*k))
                .count();
            if still_normal_count > 0 {
                return Err(ReclaimError::SafetyViolation(format!(
                    "Move to Trash did not remove {still_normal_count} unlocked item(s) from the library; refusing to mark them trashed."
                )));
            }
            trashed_keys.extend(to_trash);
        }

        // If any original locked item was not matched by exact key or fresh post-unlock alias,
        // inspect live Locked Folder to catch pre-existing `:timestamp_hex` renamed copies and
        // ensure no original remained stranded inside Locked Folder.
        if trashed_keys.len() < unique.len() {
            if let Some(live_locked) = self.list_locked_dedup_keys().await? {
                let stranded: Vec<&String> = unique
                    .iter()
                    .filter(|dk| live_locked.contains(*dk))
                    .collect();
                if !stranded.is_empty() {
                    return Err(ReclaimError::SafetyViolation(format!(
                        "{} Locked Folder item(s) could not be unlocked and moved to Trash; refusing to re-upload duplicates.",
                        stranded.len()
                    )));
                }
                let extra_aliases: Vec<String> = resolve_locked_trash_targets(
                    &unique,
                    &pre_unlock_normal,
                    &in_normal,
                    Some(&live_locked),
                )
                .into_iter()
                .filter(|k| !trashed_keys.contains(k))
                .collect();
                if !extra_aliases.is_empty() {
                    self.move_to_trash(&extra_aliases).await?;
                    let still_normal_all = lookup_normal(&extra_aliases).await?;
                    let still_normal_count = extra_aliases
                        .iter()
                        .filter(|k| still_normal_all.contains(*k))
                        .count();
                    if still_normal_count > 0 {
                        return Err(ReclaimError::SafetyViolation(format!(
                            "Move to Trash did not remove {still_normal_count} renamed unlocked item(s) from the library; refusing to mark them trashed."
                        )));
                    }
                }
            }
        }

        let _ = self.state.db.remove_pending_relock(&self.email, &unique);
        Ok(())
    }

    async fn list_locked_dedup_keys(
        &self,
    ) -> Result<Option<std::collections::HashSet<String>>, ReclaimError> {
        let mut live_dks = std::collections::HashSet::new();
        let mut page_id: Option<String> = None;
        let mut visited = std::collections::HashSet::new();
        for _ in 0..500 {
            if let Some(ref pid) = page_id {
                if !visited.insert(pid.clone()) {
                    break;
                }
            }
            let pid_req = page_id.clone();
            let page = self
                .state
                .rpc_with_refresh(&self.email, move |rpc| {
                    let p = pid_req.clone();
                    async move { rpc.get_locked_folder_items(p.as_deref()).await }
                })
                .await
                .map_err(|m| rpc_api_err("nMFwOc", m))?;
            for it in page.items {
                if let Some(dk) = it.dedup_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    live_dks.insert(dk.to_string());
                }
            }
            page_id = page.next_page_id.filter(|s| !s.is_empty());
            if page_id.is_none() {
                break;
            }
        }
        Ok(Some(live_dks))
    }

    async fn delete_permanently(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
        let dks = dedup_keys.to_vec();
        self.state
            .rpc_with_refresh(&self.email, move |rpc| {
                let dks = dks.clone();
                async move { rpc.delete_permanently_from_trash(&dks).await }
            })
            .await
            .map_err(|m| rpc_api_err("XwAOJf", m))
    }

    async fn is_trash_empty(&self) -> Result<bool, ReclaimError> {
        let page = self
            .state
            .rpc_with_refresh(&self.email, |rpc| async move { rpc.get_trash_items(None).await })
            .await
            .map_err(|m| rpc_api_err("zy0IHe", m))?;
        Ok(page.items.is_empty())
    }

    async fn add_to_album(&self, media_keys: &[String], album_key: &str) -> Result<(), ReclaimError> {
        let mks = media_keys.to_vec();
        let ak = album_key.to_string();
        self.state
            .rpc_with_refresh(&self.email, move |rpc| {
                let mks = mks.clone();
                let ak = ak.clone();
                async move { rpc.add_items_to_album(&mks, &ak).await }
            })
            .await
            .map_err(|m| rpc_api_err("E1Cajb", m))
    }

    async fn resolve_dedup_key(&self, media_key: &str) -> Result<Option<String>, ReclaimError> {
        let mk = media_key.to_string();
        let info = self
            .state
            .rpc_with_refresh(&self.email, move |rpc| {
                let mk = mk.clone();
                async move { rpc.get_item_info(&mk, None, None).await }
            })
            .await
            .map_err(|m| rpc_api_err("VrseUb", m))?;
        Ok(info.dedup_key.filter(|s| !s.is_empty()))
    }

    async fn resolve_uploaded_batch(
        &self,
        items: &[(String, Option<String>)],
    ) -> std::collections::HashMap<String, (String, Option<i64>)> {
        let mut out: std::collections::HashMap<String, (String, Option<i64>)> =
            std::collections::HashMap::with_capacity(items.len());
        if items.is_empty() {
            return out;
        }

        // Fast path: 1 single swbisb RPC resolves uploaded items' dedup_key + cloud timestamp.
        // Only accept matches whose media_key matches a requested upload (or when media_key is absent),
        // so stale/ghost swbisb(3,0) entries with a different media_key fall through to VrseUb.
        let requested_mks: std::collections::HashSet<String> = items
            .iter()
            .map(|(mk, _)| mk.clone())
            .filter(|mk| !mk.is_empty())
            .collect();
        let mut hash_to_mks: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        let mut hashes: Vec<String> = Vec::new();
        for (mk, h_opt) in items {
            if let Some(h) = h_opt.as_deref().filter(|s| !s.is_empty()) {
                let entry = hash_to_mks.entry(h.to_string()).or_default();
                if entry.is_empty() {
                    hashes.push(h.to_string());
                }
                entry.push(mk.clone());
            }
        }
        if !hashes.is_empty() {
            for hash_chunk in hashes.chunks(100) {
                let req = hash_chunk.to_vec();
                if let Ok(matches) = self
                    .state
                    .rpc_with_refresh(&self.email, move |rpc| {
                        let req = req.clone();
                        async move { rpc.get_remote_matches_by_hash(&req).await }
                    })
                    .await
                {
                    apply_swbisb_matches(&matches, &requested_mks, &hash_to_mks, &mut out);
                }
            }
        }

        // Fallback: VrseUb concurrently ONLY for any media_key missed by swbisb
        let missing: Vec<String> = items
            .iter()
            .map(|(mk, _)| mk)
            .filter(|mk| !mk.is_empty() && !out.contains_key(*mk))
            .cloned()
            .collect();
        if !missing.is_empty() {
            let mut stream = futures_util::stream::iter(missing)
                .map(|mk| async move {
                    let mk_req = mk.clone();
                    let info = self
                        .state
                        .rpc_with_refresh(&self.email, move |rpc| {
                            let mk_i = mk_req.clone();
                            async move { rpc.get_item_info(&mk_i, None, None).await }
                        })
                        .await
                        .ok();
                    (
                        mk,
                        info.and_then(|i| {
                            i.dedup_key
                                .filter(|s| !s.is_empty())
                                .map(|dk| (dk, i.timestamp))
                        }),
                    )
                })
                .buffer_unordered(6);
            while let Some((mk, resolved)) = stream.next().await {
                if let Some(pair) = resolved {
                    out.insert(mk, pair);
                }
            }
        }
        out
    }

    async fn resolve_locked_uploaded_batch(
        &self,
        items: &[(String, Option<String>)],
    ) -> std::collections::HashMap<String, (String, Option<i64>)> {
        let mut out: std::collections::HashMap<String, (String, Option<i64>)> =
            std::collections::HashMap::with_capacity(items.len());
        let mut hash_to_mks: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        let mut hashes: Vec<String> = Vec::new();
        for (mk, h_opt) in items {
            if let Some(h) = h_opt.as_deref().filter(|s| !s.is_empty()) {
                let entry = hash_to_mks.entry(h.to_string()).or_default();
                if entry.is_empty() {
                    hashes.push(h.to_string());
                }
                entry.push(mk.clone());
            }
        }
        for hash_chunk in hashes.chunks(100) {
            let req = hash_chunk.to_vec();
            if let Ok(matches) = self
                .state
                .rpc_with_refresh(&self.email, move |rpc| {
                    let req = req.clone();
                    async move { rpc.get_remote_matches_by_hash_including_locked(&req).await }
                })
                .await
            {
                for m in matches {
                    let Some(dk) = m.dedup_key.filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    if let Some(mk) = m.media_key.filter(|s| !s.is_empty()) {
                        out.entry(mk).or_insert_with(|| (dk.clone(), m.timestamp));
                    }
                    let norm = crate::state::dedup_key_to_sha1_b64(&m.hash)
                        .unwrap_or_else(|| crate::state::dedup_key_to_standard_b64(&m.hash));
                    if let Some(mks) = hash_to_mks.get(&m.hash).or_else(|| hash_to_mks.get(&norm)) {
                        for mk in mks {
                            out.entry(mk.clone()).or_insert_with(|| (dk.clone(), m.timestamp));
                        }
                    }
                }
            }
        }
        out
    }

    async fn set_favorite(&self, dedup_key: &str, favorite: bool) -> Result<(), ReclaimError> {
        let dk = dedup_key.to_string();
        self.state
            .rpc_with_refresh(&self.email, move |rpc| {
                let dk = dk.clone();
                async move { rpc.set_favorite(&[dk], favorite).await }
            })
            .await
            .map_err(|m| rpc_api_err("Ftfh0", m))
    }

    async fn set_favorites_batch(
        &self,
        dedup_keys: &[String],
        favorite: bool,
    ) -> Result<(), ReclaimError> {
        if dedup_keys.is_empty() {
            return Ok(());
        }
        let dks = dedup_keys.to_vec();
        self.state
            .rpc_with_refresh(&self.email, move |rpc| {
                let dks = dks.clone();
                async move { rpc.set_favorite(&dks, favorite).await }
            })
            .await
            .map_err(|m| rpc_api_err("Ftfh0", m))
    }

    async fn set_archive(&self, dedup_key: &str, archived: bool) -> Result<(), ReclaimError> {
        let dk = dedup_key.to_string();
        self.state
            .rpc_with_refresh(&self.email, move |rpc| {
                let dk = dk.clone();
                async move { rpc.set_archive(&[dk], archived).await }
            })
            .await
            .map_err(|m| rpc_api_err("w7TP3c", m))
    }

    async fn set_archives_batch(
        &self,
        dedup_keys: &[String],
        archived: bool,
    ) -> Result<(), ReclaimError> {
        if dedup_keys.is_empty() {
            return Ok(());
        }
        let dks = dedup_keys.to_vec();
        self.state
            .rpc_with_refresh(&self.email, move |rpc| {
                let dks = dks.clone();
                async move { rpc.set_archive(&dks, archived).await }
            })
            .await
            .map_err(|m| rpc_api_err("w7TP3c", m))
    }

    async fn set_description(&self, dedup_key: &str, description: &str) -> Result<(), ReclaimError> {
        let dk = dedup_key.to_string();
        let desc = description.to_string();
        self.state
            .rpc_with_refresh(&self.email, move |rpc| {
                let dk = dk.clone();
                let desc = desc.clone();
                async move { rpc.set_item_description(&dk, &desc).await }
            })
            .await
            .map_err(|m| rpc_api_err("AQNONd", m))
    }

    async fn set_timestamp(
        &self,
        dedup_key: &str,
        ts_sec: i64,
        tz_sec: i64,
    ) -> Result<(), ReclaimError> {
        let dk = dedup_key.to_string();
        self.state
            .rpc_with_refresh(&self.email, move |rpc| {
                let dk = dk.clone();
                async move { rpc.set_items_timestamp(&[(dk, ts_sec, tz_sec)]).await }
            })
            .await
            .map_err(|m| rpc_api_err("DaSgWe", m))
    }

    async fn set_timestamps_batch(
        &self,
        entries: &[(String, i64, i64)],
    ) -> Result<(), ReclaimError> {
        for chunk in entries.chunks(100) {
            let batch = chunk.to_vec();
            self.state
                .rpc_with_refresh(&self.email, move |rpc| {
                    let batch = batch.clone();
                    async move { rpc.set_items_timestamp(&batch).await }
                })
                .await
                .map_err(|m| rpc_api_err("DaSgWe", m))?;
        }
        Ok(())
    }

    async fn move_to_locked_folder(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
        let dks = dedup_keys.to_vec();
        self.state
            .rpc_with_refresh(&self.email, move |rpc| {
                let dks = dks.clone();
                async move { rpc.move_to_locked_folder(&dks).await }
            })
            .await
            .map_err(|m| rpc_api_err("StLnCe", m))?;
        self.state
            .mark_locked_items_zero_quota_batch(&self.email, dedup_keys)
            .await;
        Ok(())
    }

    async fn move_to_locked_folder_checked(
        &self,
        dedup_keys: &[String],
    ) -> Result<Vec<String>, ReclaimError> {
        let dks = dedup_keys.to_vec();
        let (_ok, not_found) = self
            .state
            .rpc_with_refresh(&self.email, move |rpc| {
                let dks = dks.clone();
                async move { rpc.move_to_locked_folder_detailed(&dks).await }
            })
            .await
            .map_err(|m| rpc_api_err("StLnCe", m))?;
        let nf_set: std::collections::HashSet<&str> =
            not_found.iter().map(|s| s.trim()).collect();
        let succeeded: Vec<String> = dedup_keys
            .iter()
            .filter(|dk| !nf_set.contains(dk.trim()))
            .cloned()
            .collect();
        if !succeeded.is_empty() {
            self.state
                .mark_locked_items_zero_quota_batch(&self.email, &succeeded)
                .await;
        }
        Ok(not_found)
    }
}

fn apply_swbisb_matches(
    matches: &[crate::rpc::types::RemoteMatch],
    requested_mks: &std::collections::HashSet<String>,
    hash_to_mks: &std::collections::HashMap<String, Vec<String>>,
    out: &mut std::collections::HashMap<String, (String, Option<i64>)>,
) {
    for m in matches {
        let Some(dk) = m.dedup_key.as_deref().filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(mk) = m.media_key.as_deref().filter(|s| !s.is_empty()) {
            // Reject stale/ghost swbisb(3,0) matches pointing at a different media_key so the
            // caller falls back to VrseUb using the freshly uploaded media_key.
            if requested_mks.contains(mk) {
                out.insert(mk.to_string(), (dk.to_string(), m.timestamp));
            }
            continue;
        }
        let norm = crate::state::dedup_key_to_sha1_b64(&m.hash)
            .unwrap_or_else(|| crate::state::dedup_key_to_standard_b64(&m.hash));
        if let Some(mks) = hash_to_mks.get(&m.hash).or_else(|| hash_to_mks.get(&norm)) {
            for mk in mks {
                out.entry(mk.clone())
                    .or_insert_with(|| (dk.to_string(), m.timestamp));
            }
        }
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

fn emit_progress(cb: &Option<ReclaimProgressCallback>, ev: ReclaimProgressEvent) {
    if let Some(f) = cb {
        f(ev);
    }
}

pub fn is_network_error_msg(msg: &str) -> bool {
    let m = msg.to_lowercase();
    [
        "connect",
        "timeout",
        "timed out",
        "dns",
        "network",
        "unreachable",
        "reset by peer",
        "broken pipe",
        "eof",
        "failed to lookup",
        "error sending request",
    ]
    .iter()
    .any(|k| m.contains(k))
}

fn is_network_error(err: &ReclaimError) -> bool {
    matches!(err, ReclaimError::Rpc(crate::rpc::RpcError::Http(_)))
        || is_network_error_msg(&err.to_string())
}

fn is_not_found_error(err: &ReclaimError) -> bool {
    let s = err.to_string();
    let lower = s.to_lowercase();
    s.contains("code=Some(5)")
        || s.contains("error 5 for VrseUb")
        || lower.contains("not_found")
        || lower.contains("not found")
}

/// Returns `true` when all Phase 1 items are finished and Phase 2 items remain
/// (including items that failed during Phase 2 upload while their verified local copy
/// still exists on disk).
/// Safely checkpoints a job immediately after an instant Pause or permanent Stop interrupt.
/// On Pause (`cancel_permanently = false`), in-flight item states revert to their last safe
/// resumable checkpoint while keeping completed items untouched. On permanent Stop
/// (`cancel_permanently = true`), the job transitions to `"cancelled"` (non-resumable) without
/// deleting local staging files so nothing already in Trash/Phase 2 is lost.
pub fn checkpoint_interrupted_job(
    db: &Database,
    job_id: &str,
    cancel_permanently: bool,
) -> Result<ReclaimJobRecord, ReclaimError> {
    let job = db
        .get_reclaim_job(job_id)?
        .ok_or_else(|| ReclaimError::JobNotFound(job_id.to_string()))?;
    if matches!(job.status.as_str(), "done" | "cancelled") {
        return Ok(job);
    }
    if !cancel_permanently {
        let items = db.list_reclaim_items(job_id)?;
        for it in items {
            let has_local_file = it.local_sha1.is_some()
                && it
                    .local_path
                    .as_deref()
                    .is_some_and(|p| Path::new(p).is_file());
            let revert_to = match it.state.as_str() {
                "downloading" => Some("pending"),
                "trashing" => Some(if has_local_file { "exif_fixed" } else { "pending" }),
                "reuploading" | "restoring" | "restoring_albums" => {
                    Some(if has_local_file {
                        "await_trash_purge"
                    } else {
                        "pending"
                    })
                }
                _ => None,
            };
            if let Some(next_state) = revert_to {
                db.update_reclaim_item(it.id, next_state, None, None, None, None)?;
            }
        }
    }
    let _ = db.reconcile_reclaim_job_counts(job_id);
    let next_status = if cancel_permanently {
        "cancelled"
    } else {
        "paused"
    };
    db.update_reclaim_job_status(job_id, next_status)?;
    Ok(db.get_reclaim_job(job_id)?.unwrap_or(job))
}

pub fn should_resume_phase2(items: &[ReclaimItemRecord]) -> bool {
    let has_phase1 = items.iter().any(|i| {
        matches!(
            i.state.as_str(),
            "pending" | "downloading" | "verified" | "exif_fixed" | "trashing"
        ) || (i.state == "failed"
            && (i.local_sha1.is_none()
                || !i
                    .local_path
                    .as_deref()
                    .is_some_and(|p| Path::new(p).is_file())))
    });
    let has_phase2 = items.iter().any(|i| {
        matches!(
            i.state.as_str(),
            "await_trash_purge" | "reuploading" | "restoring" | "restoring_albums"
        ) || (i.state == "failed"
            && i.local_sha1.is_some()
            && i.local_path
                .as_deref()
                .is_some_and(|p| Path::new(p).is_file()))
    });
    !has_phase1 && has_phase2
}

pub fn create_job_from_space_consuming(
    db: &Database,
    account_email: &str,
    explicit_keys: Option<&[String]>,
) -> Result<ReclaimJobRecord, ReclaimError> {
    let mut items: Vec<PhotoRecord> = db.list_space_consuming_keys(account_email)?;
    if let Some(keys) = explicit_keys {
        if !keys.is_empty() {
            let key_set: std::collections::HashSet<&str> =
                keys.iter().map(|s| s.as_str()).collect();
            items.retain(|i| key_set.contains(i.media_key.as_str()));
        }
    }
    if items.is_empty() {
        return Err(ReclaimError::SafetyViolation(
            "No space-consuming items found. Run Sync Library first.".to_string(),
        ));
    }
    Ok(db.create_reclaim_job(account_email, &items)?)
}

/// Runs Phase 1 of the Reclaimer pipeline:
/// `pending -> downloading -> verified -> exif_fixed -> trashing -> await_trash_purge`
/// Downloads and verifies items concurrently (`concurrency` workers clamped `1..=16`),
/// embeds timestamps in 50-item ExifTool batches (with per-item fallback on error),
/// and moves verified items to Trash in parallel 250-item batches.
/// Enforces the hard safety invariant: NEVER moves an item to Trash unless its local file
/// exists, is non-empty, passes magic-header validation, and has a recorded SHA-1 hash.
#[allow(clippy::too_many_arguments)]
pub async fn run_reclaim_stage_to_trash(
    db: &Database,
    cloud: &dyn ReclaimCloudClient,
    exiftool_path: Option<&Path>,
    staging_root: &Path,
    job_id: &str,
    pause_flag: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
    default_tz_hours: i32,
    concurrency: usize,
    on_progress: Option<ReclaimProgressCallback>,
) -> Result<ReclaimJobRecord, ReclaimError> {
    const EXIF_BATCH_SIZE: usize = 50;
    const TRASH_BATCH_SIZE: usize = 250;
    let workers = concurrency.clamp(1, 16);

    let job = db
        .get_reclaim_job(job_id)?
        .ok_or_else(|| ReclaimError::JobNotFound(job_id.to_string()))?;
    let job_dir = staging_root.join(job_id);
    std::fs::create_dir_all(&job_dir)?;
    db.update_reclaim_job_status(job_id, "running")?;

    let items = db.list_reclaim_items(job_id)?;
    let total = items.len() as i64;
    let completed = items.iter().filter(|i| i.state == "done").count() as i64;
    let initial_failed = items.iter().filter(|i| i.state == "failed").count() as i64;
    let failed_cnt = Arc::new(AtomicI64::new(initial_failed));
    let skipped_cnt = Arc::new(AtomicI64::new(0));
    let offline_flag = Arc::new(AtomicBool::new(false));

    let mut download_queue: Vec<(ReclaimItemRecord, PathBuf, String)> = Vec::new();
    let mut exif_queue: Vec<(ReclaimItemRecord, PathBuf, String)> = Vec::new();
    let mut verified_for_trash: Vec<ReclaimItemRecord> = Vec::new();

    for item in items {
        if matches!(
            item.state.as_str(),
            "done"
                | "skipped"
                | "trashed"
                | "await_trash_purge"
                | "reuploading"
                | "restoring"
                | "restoring_albums"
        ) {
            continue;
        }
        let display_name = if item.filename.is_empty() {
            item.media_key.clone()
        } else {
            item.filename.clone()
        };
        let local_path = if let Some(existing) = &item.local_path {
            PathBuf::from(existing)
        } else {
            let safe_name = sanitize_filename(&item.filename, &item.media_key);
            job_dir.join(format!("{}_{}", item.id, safe_name))
        };
        match item.state.as_str() {
            "exif_fixed" => {
                // Never advance to Trash if the verified local copy disappeared during a crash.
                if item.local_sha1.is_some() && local_path.is_file() {
                    let mut updated = item.clone();
                    updated.local_path = Some(local_path.to_string_lossy().to_string());
                    verified_for_trash.push(updated);
                } else {
                    let _ = db.update_reclaim_item(item.id, "pending", None, None, None, None);
                    download_queue.push((item, local_path, display_name));
                }
            }
            "verified" => {
                if item.local_sha1.is_some() && local_path.is_file() {
                    exif_queue.push((item, local_path, display_name));
                } else {
                    let _ = db.update_reclaim_item(item.id, "pending", None, None, None, None);
                    download_queue.push((item, local_path, display_name));
                }
            }
            "failed" => {
                // Retry failed Phase 1 items safely: reuse verified local file if present.
                failed_cnt.fetch_sub(1, Ordering::Relaxed);
                let _ = db.update_reclaim_item(item.id, "pending", None, None, None, None);
                if item.local_sha1.is_some() && local_path.is_file() {
                    exif_queue.push((item, local_path, display_name));
                } else {
                    download_queue.push((item, local_path, display_name));
                }
            }
            _ => {
                download_queue.push((item, local_path, display_name));
            }
        }
    }

    // Stage 1A: Concurrent metadata snapshot + URL resolution + download + magic/SHA-1 verify
    if !download_queue.is_empty() {
        let mut dl_stream = futures_util::stream::iter(download_queue)
            .map(|(item, local_path, display_name)| {
                let db_w = db.clone();
                let pause_w = pause_flag.clone();
                let stop_w = stop_flag.clone();
                let offline_w = offline_flag.clone();
                let failed_w = failed_cnt.clone();
                let skipped_w = skipped_cnt.clone();
                let cb_w = on_progress.clone();
                let jid = job_id.to_string();
                async move {
                    if stop_w.load(Ordering::Relaxed)
                        || pause_w.load(Ordering::Relaxed)
                        || offline_w.load(Ordering::Relaxed)
                    {
                        return Ok::<Option<(ReclaimItemRecord, PathBuf, String)>, ReclaimError>(None);
                    }

                    db_w.update_reclaim_item(item.id, "downloading", None, None, None, None)?;
                    emit_progress(
                        &cb_w,
                        ReclaimProgressEvent {
                            job_id: jid.clone(),
                            status: "running".to_string(),
                            item_id: Some(item.id),
                            filename: Some(display_name.clone()),
                            is_video: item.is_video,
                            step: "downloading".to_string(),
                            item_percent: 0,
                            downloaded_bytes: 0,
                            total_bytes: (item.size_bytes > 0).then_some(item.size_bytes as u64),
                            completed,
                            failed: failed_w.load(Ordering::Relaxed),
                            total,
                            message: format!("Downloading {display_name}"),
                        },
                    );

                    // Fetch metadata snapshot and download URL concurrently.
                    // Locked Folder items do not belong to albums and reject fDcn4b, so skip metadata RPC for them.
                    let (meta_res, url_res) = if item.is_locked {
                        (
                            Ok((Vec::new(), None)),
                            cloud
                                .resolve_download_url_for(
                                    &item.media_key,
                                    &item.dedup_key,
                                    true,
                                    item.is_video,
                                    false,
                                )
                                .await,
                        )
                    } else {
                        tokio::join!(
                            cloud.fetch_item_metadata(&item.media_key),
                            cloud.resolve_download_url_for(
                                &item.media_key,
                                &item.dedup_key,
                                false,
                                item.is_video,
                                false,
                            ),
                        )
                    };
                    if let Ok((fetched_albums, fetched_desc)) = meta_res {
                        let mut merged: BTreeSet<String> = item.album_keys.iter().cloned().collect();
                        for a in fetched_albums {
                            merged.insert(a);
                        }
                        let merged_vec: Vec<String> = merged.into_iter().collect();
                        let desc_opt = fetched_desc.as_deref().filter(|s| !s.trim().is_empty());
                        let _ = db_w.update_reclaim_item_metadata(item.id, &merged_vec, desc_opt);
                    }

                    let url = match url_res {
                        Ok(u) => u,
                        Err(e) => {
                            if is_network_error(&e) {
                                offline_w.store(true, Ordering::Relaxed);
                                let _ = db_w.update_reclaim_item(
                                    item.id,
                                    "pending",
                                    None,
                                    None,
                                    None,
                                    Some("paused: network offline"),
                                );
                                return Ok(None);
                            }
                            if !item.is_locked && is_not_found_error(&e) {
                                let _ = db_w.delete_media_by_keys(std::slice::from_ref(&item.media_key));
                                let note = "Already deleted or reclaimed on cloud (cleaned from local cache)";
                                let _ = db_w.update_reclaim_item(
                                    item.id,
                                    "skipped",
                                    None,
                                    None,
                                    None,
                                    Some(note),
                                );
                                skipped_w.fetch_add(1, Ordering::Relaxed);
                                emit_progress(
                                    &cb_w,
                                    ReclaimProgressEvent {
                                        job_id: jid,
                                        status: "running".to_string(),
                                        item_id: Some(item.id),
                                        filename: Some(display_name),
                                        is_video: item.is_video,
                                        step: "skipped".to_string(),
                                        item_percent: 100,
                                        downloaded_bytes: 0,
                                        total_bytes: None,
                                        completed,
                                        failed: failed_w.load(Ordering::Relaxed),
                                        total,
                                        message: note.to_string(),
                                    },
                                );
                                return Ok(None);
                            }
                            let f = failed_w.fetch_add(1, Ordering::Relaxed) + 1;
                            let _ = db_w.update_reclaim_item(
                                item.id,
                                "failed",
                                None,
                                None,
                                None,
                                Some(&e.to_string()),
                            );
                            emit_progress(
                                &cb_w,
                                ReclaimProgressEvent {
                                    job_id: jid,
                                    status: "running".to_string(),
                                    item_id: Some(item.id),
                                    filename: Some(display_name),
                                    is_video: item.is_video,
                                    step: "failed".to_string(),
                                    item_percent: 0,
                                    downloaded_bytes: 0,
                                    total_bytes: None,
                                    completed,
                                    failed: f,
                                    total,
                                    message: e.to_string(),
                                },
                            );
                            return Ok(None);
                        }
                    };

                    let mut dl_res = {
                        let cb_dl = cb_w.clone();
                        let jid_dl = jid.clone();
                        let fn_dl = display_name.clone();
                        let item_id = item.id;
                        let is_vid = item.is_video;
                        let fallback_total = (item.size_bytes > 0).then_some(item.size_bytes as u64);
                        let failed_dl = failed_w.clone();
                        cloud
                            .download_to_with_progress(
                                &url,
                                &local_path,
                                Box::new(move |done, total_b| {
                                    let denom = total_b.or(fallback_total).unwrap_or(0);
                                    let pct = if denom > 0 {
                                        ((done as f64 / denom as f64) * 100.0).clamp(0.0, 100.0) as u8
                                    } else {
                                        0
                                    };
                                    emit_progress(
                                        &cb_dl,
                                        ReclaimProgressEvent {
                                            job_id: jid_dl.clone(),
                                            status: "running".to_string(),
                                            item_id: Some(item_id),
                                            filename: Some(fn_dl.clone()),
                                            is_video: is_vid,
                                            step: "downloading".to_string(),
                                            item_percent: pct,
                                            downloaded_bytes: done,
                                            total_bytes: total_b.or(fallback_total),
                                            completed,
                                            failed: failed_dl.load(Ordering::Relaxed),
                                            total,
                                            message: format!("Downloading {fn_dl} ({pct}%)"),
                                        },
                                    );
                                }),
                            )
                            .await
                    };

                    // Self-heal stale Locked Folder URLs (HTTP 404/403) by refreshing live nMFwOc
                    // media_keys once per 30s and retrying the download with the fresh signed URL.
                    if let Err(ref first_err) = dl_res {
                        let err_s = first_err.to_string();
                        if item.is_locked
                            && (err_s.contains("HTTP 404") || err_s.contains("HTTP 403"))
                        {
                            if let Ok(fresh_url) = cloud
                                .resolve_download_url_for(
                                    &item.media_key,
                                    &item.dedup_key,
                                    true,
                                    item.is_video,
                                    true,
                                )
                                .await
                            {
                                if fresh_url != url {
                                    let cb_dl = cb_w.clone();
                                    let jid_dl = jid.clone();
                                    let fn_dl = display_name.clone();
                                    let item_id = item.id;
                                    let is_vid = item.is_video;
                                    let fallback_total =
                                        (item.size_bytes > 0).then_some(item.size_bytes as u64);
                                    let failed_dl = failed_w.clone();
                                    dl_res = cloud
                                        .download_to_with_progress(
                                            &fresh_url,
                                            &local_path,
                                            Box::new(move |done, total_b| {
                                                let denom = total_b.or(fallback_total).unwrap_or(0);
                                                let pct = if denom > 0 {
                                                    ((done as f64 / denom as f64) * 100.0)
                                                        .clamp(0.0, 100.0)
                                                        as u8
                                                } else {
                                                    0
                                                };
                                                emit_progress(
                                                    &cb_dl,
                                                    ReclaimProgressEvent {
                                                        job_id: jid_dl.clone(),
                                                        status: "running".to_string(),
                                                        item_id: Some(item_id),
                                                        filename: Some(fn_dl.clone()),
                                                        is_video: is_vid,
                                                        step: "downloading".to_string(),
                                                        item_percent: pct,
                                                        downloaded_bytes: done,
                                                        total_bytes: total_b.or(fallback_total),
                                                        completed,
                                                        failed: failed_dl.load(Ordering::Relaxed),
                                                        total,
                                                        message: format!(
                                                            "Downloading {fn_dl} ({pct}%)"
                                                        ),
                                                    },
                                                );
                                            }),
                                        )
                                        .await;
                                }
                            }
                        }
                    }

                    if let Err(e) = dl_res {
                        if is_network_error(&e) {
                            offline_w.store(true, Ordering::Relaxed);
                            let _ = db_w.update_reclaim_item(
                                item.id,
                                "pending",
                                None,
                                None,
                                None,
                                Some("paused: network offline"),
                            );
                            return Ok(None);
                        }
                        let f = failed_w.fetch_add(1, Ordering::Relaxed) + 1;
                        let _ = db_w.update_reclaim_item(
                            item.id,
                            "failed",
                            None,
                            None,
                            None,
                            Some(&e.to_string()),
                        );
                        emit_progress(
                            &cb_w,
                            ReclaimProgressEvent {
                                job_id: jid,
                                status: "running".to_string(),
                                item_id: Some(item.id),
                                filename: Some(display_name),
                                is_video: item.is_video,
                                step: "failed".to_string(),
                                item_percent: 0,
                                downloaded_bytes: 0,
                                total_bytes: None,
                                completed,
                                failed: f,
                                total,
                                message: e.to_string(),
                            },
                        );
                        return Ok(None);
                    }

                    let verify_path = local_path.clone();
                    let verify_res = tokio::task::spawn_blocking(move || {
                        let valid = exif::has_valid_media_magic(&verify_path).unwrap_or(false);
                        let meta_len = std::fs::metadata(&verify_path).map(|m| m.len()).unwrap_or(0);
                        if !valid || meta_len == 0 {
                            return Ok::<Option<String>, std::io::Error>(None);
                        }
                        sha1_file_hex(&verify_path).map(Some)
                    })
                    .await
                    .map_err(|e| ReclaimError::Io(std::io::Error::other(e.to_string())))??;

                    let Some(sha1) = verify_res else {
                        let f = failed_w.fetch_add(1, Ordering::Relaxed) + 1;
                        let diag = exif::describe_media_header(&local_path);
                        let err_msg = format!(
                            "downloaded file failed integrity/magic header check ({diag})"
                        );
                        let _ = db_w.update_reclaim_item(
                            item.id,
                            "failed",
                            Some(&local_path.to_string_lossy()),
                            None,
                            None,
                            Some(&err_msg),
                        );
                        emit_progress(
                            &cb_w,
                            ReclaimProgressEvent {
                                job_id: jid,
                                status: "running".to_string(),
                                item_id: Some(item.id),
                                filename: Some(display_name),
                                is_video: item.is_video,
                                step: "failed".to_string(),
                                item_percent: 0,
                                downloaded_bytes: 0,
                                total_bytes: None,
                                completed,
                                failed: f,
                                total,
                                message: err_msg,
                            },
                        );
                        return Ok(None);
                    };

                    db_w.update_reclaim_item(
                        item.id,
                        "verified",
                        Some(&local_path.to_string_lossy()),
                        Some(&sha1),
                        None,
                        None,
                    )?;
                    let mut updated = item;
                    updated.local_path = Some(local_path.to_string_lossy().to_string());
                    updated.local_sha1 = Some(sha1);
                    Ok(Some((updated, local_path, display_name)))
                }
            })
            .buffer_unordered(workers);

        // Pipeline Stage 1A (downloads) + Stage 1B (ExifTool 50-file batches) concurrently:
        // whenever 50 downloads finish, ExifTool runs in the background while downloads continue!
        let use_exiftool_bg = exiftool_path
            .filter(|et| et.is_file() || et.to_string_lossy().to_lowercase().contains("exiftool"))
            .map(Path::to_path_buf);
        let mut bg_exif_handle: Option<
            tokio::task::JoinHandle<Result<Vec<ReclaimItemRecord>, ReclaimError>>,
        > = None;

        while let Some(res) = dl_stream.next().await {
            if let Some(entry) = res? {
                exif_queue.push(entry);
                if exif_queue.len() >= EXIF_BATCH_SIZE
                    && !stop_flag.load(Ordering::Relaxed)
                    && !pause_flag.load(Ordering::Relaxed)
                    && !offline_flag.load(Ordering::Relaxed)
                {
                    if let Some(et_bg) = use_exiftool_bg.clone() {
                        if let Some(prev) = bg_exif_handle.take() {
                            let done_items = prev
                                .await
                                .map_err(|e| ReclaimError::Io(std::io::Error::other(e.to_string())))??;
                            verified_for_trash.extend(done_items);
                        }
                        let wave: Vec<(ReclaimItemRecord, PathBuf, String)> =
                            exif_queue.drain(..EXIF_BATCH_SIZE).collect();
                        let db_e = db.clone();
                        let failed_e = failed_cnt.clone();
                        let cb_e = on_progress.clone();
                        let jid_e = job_id.to_string();
                        bg_exif_handle = Some(tokio::spawn(async move {
                            let mut out_verified: Vec<ReclaimItemRecord> =
                                Vec::with_capacity(wave.len());
                            let mut with_exif: Vec<((ReclaimItemRecord, PathBuf, String), ExifWriteItem)> =
                                Vec::new();
                            let mut no_exif: Vec<(ReclaimItemRecord, PathBuf, String)> = Vec::new();
                            for entry in wave {
                                let (ref item, ref local_path, _) = entry;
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
                                    let detected_type = exif::detect_real_file_type(local_path)
                                        .map(|s| s.to_string())
                                        .unwrap_or_else(|| {
                                            if ext == "JPG" {
                                                "JPEG".to_string()
                                            } else {
                                                ext
                                            }
                                        });
                                    let wi = ExifWriteItem {
                                        path: local_path.clone(),
                                        file_type: detected_type,
                                        dt: dt_utc.with_timezone(&tz),
                                    };
                                    with_exif.push((entry, wi));
                                } else {
                                    no_exif.push(entry);
                                }
                            }
                            if !with_exif.is_empty() {
                                let et_b = et_bg.clone();
                                let batch_items: Vec<ExifWriteItem> =
                                    with_exif.iter().map(|(_, w)| w.clone()).collect();
                                let batch_res = tokio::task::spawn_blocking(move || {
                                    exif::write_dates_batch(&et_b, &batch_items)
                                })
                                .await
                                .map_err(|e| ReclaimError::Io(std::io::Error::other(e.to_string())))?;

                                if matches!(batch_res, Ok(ref rep) if rep.errors.is_empty()) {
                                    for ((mut item, local_path, _), _) in with_exif {
                                        db_e.update_reclaim_item(
                                            item.id,
                                            "exif_fixed",
                                            Some(&local_path.to_string_lossy()),
                                            None,
                                            None,
                                            None,
                                        )?;
                                        item.local_path = Some(local_path.to_string_lossy().to_string());
                                        if item.local_sha1.is_none() {
                                            item.local_sha1 = sha1_file_hex(&local_path).ok();
                                        }
                                        out_verified.push(item);
                                    }
                                } else {
                                    for ((mut item, local_path, display_name), wi) in with_exif {
                                        let fallback_ts = wi.dt.timestamp();
                                        let et_one = et_bg.clone();
                                        let one_res = tokio::task::spawn_blocking(move || {
                                            exif::write_dates_batch(&et_one, &[wi])
                                        })
                                        .await
                                        .map_err(|e| ReclaimError::Io(std::io::Error::other(e.to_string())))?;
                                        match one_res {
                                            Ok(rep)
                                                if rep.errors.is_empty()
                                                    || rep.errors.iter().all(|e| {
                                                        exif::is_nonfatal_exif_write_limitation(e)
                                                    }) =>
                                            {
                                                if !rep.errors.is_empty() {
                                                    let _ = exif::set_file_mtime(&local_path, fallback_ts);
                                                }
                                                db_e.update_reclaim_item(
                                                    item.id,
                                                    "exif_fixed",
                                                    Some(&local_path.to_string_lossy()),
                                                    None,
                                                    None,
                                                    None,
                                                )?;
                                                item.local_path =
                                                    Some(local_path.to_string_lossy().to_string());
                                                if item.local_sha1.is_none() {
                                                    item.local_sha1 = sha1_file_hex(&local_path).ok();
                                                }
                                                out_verified.push(item);
                                            }
                                            Ok(rep) => {
                                                let detail = rep.errors.first().cloned().unwrap_or_else(
                                                    || format!("{} file(s) failed", rep.errors.len()),
                                                );
                                                let f = failed_e.fetch_add(1, Ordering::Relaxed) + 1;
                                                let msg = format!(
                                                    "EXIF date write failed (refusing to trash original): {detail}"
                                                );
                                                db_e.update_reclaim_item(
                                                    item.id,
                                                    "failed",
                                                    Some(&local_path.to_string_lossy()),
                                                    None,
                                                    None,
                                                    Some(&msg),
                                                )?;
                                                emit_progress(
                                                    &cb_e,
                                                    ReclaimProgressEvent {
                                                        job_id: jid_e.clone(),
                                                        status: "running".to_string(),
                                                        item_id: Some(item.id),
                                                        filename: Some(display_name),
                                                        is_video: item.is_video,
                                                        step: "failed".to_string(),
                                                        item_percent: 0,
                                                        downloaded_bytes: 0,
                                                        total_bytes: None,
                                                        completed,
                                                        failed: f,
                                                        total,
                                                        message: msg,
                                                    },
                                                );
                                            }
                                            Err(e) => {
                                                let f = failed_e.fetch_add(1, Ordering::Relaxed) + 1;
                                                let msg = format!(
                                                    "EXIF date write failed (refusing to trash original): {e}"
                                                );
                                                db_e.update_reclaim_item(
                                                    item.id,
                                                    "failed",
                                                    Some(&local_path.to_string_lossy()),
                                                    None,
                                                    None,
                                                    Some(&msg),
                                                )?;
                                                emit_progress(
                                                    &cb_e,
                                                    ReclaimProgressEvent {
                                                        job_id: jid_e.clone(),
                                                        status: "running".to_string(),
                                                        item_id: Some(item.id),
                                                        filename: Some(display_name),
                                                        is_video: item.is_video,
                                                        step: "failed".to_string(),
                                                        item_percent: 0,
                                                        downloaded_bytes: 0,
                                                        total_bytes: None,
                                                        completed,
                                                        failed: f,
                                                        total,
                                                        message: msg,
                                                    },
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                            for (mut item, local_path, _) in no_exif {
                                db_e.update_reclaim_item(
                                    item.id,
                                    "exif_fixed",
                                    Some(&local_path.to_string_lossy()),
                                    None,
                                    None,
                                    None,
                                )?;
                                item.local_path = Some(local_path.to_string_lossy().to_string());
                                if item.local_sha1.is_none() {
                                    item.local_sha1 = sha1_file_hex(&local_path).ok();
                                }
                                out_verified.push(item);
                            }
                            Ok(out_verified)
                        }));
                    }
                }
            }
        }
        if let Some(prev) = bg_exif_handle.take() {
            let done_items = prev
                .await
                .map_err(|e| ReclaimError::Io(std::io::Error::other(e.to_string())))??;
            verified_for_trash.extend(done_items);
        }
    }

    let failed_so_far = failed_cnt.load(Ordering::Relaxed);
    if stop_flag.load(Ordering::Relaxed) {
        db.update_reclaim_job_status(job_id, "stopped")?;
        emit_progress(
            &on_progress,
            ReclaimProgressEvent {
                job_id: job_id.to_string(),
                status: "stopped".to_string(),
                item_id: None,
                filename: None,
                is_video: false,
                step: "stopped".to_string(),
                item_percent: 0,
                downloaded_bytes: 0,
                total_bytes: None,
                completed,
                failed: failed_so_far,
                total,
                message: "Stopped by user".to_string(),
            },
        );
        return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
    }
    if offline_flag.load(Ordering::Relaxed) {
        db.update_reclaim_job_status(job_id, "paused_offline")?;
        emit_progress(
            &on_progress,
            ReclaimProgressEvent {
                job_id: job_id.to_string(),
                status: "paused_offline".to_string(),
                item_id: None,
                filename: None,
                is_video: false,
                step: "paused_offline".to_string(),
                item_percent: 0,
                downloaded_bytes: 0,
                total_bytes: None,
                completed,
                failed: failed_so_far,
                total,
                message: "Network offline — job paused, safe to resume later".to_string(),
            },
        );
        return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
    }
    if pause_flag.load(Ordering::Relaxed) {
        db.update_reclaim_job_status(job_id, "paused")?;
        emit_progress(
            &on_progress,
            ReclaimProgressEvent {
                job_id: job_id.to_string(),
                status: "paused".to_string(),
                item_id: None,
                filename: None,
                is_video: false,
                step: "paused".to_string(),
                item_percent: 0,
                downloaded_bytes: 0,
                total_bytes: None,
                completed,
                failed: failed_so_far,
                total,
                message: "Paused".to_string(),
            },
        );
        return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
    }

    // Stage 1B: Batched ExifTool embedding (50 files per -stay_open process, per-item fallback on error)
    let use_exiftool = exiftool_path
        .filter(|et| et.is_file() || et.to_string_lossy().to_lowercase().contains("exiftool"));

    for chunk in exif_queue.chunks(EXIF_BATCH_SIZE) {
        if stop_flag.load(Ordering::Relaxed) {
            db.update_reclaim_job_status(job_id, "stopped")?;
            emit_progress(
                &on_progress,
                ReclaimProgressEvent {
                    job_id: job_id.to_string(),
                    status: "stopped".to_string(),
                    item_id: None,
                    filename: None,
                    is_video: false,
                    step: "stopped".to_string(),
                    item_percent: 0,
                    downloaded_bytes: 0,
                    total_bytes: None,
                    completed,
                    failed: failed_cnt.load(Ordering::Relaxed),
                    total,
                    message: "Stopped by user".to_string(),
                },
            );
            return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
        }
        if pause_flag.load(Ordering::Relaxed) {
            db.update_reclaim_job_status(job_id, "paused")?;
            emit_progress(
                &on_progress,
                ReclaimProgressEvent {
                    job_id: job_id.to_string(),
                    status: "paused".to_string(),
                    item_id: None,
                    filename: None,
                    is_video: false,
                    step: "paused".to_string(),
                    item_percent: 0,
                    downloaded_bytes: 0,
                    total_bytes: None,
                    completed,
                    failed: failed_cnt.load(Ordering::Relaxed),
                    total,
                    message: "Paused".to_string(),
                },
            );
            return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
        }

        if let Some(et) = use_exiftool {
            let mut with_exif: Vec<(&(ReclaimItemRecord, PathBuf, String), ExifWriteItem)> = Vec::new();
            let mut no_exif: Vec<&(ReclaimItemRecord, PathBuf, String)> = Vec::new();
            for entry in chunk {
                let (item, local_path, _) = entry;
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
                    let detected_type = exif::detect_real_file_type(local_path)
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| if ext == "JPG" { "JPEG".to_string() } else { ext });
                    with_exif.push((
                        entry,
                        ExifWriteItem {
                            path: local_path.clone(),
                            file_type: detected_type,
                            dt: dt_utc.with_timezone(&tz),
                        },
                    ));
                } else {
                    no_exif.push(entry);
                }
            }

            if !with_exif.is_empty() {
                emit_progress(
                    &on_progress,
                    ReclaimProgressEvent {
                        job_id: job_id.to_string(),
                        status: "running".to_string(),
                        item_id: None,
                        filename: None,
                        is_video: false,
                        step: "exif".to_string(),
                        item_percent: 100,
                        downloaded_bytes: 0,
                        total_bytes: None,
                        completed,
                        failed: failed_cnt.load(Ordering::Relaxed),
                        total,
                        message: format!("Embedding dates for {} file(s)", with_exif.len()),
                    },
                );
                let et_buf = et.to_path_buf();
                let batch_items: Vec<ExifWriteItem> =
                    with_exif.iter().map(|(_, w)| w.clone()).collect();
                let batch_res = tokio::task::spawn_blocking(move || {
                    exif::write_dates_batch(&et_buf, &batch_items)
                })
                .await
                .map_err(|e| ReclaimError::Io(std::io::Error::other(e.to_string())))?;

                let batch_ok = matches!(batch_res, Ok(ref rep) if rep.errors.is_empty());
                if batch_ok {
                    for ((item, local_path, _), _) in with_exif {
                        db.update_reclaim_item(
                            item.id,
                            "exif_fixed",
                            Some(&local_path.to_string_lossy()),
                            None,
                            None,
                            None,
                        )?;
                        let mut updated = item.clone();
                        updated.local_path = Some(local_path.to_string_lossy().to_string());
                        if updated.local_sha1.is_none() {
                            updated.local_sha1 = sha1_file_hex(local_path).ok();
                        }
                        verified_for_trash.push(updated);
                    }
                } else {
                    // Fallback per-item ONLY for this chunk so valid files proceed safely while bad files fail.
                    for ((item, local_path, display_name), write_item) in with_exif {
                        let fallback_ts = write_item.dt.timestamp();
                        let et_one = et.to_path_buf();
                        let one_res = tokio::task::spawn_blocking(move || {
                            exif::write_dates_batch(&et_one, &[write_item])
                        })
                        .await
                        .map_err(|e| ReclaimError::Io(std::io::Error::other(e.to_string())))?;

                        match one_res {
                            Ok(rep)
                                if rep.errors.is_empty()
                                    || rep
                                        .errors
                                        .iter()
                                        .all(|e| exif::is_nonfatal_exif_write_limitation(e)) =>
                            {
                                if !rep.errors.is_empty() {
                                    // Preserve original capture date via filesystem mtime for
                                    // valid containers ExifTool cannot rewrite (e.g. fragmented MP4).
                                    let _ = exif::set_file_mtime(local_path, fallback_ts);
                                }
                                db.update_reclaim_item(
                                    item.id,
                                    "exif_fixed",
                                    Some(&local_path.to_string_lossy()),
                                    None,
                                    None,
                                    None,
                                )?;
                                let mut updated = item.clone();
                                updated.local_path = Some(local_path.to_string_lossy().to_string());
                                if updated.local_sha1.is_none() {
                                    updated.local_sha1 = sha1_file_hex(local_path).ok();
                                }
                                verified_for_trash.push(updated);
                            }
                            Ok(rep) => {
                                let detail = rep
                                    .errors
                                    .first()
                                    .cloned()
                                    .unwrap_or_else(|| format!("{} file(s) failed", rep.errors.len()));
                                let f = failed_cnt.fetch_add(1, Ordering::Relaxed) + 1;
                                let msg = format!(
                                    "EXIF date write failed (refusing to trash original): {detail}"
                                );
                                db.update_reclaim_item(
                                    item.id,
                                    "failed",
                                    Some(&local_path.to_string_lossy()),
                                    None,
                                    None,
                                    Some(&msg),
                                )?;
                                emit_progress(
                                    &on_progress,
                                    ReclaimProgressEvent {
                                        job_id: job_id.to_string(),
                                        status: "running".to_string(),
                                        item_id: Some(item.id),
                                        filename: Some(display_name.clone()),
                                        is_video: item.is_video,
                                        step: "failed".to_string(),
                                        item_percent: 0,
                                        downloaded_bytes: 0,
                                        total_bytes: None,
                                        completed,
                                        failed: f,
                                        total,
                                        message: msg,
                                    },
                                );
                            }
                            Err(e) => {
                                let f = failed_cnt.fetch_add(1, Ordering::Relaxed) + 1;
                                let msg = format!(
                                    "EXIF date write failed (refusing to trash original): {e}"
                                );
                                db.update_reclaim_item(
                                    item.id,
                                    "failed",
                                    Some(&local_path.to_string_lossy()),
                                    None,
                                    None,
                                    Some(&msg),
                                )?;
                                emit_progress(
                                    &on_progress,
                                    ReclaimProgressEvent {
                                        job_id: job_id.to_string(),
                                        status: "running".to_string(),
                                        item_id: Some(item.id),
                                        filename: Some(display_name.clone()),
                                        is_video: item.is_video,
                                        step: "failed".to_string(),
                                        item_percent: 0,
                                        downloaded_bytes: 0,
                                        total_bytes: None,
                                        completed,
                                        failed: f,
                                        total,
                                        message: msg,
                                    },
                                );
                            }
                        }
                    }
                }
            }

            for (item, local_path, _) in no_exif {
                db.update_reclaim_item(
                    item.id,
                    "exif_fixed",
                    Some(&local_path.to_string_lossy()),
                    None,
                    None,
                    None,
                )?;
                let mut updated = item.clone();
                updated.local_path = Some(local_path.to_string_lossy().to_string());
                if updated.local_sha1.is_none() {
                    updated.local_sha1 = sha1_file_hex(local_path).ok();
                }
                verified_for_trash.push(updated);
            }
        } else {
            for (item, local_path, _) in chunk {
                db.update_reclaim_item(
                    item.id,
                    "exif_fixed",
                    Some(&local_path.to_string_lossy()),
                    None,
                    None,
                    None,
                )?;
                let mut updated = item.clone();
                updated.local_path = Some(local_path.to_string_lossy().to_string());
                if updated.local_sha1.is_none() {
                    updated.local_sha1 = sha1_file_hex(local_path).ok();
                }
                verified_for_trash.push(updated);
            }
        }
    }

    // Stage 1C: Hard Safety Gate + Parallel Trash (250 items per batch, 3 concurrent)
    let mut normal_trash_pairs: Vec<(String, i64)> = Vec::new();
    let mut locked_trash_pairs: Vec<(String, i64)> = Vec::new();
    for item in &verified_for_trash {
        let lp = item
            .local_path
            .as_deref()
            .ok_or_else(|| ReclaimError::SafetyViolation(item.media_key.clone()))?;
        let p = Path::new(lp);
        if !p.is_file()
            || std::fs::metadata(p).map(|m| m.len()).unwrap_or(0) == 0
            || item.local_sha1.is_none()
        {
            return Err(ReclaimError::SafetyViolation(item.media_key.clone()));
        }
        if !item.dedup_key.is_empty() {
            if item.is_locked {
                locked_trash_pairs.push((item.dedup_key.clone(), item.id));
            } else {
                normal_trash_pairs.push((item.dedup_key.clone(), item.id));
            }
        }
    }

    let total_trash = normal_trash_pairs.len() + locked_trash_pairs.len();
    let failed = failed_cnt.load(Ordering::Relaxed);
    if total_trash > 0 {
        emit_progress(
            &on_progress,
            ReclaimProgressEvent {
                job_id: job_id.to_string(),
                status: "running".to_string(),
                item_id: None,
                filename: None,
                is_video: false,
                step: "trashing".to_string(),
                item_percent: 100,
                downloaded_bytes: 0,
                total_bytes: None,
                completed,
                failed,
                total,
                message: format!("Moving {} verified items to Trash", total_trash),
            },
        );
        let mut normal_chunks: Vec<(Vec<String>, Vec<i64>)> = Vec::new();
        for c in normal_trash_pairs.chunks(TRASH_BATCH_SIZE) {
            let keys = c.iter().map(|(k, _)| k.clone()).collect();
            let ids = c.iter().map(|(_, id)| *id).collect();
            normal_chunks.push((keys, ids));
        }
        let mut trash_stream = futures_util::stream::iter(normal_chunks)
            .map(|(keys, ids)| {
                let pause_w = pause_flag.clone();
                let stop_w = stop_flag.clone();
                let offline_w = offline_flag.clone();
                async move {
                    if stop_w.load(Ordering::Relaxed)
                        || pause_w.load(Ordering::Relaxed)
                        || offline_w.load(Ordering::Relaxed)
                    {
                        return Ok::<Option<Vec<i64>>, ReclaimError>(None);
                    }
                    match cloud.move_to_trash(&keys).await {
                        Ok(()) => Ok(Some(ids)),
                        Err(e) if is_network_error(&e) => {
                            offline_w.store(true, Ordering::Relaxed);
                            Ok(None)
                        }
                        Err(e) => Err(e),
                    }
                }
            })
            .buffer_unordered(3);
        while let Some(res) = trash_stream.next().await {
            if let Some(ids) = res? {
                for id in ids {
                    db.update_reclaim_item(id, "await_trash_purge", None, None, None, None)?;
                }
            }
        }
        // Locked Folder trash runs sequentially (100/batch max) to avoid concurrent Pp2Xxe conflicts.
        for c in locked_trash_pairs.chunks(100) {
            if stop_flag.load(Ordering::Relaxed)
                || pause_flag.load(Ordering::Relaxed)
                || offline_flag.load(Ordering::Relaxed)
            {
                break;
            }
            let keys: Vec<String> = c.iter().map(|(k, _)| k.clone()).collect();
            let ids: Vec<i64> = c.iter().map(|(_, id)| *id).collect();
            match cloud.move_to_trash_locked(&keys).await {
                Ok(()) => {
                    for id in ids {
                        db.update_reclaim_item(id, "await_trash_purge", None, None, None, None)?;
                    }
                }
                Err(e) if is_network_error(&e) => {
                    offline_flag.store(true, Ordering::Relaxed);
                    break;
                }
                Err(e) => return Err(e),
            }
        }
    }

    if stop_flag.load(Ordering::Relaxed) {
        let _ = db.reconcile_reclaim_job_counts(job_id);
        db.update_reclaim_job_status(job_id, "stopped")?;
        emit_progress(
            &on_progress,
            ReclaimProgressEvent {
                job_id: job_id.to_string(),
                status: "stopped".to_string(),
                item_id: None,
                filename: None,
                is_video: false,
                step: "stopped".to_string(),
                item_percent: 0,
                downloaded_bytes: 0,
                total_bytes: None,
                completed,
                failed: failed_cnt.load(Ordering::Relaxed),
                total,
                message: "Stopped by user".to_string(),
            },
        );
        return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
    }
    if offline_flag.load(Ordering::Relaxed) {
        let _ = db.reconcile_reclaim_job_counts(job_id);
        db.update_reclaim_job_status(job_id, "paused_offline")?;
        emit_progress(
            &on_progress,
            ReclaimProgressEvent {
                job_id: job_id.to_string(),
                status: "paused_offline".to_string(),
                item_id: None,
                filename: None,
                is_video: false,
                step: "paused_offline".to_string(),
                item_percent: 0,
                downloaded_bytes: 0,
                total_bytes: None,
                completed,
                failed: failed_cnt.load(Ordering::Relaxed),
                total,
                message: "Network offline — job paused, will auto-resume when online".to_string(),
            },
        );
        return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
    }
    if pause_flag.load(Ordering::Relaxed) {
        let _ = db.reconcile_reclaim_job_counts(job_id);
        db.update_reclaim_job_status(job_id, "paused")?;
        emit_progress(
            &on_progress,
            ReclaimProgressEvent {
                job_id: job_id.to_string(),
                status: "paused".to_string(),
                item_id: None,
                filename: None,
                is_video: false,
                step: "paused".to_string(),
                item_percent: 0,
                downloaded_bytes: 0,
                total_bytes: None,
                completed,
                failed: failed_cnt.load(Ordering::Relaxed),
                total,
                message: "Paused".to_string(),
            },
        );
        return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
    }

    let skipped = skipped_cnt.load(Ordering::Relaxed);
    let final_status = if verified_for_trash.is_empty() {
        if failed > 0 {
            "failed"
        } else if skipped > 0 {
            "done"
        } else {
            "await_trash_purge"
        }
    } else {
        "await_trash_purge"
    };
    let _ = db.reconcile_reclaim_job_counts(job_id);
    db.update_reclaim_job_status(job_id, final_status)?;
    emit_progress(
        &on_progress,
        ReclaimProgressEvent {
            job_id: job_id.to_string(),
            status: final_status.to_string(),
            item_id: None,
            filename: None,
            is_video: false,
            step: final_status.to_string(),
            item_percent: 100,
            downloaded_bytes: 0,
            total_bytes: None,
            completed,
            failed,
            total,
            message: if final_status == "await_trash_purge" {
                "Waiting for Trash to be emptied".to_string()
            } else if final_status == "done" {
                "All items were already deleted or reclaimed (local cache cleaned)".to_string()
            } else {
                "Stage 1 failed for all items".to_string()
            },
        },
    );
    Ok(db.get_reclaim_job(job_id)?.unwrap_or(job))
}

/// Permanently deletes ONLY the items belonging to `job_id` that are currently in `await_trash_purge`.
/// Never touches unrelated items already in the user's Trash.
pub async fn purge_job_items_from_trash(
    db: &Database,
    cloud: &dyn ReclaimCloudClient,
    job_id: &str,
    on_progress: Option<ReclaimProgressCallback>,
) -> Result<usize, ReclaimError> {
    let items = db.list_reclaim_items(job_id)?;
    let total = items.len() as i64;
    let completed = items.iter().filter(|i| i.state == "done").count() as i64;
    let failed = items.iter().filter(|i| i.state == "failed").count() as i64;
    let dedup_keys: Vec<String> = items
        .into_iter()
        .filter(|i| i.state == "await_trash_purge" && !i.dedup_key.is_empty())
        .map(|i| i.dedup_key)
        .collect();
    if dedup_keys.is_empty() {
        return Ok(0);
    }

    emit_progress(
        &on_progress,
        ReclaimProgressEvent {
            job_id: job_id.to_string(),
            status: "running".to_string(),
            item_id: None,
            filename: None,
            is_video: false,
            step: "emptying_trash".to_string(),
            item_percent: 50,
            downloaded_bytes: 0,
            total_bytes: None,
            completed,
            failed,
            total,
            message: format!("Permanently deleting {} job item(s) from Trash", dedup_keys.len()),
        },
    );

    let chunks: Vec<Vec<String>> = dedup_keys.chunks(250).map(|c| c.to_vec()).collect();
    let mut stream = futures_util::stream::iter(chunks)
        .map(|chunk| async move {
            cloud.delete_permanently(&chunk).await?;
            Ok::<usize, ReclaimError>(chunk.len())
        })
        .buffer_unordered(3);

    let mut deleted = 0usize;
    while let Some(res) = stream.next().await {
        deleted += res?;
    }
    Ok(deleted)
}

/// Runs Phase 2 of the Reclaimer pipeline after Trash is emptied:
/// Verifies Trash is empty (unless `skip_trash_check` is explicitly set), re-uploads all local
/// verified copies concurrently via `UploadEngine` (`--use-quota=false --saver=false`), restores
/// albums, favorite, archive, description, and timestamp metadata concurrently, and cleans up
/// staged local files.
#[allow(clippy::too_many_arguments)]
pub async fn run_reclaim_finalize(
    db: &Database,
    cloud: &dyn ReclaimCloudClient,
    uploader: &dyn UploadEngine,
    job_id: &str,
    skip_trash_check: bool,
    upload_opts: &UploadOptions,
    pause_flag: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
    concurrency: usize,
    on_progress: Option<ReclaimProgressCallback>,
) -> Result<ReclaimJobRecord, ReclaimError> {
    let workers = concurrency.clamp(1, 16);
    let job = db
        .get_reclaim_job(job_id)?
        .ok_or_else(|| ReclaimError::JobNotFound(job_id.to_string()))?;

    if !skip_trash_check {
        let empty = cloud.is_trash_empty().await?;
        if !empty {
            db.update_reclaim_job_status(job_id, "await_trash_purge")?;
            return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
        }
        // Hard safety gate for Locked Folder jobs: verify no `await_trash_purge` originals are
        // still sitting inside Locked Folder before re-uploading (catches silent Trash no-ops).
        let all_before = db.list_reclaim_items(job_id)?;
        let locked_waiting: Vec<&ReclaimItemRecord> = all_before
            .iter()
            .filter(|i| i.is_locked && i.state == "await_trash_purge" && !i.dedup_key.is_empty())
            .collect();
        if !locked_waiting.is_empty() {
            let total_before = all_before.len() as i64;
            let completed_before = all_before.iter().filter(|i| i.state == "done").count() as i64;
            let failed_before = all_before.iter().filter(|i| i.state == "failed").count() as i64;
            emit_progress(
                &on_progress,
                ReclaimProgressEvent {
                    job_id: job_id.to_string(),
                    status: "await_trash_purge".to_string(),
                    item_id: None,
                    filename: None,
                    is_video: false,
                    step: "checking_locked".to_string(),
                    item_percent: 0,
                    downloaded_bytes: 0,
                    total_bytes: None,
                    completed: completed_before,
                    failed: failed_before,
                    total: total_before,
                    message: format!(
                        "Checking Locked Folder ({} item(s)) before re-upload...",
                        locked_waiting.len()
                    ),
                },
            );
            if let Some(live_locked) = cloud.list_locked_dedup_keys().await? {
                let still_locked_ids: Vec<i64> = locked_waiting
                    .iter()
                    .filter(|i| live_locked.contains(i.dedup_key.trim()))
                    .map(|i| i.id)
                    .collect();
                if !still_locked_ids.is_empty() {
                    let count = still_locked_ids.len();
                    for id in still_locked_ids {
                        db.update_reclaim_item(id, "exif_fixed", None, None, None, None)?;
                    }
                    let _ = db.reconcile_reclaim_job_counts(job_id);
                    db.update_reclaim_job_status(job_id, "paused")?;
                    return Err(ReclaimError::SafetyViolation(format!(
                        "Refusing to re-upload: {count} Locked Folder original(s) are still in Locked Folder and were not moved to Trash. Reverted them to EXIF-fixed (local copies preserved) — click Resume to move them to Trash properly."
                    )));
                }
            }
        }
    }

    db.update_reclaim_job_status(job_id, "reuploading")?;
    let items = db.list_reclaim_items(job_id)?;
    let total = items.len() as i64;
    let initial_completed = items.iter().filter(|i| i.state == "done").count() as i64;
    let initial_failed = items.iter().filter(|i| i.state == "failed").count() as i64;
    let completed_cnt = Arc::new(AtomicI64::new(initial_completed));
    let failed_cnt = Arc::new(AtomicI64::new(initial_failed));
    let offline_flag = Arc::new(AtomicBool::new(false));
    let old_keys_to_drop = Arc::new(Mutex::new(Vec::<String>::new()));
    let staging_dirs_seen = Arc::new(Mutex::new(BTreeSet::<PathBuf>::new()));

    let work_items: Vec<ReclaimItemRecord> = items
        .into_iter()
        .filter(|i| i.state != "done" && i.state != "skipped")
        .collect();

    if !work_items.is_empty() {
        let account_email = job.account_email.clone();
        // Larger adaptive batches (24..=64 items or <=256 MiB) cut gotohp-cli process spawns
        // and OAuth/TLS handshakes by ~2.7x while keeping large-video batches responsive.
        let max_batch_items = (workers * 8).clamp(24, 64);
        const MAX_BATCH_BYTES: i64 = 256 * 1024 * 1024;
        let mut batches: Vec<Vec<ReclaimItemRecord>> = Vec::new();
        let mut current_batch: Vec<ReclaimItemRecord> = Vec::with_capacity(max_batch_items);
        let mut current_bytes: i64 = 0;
        for item in work_items {
            let sz = item.size_bytes.max(0);
            if !current_batch.is_empty()
                && (current_batch.len() >= max_batch_items
                    || current_bytes.saturating_add(sz) > MAX_BATCH_BYTES)
            {
                batches.push(std::mem::take(&mut current_batch));
                current_bytes = 0;
            }
            current_bytes = current_bytes.saturating_add(sz);
            current_batch.push(item);
        }
        if !current_batch.is_empty() {
            batches.push(current_batch);
        }

        let mut batch_opts = upload_opts.clone();
        batch_opts.use_quota = false;
        batch_opts.saver = false;
        batch_opts.recursive = false;
        batch_opts.delete_from_host = false;
        batch_opts.date_from_filename = true;
        batch_opts.force = skip_trash_check;
        // Cap Phase-2 upload worker threads at 4 to stay under Google Photos' 480 RPC/min
        // per-user quota when uploading bursts of small JPGs alongside restore RPCs.
        batch_opts.threads = workers.clamp(1, 4) as u32;
        batch_opts.account = Some(account_email.clone());

        type UploadedEntry = (ReclaimItemRecord, PathBuf, Option<String>);

        let upload_one_batch = |chunk: Vec<ReclaimItemRecord>| {
            let db_u = db.clone();
            let batch_opts_u = batch_opts.clone();
            let completed_u = completed_cnt.clone();
            let failed_u = failed_cnt.clone();
            let offline_u = offline_flag.clone();
            let stop_u = stop_flag.clone();
            let pause_u = pause_flag.clone();
            let cb_u = on_progress.clone();
            let jid = job_id.to_string();

            async move {
                let norm_path = |s: &str| -> String { s.trim().replace('\\', "/").to_lowercase() };
                let mut ready_to_restore: Vec<UploadedEntry> = Vec::with_capacity(chunk.len());
                let mut need_upload: Vec<(ReclaimItemRecord, PathBuf, String)> = Vec::new();

                for item in chunk {
                    let display_name = if item.filename.is_empty() {
                        item.media_key.clone()
                    } else {
                        item.filename.clone()
                    };
                    let Some(lp) = item.local_path.as_deref() else {
                        failed_u.fetch_add(1, Ordering::Relaxed);
                        db_u.update_reclaim_item(
                            item.id,
                            "failed",
                            None,
                            None,
                            None,
                            Some("missing local copy"),
                        )?;
                        continue;
                    };
                    let path = PathBuf::from(lp);
                    if !path.is_file() {
                        failed_u.fetch_add(1, Ordering::Relaxed);
                        db_u.update_reclaim_item(
                            item.id,
                            "failed",
                            None,
                            None,
                            None,
                            Some("local copy missing on disk"),
                        )?;
                        continue;
                    }
                    if let Some(existing_nk) = item.new_media_key.clone() {
                        ready_to_restore.push((item, path, Some(existing_nk)));
                    } else {
                        db_u.update_reclaim_item(item.id, "reuploading", None, None, None, None)?;
                        emit_progress(
                            &cb_u,
                            ReclaimProgressEvent {
                                job_id: jid.clone(),
                                status: "reuploading".to_string(),
                                item_id: Some(item.id),
                                filename: Some(display_name.clone()),
                                is_video: item.is_video,
                                step: "reuploading".to_string(),
                                item_percent: 30,
                                downloaded_bytes: 0,
                                total_bytes: None,
                                completed: completed_u.load(Ordering::Relaxed),
                                failed: failed_u.load(Ordering::Relaxed),
                                total,
                                message: format!("Re-uploading {display_name}"),
                            },
                        );
                        need_upload.push((item, path, display_name));
                    }
                }

                if !need_upload.is_empty() {
                    let mut pending_upload = need_upload;
                    for attempt in 0..3u32 {
                        if pending_upload.is_empty()
                            || stop_u.load(Ordering::Relaxed)
                            || pause_u.load(Ordering::Relaxed)
                            || offline_u.load(Ordering::Relaxed)
                        {
                            break;
                        }
                        let mut attempt_opts = batch_opts_u.clone();
                        let mut sleep_ms = 0u64;
                        let mut transient_retry: Vec<(ReclaimItemRecord, PathBuf, String)> =
                            Vec::new();
                        if attempt > 0 {
                            attempt_opts.threads = attempt_opts.threads.clamp(1, 2);
                        }
                        let upload_paths: Vec<PathBuf> =
                            pending_upload.iter().map(|(_, p, _)| p.clone()).collect();
                        match uploader.upload_paths(&upload_paths, &attempt_opts).await {
                            Ok(summary) => {
                                let mut by_path: std::collections::HashMap<String, usize> =
                                    std::collections::HashMap::new();
                                let mut by_name: std::collections::HashMap<String, Vec<usize>> =
                                    std::collections::HashMap::new();
                                for (ri, r) in summary.results.iter().enumerate() {
                                    if !r.path.trim().is_empty() {
                                        by_path.insert(norm_path(&r.path), ri);
                                        if let Some(fname) =
                                            Path::new(&r.path).file_name().and_then(|n| n.to_str())
                                        {
                                            by_name.entry(fname.to_lowercase()).or_default().push(ri);
                                        }
                                    }
                                }
                                for (pos, (item, path, display_name)) in
                                    pending_upload.into_iter().enumerate()
                                {
                                    let path_str = path.to_string_lossy().to_string();
                                    let file_name_lc = path
                                        .file_name()
                                        .and_then(|n| n.to_str())
                                        .unwrap_or("")
                                        .to_lowercase();
                                    let matched = by_path
                                        .get(&norm_path(&path_str))
                                        .copied()
                                        .or_else(|| {
                                            by_name
                                                .get(&file_name_lc)
                                                .and_then(|v| (v.len() == 1).then_some(v[0]))
                                        })
                                        .or_else(|| {
                                            (summary.results.len() == upload_paths.len())
                                                .then_some(pos)
                                        })
                                        .and_then(|ri| summary.results.get(ri));

                                    let (ok, nk, err) = if let Some(r) = matched {
                                        (r.success || r.skipped, r.media_key.clone(), r.error.clone())
                                    } else if summary.failed == 0
                                        && (summary.succeeded + summary.skipped) >= upload_paths.len()
                                    {
                                        (true, None, None)
                                    } else {
                                        (false, None, Some("reupload failed".into()))
                                    };

                                    if ok {
                                        ready_to_restore.push((item, path, nk));
                                    } else {
                                        let err_msg = err.unwrap_or_else(|| "reupload failed".into());
                                        if is_network_error_msg(&err_msg) {
                                            offline_u.store(true, Ordering::Relaxed);
                                            let _ = db_u.update_reclaim_item(
                                                item.id,
                                                "await_trash_purge",
                                                None,
                                                None,
                                                None,
                                                Some("paused: network offline"),
                                            );
                                            continue;
                                        }
                                        if attempt < 2 {
                                            if let Some(wait) =
                                                transient_upload_retry_delay_ms(&err_msg)
                                            {
                                                sleep_ms = sleep_ms.max(wait);
                                                transient_retry.push((item, path, display_name));
                                                continue;
                                            }
                                        }
                                        let f = failed_u.fetch_add(1, Ordering::Relaxed) + 1;
                                        db_u.update_reclaim_item(
                                            item.id,
                                            "failed",
                                            None,
                                            None,
                                            None,
                                            Some(&err_msg),
                                        )?;
                                        emit_progress(
                                            &cb_u,
                                            ReclaimProgressEvent {
                                                job_id: jid.clone(),
                                                status: "reuploading".to_string(),
                                                item_id: Some(item.id),
                                                filename: Some(display_name),
                                                is_video: item.is_video,
                                                step: "failed".to_string(),
                                                item_percent: 0,
                                                downloaded_bytes: 0,
                                                total_bytes: None,
                                                completed: completed_u.load(Ordering::Relaxed),
                                                failed: f,
                                                total,
                                                message: err_msg,
                                            },
                                        );
                                    }
                                }
                            }
                            Err(e) => {
                                let es = e.to_string();
                                let is_net = is_network_error_msg(&es);
                                if is_net {
                                    offline_u.store(true, Ordering::Relaxed);
                                }
                                if !is_net && attempt < 2 {
                                    if let Some(wait) = transient_upload_retry_delay_ms(&es) {
                                        sleep_ms = sleep_ms.max(wait);
                                        transient_retry = pending_upload;
                                    } else {
                                        for (item, _path, display_name) in pending_upload {
                                            let f = failed_u.fetch_add(1, Ordering::Relaxed) + 1;
                                            db_u.update_reclaim_item(
                                                item.id,
                                                "failed",
                                                None,
                                                None,
                                                None,
                                                Some(&es),
                                            )?;
                                            emit_progress(
                                                &cb_u,
                                                ReclaimProgressEvent {
                                                    job_id: jid.clone(),
                                                    status: "reuploading".to_string(),
                                                    item_id: Some(item.id),
                                                    filename: Some(display_name),
                                                    is_video: item.is_video,
                                                    step: "failed".to_string(),
                                                    item_percent: 0,
                                                    downloaded_bytes: 0,
                                                    total_bytes: None,
                                                    completed: completed_u.load(Ordering::Relaxed),
                                                    failed: f,
                                                    total,
                                                    message: es.clone(),
                                                },
                                            );
                                        }
                                    }
                                } else {
                                    for (item, _path, display_name) in pending_upload {
                                        if is_net {
                                            let _ = db_u.update_reclaim_item(
                                                item.id,
                                                "await_trash_purge",
                                                None,
                                                None,
                                                None,
                                                Some("paused: network offline"),
                                            );
                                        } else {
                                            let f = failed_u.fetch_add(1, Ordering::Relaxed) + 1;
                                            db_u.update_reclaim_item(
                                                item.id,
                                                "failed",
                                                None,
                                                None,
                                                None,
                                                Some(&es),
                                            )?;
                                            emit_progress(
                                                &cb_u,
                                                ReclaimProgressEvent {
                                                    job_id: jid.clone(),
                                                    status: "reuploading".to_string(),
                                                    item_id: Some(item.id),
                                                    filename: Some(display_name),
                                                    is_video: item.is_video,
                                                    step: "failed".to_string(),
                                                    item_percent: 0,
                                                    downloaded_bytes: 0,
                                                    total_bytes: None,
                                                    completed: completed_u.load(Ordering::Relaxed),
                                                    failed: f,
                                                    total,
                                                    message: es.clone(),
                                                },
                                            );
                                        }
                                    }
                                }
                            }
                        }
                        if transient_retry.is_empty() {
                            break;
                        }
                        if sleep_ms > 0 {
                            let scaled = sleep_ms.saturating_mul(u64::from(attempt + 1));
                            tokio::time::sleep(std::time::Duration::from_millis(scaled)).await;
                        }
                        pending_upload = transient_retry;
                    }
                }
                Ok::<Vec<UploadedEntry>, ReclaimError>(ready_to_restore)
            }
        };

        let restore_one_batch = |ready_to_restore: Vec<UploadedEntry>| {
            let db_r = db.clone();
            let completed_r = completed_cnt.clone();
            let failed_r = failed_cnt.clone();
            let old_keys_r = old_keys_to_drop.clone();
            let staging_r = staging_dirs_seen.clone();
            let cb_r = on_progress.clone();
            let jid = job_id.to_string();
            let acc_email = account_email.clone();

            async move {
                if ready_to_restore.is_empty() {
                    return Ok::<(), ReclaimError>(());
                }

                // Mark items as restoring and persist new_media_key immediately (crash-safe)
                for (item, path, new_key) in &ready_to_restore {
                    let display_name = if item.filename.is_empty() {
                        item.media_key.clone()
                    } else {
                        item.filename.clone()
                    };
                    db_r.update_reclaim_item(
                        item.id,
                        "restoring",
                        None,
                        None,
                        new_key.as_deref(),
                        None,
                    )?;
                    emit_progress(
                        &cb_r,
                        ReclaimProgressEvent {
                            job_id: jid.clone(),
                            status: "reuploading".to_string(),
                            item_id: Some(item.id),
                            filename: Some(display_name.clone()),
                            is_video: item.is_video,
                            step: "restoring".to_string(),
                            item_percent: 80,
                            downloaded_bytes: 0,
                            total_bytes: None,
                            completed: completed_r.load(Ordering::Relaxed),
                            failed: failed_r.load(Ordering::Relaxed),
                            total,
                            message: format!("Restoring albums & metadata for {display_name}"),
                        },
                    );
                    if let Some(parent) = path.parent() {
                        if let Ok(mut g) = staging_r.lock() {
                            g.insert(parent.to_path_buf());
                        }
                    }
                }

                // Step 2C-1: Compute post-EXIF SHA-1 hashes in parallel (Rayon) so 1 swbisb RPC
                // resolves ALL dedup_keys + cloud timestamps in ~150ms instead of N VrseUb RPCs.
                let paths_to_hash: Vec<PathBuf> = ready_to_restore
                    .iter()
                    .filter(|(_, p, nk)| nk.is_some() && p.is_file())
                    .map(|(_, p, _)| p.clone())
                    .collect();
                let hashed_map: std::collections::HashMap<PathBuf, String> =
                    tokio::task::spawn_blocking(move || {
                        sha1_files_parallel(&paths_to_hash)
                            .into_iter()
                            .filter_map(|(p, r)| r.ok().map(|h| (p, h)))
                            .collect()
                    })
                    .await
                    .unwrap_or_default();

                let sha1_hex_to_b64 = |hex_str: &str| -> Option<String> {
                    use base64::Engine;
                    let raw = hex::decode(hex_str.trim()).ok()?;
                    if raw.len() != 20 {
                        return None;
                    }
                    Some(base64::engine::general_purpose::STANDARD.encode(raw))
                };

                let resolve_inputs: Vec<(String, Option<String>)> = ready_to_restore
                    .iter()
                    .filter_map(|(item, path, nk)| {
                        let mk = nk.as_ref()?.clone();
                        let h_hex = hashed_map
                            .get(path)
                            .map(String::as_str)
                            .or(item.local_sha1.as_deref());
                        let h_b64 = h_hex.and_then(sha1_hex_to_b64);
                        Some((mk, h_b64))
                    })
                    .collect();

                let mut resolved_map = cloud.resolve_uploaded_batch(&resolve_inputs).await;

                // Single batched 450ms retry ONLY for locked items not yet indexed on first pass
                let retry_locked: Vec<(String, Option<String>)> = ready_to_restore
                    .iter()
                    .filter(|(item, _, _)| item.is_locked)
                    .filter_map(|(item, path, nk)| {
                        let mk = nk.as_ref()?;
                        if resolved_map.contains_key(mk) {
                            return None;
                        }
                        let h_hex = hashed_map
                            .get(path)
                            .map(String::as_str)
                            .or(item.local_sha1.as_deref());
                        Some((mk.clone(), h_hex.and_then(sha1_hex_to_b64)))
                    })
                    .collect();
                if !retry_locked.is_empty() {
                    tokio::time::sleep(std::time::Duration::from_millis(450)).await;
                    let retry_res = cloud.resolve_uploaded_batch(&retry_locked).await;
                    resolved_map.extend(retry_res);
                    let still_missing: Vec<(String, Option<String>)> = retry_locked
                        .into_iter()
                        .filter(|(mk, _)| !resolved_map.contains_key(mk))
                        .collect();
                    if !still_missing.is_empty() {
                        // Google hides already-locked / deduped-into-locked items from `swbisb(3,0)`
                        // and `VrseUb`; fall back to `swbisb(3,1)` before declaring failure.
                        let locked_res = cloud.resolve_locked_uploaded_batch(&still_missing).await;
                        resolved_map.extend(locked_res);
                    }
                }

                // Step 2C-2: Group ALL metadata operations across the entire batch into bulk RPCs!
                let mut album_batches: std::collections::HashMap<String, Vec<String>> =
                    std::collections::HashMap::new();
                let mut fav_dks: Vec<String> = Vec::new();
                let mut arch_dks: Vec<String> = Vec::new();
                let mut ts_entries: Vec<(String, i64, i64)> = Vec::new();
                let mut desc_entries: Vec<(String, String)> = Vec::new();

                type PendingRelockEntry = (ReclaimItemRecord, String, Option<String>, String);
                let mut to_relock: Vec<PendingRelockEntry> = Vec::new();
                let mut non_locked_outcomes: Vec<(
                    ReclaimItemRecord,
                    Option<String>,
                    String,
                    Option<String>,
                )> = Vec::new();

                for (item, path, new_key) in ready_to_restore {
                    let display_name = if item.filename.is_empty() {
                        item.media_key.clone()
                    } else {
                        item.filename.clone()
                    };
                    let sha1_to_save = hashed_map
                        .get(&path)
                        .cloned()
                        .or_else(|| item.local_sha1.clone());
                    if let Some(ref sha1) = sha1_to_save {
                        let _ = db_r.insert_sha1(
                            sha1,
                            &acc_email,
                            new_key.as_deref(),
                            &item.filename,
                            "reclaimer",
                        );
                    }

                    let mut relock_failure: Option<String> = None;
                    let mut deferred_relock_dk: Option<String> = None;

                    if let Some(ref nk) = new_key {
                        for ak in &item.album_keys {
                            album_batches.entry(ak.clone()).or_default().push(nk.clone());
                        }
                        if let Some((new_dk, cloud_ts_opt)) = resolved_map.get(nk).cloned() {
                            if item.is_favorite {
                                fav_dks.push(new_dk.clone());
                            }
                            if item.is_archived {
                                arch_dks.push(new_dk.clone());
                            }
                            if !item.description.trim().is_empty() {
                                desc_entries.push((new_dk.clone(), item.description.clone()));
                            }
                            if item.timestamp_ms > 0 {
                                // Skip DaSgWe completely if EXIF/upload already landed the exact capture timestamp!
                                let already_matches = cloud_ts_opt.is_some_and(|raw_ts| {
                                    let cloud_ms = if raw_ts > 0 && raw_ts < 10_000_000_000 {
                                        raw_ts * 1000
                                    } else {
                                        raw_ts
                                    };
                                    (cloud_ms - item.timestamp_ms).abs() <= 2_000
                                });
                                if !already_matches {
                                    let tz_sec = if item.timezone_offset_ms != 0 {
                                        item.timezone_offset_ms / 1000
                                    } else {
                                        7 * 3600
                                    };
                                    ts_entries.push((new_dk.clone(), item.timestamp_ms / 1000, tz_sec));
                                }
                            }
                            if item.is_locked {
                                deferred_relock_dk = Some(new_dk);
                            }
                        } else if item.is_locked {
                            relock_failure = Some(
                                "Uploaded zero-quota, but could not resolve new dedup key to move back into Locked Folder.".to_string(),
                            );
                        }
                    } else if item.is_locked {
                        relock_failure = Some(
                            "Uploaded zero-quota, but upload returned no media key to move back into Locked Folder.".to_string(),
                        );
                    }

                    if let Some(dk) = deferred_relock_dk {
                        to_relock.push((item, dk, new_key, display_name));
                    } else {
                        non_locked_outcomes.push((item, new_key, display_name, relock_failure));
                    }
                }

                // Execute ALL batched metadata RPCs concurrently (typically 0–2 RPCs total per batch!)
                let albums_fut = async {
                    let mut stream = futures_util::stream::iter(album_batches)
                        .map(|(ak, mks)| async move {
                            for sub in mks.chunks(100) {
                                let _ = cloud.add_to_album(sub, &ak).await;
                            }
                        })
                        .buffer_unordered(4);
                    while stream.next().await.is_some() {}
                };
                let fav_fut = async {
                    if !fav_dks.is_empty() {
                        let _ = cloud.set_favorites_batch(&fav_dks, true).await;
                    }
                };
                let arch_fut = async {
                    if !arch_dks.is_empty() {
                        let _ = cloud.set_archives_batch(&arch_dks, true).await;
                    }
                };
                let ts_fut = async {
                    if !ts_entries.is_empty() {
                        let _ = cloud.set_timestamps_batch(&ts_entries).await;
                    }
                };
                let desc_fut = async {
                    if !desc_entries.is_empty() {
                        let mut stream = futures_util::stream::iter(desc_entries)
                            .map(|(dk, desc)| async move {
                                let _ = cloud.set_description(&dk, &desc).await;
                            })
                            .buffer_unordered(workers);
                        while stream.next().await.is_some() {}
                    }
                };
                tokio::join!(albums_fut, fav_fut, arch_fut, ts_fut, desc_fut);

                // Finalize non-locked items & items that failed key resolution
                for (item, new_key, display_name, relock_failure) in non_locked_outcomes {
                    if let Some(rf) = relock_failure {
                        let f = failed_r.fetch_add(1, Ordering::Relaxed) + 1;
                        db_r.update_reclaim_item(
                            item.id,
                            "failed",
                            None,
                            None,
                            new_key.as_deref(),
                            Some(&rf),
                        )?;
                        emit_progress(
                            &cb_r,
                            ReclaimProgressEvent {
                                job_id: jid.clone(),
                                status: "reuploading".to_string(),
                                item_id: Some(item.id),
                                filename: Some(display_name.clone()),
                                is_video: item.is_video,
                                step: "failed".to_string(),
                                item_percent: 100,
                                downloaded_bytes: 0,
                                total_bytes: None,
                                completed: completed_r.load(Ordering::Relaxed),
                                failed: f,
                                total,
                                message: format!("Re-lock failed for {display_name}"),
                            },
                        );
                    } else {
                        let c = completed_r.fetch_add(1, Ordering::Relaxed) + 1;
                        db_r.update_reclaim_item(
                            item.id,
                            "done",
                            None,
                            None,
                            new_key.as_deref(),
                            None,
                        )?;
                        if let Ok(mut g) = old_keys_r.lock() {
                            g.push(item.media_key.clone());
                        }
                        emit_progress(
                            &cb_r,
                            ReclaimProgressEvent {
                                job_id: jid.clone(),
                                status: "reuploading".to_string(),
                                item_id: Some(item.id),
                                filename: Some(display_name.clone()),
                                is_video: item.is_video,
                                step: "done".to_string(),
                                item_percent: 100,
                                downloaded_bytes: 0,
                                total_bytes: None,
                                completed: c,
                                failed: failed_r.load(Ordering::Relaxed),
                                total,
                                message: format!("Completed {display_name}"),
                            },
                        );
                    }
                }

                // Step 2D: Batch re-lock all locked items from this chunk in ONE StLnCe RPC,
                // never marking items `done` if Google reports NOT_FOUND or a partial RPC failure.
                if !to_relock.is_empty() {
                    let all_dks: Vec<String> =
                        to_relock.iter().map(|(_, dk, _, _)| dk.clone()).collect();
                    let _ = db_r.add_pending_relock(&acc_email, &all_dks, "reclaim");
                    let mut retry_relock: Vec<PendingRelockEntry> = Vec::new();
                    match cloud.move_to_locked_folder_checked(&all_dks).await {
                        Ok(not_found) => {
                            let nf_set: std::collections::HashSet<String> = not_found
                                .into_iter()
                                .map(|s| s.trim().to_string())
                                .collect();
                            let mut confirmed_dks: Vec<String> = Vec::new();
                            let mut confirmed_entries: Vec<PendingRelockEntry> = Vec::new();
                            for entry in to_relock {
                                if nf_set.contains(entry.1.trim()) {
                                    retry_relock.push(entry);
                                } else {
                                    confirmed_dks.push(entry.1.clone());
                                    confirmed_entries.push(entry);
                                }
                            }
                            if !confirmed_dks.is_empty() {
                                let _ = db_r.remove_pending_relock(&acc_email, &confirmed_dks);
                            }
                            for (item, _dk, new_key, display_name) in confirmed_entries {
                                let c = completed_r.fetch_add(1, Ordering::Relaxed) + 1;
                                db_r.update_reclaim_item(
                                    item.id,
                                    "done",
                                    None,
                                    None,
                                    new_key.as_deref(),
                                    None,
                                )?;
                                if let Ok(mut g) = old_keys_r.lock() {
                                    g.push(item.media_key.clone());
                                }
                                emit_progress(
                                    &cb_r,
                                    ReclaimProgressEvent {
                                        job_id: jid.clone(),
                                        status: "reuploading".to_string(),
                                        item_id: Some(item.id),
                                        filename: Some(display_name.clone()),
                                        is_video: item.is_video,
                                        step: "done".to_string(),
                                        item_percent: 100,
                                        downloaded_bytes: 0,
                                        total_bytes: None,
                                        completed: c,
                                        failed: failed_r.load(Ordering::Relaxed),
                                        total,
                                        message: format!("Completed {display_name}"),
                                    },
                                );
                            }
                        }
                        Err(_) => {
                            retry_relock = to_relock;
                        }
                    }

                    for (item, new_dk, new_key, display_name) in retry_relock {
                        let mut relocked = false;
                        let mut last_relock_err = String::new();
                        for attempt in 0..4u64 {
                            match cloud
                                .move_to_locked_folder_checked(std::slice::from_ref(&new_dk))
                                .await
                            {
                                Ok(nf) if nf.is_empty() => {
                                    relocked = true;
                                    break;
                                }
                                Ok(_) => {
                                    last_relock_err =
                                        "StLnCe returned NOT_FOUND (item was not verified in Locked Folder)"
                                            .to_string();
                                    if attempt < 3 {
                                        tokio::time::sleep(std::time::Duration::from_millis(
                                            1500 * (attempt + 1),
                                        ))
                                        .await;
                                    }
                                }
                                Err(e) => {
                                    last_relock_err = e.to_string();
                                    if attempt < 3 {
                                        tokio::time::sleep(std::time::Duration::from_millis(
                                            1500 * (attempt + 1),
                                        ))
                                        .await;
                                    }
                                }
                            }
                        }
                        if relocked {
                            let _ = db_r.remove_pending_relock(
                                &acc_email,
                                std::slice::from_ref(&new_dk),
                            );
                            let c = completed_r.fetch_add(1, Ordering::Relaxed) + 1;
                            db_r.update_reclaim_item(
                                item.id,
                                "done",
                                None,
                                None,
                                new_key.as_deref(),
                                None,
                            )?;
                            if let Ok(mut g) = old_keys_r.lock() {
                                g.push(item.media_key.clone());
                            }
                            emit_progress(
                                &cb_r,
                                ReclaimProgressEvent {
                                    job_id: jid.clone(),
                                    status: "reuploading".to_string(),
                                    item_id: Some(item.id),
                                    filename: Some(display_name.clone()),
                                    is_video: item.is_video,
                                    step: "done".to_string(),
                                    item_percent: 100,
                                    downloaded_bytes: 0,
                                    total_bytes: None,
                                    completed: c,
                                    failed: failed_r.load(Ordering::Relaxed),
                                    total,
                                    message: format!("Completed {display_name}"),
                                },
                            );
                        } else {
                            let rf = format!(
                                "Uploaded zero-quota, but moving back to Locked Folder failed (recorded in Locked Folder recovery banner — re-authorize and click Re-lock Pending): {}",
                                last_relock_err
                            );
                            let f = failed_r.fetch_add(1, Ordering::Relaxed) + 1;
                            db_r.update_reclaim_item(
                                item.id,
                                "failed",
                                None,
                                None,
                                new_key.as_deref(),
                                Some(&rf),
                            )?;
                            emit_progress(
                                &cb_r,
                                ReclaimProgressEvent {
                                    job_id: jid.clone(),
                                    status: "reuploading".to_string(),
                                    item_id: Some(item.id),
                                    filename: Some(display_name.clone()),
                                    is_video: item.is_video,
                                    step: "failed".to_string(),
                                    item_percent: 100,
                                    downloaded_bytes: 0,
                                    total_bytes: None,
                                    completed: completed_r.load(Ordering::Relaxed),
                                    failed: f,
                                    total,
                                    message: format!("Re-lock failed for {display_name}"),
                                },
                            );
                        }
                    }
                }
                Ok(())
            }
        };

        // Double-buffered pipeline: overlap Upload(batch k) with Restore+Re-lock(batch k-1)
        // so the network upload pipe never sits idle while metadata RPCs complete!
        let mut prev_uploaded: Vec<UploadedEntry> = Vec::new();
        for chunk in batches {
            if stop_flag.load(Ordering::Relaxed)
                || pause_flag.load(Ordering::Relaxed)
                || offline_flag.load(Ordering::Relaxed)
            {
                break;
            }
            if prev_uploaded.is_empty() {
                prev_uploaded = upload_one_batch(chunk).await?;
            } else {
                let to_restore = std::mem::take(&mut prev_uploaded);
                let (next_res, restore_res) =
                    tokio::join!(upload_one_batch(chunk), restore_one_batch(to_restore));
                restore_res?;
                prev_uploaded = next_res?;
            }
        }
        if !prev_uploaded.is_empty() {
            restore_one_batch(prev_uploaded).await?;
        }
    }

    let dropped_keys = old_keys_to_drop
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if !dropped_keys.is_empty() {
        let _ = db.delete_media_by_keys(&dropped_keys);
    }

    let completed = completed_cnt.load(Ordering::Relaxed);
    let failed = failed_cnt.load(Ordering::Relaxed);

    if stop_flag.load(Ordering::Relaxed) {
        db.update_reclaim_job_status(job_id, "stopped")?;
        emit_progress(
            &on_progress,
            ReclaimProgressEvent {
                job_id: job_id.to_string(),
                status: "stopped".to_string(),
                item_id: None,
                filename: None,
                is_video: false,
                step: "stopped".to_string(),
                item_percent: 0,
                downloaded_bytes: 0,
                total_bytes: None,
                completed,
                failed,
                total,
                message: "Stopped by user".to_string(),
            },
        );
        return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
    }
    if offline_flag.load(Ordering::Relaxed) {
        db.update_reclaim_job_status(job_id, "paused_offline")?;
        emit_progress(
            &on_progress,
            ReclaimProgressEvent {
                job_id: job_id.to_string(),
                status: "paused_offline".to_string(),
                item_id: None,
                filename: None,
                is_video: false,
                step: "paused_offline".to_string(),
                item_percent: 0,
                downloaded_bytes: 0,
                total_bytes: None,
                completed,
                failed,
                total,
                message: "Network offline — re-upload paused, safe to resume later".to_string(),
            },
        );
        return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
    }
    if pause_flag.load(Ordering::Relaxed) {
        db.update_reclaim_job_status(job_id, "paused")?;
        emit_progress(
            &on_progress,
            ReclaimProgressEvent {
                job_id: job_id.to_string(),
                status: "paused".to_string(),
                item_id: None,
                filename: None,
                is_video: false,
                step: "paused".to_string(),
                item_percent: 0,
                downloaded_bytes: 0,
                total_bytes: None,
                completed,
                failed,
                total,
                message: "Paused".to_string(),
            },
        );
        return Ok(db.get_reclaim_job(job_id)?.unwrap_or(job));
    }

    let final_items = db.list_reclaim_items(job_id)?;
    let any_done = final_items.iter().any(|i| i.state == "done");
    let any_failed = final_items.iter().any(|i| i.state == "failed");
    let final_status = if any_failed && !any_done {
        "failed"
    } else if any_failed {
        "completed_with_errors"
    } else {
        // Leave staged copies intact so the UI can ask the user before deleting them.
        let _ = &staging_dirs_seen;
        "done"
    };
    let _ = db.reconcile_reclaim_job_counts(job_id);
    db.update_reclaim_job_status(job_id, final_status)?;
    emit_progress(
        &on_progress,
        ReclaimProgressEvent {
            job_id: job_id.to_string(),
            status: final_status.to_string(),
            item_id: None,
            filename: None,
            is_video: false,
            step: final_status.to_string(),
            item_percent: 100,
            downloaded_bytes: 0,
            total_bytes: None,
            completed,
            failed,
            total,
            message: if any_failed {
                "Finished with some errors".to_string()
            } else {
                "All items reclaimed".to_string()
            },
        },
    );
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
        permanently_deleted: Mutex<Vec<String>>,
        restored_albums: Mutex<Vec<(String, String)>>,
        restored_favorites: Mutex<Vec<String>>,
        restored_archived: Mutex<Vec<String>>,
        restored_descriptions: Mutex<Vec<(String, String)>>,
        restored_timestamps: Mutex<Vec<(String, i64, i64)>>,
        restored_locked: Mutex<Vec<String>>,
        trash_empty: AtomicBool,
    }

    #[async_trait]
    impl ReclaimCloudClient for MockCloud {
        async fn resolve_download_url(&self, media_key: &str) -> Result<String, ReclaimError> {
            Ok(format!("https://mock.local/{media_key}"))
        }
        async fn fetch_item_metadata(
            &self,
            _media_key: &str,
        ) -> Result<(Vec<String>, Option<String>), ReclaimError> {
            Ok((vec!["alb1".into()], Some("Summer trip".into())))
        }
        async fn download_to_with_progress(
            &self,
            _url: &str,
            dest: &Path,
            mut on_progress: Box<dyn FnMut(u64, Option<u64>) + Send>,
        ) -> Result<u64, ReclaimError> {
            let bytes = [
                0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01, 0x02,
            ];
            std::fs::write(dest, bytes)?;
            on_progress(bytes.len() as u64, Some(bytes.len() as u64));
            Ok(bytes.len() as u64)
        }
        async fn move_to_trash(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
            self.trashed.lock().unwrap().extend_from_slice(dedup_keys);
            Ok(())
        }
        async fn delete_permanently(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
            self.permanently_deleted
                .lock()
                .unwrap()
                .extend_from_slice(dedup_keys);
            Ok(())
        }
        async fn is_trash_empty(&self) -> Result<bool, ReclaimError> {
            Ok(self.trash_empty.load(Ordering::Relaxed))
        }
        async fn add_to_album(
            &self,
            media_keys: &[String],
            album_key: &str,
        ) -> Result<(), ReclaimError> {
            for mk in media_keys {
                self.restored_albums
                    .lock()
                    .unwrap()
                    .push((mk.clone(), album_key.to_string()));
            }
            Ok(())
        }
        async fn resolve_dedup_key(&self, media_key: &str) -> Result<Option<String>, ReclaimError> {
            Ok(Some(format!("dk_{media_key}")))
        }
        async fn set_favorite(&self, dedup_key: &str, _favorite: bool) -> Result<(), ReclaimError> {
            self.restored_favorites
                .lock()
                .unwrap()
                .push(dedup_key.to_string());
            Ok(())
        }
        async fn set_archive(&self, dedup_key: &str, _archived: bool) -> Result<(), ReclaimError> {
            self.restored_archived
                .lock()
                .unwrap()
                .push(dedup_key.to_string());
            Ok(())
        }
        async fn set_description(
            &self,
            dedup_key: &str,
            description: &str,
        ) -> Result<(), ReclaimError> {
            self.restored_descriptions
                .lock()
                .unwrap()
                .push((dedup_key.to_string(), description.to_string()));
            Ok(())
        }
        async fn set_timestamp(
            &self,
            dedup_key: &str,
            ts_sec: i64,
            tz_sec: i64,
        ) -> Result<(), ReclaimError> {
            self.restored_timestamps
                .lock()
                .unwrap()
                .push((dedup_key.to_string(), ts_sec, tz_sec));
            Ok(())
        }
        async fn move_to_locked_folder(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
            self.restored_locked
                .lock()
                .unwrap()
                .extend_from_slice(dedup_keys);
            Ok(())
        }
    }

    #[tokio::test]
    async fn test_reclaimer_full_state_machine_and_metadata_restore() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        db.upsert_media_items(
            "op@gmail.com",
            &[MediaItem {
                media_key: "old_mk".into(),
                dedup_key: Some("old_dk".into()),
                timestamp: Some(1_700_000_000_000),
                timezone_offset: Some(25_200_000),
                is_favorite: Some(true),
                is_archived: Some(true),
                ..Default::default()
            }],
        )
        .unwrap();
        db.update_media_enrichment(
            "old_mk",
            Some("pic.jpg"),
            Some(13),
            Some(true),
            Some(13),
            Some(true),
        )
        .unwrap();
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
            permanently_deleted: Mutex::new(Vec::new()),
            restored_albums: Mutex::new(Vec::new()),
            restored_favorites: Mutex::new(Vec::new()),
            restored_archived: Mutex::new(Vec::new()),
            restored_descriptions: Mutex::new(Vec::new()),
            restored_timestamps: Mutex::new(Vec::new()),
            restored_locked: Mutex::new(Vec::new()),
            trash_empty: AtomicBool::new(false),
        };
        let pause = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let stage1 = run_reclaim_stage_to_trash(
            &db,
            &cloud,
            None,
            tmp.path(),
            &job.id,
            pause.clone(),
            stop.clone(),
            7,
            4,
            None,
        )
        .await
        .unwrap();
        assert_eq!(stage1.status, "await_trash_purge");
        assert_eq!(*cloud.trashed.lock().unwrap(), vec!["old_dk".to_string()]);

        // Must refuse to finalize while Trash isn't empty
        let uploader = MockUploadEngine;
        let waiting = run_reclaim_finalize(
            &db,
            &cloud,
            &uploader,
            &job.id,
            false,
            &UploadOptions::default(),
            pause.clone(),
            stop.clone(),
            4,
            None,
        )
        .await
        .unwrap();
        assert_eq!(waiting.status, "await_trash_purge");

        // Now mark Trash empty and finalize
        cloud.trash_empty.store(true, Ordering::Relaxed);
        let done = run_reclaim_finalize(
            &db,
            &cloud,
            &uploader,
            &job.id,
            false,
            &UploadOptions::default(),
            pause,
            stop,
            4,
            None,
        )
        .await
        .unwrap();
        assert_eq!(done.status, "done");
        assert_eq!(done.completed_items, 1);
        assert_eq!(cloud.restored_albums.lock().unwrap().len(), 1);
        assert_eq!(cloud.restored_albums.lock().unwrap()[0].1, "alb1");
        assert_eq!(cloud.restored_favorites.lock().unwrap().len(), 1);
        assert_eq!(cloud.restored_archived.lock().unwrap().len(), 1);
        assert_eq!(
            cloud.restored_descriptions.lock().unwrap()[0].1,
            "Summer trip"
        );
        assert_eq!(cloud.restored_timestamps.lock().unwrap()[0].1, 1_700_000_000);
    }

    #[tokio::test]
    async fn test_reclaimer_respects_stop_flag() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        db.upsert_media_items(
            "op@gmail.com",
            &[MediaItem {
                media_key: "mk1".into(),
                dedup_key: Some("dk1".into()),
                timestamp: Some(1_700_000_000_000),
                ..Default::default()
            }],
        )
        .unwrap();
        db.update_media_enrichment("mk1", Some("a.jpg"), Some(13), Some(true), Some(13), Some(true))
            .unwrap();
        let job = create_job_from_space_consuming(&db, "op@gmail.com", None).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cloud = MockCloud {
            trashed: Mutex::new(Vec::new()),
            permanently_deleted: Mutex::new(Vec::new()),
            restored_albums: Mutex::new(Vec::new()),
            restored_favorites: Mutex::new(Vec::new()),
            restored_archived: Mutex::new(Vec::new()),
            restored_descriptions: Mutex::new(Vec::new()),
            restored_timestamps: Mutex::new(Vec::new()),
            restored_locked: Mutex::new(Vec::new()),
            trash_empty: AtomicBool::new(false),
        };
        let pause = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(true));
        let res = run_reclaim_stage_to_trash(&db, &cloud, None, tmp.path(), &job.id, pause, stop, 7, 4, None)
            .await
            .unwrap();
        assert_eq!(res.status, "stopped");
        assert!(cloud.trashed.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_reclaimer_refuses_trash_on_exif_failure_and_cleans_staging_dir() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        db.upsert_media_items(
            "op@gmail.com",
            &[MediaItem {
                media_key: "mk_exif".into(),
                dedup_key: Some("dk_exif".into()),
                timestamp: Some(1_700_000_000_000),
                ..Default::default()
            }],
        )
        .unwrap();
        db.update_media_enrichment(
            "mk_exif",
            Some("a.jpg"),
            Some(13),
            Some(true),
            Some(13),
            Some(true),
        )
        .unwrap();
        let job = create_job_from_space_consuming(&db, "op@gmail.com", None).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cloud = MockCloud {
            trashed: Mutex::new(Vec::new()),
            permanently_deleted: Mutex::new(Vec::new()),
            restored_albums: Mutex::new(Vec::new()),
            restored_favorites: Mutex::new(Vec::new()),
            restored_archived: Mutex::new(Vec::new()),
            restored_descriptions: Mutex::new(Vec::new()),
            restored_timestamps: Mutex::new(Vec::new()),
            restored_locked: Mutex::new(Vec::new()),
            trash_empty: AtomicBool::new(true),
        };
        let pause = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let bad_et = Path::new("definitely-missing-exiftool-binary-xyz");
        let res = run_reclaim_stage_to_trash(
            &db,
            &cloud,
            Some(bad_et),
            tmp.path(),
            &job.id,
            pause.clone(),
            stop.clone(),
            7,
            4,
            None,
        )
        .await
        .unwrap();
        assert_eq!(res.status, "failed");
        assert!(cloud.trashed.lock().unwrap().is_empty());

        // Now verify staging dir is removed when a job finishes cleanly
        let job2 = create_job_from_space_consuming(&db, "op@gmail.com", None).unwrap();
        let s1 = run_reclaim_stage_to_trash(
            &db,
            &cloud,
            None,
            tmp.path(),
            &job2.id,
            pause.clone(),
            stop.clone(),
            7,
            4,
            None,
        )
        .await
        .unwrap();
        assert_eq!(s1.status, "await_trash_purge");
        let job_dir = tmp.path().join(&job2.id);
        assert!(job_dir.exists());
        let s2 = run_reclaim_finalize(
            &db,
            &cloud,
            &MockUploadEngine,
            &job2.id,
            false,
            &UploadOptions::default(),
            pause,
            stop,
            4,
            None,
        )
        .await
        .unwrap();
        assert_eq!(s2.status, "done");
        let stats_before = get_job_staging_stats(tmp.path(), &job2.id);
        assert_eq!(stats_before.files, 1, "staged file must be preserved until user confirms cleanup");
        let (deleted, freed) = cleanup_job_staging(&db, tmp.path(), &job2.id).unwrap();
        assert_eq!(deleted, 1);
        assert!(freed > 0);
        assert!(!job_dir.exists(), "empty staging dir should be cleaned up after user cleanup");
    }

    #[test]
    fn test_create_job_rejects_empty_space_consuming() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        let err = create_job_from_space_consuming(&db, "op@gmail.com", None)
            .expect_err("empty candidate list must not create a 0-item reclaim job");
        assert!(matches!(err, ReclaimError::SafetyViolation(_)));
        assert!(err.to_string().contains("No space-consuming items found"));
        assert!(db.list_reclaim_jobs(Some("op@gmail.com")).unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_reclaim_parallel_stage_and_finalize() {
        use std::sync::atomic::AtomicUsize;

        struct ParallelMockCloud {
            in_flight: AtomicUsize,
            max_in_flight: AtomicUsize,
            trashed: Mutex<Vec<String>>,
            restored_albums: AtomicUsize,
            restored_ts: AtomicUsize,
        }

        #[async_trait]
        impl ReclaimCloudClient for ParallelMockCloud {
            async fn resolve_download_url(&self, media_key: &str) -> Result<String, ReclaimError> {
                Ok(format!("https://mock.local/{media_key}"))
            }
            async fn fetch_item_metadata(
                &self,
                _media_key: &str,
            ) -> Result<(Vec<String>, Option<String>), ReclaimError> {
                Ok((vec!["alb1".into()], Some("Parallel test".into())))
            }
            async fn download_to_with_progress(
                &self,
                _url: &str,
                dest: &Path,
                mut on_progress: Box<dyn FnMut(u64, Option<u64>) + Send>,
            ) -> Result<u64, ReclaimError> {
                let cur = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                self.max_in_flight.fetch_max(cur, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                let bytes = [
                    0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01, 0x02,
                ];
                std::fs::write(dest, bytes)?;
                self.in_flight.fetch_sub(1, Ordering::SeqCst);
                on_progress(bytes.len() as u64, Some(bytes.len() as u64));
                Ok(bytes.len() as u64)
            }
            async fn move_to_trash(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
                self.trashed.lock().unwrap().extend_from_slice(dedup_keys);
                Ok(())
            }
            async fn delete_permanently(&self, _dedup_keys: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn is_trash_empty(&self) -> Result<bool, ReclaimError> {
                Ok(true)
            }
            async fn add_to_album(&self, media_keys: &[String], _album_key: &str) -> Result<(), ReclaimError> {
                self.restored_albums.fetch_add(media_keys.len(), Ordering::Relaxed);
                Ok(())
            }
            async fn resolve_dedup_key(&self, media_key: &str) -> Result<Option<String>, ReclaimError> {
                Ok(Some(format!("dk_{media_key}")))
            }
            async fn set_favorite(&self, _dedup_key: &str, _favorite: bool) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_archive(&self, _dedup_key: &str, _archived: bool) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_description(&self, _dedup_key: &str, _description: &str) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_timestamp(&self, _dedup_key: &str, _ts_sec: i64, _tz_sec: i64) -> Result<(), ReclaimError> {
                self.restored_ts.fetch_add(1, Ordering::Relaxed);
                Ok(())
            }
            async fn move_to_locked_folder(&self, _dedup_keys: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
        }

        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        let items: Vec<MediaItem> = (0..12)
            .map(|i| MediaItem {
                media_key: format!("mk_{i}"),
                dedup_key: Some(format!("dk_{i}")),
                timestamp: Some(1_700_000_000_000 + i * 1000),
                ..Default::default()
            })
            .collect();
        db.upsert_media_items("op@gmail.com", &items).unwrap();
        for i in 0..12 {
            db.update_media_enrichment(
                &format!("mk_{i}"),
                Some(&format!("img_{i}.jpg")),
                Some(13),
                Some(true),
                Some(13),
                Some(true),
            )
            .unwrap();
        }

        let job = create_job_from_space_consuming(&db, "op@gmail.com", None).unwrap();
        assert_eq!(job.total_items, 12);
        let tmp = tempfile::tempdir().unwrap();
        let cloud = ParallelMockCloud {
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
            trashed: Mutex::new(Vec::new()),
            restored_albums: AtomicUsize::new(0),
            restored_ts: AtomicUsize::new(0),
        };
        let pause = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));

        let s1 = run_reclaim_stage_to_trash(&db, &cloud, None, tmp.path(), &job.id, pause.clone(), stop.clone(), 7, 4, None)
            .await
            .unwrap();
        assert_eq!(s1.status, "await_trash_purge");
        assert!(
            cloud.max_in_flight.load(Ordering::SeqCst) > 1,
            "expected concurrent downloads (>1 in flight), got {}",
            cloud.max_in_flight.load(Ordering::SeqCst)
        );
        assert_eq!(cloud.trashed.lock().unwrap().len(), 12);

        let s2 = run_reclaim_finalize(&db, &cloud, &MockUploadEngine, &job.id, false, &UploadOptions::default(), pause, stop, 4, None)
            .await
            .unwrap();
        assert_eq!(s2.status, "done");
        assert_eq!(s2.completed_items, 12);
        assert_eq!(cloud.restored_albums.load(Ordering::Relaxed), 12);
        assert_eq!(cloud.restored_ts.load(Ordering::Relaxed), 12);
        let stats_before = get_job_staging_stats(tmp.path(), &job.id);
        assert_eq!(stats_before.files, 12);
        let (deleted, _) = cleanup_job_staging(&db, tmp.path(), &job.id).unwrap();
        assert_eq!(deleted, 12);
        assert!(!tmp.path().join(&job.id).exists());
    }

    #[tokio::test]
    async fn test_phase2_batched_rpc_and_double_buffer_overlap() {
        use std::sync::atomic::AtomicUsize;

        struct PipelineBenchCloud {
            uploading: Arc<AtomicBool>,
            saw_overlap: Arc<AtomicBool>,
            resolve_batch_calls: AtomicUsize,
            ts_batch_calls: AtomicUsize,
            relock_batch_calls: AtomicUsize,
            relocked_items: AtomicUsize,
        }

        #[async_trait]
        impl ReclaimCloudClient for PipelineBenchCloud {
            async fn resolve_download_url(&self, _: &str) -> Result<String, ReclaimError> {
                Ok("https://mock".into())
            }
            async fn fetch_item_metadata(&self, _: &str) -> Result<(Vec<String>, Option<String>), ReclaimError> {
                Ok((vec![], None))
            }
            async fn download_to_with_progress(
                &self,
                _: &str,
                _: &Path,
                _: Box<dyn FnMut(u64, Option<u64>) + Send>,
            ) -> Result<u64, ReclaimError> {
                Ok(0)
            }
            async fn move_to_trash(&self, _: &[String]) -> Result<(), ReclaimError> { Ok(()) }
            async fn delete_permanently(&self, _: &[String]) -> Result<(), ReclaimError> { Ok(()) }
            async fn is_trash_empty(&self) -> Result<bool, ReclaimError> { Ok(true) }
            async fn add_to_album(&self, _: &[String], _: &str) -> Result<(), ReclaimError> { Ok(()) }
            async fn resolve_dedup_key(&self, mk: &str) -> Result<Option<String>, ReclaimError> {
                Ok(Some(format!("dk_{mk}")))
            }
            async fn resolve_uploaded_batch(
                &self,
                items: &[(String, Option<String>)],
            ) -> std::collections::HashMap<String, (String, Option<i64>)> {
                self.resolve_batch_calls.fetch_add(1, Ordering::SeqCst);
                if self.uploading.load(Ordering::SeqCst) {
                    self.saw_overlap.store(true, Ordering::SeqCst);
                }
                tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                if self.uploading.load(Ordering::SeqCst) {
                    self.saw_overlap.store(true, Ordering::SeqCst);
                }
                items
                    .iter()
                    .map(|(mk, _)| (mk.clone(), (format!("dk_{mk}"), Some(1_700_000_000_000))))
                    .collect()
            }
            async fn set_favorite(&self, _: &str, _: bool) -> Result<(), ReclaimError> { Ok(()) }
            async fn set_archive(&self, _: &str, _: bool) -> Result<(), ReclaimError> { Ok(()) }
            async fn set_description(&self, _: &str, _: &str) -> Result<(), ReclaimError> { Ok(()) }
            async fn set_timestamp(&self, _: &str, _: i64, _: i64) -> Result<(), ReclaimError> { Ok(()) }
            async fn set_timestamps_batch(&self, entries: &[(String, i64, i64)]) -> Result<(), ReclaimError> {
                if !entries.is_empty() {
                    self.ts_batch_calls.fetch_add(1, Ordering::SeqCst);
                }
                Ok(())
            }
            async fn move_to_locked_folder(&self, dedup_keys: &[String]) -> Result<(), ReclaimError> {
                self.relock_batch_calls.fetch_add(1, Ordering::SeqCst);
                self.relocked_items.fetch_add(dedup_keys.len(), Ordering::SeqCst);
                Ok(())
            }
        }

        struct SlowBatchUploader {
            uploading: Arc<AtomicBool>,
            upload_calls: AtomicUsize,
        }

        #[async_trait]
        impl UploadEngine for SlowBatchUploader {
            async fn creds_add_stdin(&self, _: &str, _: Option<&str>) -> Result<String, crate::uploader::UploadError> {
                Ok("a@b.c".into())
            }
            async fn creds_list(&self) -> Result<Vec<(String, bool)>, crate::uploader::UploadError> { Ok(vec![]) }
            async fn creds_set(&self, _: &str) -> Result<(), crate::uploader::UploadError> { Ok(()) }
            async fn creds_remove(&self, _: &str) -> Result<(), crate::uploader::UploadError> { Ok(()) }
            async fn upload_paths(
                &self,
                paths: &[PathBuf],
                _: &UploadOptions,
            ) -> Result<crate::uploader::UploadSummary, crate::uploader::UploadError> {
                self.upload_calls.fetch_add(1, Ordering::SeqCst);
                self.uploading.store(true, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(80)).await;
                self.uploading.store(false, Ordering::SeqCst);
                let results = paths
                    .iter()
                    .enumerate()
                    .map(|(i, p)| crate::uploader::UploadItemResult {
                        path: p.to_string_lossy().to_string(),
                        success: true,
                        skipped: false,
                        media_key: Some(format!("new_mk_{}_{}", p.file_name().unwrap().to_string_lossy(), i)),
                        error: None,
                    })
                    .collect();
                Ok(crate::uploader::UploadSummary {
                    total: paths.len(),
                    succeeded: paths.len(),
                    failed: 0,
                    skipped: 0,
                    results,
                })
            }
        }

        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let photos: Vec<PhotoRecord> = (0..96)
            .map(|i| PhotoRecord {
                account_email: "op@gmail.com".into(),
                media_key: format!("mk_{i}"),
                dedup_key: format!("dk_{i}"),
                filename: format!("img_{i}.jpg"),
                thumb_url: String::new(),
                res_width: 1000,
                res_height: 1000,
                timestamp_ms: 1_700_000_000_000,
                timezone_offset_ms: 7 * 3600 * 1000,
                creation_timestamp_ms: 1_700_000_000_000,
                size_bytes: 500_000,
                takes_up_space: Some(true),
                space_taken: 500_000,
                is_original_quality: Some(true),
                is_archived: false,
                is_favorite: false,
                is_video: false,
                duration_ms: 0,
                is_live_photo: false,
                is_owned: true,
                sha1_hex: None,
                dhash_hex: None,
                albums: vec![],
            })
            .collect();
        let job = db.create_reclaim_job_with_locked("op@gmail.com", &photos, true).unwrap();
        let job_items = db.list_reclaim_items(&job.id).unwrap();
        for it in &job_items {
            let p = tmp.path().join(format!("{}_{}", it.id, it.filename));
            std::fs::write(&p, b"\xFF\xD8\xFF\xE0\x00\x10JFIF\x00\x01\x01\x00").unwrap();
            db.update_reclaim_item(
                it.id,
                "await_trash_purge",
                Some(&p.to_string_lossy()),
                Some("0123456789abcdef0123456789abcdef01234567"),
                None,
                None,
            )
            .unwrap();
        }

        let uploading = Arc::new(AtomicBool::new(false));
        let saw_overlap = Arc::new(AtomicBool::new(false));
        let cloud = PipelineBenchCloud {
            uploading: uploading.clone(),
            saw_overlap: saw_overlap.clone(),
            resolve_batch_calls: AtomicUsize::new(0),
            ts_batch_calls: AtomicUsize::new(0),
            relock_batch_calls: AtomicUsize::new(0),
            relocked_items: AtomicUsize::new(0),
        };
        let uploader = SlowBatchUploader {
            uploading,
            upload_calls: AtomicUsize::new(0),
        };

        let res = run_reclaim_finalize(
            &db,
            &cloud,
            &uploader,
            &job.id,
            true,
            &UploadOptions::default(),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            6,
            None,
        )
        .await
        .unwrap();

        assert_eq!(res.status, "done");
        assert_eq!(res.completed_items, 96);
        assert_eq!(uploader.upload_calls.load(Ordering::SeqCst), 2, "expected 2 batches of 48 items");
        assert_eq!(cloud.resolve_batch_calls.load(Ordering::SeqCst), 2, "expected 1 batched swbisb per batch");
        assert_eq!(cloud.ts_batch_calls.load(Ordering::SeqCst), 0, "expected DaSgWe skipped when EXIF timestamp matches");
        assert_eq!(cloud.relock_batch_calls.load(Ordering::SeqCst), 2, "expected 1 batched StLnCe per batch");
        assert_eq!(cloud.relocked_items.load(Ordering::SeqCst), 96);
        assert!(saw_overlap.load(Ordering::SeqCst), "expected batch 1 restore to overlap batch 2 upload");
    }

    #[tokio::test]
    async fn test_reclaim_auto_empty_trash_hands_free() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        db.upsert_media_items(
            "op@gmail.com",
            &[MediaItem {
                media_key: "mk_auto".into(),
                dedup_key: Some("dk_auto".into()),
                timestamp: Some(1_700_000_000_000),
                ..Default::default()
            }],
        )
        .unwrap();
        db.update_media_enrichment(
            "mk_auto",
            Some("auto.jpg"),
            Some(13),
            Some(true),
            Some(13),
            Some(true),
        )
        .unwrap();
        let job = create_job_from_space_consuming(&db, "op@gmail.com", None).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cloud = MockCloud {
            trashed: Mutex::new(Vec::new()),
            permanently_deleted: Mutex::new(Vec::new()),
            restored_albums: Mutex::new(Vec::new()),
            restored_favorites: Mutex::new(Vec::new()),
            restored_archived: Mutex::new(Vec::new()),
            restored_descriptions: Mutex::new(Vec::new()),
            restored_timestamps: Mutex::new(Vec::new()),
            restored_locked: Mutex::new(Vec::new()),
            trash_empty: AtomicBool::new(false),
        };
        let pause = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));

        let s1 = run_reclaim_stage_to_trash(&db, &cloud, None, tmp.path(), &job.id, pause.clone(), stop.clone(), 7, 2, None)
            .await
            .unwrap();
        assert_eq!(s1.status, "await_trash_purge");
        let purged = purge_job_items_from_trash(&db, &cloud, &job.id, None).await.unwrap();
        assert_eq!(purged, 1);
        assert_eq!(*cloud.permanently_deleted.lock().unwrap(), vec!["dk_auto".to_string()]);

        let s2 = run_reclaim_finalize(&db, &cloud, &MockUploadEngine, &job.id, true, &UploadOptions::default(), pause, stop, 2, None)
            .await
            .unwrap();
        assert_eq!(s2.status, "done");
        assert_eq!(s2.completed_items, 1);
    }

    #[tokio::test]
    async fn test_should_resume_phase2_recovers_failed_uploads_with_local_copy() {
        struct FailOnceUploader {
            fail_all: AtomicBool,
        }

        #[async_trait]
        impl UploadEngine for FailOnceUploader {
            async fn creds_add_stdin(&self, _s: &str, _p: Option<&str>) -> Result<String, crate::uploader::UploadError> {
                Ok("op@gmail.com".into())
            }
            async fn creds_list(&self) -> Result<Vec<(String, bool)>, crate::uploader::UploadError> {
                Ok(vec![])
            }
            async fn creds_set(&self, _e: &str) -> Result<(), crate::uploader::UploadError> {
                Ok(())
            }
            async fn creds_remove(&self, _e: &str) -> Result<(), crate::uploader::UploadError> {
                Ok(())
            }
            async fn upload_paths(
                &self,
                paths: &[PathBuf],
                _opts: &UploadOptions,
            ) -> Result<crate::uploader::UploadSummary, crate::uploader::UploadError> {
                if self.fail_all.load(Ordering::Relaxed) {
                    return Err(crate::uploader::UploadError::Command("simulated flag error".into()));
                }
                let results = paths
                    .iter()
                    .map(|p| crate::uploader::UploadItemResult {
                        path: p.to_string_lossy().to_string(),
                        success: true,
                        skipped: false,
                        media_key: Some(format!("AF1QipNew_{}", uuid::Uuid::new_v4().simple())),
                        error: None,
                    })
                    .collect();
                Ok(crate::uploader::UploadSummary {
                    total: paths.len(),
                    succeeded: paths.len(),
                    failed: 0,
                    skipped: 0,
                    results,
                })
            }
        }

        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        db.upsert_media_items(
            "op@gmail.com",
            &[MediaItem {
                media_key: "mk_rec".into(),
                dedup_key: Some("dk_rec".into()),
                timestamp: Some(1_700_000_000_000),
                ..Default::default()
            }],
        )
        .unwrap();
        db.update_media_enrichment("mk_rec", Some("rec.jpg"), Some(13), Some(true), Some(13), Some(true))
            .unwrap();
        let job = create_job_from_space_consuming(&db, "op@gmail.com", None).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cloud = MockCloud {
            trashed: Mutex::new(Vec::new()),
            permanently_deleted: Mutex::new(Vec::new()),
            restored_albums: Mutex::new(Vec::new()),
            restored_favorites: Mutex::new(Vec::new()),
            restored_archived: Mutex::new(Vec::new()),
            restored_descriptions: Mutex::new(Vec::new()),
            restored_timestamps: Mutex::new(Vec::new()),
            restored_locked: Mutex::new(Vec::new()),
            trash_empty: AtomicBool::new(true),
        };
        let pause = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));

        let s1 = run_reclaim_stage_to_trash(&db, &cloud, None, tmp.path(), &job.id, pause.clone(), stop.clone(), 7, 2, None)
            .await
            .unwrap();
        assert_eq!(s1.status, "await_trash_purge");

        // All Phase 2 uploads fail -> job status must be "failed" (not "completed_with_errors"), local copy intact!
        let uploader = FailOnceUploader {
            fail_all: AtomicBool::new(true),
        };
        let failed_job = run_reclaim_finalize(&db, &cloud, &uploader, &job.id, true, &UploadOptions::default(), pause.clone(), stop.clone(), 2, None)
            .await
            .unwrap();
        assert_eq!(failed_job.status, "failed");

        let items_after_fail = db.list_reclaim_items(&job.id).unwrap();
        assert!(
            should_resume_phase2(&items_after_fail),
            "must resume Phase 2 when failed items still have verified local copies on disk"
        );

        // Retry with fixed uploader -> completes cleanly from disk!
        uploader.fail_all.store(false, Ordering::Relaxed);
        let done_job = run_reclaim_finalize(&db, &cloud, &uploader, &job.id, true, &UploadOptions::default(), pause, stop, 2, None)
            .await
            .unwrap();
        assert_eq!(done_job.status, "done");
        assert_eq!(done_job.completed_items, 1);
    }

    #[tokio::test]
    async fn test_cleanup_job_staging_preserves_failed_items() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        db.upsert_media_items(
            "op@gmail.com",
            &[
                MediaItem {
                    media_key: "mk_ok".into(),
                    dedup_key: Some("dk_ok".into()),
                    timestamp: Some(1_700_000_000_000),
                    ..Default::default()
                },
                MediaItem {
                    media_key: "mk_bad".into(),
                    dedup_key: Some("dk_bad".into()),
                    timestamp: Some(1_700_000_001_000),
                    ..Default::default()
                },
            ],
        )
        .unwrap();
        db.update_media_enrichment("mk_ok", Some("ok.jpg"), Some(13), Some(true), Some(13), Some(true))
            .unwrap();
        db.update_media_enrichment("mk_bad", Some("bad.jpg"), Some(13), Some(true), Some(13), Some(true))
            .unwrap();
        let job = create_job_from_space_consuming(&db, "op@gmail.com", None).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let job_dir = tmp.path().join(&job.id);
        std::fs::create_dir_all(&job_dir).unwrap();
        let p_ok = job_dir.join("ok.jpg");
        let p_bad = job_dir.join("bad.jpg");
        std::fs::write(&p_ok, vec![1u8; 64]).unwrap();
        std::fs::write(&p_bad, vec![2u8; 96]).unwrap();

        let items = db.list_reclaim_items(&job.id).unwrap();
        for it in items {
            if it.media_key == "mk_ok" {
                db.update_reclaim_item(it.id, "done", Some(&p_ok.to_string_lossy()), Some("s1"), Some("n1"), None)
                    .unwrap();
            } else {
                db.update_reclaim_item(it.id, "failed", Some(&p_bad.to_string_lossy()), Some("s2"), None, Some("err"))
                    .unwrap();
            }
        }

        let (deleted, freed) = cleanup_job_staging(&db, tmp.path(), &job.id).unwrap();
        assert_eq!(deleted, 1);
        assert_eq!(freed, 64);
        assert!(!p_ok.exists(), "done item local file should be deleted");
        assert!(p_bad.exists(), "failed item local file must be preserved");
        assert!(job_dir.exists(), "job dir should remain while failed file exists");
    }

    #[tokio::test]
    async fn test_reclaim_not_found_prunes_stale_media_and_skips() {
        struct NotFoundCloud;

        #[async_trait]
        impl ReclaimCloudClient for NotFoundCloud {
            async fn resolve_download_url(&self, _media_key: &str) -> Result<String, ReclaimError> {
                Err(ReclaimError::Rpc(crate::rpc::RpcError::Api {
                    rpcid: "VrseUb".into(),
                    code: Some(5),
                    message: "Google API error 5 for VrseUb".into(),
                    retryable: false,
                }))
            }
            async fn fetch_item_metadata(
                &self,
                _media_key: &str,
            ) -> Result<(Vec<String>, Option<String>), ReclaimError> {
                Err(ReclaimError::Rpc(crate::rpc::RpcError::Api {
                    rpcid: "fDcn4b".into(),
                    code: Some(5),
                    message: "Google API error 5 for fDcn4b".into(),
                    retryable: false,
                }))
            }
            async fn download_to_with_progress(
                &self,
                _url: &str,
                _dest: &Path,
                _on_progress: Box<dyn FnMut(u64, Option<u64>) + Send>,
            ) -> Result<u64, ReclaimError> {
                unreachable!("should not download missing cloud item")
            }
            async fn move_to_trash(&self, _dedup_keys: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn delete_permanently(&self, _dedup_keys: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn is_trash_empty(&self) -> Result<bool, ReclaimError> {
                Ok(true)
            }
            async fn add_to_album(
                &self,
                _media_keys: &[String],
                _album_key: &str,
            ) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn resolve_dedup_key(&self, _media_key: &str) -> Result<Option<String>, ReclaimError> {
                Ok(None)
            }
            async fn set_favorite(&self, _dedup_key: &str, _favorite: bool) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_archive(&self, _dedup_key: &str, _archived: bool) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_description(
                &self,
                _dedup_key: &str,
                _description: &str,
            ) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_timestamp(
                &self,
                _dedup_key: &str,
                _ts_sec: i64,
                _tz_sec: i64,
            ) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn move_to_locked_folder(&self, _dedup_keys: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
        }

        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        db.upsert_media_items(
            "op@gmail.com",
            &[MediaItem {
                media_key: "mk_stale".into(),
                dedup_key: Some("dk_stale".into()),
                timestamp: Some(1_700_000_000_000),
                ..Default::default()
            }],
        )
        .unwrap();
        db.update_media_enrichment(
            "mk_stale",
            Some("IMG_0189.JPG"),
            Some(100),
            Some(true),
            Some(100),
            Some(true),
        )
        .unwrap();
        let job = create_job_from_space_consuming(&db, "op@gmail.com", None).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let pause = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));

        let res = run_reclaim_stage_to_trash(
            &db,
            &NotFoundCloud,
            None,
            tmp.path(),
            &job.id,
            pause,
            stop,
            7,
            2,
            None,
        )
        .await
        .unwrap();

        assert_eq!(res.status, "done");
        assert_eq!(res.failed_items, 0);
        assert_eq!(
            db.get_space_consuming_stats(Some("op@gmail.com")).unwrap(),
            (0, 0)
        );
        let items = db.list_reclaim_items(&job.id).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].state, "skipped");
    }

    #[tokio::test]
    async fn test_resume_skips_reupload_when_new_key_exists_and_keeps_skipped() {
        struct CountingUploader {
            calls: Arc<AtomicI64>,
        }
        #[async_trait]
        impl UploadEngine for CountingUploader {
            async fn creds_add_stdin(&self, _s: &str, _p: Option<&str>) -> Result<String, crate::uploader::UploadError> {
                Ok("op@gmail.com".into())
            }
            async fn creds_list(&self) -> Result<Vec<(String, bool)>, crate::uploader::UploadError> {
                Ok(vec![])
            }
            async fn creds_set(&self, _e: &str) -> Result<(), crate::uploader::UploadError> {
                Ok(())
            }
            async fn creds_remove(&self, _e: &str) -> Result<(), crate::uploader::UploadError> {
                Ok(())
            }
            async fn upload_paths(
                &self,
                paths: &[PathBuf],
                _opts: &UploadOptions,
            ) -> Result<crate::uploader::UploadSummary, crate::uploader::UploadError> {
                self.calls.fetch_add(1, Ordering::Relaxed);
                Ok(crate::uploader::UploadSummary {
                    total: paths.len(),
                    succeeded: paths.len(),
                    failed: 0,
                    skipped: 0,
                    results: vec![crate::uploader::UploadItemResult {
                        path: paths[0].to_string_lossy().to_string(),
                        success: true,
                        skipped: false,
                        media_key: Some("fresh-mk".into()),
                        error: None,
                    }],
                })
            }
        }

        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        db.upsert_media_items(
            "op@gmail.com",
            &[
                MediaItem {
                    media_key: "mk_uploaded".into(),
                    dedup_key: Some("dk_uploaded".into()),
                    timestamp: Some(1_700_000_000_000),
                    ..Default::default()
                },
                MediaItem {
                    media_key: "mk_skipped".into(),
                    dedup_key: Some("dk_skipped".into()),
                    timestamp: Some(1_700_000_000_000),
                    ..Default::default()
                },
            ],
        )
        .unwrap();
        db.update_media_enrichment("mk_uploaded", Some("u.jpg"), Some(100), Some(true), Some(100), Some(true)).unwrap();
        db.update_media_enrichment("mk_skipped", Some("s.jpg"), Some(100), Some(true), Some(100), Some(true)).unwrap();
        let job = create_job_from_space_consuming(&db, "op@gmail.com", None).unwrap();
        let items = db.list_reclaim_items(&job.id).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let staged = tmp.path().join("u.jpg");
        std::fs::write(&staged, b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01").unwrap();

        let uploaded_item = items.iter().find(|i| i.media_key == "mk_uploaded").unwrap();
        let skipped_item = items.iter().find(|i| i.media_key == "mk_skipped").unwrap();
        db.update_reclaim_item(
            uploaded_item.id,
            "await_trash_purge",
            Some(&staged.to_string_lossy()),
            Some("deadbeef"),
            Some("already-uploaded-mk"),
            None,
        )
        .unwrap();
        db.update_reclaim_item(skipped_item.id, "skipped", None, None, None, Some("deleted on cloud"))
            .unwrap();

        let calls = Arc::new(AtomicI64::new(0));
        let uploader = CountingUploader { calls: calls.clone() };
        let cloud = MockCloud {
            trashed: Mutex::new(Vec::new()),
            permanently_deleted: Mutex::new(Vec::new()),
            restored_albums: Mutex::new(Vec::new()),
            restored_favorites: Mutex::new(Vec::new()),
            restored_archived: Mutex::new(Vec::new()),
            restored_descriptions: Mutex::new(Vec::new()),
            restored_timestamps: Mutex::new(Vec::new()),
            restored_locked: Mutex::new(Vec::new()),
            trash_empty: AtomicBool::new(true),
        };
        let done = run_reclaim_finalize(
            &db,
            &cloud,
            &uploader,
            &job.id,
            true,
            &UploadOptions::default(),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            2,
            None,
        )
        .await
        .unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 0, "must NOT re-upload item with existing new_media_key");
        assert_eq!(done.status, "done");
        let after = db.list_reclaim_items(&job.id).unwrap();
        assert_eq!(after.iter().find(|i| i.media_key == "mk_uploaded").unwrap().state, "done");
        assert_eq!(after.iter().find(|i| i.media_key == "mk_skipped").unwrap().state, "skipped");
    }

    #[tokio::test]
    async fn test_reclaimer_restores_locked_folder_flag() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        let seed = PhotoRecord {
            account_email: "op@gmail.com".into(),
            media_key: "lock_mk".into(),
            dedup_key: "lock_dk".into(),
            filename: "secret.jpg".into(),
            thumb_url: String::new(),
            res_width: 1000,
            res_height: 800,
            timestamp_ms: 1_700_000_000_000,
            timezone_offset_ms: 25_200_000,
            creation_timestamp_ms: 1_700_000_000_000,
            size_bytes: 13,
            takes_up_space: Some(true),
            space_taken: 13,
            is_original_quality: Some(true),
            is_archived: false,
            is_favorite: false,
            is_video: false,
            duration_ms: 0,
            is_live_photo: false,
            is_owned: true,
            sha1_hex: None,
            dhash_hex: None,
            albums: Vec::new(),
        };
        let job = db
            .create_reclaim_job_with_locked("op@gmail.com", &[seed], true)
            .unwrap();
        let items = db.list_reclaim_items(&job.id).unwrap();
        assert!(items[0].is_locked);

        let tmp = tempfile::tempdir().unwrap();
        let local_file = tmp.path().join("secret.jpg");
        std::fs::write(&local_file, [0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0, 1]).unwrap();
        db.update_reclaim_item(
            items[0].id,
            "await_trash_purge",
            Some(&local_file.to_string_lossy()),
            Some("deadbeef"),
            None,
            None,
        )
        .unwrap();

        let cloud = MockCloud {
            trashed: Mutex::new(Vec::new()),
            permanently_deleted: Mutex::new(Vec::new()),
            restored_albums: Mutex::new(Vec::new()),
            restored_favorites: Mutex::new(Vec::new()),
            restored_archived: Mutex::new(Vec::new()),
            restored_descriptions: Mutex::new(Vec::new()),
            restored_timestamps: Mutex::new(Vec::new()),
            restored_locked: Mutex::new(Vec::new()),
            trash_empty: AtomicBool::new(true),
        };
        let uploader = MockUploadEngine;
        let done = run_reclaim_finalize(
            &db,
            &cloud,
            &uploader,
            &job.id,
            true,
            &UploadOptions::default(),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            2,
            None,
        )
        .await
        .unwrap();
        assert_eq!(done.status, "done");
        assert_eq!(cloud.restored_locked.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn test_locked_phase2_refuses_reupload_when_originals_still_locked() {
        struct LockedGuardMockCloud {
            live_locked: Mutex<std::collections::HashSet<String>>,
            trash_empty: AtomicBool,
            relocked: Mutex<Vec<String>>,
        }

        #[async_trait]
        impl ReclaimCloudClient for LockedGuardMockCloud {
            async fn resolve_download_url(&self, _: &str) -> Result<String, ReclaimError> {
                Ok("https://example.invalid/x".into())
            }
            async fn fetch_item_metadata(&self, _: &str) -> Result<(Vec<String>, Option<String>), ReclaimError> {
                Ok((Vec::new(), None))
            }
            async fn download_to_with_progress(
                &self,
                _: &str,
                _: &Path,
                _: Box<dyn FnMut(u64, Option<u64>) + Send>,
            ) -> Result<u64, ReclaimError> {
                Ok(0)
            }
            async fn move_to_trash(&self, _: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn delete_permanently(&self, _: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn is_trash_empty(&self) -> Result<bool, ReclaimError> {
                Ok(self.trash_empty.load(Ordering::Relaxed))
            }
            async fn add_to_album(&self, _: &[String], _: &str) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn resolve_dedup_key(&self, mk: &str) -> Result<Option<String>, ReclaimError> {
                Ok(Some(format!("dk_{mk}")))
            }
            async fn set_favorite(&self, _: &str, _: bool) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_archive(&self, _: &str, _: bool) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_description(&self, _: &str, _: &str) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_timestamp(&self, _: &str, _: i64, _: i64) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn move_to_locked_folder(&self, dks: &[String]) -> Result<(), ReclaimError> {
                self.relocked.lock().unwrap().extend_from_slice(dks);
                Ok(())
            }
            async fn list_locked_dedup_keys(
                &self,
            ) -> Result<Option<std::collections::HashSet<String>>, ReclaimError> {
                Ok(Some(self.live_locked.lock().unwrap().clone()))
            }
        }

        let db = Database::open_in_memory().unwrap();
        db.upsert_account("op@gmail.com", Some(true), Some(true), true)
            .unwrap();
        let seed = PhotoRecord {
            account_email: "op@gmail.com".into(),
            media_key: "lf_mk_1".into(),
            dedup_key: "lf_dk_1".into(),
            filename: "secret1.jpg".into(),
            thumb_url: String::new(),
            res_width: 100,
            res_height: 100,
            timestamp_ms: 1_700_000_000_000,
            timezone_offset_ms: 0,
            creation_timestamp_ms: 1_700_000_000_000,
            size_bytes: 12,
            takes_up_space: Some(true),
            space_taken: 12,
            is_original_quality: Some(true),
            is_archived: false,
            is_favorite: false,
            is_video: false,
            duration_ms: 0,
            is_live_photo: false,
            is_owned: true,
            sha1_hex: None,
            dhash_hex: None,
            albums: Vec::new(),
        };
        let job = db
            .create_reclaim_job_with_locked("op@gmail.com", &[seed], true)
            .unwrap();
        let items = db.list_reclaim_items(&job.id).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let local_file = tmp.path().join("secret1.jpg");
        std::fs::write(&local_file, [0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0, 1]).unwrap();
        db.update_reclaim_item(
            items[0].id,
            "await_trash_purge",
            Some(&local_file.to_string_lossy()),
            Some("deadbeef"),
            None,
            None,
        )
        .unwrap();

        let cloud = LockedGuardMockCloud {
            live_locked: Mutex::new(["lf_dk_1".to_string()].into_iter().collect()),
            trash_empty: AtomicBool::new(true),
            relocked: Mutex::new(Vec::new()),
        };
        let err = run_reclaim_finalize(
            &db,
            &cloud,
            &MockUploadEngine,
            &job.id,
            false,
            &UploadOptions::default(),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            2,
            None,
        )
        .await
        .expect_err("must refuse re-upload while original is still in Locked Folder");
        assert!(matches!(err, ReclaimError::SafetyViolation(_)));
        let after_block = db.list_reclaim_items(&job.id).unwrap();
        assert_eq!(after_block[0].state, "exif_fixed");
        assert_eq!(after_block[0].local_sha1.as_deref(), Some("deadbeef"));
        assert_eq!(db.get_reclaim_job(&job.id).unwrap().unwrap().status, "paused");
        assert!(cloud.relocked.lock().unwrap().is_empty());

        // Once original is actually removed from Locked Folder & Trash is empty, Phase 2 succeeds.
        db.update_reclaim_item(items[0].id, "await_trash_purge", None, None, None, None)
            .unwrap();
        cloud.live_locked.lock().unwrap().clear();
        let ok = run_reclaim_finalize(
            &db,
            &cloud,
            &MockUploadEngine,
            &job.id,
            false,
            &UploadOptions::default(),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            2,
            None,
        )
        .await
        .unwrap();
        assert_eq!(ok.status, "done");
        assert_eq!(cloud.relocked.lock().unwrap().len(), 1);
    }

    #[test]
    fn test_rpc_api_err_unwraps_formatted_rpc_error() {
        let wrapped = rpc_api_err(
            "swbisb",
            "RPC swbisb rejected (code=Some(3)): Google API error 3 for swbisb".to_string(),
        );
        assert_eq!(
            wrapped.to_string(),
            "rpc error: RPC swbisb rejected (code=Some(3)): Google API error 3 for swbisb"
        );
        let plain = rpc_api_err("XwAOJf", "network timeout".to_string());
        assert_eq!(
            plain.to_string(),
            "rpc error: RPC XwAOJf rejected (code=None): network timeout"
        );
    }

    #[test]
    fn test_resolve_locked_trash_targets_handles_composite_suffix_aliases() {
        use std::collections::HashSet;
        let k_exact = "7TrT1TKSn8D49nAoEytVwxL4Mcc".to_string();
        let k_renamed = "G5KA-eb0pA1aqzXVascdmKWc9Ro".to_string();
        let k_renamed_alias = "G5KA-eb0pA1aqzXVascdmKWc9Ro:1a29f461846".to_string();
        let k_dup_a = "J63qFlE00m4-xuOnG3-O_-8FI5M:1a29bd0cf8c".to_string();
        let k_dup_b = "J63qFlE00m4-xuOnG3-O_-8FI5M:1a29f15c32d".to_string();
        let k_dup_alias = "J63qFlE00m4-xuOnG3-O_-8FI5M:99999999999".to_string();
        let k_locked = "irMCQk2icxSh_D6F9uYCYE7uhrs".to_string();
        let k_locked_normal_copy = "irMCQk2icxSh_D6F9uYCYE7uhrs:1a29f4644bf".to_string();

        // Case A (exact) + Case B (newly appeared after unlock) + ambiguous SHA-1 skipped
        let unique = vec![
            k_exact.clone(),
            k_renamed.clone(),
            k_dup_a.clone(),
            k_dup_b.clone(),
            k_locked.clone(),
        ];
        let pre: HashSet<String> = [k_locked_normal_copy.clone()].into_iter().collect();
        let post: HashSet<String> = [
            k_exact.clone(),
            k_renamed_alias.clone(),
            k_dup_alias.clone(),
            k_locked_normal_copy.clone(),
        ]
        .into_iter()
        .collect();
        let initial = resolve_locked_trash_targets(&unique, &pre, &post, None);
        assert_eq!(initial, vec![k_exact.clone(), k_renamed_alias.clone()]);

        // Case C: pre-existing :timestamp_hex alias is only resolved when original left Locked Folder
        let pre_with_renamed: HashSet<String> =
            [k_renamed_alias.clone(), k_locked_normal_copy.clone()]
                .into_iter()
                .collect();
        assert_eq!(
            resolve_locked_trash_targets(&unique, &pre_with_renamed, &post, None),
            vec![k_exact.clone()]
        );
        let live_locked: HashSet<String> = [k_locked.clone()].into_iter().collect();
        assert_eq!(
            resolve_locked_trash_targets(&unique, &pre_with_renamed, &post, Some(&live_locked)),
            vec![k_exact, k_renamed_alias]
        );
    }

    #[test]
    fn test_transient_upload_retry_delay_ms() {
        assert_eq!(
            transient_upload_retry_delay_ms(
                "request failed with status 429: Quota exceeded RATE_LIMIT_EXCEEDED"
            ),
            Some(18_000)
        );
        assert_eq!(
            transient_upload_retry_delay_ms("request failed with status 409: The operation was aborted."),
            Some(2_500)
        );
        assert_eq!(
            transient_upload_retry_delay_ms("request failed with status 500: Internal error encountered."),
            Some(2_500)
        );
        assert_eq!(
            transient_upload_retry_delay_ms("unsupported file format"),
            None
        );
    }

    #[tokio::test]
    async fn test_finalize_falls_back_to_locked_hash_lookup() {
        struct AlreadyLockedCloud {
            locked_lookup_calls: Arc<AtomicI64>,
            relocked: Arc<Mutex<Vec<String>>>,
        }
        #[async_trait]
        impl ReclaimCloudClient for AlreadyLockedCloud {
            async fn resolve_download_url(&self, _: &str) -> Result<String, ReclaimError> {
                Ok(String::new())
            }
            async fn fetch_item_metadata(
                &self,
                _: &str,
            ) -> Result<(Vec<String>, Option<String>), ReclaimError> {
                Ok((Vec::new(), None))
            }
            async fn download_to_with_progress(
                &self,
                _: &str,
                _: &Path,
                _: Box<dyn FnMut(u64, Option<u64>) + Send>,
            ) -> Result<u64, ReclaimError> {
                Ok(0)
            }
            async fn move_to_trash(&self, _: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn delete_permanently(&self, _: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn is_trash_empty(&self) -> Result<bool, ReclaimError> {
                Ok(true)
            }
            async fn add_to_album(&self, _: &[String], _: &str) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn resolve_dedup_key(&self, _: &str) -> Result<Option<String>, ReclaimError> {
                // Simulate Google hiding an already-locked item from VrseUb / swbisb(3,0).
                Ok(None)
            }
            async fn resolve_locked_uploaded_batch(
                &self,
                items: &[(String, Option<String>)],
            ) -> std::collections::HashMap<String, (String, Option<i64>)> {
                self.locked_lookup_calls.fetch_add(1, Ordering::SeqCst);
                items
                    .iter()
                    .map(|(mk, _)| (mk.clone(), ("7285ER_aB6KEp55zFKo5k5KJ23M".to_string(), None)))
                    .collect()
            }
            async fn set_favorite(&self, _: &str, _: bool) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_archive(&self, _: &str, _: bool) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_description(&self, _: &str, _: &str) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_timestamp(&self, _: &str, _: i64, _: i64) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn move_to_locked_folder(&self, dks: &[String]) -> Result<(), ReclaimError> {
                self.relocked.lock().unwrap().extend(dks.iter().cloned());
                Ok(())
            }
        }
        struct SingleUploadEngine;
        #[async_trait]
        impl UploadEngine for SingleUploadEngine {
            async fn creds_add_stdin(&self, _: &str, _: Option<&str>) -> Result<String, crate::uploader::UploadError> {
                Ok(String::new())
            }
            async fn creds_list(&self) -> Result<Vec<(String, bool)>, crate::uploader::UploadError> {
                Ok(Vec::new())
            }
            async fn creds_set(&self, _: &str) -> Result<(), crate::uploader::UploadError> {
                Ok(())
            }
            async fn creds_remove(&self, _: &str) -> Result<(), crate::uploader::UploadError> {
                Ok(())
            }
            async fn upload_paths(
                &self,
                paths: &[PathBuf],
                _: &UploadOptions,
            ) -> Result<crate::uploader::UploadSummary, crate::uploader::UploadError> {
                Ok(crate::uploader::UploadSummary {
                    total: paths.len(),
                    succeeded: paths.len(),
                    failed: 0,
                    skipped: 0,
                    results: paths
                        .iter()
                        .map(|p| crate::uploader::UploadItemResult {
                            path: p.to_string_lossy().to_string(),
                            success: true,
                            skipped: false,
                            media_key: Some("AF1QipNewKey".to_string()),
                            error: None,
                        })
                        .collect(),
                })
            }
        }

        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("ROUgL0b.mp4");
        std::fs::write(&file, b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00").unwrap();
        let sha = sha1_file_hex(&file).unwrap();
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("a@gmail.com", Some(true), Some(true), true)
            .unwrap();
        let photo = PhotoRecord {
            account_email: "a@gmail.com".into(),
            media_key: "mk_old".into(),
            dedup_key: "dk_old".into(),
            filename: "ROUgL0b.mp4".into(),
            thumb_url: String::new(),
            res_width: 720,
            res_height: 960,
            timestamp_ms: 1_700_000_000_000,
            timezone_offset_ms: 0,
            creation_timestamp_ms: 1_700_000_000_000,
            size_bytes: 16,
            takes_up_space: Some(true),
            space_taken: 16,
            is_original_quality: Some(true),
            is_archived: false,
            is_favorite: false,
            is_video: true,
            duration_ms: 5000,
            is_live_photo: false,
            is_owned: true,
            sha1_hex: None,
            dhash_hex: None,
            albums: Vec::new(),
        };
        let job = db.create_reclaim_job_with_locked("a@gmail.com", &[photo], true).unwrap();
        let items = db.list_reclaim_items(&job.id).unwrap();
        db.update_reclaim_item(
            items[0].id,
            "await_trash_purge",
            Some(&file.to_string_lossy()),
            Some(&sha),
            None,
            None,
        )
        .unwrap();

        let cloud = AlreadyLockedCloud {
            locked_lookup_calls: Arc::new(AtomicI64::new(0)),
            relocked: Arc::new(Mutex::new(Vec::new())),
        };
        let res = run_reclaim_finalize(
            &db,
            &cloud,
            &SingleUploadEngine,
            &job.id,
            true,
            &UploadOptions::default(),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            2,
            None,
        )
        .await
        .unwrap();
        assert_eq!(res.status, "done");
        assert_eq!(cloud.locked_lookup_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            *cloud.relocked.lock().unwrap(),
            vec!["7285ER_aB6KEp55zFKo5k5KJ23M".to_string()]
        );
    }

    #[test]
    fn test_checkpoint_interrupted_job_pause_and_cancel() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("clip.mp4");
        std::fs::write(&file, b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00").unwrap();
        let sha = sha1_file_hex(&file).unwrap();
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("a@gmail.com", Some(true), Some(true), true)
            .unwrap();
        let make = |mk: &str, dk: &str| PhotoRecord {
            account_email: "a@gmail.com".into(),
            media_key: mk.into(),
            dedup_key: dk.into(),
            filename: format!("{mk}.mp4"),
            thumb_url: String::new(),
            res_width: 100,
            res_height: 100,
            timestamp_ms: 1_700_000_000_000,
            timezone_offset_ms: 0,
            creation_timestamp_ms: 1_700_000_000_000,
            size_bytes: 16,
            takes_up_space: Some(true),
            space_taken: 16,
            is_original_quality: Some(true),
            is_archived: false,
            is_favorite: false,
            is_video: true,
            duration_ms: 1000,
            is_live_photo: false,
            is_owned: true,
            sha1_hex: None,
            dhash_hex: None,
            albums: Vec::new(),
        };
        let photos = vec![
            make("m1", "d1"),
            make("m2", "d2"),
            make("m3", "d3"),
            make("m4", "d4"),
        ];
        let job = db
            .create_reclaim_job_with_locked("a@gmail.com", &photos, true)
            .unwrap();
        let items = db.list_reclaim_items(&job.id).unwrap();
        db.update_reclaim_item(items[0].id, "done", None, None, None, None)
            .unwrap();
        db.update_reclaim_item(items[1].id, "downloading", None, None, None, None)
            .unwrap();
        db.update_reclaim_item(
            items[2].id,
            "trashing",
            Some(&file.to_string_lossy()),
            Some(&sha),
            None,
            None,
        )
        .unwrap();
        db.update_reclaim_item(
            items[3].id,
            "restoring",
            Some(&file.to_string_lossy()),
            Some(&sha),
            None,
            None,
        )
        .unwrap();

        let paused = checkpoint_interrupted_job(&db, &job.id, false).unwrap();
        assert_eq!(paused.status, "paused");
        assert_eq!(paused.completed_items, 1);
        let after_pause = db.list_reclaim_items(&job.id).unwrap();
        assert_eq!(after_pause[0].state, "done");
        assert_eq!(after_pause[1].state, "pending");
        assert_eq!(after_pause[2].state, "exif_fixed");
        assert_eq!(after_pause[3].state, "await_trash_purge");

        let cancelled = checkpoint_interrupted_job(&db, &job.id, true).unwrap();
        assert_eq!(cancelled.status, "cancelled");
        assert_eq!(cancelled.completed_items, 1);
        // Repeating pause on an already-cancelled job must never revive it to paused.
        let still_cancelled = checkpoint_interrupted_job(&db, &job.id, false).unwrap();
        assert_eq!(still_cancelled.status, "cancelled");
    }

    #[test]
    fn test_apply_swbisb_matches_rejects_mismatched_ghost_media_key() {
        let mut requested_mks = std::collections::HashSet::new();
        requested_mks.insert("NEW_UPLOAD_MK".to_string());
        requested_mks.insert("MATCHED_MK".to_string());
        requested_mks.insert("NO_MK_UPLOAD".to_string());

        let mut hash_to_mks = std::collections::HashMap::new();
        hash_to_mks.insert("7TrT1TKSn8D49nAoEytVwxL4Mcc=".to_string(), vec!["NEW_UPLOAD_MK".to_string()]);
        hash_to_mks.insert("AAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_string(), vec!["MATCHED_MK".to_string()]);
        hash_to_mks.insert("G5KA+eb0pA1aqzXVascdmKWc9Ro=".to_string(), vec!["NO_MK_UPLOAD".to_string()]);

        let matches = vec![
            // Stale ghost entry with a DIFFERENT media_key must NOT poison NEW_UPLOAD_MK
            crate::rpc::types::RemoteMatch {
                hash: "7TrT1TKSn8D49nAoEytVwxL4Mcc=".to_string(),
                media_key: Some("GHOST_OLD_MK".to_string()),
                dedup_key: Some("7TrT1TKSn8D49nAoEytVwxL4Mcc:1a29fc449b5".to_string()),
                timestamp: Some(1_693_160_734_000),
            },
            // Exact media_key match succeeds
            crate::rpc::types::RemoteMatch {
                hash: "AAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_string(),
                media_key: Some("MATCHED_MK".to_string()),
                dedup_key: Some("AAAAAAAAAAAAAAAAAAAAAAAAAAA".to_string()),
                timestamp: Some(1_700_000_000_000),
            },
            // Missing media_key falls back to normalized hash match
            crate::rpc::types::RemoteMatch {
                hash: "G5KA-eb0pA1aqzXVascdmKWc9Ro".to_string(),
                media_key: None,
                dedup_key: Some("G5KA-eb0pA1aqzXVascdmKWc9Ro".to_string()),
                timestamp: Some(1_688_992_754_000),
            },
        ];

        let mut out = std::collections::HashMap::new();
        apply_swbisb_matches(&matches, &requested_mks, &hash_to_mks, &mut out);

        assert!(!out.contains_key("NEW_UPLOAD_MK"));
        assert!(!out.contains_key("GHOST_OLD_MK"));
        assert_eq!(
            out.get("MATCHED_MK").map(|(d, _)| d.as_str()),
            Some("AAAAAAAAAAAAAAAAAAAAAAAAAAA")
        );
        assert_eq!(
            out.get("NO_MK_UPLOAD").map(|(d, _)| d.as_str()),
            Some("G5KA-eb0pA1aqzXVascdmKWc9Ro")
        );
    }

    #[tokio::test]
    async fn test_relock_not_found_marks_failed_instead_of_done() {
        struct PartialNotFoundCloud;
        #[async_trait]
        impl ReclaimCloudClient for PartialNotFoundCloud {
            async fn resolve_download_url(&self, _: &str) -> Result<String, ReclaimError> {
                Ok(String::new())
            }
            async fn fetch_item_metadata(
                &self,
                _: &str,
            ) -> Result<(Vec<String>, Option<String>), ReclaimError> {
                Ok((Vec::new(), None))
            }
            async fn download_to_with_progress(
                &self,
                _: &str,
                _: &Path,
                _: Box<dyn FnMut(u64, Option<u64>) + Send>,
            ) -> Result<u64, ReclaimError> {
                Ok(0)
            }
            async fn move_to_trash(&self, _: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn delete_permanently(&self, _: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn is_trash_empty(&self) -> Result<bool, ReclaimError> {
                Ok(true)
            }
            async fn add_to_album(&self, _: &[String], _: &str) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn resolve_dedup_key(&self, mk: &str) -> Result<Option<String>, ReclaimError> {
                Ok(Some(format!("dk_{mk}")))
            }
            async fn set_favorite(&self, _: &str, _: bool) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_archive(&self, _: &str, _: bool) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_description(&self, _: &str, _: &str) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn set_timestamp(&self, _: &str, _: i64, _: i64) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn move_to_locked_folder(&self, _: &[String]) -> Result<(), ReclaimError> {
                Ok(())
            }
            async fn move_to_locked_folder_checked(
                &self,
                dedup_keys: &[String],
            ) -> Result<Vec<String>, ReclaimError> {
                Ok(dedup_keys
                    .iter()
                    .filter(|d| d.as_str() == "dk_new_ghost")
                    .cloned()
                    .collect())
            }
        }

        struct FixedMapUploader;
        #[async_trait]
        impl UploadEngine for FixedMapUploader {
            async fn creds_add_stdin(
                &self,
                _: &str,
                _: Option<&str>,
            ) -> Result<String, crate::uploader::UploadError> {
                Ok(String::new())
            }
            async fn creds_list(&self) -> Result<Vec<(String, bool)>, crate::uploader::UploadError> {
                Ok(Vec::new())
            }
            async fn creds_set(&self, _: &str) -> Result<(), crate::uploader::UploadError> {
                Ok(())
            }
            async fn creds_remove(&self, _: &str) -> Result<(), crate::uploader::UploadError> {
                Ok(())
            }
            async fn upload_paths(
                &self,
                paths: &[PathBuf],
                _: &UploadOptions,
            ) -> Result<crate::uploader::UploadSummary, crate::uploader::UploadError> {
                let results = paths
                    .iter()
                    .map(|p| {
                        let name = p.file_name().unwrap().to_string_lossy();
                        let mk = if name.contains("ghost") {
                            "new_ghost"
                        } else {
                            "new_ok"
                        };
                        crate::uploader::UploadItemResult {
                            path: p.to_string_lossy().to_string(),
                            success: true,
                            skipped: false,
                            media_key: Some(mk.to_string()),
                            error: None,
                        }
                    })
                    .collect();
                Ok(crate::uploader::UploadSummary {
                    total: paths.len(),
                    succeeded: paths.len(),
                    failed: 0,
                    skipped: 0,
                    results,
                })
            }
        }

        let tmp = tempfile::tempdir().unwrap();
        let db = Database::open(&tmp.path().join("t.db")).unwrap();
        db.upsert_account("a@gmail.com", Some(true), Some(true), true)
            .unwrap();
        let f_ok = tmp.path().join("ok.mp4");
        let f_ghost = tmp.path().join("ghost.mp4");
        std::fs::write(&f_ok, b"\x00\x00\x00\x18ftypisom0000").unwrap();
        std::fs::write(&f_ghost, b"\x00\x00\x00\x18ftypisom1111").unwrap();
        let sha_ok = sha1_file_hex(&f_ok).unwrap();
        let sha_ghost = sha1_file_hex(&f_ghost).unwrap();

        let make = |mk: &str, dk: &str, name: &str| PhotoRecord {
            account_email: "a@gmail.com".into(),
            media_key: mk.into(),
            dedup_key: dk.into(),
            filename: name.into(),
            thumb_url: String::new(),
            res_width: 100,
            res_height: 100,
            timestamp_ms: 1_700_000_000_000,
            timezone_offset_ms: 0,
            creation_timestamp_ms: 1_700_000_000_000,
            size_bytes: 16,
            takes_up_space: Some(true),
            space_taken: 16,
            is_original_quality: Some(true),
            is_archived: false,
            is_favorite: false,
            is_video: true,
            duration_ms: 1000,
            is_live_photo: false,
            is_owned: true,
            sha1_hex: None,
            dhash_hex: None,
            albums: Vec::new(),
        };
        let job = db
            .create_reclaim_job_with_locked(
                "a@gmail.com",
                &[
                    make("old_ok", "dk_old_ok", "ok.mp4"),
                    make("old_ghost", "dk_old_ghost", "ghost.mp4"),
                ],
                true,
            )
            .unwrap();
        let items = db.list_reclaim_items(&job.id).unwrap();
        db.update_reclaim_item(
            items[0].id,
            "await_trash_purge",
            Some(&f_ok.to_string_lossy()),
            Some(&sha_ok),
            None,
            None,
        )
        .unwrap();
        db.update_reclaim_item(
            items[1].id,
            "await_trash_purge",
            Some(&f_ghost.to_string_lossy()),
            Some(&sha_ghost),
            None,
            None,
        )
        .unwrap();

        let cloud = PartialNotFoundCloud;
        let uploader = FixedMapUploader;
        let done = run_reclaim_finalize(
            &db,
            &cloud,
            &uploader,
            &job.id,
            true,
            &UploadOptions::default(),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            2,
            None,
        )
        .await
        .unwrap();

        assert_eq!(done.status, "completed_with_errors");
        assert_eq!(done.completed_items, 1);
        assert_eq!(done.failed_items, 1);
        let after = db.list_reclaim_items(&job.id).unwrap();
        let ok_row = after.iter().find(|i| i.filename == "ok.mp4").unwrap();
        let ghost_row = after.iter().find(|i| i.filename == "ghost.mp4").unwrap();
        assert_eq!(ok_row.state, "done");
        assert_eq!(ghost_row.state, "failed");
        assert!(ghost_row.error.as_deref().unwrap_or("").contains("NOT_FOUND"));
        let pending = db.list_pending_relock("a@gmail.com").unwrap();
        assert!(pending.contains(&"dk_new_ghost".to_string()));
        assert!(!pending.contains(&"dk_new_ok".to_string()));
    }
}
