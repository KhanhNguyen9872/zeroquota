use reqwest::cookie::Jar;
use reqwest::header::{RANGE, USER_AGENT};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, Mutex, Semaphore};
use walkdir::WalkDir;

use crate::config::{AppPaths, AppSettings};
use crate::db::Database;
use crate::dedup::sha1_file_hex;
use crate::keyring_store::{SecretStore, StoredWebSession};
use crate::quota_details::{fetch_google_one_quota_details, QuotaDetails, ServiceQuotaItem};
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

pub async fn read_local_media_preview(
    raw_path: &str,
    thumb: bool,
) -> Result<(Vec<u8>, String), String> {
    const MAX_PREVIEW_BYTES: u64 = 32 * 1024 * 1024;
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("empty path".into());
    }
    let path = PathBuf::from(trimmed);
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let (mime, is_video) = match ext.as_str() {
        "jpg" | "jpeg" => ("image/jpeg", false),
        "png" => ("image/png", false),
        "webp" => ("image/webp", false),
        "gif" => ("image/gif", false),
        "bmp" => ("image/bmp", false),
        "mp4" | "m4v" => ("video/mp4", true),
        "mov" => ("video/quicktime", true),
        "webm" => ("video/webm", true),
        "mkv" => ("video/x-matroska", true),
        _ => return Err("unsupported media extension".into()),
    };
    if thumb && is_video {
        return Err("video thumbnail not available".into());
    }
    let meta = tokio::fs::metadata(&path)
        .await
        .map_err(|e| format!("file unavailable: {e}"))?;
    if !meta.is_file() {
        return Err("not a regular file".into());
    }
    if meta.len() > MAX_PREVIEW_BYTES {
        return Err("file exceeds preview limit".into());
    }
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|e| format!("read failed: {e}"))?;
    Ok((bytes, mime.to_string()))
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

fn is_host_only_cookie(name: &str) -> bool {
    matches!(name, "OSID" | "__Secure-OSID" | "COMPASS" | "LSID" | "ACCOUNT_CHOOSER")
        || name.starts_with("__Host-")
}

fn load_cookies_scoped(jar: &Jar, cookie_header: &str, url_str: &str, shared_domain: bool, host_only: bool) {
    let Ok(url) = reqwest::Url::parse(url_str) else {
        return;
    };
    for pair in cookie_header.split(';') {
        let trimmed = pair.trim();
        let Some((name, _)) = trimmed.split_once('=') else {
            continue;
        };
        let is_ho = is_host_only_cookie(name.trim());
        if is_ho && host_only {
            jar.add_cookie_str(&format!("{trimmed}; Path=/; Secure"), &url);
        } else if !is_ho && shared_domain {
            jar.add_cookie_str(&format!("{trimmed}; Domain=.google.com; Path=/; Secure"), &url);
        }
    }
}

fn build_jar_from_session(session: &StoredWebSession) -> Arc<Jar> {
    let jar = Arc::new(Jar::default());
    // 1. Shared `.google.com` cookies only (NEVER put host-only OSID/LSID/__Host-* on .google.com!)
    load_cookies_scoped(&jar, &session.cookie_header, "https://www.google.com/", true, false);
    // 2. Host-only cookies scoped strictly to their exact origin
    load_cookies_scoped(&jar, &session.cookie_header, "https://photos.google.com/", false, true);
    if let Some(ref acc) = session.accounts_cookie_header {
        load_cookies_scoped(&jar, acc, "https://www.google.com/", true, false);
        load_cookies_scoped(&jar, acc, "https://accounts.google.com/", false, true);
    }
    if let Some(ref fife) = session.fife_cookie_header {
        load_cookies_scoped(&jar, fife, "https://www.google.com/", true, false);
        load_cookies_scoped(
            &jar,
            fife,
            "https://photos.fife.usercontent.google.com/",
            false,
            true,
        );
    }
    jar
}

fn build_jar_client_from_session(session: &StoredWebSession, proxy: Option<&str>) -> reqwest::Client {
    let jar = build_jar_from_session(session);
    let mut builder = reqwest::Client::builder()
        .cookie_provider(jar)
        .redirect(reqwest::redirect::Policy::limited(10))
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60))
        .tcp_nodelay(true)
        .pool_max_idle_per_host(32)
        .http2_adaptive_window(true)
        .user_agent(THUMB_UA);
    if let Some(p) = proxy {
        if !p.trim().is_empty() {
            if let Ok(pr) = reqwest::Proxy::all(p.trim()) {
                builder = builder.proxy(pr);
            }
        }
    }
    builder.build().unwrap_or_else(|_| reqwest::Client::new())
}

pub fn thumb_cache_stats_dir(dir: &Path) -> (usize, u64) {
    let mut count = 0usize;
    let mut total = 0u64;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) == Some("bin") {
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        count += 1;
                        total = total.saturating_add(meta.len());
                    }
                }
            }
        }
    }
    (count, total)
}

pub fn prune_thumb_cache_dir(dir: &Path, max_bytes: u64, max_files: usize) -> usize {
    let mut entries_vec: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total_bytes = 0u64;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("bin") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    let len = meta.len();
                    let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                    total_bytes = total_bytes.saturating_add(len);
                    entries_vec.push((path, len, modified));
                }
            }
        }
    }
    if total_bytes <= max_bytes && entries_vec.len() <= max_files {
        return 0;
    }
    let target_bytes = (max_bytes * 4) / 5;
    let target_files = (max_files * 4) / 5;
    entries_vec.sort_by_key(|(_, _, m)| *m);
    let mut remaining_files = entries_vec.len();
    let mut removed = 0usize;
    for (path, len, _) in entries_vec {
        if total_bytes <= target_bytes && remaining_files <= target_files {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(len);
            remaining_files = remaining_files.saturating_sub(1);
            removed += 1;
        }
    }
    removed
}

pub const LEGACY_CACHE_BUCKET: &str = "__legacy__";

pub fn account_cache_slug(email: &str) -> String {
    use sha1::{Digest, Sha1};
    let norm = email.trim().to_lowercase();
    let digest = Sha1::digest(norm.as_bytes());
    format!("acc_{}", hex::encode(&digest[..8]))
}

/// Converts a Google Photos URL-safe base64 `dedup_key` (unpadded, `-`/`_`) into standard
/// base64 (`+`/`/` with `=` padding) expected by the `swbisb` hash-lookup RPC.
pub fn dedup_key_to_standard_b64(dk: &str) -> String {
    let trimmed = dk.trim();
    let mut s = trimmed.replace('-', "+").replace('_', "/");
    let rem = s.len() & 3;
    if rem != 0 {
        for _ in 0..(4 - rem) {
            s.push('=');
        }
    }
    s
}

/// Extracts and validates the 20-byte SHA-1 content hash expected by Google Photos' `swbisb` RPC
/// from a `dedup_key`. Google appends a `:timestamp_hex` suffix to composite `dedup_key`s (for
/// duplicate or re-uploaded items); passing that suffix verbatim causes `swbisb` to reject the
/// entire batch with `code=3` (`INVALID_ARGUMENT`).
pub fn dedup_key_to_sha1_b64(dk: &str) -> Option<String> {
    use base64::Engine;
    let base = dk.trim().split(':').next()?.trim();
    if base.is_empty() {
        return None;
    }
    let std_b64 = dedup_key_to_standard_b64(base);
    let raw = base64::engine::general_purpose::STANDARD
        .decode(&std_b64)
        .ok()?;
    if raw.len() != 20 {
        return None;
    }
    Some(std_b64)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LockedQuotaCacheEntry {
    pub takes_up_space: bool,
    #[serde(default)]
    pub space_taken: Option<i64>,
    #[serde(default)]
    pub is_original_quality: Option<bool>,
    #[serde(default)]
    pub file_name: Option<String>,
    #[serde(default)]
    pub size: Option<i64>,
    #[serde(default)]
    pub checked_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LockedFolderCacheSnapshot {
    pub items: Vec<crate::rpc::types::MediaItem>,
    pub total_count: usize,
    pub space_consuming_count: usize,
    pub space_consuming_bytes: i64,
    pub quota_metadata_available: bool,
    #[serde(default)]
    pub checked_count: usize,
    #[serde(default)]
    pub pending_relock_count: usize,
    pub synced_at_ms: i64,
    pub from_cache: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TrashCacheSnapshot {
    pub items: Vec<crate::rpc::types::MediaItem>,
    pub total_count: usize,
    pub next_page_id: Option<String>,
    pub synced_at_ms: i64,
    pub from_cache: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LockedQuotaProbeResult {
    pub snapshot: LockedFolderCacheSnapshot,
    pub checked: usize,
    pub matched: usize,
    pub total_to_check: usize,
    pub stopped: bool,
    pub pending_relock_count: usize,
    pub warning: Option<String>,
}

pub const LOCKED_FOLDER_PASSWORD_REQUIRED: &str = "LOCKED_FOLDER_PASSWORD_REQUIRED";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockedFolderAccessStatus {
    pub requires_password: bool,
    pub unlocked: bool,
    pub auto_lock_secs: u32,
    pub away: bool,
    pub remaining_away_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReclaimPowerConfig {
    /// "none" | "sleep" | "shutdown" | "restart"
    pub action: String,
    /// "this_job" | "all_jobs"
    pub scope: String,
    pub countdown_secs: Option<u32>,
    pub trigger_job_id: Option<String>,
}

impl Default for ReclaimPowerConfig {
    fn default() -> Self {
        Self {
            action: "none".to_string(),
            scope: "this_job".to_string(),
            countdown_secs: None,
            trigger_job_id: None,
        }
    }
}

pub fn normalize_power_action(action: &str) -> Result<&'static str, String> {
    match action.trim().to_ascii_lowercase().as_str() {
        "none" | "" | "off" => Ok("none"),
        "sleep" => Ok("sleep"),
        "shutdown" => Ok("shutdown"),
        "restart" | "reboot" => Ok("restart"),
        other => Err(format!("Unsupported power action: {other}")),
    }
}

pub fn normalize_power_scope(scope: &str) -> Result<&'static str, String> {
    match scope.trim().to_ascii_lowercase().as_str() {
        "this_job" | "this" | "" => Ok("this_job"),
        "all_jobs" | "all" => Ok("all_jobs"),
        other => Err(format!("Unsupported power scope: {other}")),
    }
}

pub fn execute_os_power_action(action: &str) -> Result<(), String> {
    let norm = normalize_power_action(action)?;
    if norm == "none" {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let status = match norm {
            "sleep" => std::process::Command::new("powershell")
                .args([
                    "-NoProfile",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false) | Out-Null",
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .status(),
            "shutdown" => std::process::Command::new("shutdown")
                .args(["/s", "/t", "0"])
                .creation_flags(CREATE_NO_WINDOW)
                .status(),
            "restart" => std::process::Command::new("shutdown")
                .args(["/r", "/t", "0"])
                .creation_flags(CREATE_NO_WINDOW)
                .status(),
            _ => unreachable!(),
        }
        .map_err(|e| format!("Failed to invoke OS power action ({norm}): {e}"))?;
        if !status.success() {
            return Err(format!("OS power action ({norm}) exited with status {status}"));
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let status = match norm {
            "sleep" => std::process::Command::new("pmset").args(["sleepnow"]).status(),
            "shutdown" => std::process::Command::new("osascript")
                .args(["-e", "tell app \"System Events\" to shut down"])
                .status(),
            "restart" => std::process::Command::new("osascript")
                .args(["-e", "tell app \"System Events\" to restart"])
                .status(),
            _ => unreachable!(),
        }
        .map_err(|e| format!("Failed to invoke OS power action ({norm}): {e}"))?;
        if !status.success() {
            return Err(format!("OS power action ({norm}) exited with status {status}"));
        }
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let arg = match norm {
            "sleep" => "suspend",
            "shutdown" => "poweroff",
            "restart" => "reboot",
            _ => unreachable!(),
        };
        let status = std::process::Command::new("systemctl")
            .args([arg])
            .status()
            .map_err(|e| format!("Failed to invoke OS power action ({norm}): {e}"))?;
        if !status.success() {
            return Err(format!("OS power action ({norm}) exited with status {status}"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PendingRelockResult {
    pub relocked: usize,
    pub remaining: usize,
    pub error: Option<String>,
}

/// Tiny encrypted crash-recovery WAL written before temporarily unlocking a Locked Folder batch.
/// Replaces full multi-MB SQLite re-encryption on every batch while preserving identical crash safety.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingRelockWal {
    email: String,
    dedup_keys: Vec<String>,
    reason: String,
    created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SidebarBadgeCounts {
    pub locked_count: usize,
    pub locked_has_more: bool,
    pub locked_space_count: usize,
    pub locked_space_bytes: i64,
    pub locked_synced_at_ms: i64,
    pub trash_count: usize,
    pub trash_has_more: bool,
    pub trash_synced_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardRecoveryResult {
    pub discarded_files: usize,
    pub discarded_bytes: u64,
    pub status: crate::vault::VaultStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountCacheStats {
    pub email: String,
    pub is_legacy: bool,
    pub is_active: bool,
    pub total_files: usize,
    pub total_bytes: u64,
    pub thumbs_files: usize,
    pub thumbs_bytes: u64,
    pub media_files: usize,
    pub media_bytes: u64,
    pub metadata_files: usize,
    pub metadata_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub path: String,
    pub default_path: String,
    pub max_size_mb: u64,
    pub total_files: usize,
    pub total_bytes: u64,
    pub thumbs_files: usize,
    pub thumbs_bytes: u64,
    pub media_files: usize,
    pub media_bytes: u64,
    pub metadata_files: usize,
    pub metadata_bytes: u64,
    #[serde(default)]
    pub accounts: Vec<AccountCacheStats>,
    // Backwards-compatible aliases
    pub files: usize,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedVideoChunkMeta {
    status: u16,
    content_type: String,
    content_range: Option<String>,
    accept_ranges: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedJsonEntry<T> {
    cached_at_ms: i64,
    data: T,
}

fn dir_stats(dir: &Path) -> (usize, u64) {
    let mut count = 0usize;
    let mut total = 0u64;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    count += 1;
                    total = total.saturating_add(meta.len());
                }
            }
        }
    }
    (count, total)
}

fn move_file_with_fallback(src: &Path, dst: &Path) -> std::io::Result<()> {
    if std::fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    std::fs::copy(src, dst)?;
    let _ = std::fs::remove_file(src);
    Ok(())
}

fn collect_cache_bucket_dirs(root: &Path, sub: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let legacy = root.join(sub);
    if legacy.is_dir() {
        dirs.push(legacy);
    }
    let accounts_root = root.join("accounts");
    if let Ok(entries) = std::fs::read_dir(&accounts_root) {
        for entry in entries.flatten() {
            let p = entry.path().join(sub);
            if p.is_dir() {
                dirs.push(p);
            }
        }
    }
    dirs
}

pub fn prune_unified_cache_dir(root: &Path, max_bytes: u64, max_files: usize) -> usize {
    let mut entries_vec: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total_bytes = 0u64;
    for sub in ["thumbs", "media", "metadata"] {
        for dir in collect_cache_bucket_dirs(root, sub) {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        let len = meta.len();
                        let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                        total_bytes = total_bytes.saturating_add(len);
                        entries_vec.push((path, len, modified));
                    }
                }
            }
        }
    }
    if total_bytes <= max_bytes && entries_vec.len() <= max_files {
        return 0;
    }
    let target_bytes = (max_bytes * 4) / 5;
    let target_files = (max_files * 4) / 5;
    entries_vec.sort_by_key(|(_, _, m)| *m);
    let mut remaining_files = entries_vec.len();
    let mut removed = 0usize;
    for (path, len, _) in entries_vec {
        if total_bytes <= target_bytes && remaining_files <= target_files {
            break;
        }
        if !path.exists() {
            continue;
        }
        if std::fs::remove_file(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(len);
            remaining_files = remaining_files.saturating_sub(1);
            removed += 1;
            if path.extension().and_then(|s| s.to_str()) == Some("bin")
                && path.parent().and_then(|p| p.file_name()).and_then(|s| s.to_str()) == Some("media")
            {
                let meta_sib = path.with_extension("meta");
                if meta_sib.is_file() {
                    if let Ok(m) = std::fs::metadata(&meta_sib) {
                        if std::fs::remove_file(&meta_sib).is_ok() {
                            total_bytes = total_bytes.saturating_sub(m.len());
                            remaining_files = remaining_files.saturating_sub(1);
                            removed += 1;
                        }
                    }
                }
            }
        }
    }
    removed
}

fn parse_content_disposition_filename(header: &str) -> Option<String> {
    // Support RFC 5987 `filename*=UTF-8''...` first, then `filename="..."`
    for part in header.split(';') {
        let p = part.trim();
        if let Some(rest) = p
            .strip_prefix("filename*=")
            .or_else(|| p.strip_prefix("FILENAME*="))
        {
            let val = rest.trim().trim_matches('"');
            let encoded = val.split("''").nth(1).unwrap_or(val);
            if let Ok(decoded) = urlencoding::decode(encoded) {
                let s = decoded.trim().to_string();
                if !s.is_empty() {
                    return Some(s);
                }
            }
        }
    }
    for part in header.split(';') {
        let p = part.trim();
        if let Some(rest) = p
            .strip_prefix("filename=")
            .or_else(|| p.strip_prefix("FILENAME="))
        {
            let s = rest.trim().trim_matches('"').trim_matches('\'').to_string();
            if !s.is_empty() {
                return Some(s);
            }
        }
    }
    None
}

fn format_bytes_simple(bytes: i64) -> String {
    if bytes <= 0 {
        return "0 B".to_string();
    }
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut val = bytes as f64;
    let mut idx = 0;
    while val >= 1024.0 && idx < units.len() - 1 {
        val /= 1024.0;
        idx += 1;
    }
    if idx == 0 || val >= 10.0 {
        format!("{val:.1} {}", units[idx])
    } else {
        format!("{val:.2} {}", units[idx])
    }
}

pub const MAX_STREAM_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_THUMB_CACHE_BYTES: u64 = 500 * 1024 * 1024;
pub const MAX_THUMB_CACHE_FILES: usize = 15_000;
pub const MAX_CACHE_SINGLE_PHOTO_BYTES: usize = 25 * 1024 * 1024;
pub const MAX_CACHE_TOTAL_FILES: usize = 50_000;
const PHOTO_DETAILS_TTL_MS: i64 = 5 * 60 * 1000;
const PHOTO_DETAILS_MAX_ENTRIES: usize = 200;
const DISK_PHOTO_DETAILS_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const DISK_QUOTA_DETAILS_TTL_MS: i64 = 10 * 60 * 1000;
const FULL_RECONCILE_INTERVAL_MS: i64 = 6 * 60 * 60 * 1000;
const ALBUM_REFRESH_INTERVAL_MS: i64 = 15 * 60 * 1000;
const SMART_SYNC_ERROR_BACKOFF_MS: i64 = 60_000;

#[derive(Debug, Default, Clone, Copy)]
struct AccountSyncTimestamps {
    last_smart_ms: i64,
    last_full_ms: i64,
    last_album_ms: i64,
}

/// Ensures video Range requests are always bounded to `max_chunk` bytes so WebViews/browsers
/// sending `Range: bytes=0-` cannot buffer multi-GB videos into RAM.
pub fn cap_range_header(range_header: Option<&str>, max_chunk: u64) -> String {
    let chunk = max_chunk.max(1);
    let Some(raw) = range_header.map(str::trim).filter(|s| !s.is_empty()) else {
        return format!("bytes=0-{}", chunk - 1);
    };
    let Some(spec) = raw
        .strip_prefix("bytes=")
        .or_else(|| raw.strip_prefix("BYTES="))
    else {
        return raw.to_string();
    };
    let Some((start_s, end_s)) = spec.split_once('-') else {
        return raw.to_string();
    };
    let Ok(start) = start_s.trim().parse::<u64>() else {
        return raw.to_string();
    };
    let end_trimmed = end_s.trim();
    if end_trimmed.is_empty() {
        return format!("bytes={start}-{}", start.saturating_add(chunk - 1));
    }
    if let Ok(end) = end_trimmed.parse::<u64>() {
        if end >= start && end.saturating_sub(start).saturating_add(1) > chunk {
            return format!("bytes={start}-{}", start.saturating_add(chunk - 1));
        }
    }
    raw.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountHealthStatus {
    pub email: String,
    pub status: String,
    pub message: String,
    pub http_status: Option<i64>,
    pub needs_full_oauth: bool,
    pub checked_at_ms: i64,
}

/// Classifies Google auth / RPC / weblogin errors so the UI can distinguish
/// normal session expiry (401/403), temporary 503 outages, RAPT re-verification,
/// and locked/disabled/blocked accounts.
pub fn classify_auth_or_account_error(
    raw: &str,
    http_status: Option<i64>,
) -> Option<(&'static str, bool)> {
    let low = raw.to_lowercase();
    if [
        "accountdisabled",
        "account_disabled",
        "account has been disabled",
        "accountdeleted",
        "account suspended",
        "accountsuspended",
    ]
    .iter()
    .any(|k| low.contains(k))
    {
        return Some(("account_disabled", true));
    }
    if [
        "account locked",
        "account_locked",
        "captcharequired",
        "challenge",
        "needsbrowser",
        "webloginrequired",
    ]
    .iter()
    .any(|k| low.contains(k))
    {
        return Some(("account_locked", true));
    }
    if [
        "policy_violation",
        "blocked",
        "forbidden_account",
        "termsnotagreed",
    ]
    .iter()
    .any(|k| low.contains(k))
    {
        return Some(("account_blocked", true));
    }
    if [
        "badauthentication",
        "invalid_grant",
        "token revoked",
        "master token",
    ]
    .iter()
    .any(|k| low.contains(k))
    {
        return Some(("session_expired", true));
    }
    if ["rapt", "reauth", "dbw5ud"].iter().any(|k| low.contains(k)) {
        return Some(("rapt_required", false));
    }
    if http_status == Some(503)
        || [
            "http 503",
            "503 service",
            "service unavailable",
            "temporarily unavailable",
        ]
        .iter()
        .any(|k| low.contains(k))
    {
        return Some(("service_unavailable", false));
    }
    if matches!(http_status, Some(401 | 403))
        || [
            "http 401",
            "http 403",
            "no wrb.fr envelope",
            "missing wiz_global_data",
            "unauthenticated",
        ]
        .iter()
        .any(|k| low.contains(k))
    {
        return Some(("session_expired", false));
    }
    None
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultMigrationStatus {
    pub active: bool,
    pub direction: String, // "encrypt" | "decrypt"
    pub phase: String,     // "idle" | "encrypting" | "decrypting" | "done"
    pub processed_files: usize,
    pub total_files: usize,
    pub processed_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct VaultTransitionJournal {
    target: String, // "encrypt" | "decrypt"
    started_at_ms: i64,
}

pub struct WebServerHandle {
    pub addr: std::net::SocketAddr,
    pub dist_dir: Option<PathBuf>,
    pub shutdown: tokio::sync::oneshot::Sender<()>,
    pub task: tokio::task::JoinHandle<()>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedWebClient {
    pub id: String,
    pub device_name: String,
    pub device_type: String,
    pub browser: String,
    pub os: String,
    pub ip: String,
    pub client_mode: String,
    pub via_tunnel: bool,
    pub connected: bool,
    pub active_sockets: usize,
    pub first_connected_at: i64,
    pub last_seen_at: i64,
    pub requests: u64,
    #[serde(default)]
    pub blocked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebClientsSnapshot {
    pub clients: Vec<ConnectedWebClient>,
    pub active_count: usize,
    pub server_time_ms: i64,
}

const MAX_TRACKED_WEB_CLIENTS: usize = 64;
const WEB_CLIENT_STALE_MS: i64 = 24 * 3600 * 1000;
const WEB_CLIENT_ONLINE_WINDOW_MS: i64 = 60_000;

pub struct AppState {
    pub paths: AppPaths,
    pub db: Database,
    pub secrets: SecretStore,
    pub vault: Arc<crate::vault::DataVault>,
    pub bandwidth: Arc<crate::bandwidth::BandwidthManager>,
    pub uploader: Arc<dyn UploadEngine>,
    pub sync_manager: SyncManager,
    pub sync_tx: broadcast::Sender<SyncEvent>,
    pub events_tx: broadcast::Sender<AppEvent>,
    pub reclaim_pause: Arc<AtomicBool>,
    pub reclaim_stop: Arc<AtomicBool>,
    pub reclaim_interrupt_tx: std::sync::Mutex<tokio::sync::watch::Sender<u64>>,
    pub reclaim_running_job: std::sync::Mutex<Option<String>>,
    pub reclaim_power: std::sync::Mutex<ReclaimPowerConfig>,
    pub reclaim_power_cancel: Arc<AtomicBool>,
    pub locked_probe_running: Arc<AtomicBool>,
    pub locked_probe_stop: Arc<AtomicBool>,
    pub locked_folder_unlocked: AtomicBool,
    pub locked_folder_away_since_ms: std::sync::Mutex<Option<i64>>,
    pub queue_pause: Arc<AtomicBool>,
    pub queue_stop: Arc<AtomicBool>,
    pub is_offline: Arc<AtomicBool>,
    queue_running: Arc<AtomicBool>,
    queue_state: std::sync::Mutex<UploadQueueSnapshot>,
    pub web_server: Mutex<Option<WebServerHandle>>,
    pub web_clients: std::sync::Mutex<HashMap<String, ConnectedWebClient>>,
    pub web_client_kick_tx: broadcast::Sender<String>,
    web_clients_last_emit_ms: AtomicU64,
    pub tunnel: Arc<crate::tunnel::TunnelManager>,
    session_clients: Mutex<HashMap<String, reqwest::Client>>,
    session_refresh_lock: Mutex<()>,
    thumb_semaphore: Arc<Semaphore>,
    full_media_semaphore: Arc<Semaphore>,
    active_priority_fetches: Arc<AtomicUsize>,
    thumb_inflight: Arc<Mutex<HashMap<String, Arc<tokio::sync::Notify>>>>,
    quota_details_cache: Mutex<Option<(String, i64, QuotaDetails)>>,
    media_stream_cache: Mutex<HashMap<String, (i64, Vec<String>)>>,
    photo_details_cache: Mutex<HashMap<String, (i64, crate::rpc::types::RichMediaDetails)>>,
    ephemeral_thumbs: Mutex<HashMap<String, (String, String)>>,
    ephemeral_video_durations: Mutex<HashMap<String, i64>>,
    thumb_write_counter: Arc<AtomicU64>,
    exiftool_ver_cache: std::sync::Mutex<Option<(String, Option<String>)>>,
    pub library_sync_lock: Arc<Mutex<()>>,
    locked_live_refresh_ts: Mutex<i64>,
    sync_timestamps: std::sync::Mutex<HashMap<String, AccountSyncTimestamps>>,
    metrics_sampler: std::sync::Mutex<crate::metrics::MetricsSampler>,
    vault_migration: std::sync::Mutex<VaultMigrationStatus>,
    runtime_handle: std::sync::RwLock<Option<tokio::runtime::Handle>>,
}

pub struct ReclaimJobRunGuard(Arc<AppState>);

impl Drop for ReclaimJobRunGuard {
    fn drop(&mut self) {
        if let Ok(mut g) = self.0.reclaim_running_job.lock() {
            *g = None;
        }
    }
}

impl AppState {
    pub fn init_default() -> Result<Arc<Self>, Box<dyn std::error::Error + Send + Sync>> {
        let paths = AppPaths::default_os();
        paths.ensure_dirs()?;
        let vault = Arc::new(crate::vault::DataVault::open(paths.data_dir.clone(), false));
        let db = Database::open_encrypted(&paths.db_path, &vault)?;
        let mut initial_dl_kbps = 0u64;
        let mut initial_ul_kbps = 0u64;
        let mut initial_proxy = String::new();
        let initial_snap = if !vault.is_locked() {
            let _ = db.recover_interrupted_on_boot();
            let saved_queue = db.load_queue_items().unwrap_or_default();
            let mut snap = UploadQueueSnapshot {
                items: saved_queue,
                ..Default::default()
            };
            recompute_queue_stats(&mut snap);
            if let Ok(cur_settings) = db.get_settings() {
                initial_dl_kbps = cur_settings.download_limit_kbps;
                initial_ul_kbps = cur_settings.upload_limit_kbps;
                initial_proxy = cur_settings.proxy_url.clone();
                crate::config::BootPrefs::from_settings(&cur_settings)
                    .save_encrypted(&paths.boot_prefs_path, &vault);
            }
            snap
        } else {
            UploadQueueSnapshot::default()
        };
        let bandwidth = Arc::new(crate::bandwidth::BandwidthManager::new(
            initial_dl_kbps,
            initial_ul_kbps,
            (!initial_proxy.trim().is_empty()).then_some(initial_proxy),
        ));
        let secrets = SecretStore::new_with_vault(paths.fallback_secrets_path.clone(), vault.clone());
        let sidecar = GotohpSidecarEngine::detect_with_vault(paths.gotohp_config_path.clone(), vault.clone())
            .unwrap_or_else(|| {
                GotohpSidecarEngine::new_with_vault(
                    PathBuf::from("gotohp-cli"),
                    paths.gotohp_config_path.clone(),
                    vault.clone(),
                )
            })
            .with_bandwidth(bandwidth.clone());
        let uploader: Arc<dyn UploadEngine> = Arc::new(sidecar);
        let (sync_tx, _) = broadcast::channel(128);
        let (events_tx, _) = broadcast::channel(256);

        let tunnel = Arc::new(crate::tunnel::TunnelManager::new(paths.data_dir.clone()));
        let state = Arc::new(Self {
            paths,
            db,
            secrets,
            vault,
            bandwidth,
            uploader,
            sync_manager: SyncManager::new(),
            sync_tx,
            events_tx,
            reclaim_pause: Arc::new(AtomicBool::new(false)),
            reclaim_stop: Arc::new(AtomicBool::new(false)),
            reclaim_interrupt_tx: std::sync::Mutex::new(tokio::sync::watch::channel(0u64).0),
            reclaim_running_job: std::sync::Mutex::new(None),
            reclaim_power: std::sync::Mutex::new(ReclaimPowerConfig::default()),
            reclaim_power_cancel: Arc::new(AtomicBool::new(false)),
            locked_probe_running: Arc::new(AtomicBool::new(false)),
            locked_probe_stop: Arc::new(AtomicBool::new(false)),
            locked_folder_unlocked: AtomicBool::new(false),
            locked_folder_away_since_ms: std::sync::Mutex::new(None),
            queue_pause: Arc::new(AtomicBool::new(false)),
            queue_stop: Arc::new(AtomicBool::new(false)),
            is_offline: Arc::new(AtomicBool::new(false)),
            queue_running: Arc::new(AtomicBool::new(false)),
            queue_state: std::sync::Mutex::new(initial_snap),
            web_server: Mutex::new(None),
            web_clients: std::sync::Mutex::new(HashMap::new()),
            web_client_kick_tx: broadcast::channel(64).0,
            web_clients_last_emit_ms: AtomicU64::new(0),
            tunnel,
            session_clients: Mutex::new(HashMap::new()),
            session_refresh_lock: Mutex::new(()),
            thumb_semaphore: Arc::new(Semaphore::new(12)),
            full_media_semaphore: Arc::new(Semaphore::new(4)),
            active_priority_fetches: Arc::new(AtomicUsize::new(0)),
            thumb_inflight: Arc::new(Mutex::new(HashMap::new())),
            quota_details_cache: Mutex::new(None),
            media_stream_cache: Mutex::new(HashMap::new()),
            photo_details_cache: Mutex::new(HashMap::new()),
            ephemeral_thumbs: Mutex::new(HashMap::new()),
            ephemeral_video_durations: Mutex::new(HashMap::new()),
            thumb_write_counter: Arc::new(AtomicU64::new(0)),
            exiftool_ver_cache: std::sync::Mutex::new(None),
            library_sync_lock: Arc::new(Mutex::new(())),
            locked_live_refresh_ts: Mutex::new(0),
            sync_timestamps: std::sync::Mutex::new(HashMap::new()),
            metrics_sampler: std::sync::Mutex::new(crate::metrics::MetricsSampler::default()),
            vault_migration: std::sync::Mutex::new(VaultMigrationStatus {
                direction: "encrypt".to_string(),
                phase: "idle".to_string(),
                ..Default::default()
            }),
            runtime_handle: std::sync::RwLock::new(None),
        });
        Ok(state)
    }

    pub fn for_tests(paths: AppPaths, db: Database, uploader: Arc<dyn UploadEngine>) -> Arc<Self> {
        let _ = paths.ensure_dirs();
        let vault = Arc::new(crate::vault::DataVault::open(paths.data_dir.clone(), true));
        let secrets = SecretStore::file_only_for_tests_with_vault(
            paths.fallback_secrets_path.clone(),
            vault.clone(),
        );
        let (sync_tx, _) = broadcast::channel(64);
        let (events_tx, _) = broadcast::channel(64);
        let tunnel = Arc::new(crate::tunnel::TunnelManager::new(paths.data_dir.clone()));
        Arc::new(Self {
            paths,
            db,
            secrets,
            vault,
            bandwidth: Arc::new(crate::bandwidth::BandwidthManager::default()),
            uploader,
            sync_manager: SyncManager::new(),
            sync_tx,
            events_tx,
            reclaim_pause: Arc::new(AtomicBool::new(false)),
            reclaim_stop: Arc::new(AtomicBool::new(false)),
            reclaim_interrupt_tx: std::sync::Mutex::new(tokio::sync::watch::channel(0u64).0),
            reclaim_running_job: std::sync::Mutex::new(None),
            reclaim_power: std::sync::Mutex::new(ReclaimPowerConfig::default()),
            reclaim_power_cancel: Arc::new(AtomicBool::new(false)),
            locked_probe_running: Arc::new(AtomicBool::new(false)),
            locked_probe_stop: Arc::new(AtomicBool::new(false)),
            locked_folder_unlocked: AtomicBool::new(false),
            locked_folder_away_since_ms: std::sync::Mutex::new(None),
            queue_pause: Arc::new(AtomicBool::new(false)),
            queue_stop: Arc::new(AtomicBool::new(false)),
            is_offline: Arc::new(AtomicBool::new(false)),
            queue_running: Arc::new(AtomicBool::new(false)),
            queue_state: std::sync::Mutex::new(UploadQueueSnapshot::default()),
            web_server: Mutex::new(None),
            web_clients: std::sync::Mutex::new(HashMap::new()),
            web_client_kick_tx: broadcast::channel(64).0,
            web_clients_last_emit_ms: AtomicU64::new(0),
            tunnel,
            session_clients: Mutex::new(HashMap::new()),
            session_refresh_lock: Mutex::new(()),
            thumb_semaphore: Arc::new(Semaphore::new(12)),
            full_media_semaphore: Arc::new(Semaphore::new(4)),
            active_priority_fetches: Arc::new(AtomicUsize::new(0)),
            thumb_inflight: Arc::new(Mutex::new(HashMap::new())),
            quota_details_cache: Mutex::new(None),
            media_stream_cache: Mutex::new(HashMap::new()),
            photo_details_cache: Mutex::new(HashMap::new()),
            ephemeral_thumbs: Mutex::new(HashMap::new()),
            ephemeral_video_durations: Mutex::new(HashMap::new()),
            thumb_write_counter: Arc::new(AtomicU64::new(0)),
            exiftool_ver_cache: std::sync::Mutex::new(None),
            library_sync_lock: Arc::new(Mutex::new(())),
            locked_live_refresh_ts: Mutex::new(0),
            sync_timestamps: std::sync::Mutex::new(HashMap::new()),
            metrics_sampler: std::sync::Mutex::new(crate::metrics::MetricsSampler::default()),
            vault_migration: std::sync::Mutex::new(VaultMigrationStatus {
                direction: "encrypt".to_string(),
                phase: "idle".to_string(),
                ..Default::default()
            }),
            runtime_handle: std::sync::RwLock::new(None),
        })
    }

    pub fn set_runtime_handle(&self, handle: tokio::runtime::Handle) {
        if let Ok(mut guard) = self.runtime_handle.write() {
            *guard = Some(handle);
        }
    }

    pub fn sample_app_metrics(&self) -> crate::metrics::AppResourceMetrics {
        let rx = self.bandwidth.download.total_bytes();
        let tx = self.bandwidth.upload.total_bytes();
        let mut sampler = self
            .metrics_sampler
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        sampler.sample_with_net(rx, tx)
    }

    /// Re-verifies live storage quota and all locally flagged `takes_up_space=1` items against
    /// Google Photos after a reclaim job finishes, pruning stale rows and emitting `"library:synced"`
    /// so the UI banner accurately reflects remaining storage-counting items.
    pub async fn reconcile_space_consuming_after_reclaim(
        &self,
        email: &str,
    ) -> Result<(usize, i64), String> {
        let quota = self
            .rpc_with_refresh(email, |rpc| async move { rpc.get_storage_quota().await })
            .await?;
        let _ = self.db.update_account_quota(
            email,
            quota.total_used,
            quota.total_available,
            quota.used_by_gphotos,
        );
        self.invalidate_quota_details_cache().await;

        if quota.used_by_gphotos == 0 {
            let _ = self.db.clear_space_consuming_for_account(email);
        } else {
            let keys = self
                .db
                .list_space_consuming_media_keys(email)
                .map_err(|e| e.to_string())?;
            for chunk in keys.chunks(500) {
                let req_keys = chunk.to_vec();
                let returned = self
                    .rpc_with_refresh(email, move |rpc| {
                        let k = req_keys.clone();
                        async move { rpc.get_batch_media_info(&k).await }
                    })
                    .await?;
                if !returned.is_empty() {
                    let _ = self.db.update_media_enrichment_batch(&returned);
                }
                let returned_set: std::collections::HashSet<&str> =
                    returned.iter().map(|i| i.media_key.as_str()).collect();
                let stale_keys: Vec<String> = chunk
                    .iter()
                    .filter(|k| !returned_set.contains(k.as_str()))
                    .cloned()
                    .collect();
                if !stale_keys.is_empty() {
                    let _ = self.db.delete_media_by_keys(&stale_keys);
                }
            }
        }

        let (count, bytes) = self
            .db
            .get_space_consuming_stats(Some(email))
            .unwrap_or((0, 0));
        self.emit(
            "library:synced",
            json!({
                "reconciledAfterReclaim": true,
                "spaceConsumingCount": count,
                "spaceConsumingBytes": bytes,
                "quota": quota,
            }),
        );
        Ok((count.max(0) as usize, bytes.max(0)))
    }

    pub fn spawn_bg<F>(&self, fut: F) -> bool
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(fut);
            return true;
        }
        if let Some(handle) = self.runtime_handle.read().ok().and_then(|g| g.clone()) {
            handle.spawn(fut);
            return true;
        }
        tracing::warn!("spawn_bg called with no active Tokio runtime handle; skipping background task");
        false
    }

    pub fn get_tunnel_status(&self) -> crate::tunnel::TunnelStatus {
        self.tunnel.status()
    }

    pub async fn is_web_server_running(&self) -> bool {
        self.web_server
            .lock()
            .await
            .as_ref()
            .is_some_and(|h| !h.task.is_finished())
    }

    pub fn is_web_client_blocked(&self, id: &str) -> bool {
        self.web_clients
            .lock()
            .ok()
            .and_then(|map| map.get(id).map(|c| c.blocked))
            .unwrap_or(false)
    }

    pub fn kick_web_client(&self, id: &str) -> WebClientsSnapshot {
        let now = Database::now_ms();
        if let Ok(mut map) = self.web_clients.lock() {
            if let Some(entry) = map.get_mut(id) {
                entry.blocked = true;
                entry.active_sockets = 0;
                entry.connected = false;
            } else {
                map.insert(
                    id.to_string(),
                    ConnectedWebClient {
                        id: id.to_string(),
                        device_name: "WebUI Client".to_string(),
                        device_type: "desktop".to_string(),
                        browser: "Browser".to_string(),
                        os: "Unknown".to_string(),
                        ip: "unknown".to_string(),
                        client_mode: "web".to_string(),
                        via_tunnel: false,
                        connected: false,
                        active_sockets: 0,
                        first_connected_at: now,
                        last_seen_at: now,
                        requests: 0,
                        blocked: true,
                    },
                );
            }
        }
        let _ = self.web_client_kick_tx.send(id.to_string());
        self.web_clients_last_emit_ms
            .store(now.max(0) as u64, Ordering::Relaxed);
        self.emit("web:clients_updated", serde_json::json!({ "ts": now }));
        self.get_web_clients()
    }

    pub fn unblock_web_client(&self, id: &str) -> WebClientsSnapshot {
        let now = Database::now_ms();
        if let Ok(mut map) = self.web_clients.lock() {
            if let Some(entry) = map.get_mut(id) {
                entry.blocked = false;
            }
        }
        self.web_clients_last_emit_ms
            .store(now.max(0) as u64, Ordering::Relaxed);
        self.emit("web:clients_updated", serde_json::json!({ "ts": now }));
        self.get_web_clients()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_web_client(
        &self,
        id: String,
        device_name: String,
        device_type: String,
        browser: String,
        os: String,
        ip: String,
        client_mode: String,
        via_tunnel: bool,
        is_ws_open: bool,
    ) {
        let now = Database::now_ms();
        let mut should_emit = is_ws_open;
        if let Ok(mut map) = self.web_clients.lock() {
            map.retain(|_, c| {
                c.blocked
                    || c.active_sockets > 0
                    || now.saturating_sub(c.last_seen_at) <= WEB_CLIENT_STALE_MS
            });
            if map.get(&id).is_some_and(|c| c.blocked) {
                return;
            }
            let is_new = !map.contains_key(&id);
            if is_new {
                should_emit = true;
                if map.len() >= MAX_TRACKED_WEB_CLIENTS {
                    if let Some(evict_key) = map
                        .iter()
                        .filter(|(_, c)| !c.blocked && c.active_sockets == 0)
                        .min_by_key(|(_, c)| c.last_seen_at)
                        .map(|(k, _)| k.clone())
                    {
                        map.remove(&evict_key);
                    }
                }
            }
            let entry = map.entry(id.clone()).or_insert_with(|| ConnectedWebClient {
                id,
                device_name: device_name.clone(),
                device_type: device_type.clone(),
                browser: browser.clone(),
                os: os.clone(),
                ip: ip.clone(),
                client_mode: client_mode.clone(),
                via_tunnel,
                connected: true,
                active_sockets: 0,
                first_connected_at: now,
                last_seen_at: now,
                requests: 0,
                blocked: false,
            });
            if !device_name.is_empty() {
                entry.device_name = device_name;
            }
            if !device_type.is_empty() {
                entry.device_type = device_type;
            }
            if !browser.is_empty() {
                entry.browser = browser;
            }
            if !os.is_empty() {
                entry.os = os;
            }
            if !ip.is_empty() {
                entry.ip = ip;
            }
            if !client_mode.is_empty() {
                entry.client_mode = client_mode;
            }
            entry.via_tunnel = via_tunnel;
            entry.last_seen_at = now;
            if is_ws_open {
                entry.active_sockets = entry.active_sockets.saturating_add(1);
            } else {
                entry.requests = entry.requests.saturating_add(1);
            }
            entry.connected = true;
        }
        let now_u64 = now.max(0) as u64;
        let prev_emit = self.web_clients_last_emit_ms.load(Ordering::Relaxed);
        if should_emit || now_u64.saturating_sub(prev_emit) >= 5_000 {
            self.web_clients_last_emit_ms.store(now_u64, Ordering::Relaxed);
            self.emit("web:clients_updated", serde_json::json!({ "ts": now }));
        }
    }

    pub fn disconnect_web_client_ws(&self, id: &str) {
        let now = Database::now_ms();
        if let Ok(mut map) = self.web_clients.lock() {
            if let Some(entry) = map.get_mut(id) {
                entry.active_sockets = entry.active_sockets.saturating_sub(1);
                if !entry.blocked {
                    entry.last_seen_at = now;
                }
            }
        }
        self.web_clients_last_emit_ms
            .store(now.max(0) as u64, Ordering::Relaxed);
        self.emit("web:clients_updated", serde_json::json!({ "ts": now }));
    }

    pub fn get_web_clients(&self) -> WebClientsSnapshot {
        let now = Database::now_ms();
        let mut clients = Vec::new();
        if let Ok(mut map) = self.web_clients.lock() {
            map.retain(|_, c| {
                c.blocked
                    || c.active_sockets > 0
                    || now.saturating_sub(c.last_seen_at) <= WEB_CLIENT_STALE_MS
            });
            clients.reserve(map.len());
            for c in map.values() {
                let mut item = c.clone();
                item.connected = !item.blocked
                    && (item.active_sockets > 0
                        || now.saturating_sub(item.last_seen_at) <= WEB_CLIENT_ONLINE_WINDOW_MS);
                clients.push(item);
            }
        }
        clients.sort_by(|a, b| {
            b.connected
                .cmp(&a.connected)
                .then_with(|| a.blocked.cmp(&b.blocked))
                .then_with(|| b.last_seen_at.cmp(&a.last_seen_at))
        });
        let active_count = clients.iter().filter(|c| c.connected).count();
        WebClientsSnapshot {
            clients,
            active_count,
            server_time_ms: now,
        }
    }

    pub fn clear_inactive_web_clients(&self) -> WebClientsSnapshot {
        if let Ok(mut map) = self.web_clients.lock() {
            map.retain(|_, c| c.blocked || c.active_sockets > 0);
        }
        let now = Database::now_ms();
        self.web_clients_last_emit_ms
            .store(now.max(0) as u64, Ordering::Relaxed);
        self.emit("web:clients_updated", serde_json::json!({ "ts": now }));
        self.get_web_clients()
    }

    pub async fn start_tunnel(self: &Arc<Self>) -> Result<crate::tunnel::TunnelStatus, String> {
        let mut settings = self.settings();
        let mut changed = false;
        if !settings.web_enabled {
            settings.web_enabled = true;
            changed = true;
        }
        if settings.web_token.trim().is_empty() {
            settings.web_token = uuid::Uuid::new_v4().simple().to_string();
            changed = true;
        }
        if !settings.web_tunnel_enabled {
            settings.web_tunnel_enabled = true;
            changed = true;
        }
        if changed {
            self.persist_settings(&settings)?;
        }
        if let Err(e) = crate::web::start_web_server(
            self.clone(),
            &settings.web_host,
            settings.web_port,
        )
        .await
        {
            tracing::error!("Failed starting WebUI before tunnel: {e}");
            let _ = crate::diagnostics::append_error_log(
                &self.paths.logs_dir,
                "web",
                &e,
                None,
                Some("phase=start_tunnel"),
            );
            return Err(e);
        }
        let proxy = (!settings.proxy_url.trim().is_empty())
            .then(|| settings.proxy_url.trim().to_string());
        let st_cb = self.clone();
        let cb: Arc<dyn Fn(crate::tunnel::TunnelStatus) + Send + Sync> =
            Arc::new(move |status| {
                st_cb.emit(
                    "tunnel:status",
                    serde_json::to_value(&status).unwrap_or_default(),
                );
            });
        let provider = if settings.web_tunnel_provider.trim().is_empty() {
            "auto"
        } else {
            settings.web_tunnel_provider.trim()
        };
        self.tunnel
            .start(settings.web_port, provider, proxy, cb)
            .await
    }

    pub async fn stop_tunnel(self: &Arc<Self>) -> crate::tunnel::TunnelStatus {
        let mut settings = self.settings();
        if settings.web_tunnel_enabled {
            settings.web_tunnel_enabled = false;
            let _ = self.persist_settings(&settings);
        }
        let st_cb = self.clone();
        let cb: Arc<dyn Fn(crate::tunnel::TunnelStatus) + Send + Sync> =
            Arc::new(move |status| {
                st_cb.emit(
                    "tunnel:status",
                    serde_json::to_value(&status).unwrap_or_default(),
                );
            });
        self.tunnel.stop(cb).await
    }

    pub fn emit(&self, kind: &str, payload: serde_json::Value) {
        let _ = self.events_tx.send(AppEvent {
            kind: kind.to_string(),
            payload,
        });
    }

    pub fn settings(&self) -> AppSettings {
        if self.db.is_sealed() {
            let mut s = AppSettings::default();
            if let Some(bp) = crate::config::BootPrefs::load_encrypted(&self.paths.boot_prefs_path, &self.vault) {
                s.theme = bp.theme;
                s.language = bp.language;
                s.web_enabled = bp.web_enabled;
                s.web_host = bp.web_host;
                s.web_port = bp.web_port;
                s.web_token = bp.web_token;
                s.web_tunnel_enabled = bp.web_tunnel_enabled;
                s.web_tunnel_provider = bp.web_tunnel_provider;
                s.web_public_url = bp.web_public_url;
            }
            return s;
        }
        self.db.get_settings().unwrap_or_default()
    }

    pub fn persist_settings(&self, settings: &AppSettings) -> Result<(), String> {
        self.db.save_settings(settings).map_err(|e| e.to_string())?;
        self.bandwidth.apply_settings(
            settings.download_limit_kbps,
            settings.upload_limit_kbps,
            &settings.proxy_url,
        );
        crate::config::BootPrefs::from_settings(settings)
            .save_encrypted(&self.paths.boot_prefs_path, &self.vault);
        let _ = self.flush_db_if_dirty(true);
        self.emit("settings:updated", json!({ "ts": Database::now_ms() }));
        Ok(())
    }

    pub fn flush_db_if_dirty(&self, force: bool) -> Result<bool, String> {
        self.db.flush_encrypted(&self.vault, force)
    }

    pub fn scan_all_enabled_folders(self: &Arc<Self>) -> Result<UploadQueueSnapshot, String> {
        let email = self.active_email().ok();
        let folders = self
            .db
            .list_sync_folders(email.as_deref())
            .map_err(|e| e.to_string())?;
        for folder in folders.into_iter().filter(|f| f.enabled) {
            let album = if folder.create_album {
                std::path::Path::new(&folder.folder_path)
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
            } else {
                None
            };
            let _ = self.enqueue_upload_paths(
                vec![PathBuf::from(folder.folder_path)],
                album,
                "autosync",
                Some(folder.id),
                Some(folder.account_email),
            );
        }
        Ok(self.queue_snapshot())
    }

    pub async fn set_auto_sync_enabled(self: &Arc<Self>, enabled: bool) -> Result<AppSettings, String> {
        let mut settings = self.settings();
        settings.auto_sync_enabled = enabled;
        self.persist_settings(&settings)?;
        if enabled {
            let _ = self.start_auto_sync().await;
            let st = self.clone();
            self.spawn_bg(async move {
                let _ = st.scan_all_enabled_folders();
            });
        } else {
            self.sync_manager.stop().await;
        }
        self.emit(
            "sync:state",
            json!({
                "enabled": settings.auto_sync_enabled,
                "running": self.sync_manager.is_running()
            }),
        );
        Ok(settings)
    }

    pub fn record_library_sync(&self, email: &str, full: bool, albums: bool) {
        let key = email.trim().to_lowercase();
        let now = Database::now_ms();
        if let Ok(mut guard) = self.sync_timestamps.lock() {
            let entry = guard.entry(key).or_default();
            entry.last_smart_ms = now;
            if full {
                entry.last_full_ms = now;
            }
            if albums || full {
                entry.last_album_ms = now;
            }
        }
    }

    pub async fn invalidate_quota_details_cache(&self) {
        *self.quota_details_cache.lock().await = None;
        let meta_dir = self.metadata_cache_dir();
        if let Ok(entries) = std::fs::read_dir(&meta_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let is_quota = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|n| n.starts_with("quota_") && n.ends_with(".json"));
                if is_quota {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
    }

    /// Smart automatic metadata resync for foreground/background/tray/reconnect triggers.
    /// Never overlaps manual sync (`try_lock`), respects `min_cooldown_ms`, uses lightweight
    /// incremental delta checks (1 RPC when idle), runs a full reconcile every 6 hours, and
    /// suppresses progress events for background ticks so the UI stays calm.
    pub async fn smart_resync_library(
        self: &Arc<Self>,
        min_cooldown_ms: i64,
        allow_full_if_empty: bool,
    ) -> Result<bool, String> {
        if self.is_offline.load(Ordering::Relaxed) {
            return Ok(false);
        }
        let Some(acc) = self.db.active_account().map_err(|e| e.to_string())? else {
            return Ok(false);
        };
        if !acc.has_web_session {
            return Ok(false);
        }
        let email = acc.email;
        let email_key = email.trim().to_lowercase();
        let now = Database::now_ms();
        let ts = {
            self.sync_timestamps
                .lock()
                .ok()
                .and_then(|g| g.get(&email_key).copied())
                .unwrap_or_default()
        };
        if ts.last_smart_ms > 0 && now - ts.last_smart_ms < min_cooldown_ms {
            return Ok(false);
        }
        let Ok(_guard) = self.library_sync_lock.try_lock() else {
            return Ok(false);
        };

        let cached_count = self.db.count_media_for_account(&email).unwrap_or(0);
        let last_full_effective = if ts.last_full_ms > 0 {
            ts.last_full_ms
        } else {
            acc.last_synced_at.unwrap_or(0)
        };
        let is_empty_full = cached_count == 0
            && allow_full_if_empty
            && (last_full_effective == 0
                || now - last_full_effective >= FULL_RECONCILE_INTERVAL_MS);
        let needs_periodic_full =
            cached_count > 0 && (now - last_full_effective >= FULL_RECONCILE_INTERVAL_MS);
        let should_refresh_albums =
            ts.last_album_ms == 0 || (now - ts.last_album_ms >= ALBUM_REFRESH_INTERVAL_MS);

        if is_empty_full || needs_periodic_full {
            let st_db = self.clone();
            let st_ev = self.clone();
            let email_cb = email.clone();
            let emit_progress = is_empty_full;
            let res = self
                .rpc_with_refresh(&email, move |rpc| {
                    let st_db = st_db.clone();
                    let st_ev = st_ev.clone();
                    let em = email_cb.clone();
                    async move {
                        if emit_progress {
                            let cb = move |p: crate::rpc::client::SyncProgress| {
                                st_ev.emit(
                                    "library:sync_progress",
                                    serde_json::to_value(&p).unwrap_or(json!({})),
                                );
                            };
                            crate::rpc::client::sync_library_to_db_with_progress(
                                &st_db.db,
                                &rpc,
                                &em,
                                500,
                                Some(&cb),
                            )
                            .await
                        } else {
                            crate::rpc::client::sync_library_to_db_with_progress(
                                &st_db.db, &rpc, &em, 500, None,
                            )
                            .await
                        }
                    }
                })
                .await;
            match res {
                Ok((items, albums, quota)) => {
                    self.record_library_sync(&email, true, true);
                    self.invalidate_quota_details_cache().await;
                    let (space_count, space_bytes) = self
                        .db
                        .get_space_consuming_stats(Some(&email))
                        .unwrap_or((0, 0));
                    self.emit(
                        "library:synced",
                        json!({
                            "items": items,
                            "albums": albums,
                            "quota": quota,
                            "spaceConsumingCount": space_count,
                            "spaceConsumingBytes": space_bytes,
                            "background": !is_empty_full,
                        }),
                    );
                    Ok(true)
                }
                Err(e) => {
                    if let Ok(mut guard) = self.sync_timestamps.lock() {
                        let entry = guard.entry(email_key).or_default();
                        let backoff_ts = if min_cooldown_ms <= SMART_SYNC_ERROR_BACKOFF_MS {
                            now
                        } else {
                            now - min_cooldown_ms + SMART_SYNC_ERROR_BACKOFF_MS
                        };
                        entry.last_smart_ms = entry.last_smart_ms.max(backoff_ts);
                    }
                    Err(e)
                }
            }
        } else {
            let st_db = self.clone();
            let email_cb = email.clone();
            let res = self
                .rpc_with_refresh(&email, move |rpc| {
                    let st_db = st_db.clone();
                    let em = email_cb.clone();
                    async move {
                        crate::rpc::client::sync_library_smart_delta(
                            &st_db.db,
                            &rpc,
                            &em,
                            10,
                            should_refresh_albums,
                            25_000,
                            None,
                        )
                        .await
                    }
                })
                .await;
            match res {
                Ok(report) => {
                    let albums_refreshed = should_refresh_albums
                        || report.items_upserted > 0
                        || report.quota_changed;
                    self.record_library_sync(&email, false, albums_refreshed);
                    if report.quota_changed {
                        self.invalidate_quota_details_cache().await;
                    }
                    if report.changed {
                        let (space_count, space_bytes) = self
                            .db
                            .get_space_consuming_stats(Some(&email))
                            .unwrap_or((0, 0));
                        self.emit(
                            "library:synced",
                            json!({
                                "items": report.items_upserted,
                                "albums": report.albums_updated,
                                "quota": report.quota,
                                "spaceConsumingCount": space_count,
                                "spaceConsumingBytes": space_bytes,
                                "background": true,
                            }),
                        );
                    }
                    Ok(report.changed)
                }
                Err(e) => {
                    if let Ok(mut guard) = self.sync_timestamps.lock() {
                        let entry = guard.entry(email_key).or_default();
                        let backoff_ts = if min_cooldown_ms <= SMART_SYNC_ERROR_BACKOFF_MS {
                            now
                        } else {
                            now - min_cooldown_ms + SMART_SYNC_ERROR_BACKOFF_MS
                        };
                        entry.last_smart_ms = entry.last_smart_ms.max(backoff_ts);
                    }
                    Err(e)
                }
            }
        }
    }

    /// Shared manual Sync Library entry point for both Tauri and WebUI.
    /// Uses ultra-fast smart delta when the library is already populated and synced within 6 hours;
    /// runs a full reconcile when `force_full`, empty, >6h stale, or clicked again within 60s.
    pub async fn manual_sync_library(
        self: &Arc<Self>,
        force_full: bool,
    ) -> Result<serde_json::Value, String> {
        let email = self.active_email()?;
        let _sync_guard = self.library_sync_lock.lock().await;
        let email_key = email.trim().to_lowercase();
        let now = Database::now_ms();
        let ts = {
            self.sync_timestamps
                .lock()
                .ok()
                .and_then(|g| g.get(&email_key).copied())
                .unwrap_or_default()
        };
        let last_synced_at = self
            .db
            .active_account()
            .ok()
            .flatten()
            .and_then(|a| a.last_synced_at)
            .unwrap_or(0);
        let last_full_effective = if ts.last_full_ms > 0 {
            ts.last_full_ms
        } else {
            last_synced_at
        };
        let run_full = force_full
            || last_full_effective == 0
            || (now - last_full_effective >= FULL_RECONCILE_INTERVAL_MS);

        let mut payload = if run_full {
            let st_db = self.clone();
            let st_ev = self.clone();
            let email_cb = email.clone();
            let (items, albums, quota) = self
                .rpc_with_refresh(&email, move |rpc| {
                    let st_db = st_db.clone();
                    let st_ev = st_ev.clone();
                    let em = email_cb.clone();
                    async move {
                        let cb = move |p: crate::rpc::client::SyncProgress| {
                            st_ev.emit(
                                "library:sync_progress",
                                serde_json::to_value(&p).unwrap_or(json!({})),
                            );
                        };
                        crate::rpc::client::sync_library_to_db_with_progress(
                            &st_db.db,
                            &rpc,
                            &em,
                            500,
                            Some(&cb),
                        )
                        .await
                    }
                })
                .await?;
            self.invalidate_quota_details_cache().await;
            self.record_library_sync(&email, true, true);
            let (space_count, space_bytes) = self
                .db
                .get_space_consuming_stats(Some(&email))
                .unwrap_or((0, 0));
            json!({
                "items": items,
                "albums": albums,
                "quota": quota,
                "spaceConsumingCount": space_count,
                "spaceConsumingBytes": space_bytes,
                "full": true,
            })
        } else {
            let st_db = self.clone();
            let st_ev = self.clone();
            let email_cb = email.clone();
            let report = self
                .rpc_with_refresh(&email, move |rpc| {
                    let st_db = st_db.clone();
                    let st_ev = st_ev.clone();
                    let em = email_cb.clone();
                    async move {
                        let cb = move |p: crate::rpc::client::SyncProgress| {
                            st_ev.emit(
                                "library:sync_progress",
                                serde_json::to_value(&p).unwrap_or(json!({})),
                            );
                        };
                        crate::rpc::client::sync_library_smart_delta(
                            &st_db.db,
                            &rpc,
                            &em,
                            25,
                            true,
                            250_000,
                            Some(&cb),
                        )
                        .await
                    }
                })
                .await?;
            if report.quota_changed {
                self.invalidate_quota_details_cache().await;
            }
            self.record_library_sync(&email, false, true);
            let (space_count, space_bytes) = self
                .db
                .get_space_consuming_stats(Some(&email))
                .unwrap_or((0, 0));
            json!({
                "items": report.items_upserted,
                "albums": report.albums_updated,
                "quota": report.quota,
                "spaceConsumingCount": space_count,
                "spaceConsumingBytes": space_bytes,
                "full": false,
            })
        };

        // Sync Trash and Locked Folder into per-account encrypted caches (never fail whole sync
        // if Google rejects Trash/Locked separately, e.g. RAPT challenge on Locked Folder).
        self.emit("library:sync_progress", json!({ "phase": "trash" }));
        match self.sync_trash_full().await {
            Ok(snap) => {
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("trashSynced".to_string(), json!(true));
                    obj.insert("trashCount".to_string(), json!(snap.total_count));
                    obj.insert("trashHasMore".to_string(), json!(snap.next_page_id.is_some()));
                }
            }
            Err(e) => {
                tracing::warn!("Trash sync warning during Sync Library: {e}");
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("trashSynced".to_string(), json!(false));
                    obj.insert("trashError".to_string(), json!(e));
                }
            }
        }

        self.emit("library:sync_progress", json!({ "phase": "locked" }));
        match self.sync_locked_folder_full_internal(false).await {
            Ok(snap) => {
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("lockedSynced".to_string(), json!(true));
                    obj.insert("lockedCount".to_string(), json!(snap.total_count));
                    obj.insert("lockedSpaceCount".to_string(), json!(snap.space_consuming_count));
                    obj.insert("lockedSpaceBytes".to_string(), json!(snap.space_consuming_bytes));
                }
            }
            Err(e) => {
                tracing::warn!("Locked Folder sync warning during Sync Library: {e}");
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("lockedSynced".to_string(), json!(false));
                    obj.insert("lockedError".to_string(), json!(e));
                }
            }
        }

        self.emit("library:synced", payload.clone());
        Ok(payload)
    }

    pub fn rpc_client_for(&self, email: &str) -> Result<GooglePhotosRpcClient, String> {
        let stored = self
            .secrets
            .load_web_session(email)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("No web session saved for {email}. Sign in via Google first."))?;
        let settings = self.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
        GooglePhotosRpcClient::new(stored.cookie_header, stored.wiz, proxy)
            .map(|c| {
                c.with_download_limiter(self.bandwidth.download.clone())
                    .with_upload_limiter(self.bandwidth.upload.clone())
            })
            .map_err(|e| e.to_string())
    }

    /// Runs an RPC operation and, on an expired session / CSRF (`at`) error, silently re-mints
    /// fresh web cookies from the saved mobile credential (serialized by `session_refresh_lock`)
    /// and retries the operation once. On HTTP 503, waits briefly and retries once. Emits
    /// `"auth:required"` with classified status when recovery fails or account appears restricted.
    pub async fn rpc_with_refresh<T, F, Fut>(&self, email: &str, mut op: F) -> Result<T, String>
    where
        F: FnMut(GooglePhotosRpcClient) -> Fut,
        Fut: std::future::Future<Output = Result<T, crate::rpc::RpcError>>,
    {
        let client = self.rpc_client_for(email)?;
        match op(client).await {
            Ok(val) => Ok(val),
            Err(err) => {
                let err_str = err.to_string();
                let http_status = match &err {
                    crate::rpc::RpcError::Api { code, .. } => *code,
                    _ => None,
                };
                if matches!(
                    classify_auth_or_account_error(&err_str, http_status),
                    Some(("service_unavailable", _))
                ) {
                    tokio::time::sleep(Duration::from_millis(1200)).await;
                    let retry_client = self.rpc_client_for(email)?;
                    return match op(retry_client).await {
                        Ok(val) => Ok(val),
                        Err(e2) => {
                            let msg = e2.to_string();
                            let code2 = match &e2 {
                                crate::rpc::RpcError::Api { code, .. } => *code,
                                _ => Some(503),
                            };
                            let (status, needs_full_oauth) =
                                classify_auth_or_account_error(&msg, code2)
                                    .unwrap_or(("service_unavailable", false));
                            self.emit(
                                "auth:required",
                                json!({
                                    "email": email,
                                    "status": status,
                                    "httpStatus": code2,
                                    "message": msg,
                                    "needsFullOauth": needs_full_oauth,
                                }),
                            );
                            Err(msg)
                        }
                    };
                }
                if err.is_auth_error() {
                    let _guard = self.session_refresh_lock.lock().await;
                    if let Err(mint_err) = self.link_web_session_from_mobile(email).await {
                        let (status, needs_full_oauth) =
                            classify_auth_or_account_error(&mint_err, http_status)
                                .unwrap_or(("session_expired", true));
                        let combined = format!("{err_str} (auto-refresh failed: {mint_err})");
                        self.emit(
                            "auth:required",
                            json!({
                                "email": email,
                                "status": status,
                                "httpStatus": http_status,
                                "message": combined,
                                "needsFullOauth": needs_full_oauth,
                            }),
                        );
                        return Err(combined);
                    }
                    let fresh = self.rpc_client_for(email)?;
                    return match op(fresh).await {
                        Ok(val) => Ok(val),
                        Err(e2) => {
                            let msg = e2.to_string();
                            let code2 = match &e2 {
                                crate::rpc::RpcError::Api { code, .. } => *code,
                                _ => http_status,
                            };
                            let (status, needs_full_oauth) =
                                classify_auth_or_account_error(&msg, code2)
                                    .unwrap_or(("session_expired", false));
                            self.emit(
                                "auth:required",
                                json!({
                                    "email": email,
                                    "status": status,
                                    "httpStatus": code2,
                                    "message": msg,
                                    "needsFullOauth": needs_full_oauth,
                                }),
                            );
                            Err(msg)
                        }
                    };
                }
                if let Some((status, needs_full_oauth)) =
                    classify_auth_or_account_error(&err_str, http_status)
                {
                    self.emit(
                        "auth:required",
                        json!({
                            "email": email,
                            "status": status,
                            "httpStatus": http_status,
                            "message": err_str,
                            "needsFullOauth": needs_full_oauth,
                        }),
                    );
                }
                Err(err_str)
            }
        }
    }

    pub async fn check_account_health(
        &self,
        email_opt: Option<&str>,
    ) -> Result<AccountHealthStatus, String> {
        let email = match email_opt.map(str::trim).filter(|s| !s.is_empty()) {
            Some(e) => e.to_string(),
            None => self.active_email()?,
        };
        let now = Database::now_ms();
        if self.is_offline.load(Ordering::Relaxed) {
            return Ok(AccountHealthStatus {
                email,
                status: "offline".to_string(),
                message: "No internet connection".to_string(),
                http_status: None,
                needs_full_oauth: false,
                checked_at_ms: now,
            });
        }
        let acc = self
            .db
            .list_accounts()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|a| a.email.eq_ignore_ascii_case(&email));
        let Some(acc) = acc else {
            return Err(format!("Account not found: {email}"));
        };
        if !acc.has_mobile_auth && !acc.has_web_session {
            return Ok(AccountHealthStatus {
                email,
                status: "missing_auth".to_string(),
                message: "No saved credentials for this account".to_string(),
                http_status: None,
                needs_full_oauth: true,
                checked_at_ms: now,
            });
        }
        if !acc.has_web_session && acc.has_mobile_auth {
            if let Err(err) = self.link_web_session_from_mobile(&email).await {
                let (status, needs_full_oauth) =
                    classify_auth_or_account_error(&err, None).unwrap_or(("session_expired", true));
                return Ok(AccountHealthStatus {
                    email,
                    status: status.to_string(),
                    message: err,
                    http_status: None,
                    needs_full_oauth,
                    checked_at_ms: now,
                });
            }
        }
        match self
            .rpc_with_refresh(&email, |rpc| async move { rpc.get_storage_quota().await })
            .await
        {
            Ok(_) => Ok(AccountHealthStatus {
                email,
                status: "ok".to_string(),
                message: "Account session is healthy".to_string(),
                http_status: Some(200),
                needs_full_oauth: false,
                checked_at_ms: now,
            }),
            Err(msg) => {
                let (status, needs_full_oauth) =
                    classify_auth_or_account_error(&msg, None).unwrap_or(("session_expired", false));
                let http_status = if msg.contains("503") {
                    Some(503)
                } else if msg.contains("403") {
                    Some(403)
                } else if msg.contains("401") {
                    Some(401)
                } else {
                    None
                };
                Ok(AccountHealthStatus {
                    email,
                    status: status.to_string(),
                    message: msg,
                    http_status,
                    needs_full_oauth,
                    checked_at_ms: now,
                })
            }
        }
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

    /// Migrates legacy `<data_dir>/thumb_cache` entries into the unified `cache/thumbs` folder,
    /// removes corrupted/non-image files (e.g. cached Google login HTML) while preserving
    /// AES-256-GCM encrypted cache blobs, and enforces the configured unified cache size budget.
    pub fn purge_corrupt_thumb_cache(&self) -> usize {
        let mut removed = 0usize;
        self.migrate_legacy_thumb_cache();
        let root = self.active_cache_dir();
        for thumbs_dir in collect_cache_bucket_dirs(&root, "thumbs") {
            if let Ok(entries) = std::fs::read_dir(&thumbs_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_file() {
                        continue;
                    }
                    let mut head = [0u8; 16];
                    let valid = std::fs::File::open(&path)
                        .and_then(|mut f| f.read(&mut head))
                        .map(|n| {
                            n >= 6 && crate::vault::DataVault::is_encrypted_blob(&head[..n])
                                || (n >= 4 && sniff_image_mime(&head[..n]) != "application/octet-stream")
                        })
                        .unwrap_or(false);
                    if !valid && std::fs::remove_file(&path).is_ok() {
                        removed += 1;
                    }
                }
            }
        }
        removed += self.prune_cache_if_needed();
        removed
    }

    pub fn get_network_status(&self) -> bool {
        !self.is_offline.load(Ordering::Relaxed)
    }

    /// Lightweight TCP connectivity check to `photos.google.com:443`.
    /// Emits `network:status` on state transitions and auto-resumes queued uploads when online.
    pub async fn check_connectivity(self: &Arc<Self>) -> bool {
        let online = tokio::time::timeout(
            Duration::from_secs(3),
            tokio::net::TcpStream::connect("photos.google.com:443"),
        )
        .await
        .is_ok_and(|r| r.is_ok());

        let prev_offline = self.is_offline.swap(!online, Ordering::Relaxed);
        if prev_offline == online {
            self.emit("network:status", json!({ "online": online }));
            if online {
                let st = self.clone();
                self.spawn_bg(async move {
                    let _ = st.smart_resync_library(30_000, true).await;
                });
            }
        }
        if online {
            let has_queued = self
                .queue_state
                .lock()
                .map(|g| g.items.iter().any(|i| i.status == "queued"))
                .unwrap_or(false);
            let paused = self.queue_pause.load(Ordering::Relaxed);
            if has_queued && !paused {
                let _ = self.resume_queue();
            }
            // Auto-resume any reclaim job that was paused due to network loss
            let has_running_reclaim = self
                .reclaim_running_job
                .lock()
                .map(|g| g.is_some())
                .unwrap_or(false);
            if !has_running_reclaim
                && !self.reclaim_pause.load(Ordering::Relaxed)
                && !self.reclaim_stop.load(Ordering::Relaxed)
            {
                if let Ok(email) = self.active_email() {
                    if let Ok(jobs) = self.db.list_reclaim_jobs(Some(&email)) {
                        if let Some(offline_job) = jobs.into_iter().find(|j| j.status == "paused_offline") {
                            let jid = offline_job.id;
                            self.emit(
                                "reclaim:progress",
                                json!({
                                    "jobId": jid,
                                    "status": "running",
                                    "itemId": null,
                                    "filename": null,
                                    "isVideo": false,
                                    "step": "resuming",
                                    "itemPercent": 0,
                                    "downloadedBytes": 0,
                                    "totalBytes": null,
                                    "completed": offline_job.completed_items,
                                    "failed": offline_job.failed_items,
                                    "total": offline_job.total_items,
                                    "message": "Connection restored — auto-resuming reclaim...",
                                }),
                            );
                            let _ = self.spawn_reclaim_job(jid, false, false);
                        }
                    }
                }
            }
        }
        online
    }

    /// Returns a `Jar`-backed `reqwest::Client` authenticated across `google.com`,
    /// `accounts.google.com`, `photos.google.com`, and `photos.fife.usercontent.google.com`.
    /// Automatically re-mints fresh cookies from `gotohp.config` if `accounts_cookie_header` is
    /// missing or `force_refresh` is requested (serialized so concurrent thumbnails never stampede).
    pub async fn ensure_media_client(
        &self,
        email: &str,
        force_refresh: bool,
    ) -> Result<reqwest::Client, String> {
        let key = email.trim().to_lowercase();
        if !force_refresh {
            if let Some(c) = self.session_clients.lock().await.get(&key).cloned() {
                return Ok(c);
            }
        }

        let _refresh_guard = self.session_refresh_lock.lock().await;
        if !force_refresh {
            if let Some(c) = self.session_clients.lock().await.get(&key).cloned() {
                return Ok(c);
            }
        }

        let mut stored_opt = self
            .secrets
            .load_web_session(email)
            .map_err(|e| e.to_string())?;
        let needs_mint = force_refresh
            || stored_opt.as_ref().is_none_or(|s| {
                s.accounts_cookie_header.is_none() || s.fife_cookie_header.is_none()
            });

        if needs_mint {
            // Try minting fresh multi-domain cookies from gotohp.config master token
            if self.link_web_session_from_mobile(email).await.is_ok() {
                stored_opt = self.secrets.load_web_session(email).ok().flatten();
            }
        }

        let stored = stored_opt
            .ok_or_else(|| format!("No web session saved for {email}. Sign in again."))?;
        let settings = self.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
        let client = build_jar_client_from_session(&stored, proxy);
        self.session_clients.lock().await.insert(key, client.clone());
        Ok(client)
    }

    fn is_unverified_locked_details(d: &crate::rpc::types::RichMediaDetails) -> bool {
        d.upload_source.as_deref() == Some("Locked Folder")
            && !d.is_video
            && d.duration_ms == 0
            && d.size_bytes == 0
    }

    pub async fn get_photo_details_cached(
        &self,
        email: &str,
        media_key: &str,
    ) -> Result<crate::rpc::types::RichMediaDetails, String> {
        let cache_key = format!("{}:{}", email.trim().to_lowercase(), media_key);
        let now = Database::now_ms();
        {
            let guard = self.photo_details_cache.lock().await;
            if let Some((cached_at, details)) = guard.get(&cache_key) {
                if now - *cached_at < PHOTO_DETAILS_TTL_MS
                    && !Self::is_unverified_locked_details(details)
                {
                    return Ok(details.clone());
                }
            }
        }
        let file_name = format!(
            "details_{}_{}.json",
            sanitize_thumb_key(&email.trim().to_lowercase()),
            sanitize_thumb_key(media_key)
        );
        let disk_path = self.metadata_cache_dir_for(email).join(&file_name);
        let legacy_disk_path = self.metadata_cache_dir().join(&file_name);
        let offline = self.is_offline.load(Ordering::Relaxed);
        for candidate in [&disk_path, &legacy_disk_path] {
            if let Ok(raw_bytes) = tokio::fs::read(candidate).await {
                if let Ok(plain) = self.vault.decrypt_or_plain(&raw_bytes) {
                    if let Ok(entry) =
                        serde_json::from_slice::<CachedJsonEntry<crate::rpc::types::RichMediaDetails>>(&plain)
                    {
                        if (offline || now - entry.cached_at_ms < DISK_PHOTO_DETAILS_TTL_MS)
                            && !Self::is_unverified_locked_details(&entry.data)
                        {
                            self.photo_details_cache
                                .lock()
                                .await
                                .insert(cache_key, (entry.cached_at_ms, entry.data.clone()));
                            return Ok(entry.data);
                        }
                    }
                }
            }
        }
        let mk_rpc = media_key.to_string();
        let (details, should_cache) = match self
            .rpc_with_refresh(email, move |rpc| {
                let mk = mk_rpc.clone();
                async move { rpc.get_rich_media_details(&mk).await }
            })
            .await
        {
            Ok(d) => (d, true),
            Err(rpc_err) => {
                // Fallback for Locked Folder items (Google blocks VrseUb/fDcn4b with error 5):
                // probe FIFE HEAD on the item's authenticated URL to extract real filename & file size.
                self.probe_locked_item_details(email, media_key)
                    .await
                    .ok_or(rpc_err)?
            }
        };
        if !should_cache {
            return Ok(details);
        }
        {
            let mut guard = self.photo_details_cache.lock().await;
            if guard.len() >= PHOTO_DETAILS_MAX_ENTRIES {
                guard.retain(|_, (ts, _)| now - *ts < PHOTO_DETAILS_TTL_MS);
                if guard.len() >= PHOTO_DETAILS_MAX_ENTRIES {
                    if let Some(oldest_key) = guard
                        .iter()
                        .min_by_key(|(_, (ts, _))| *ts)
                        .map(|(k, _)| k.clone())
                    {
                        guard.remove(&oldest_key);
                    }
                }
            }
            guard.insert(cache_key, (now, details.clone()));
        }
        let meta_dir = self.metadata_cache_dir_for(email);
        let _ = tokio::fs::create_dir_all(&meta_dir).await;
        self.ensure_account_cache_tag(email);
        if let Ok(payload) = serde_json::to_vec(&CachedJsonEntry {
            cached_at_ms: now,
            data: details.clone(),
        }) {
            if let Ok(enc) = self.vault.encrypt_bytes(&payload) {
                if tokio::fs::write(&disk_path, enc).await.is_ok() {
                    self.note_cache_write();
                }
            }
        }
        Ok(details)
    }

    /// Fallback metadata probe for Locked Folder items when `VrseUb`/`fDcn4b` reject the key:
    /// merges cached `nMFwOc` item info with an authenticated FIFE `HEAD` request (`=d` / `=dv`)
    /// to extract exact `filename` (`Content-Disposition`) and `size_bytes` (`Content-Length`).
    /// Returns `(details, should_cache)` so missing-cache probes never poison disk cache as `.jpg`.
    async fn probe_locked_item_details(
        &self,
        email: &str,
        media_key: &str,
    ) -> Option<(crate::rpc::types::RichMediaDetails, bool)> {
        let cached_item = self
            .get_locked_folder_cache()
            .await
            .ok()
            .and_then(|snap| snap.items.into_iter().find(|it| it.media_key == media_key));
        let has_authoritative_item = cached_item.is_some();
        let thumb_url = cached_item
            .as_ref()
            .and_then(|it| it.thumb.clone())
            .filter(|u| !u.trim().is_empty())
            .or(self.ephemeral_thumb_url(media_key).await)?;
        let eph_dur = self
            .ephemeral_video_durations
            .lock()
            .await
            .get(media_key)
            .copied();
        let known_duration = cached_item
            .as_ref()
            .and_then(|it| it.duration)
            .or(eph_dur)
            .unwrap_or(0);
        let name_is_video = cached_item
            .as_ref()
            .and_then(|it| it.file_name.as_deref())
            .is_some_and(|n| is_video_path(Path::new(n)));

        let is_video = known_duration > 0 || name_is_video;
        // Skip HEAD =d when we have no authoritative nMFwOc record and no known video duration,
        // otherwise Google returns the video's JPEG cover frame filename and size 0.
        let can_probe_head = is_video || has_authoritative_item;
        let dl_url = if thumb_url.contains('=') {
            thumb_url.clone()
        } else if is_video {
            format!("{thumb_url}=dv")
        } else {
            format!("{thumb_url}=d")
        };

        let mut probed_filename = String::new();
        let mut probed_size: i64 = 0;
        if can_probe_head {
            if let Ok(client) = self.ensure_media_client(email, false).await {
                if let Ok(resp) = client
                    .head(&dl_url)
                    .header(USER_AGENT, THUMB_UA)
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        if let Some(cl) = resp.content_length() {
                            probed_size = cl as i64;
                        }
                        if let Some(cd) = resp
                            .headers()
                            .get(reqwest::header::CONTENT_DISPOSITION)
                            .and_then(|v| v.to_str().ok())
                        {
                            if let Some(name) = parse_content_disposition_filename(cd) {
                                probed_filename = name;
                            }
                        }
                    }
                }
            }
        }

        let item = cached_item.unwrap_or_default();
        let filename = if !probed_filename.is_empty() {
            probed_filename
        } else {
            item.file_name
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| media_key.to_string())
        };
        let size_bytes = if probed_size > 0 {
            probed_size
        } else {
            item.size.unwrap_or(0)
        };
        let ts = item.timestamp.or(item.creation_timestamp).unwrap_or(0);
        let details = crate::rpc::types::RichMediaDetails {
            media_key: media_key.to_string(),
            dedup_key: item.dedup_key,
            filename,
            description: item.description_full.unwrap_or_default(),
            timestamp_ms: ts,
            timezone_offset_ms: item.timezone_offset.unwrap_or(25_200_000),
            upload_timestamp_ms: item.creation_timestamp.unwrap_or(ts),
            size_bytes,
            res_width: item.res_width.unwrap_or(0),
            res_height: item.res_height.unwrap_or(0),
            takes_up_space: item.takes_up_space,
            space_taken: item.space_taken.unwrap_or(0),
            is_original_quality: item.is_original_quality,
            is_video,
            duration_ms: known_duration,
            is_favorite: false,
            is_archived: false,
            camera_make: None,
            camera_model: None,
            focal_length: None,
            aperture: None,
            iso: None,
            exposure_time: None,
            upload_source: Some("Locked Folder".to_string()),
            location_name: None,
            albums: Vec::new(),
            download_url: Some(dl_url),
        };
        let should_cache =
            (has_authoritative_item || is_video) && !Self::is_unverified_locked_details(&details);
        Some((details, should_cache))
    }

    pub async fn invalidate_photo_details(&self, media_keys: &[String]) {
        if media_keys.is_empty() {
            return;
        }
        let mut guard = self.photo_details_cache.lock().await;
        guard.retain(|k, _| !media_keys.iter().any(|mk| k.ends_with(&format!(":{mk}"))));
        drop(guard);
        let safe_mks: Vec<String> = media_keys
            .iter()
            .map(|mk| format!("_{}.json", sanitize_thumb_key(mk)))
            .collect();
        let root = self.active_cache_dir();
        for meta_dir in collect_cache_bucket_dirs(&root, "metadata") {
            if let Ok(entries) = std::fs::read_dir(&meta_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
                        if name.starts_with("details_") && safe_mks.iter().any(|suf| name.ends_with(suf)) {
                            let _ = std::fs::remove_file(&path);
                        }
                    }
                }
            }
        }
    }

    pub async fn clear_photo_details_cache(&self) {
        self.photo_details_cache.lock().await.clear();
    }

    pub fn active_cache_dir(&self) -> PathBuf {
        let cfg = self.settings().cache_dir;
        let trimmed = cfg.trim();
        if trimmed.is_empty() {
            self.paths.cache_dir.clone()
        } else {
            PathBuf::from(trimmed)
        }
    }

    pub fn cache_max_size_mb(&self) -> u64 {
        self.settings().cache_max_size_mb.clamp(500, 20_480)
    }

    pub fn cache_max_bytes(&self) -> u64 {
        self.cache_max_size_mb().saturating_mul(1024 * 1024)
    }

    fn thumbs_cache_dir(&self) -> PathBuf {
        self.active_cache_dir().join("thumbs")
    }

    fn media_cache_dir(&self) -> PathBuf {
        self.active_cache_dir().join("media")
    }

    fn metadata_cache_dir(&self) -> PathBuf {
        self.active_cache_dir().join("metadata")
    }

    pub fn account_cache_root(&self, email: &str) -> PathBuf {
        self.active_cache_dir()
            .join("accounts")
            .join(account_cache_slug(email))
    }

    pub fn thumbs_cache_dir_for(&self, email: &str) -> PathBuf {
        self.account_cache_root(email).join("thumbs")
    }

    pub fn media_cache_dir_for(&self, email: &str) -> PathBuf {
        self.account_cache_root(email).join("media")
    }

    pub fn metadata_cache_dir_for(&self, email: &str) -> PathBuf {
        self.account_cache_root(email).join("metadata")
    }

    fn ensure_account_cache_tag(&self, email: &str) {
        let norm = email.trim().to_lowercase();
        if norm.is_empty() {
            return;
        }
        let acc_dir = self.account_cache_root(&norm);
        let tag_path = acc_dir.join(".account");
        if tag_path.is_file() {
            return;
        }
        if std::fs::create_dir_all(&acc_dir).is_err() {
            return;
        }
        if let Ok(enc) = self.vault.encrypt_bytes(norm.as_bytes()) {
            let _ = std::fs::write(&tag_path, enc);
        }
    }

    fn read_account_cache_tag(&self, acc_dir: &Path) -> Option<String> {
        let raw = std::fs::read(acc_dir.join(".account")).ok()?;
        let plain = self.vault.decrypt_or_plain(&raw).ok()?;
        let s = String::from_utf8(plain).ok()?;
        let trimmed = s.trim().to_string();
        (!trimmed.is_empty()).then_some(trimmed)
    }

    fn ensure_cache_subdirs(root: &Path) -> Result<(), String> {
        std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(root.join("accounts")).map_err(|e| e.to_string())?;
        for sub in ["thumbs", "media", "metadata"] {
            std::fs::create_dir_all(root.join(sub)).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn migrate_legacy_thumb_cache(&self) -> usize {
        let legacy = self.paths.data_dir.join("thumb_cache");
        let target = self.thumbs_cache_dir();
        if !legacy.is_dir() || legacy == target {
            return 0;
        }
        if std::fs::create_dir_all(&target).is_err() {
            return 0;
        }
        let mut moved = 0usize;
        if let Ok(entries) = std::fs::read_dir(&legacy) {
            for entry in entries.flatten() {
                let src = entry.path();
                if src.is_file() && src.extension().and_then(|s| s.to_str()) == Some("bin") {
                    if let Some(name) = src.file_name() {
                        let dst = target.join(name);
                        if !dst.exists() && move_file_with_fallback(&src, &dst).is_ok() {
                            moved += 1;
                        }
                    }
                }
            }
        }
        let _ = std::fs::remove_dir(&legacy);
        moved
    }

    pub fn cache_stats(&self) -> CacheStats {
        let root = self.active_cache_dir();
        let active_email = self.active_email().ok().map(|s| s.trim().to_lowercase());
        let db_accounts = self.db.list_accounts().unwrap_or_default();

        // Map deterministic slug -> canonical email from DB
        let mut slug_to_email: HashMap<String, String> = HashMap::new();
        for acc in &db_accounts {
            slug_to_email.insert(account_cache_slug(&acc.email), acc.email.clone());
        }

        let mut thumbs_files = 0usize;
        let mut thumbs_bytes = 0u64;
        let mut media_files = 0usize;
        let mut media_bytes = 0u64;
        let mut metadata_files = 0usize;
        let mut metadata_bytes = 0u64;
        let mut accounts_out: Vec<AccountCacheStats> = Vec::new();
        let mut seen_slugs: std::collections::HashSet<String> = std::collections::HashSet::new();

        // 1. Scan all per-account cache folders on disk under <root>/accounts/<slug>
        let accounts_root = root.join("accounts");
        if let Ok(entries) = std::fs::read_dir(&accounts_root) {
            for entry in entries.flatten() {
                let acc_dir = entry.path();
                if !acc_dir.is_dir() {
                    continue;
                }
                let Some(slug) = acc_dir.file_name().and_then(|s| s.to_str()).map(|s| s.to_string()) else {
                    continue;
                };
                let (tf, tb) = dir_stats(&acc_dir.join("thumbs"));
                let (mf, mb) = dir_stats(&acc_dir.join("media"));
                let (jf, jb) = dir_stats(&acc_dir.join("metadata"));
                let total_f = tf + mf + jf;
                let total_b = tb + mb + jb;
                let email = slug_to_email
                    .get(&slug)
                    .cloned()
                    .or_else(|| self.read_account_cache_tag(&acc_dir))
                    .unwrap_or_else(|| slug.clone());
                let is_active = active_email
                    .as_deref()
                    .is_some_and(|a| a.eq_ignore_ascii_case(&email));

                thumbs_files += tf;
                thumbs_bytes = thumbs_bytes.saturating_add(tb);
                media_files += mf;
                media_bytes = media_bytes.saturating_add(mb);
                metadata_files += jf;
                metadata_bytes = metadata_bytes.saturating_add(jb);
                seen_slugs.insert(slug);

                accounts_out.push(AccountCacheStats {
                    email,
                    is_legacy: false,
                    is_active,
                    total_files: total_f,
                    total_bytes: total_b,
                    thumbs_files: tf,
                    thumbs_bytes: tb,
                    media_files: mf,
                    media_bytes: mb,
                    metadata_files: jf,
                    metadata_bytes: jb,
                });
            }
        }

        // 2. Include connected DB accounts that have 0 cached files yet so users see every account
        for acc in db_accounts {
            let slug = account_cache_slug(&acc.email);
            if seen_slugs.insert(slug) {
                let is_active = active_email
                    .as_deref()
                    .is_some_and(|a| a.eq_ignore_ascii_case(&acc.email));
                accounts_out.push(AccountCacheStats {
                    email: acc.email,
                    is_legacy: false,
                    is_active,
                    total_files: 0,
                    total_bytes: 0,
                    thumbs_files: 0,
                    thumbs_bytes: 0,
                    media_files: 0,
                    media_bytes: 0,
                    metadata_files: 0,
                    metadata_bytes: 0,
                });
            }
        }

        // 3. Scan legacy flat root {thumbs,media,metadata} (pre-partition cache files)
        let (ltf, ltb) = dir_stats(&root.join("thumbs"));
        let (lmf, lmb) = dir_stats(&root.join("media"));
        let (ljf, ljb) = dir_stats(&root.join("metadata"));
        let legacy_files = ltf + lmf + ljf;
        let legacy_bytes = ltb + lmb + ljb;
        thumbs_files += ltf;
        thumbs_bytes = thumbs_bytes.saturating_add(ltb);
        media_files += lmf;
        media_bytes = media_bytes.saturating_add(lmb);
        metadata_files += ljf;
        metadata_bytes = metadata_bytes.saturating_add(ljb);
        if legacy_files > 0 {
            accounts_out.push(AccountCacheStats {
                email: LEGACY_CACHE_BUCKET.to_string(),
                is_legacy: true,
                is_active: false,
                total_files: legacy_files,
                total_bytes: legacy_bytes,
                thumbs_files: ltf,
                thumbs_bytes: ltb,
                media_files: lmf,
                media_bytes: lmb,
                metadata_files: ljf,
                metadata_bytes: ljb,
            });
        }

        // Sort: non-legacy first (by bytes desc, then active, then email asc), legacy last
        accounts_out.sort_by(|a, b| {
            a.is_legacy
                .cmp(&b.is_legacy)
                .then_with(|| b.total_bytes.cmp(&a.total_bytes))
                .then_with(|| b.is_active.cmp(&a.is_active))
                .then_with(|| a.email.to_lowercase().cmp(&b.email.to_lowercase()))
        });

        let total_files = thumbs_files + media_files + metadata_files;
        let total_bytes = thumbs_bytes + media_bytes + metadata_bytes;
        CacheStats {
            path: root.to_string_lossy().to_string(),
            default_path: self.paths.cache_dir.to_string_lossy().to_string(),
            max_size_mb: self.cache_max_size_mb(),
            total_files,
            total_bytes,
            thumbs_files,
            thumbs_bytes,
            media_files,
            media_bytes,
            metadata_files,
            metadata_bytes,
            accounts: accounts_out,
            files: total_files,
            bytes: total_bytes,
        }
    }

    pub fn thumb_cache_stats(&self) -> (usize, u64) {
        let s = self.cache_stats();
        (s.total_files, s.total_bytes)
    }

    fn clear_dir_files(dir: &Path) -> (usize, u64) {
        let mut removed = 0usize;
        let mut freed = 0u64;
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        let len = meta.len();
                        if std::fs::remove_file(&path).is_ok() {
                            removed += 1;
                            freed = freed.saturating_add(len);
                        }
                    }
                }
            }
        }
        (removed, freed)
    }

    pub async fn clear_cache(
        &self,
        scope: Option<&str>,
        account_email: Option<&str>,
    ) -> Result<(usize, u64, CacheStats), String> {
        let mode = scope.unwrap_or("all").trim().to_lowercase();
        let subdirs: Vec<&str> = match mode.as_str() {
            "" | "all" => vec!["thumbs", "media", "metadata"],
            "thumbs" => vec!["thumbs"],
            "media" => vec!["media"],
            "metadata" => vec!["metadata"],
            other => return Err(format!("Unknown cache scope: {other}")),
        };
        let is_all_scope = matches!(mode.as_str(), "" | "all");
        let root = self.active_cache_dir();
        let mut removed = 0usize;
        let mut freed = 0u64;

        let target_account = account_email
            .map(str::trim)
            .filter(|s| !s.is_empty());

        match target_account {
            Some(email) if email == LEGACY_CACHE_BUCKET => {
                for sub in &subdirs {
                    let (r, f) = Self::clear_dir_files(&root.join(sub));
                    removed += r;
                    freed = freed.saturating_add(f);
                }
            }
            Some(email) => {
                // Support either real email (hashed to slug) or raw orphaned slug name
                let by_slug = self.account_cache_root(email);
                let direct = root.join("accounts").join(email);
                let acc_dir = if by_slug.is_dir() { by_slug } else { direct };
                for sub in &subdirs {
                    let (r, f) = Self::clear_dir_files(&acc_dir.join(sub));
                    removed += r;
                    freed = freed.saturating_add(f);
                }
                if is_all_scope && acc_dir.is_dir() {
                    let _ = std::fs::remove_dir_all(&acc_dir);
                }
                let email_prefix = format!("{}:", email.to_lowercase());
                if matches!(mode.as_str(), "" | "all" | "media") {
                    self.media_stream_cache
                        .lock()
                        .await
                        .retain(|k, _| !k.starts_with(&email_prefix));
                }
                if matches!(mode.as_str(), "" | "all" | "metadata") {
                    self.photo_details_cache
                        .lock()
                        .await
                        .retain(|k, _| !k.starts_with(&email_prefix));
                    let mut qguard = self.quota_details_cache.lock().await;
                    if qguard
                        .as_ref()
                        .is_some_and(|(em, _, _)| em.eq_ignore_ascii_case(email))
                    {
                        *qguard = None;
                    }
                }
            }
            None => {
                for sub in &subdirs {
                    for dir in collect_cache_bucket_dirs(&root, sub) {
                        let (r, f) = Self::clear_dir_files(&dir);
                        removed += r;
                        freed = freed.saturating_add(f);
                    }
                }
                if is_all_scope {
                    let acc_root = root.join("accounts");
                    if let Ok(entries) = std::fs::read_dir(&acc_root) {
                        for entry in entries.flatten() {
                            let p = entry.path();
                            if p.is_dir() {
                                let _ = std::fs::remove_dir_all(&p);
                            }
                        }
                    }
                }
                if matches!(mode.as_str(), "" | "all" | "media") {
                    self.media_stream_cache.lock().await.clear();
                }
                if matches!(mode.as_str(), "" | "all" | "metadata") {
                    self.photo_details_cache.lock().await.clear();
                    *self.quota_details_cache.lock().await = None;
                }
            }
        }
        Ok((removed, freed, self.cache_stats()))
    }

    pub fn clear_thumb_cache(&self) -> Result<(usize, u64), String> {
        let root = self.active_cache_dir();
        let mut removed = 0usize;
        let mut freed = 0u64;
        for sub in ["thumbs", "media", "metadata"] {
            for dir in collect_cache_bucket_dirs(&root, sub) {
                let (r, f) = Self::clear_dir_files(&dir);
                removed += r;
                freed = freed.saturating_add(f);
            }
        }
        let acc_root = root.join("accounts");
        if let Ok(entries) = std::fs::read_dir(&acc_root) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(&p);
                }
            }
        }
        Ok((removed, freed))
    }

    fn move_dir_contents(src_dir: &Path, dst_dir: &Path) {
        if !src_dir.is_dir() {
            return;
        }
        let _ = std::fs::create_dir_all(dst_dir);
        if let Ok(entries) = std::fs::read_dir(src_dir) {
            for entry in entries.flatten() {
                let src = entry.path();
                let Some(name) = src.file_name() else {
                    continue;
                };
                let dst = dst_dir.join(name);
                if src.is_dir() {
                    Self::move_dir_contents(&src, &dst);
                    let _ = std::fs::remove_dir(&src);
                } else if src.is_file() {
                    let _ = move_file_with_fallback(&src, &dst);
                }
            }
        }
    }

    pub fn change_cache_dir(&self, new_dir: &str, migrate_existing: bool) -> Result<CacheStats, String> {
        let old_root = self.active_cache_dir();
        let trimmed = new_dir.trim();
        let new_root = if trimmed.is_empty() {
            self.paths.cache_dir.clone()
        } else {
            PathBuf::from(trimmed)
        };
        if old_root == new_root {
            Self::ensure_cache_subdirs(&new_root)?;
            return Ok(self.cache_stats());
        }
        if new_root.starts_with(&old_root) || old_root.starts_with(&new_root) {
            return Err(
                "New cache folder cannot be inside the current cache folder (or vice versa)."
                    .to_string(),
            );
        }
        Self::ensure_cache_subdirs(&new_root)?;
        // Verify write permissions before switching settings
        let probe = new_root.join(".zq_write_test");
        std::fs::write(&probe, b"ok")
            .map_err(|e| format!("Cache folder is not writable: {e}"))?;
        let _ = std::fs::remove_file(&probe);

        if migrate_existing {
            for sub in ["thumbs", "media", "metadata", "accounts"] {
                let src_dir = old_root.join(sub);
                let dst_dir = new_root.join(sub);
                Self::move_dir_contents(&src_dir, &dst_dir);
                let _ = std::fs::remove_dir(&src_dir);
            }
            let _ = std::fs::remove_dir(&old_root);
        }

        let mut settings = self.settings();
        settings.cache_dir = if trimmed.is_empty() {
            String::new()
        } else {
            new_root.to_string_lossy().to_string()
        };
        self.persist_settings(&settings)?;
        self.prune_cache_if_needed();
        Ok(self.cache_stats())
    }

    pub fn prune_cache_if_needed(&self) -> usize {
        prune_unified_cache_dir(
            &self.active_cache_dir(),
            self.cache_max_bytes(),
            MAX_CACHE_TOTAL_FILES,
        )
    }

    pub fn prune_thumb_cache_if_needed(&self) -> usize {
        self.prune_cache_if_needed()
    }

    fn note_cache_write(&self) {
        let count = self.thumb_write_counter.fetch_add(1, Ordering::Relaxed) + 1;
        if count.is_multiple_of(50) {
            let dir = self.active_cache_dir();
            let max_bytes = self.cache_max_bytes();
            tokio::task::spawn_blocking(move || {
                let _ = prune_unified_cache_dir(&dir, max_bytes, MAX_CACHE_TOTAL_FILES);
            });
        }
    }

    /// Unlocks the vault with `password` from the Desktop app (`from_web = false`).
    pub async fn unlock_vault(
        self: &Arc<Self>,
        password: String,
    ) -> Result<crate::vault::VaultStatus, String> {
        self.unlock_vault_from(password, false).await
    }

    /// Unlocks the vault with `password`, unseals `zeroquota.db.enc` into memory,
    /// recovers interrupted jobs/queue, and migrates any remaining plaintext local files.
    /// - When `from_web == false` (Desktop): reaching `max_failed_attempts` automatically
    ///   resets the vault & wipes unrecoverable encrypted local data cleanly.
    /// - When `from_web == true` (WebUI): NEVER wipes/resets local data; blocks WebUI unlock
    ///   until the owner unlocks directly on Desktop.
    pub async fn unlock_vault_from(
        self: &Arc<Self>,
        password: String,
        from_web: bool,
    ) -> Result<crate::vault::VaultStatus, String> {
        let st = self.clone();
        let outcome = tokio::task::spawn_blocking(
            move || -> Result<crate::vault::UnlockOutcome, String> {
                match st.vault.unlock_checked_for(&password, from_web)? {
                    crate::vault::UnlockOutcome::MaxAttemptsReached => {
                        Ok(crate::vault::UnlockOutcome::MaxAttemptsReached)
                    }
                    crate::vault::UnlockOutcome::Unlocked(status) => {
                        st.db.unseal_from_vault(&st.vault)?;
                        let _ = st.db.recover_interrupted_on_boot();
                        let saved_queue = st.db.load_queue_items().unwrap_or_default();
                        if let Ok(mut guard) = st.queue_state.lock() {
                            guard.items = saved_queue;
                            recompute_queue_stats(&mut guard);
                        }
                        if let Ok(cur_settings) = st.db.get_settings() {
                            st.bandwidth.apply_settings(
                                cur_settings.download_limit_kbps,
                                cur_settings.upload_limit_kbps,
                                &cur_settings.proxy_url,
                            );
                            crate::config::BootPrefs::from_settings(&cur_settings)
                                .save_encrypted(&st.paths.boot_prefs_path, &st.vault);
                        }
                        let _ = st.prepare_vault_migration_if_needed();
                        Ok(crate::vault::UnlockOutcome::Unlocked(status))
                    }
                }
            },
        )
        .await
        .map_err(|e| e.to_string())??;

        let status = match outcome {
            crate::vault::UnlockOutcome::MaxAttemptsReached => {
                let mut reset_status = self.reset_vault_and_cache().await?;
                reset_status.auto_reset_triggered = true;
                self.emit(
                    "vault:status_changed",
                    serde_json::to_value(&reset_status).unwrap_or_default(),
                );
                return Ok(reset_status);
            }
            crate::vault::UnlockOutcome::Unlocked(st_ok) => *st_ok,
        };

        self.emit(
            "vault:status_changed",
            serde_json::to_value(&status).unwrap_or_default(),
        );

        let st_bg = self.clone();
        self.spawn_bg(async move {
            let st_mig = st_bg.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = st_mig.scan_undecryptable_local_data();
                let _ = st_mig.run_pending_vault_transition_or_migration();
            })
            .await;
            let cur = st_bg.settings();
            if cur.auto_sync_enabled {
                let _ = st_bg.start_auto_sync().await;
            }
            if cur.web_enabled {
                if let Err(e) =
                    crate::web::start_web_server(st_bg.clone(), &cur.web_host, cur.web_port).await
                {
                    tracing::error!("Failed starting WebUI after unlock: {e}");
                    let _ = crate::diagnostics::append_error_log(
                        &st_bg.paths.logs_dir,
                        "web",
                        &e,
                        None,
                        Some("phase=unlock"),
                    );
                } else if cur.web_tunnel_enabled && !st_bg.tunnel.is_active() {
                    let st_tun = st_bg.clone();
                    tokio::spawn(async move {
                        if let Err(e) = st_tun.start_tunnel().await {
                            tracing::error!("Failed starting tunnel after unlock: {e}");
                            let _ = crate::diagnostics::append_error_log(
                                &st_tun.paths.logs_dir,
                                "tunnel",
                                &e,
                                None,
                                Some("phase=unlock"),
                            );
                        }
                    });
                }
            }
        });
        Ok(status)
    }

    pub fn update_vault_policy(
        &self,
        max_failed_attempts: u32,
        cooldown_after_attempts: u32,
        cooldown_seconds: u32,
        web_unlock_disabled: Option<bool>,
    ) -> Result<crate::vault::VaultStatus, String> {
        let status = self.vault.update_policy(
            max_failed_attempts,
            cooldown_after_attempts,
            cooldown_seconds,
            web_unlock_disabled,
        )?;
        self.emit(
            "vault:status_changed",
            serde_json::to_value(&status).unwrap_or_default(),
        );
        Ok(status)
    }

    /// Scans encrypted local files (`gotohp.config`, `secrets.fallback.json`, and cache files)
    /// when the vault is unlocked and records any files that cannot be decrypted into
    /// `vault.recovery` so the UI can notify the user and ask to discard them safely.
    pub fn scan_undecryptable_local_data(&self) -> crate::vault::VaultRecoveryState {
        if self.vault.is_locked() {
            return self.vault.recovery_state();
        }
        // 1. Check gotohp.config
        if self.paths.gotohp_config_path.is_file() {
            if let Ok(raw) = std::fs::read(&self.paths.gotohp_config_path) {
                if crate::vault::DataVault::is_encrypted_blob(&raw) {
                    if let Err(err) = self.vault.decrypt_or_plain(&raw) {
                        self.vault.record_undecryptable(crate::vault::UndecryptableItem {
                            kind: "credentials".to_string(),
                            label: "gotohp.config".to_string(),
                            path: self.paths.gotohp_config_path.to_string_lossy().to_string(),
                            count: 1,
                            size_bytes: raw.len() as u64,
                            error: err,
                        });
                    }
                }
            }
        }
        // 2. Check secrets.fallback.json
        if self.paths.fallback_secrets_path.is_file() {
            if let Ok(raw) = std::fs::read(&self.paths.fallback_secrets_path) {
                if crate::vault::DataVault::is_encrypted_blob(&raw) {
                    if let Err(err) = self.vault.decrypt_or_plain(&raw) {
                        self.vault.record_undecryptable(crate::vault::UndecryptableItem {
                            kind: "web_sessions".to_string(),
                            label: "secrets.fallback.json".to_string(),
                            path: self.paths.fallback_secrets_path.to_string_lossy().to_string(),
                            count: 1,
                            size_bytes: raw.len() as u64,
                            error: err,
                        });
                    }
                }
            }
        }
        // 3. Check cache files (bounded per-file read <= 32 MB to stay fast on boot)
        const MAX_SCAN_FILE_BYTES: u64 = 32 * 1024 * 1024;
        let root = self.active_cache_dir();
        let mut bad_cache_count = 0usize;
        let mut bad_cache_bytes = 0u64;
        let mut last_cache_err = String::new();
        for sub in ["thumbs", "media", "metadata"] {
            for dir in collect_cache_bucket_dirs(&root, sub) {
                let Ok(entries) = std::fs::read_dir(&dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let path = entry.path();
                    let Ok(meta) = entry.metadata() else {
                        continue;
                    };
                    if !meta.is_file() || meta.len() < 6 || meta.len() > MAX_SCAN_FILE_BYTES {
                        continue;
                    }
                    let Ok(raw) = std::fs::read(&path) else {
                        continue;
                    };
                    if crate::vault::DataVault::is_encrypted_blob(&raw) {
                        if let Err(err) = self.vault.decrypt_or_plain(&raw) {
                            bad_cache_count += 1;
                            bad_cache_bytes = bad_cache_bytes.saturating_add(meta.len());
                            last_cache_err = err;
                        }
                    }
                }
            }
        }
        if bad_cache_count > 0 {
            self.vault.record_undecryptable(crate::vault::UndecryptableItem {
                kind: "cache".to_string(),
                label: "Encrypted cache files".to_string(),
                path: root.to_string_lossy().to_string(),
                count: bad_cache_count,
                size_bytes: bad_cache_bytes,
                error: last_cache_err,
            });
        }
        let recovery = self.vault.recovery_state();
        if recovery.pending {
            self.emit(
                "vault:recovery_required",
                serde_json::to_value(self.vault.status()).unwrap_or(json!({})),
            );
        }
        recovery
    }

    /// Discards ONLY the encrypted local files that failed decryption (after explicit user approval),
    /// keeping all valid encrypted data intact, and clears the pending recovery warning.
    pub async fn discard_undecryptable_data(&self) -> Result<DiscardRecoveryResult, String> {
        if self.vault.is_locked() {
            return Err("Vault is locked".to_string());
        }
        let recovery = self.vault.recovery_state();
        let mut discarded_files = 0usize;
        let mut discarded_bytes = 0u64;

        let has_kind = |k: &str| recovery.items.iter().any(|i| i.kind == k);

        if has_kind("database") {
            let freed = self.db.release_recovery_hold_and_reset(&self.vault)?;
            discarded_files += 1;
            discarded_bytes = discarded_bytes.saturating_add(freed);
        }
        if has_kind("credentials") && self.paths.gotohp_config_path.is_file() {
            if let Ok(raw) = std::fs::read(&self.paths.gotohp_config_path) {
                if crate::vault::DataVault::is_encrypted_blob(&raw)
                    && self.vault.decrypt_or_plain(&raw).is_err()
                {
                    let len = raw.len() as u64;
                    if std::fs::remove_file(&self.paths.gotohp_config_path).is_ok() {
                        discarded_files += 1;
                        discarded_bytes = discarded_bytes.saturating_add(len);
                    }
                }
            }
        }
        if has_kind("web_sessions") && self.paths.fallback_secrets_path.is_file() {
            if let Ok(raw) = std::fs::read(&self.paths.fallback_secrets_path) {
                if crate::vault::DataVault::is_encrypted_blob(&raw)
                    && self.vault.decrypt_or_plain(&raw).is_err()
                {
                    let len = raw.len() as u64;
                    self.secrets.clear_fallback_file();
                    discarded_files += 1;
                    discarded_bytes = discarded_bytes.saturating_add(len);
                }
            }
        }
        if has_kind("cache") {
            let root = self.active_cache_dir();
            for sub in ["thumbs", "media", "metadata"] {
                for dir in collect_cache_bucket_dirs(&root, sub) {
                    let Ok(entries) = std::fs::read_dir(&dir) else {
                        continue;
                    };
                    for entry in entries.flatten() {
                        let path = entry.path();
                        let Ok(meta) = entry.metadata() else {
                            continue;
                        };
                        if !meta.is_file() {
                            continue;
                        }
                        if let Ok(raw) = std::fs::read(&path) {
                            if crate::vault::DataVault::is_encrypted_blob(&raw)
                                && self.vault.decrypt_or_plain(&raw).is_err()
                                && std::fs::remove_file(&path).is_ok()
                            {
                                discarded_files += 1;
                                discarded_bytes = discarded_bytes.saturating_add(meta.len());
                            }
                        }
                    }
                }
            }
            // Also clean undecryptable `.account` tag files
            let acc_root = root.join("accounts");
            if let Ok(entries) = std::fs::read_dir(&acc_root) {
                for entry in entries.flatten() {
                    let tag = entry.path().join(".account");
                    if let Ok(raw) = std::fs::read(&tag) {
                        if crate::vault::DataVault::is_encrypted_blob(&raw)
                            && self.vault.decrypt_or_plain(&raw).is_err()
                        {
                            let _ = std::fs::remove_file(&tag);
                        }
                    }
                }
            }
            self.photo_details_cache.lock().await.clear();
            self.media_stream_cache.lock().await.clear();
            *self.quota_details_cache.lock().await = None;
        }

        self.vault.clear_recovery_state();
        let status = self.vault.status();
        self.emit(
            "vault:status_changed",
            serde_json::to_value(&status).unwrap_or(json!({})),
        );
        Ok(DiscardRecoveryResult {
            discarded_files,
            discarded_bytes,
            status,
        })
    }

    /// Flushes `zeroquota.db.enc`, wipes in-memory SQLite + RAM caches, and locks the vault.
    pub async fn lock_vault(&self) -> Result<crate::vault::VaultStatus, String> {
        self.lock_locked_folder();
        let active_reclaim_id = self
            .reclaim_running_job
            .lock()
            .ok()
            .and_then(|g| g.clone());
        // Locking the app pauses (never permanently cancels) an active reclaim job.
        self.interrupt_reclaim_pause();
        if let Some(ref jid) = active_reclaim_id {
            let _ = crate::reclaimer::checkpoint_interrupted_job(&self.db, jid, false);
        }
        self.sync_manager.stop().await;
        if let Ok(cur_settings) = self.db.get_settings() {
            crate::config::BootPrefs::from_settings(&cur_settings)
                .save_encrypted(&self.paths.boot_prefs_path, &self.vault);
        }
        self.db.seal_in_memory(&self.vault)?;
        self.session_clients.lock().await.clear();
        self.photo_details_cache.lock().await.clear();
        self.media_stream_cache.lock().await.clear();
        self.ephemeral_thumbs.lock().await.clear();
        self.ephemeral_video_durations.lock().await.clear();
        *self.quota_details_cache.lock().await = None;
        if let Ok(mut guard) = self.queue_state.lock() {
            *guard = UploadQueueSnapshot::default();
        }
        let status = self.vault.lock()?;
        self.emit(
            "vault:status_changed",
            serde_json::to_value(&status).unwrap_or_default(),
        );
        Ok(status)
    }

    /// Resets the encryption vault key:
    /// - When **unlocked** (key rotation from Settings): re-encrypts DB, `gotohp.config`, and
    ///   `secrets.fallback.json` under the fresh 256-bit DEK and clears local cache.
    /// - When **locked** (forgot password on Lock Screen): wipes unrecoverable encrypted local
    ///   stores (`zeroquota.db.enc`, `gotohp.config`, `secrets.fallback.json`, cache, reclaim staging)
    ///   so the app starts cleanly with a brand-new key.
    pub async fn reset_vault_and_cache(&self) -> Result<crate::vault::VaultStatus, String> {
        let was_locked = self.vault.is_locked();
        self.reclaim_stop.store(true, Ordering::Relaxed);
        self.sync_manager.stop().await;

        let gotohp_plain = if !was_locked && self.paths.gotohp_config_path.is_file() {
            std::fs::read(&self.paths.gotohp_config_path)
                .ok()
                .and_then(|raw| self.vault.decrypt_or_plain(&raw).ok())
        } else {
            None
        };
        let fallback_map = if !was_locked {
            self.secrets.snapshot_fallback_map()
        } else {
            None
        };

        let _ = self.clear_cache(Some("all"), None).await;
        self.session_clients.lock().await.clear();
        self.photo_details_cache.lock().await.clear();
        self.media_stream_cache.lock().await.clear();
        self.ephemeral_thumbs.lock().await.clear();
        self.ephemeral_video_durations.lock().await.clear();
        *self.quota_details_cache.lock().await = None;

        if was_locked {
            let _ = std::fs::remove_file(&self.paths.gotohp_config_path);
            self.secrets.clear_fallback_file();
            if self.paths.reclaim_staging_dir.is_dir() {
                if let Ok(entries) = std::fs::read_dir(&self.paths.reclaim_staging_dir) {
                    for entry in entries.flatten() {
                        let p = entry.path();
                        if p.is_dir() {
                            let _ = std::fs::remove_dir_all(&p);
                        } else {
                            let _ = std::fs::remove_file(&p);
                        }
                    }
                }
            }
            if let Ok(mut guard) = self.queue_state.lock() {
                *guard = UploadQueueSnapshot::default();
            }
        }

        let status = self.vault.reset()?;
        self.db.reset_encrypted_store(&self.vault, was_locked)?;

        if let Some(mut plain) = gotohp_plain {
            if let Ok(enc) = self.vault.encrypt_bytes(&plain) {
                let tmp = self.paths.gotohp_config_path.with_extension("config.enc.tmp");
                if std::fs::write(&tmp, enc).is_ok() {
                    let _ = std::fs::rename(&tmp, &self.paths.gotohp_config_path);
                }
            }
            plain.fill(0);
        }
        if let Some(map) = fallback_map {
            let _ = self.secrets.restore_fallback_map(&map);
        }
        if let Ok(cur_settings) = self.db.get_settings() {
            crate::config::BootPrefs::from_settings(&cur_settings)
                .save_encrypted(&self.paths.boot_prefs_path, &self.vault);
        }
        self.emit(
            "vault:status_changed",
            serde_json::to_value(&status).unwrap_or_default(),
        );
        Ok(status)
    }

    /// Enables dual-factor (User Password + OS Keyring) vault protection, re-encrypts
    /// pre-unlock boot preferences under the rotated device secret, and ensures all local
    /// cache & metadata files are encrypted.
    pub fn enable_vault_password(
        self: &Arc<Self>,
        password: &str,
    ) -> Result<crate::vault::VaultStatus, String> {
        let status = self.vault.enable_password(password)?;
        if let Ok(cur_settings) = self.db.get_settings() {
            crate::config::BootPrefs::from_settings(&cur_settings)
                .save_encrypted(&self.paths.boot_prefs_path, &self.vault);
        }
        let _ = self.flush_db_if_dirty(true);
        let _ = self.prepare_vault_migration_if_needed();
        let st_bg = self.clone();
        self.spawn_bg(async move {
            let _ = tokio::task::spawn_blocking(move || st_bg.migrate_all_local_data_to_encrypted()).await;
        });
        self.emit(
            "vault:status_changed",
            serde_json::to_value(&status).unwrap_or_default(),
        );
        Ok(status)
    }

    /// Rotates the dual-factor vault password + OS Keyring device secret and re-encrypts boot prefs.
    pub fn change_vault_password(
        self: &Arc<Self>,
        current_password: &str,
        new_password: &str,
    ) -> Result<crate::vault::VaultStatus, String> {
        let status = self.vault.change_password(current_password, new_password)?;
        if let Ok(cur_settings) = self.db.get_settings() {
            crate::config::BootPrefs::from_settings(&cur_settings)
                .save_encrypted(&self.paths.boot_prefs_path, &self.vault);
        }
        self.emit(
            "vault:status_changed",
            serde_json::to_value(&status).unwrap_or_default(),
        );
        Ok(status)
    }

    /// Disables password lock (returns to OS Keyring basic encryption) and re-encrypts boot prefs.
    pub fn disable_vault_password(
        self: &Arc<Self>,
        current_password: &str,
    ) -> Result<crate::vault::VaultStatus, String> {
        let status = self.vault.disable_password(current_password)?;
        if let Ok(cur_settings) = self.db.get_settings() {
            crate::config::BootPrefs::from_settings(&cur_settings)
                .save_encrypted(&self.paths.boot_prefs_path, &self.vault);
        }
        self.emit(
            "vault:status_changed",
            serde_json::to_value(&status).unwrap_or_default(),
        );
        Ok(status)
    }

    fn vault_transition_path(&self) -> PathBuf {
        self.paths.data_dir.join("vault_transition.json")
    }

    fn read_vault_transition(&self) -> Option<VaultTransitionJournal> {
        let raw = std::fs::read_to_string(self.vault_transition_path()).ok()?;
        serde_json::from_str(&raw).ok()
    }

    fn write_vault_transition(&self, target: &str) -> Result<(), String> {
        let path = self.vault_transition_path();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let j = VaultTransitionJournal {
            target: target.to_string(),
            started_at_ms: Database::now_ms(),
        };
        let body = serde_json::to_string_pretty(&j).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })
    }

    fn clear_vault_transition(&self) {
        let _ = std::fs::remove_file(self.vault_transition_path());
    }

    pub fn get_vault_migration_status(&self) -> VaultMigrationStatus {
        self.vault_migration
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    fn update_vault_migration_status(&self, next: VaultMigrationStatus) {
        if let Ok(mut guard) = self.vault_migration.lock() {
            *guard = next.clone();
        }
        self.emit(
            "vault:migration_progress",
            serde_json::to_value(&next).unwrap_or(json!({})),
        );
    }

    fn is_plaintext_nonempty_file(path: &Path) -> Option<u64> {
        let meta = std::fs::metadata(path).ok()?;
        if !meta.is_file() || meta.len() == 0 {
            return None;
        }
        let mut hdr = [0u8; 6];
        let mut f = std::fs::File::open(path).ok()?;
        let n = f.read(&mut hdr).ok()?;
        if n >= 6 && crate::vault::DataVault::is_encrypted_blob(&hdr[..n]) {
            return None;
        }
        Some(meta.len())
    }

    fn is_encrypted_nonempty_file(path: &Path) -> Option<u64> {
        let meta = std::fs::metadata(path).ok()?;
        if !meta.is_file() || meta.len() < 6 {
            return None;
        }
        let mut hdr = [0u8; 6];
        let mut f = std::fs::File::open(path).ok()?;
        let n = f.read(&mut hdr).ok()?;
        if n >= 6 && crate::vault::DataVault::is_encrypted_blob(&hdr[..n]) {
            Some(meta.len())
        } else {
            None
        }
    }

    fn collect_candidate_cache_files(&self) -> Vec<(PathBuf, u64)> {
        const MAX_MIGRATE_BYTES: u64 = 200 * 1024 * 1024;
        let root = self.active_cache_dir();
        let mut candidate_dirs: Vec<PathBuf> = Vec::new();
        for sub in ["thumbs", "media", "metadata"] {
            candidate_dirs.extend(collect_cache_bucket_dirs(&root, sub));
        }
        let old_thumb_cache = self.paths.data_dir.join("thumb_cache");
        if old_thumb_cache.is_dir() {
            candidate_dirs.push(old_thumb_cache);
        }

        let mut candidates: Vec<(PathBuf, u64)> = Vec::new();
        for dir in candidate_dirs {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|s| s.to_str()) == Some("tmp") {
                    continue;
                }
                if path.file_name().and_then(|s| s.to_str()) == Some("account.json") {
                    continue;
                }
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_MIGRATE_BYTES {
                    continue;
                }
                candidates.push((path, meta.len()));
            }
        }
        candidates
    }

    fn collect_plaintext_cache_files(&self) -> Vec<(PathBuf, u64)> {
        let candidates = self.collect_candidate_cache_files();
        use rayon::prelude::*;
        candidates
            .into_par_iter()
            .filter(|(path, _)| Self::is_plaintext_nonempty_file(path).is_some())
            .collect()
    }

    fn collect_encrypted_cache_files(&self) -> Vec<(PathBuf, u64)> {
        let candidates = self.collect_candidate_cache_files();
        use rayon::prelude::*;
        candidates
            .into_par_iter()
            .filter(|(path, _)| Self::is_encrypted_nonempty_file(path).is_some())
            .collect()
    }

    /// Fast synchronous pre-flight check (6-byte header peeks) that marks `vault_migration.active = true`
    /// BEFORE the frontend renders its first frame whenever a crash-resumed transition (encrypt/decrypt)
    /// or legacy plaintext encryption upgrade needs to run.
    pub fn prepare_vault_migration_if_needed(&self) -> bool {
        if self.vault.is_locked() {
            return false;
        }
        let transition = self.read_vault_transition();
        if let Some(ref tr) = transition {
            if tr.target == "decrypt" {
                if self.vault.is_disabled() {
                    self.clear_vault_transition();
                    return false;
                }
                let enc_db = self.paths.db_path.with_extension("db.enc");
                let db_bytes = Self::is_encrypted_nonempty_file(&enc_db);
                let secrets_bytes = Self::is_encrypted_nonempty_file(&self.paths.fallback_secrets_path);
                let gotohp_bytes = Self::is_encrypted_nonempty_file(&self.paths.gotohp_config_path);
                let boot_bytes = Self::is_encrypted_nonempty_file(&self.paths.boot_prefs_path);
                let cache_files = self.collect_encrypted_cache_files();
                let extra_files = usize::from(db_bytes.is_some())
                    + usize::from(secrets_bytes.is_some())
                    + usize::from(gotohp_bytes.is_some())
                    + usize::from(boot_bytes.is_some());
                let total_files = (extra_files + cache_files.len()).max(1);
                let total_bytes: u64 = db_bytes.unwrap_or(0)
                    + secrets_bytes.unwrap_or(0)
                    + gotohp_bytes.unwrap_or(0)
                    + boot_bytes.unwrap_or(0)
                    + cache_files.iter().map(|(_, sz)| *sz).sum::<u64>();

                self.update_vault_migration_status(VaultMigrationStatus {
                    active: true,
                    direction: "decrypt".to_string(),
                    phase: "decrypting".to_string(),
                    processed_files: 0,
                    total_files,
                    processed_bytes: 0,
                    total_bytes,
                    percent: 0,
                });
                return true;
            }
        }

        if self.vault.is_disabled() {
            if transition.is_some() {
                self.clear_vault_transition();
            }
            return false;
        }

        let db_plain_bytes = if self.paths.db_path.is_file() {
            std::fs::metadata(&self.paths.db_path).ok().map(|m| m.len()).filter(|&l| l > 0)
        } else {
            None
        };
        let secrets_bytes = Self::is_plaintext_nonempty_file(&self.paths.fallback_secrets_path);
        let gotohp_bytes = Self::is_plaintext_nonempty_file(&self.paths.gotohp_config_path);
        let boot_bytes = Self::is_plaintext_nonempty_file(&self.paths.boot_prefs_path);
        let cache_files = self.collect_plaintext_cache_files();

        let extra_files = usize::from(db_plain_bytes.is_some())
            + usize::from(secrets_bytes.is_some())
            + usize::from(gotohp_bytes.is_some())
            + usize::from(boot_bytes.is_some());
        let total_files = extra_files + cache_files.len();
        if total_files == 0 && !matches!(transition.as_ref().map(|t| t.target.as_str()), Some("encrypt")) {
            return false;
        }
        let total_bytes: u64 = db_plain_bytes.unwrap_or(0)
            + secrets_bytes.unwrap_or(0)
            + gotohp_bytes.unwrap_or(0)
            + boot_bytes.unwrap_or(0)
            + cache_files.iter().map(|(_, sz)| *sz).sum::<u64>();

        self.update_vault_migration_status(VaultMigrationStatus {
            active: true,
            direction: "encrypt".to_string(),
            phase: "encrypting".to_string(),
            processed_files: 0,
            total_files: total_files.max(1),
            processed_bytes: 0,
            total_bytes,
            percent: 0,
        });
        true
    }

    /// Resumes any interrupted encryption/decryption transition persisted in `vault_transition.json`,
    /// or migrates any remaining legacy plaintext files when encryption is enabled.
    pub fn run_pending_vault_transition_or_migration(&self) -> usize {
        if self.vault.is_locked() {
            return 0;
        }
        if let Some(tr) = self.read_vault_transition() {
            if tr.target == "decrypt" {
                if self.vault.is_disabled() {
                    self.clear_vault_transition();
                    return 0;
                }
                return self.decrypt_all_local_data_and_finalize_disable();
            }
        }
        if self.vault.is_disabled() {
            self.clear_vault_transition();
            return 0;
        }
        self.migrate_all_local_data_to_encrypted()
    }

    /// Starts crash-safe decryption of all local data and disables encryption once complete.
    /// If password lock is enabled, `current_password` MUST match before transition begins.
    /// `vault.json` stays encrypted until 100% of files are decrypted so an interrupted run
    /// still asks for the password on restart before resuming decryption.
    pub fn start_disable_encryption(
        self: &Arc<Self>,
        current_password: Option<&str>,
    ) -> Result<crate::vault::VaultStatus, String> {
        if self.vault.is_locked() {
            return Err("Vault is locked".to_string());
        }
        if self.vault.is_disabled() {
            return Ok(self.vault.status());
        }
        if self.vault.status().has_password {
            let pw = current_password
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Current password is required to disable encryption".to_string())?;
            self.vault.verify_password(pw)?;
        }
        self.write_vault_transition("decrypt")?;
        let _ = self.prepare_vault_migration_if_needed();

        let st_bg = self.clone();
        self.spawn_bg(async move {
            let _ = tokio::task::spawn_blocking(move || {
                st_bg.decrypt_all_local_data_and_finalize_disable()
            })
            .await;
        });
        Ok(self.vault.status())
    }

    /// Re-enables OS Keyring encryption from disabled mode, persisting a crash-safe transition
    /// journal and encrypting all local database, config, credentials, and cache files with live UI progress.
    pub fn start_enable_encryption(self: &Arc<Self>) -> Result<crate::vault::VaultStatus, String> {
        if !self.vault.is_disabled() {
            return Ok(self.vault.status());
        }
        let status = self.vault.enable_encryption()?;
        self.write_vault_transition("encrypt")?;
        let _ = self.prepare_vault_migration_if_needed();
        self.emit(
            "vault:status_changed",
            serde_json::to_value(&status).unwrap_or(json!({})),
        );

        let st_bg = self.clone();
        self.spawn_bg(async move {
            let _ = tokio::task::spawn_blocking(move || st_bg.migrate_all_local_data_to_encrypted())
                .await;
        });
        Ok(status)
    }

    /// Decrypts every encrypted (`ZQENC1`) local file atomically while streaming live progress,
    /// then switches `vault.json` to `mode = "disabled"` and clears `vault_transition.json`.
    pub fn decrypt_all_local_data_and_finalize_disable(&self) -> usize {
        if self.vault.is_locked() {
            return 0;
        }
        if self.vault.is_disabled() {
            self.clear_vault_transition();
            return 0;
        }
        let _ = self.write_vault_transition("decrypt");

        let enc_db = self.paths.db_path.with_extension("db.enc");
        let db_bytes = Self::is_encrypted_nonempty_file(&enc_db);
        let secrets_bytes = Self::is_encrypted_nonempty_file(&self.paths.fallback_secrets_path);
        let gotohp_bytes = Self::is_encrypted_nonempty_file(&self.paths.gotohp_config_path);
        let boot_bytes = Self::is_encrypted_nonempty_file(&self.paths.boot_prefs_path);
        let cache_files = self.collect_encrypted_cache_files();

        let extra_files = usize::from(db_bytes.is_some())
            + usize::from(secrets_bytes.is_some())
            + usize::from(gotohp_bytes.is_some())
            + usize::from(boot_bytes.is_some());
        let total_files = (extra_files + cache_files.len()).max(1);
        let total_bytes: u64 = db_bytes.unwrap_or(0)
            + secrets_bytes.unwrap_or(0)
            + gotohp_bytes.unwrap_or(0)
            + boot_bytes.unwrap_or(0)
            + cache_files.iter().map(|(_, sz)| *sz).sum::<u64>();

        self.update_vault_migration_status(VaultMigrationStatus {
            active: true,
            direction: "decrypt".to_string(),
            phase: "decrypting".to_string(),
            processed_files: 0,
            total_files,
            processed_bytes: 0,
            total_bytes,
            percent: 0,
        });

        let processed_files = AtomicUsize::new(0);
        let processed_bytes = AtomicU64::new(0);
        let last_emit_ms = AtomicU64::new(0);

        let emit_now = |force: bool| {
            let now = Database::now_ms().max(0) as u64;
            let prev = last_emit_ms.load(Ordering::Relaxed);
            if !force && now.saturating_sub(prev) < 60 {
                return;
            }
            last_emit_ms.store(now, Ordering::Relaxed);
            let pf = processed_files.load(Ordering::Relaxed).min(total_files);
            let pb = processed_bytes.load(Ordering::Relaxed).min(total_bytes);
            let pct = pb
                .saturating_mul(100)
                .checked_div(total_bytes)
                .or_else(|| (pf.saturating_mul(100) as u64).checked_div(total_files as u64))
                .map(|v| v.min(99) as u8)
                .unwrap_or(99);
            self.update_vault_migration_status(VaultMigrationStatus {
                active: true,
                direction: "decrypt".to_string(),
                phase: "decrypting".to_string(),
                processed_files: pf,
                total_files,
                processed_bytes: pb,
                total_bytes,
                percent: pct,
            });
        };

        let mut decrypted = 0usize;

        // 1. Decrypt all cache files (thumbnails, full photos/videos, metadata) in parallel
        use rayon::prelude::*;
        let vault = &self.vault;
        let cache_dec: usize = cache_files
            .par_iter()
            .filter_map(|(path, sz)| {
                let res = std::fs::read(path).ok().and_then(|raw| {
                    if !crate::vault::DataVault::is_encrypted_blob(&raw) {
                        return None;
                    }
                    let plain = vault.decrypt_or_plain(&raw).ok()?;
                    let fname = path.file_name()?.to_string_lossy();
                    let tmp = path.with_file_name(format!("{fname}.dec.tmp"));
                    if std::fs::write(&tmp, plain).is_ok() && std::fs::rename(&tmp, path).is_ok() {
                        Some(1usize)
                    } else {
                        let _ = std::fs::remove_file(&tmp);
                        None
                    }
                });
                processed_files.fetch_add(1, Ordering::Relaxed);
                processed_bytes.fetch_add(*sz, Ordering::Relaxed);
                emit_now(false);
                res
            })
            .sum();
        decrypted += cache_dec;

        // 2. Decrypt gotohp.config atomically
        if let Some(sz) = gotohp_bytes {
            if let Ok(raw) = std::fs::read(&self.paths.gotohp_config_path) {
                if let Ok(plain) = self.vault.decrypt_or_plain(&raw) {
                    let tmp = self.paths.gotohp_config_path.with_extension("config.dec.tmp");
                    if std::fs::write(&tmp, plain).is_ok()
                        && std::fs::rename(&tmp, &self.paths.gotohp_config_path).is_ok()
                    {
                        decrypted += 1;
                    } else {
                        let _ = std::fs::remove_file(&tmp);
                    }
                }
            }
            processed_files.fetch_add(1, Ordering::Relaxed);
            processed_bytes.fetch_add(sz, Ordering::Relaxed);
            emit_now(false);
        }

        // 3. Decrypt secrets.fallback.json atomically
        if let Some(sz) = secrets_bytes {
            if let Ok(raw) = std::fs::read(&self.paths.fallback_secrets_path) {
                if let Ok(plain) = self.vault.decrypt_or_plain(&raw) {
                    let tmp = self.paths.fallback_secrets_path.with_extension("json.dec.tmp");
                    if std::fs::write(&tmp, plain).is_ok()
                        && std::fs::rename(&tmp, &self.paths.fallback_secrets_path).is_ok()
                    {
                        decrypted += 1;
                    } else {
                        let _ = std::fs::remove_file(&tmp);
                    }
                }
            }
            processed_files.fetch_add(1, Ordering::Relaxed);
            processed_bytes.fetch_add(sz, Ordering::Relaxed);
            emit_now(false);
        }

        // 4. Decrypt boot_prefs.json atomically
        if let Some(sz) = boot_bytes {
            if let Ok(raw) = std::fs::read(&self.paths.boot_prefs_path) {
                if let Ok(plain) = self.vault.decrypt_boot_prefs_or_plain(&raw) {
                    let tmp = self.paths.boot_prefs_path.with_extension("json.dec.tmp");
                    if std::fs::write(&tmp, plain).is_ok()
                        && std::fs::rename(&tmp, &self.paths.boot_prefs_path).is_ok()
                    {
                        decrypted += 1;
                    } else {
                        let _ = std::fs::remove_file(&tmp);
                    }
                }
            }
            processed_files.fetch_add(1, Ordering::Relaxed);
            processed_bytes.fetch_add(sz, Ordering::Relaxed);
            emit_now(false);
        }

        // 5. Export live SQLite database to plaintext `zeroquota.db` & remove `zeroquota.db.enc`
        if let Some(sz) = db_bytes {
            if self.db.export_to_plaintext_and_remove_enc().is_ok() {
                decrypted += 1;
            }
            processed_files.fetch_add(1, Ordering::Relaxed);
            processed_bytes.fetch_add(sz, Ordering::Relaxed);
            emit_now(true);
        } else {
            let _ = self.db.export_to_plaintext_and_remove_enc();
        }

        // 6. ONLY AFTER 100% of files are decrypted, flip vault.json to "disabled" & clear journal
        if let Ok(next_status) = self.vault.finalize_disable_encryption() {
            self.clear_vault_transition();
            self.emit(
                "vault:status_changed",
                serde_json::to_value(&next_status).unwrap_or(json!({})),
            );
        }

        self.update_vault_migration_status(VaultMigrationStatus {
            active: false,
            direction: "decrypt".to_string(),
            phase: "done".to_string(),
            processed_files: total_files,
            total_files,
            processed_bytes: total_bytes,
            total_bytes,
            percent: 100,
        });
        decrypted
    }

    /// Encrypts any remaining legacy plaintext local data (`zeroquota.db`, `boot_prefs.json`,
    /// `secrets.fallback.json`, `gotohp.config`, and all unified cache files across accounts + legacy root),
    /// persisting a crash-safe transition journal and streaming live `vault:migration_progress` events.
    pub fn migrate_all_local_data_to_encrypted(&self) -> usize {
        if self.vault.is_locked() || self.vault.is_disabled() {
            return 0;
        }
        let had_encrypt_journal = matches!(
            self.read_vault_transition().as_ref().map(|t| t.target.as_str()),
            Some("encrypt")
        );
        let db_plain_bytes = if self.paths.db_path.is_file() {
            std::fs::metadata(&self.paths.db_path).ok().map(|m| m.len()).filter(|&l| l > 0)
        } else {
            None
        };
        let secrets_bytes = Self::is_plaintext_nonempty_file(&self.paths.fallback_secrets_path);
        let gotohp_bytes = Self::is_plaintext_nonempty_file(&self.paths.gotohp_config_path);
        let boot_bytes = Self::is_plaintext_nonempty_file(&self.paths.boot_prefs_path);
        let cache_files = self.collect_plaintext_cache_files();

        let extra_files = usize::from(db_plain_bytes.is_some())
            + usize::from(secrets_bytes.is_some())
            + usize::from(gotohp_bytes.is_some())
            + usize::from(boot_bytes.is_some());
        let total_files = extra_files + cache_files.len();
        if total_files == 0 {
            if had_encrypt_journal {
                let _ = self.flush_db_if_dirty(true);
                self.clear_vault_transition();
            } else {
                let _ = self.flush_db_if_dirty(false);
            }
            let was_active = self.get_vault_migration_status().active;
            if was_active || had_encrypt_journal {
                self.update_vault_migration_status(VaultMigrationStatus {
                    active: false,
                    direction: "encrypt".to_string(),
                    phase: "done".to_string(),
                    processed_files: 0,
                    total_files: 0,
                    processed_bytes: 0,
                    total_bytes: 0,
                    percent: 100,
                });
            }
            return 0;
        }

        let _ = self.write_vault_transition("encrypt");
        let total_bytes: u64 = db_plain_bytes.unwrap_or(0)
            + secrets_bytes.unwrap_or(0)
            + gotohp_bytes.unwrap_or(0)
            + boot_bytes.unwrap_or(0)
            + cache_files.iter().map(|(_, sz)| *sz).sum::<u64>();

        self.update_vault_migration_status(VaultMigrationStatus {
            active: true,
            direction: "encrypt".to_string(),
            phase: "encrypting".to_string(),
            processed_files: 0,
            total_files,
            processed_bytes: 0,
            total_bytes,
            percent: 0,
        });

        let processed_files = AtomicUsize::new(0);
        let processed_bytes = AtomicU64::new(0);
        let last_emit_ms = AtomicU64::new(0);

        let emit_now = |force: bool| {
            let now = Database::now_ms().max(0) as u64;
            let prev = last_emit_ms.load(Ordering::Relaxed);
            if !force && now.saturating_sub(prev) < 60 {
                return;
            }
            last_emit_ms.store(now, Ordering::Relaxed);
            let pf = processed_files.load(Ordering::Relaxed).min(total_files);
            let pb = processed_bytes.load(Ordering::Relaxed).min(total_bytes);
            let pct = pb
                .saturating_mul(100)
                .checked_div(total_bytes)
                .or_else(|| (pf.saturating_mul(100) as u64).checked_div(total_files as u64))
                .map(|v| v.min(99) as u8)
                .unwrap_or(99);
            self.update_vault_migration_status(VaultMigrationStatus {
                active: true,
                direction: "encrypt".to_string(),
                phase: "encrypting".to_string(),
                processed_files: pf,
                total_files,
                processed_bytes: pb,
                total_bytes,
                percent: pct,
            });
        };

        let mut migrated = 0usize;
        if let Some(sz) = db_plain_bytes {
            if self.flush_db_if_dirty(true).unwrap_or(false) {
                migrated += 1;
            }
            processed_files.fetch_add(1, Ordering::Relaxed);
            processed_bytes.fetch_add(sz, Ordering::Relaxed);
            emit_now(false);
        } else {
            let _ = self.flush_db_if_dirty(false);
        }
        if let Some(sz) = boot_bytes {
            if let Ok(cur_settings) = self.db.get_settings() {
                crate::config::BootPrefs::from_settings(&cur_settings)
                    .save_encrypted(&self.paths.boot_prefs_path, &self.vault);
                migrated += 1;
            }
            processed_files.fetch_add(1, Ordering::Relaxed);
            processed_bytes.fetch_add(sz, Ordering::Relaxed);
            emit_now(false);
        }
        if let Some(sz) = secrets_bytes {
            if self.secrets.migrate_fallback_to_encrypted() {
                migrated += 1;
            }
            processed_files.fetch_add(1, Ordering::Relaxed);
            processed_bytes.fetch_add(sz, Ordering::Relaxed);
            emit_now(false);
        }
        if let Some(sz) = gotohp_bytes {
            if crate::uploader::migrate_gotohp_config_to_encrypted(
                &self.paths.gotohp_config_path,
                &self.vault,
            )
            .unwrap_or(false)
            {
                migrated += 1;
            }
            processed_files.fetch_add(1, Ordering::Relaxed);
            processed_bytes.fetch_add(sz, Ordering::Relaxed);
            emit_now(false);
        }

        use rayon::prelude::*;
        let vault = &self.vault;
        let cache_migrated: usize = cache_files
            .par_iter()
            .filter_map(|(path, sz)| {
                let raw = std::fs::read(path).ok();
                let res = raw.and_then(|bytes| {
                    if crate::vault::DataVault::is_encrypted_blob(&bytes) {
                        return None;
                    }
                    let enc = vault.encrypt_bytes(&bytes).ok()?;
                    let fname = path.file_name()?.to_string_lossy();
                    let tmp = path.with_file_name(format!("{fname}.enc.tmp"));
                    if std::fs::write(&tmp, enc).is_ok() && std::fs::rename(&tmp, path).is_ok() {
                        Some(1usize)
                    } else {
                        let _ = std::fs::remove_file(&tmp);
                        None
                    }
                });
                processed_files.fetch_add(1, Ordering::Relaxed);
                processed_bytes.fetch_add(*sz, Ordering::Relaxed);
                emit_now(false);
                res
            })
            .sum();
        migrated += cache_migrated;

        self.clear_vault_transition();
        self.update_vault_migration_status(VaultMigrationStatus {
            active: false,
            direction: "encrypt".to_string(),
            phase: "done".to_string(),
            processed_files: total_files,
            total_files,
            processed_bytes: total_bytes,
            total_bytes,
            percent: 100,
        });
        migrated
    }

    /// Walks all per-account and legacy/shared cache directories (including older `thumb_cache`)
    /// and transparently encrypts any plaintext files in place in parallel.
    pub fn migrate_plaintext_cache_to_encrypted(&self) -> usize {
        if self.vault.is_locked() {
            return 0;
        }
        let files = self.collect_plaintext_cache_files();
        use rayon::prelude::*;
        let vault = &self.vault;
        files
            .par_iter()
            .filter_map(|(path, _)| {
                let raw = std::fs::read(path).ok()?;
                if crate::vault::DataVault::is_encrypted_blob(&raw) {
                    return None;
                }
                let enc = vault.encrypt_bytes(&raw).ok()?;
                let fname = path.file_name()?.to_string_lossy();
                let tmp = path.with_file_name(format!("{fname}.enc.tmp"));
                if std::fs::write(&tmp, enc).is_ok() && std::fs::rename(&tmp, path).is_ok() {
                    Some(1usize)
                } else {
                    let _ = std::fs::remove_file(&tmp);
                    None
                }
            })
            .sum()
    }

    pub async fn ephemeral_thumb_url(&self, media_key: &str) -> Option<String> {
        self.ephemeral_thumbs
            .lock()
            .await
            .get(media_key)
            .map(|(_, url)| url.clone())
    }

    pub async fn enrich_cloud_media_items(
        &self,
        email: &str,
        items: &mut [crate::rpc::types::MediaItem],
    ) {
        self.enrich_cloud_media_items_with_progress(email, items, false, None)
            .await;
    }

    pub async fn enrich_cloud_media_items_with_progress(
        &self,
        email: &str,
        items: &mut [crate::rpc::types::MediaItem],
        locked_context: bool,
        pages_done: Option<usize>,
    ) {
        use futures_util::stream::{self, StreamExt};
        if items.is_empty() {
            return;
        }
        let keys: Vec<String> = items
            .iter()
            .map(|it| it.media_key.clone())
            .filter(|k| !k.is_empty())
            .collect();
        let total = keys.len();
        let chunks: Vec<Vec<String>> = keys.chunks(100).map(|c| c.to_vec()).collect();
        let mut info_map: HashMap<String, crate::rpc::types::BulkMediaInfo> = HashMap::new();
        let mut enriched_done = 0usize;

        // Fast-path probe for Locked Folder: Google often omits EWgK9e metadata for Locked Folder keys.
        // Test the first batch of 100 before fanning out across dozens of batches so 3,000+ item syncs
        // don't waste 30+ empty RPC round-trips.
        let remaining_chunks: Vec<Vec<String>> = if locked_context && chunks.len() > 1 {
            let mut iter = chunks.into_iter();
            if let Some(first) = iter.next() {
                let len = first.len();
                let r1 = first.clone();
                let mut res = self
                    .rpc_with_refresh(email, move |rpc| {
                        let k = r1.clone();
                        async move { rpc.get_batch_media_info_locked(&k).await }
                    })
                    .await
                    .unwrap_or_default();
                if res.is_empty() {
                    let r2 = first.clone();
                    res = self
                        .rpc_with_refresh(email, move |rpc| {
                            let k = r2.clone();
                            async move { rpc.get_batch_media_info(&k).await }
                        })
                        .await
                        .unwrap_or_default();
                }
                enriched_done = len.min(total);
                let got_any = !res.is_empty();
                for info in res {
                    info_map.insert(info.media_key.clone(), info);
                }
                if let Some(pages) = pages_done {
                    self.emit(
                        "locked:sync_progress",
                        json!({
                            "phase": "enriching",
                            "pages": pages,
                            "items": total,
                            "enriched": if got_any { enriched_done } else { total },
                            "total": total,
                        }),
                    );
                }
                if !got_any {
                    Vec::new()
                } else {
                    iter.collect()
                }
            } else {
                Vec::new()
            }
        } else {
            chunks
        };

        let mut futs = stream::iter(remaining_chunks)
            .map(|req| async move {
                let len = req.len();
                let mut res = if locked_context {
                    let r1 = req.clone();
                    self.rpc_with_refresh(email, move |rpc| {
                        let k = r1.clone();
                        async move { rpc.get_batch_media_info_locked(&k).await }
                    })
                    .await
                    .unwrap_or_default()
                } else {
                    Vec::new()
                };
                if res.is_empty() {
                    let r2 = req.clone();
                    res = self
                        .rpc_with_refresh(email, move |rpc| {
                            let k = r2.clone();
                            async move { rpc.get_batch_media_info(&k).await }
                        })
                        .await
                        .unwrap_or_default();
                }
                (len, res)
            })
            .buffer_unordered(4);

        while let Some((chunk_len, infos)) = futs.next().await {
            enriched_done = (enriched_done + chunk_len).min(total);
            for info in infos {
                info_map.insert(info.media_key.clone(), info);
            }
            if let Some(pages) = pages_done {
                self.emit(
                    "locked:sync_progress",
                    json!({
                        "phase": "enriching",
                        "pages": pages,
                        "items": total,
                        "enriched": enriched_done,
                        "total": total,
                    }),
                );
            }
        }

        for it in items.iter_mut() {
            if let Some(info) = info_map.remove(&it.media_key) {
                if it.file_name.is_none() {
                    it.file_name = info.file_name.filter(|s| !s.trim().is_empty());
                }
                if it.description_full.is_none() {
                    it.description_full = info.description_full.filter(|s| !s.trim().is_empty());
                }
                if it.size.is_none() {
                    it.size = info.size;
                }
                if it.takes_up_space.is_none() {
                    it.takes_up_space = info.takes_up_space;
                }
                if it.space_taken.is_none() {
                    it.space_taken = info.space_taken;
                }
                if it.is_original_quality.is_none() {
                    it.is_original_quality = info.is_original_quality;
                }
                if it.timezone_offset.is_none() {
                    it.timezone_offset = info.timezone_offset;
                }
                if it.timestamp.is_none() {
                    it.timestamp = info.timestamp.or(info.creation_timestamp);
                }
            }
        }
    }

    fn locked_folder_cache_path(&self, email: &str) -> PathBuf {
        self.metadata_cache_dir_for(email).join("locked_folder_all.json")
    }

    fn trash_cache_path(&self, email: &str) -> PathBuf {
        self.metadata_cache_dir_for(email).join("trash_all.json")
    }

    async fn save_trash_snapshot(&self, email: &str, snap: &TrashCacheSnapshot) {
        let meta_dir = self.metadata_cache_dir_for(email);
        let _ = tokio::fs::create_dir_all(&meta_dir).await;
        self.ensure_account_cache_tag(email);
        if let Ok(payload) = serde_json::to_vec(snap) {
            if let Ok(enc) = self.vault.encrypt_bytes(&payload) {
                let path = self.trash_cache_path(email);
                let tmp = path.with_extension("json.tmp");
                if tokio::fs::write(&tmp, enc).await.is_ok()
                    && tokio::fs::rename(&tmp, &path).await.is_ok()
                {
                    self.note_cache_write();
                } else {
                    let _ = tokio::fs::remove_file(&tmp).await;
                }
            }
        }
        let has_more = snap
            .next_page_id
            .as_deref()
            .is_some_and(|s| !s.is_empty());
        self.update_sidebar_trash_badge(email, snap.total_count, has_more)
            .await;
    }

    /// Reads the encrypted per-account Trash snapshot from disk (instant, works offline)
    /// and hydrates `ephemeral_thumbs` so thumbnails & downloads resolve immediately.
    pub async fn get_trash_cache(&self) -> Result<TrashCacheSnapshot, String> {
        let email = self.active_email()?;
        let path = self.trash_cache_path(&email);
        if let Ok(raw) = tokio::fs::read(&path).await {
            if let Ok(plain) = self.vault.decrypt_or_plain(&raw) {
                if let Ok(mut snap) = serde_json::from_slice::<TrashCacheSnapshot>(&plain) {
                    snap.total_count = snap.items.len();
                    snap.from_cache = true;
                    self.register_ephemeral_thumbs(&email, &snap.items).await;
                    return Ok(snap);
                }
            }
        }
        Ok(TrashCacheSnapshot::default())
    }

    /// Fetches ALL pages of Trash + enriches metadata, persists encrypted `trash_all.json`,
    /// updates sidebar badge counts, and emits `trash:synced` (counts only).
    pub async fn sync_trash_full(&self) -> Result<TrashCacheSnapshot, String> {
        let email = self.active_email()?;
        let mut all_items: Vec<crate::rpc::types::MediaItem> = Vec::new();
        let mut seen_keys = std::collections::HashSet::<String>::new();
        let mut page_id: Option<String> = None;
        let mut visited = std::collections::HashSet::<String>::new();
        let mut remaining_next: Option<String> = None;

        for _ in 0..500 {
            if let Some(ref pid) = page_id {
                if !visited.insert(pid.clone()) {
                    break;
                }
            }
            let pid_req = page_id.clone();
            let page = self
                .rpc_with_refresh(&email, move |rpc| {
                    let p = pid_req.clone();
                    async move { rpc.get_trash_items(p.as_deref()).await }
                })
                .await?;
            for it in page.items {
                if !it.media_key.is_empty() && seen_keys.insert(it.media_key.clone()) {
                    all_items.push(it);
                }
            }
            page_id = page.next_page_id.filter(|s| !s.is_empty());
            if page_id.is_none() {
                remaining_next = None;
                break;
            }
            remaining_next = page_id.clone();
        }

        self.register_ephemeral_thumbs(&email, &all_items).await;
        self.enrich_cloud_media_items(&email, &mut all_items).await;
        let now = Database::now_ms();
        let total_count = all_items.len();
        let snap = TrashCacheSnapshot {
            items: all_items,
            total_count,
            next_page_id: remaining_next,
            synced_at_ms: now,
            from_cache: false,
        };
        self.save_trash_snapshot(&email, &snap).await;
        self.emit(
            "trash:synced",
            json!({
                "totalCount": snap.total_count,
                "hasMore": snap.next_page_id.is_some(),
                "syncedAtMs": snap.synced_at_ms,
            }),
        );
        Ok(snap)
    }

    fn sidebar_badge_cache_path(&self, email: &str) -> PathBuf {
        self.metadata_cache_dir_for(email).join("sidebar_badges.json")
    }

    async fn load_sidebar_badge_cache(&self, email: &str) -> Option<SidebarBadgeCounts> {
        let path = self.sidebar_badge_cache_path(email);
        let raw = tokio::fs::read(&path).await.ok()?;
        let plain = self.vault.decrypt_or_plain(&raw).ok()?;
        serde_json::from_slice::<SidebarBadgeCounts>(&plain).ok()
    }

    async fn save_sidebar_badge_cache(&self, email: &str, badges: &SidebarBadgeCounts) {
        let meta_dir = self.metadata_cache_dir_for(email);
        let _ = tokio::fs::create_dir_all(&meta_dir).await;
        self.ensure_account_cache_tag(email);
        if let Ok(payload) = serde_json::to_vec(badges) {
            if let Ok(enc) = self.vault.encrypt_bytes(&payload) {
                let path = self.sidebar_badge_cache_path(email);
                let tmp = path.with_extension("json.tmp");
                if tokio::fs::write(&tmp, enc).await.is_ok()
                    && tokio::fs::rename(&tmp, &path).await.is_ok()
                {
                    self.note_cache_write();
                } else {
                    let _ = tokio::fs::remove_file(&tmp).await;
                }
            }
        }
    }

    pub async fn update_sidebar_trash_badge(&self, email: &str, count: usize, has_more: bool) {
        let mut badges = self
            .load_sidebar_badge_cache(email)
            .await
            .unwrap_or_default();
        badges.trash_count = count;
        badges.trash_has_more = has_more;
        badges.trash_synced_at_ms = Database::now_ms();
        self.save_sidebar_badge_cache(email, &badges).await;
    }

    async fn update_sidebar_locked_badge(
        &self,
        email: &str,
        total_count: usize,
        has_more: bool,
        space_count: usize,
        space_bytes: i64,
        synced_at_ms: i64,
    ) {
        let mut badges = self
            .load_sidebar_badge_cache(email)
            .await
            .unwrap_or_default();
        badges.locked_count = total_count;
        badges.locked_has_more = has_more;
        badges.locked_space_count = space_count;
        badges.locked_space_bytes = space_bytes;
        badges.locked_synced_at_ms = synced_at_ms;
        self.save_sidebar_badge_cache(email, &badges).await;
    }

    /// Returns lightweight sidebar badge counts for Locked Folder & Trash.
    /// - `probe_remote = false`: instant (<2ms) read from per-account encrypted cache (with one-time
    ///   backfill from `locked_folder_all.json` if present on disk).
    /// - `probe_remote = true`: performs fast, non-enriching silent RPC probes (Trash page 1, and
    ///   Locked Folder page 1 only when no full Locked Folder snapshot exists on disk) without
    ///   triggering auth-required banners.
    pub async fn get_sidebar_badges(
        &self,
        probe_remote: bool,
    ) -> Result<SidebarBadgeCounts, String> {
        if self.vault.is_locked() {
            return Ok(SidebarBadgeCounts::default());
        }
        let email = self.active_email()?;
        let mut badges = self
            .load_sidebar_badge_cache(&email)
            .await
            .unwrap_or_default();
        let locked_cache_exists = self.locked_folder_cache_path(&email).exists();
        let trash_cache_exists = self.trash_cache_path(&email).exists();
        let mut dirty = false;

        // One-time instant backfill from existing full locked_folder_all.json snapshot on disk
        if locked_cache_exists && badges.locked_synced_at_ms == 0 {
            if let Ok(snap) = self.get_locked_folder_cache_unchecked().await {
                if snap.total_count > 0 || snap.synced_at_ms > 0 {
                    badges.locked_count = snap.total_count;
                    badges.locked_has_more = false;
                    badges.locked_space_count = snap.space_consuming_count;
                    badges.locked_space_bytes = snap.space_consuming_bytes;
                    badges.locked_synced_at_ms = snap.synced_at_ms.max(1);
                    dirty = true;
                }
            }
        }
        if trash_cache_exists && badges.trash_synced_at_ms == 0 {
            if let Ok(snap) = self.get_trash_cache().await {
                if snap.total_count > 0 || snap.synced_at_ms > 0 {
                    badges.trash_count = snap.total_count;
                    badges.trash_has_more = snap.next_page_id.is_some();
                    badges.trash_synced_at_ms = snap.synced_at_ms.max(1);
                    dirty = true;
                }
            }
        }

        if probe_remote {
            if let Ok(rpc) = self.rpc_client_for(&email) {
                let need_locked_probe = !locked_cache_exists;
                let need_trash_probe = !trash_cache_exists;
                let (trash_res, locked_res) = tokio::join!(
                    async {
                        if need_trash_probe {
                            Some(rpc.get_trash_items(None).await)
                        } else {
                            None
                        }
                    },
                    async {
                        if need_locked_probe {
                            Some(rpc.get_locked_folder_items(None).await)
                        } else {
                            None
                        }
                    }
                );
                let now = Database::now_ms();
                if let Some(Ok(tp)) = trash_res {
                    badges.trash_count = tp.items.len();
                    badges.trash_has_more =
                        tp.next_page_id.as_deref().is_some_and(|s| !s.is_empty());
                    badges.trash_synced_at_ms = now;
                    dirty = true;
                }
                if let Some(Ok(lp)) = locked_res {
                    badges.locked_count = lp.items.len();
                    badges.locked_has_more =
                        lp.next_page_id.as_deref().is_some_and(|s| !s.is_empty());
                    dirty = true;
                }
            }
        }

        if dirty {
            self.save_sidebar_badge_cache(&email, &badges).await;
        }
        Ok(badges)
    }

    /// Persistent per-account encrypted quota check cache (`dedup_key -> LockedQuotaCacheEntry`).
    /// Lives inside `<cache>/accounts/acc_<slug>/metadata/`, so clearing this account's cache
    /// resets it cleanly, while normal refreshes/unlocks preserve previously checked zero-quota items.
    fn locked_quota_map_path(&self, email: &str) -> PathBuf {
        self.metadata_cache_dir_for(email).join("locked_quota_map.json")
    }

    pub fn invalidate_locked_folder_cache(&self, email: &str) {
        let p = self.locked_folder_cache_path(email);
        let _ = std::fs::remove_file(p);
    }

    async fn load_locked_quota_map(&self, email: &str) -> HashMap<String, LockedQuotaCacheEntry> {
        let path = self.locked_quota_map_path(email);
        let Ok(raw) = tokio::fs::read(&path).await else {
            return HashMap::new();
        };
        let Ok(plain) = self.vault.decrypt_or_plain(&raw) else {
            return HashMap::new();
        };
        serde_json::from_slice::<HashMap<String, LockedQuotaCacheEntry>>(&plain).unwrap_or_default()
    }

    async fn upsert_locked_quota_map_from_items(
        &self,
        email: &str,
        items: &[crate::rpc::types::MediaItem],
    ) {
        let mut map = self.load_locked_quota_map(email).await;
        let now = Database::now_ms();
        let mut changed = false;
        for it in items {
            let Some(takes) = it.takes_up_space else {
                continue;
            };
            let Some(dk) = it.dedup_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let entry = LockedQuotaCacheEntry {
                takes_up_space: takes,
                space_taken: it.space_taken,
                is_original_quality: it.is_original_quality,
                file_name: it.file_name.clone().filter(|s| !s.trim().is_empty()),
                size: it.size,
                checked_at_ms: now,
            };
            map.insert(dk.to_string(), entry);
            changed = true;
        }
        if !changed {
            return;
        }
        let meta_dir = self.metadata_cache_dir_for(email);
        let _ = tokio::fs::create_dir_all(&meta_dir).await;
        self.ensure_account_cache_tag(email);
        if let Ok(payload) = serde_json::to_vec(&map) {
            if let Ok(enc) = self.vault.encrypt_bytes(&payload) {
                let path = self.locked_quota_map_path(email);
                let tmp = path.with_extension("json.tmp");
                if tokio::fs::write(&tmp, enc).await.is_ok()
                    && tokio::fs::rename(&tmp, &path).await.is_ok()
                {
                    self.note_cache_write();
                } else {
                    let _ = tokio::fs::remove_file(&tmp).await;
                }
            }
        }
    }

    fn apply_locked_quota_map(
        items: &mut [crate::rpc::types::MediaItem],
        map: &HashMap<String, LockedQuotaCacheEntry>,
    ) {
        if map.is_empty() {
            return;
        }
        for it in items.iter_mut() {
            let Some(dk) = it.dedup_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let Some(entry) = map.get(dk) else {
                continue;
            };
            if it.takes_up_space.is_none() {
                it.takes_up_space = Some(entry.takes_up_space);
                it.space_taken = entry.space_taken.or(it.space_taken);
                it.is_original_quality = entry.is_original_quality.or(it.is_original_quality);
            }
            if it.file_name.as_deref().map(str::trim).unwrap_or("").is_empty() {
                if let Some(ref fnm) = entry.file_name {
                    it.file_name = Some(fnm.clone());
                }
            }
            if it.size.unwrap_or(0) <= 0 && entry.size.unwrap_or(0) > 0 {
                it.size = entry.size;
            }
        }
    }

    pub async fn mark_locked_item_zero_quota(
        &self,
        email: &str,
        dedup_key: &str,
        filename: Option<&str>,
        size_bytes: i64,
    ) {
        let dk = dedup_key.trim();
        if dk.is_empty() {
            return;
        }
        let synthetic = crate::rpc::types::MediaItem {
            media_key: String::new(),
            dedup_key: Some(dk.to_string()),
            file_name: filename.map(ToString::to_string).filter(|s| !s.trim().is_empty()),
            size: (size_bytes > 0).then_some(size_bytes),
            takes_up_space: Some(false),
            space_taken: Some(0),
            ..Default::default()
        };
        self.upsert_locked_quota_map_from_items(email, &[synthetic])
            .await;
    }

    pub async fn mark_locked_items_zero_quota_batch(&self, email: &str, dedup_keys: &[String]) {
        let synthetics: Vec<crate::rpc::types::MediaItem> = dedup_keys
            .iter()
            .map(|k| k.trim())
            .filter(|k| !k.is_empty())
            .map(|dk| crate::rpc::types::MediaItem {
                media_key: String::new(),
                dedup_key: Some(dk.to_string()),
                file_name: None,
                size: None,
                takes_up_space: Some(false),
                space_taken: Some(0),
                ..Default::default()
            })
            .collect();
        if !synthetics.is_empty() {
            self.upsert_locked_quota_map_from_items(email, &synthetics)
                .await;
        }
    }

    pub async fn move_to_locked_folder_with_progress(
        &self,
        dedup_keys: Vec<String>,
        media_keys: Option<Vec<String>>,
    ) -> Result<usize, String> {
        if dedup_keys.is_empty() {
            return Ok(0);
        }
        let email = self.active_email()?;
        let total = dedup_keys.len();
        let mut done = 0usize;
        self.emit(
            "batch:progress",
            json!({ "kind": "move_to_locked", "done": 0, "total": total }),
        );
        for chunk in dedup_keys.chunks(50) {
            let d = chunk.to_vec();
            self.rpc_with_refresh(&email, move |rpc| {
                let dks = d.clone();
                async move { rpc.move_to_locked_folder(&dks).await }
            })
            .await?;
            done += chunk.len();
            self.emit(
                "batch:progress",
                json!({ "kind": "move_to_locked", "done": done, "total": total }),
            );
        }
        if let Some(mks) = media_keys {
            let _ = self.db.delete_media_by_keys(&mks);
            self.invalidate_photo_details(&mks).await;
        }
        self.invalidate_locked_folder_cache(&email);
        Ok(total)
    }

    pub fn locked_folder_auto_lock_secs(&self) -> u32 {
        self.settings().locked_folder_auto_lock_secs.min(3600)
    }

    pub fn is_locked_folder_protected(&self) -> bool {
        self.vault.status().has_password && self.settings().locked_folder_protect_enabled
    }

    fn check_locked_folder_auto_lock_expiry(&self) -> Option<u64> {
        if !self.is_locked_folder_protected() {
            return None;
        }
        let timeout_secs = self.locked_folder_auto_lock_secs();
        let away_since = *self
            .locked_folder_away_since_ms
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let since = away_since?;
        let elapsed_ms = (Database::now_ms() - since).max(0) as u64;
        let limit_ms = u64::from(timeout_secs) * 1000;
        if elapsed_ms >= limit_ms {
            let was_unlocked = self.locked_folder_unlocked.swap(false, Ordering::SeqCst);
            if let Ok(mut g) = self.locked_folder_away_since_ms.lock() {
                *g = None;
            }
            if was_unlocked {
                self.emit("locked:access_locked", json!({ "reason": "timeout" }));
            }
            None
        } else {
            Some((limit_ms - elapsed_ms).div_ceil(1000))
        }
    }

    pub fn locked_folder_access_status(&self) -> LockedFolderAccessStatus {
        let requires_password = self.is_locked_folder_protected();
        let auto_lock_secs = self.locked_folder_auto_lock_secs();
        if !requires_password {
            return LockedFolderAccessStatus {
                requires_password: false,
                unlocked: true,
                auto_lock_secs,
                away: false,
                remaining_away_secs: None,
            };
        }
        let remaining_away_secs = self.check_locked_folder_auto_lock_expiry();
        let away = self
            .locked_folder_away_since_ms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some();
        LockedFolderAccessStatus {
            requires_password: true,
            unlocked: self.locked_folder_unlocked.load(Ordering::SeqCst),
            auto_lock_secs,
            away,
            remaining_away_secs,
        }
    }

    pub fn ensure_locked_folder_unlocked(&self) -> Result<(), String> {
        if !self.is_locked_folder_protected() {
            return Ok(());
        }
        let _ = self.check_locked_folder_auto_lock_expiry();
        if self.locked_folder_unlocked.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(LOCKED_FOLDER_PASSWORD_REQUIRED.to_string())
        }
    }

    pub fn lock_locked_folder(&self) {
        let was = self.locked_folder_unlocked.swap(false, Ordering::SeqCst);
        if let Ok(mut g) = self.locked_folder_away_since_ms.lock() {
            *g = None;
        }
        if was {
            self.emit("locked:access_locked", json!({ "reason": "manual" }));
        }
    }

    pub fn set_locked_folder_presence(&self, away: bool) -> LockedFolderAccessStatus {
        if !self.is_locked_folder_protected() {
            return self.locked_folder_access_status();
        }
        if away {
            if self.locked_folder_auto_lock_secs() == 0 {
                let was = self.locked_folder_unlocked.swap(false, Ordering::SeqCst);
                if let Ok(mut g) = self.locked_folder_away_since_ms.lock() {
                    *g = None;
                }
                if was {
                    self.emit("locked:access_locked", json!({ "reason": "away_instant" }));
                }
            } else if let Ok(mut g) = self.locked_folder_away_since_ms.lock() {
                if g.is_none() && self.locked_folder_unlocked.load(Ordering::SeqCst) {
                    *g = Some(Database::now_ms());
                }
            }
        } else {
            let _ = self.check_locked_folder_auto_lock_expiry();
            if let Ok(mut g) = self.locked_folder_away_since_ms.lock() {
                *g = None;
            }
        }
        self.locked_folder_access_status()
    }

    pub async fn unlock_locked_folder(
        &self,
        password: &str,
        from_web: bool,
    ) -> Result<LockedFolderAccessStatus, String> {
        if !self.is_locked_folder_protected() {
            return Ok(self.locked_folder_access_status());
        }
        match self.vault.unlock_checked_for(password, from_web)? {
            crate::vault::UnlockOutcome::Unlocked(_) => {
                self.locked_folder_unlocked.store(true, Ordering::SeqCst);
                if let Ok(mut g) = self.locked_folder_away_since_ms.lock() {
                    *g = None;
                }
                Ok(self.locked_folder_access_status())
            }
            crate::vault::UnlockOutcome::MaxAttemptsReached => {
                // Lock the main app vault cleanly instead of wiping local data from this screen.
                let _ = self.lock_vault().await;
                Err("Maximum failed password attempts reached".to_string())
            }
        }
    }

    pub async fn remove_from_locked_folder_with_progress(
        &self,
        dedup_keys: Vec<String>,
    ) -> Result<usize, String> {
        self.ensure_locked_folder_unlocked()?;
        if dedup_keys.is_empty() {
            return Ok(0);
        }
        let email = self.active_email()?;
        let total = dedup_keys.len();
        let mut done = 0usize;
        self.emit(
            "batch:progress",
            json!({ "kind": "unlock_from_locked", "done": 0, "total": total }),
        );
        for chunk in dedup_keys.chunks(50) {
            let d = chunk.to_vec();
            self.rpc_with_refresh(&email, move |rpc| {
                let dks = d.clone();
                async move { rpc.remove_from_locked_folder(&dks).await }
            })
            .await?;
            done += chunk.len();
            self.emit(
                "batch:progress",
                json!({ "kind": "unlock_from_locked", "done": done, "total": total }),
            );
        }
        self.invalidate_locked_folder_cache(&email);
        Ok(total)
    }

    fn build_locked_snapshot(
        items: Vec<crate::rpc::types::MediaItem>,
        synced_at_ms: i64,
        from_cache: bool,
        pending_relock_count: usize,
    ) -> LockedFolderCacheSnapshot {
        let total_count = items.len();
        let checked_count = items.iter().filter(|it| it.takes_up_space.is_some()).count();
        let quota_metadata_available = checked_count > 0;
        let mut space_consuming_count = 0usize;
        let mut space_consuming_bytes = 0i64;
        for it in &items {
            if it.takes_up_space == Some(true) {
                space_consuming_count += 1;
                space_consuming_bytes += it.space_taken.or(it.size).unwrap_or(0).max(0);
            }
        }
        LockedFolderCacheSnapshot {
            items,
            total_count,
            space_consuming_count,
            space_consuming_bytes,
            quota_metadata_available,
            checked_count,
            pending_relock_count,
            synced_at_ms,
            from_cache,
        }
    }

    async fn save_locked_folder_snapshot(
        &self,
        email: &str,
        snap: &LockedFolderCacheSnapshot,
    ) {
        let meta_dir = self.metadata_cache_dir_for(email);
        let _ = tokio::fs::create_dir_all(&meta_dir).await;
        self.ensure_account_cache_tag(email);
        if let Ok(payload) = serde_json::to_vec(snap) {
            if let Ok(enc) = self.vault.encrypt_bytes(&payload) {
                let path = self.locked_folder_cache_path(email);
                let tmp = path.with_extension("json.tmp");
                if tokio::fs::write(&tmp, enc).await.is_ok()
                    && tokio::fs::rename(&tmp, &path).await.is_ok()
                {
                    self.note_cache_write();
                } else {
                    let _ = tokio::fs::remove_file(&tmp).await;
                }
            }
        }
        self.upsert_locked_quota_map_from_items(email, &snap.items)
            .await;
        self.update_sidebar_locked_badge(
            email,
            snap.total_count,
            false,
            snap.space_consuming_count,
            snap.space_consuming_bytes,
            snap.synced_at_ms.max(Database::now_ms()),
        )
        .await;
    }

    /// Public gated reader for the Locked Folder snapshot.
    pub async fn get_locked_folder_cache(&self) -> Result<LockedFolderCacheSnapshot, String> {
        self.ensure_locked_folder_unlocked()?;
        self.get_locked_folder_cache_unchecked().await
    }

    /// Reads the encrypted per-account Locked Folder snapshot from disk (instant, works offline)
    /// and hydrates `ephemeral_thumbs` so thumbnails & downloads resolve immediately.
    async fn get_locked_folder_cache_unchecked(&self) -> Result<LockedFolderCacheSnapshot, String> {
        let email = self.active_email()?;
        self.absorb_pending_relock_wal_into_db();
        let pending_relock_count = self.db.count_pending_relock(&email).unwrap_or(0);
        let path = self.locked_folder_cache_path(&email);
        if let Ok(raw) = tokio::fs::read(&path).await {
            match self.vault.decrypt_or_plain(&raw) {
                Ok(plain) => {
                    if let Ok(mut snap) = serde_json::from_slice::<LockedFolderCacheSnapshot>(&plain) {
                        let quota_map = self.load_locked_quota_map(&email).await;
                        Self::apply_locked_quota_map(&mut snap.items, &quota_map);
                        let rebuilt = Self::build_locked_snapshot(
                            snap.items,
                            snap.synced_at_ms,
                            true,
                            pending_relock_count,
                        );
                        self.register_ephemeral_thumbs(&email, &rebuilt.items).await;
                        return Ok(rebuilt);
                    }
                }
                Err(err) if !self.vault.is_locked() && crate::vault::DataVault::is_encrypted_blob(&raw) => {
                    self.vault.record_undecryptable(crate::vault::UndecryptableItem {
                        kind: "cache".to_string(),
                        label: "Encrypted cache files".to_string(),
                        path: self.active_cache_dir().to_string_lossy().to_string(),
                        count: 1,
                        size_bytes: raw.len() as u64,
                        error: err,
                    });
                    self.emit(
                        "vault:recovery_required",
                        serde_json::to_value(self.vault.status()).unwrap_or(json!({})),
                    );
                }
                Err(_) => {}
            }
        }
        Ok(LockedFolderCacheSnapshot {
            pending_relock_count,
            ..Default::default()
        })
    }

    async fn fetch_all_locked_folder_pages(
        &self,
        email: &str,
        emit_progress: bool,
    ) -> Result<(Vec<crate::rpc::types::MediaItem>, usize), String> {
        let mut all_items: Vec<crate::rpc::types::MediaItem> = Vec::new();
        let mut seen_keys = std::collections::HashSet::<String>::new();
        let mut page_id: Option<String> = None;
        let mut visited = std::collections::HashSet::<String>::new();
        let mut pages = 0usize;

        for _ in 0..500 {
            if let Some(ref pid) = page_id {
                if !visited.insert(pid.clone()) {
                    break;
                }
            }
            let pid_req = page_id.clone();
            let page = self
                .rpc_with_refresh(email, move |rpc| {
                    let p = pid_req.clone();
                    async move { rpc.get_locked_folder_items(p.as_deref()).await }
                })
                .await?;
            pages += 1;
            for it in page.items {
                if !it.media_key.is_empty() && seen_keys.insert(it.media_key.clone()) {
                    all_items.push(it);
                }
            }
            if emit_progress {
                self.emit(
                    "locked:sync_progress",
                    json!({
                        "phase": "pages",
                        "pages": pages,
                        "items": all_items.len(),
                        "enriched": 0,
                        "total": all_items.len(),
                    }),
                );
            }
            page_id = page.next_page_id.filter(|s| !s.is_empty());
            if page_id.is_none() {
                break;
            }
        }
        Ok((all_items, pages))
    }

    fn merge_cached_locked_quota(
        fresh: &mut [crate::rpc::types::MediaItem],
        previous: &[crate::rpc::types::MediaItem],
    ) {
        if previous.is_empty() {
            return;
        }
        let by_dk: HashMap<&str, &crate::rpc::types::MediaItem> = previous
            .iter()
            .filter_map(|it| {
                let dk = it.dedup_key.as_deref()?.trim();
                if dk.is_empty() {
                    None
                } else {
                    Some((dk, it))
                }
            })
            .collect();
        for it in fresh.iter_mut() {
            let Some(dk) = it.dedup_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let Some(prev) = by_dk.get(dk) else {
                continue;
            };
            if it.takes_up_space.is_none() && prev.takes_up_space.is_some() {
                it.takes_up_space = prev.takes_up_space;
                it.space_taken = prev.space_taken.or(it.space_taken);
                it.is_original_quality = prev.is_original_quality.or(it.is_original_quality);
            }
            if it.file_name.as_deref().map(str::trim).unwrap_or("").is_empty() {
                if let Some(ref fnm) = prev.file_name {
                    if !fnm.trim().is_empty() {
                        it.file_name = Some(fnm.clone());
                    }
                }
            }
            if it.size.unwrap_or(0) <= 0 && prev.size.unwrap_or(0) > 0 {
                it.size = prev.size;
            }
            if it.description_full.is_none() {
                it.description_full = prev.description_full.clone();
            }
        }
    }

    /// Syncs ALL pages of Locked Folder + enriches full metadata in parallel batches in one shot,
    /// emitting live `locked:sync_progress` events and persisting the encrypted snapshot per account.
    /// Previously probed quota flags are preserved by `dedup_key` when Google omits them on `nMFwOc`.
    pub async fn sync_locked_folder_full(&self) -> Result<LockedFolderCacheSnapshot, String> {
        self.sync_locked_folder_full_internal(true).await
    }

    async fn sync_locked_folder_full_internal(
        &self,
        check_gate: bool,
    ) -> Result<LockedFolderCacheSnapshot, String> {
        if check_gate {
            self.ensure_locked_folder_unlocked()?;
        }
        let email = self.active_email()?;
        let prev_items = self
            .get_locked_folder_cache_unchecked()
            .await
            .map(|s| s.items)
            .unwrap_or_default();
        let quota_map = self.load_locked_quota_map(&email).await;
        let (mut all_items, pages) = self.fetch_all_locked_folder_pages(&email, true).await?;

        self.register_ephemeral_thumbs(&email, &all_items).await;
        self.enrich_cloud_media_items_with_progress(&email, &mut all_items, true, Some(pages))
            .await;
        Self::merge_cached_locked_quota(&mut all_items, &prev_items);
        Self::apply_locked_quota_map(&mut all_items, &quota_map);

        let now = Database::now_ms();
        self.absorb_pending_relock_wal_into_db();
        let pending_relock_count = self.db.count_pending_relock(&email).unwrap_or(0);
        let snap = Self::build_locked_snapshot(all_items, now, false, pending_relock_count);
        self.save_locked_folder_snapshot(&email, &snap).await;

        self.emit(
            "locked:synced",
            json!({
                "totalCount": snap.total_count,
                "spaceConsumingCount": snap.space_consuming_count,
                "spaceConsumingBytes": snap.space_consuming_bytes,
                "quotaMetadataAvailable": snap.quota_metadata_available,
                "checkedCount": snap.checked_count,
                "pendingRelockCount": snap.pending_relock_count,
            }),
        );
        Ok(snap)
    }

    pub fn stop_locked_folder_quota_probe(&self) {
        self.locked_probe_stop.store(true, Ordering::SeqCst);
    }

    fn pending_relock_wal_path(&self) -> PathBuf {
        self.paths.data_dir.join("pending_relock_wal.enc")
    }

    /// Atomically writes a small (~2 KB) encrypted crash-recovery WAL before unlocking a Locked
    /// Folder batch, avoiding multi-MB full SQLite re-encryption on every batch.
    fn write_pending_relock_wal(
        &self,
        email: &str,
        dedup_keys: &[String],
        reason: &str,
    ) -> Result<(), String> {
        if dedup_keys.is_empty() {
            self.clear_pending_relock_wal();
            return Ok(());
        }
        let wal = PendingRelockWal {
            email: email.to_string(),
            dedup_keys: dedup_keys.to_vec(),
            reason: reason.to_string(),
            created_at_ms: Database::now_ms(),
        };
        let payload = serde_json::to_vec(&wal).map_err(|e| format!("WAL serialize failed: {e}"))?;
        let enc = self
            .vault
            .encrypt_bytes(&payload)
            .map_err(|e| format!("WAL encrypt failed: {e}"))?;
        let path = self.pending_relock_wal_path();
        let tmp = path.with_extension("enc.tmp");
        std::fs::write(&tmp, enc).map_err(|e| format!("WAL write failed: {e}"))?;
        if let Err(e) = std::fs::rename(&tmp, &path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("WAL rename failed: {e}"));
        }
        Ok(())
    }

    fn clear_pending_relock_wal(&self) {
        let path = self.pending_relock_wal_path();
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("enc.tmp"));
    }

    /// Absorbs any surviving crash-orphaned `pending_relock_wal.enc` into SQLite
    /// `locked_probe_pending` so normal recovery picks it up seamlessly after an abrupt exit.
    fn absorb_pending_relock_wal_into_db(&self) {
        let path = self.pending_relock_wal_path();
        let Ok(raw) = std::fs::read(&path) else {
            return;
        };
        let Ok(plain) = self.vault.decrypt_or_plain(&raw) else {
            return;
        };
        let Ok(wal) = serde_json::from_slice::<PendingRelockWal>(&plain) else {
            let _ = std::fs::remove_file(&path);
            return;
        };
        if !wal.dedup_keys.is_empty()
            && self
                .db
                .add_pending_relock(&wal.email, &wal.dedup_keys, &wal.reason)
                .is_ok()
        {
            let _ = self.db.flush_encrypted(&self.vault, true);
        }
        let _ = std::fs::remove_file(&path);
    }

    pub fn get_pending_relock_count(&self) -> Result<usize, String> {
        let email = self.active_email()?;
        self.absorb_pending_relock_wal_into_db();
        let pending = self
            .db
            .list_pending_relock(&email)
            .map_err(|e| e.to_string())?;
        if pending.is_empty() {
            return Ok(0);
        }
        let active_reclaim = self
            .db
            .list_active_reclaim_dedup_keys(&email)
            .unwrap_or_default();
        Ok(pending
            .into_iter()
            .filter(|dk| !active_reclaim.contains(dk))
            .count())
    }

    /// Resolves a Locked Folder item's CURRENT live `(media_key, thumb_url)` by `dedup_key`,
    /// refreshing `nMFwOc` at most once every 30s (serialized across concurrent workers) when
    /// `force_refresh` is requested or the item is missing from the cached snapshot.
    pub async fn resolve_live_locked_item_by_dedup_key(
        &self,
        email: &str,
        dedup_key: &str,
        force_refresh: bool,
    ) -> Option<(String, Option<String>)> {
        let dk = dedup_key.trim();
        if dk.is_empty() {
            return None;
        }
        if !force_refresh {
            if let Ok(cached) = self.get_locked_folder_cache_unchecked().await {
                if let Some(it) = cached
                    .items
                    .iter()
                    .find(|x| x.dedup_key.as_deref().map(str::trim) == Some(dk))
                {
                    return Some((it.media_key.clone(), it.thumb.clone()));
                }
            }
        }
        // Serialize and debounce full Locked Folder refresh across concurrent download workers
        let mut last_ts = self.locked_live_refresh_ts.lock().await;
        let now = Database::now_ms();
        if now - *last_ts > 30_000 {
            if let Ok((mut fresh_items, _)) = self.fetch_all_locked_folder_pages(email, false).await
            {
                let quota_map = self.load_locked_quota_map(email).await;
                Self::apply_locked_quota_map(&mut fresh_items, &quota_map);
                self.register_ephemeral_thumbs(email, &fresh_items).await;
                let pending_cnt = self.get_pending_relock_count().unwrap_or(0);
                let snap = Self::build_locked_snapshot(
                    fresh_items,
                    Database::now_ms(),
                    false,
                    pending_cnt,
                );
                self.save_locked_folder_snapshot(email, &snap).await;
                *last_ts = Database::now_ms();
            }
        }
        drop(last_ts);

        if let Ok(cached) = self.get_locked_folder_cache_unchecked().await {
            if let Some(it) = cached
                .items
                .iter()
                .find(|x| x.dedup_key.as_deref().map(str::trim) == Some(dk))
            {
                return Some((it.media_key.clone(), it.thumb.clone()));
            }
        }
        None
    }

    /// Moves any crash-journaled `locked_probe_pending` dedup keys back into Locked Folder (`StLnCe`).
    /// Never steals keys that are currently owned by an active or paused Reclaim job.
    /// Individual keys that return Google API error 5 (`NOT_FOUND` in normal library) are already
    /// back in Locked Folder or deleted, so they are cleanly cleared from the pending journal.
    pub async fn recover_pending_relock(&self) -> Result<PendingRelockResult, String> {
        self.ensure_locked_folder_unlocked()?;
        let email = self.active_email()?;
        self.absorb_pending_relock_wal_into_db();
        let all_pending = self
            .db
            .list_pending_relock(&email)
            .map_err(|e| e.to_string())?;
        let active_reclaim = self
            .db
            .list_active_reclaim_dedup_keys(&email)
            .unwrap_or_default();
        let pending: Vec<String> = all_pending
            .into_iter()
            .filter(|dk| !active_reclaim.contains(dk))
            .collect();
        if pending.is_empty() {
            return Ok(PendingRelockResult {
                relocked: 0,
                remaining: 0,
                error: None,
            });
        }

        let mut relocked = 0usize;
        let mut done = 0usize;
        let total = pending.len();
        let mut last_err: Option<String> = None;
        self.emit(
            "batch:progress",
            json!({ "kind": "recover_relock", "done": 0, "total": total }),
        );
        for chunk in pending.chunks(50) {
            let chunk_vec = chunk.to_vec();
            let res = self
                .rpc_with_refresh(&email, move |rpc| {
                    let d = chunk_vec.clone();
                    async move { rpc.move_to_locked_folder_detailed(&d).await }
                })
                .await;
            match res {
                Ok((ok_cnt, _not_found)) => {
                    // Both re-locked keys and `code=5 (NOT_FOUND)` keys are no longer in normal library.
                    let _ = self.db.remove_pending_relock(&email, chunk);
                    let _ = self.db.flush_encrypted(&self.vault, true);
                    relocked += ok_cnt;
                    done += chunk.len();
                    self.emit(
                        "batch:progress",
                        json!({ "kind": "recover_relock", "done": done, "total": total }),
                    );
                }
                Err(e) => {
                    last_err = Some(e);
                    break;
                }
            }
        }
        let remaining = self.get_pending_relock_count().unwrap_or(0);
        self.emit(
            "locked:relock_recovered",
            json!({ "relocked": relocked, "remaining": remaining }),
        );
        Ok(PendingRelockResult {
            relocked,
            remaining,
            error: last_err,
        })
    }

    /// Resolves real quota metadata (`takes_up_space`, `space_taken`, `file_name`, `size`) and
    /// active normal-library `media_key`s for a freshly unlocked micro-batch using `swbisb`
    /// (`dedup_key` hash -> normal `media_key`) + `EWgK9e`, with adaptive backoff retries and
    /// `EzkLib` / direct-key fallbacks until every item has `takes_up_space.is_some()`.
    /// Exits immediately after pass 0 when all items in the batch already resolved.
    async fn resolve_unlocked_batch_quota(
        &self,
        email: &str,
        items: &mut [crate::rpc::types::MediaItem],
        batch_idxs: &[usize],
        retry_delays_ms: &[u64],
    ) -> HashMap<usize, String> {
        let mut active_normal_mk: HashMap<usize, String> = HashMap::new();
        let delays = if retry_delays_ms.is_empty() {
            &[250u64, 600, 1200, 2000][..]
        } else {
            retry_delays_ms
        };

        for (pass, &delay_ms) in delays.iter().enumerate() {
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            let missing_idxs: Vec<usize> = batch_idxs
                .iter()
                .copied()
                .filter(|&i| items[i].takes_up_space.is_none())
                .collect();
            if missing_idxs.is_empty() {
                break;
            }

            let mut dk_to_idxs: HashMap<String, Vec<usize>> = HashMap::new();
            let mut hash_to_idxs: HashMap<String, Vec<usize>> = HashMap::new();
            let mut hashes_b64: Vec<String> = Vec::new();
            let mut seen_hashes = std::collections::HashSet::new();

            for &i in &missing_idxs {
                if let Some(ref dk) = items[i].dedup_key {
                    let trimmed = dk.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Some(std_b64) = dedup_key_to_sha1_b64(trimmed) else {
                        continue;
                    };
                    dk_to_idxs.entry(trimmed.to_string()).or_default().push(i);
                    hash_to_idxs.entry(std_b64.clone()).or_default().push(i);
                    if seen_hashes.insert(std_b64.clone()) {
                        hashes_b64.push(std_b64);
                    }
                }
            }
            if hashes_b64.is_empty() {
                break;
            }

            let mut new_mk_to_idxs: HashMap<String, Vec<usize>> = HashMap::new();
            let mut new_mks: Vec<String> = Vec::new();

            // Re-query any already discovered normal media_keys whose quota field wasn't ready on an earlier pass.
            for &i in &missing_idxs {
                if let Some(existing_nmk) = active_normal_mk.get(&i) {
                    if !existing_nmk.is_empty() {
                        if !new_mk_to_idxs.contains_key(existing_nmk) {
                            new_mks.push(existing_nmk.clone());
                        }
                        new_mk_to_idxs
                            .entry(existing_nmk.clone())
                            .or_default()
                            .push(i);
                    }
                }
            }

            // Primary: swbisb maps dedup_key SHA1 hash -> new normal-library media_key in 1 RPC.
            let req_hashes = hashes_b64.clone();
            if let Ok(matches) = self
                .rpc_with_refresh(email, move |rpc| {
                    let h = req_hashes.clone();
                    async move { rpc.get_remote_matches_by_hash(&h).await }
                })
                .await
            {
                for m in matches {
                    let target_idxs = m
                        .dedup_key
                        .as_deref()
                        .and_then(|dk| dk_to_idxs.get(dk.trim()))
                        .or_else(|| hash_to_idxs.get(&m.hash))
                        .or_else(|| {
                            let norm = dedup_key_to_standard_b64(&m.hash);
                            hash_to_idxs.get(&norm)
                        });
                    if let (Some(idxs), Some(nmk)) = (target_idxs, m.media_key) {
                        if !nmk.is_empty() {
                            if !new_mk_to_idxs.contains_key(&nmk) {
                                new_mks.push(nmk.clone());
                            }
                            new_mk_to_idxs
                                .entry(nmk)
                                .or_default()
                                .extend(idxs.iter().copied());
                        }
                    }
                }
            }

            // Secondary on pass >= 1: check EzkLib page 1 and also try existing media_keys directly.
            if pass >= 1 && new_mks.len() < hashes_b64.len() {
                if pass == 1 {
                    if let Ok(page) = self
                        .rpc_with_refresh(email, |rpc| async move {
                            rpc.get_items_by_uploaded_date(None).await
                        })
                        .await
                    {
                        for it in page.items {
                            if let Some(dk) = it.dedup_key.as_deref().map(str::trim) {
                                if let Some(idxs) = dk_to_idxs.get(dk) {
                                    if !it.media_key.is_empty()
                                        && !new_mk_to_idxs.contains_key(&it.media_key)
                                    {
                                        new_mks.push(it.media_key.clone());
                                        new_mk_to_idxs
                                            .entry(it.media_key)
                                            .or_default()
                                            .extend(idxs.iter().copied());
                                    }
                                }
                            }
                        }
                    }
                }
                for &i in &missing_idxs {
                    let existing_mk = items[i].media_key.trim();
                    if !existing_mk.is_empty() && !new_mk_to_idxs.contains_key(existing_mk) {
                        new_mks.push(existing_mk.to_string());
                        new_mk_to_idxs
                            .entry(existing_mk.to_string())
                            .or_default()
                            .push(i);
                    }
                }
            }

            if !new_mks.is_empty() {
                let req_mks = new_mks.clone();
                if let Ok(infos) = self
                    .rpc_with_refresh(email, move |rpc| {
                        let k = req_mks.clone();
                        async move { rpc.get_batch_media_info(&k).await }
                    })
                    .await
                {
                    for info in infos {
                        if let Some(idxs) = new_mk_to_idxs.get(&info.media_key) {
                            for &idx in idxs {
                                Self::apply_bulk_info_to_item(&mut items[idx], &info);
                                active_normal_mk.insert(idx, info.media_key.clone());
                            }
                        }
                    }
                }
            }

            if batch_idxs.iter().all(|&i| items[i].takes_up_space.is_some()) {
                break;
            }
        }

        active_normal_mk
    }

    /// Crash-safe batch quota scanner for Locked Folder:
    /// Processes 100 items at a time (Google Photos' exact server limit for `Pp2Xxe`; 101 returns
    /// `code=3 INVALID_ARGUMENT`), with 25/8-item retry sweeps for any lagged items:
    ///   1. Atomically writes a tiny encrypted WAL sidecar (`pending_relock_wal.enc`) and records
    ///      `dedup_key`s in `locked_probe_pending` BEFORE unlock.
    ///   2. Temporarily unlocks the batch (`Pp2Xxe`, single RPC).
    ///   3. Reads real storage quota (`takes_up_space`, `space_taken`, `file_name`, `size`) via
    ///      `swbisb` + `EWgK9e` with adaptive backoff retries (0ms on pass 0).
    ///   4. Unconditionally re-locks the batch (`StLnCe`, up to 3 retries with backoff) and clears
    ///      the WAL + pending journal ONLY after `StLnCe` succeeds.
    ///   5. Periodically checkpoints encrypted `locked_folder_all.json` (every 2 batches or 8s,
    ///      plus always on stop/error/completion) so stop/RAPT expiry resumes cleanly.
    pub async fn probe_locked_folder_quota(
        &self,
        rescan_all: bool,
        media_keys: Option<Vec<String>>,
    ) -> Result<LockedQuotaProbeResult, String> {
        struct ProbeGuard(Arc<AtomicBool>);
        impl Drop for ProbeGuard {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }

        if self
            .locked_probe_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("A Locked Folder quota scan is already running.".to_string());
        }
        let _guard = ProbeGuard(self.locked_probe_running.clone());
        self.locked_probe_stop.store(false, Ordering::SeqCst);

        let email = self.active_email()?;
        self.ensure_locked_folder_unlocked()?;

        // Step 0: Always clear any previously stranded pending-relock keys before unlocking anything new.
        let pre_recover = self.recover_pending_relock().await?;
        if pre_recover.remaining > 0 {
            return Err(format!(
                "Cannot start quota scan: {} item(s) from a previous interrupted run still need to be moved back into Locked Folder. Re-authorize Locked Folder and click 'Re-lock Pending Items' first. ({})",
                pre_recover.remaining,
                pre_recover.error.unwrap_or_default()
            ));
        }

        // Load cached items or sync once if empty.
        let mut snap = self.get_locked_folder_cache_unchecked().await.unwrap_or_default();
        if snap.items.is_empty() {
            snap = self.sync_locked_folder_full().await?;
        }
        if snap.items.is_empty() {
            return Ok(LockedQuotaProbeResult {
                snapshot: snap,
                checked: 0,
                matched: 0,
                total_to_check: 0,
                stopped: false,
                pending_relock_count: 0,
                warning: None,
            });
        }

        let filter_keys: Option<std::collections::HashSet<String>> = media_keys
            .filter(|v| !v.is_empty())
            .map(|v| v.into_iter().map(|s| s.trim().to_string()).collect());
        let is_targeted = filter_keys.is_some();

        let target_indices: Vec<usize> = snap
            .items
            .iter()
            .enumerate()
            .filter_map(|(idx, it)| {
                let dk_trimmed = it.dedup_key.as_deref().map(str::trim).unwrap_or("");
                if dk_trimmed.is_empty() {
                    return None;
                }
                if let Some(ref allow) = filter_keys {
                    if !allow.contains(it.media_key.as_str()) && !allow.contains(dk_trimmed) {
                        return None;
                    }
                    // Targeted scan: always scan requested items if unscanned or rescan_all is true
                    if rescan_all || it.takes_up_space.is_none() {
                        Some(idx)
                    } else {
                        None
                    }
                } else if rescan_all || it.takes_up_space.is_none() {
                    Some(idx)
                } else {
                    None
                }
            })
            .collect();

        let total_to_check = target_indices.len();
        if total_to_check == 0 {
            return Ok(LockedQuotaProbeResult {
                snapshot: snap,
                checked: 0,
                matched: 0,
                total_to_check: 0,
                stopped: false,
                pending_relock_count: 0,
                warning: None,
            });
        }

        // Main sweep (100/batch: exact verified Google Photos Pp2Xxe limit; 101 returns code=3)
        // + up to 2 automatic retry sweeps with smaller batches and longer settle delays for lagged items.
        const ROUND_CONFIGS: &[(usize, &[u64])] = &[
            (100, &[0, 350, 900, 1600]),
            (25, &[350, 900, 1800, 2800]),
            (8, &[600, 1300, 2400]),
        ];
        const SNAPSHOT_CHECKPOINT_BATCHES: usize = 2;
        const SNAPSHOT_CHECKPOINT_SECS: u64 = 8;
        if rescan_all {
            for &idx in &target_indices {
                snap.items[idx].takes_up_space = None;
            }
        }
        let mut checked = 0usize;
        let mut matched = 0usize;
        let mut stopped = false;
        let mut warning: Option<String> = None;
        let mut batches_since_checkpoint = 0usize;
        let mut last_checkpoint = std::time::Instant::now();
        let mut snapshot_dirty = false;

        for (round_idx, &(batch_size, retry_delays)) in ROUND_CONFIGS.iter().enumerate() {
            if self.locked_probe_stop.load(Ordering::SeqCst) {
                stopped = true;
                break;
            }
            let round_targets: Vec<usize> = if round_idx == 0 {
                target_indices.clone()
            } else {
                target_indices
                    .iter()
                    .copied()
                    .filter(|&i| snap.items[i].takes_up_space.is_none())
                    .collect()
            };
            if round_targets.is_empty() {
                break;
            }
            if round_idx > 0 {
                // Cool down briefly before re-sweeping lagged items so Google's index settles.
                tokio::time::sleep(Duration::from_millis(1200)).await;
                if self.locked_probe_stop.load(Ordering::SeqCst) {
                    stopped = true;
                    break;
                }
            }

            let mut round_newly_resolved = 0usize;

            for batch_idxs in round_targets.chunks(batch_size) {
                if self.locked_probe_stop.load(Ordering::SeqCst) {
                    stopped = true;
                    break;
                }

                let mut seen_dks = std::collections::HashSet::new();
                let mut batch_dks: Vec<String> = Vec::with_capacity(batch_idxs.len());
                for &i in batch_idxs {
                    if let Some(ref dk) = snap.items[i].dedup_key {
                        let t = dk.trim();
                        if !t.is_empty() && seen_dks.insert(t.to_string()) {
                            batch_dks.push(t.to_string());
                        }
                    }
                }

                if batch_dks.is_empty() {
                    continue;
                }

                let prev_resolved_in_batch = batch_idxs
                    .iter()
                    .filter(|&&i| snap.items[i].takes_up_space.is_some())
                    .count();

                // 1. Journal BEFORE unlock via atomic ~2 KB encrypted WAL (no full DB rewrite per batch)
                self.db
                    .add_pending_relock(&email, &batch_dks, "quota_probe")
                    .map_err(|e| e.to_string())?;
                self.write_pending_relock_wal(&email, &batch_dks, "quota_probe")?;

                self.emit(
                    "locked:probe_progress",
                    json!({
                        "phase": "unlocking",
                        "checked": checked,
                        "matched": matched,
                        "total": total_to_check,
                        "batchSize": batch_dks.len(),
                        "spaceConsumingCount": snap.space_consuming_count,
                        "spaceConsumingBytes": snap.space_consuming_bytes,
                    }),
                );

                // 2. Temporarily unlock micro-batch (Pp2Xxe)
                let unlock_dks = batch_dks.clone();
                let unlock_res = self
                    .rpc_with_refresh(&email, move |rpc| {
                        let d = unlock_dks.clone();
                        async move { rpc.remove_from_locked_folder(&d).await }
                    })
                    .await;

                if let Err(err) = unlock_res {
                    if let Some((kind, _)) = classify_auth_or_account_error(&err, None) {
                        if matches!(kind, "rapt_required" | "session_expired") {
                            let _ = self.db.remove_pending_relock(&email, &batch_dks);
                            self.clear_pending_relock_wal();
                        } else {
                            let _ = self.db.flush_encrypted(&self.vault, true);
                            self.clear_pending_relock_wal();
                        }
                    } else {
                        let _ = self.db.flush_encrypted(&self.vault, true);
                        self.clear_pending_relock_wal();
                    }
                    self.save_locked_folder_snapshot(&email, &snap).await;
                    self.emit(
                        "locked:probe_progress",
                        json!({
                            "phase": "error",
                            "checked": checked,
                            "matched": matched,
                            "total": total_to_check,
                            "error": err,
                        }),
                    );
                    return Err(err);
                }

                // 3. Query quota while temporarily unlocked via swbisb -> EWgK9e (+ adaptive retries)
                self.emit(
                    "locked:probe_progress",
                    json!({
                        "phase": "checking",
                        "checked": checked,
                        "matched": matched,
                        "total": total_to_check,
                        "batchSize": batch_dks.len(),
                        "spaceConsumingCount": snap.space_consuming_count,
                        "spaceConsumingBytes": snap.space_consuming_bytes,
                    }),
                );

                let _resolved = self
                    .resolve_unlocked_batch_quota(&email, &mut snap.items, batch_idxs, retry_delays)
                    .await;
                let now_resolved_in_batch = batch_idxs
                    .iter()
                    .filter(|&&i| snap.items[i].takes_up_space.is_some())
                    .count();
                let newly_resolved = now_resolved_in_batch.saturating_sub(prev_resolved_in_batch);
                round_newly_resolved += newly_resolved;

                // 4. GUARANTEED Re-lock (StLnCe) with 3 retries + backoff BEFORE touching any next batch
                self.emit(
                    "locked:probe_progress",
                    json!({
                        "phase": "relocking",
                        "checked": checked,
                        "matched": matched + newly_resolved,
                        "total": total_to_check,
                        "batchSize": batch_dks.len(),
                        "spaceConsumingCount": snap.space_consuming_count,
                        "spaceConsumingBytes": snap.space_consuming_bytes,
                    }),
                );

                let mut relocked = false;
                let mut last_relock_err = String::new();
                for attempt in 0..3u64 {
                    let dks_req = batch_dks.clone();
                    match self
                        .rpc_with_refresh(&email, move |rpc| {
                            let d = dks_req.clone();
                            async move { rpc.move_to_locked_folder(&d).await }
                        })
                        .await
                    {
                        Ok(()) => {
                            relocked = true;
                            break;
                        }
                        Err(e) => {
                            last_relock_err = e;
                            if attempt < 2 {
                                tokio::time::sleep(Duration::from_millis(700 * (attempt + 1))).await;
                            }
                        }
                    }
                }

                if !relocked {
                    // Promote WAL into encrypted SQLite pending journal and persist progress so far.
                    let _ = self.db.flush_encrypted(&self.vault, true);
                    self.clear_pending_relock_wal();
                    let pending_cnt = self.db.count_pending_relock(&email).unwrap_or(batch_dks.len());
                    snap = Self::build_locked_snapshot(
                        snap.items,
                        Database::now_ms(),
                        false,
                        pending_cnt,
                    );
                    self.save_locked_folder_snapshot(&email, &snap).await;
                    let msg = format!(
                        "Re-lock interrupted for {} item(s) ({}). They are recorded in the crash-safe recovery journal — re-authorize Locked Folder and click 'Re-lock Pending Items' to move them back immediately.",
                        pending_cnt, last_relock_err
                    );
                    self.emit(
                        "locked:probe_progress",
                        json!({
                            "phase": "error",
                            "checked": checked,
                            "matched": matched,
                            "total": total_to_check,
                            "pendingRelockCount": pending_cnt,
                            "error": msg,
                        }),
                    );
                    return Err(msg);
                }

                // Re-lock succeeded: clear in-memory pending journal & tiny WAL sidecar!
                let _ = self.db.remove_pending_relock(&email, &batch_dks);
                self.clear_pending_relock_wal();

                matched = target_indices
                    .iter()
                    .filter(|&&i| snap.items[i].takes_up_space.is_some())
                    .count();
                if round_idx == 0 {
                    checked = (checked + batch_idxs.len()).min(total_to_check);
                } else {
                    checked = matched;
                }

                // 5. Update in-memory totals immediately and checkpoint snapshot every 4 batches or 8s
                let pending_cnt = self.db.count_pending_relock(&email).unwrap_or(0);
                snap = Self::build_locked_snapshot(snap.items, Database::now_ms(), false, pending_cnt);
                batches_since_checkpoint += 1;
                snapshot_dirty = true;
                if batches_since_checkpoint >= SNAPSHOT_CHECKPOINT_BATCHES
                    || last_checkpoint.elapsed() >= Duration::from_secs(SNAPSHOT_CHECKPOINT_SECS)
                {
                    self.save_locked_folder_snapshot(&email, &snap).await;
                    batches_since_checkpoint = 0;
                    last_checkpoint = std::time::Instant::now();
                    snapshot_dirty = false;
                }

                self.emit(
                    "locked:probe_progress",
                    json!({
                        "phase": "progress",
                        "checked": checked,
                        "matched": matched,
                        "total": total_to_check,
                        "batchSize": batch_dks.len(),
                        "spaceConsumingCount": snap.space_consuming_count,
                        "spaceConsumingBytes": snap.space_consuming_bytes,
                    }),
                );
            }

            if stopped || (round_idx > 0 && round_newly_resolved == 0) {
                break;
            }
        }

        if snapshot_dirty {
            self.save_locked_folder_snapshot(&email, &snap).await;
        }
        let _ = self.db.flush_encrypted(&self.vault, false);

        let unresolved_after_all = target_indices
            .iter()
            .filter(|&&i| snap.items[i].takes_up_space.is_none())
            .count();
        if unresolved_after_all > 0 && !stopped {
            warning = Some(format!(
                "Quota scan finished, but {} item(s) still did not return storage quota metadata from Google Photos (click Scan Quota again later to retry).",
                unresolved_after_all
            ));
        }

        // 6. Refresh fresh `nMFwOc` keys & thumb URLs after bulk unlock/re-lock roundtrip and merge
        // our probed quota. Skip the full multi-page refresh for small targeted scans (<= 50 items)
        // so single/few-item quota checks finish in ~1-2 seconds instead of ~40s; any rotated key
        // self-heals lazily on access.
        if checked > 0 && (!is_targeted || checked > 50) {
            self.emit(
                "locked:probe_progress",
                json!({
                    "phase": "refreshing",
                    "checked": checked,
                    "matched": matched,
                    "total": total_to_check,
                    "spaceConsumingCount": snap.space_consuming_count,
                    "spaceConsumingBytes": snap.space_consuming_bytes,
                }),
            );
            match self.fetch_all_locked_folder_pages(&email, false).await {
                Ok((mut fresh_items, _)) => {
                    Self::merge_cached_locked_quota(&mut fresh_items, &snap.items);
                    if !rescan_all {
                        let quota_map = self.load_locked_quota_map(&email).await;
                        Self::apply_locked_quota_map(&mut fresh_items, &quota_map);
                    }
                    self.register_ephemeral_thumbs(&email, &fresh_items).await;
                    let pending_cnt = self.db.count_pending_relock(&email).unwrap_or(0);
                    snap = Self::build_locked_snapshot(
                        fresh_items,
                        Database::now_ms(),
                        false,
                        pending_cnt,
                    );
                    self.save_locked_folder_snapshot(&email, &snap).await;
                }
                Err(e) => {
                    warning = Some(format!("Quota scan finished, but refreshing Locked Folder keys failed: {e}"));
                }
            }
        }

        let pending_relock_count = self.db.count_pending_relock(&email).unwrap_or(0);
        snap.pending_relock_count = pending_relock_count;

        self.emit(
            "locked:synced",
            json!({
                "totalCount": snap.total_count,
                "spaceConsumingCount": snap.space_consuming_count,
                "spaceConsumingBytes": snap.space_consuming_bytes,
                "quotaMetadataAvailable": snap.quota_metadata_available,
                "checkedCount": snap.checked_count,
                "pendingRelockCount": snap.pending_relock_count,
            }),
        );

        if checked > 0 && !stopped && !is_targeted {
            self.emit(
                "locked:probe_done",
                json!({
                    "checked": checked,
                    "matched": matched,
                    "spaceConsumingCount": snap.space_consuming_count,
                    "spaceConsumingBytes": snap.space_consuming_bytes,
                }),
            );
        }

        Ok(LockedQuotaProbeResult {
            snapshot: snap,
            checked,
            matched,
            total_to_check,
            stopped,
            pending_relock_count,
            warning,
        })
    }

    fn apply_bulk_info_to_item(
        it: &mut crate::rpc::types::MediaItem,
        info: &crate::rpc::types::BulkMediaInfo,
    ) {
        if let Some(ref fnm) = info.file_name {
            if !fnm.trim().is_empty() {
                it.file_name = Some(fnm.clone());
            }
        }
        if info.description_full.is_some() {
            it.description_full = info.description_full.clone();
        }
        if info.size.is_some() {
            it.size = info.size;
        }
        if info.takes_up_space.is_some() {
            it.takes_up_space = info.takes_up_space;
        }
        if info.space_taken.is_some() {
            it.space_taken = info.space_taken;
        }
        if info.is_original_quality.is_some() {
            it.is_original_quality = info.is_original_quality;
        }
        if it.timestamp.is_none() {
            it.timestamp = info.timestamp;
        }
        if it.timezone_offset.is_none() {
            it.timezone_offset = info.timezone_offset;
        }
        if it.creation_timestamp.is_none() {
            it.creation_timestamp = info.creation_timestamp;
        }
    }

    pub async fn list_trash_page_enriched(
        &self,
        page_id: Option<String>,
    ) -> Result<crate::rpc::types::TrashPage, String> {
        let email = self.active_email()?;
        let pid = page_id.filter(|s| !s.trim().is_empty());
        let is_first_page = pid.is_none();
        let mut page = self
            .rpc_with_refresh(&email, move |rpc| {
                let p = pid.clone();
                async move { rpc.get_trash_items(p.as_deref()).await }
            })
            .await?;
        if is_first_page {
            let has_more = page
                .next_page_id
                .as_deref()
                .is_some_and(|s| !s.is_empty());
            self.update_sidebar_trash_badge(&email, page.items.len(), has_more)
                .await;
        }
        self.register_ephemeral_thumbs(&email, &page.items).await;
        self.enrich_cloud_media_items(&email, &mut page.items).await;
        if is_first_page {
            let snap = TrashCacheSnapshot {
                total_count: page.items.len(),
                items: page.items.clone(),
                next_page_id: page.next_page_id.clone().filter(|s| !s.is_empty()),
                synced_at_ms: Database::now_ms(),
                from_cache: false,
            };
            self.save_trash_snapshot(&email, &snap).await;
        }
        Ok(page)
    }

    pub async fn list_locked_folder_page_enriched(
        &self,
        page_id: Option<String>,
    ) -> Result<crate::rpc::types::LockedFolderPage, String> {
        self.ensure_locked_folder_unlocked()?;
        let email = self.active_email()?;
        let pid = page_id.filter(|s| !s.trim().is_empty());
        let mut page = self
            .rpc_with_refresh(&email, move |rpc| {
                let p = pid.clone();
                async move { rpc.get_locked_folder_items(p.as_deref()).await }
            })
            .await?;
        self.register_ephemeral_thumbs(&email, &page.items).await;
        self.enrich_cloud_media_items_with_progress(&email, &mut page.items, true, None)
            .await;
        Ok(page)
    }

    pub async fn start_locked_folder_reclaim(
        self: &Arc<Self>,
        media_keys: Option<Vec<String>>,
        force_all: bool,
    ) -> Result<crate::db::ReclaimJobRecord, String> {
        self.ensure_locked_folder_unlocked()?;
        let email = self.active_email()?;
        if self
            .secrets
            .load_web_session(&email)
            .map_err(|e| e.to_string())?
            .is_none()
        {
            return Err(format!("No web session saved for {email}. Sign in via Google first."));
        }

        // Reuse fresh locked folder cache (< 60s) or sync full metadata once
        let cached = self.get_locked_folder_cache_unchecked().await.unwrap_or_default();
        let now = Database::now_ms();
        let snap = if !cached.items.is_empty() && now - cached.synced_at_ms < 60_000 {
            cached
        } else {
            self.sync_locked_folder_full().await?
        };
        let mut all_items = snap.items;
        let has_explicit_selection = media_keys.as_ref().is_some_and(|k| !k.is_empty());

        if let Some(ref keys) = media_keys {
            if !keys.is_empty() {
                let allow: std::collections::HashSet<&str> =
                    keys.iter().map(|s| s.as_str()).collect();
                all_items.retain(|it| allow.contains(it.media_key.as_str()));
            }
        }
        if all_items.is_empty() {
            return Err("No items found in Locked Folder.".to_string());
        }

        self.register_ephemeral_thumbs(&email, &all_items).await;

        let any_quota_known = snap.quota_metadata_available
            || all_items.iter().any(|it| it.takes_up_space.is_some());

        if !has_explicit_selection && !any_quota_known && !force_all {
            return Err(format!(
                "QUOTA_METADATA_UNAVAILABLE: Google Photos did not return per-item storage quota flags for Locked Folder ({} items). Confirm Reclaim All to process all Locked Folder items, or select specific items.",
                all_items.len()
            ));
        }

        let seeds: Vec<crate::db::PhotoRecord> = all_items
            .into_iter()
            .filter(|it| {
                if any_quota_known {
                    // Strict quota filtering: ONLY process items verified as taking up storage
                    it.takes_up_space == Some(true)
                } else {
                    // Explicit selection or user-confirmed force_all when Google withholds quota flags
                    it.takes_up_space != Some(false)
                }
            })
            .map(|it| {
                let is_video = it.duration.unwrap_or(0) > 0;
                let ext = if is_video { "mp4" } else { "jpg" };
                let filename = it
                    .file_name
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("{}.{ext}", it.media_key));
                let size_bytes = it.size.unwrap_or(0);
                let space_taken = it.space_taken.unwrap_or(size_bytes);
                crate::db::PhotoRecord {
                    account_email: email.clone(),
                    media_key: it.media_key,
                    dedup_key: it.dedup_key.unwrap_or_default(),
                    filename,
                    thumb_url: it.thumb.unwrap_or_default(),
                    res_width: it.res_width.unwrap_or(0),
                    res_height: it.res_height.unwrap_or(0),
                    timestamp_ms: it.timestamp.or(it.creation_timestamp).unwrap_or(0),
                    timezone_offset_ms: it.timezone_offset.unwrap_or(25_200_000),
                    creation_timestamp_ms: it.creation_timestamp.or(it.timestamp).unwrap_or(0),
                    size_bytes,
                    takes_up_space: it.takes_up_space.or(Some(true)),
                    space_taken,
                    is_original_quality: it.is_original_quality,
                    is_archived: false,
                    is_favorite: false,
                    is_video,
                    duration_ms: it.duration.unwrap_or(0),
                    is_live_photo: false,
                    is_owned: true,
                    sha1_hex: None,
                    dhash_hex: None,
                    albums: Vec::new(),
                }
            })
            .collect();

        if seeds.is_empty() {
            return Err("No space-consuming items found in Locked Folder.".to_string());
        }
        let job = self
            .db
            .create_reclaim_job_with_locked(&email, &seeds, true)
            .map_err(|e| e.to_string())?;
        self.spawn_reclaim_job(job.id.clone(), false, false)?;
        Ok(job)
    }

    /// Streamlined Smart Reclaim for Locked Folder (1-pass unlock -> filter -> reclaim -> re-lock):
    /// Processes Locked Folder in micro-batches of 20 items:
    ///   - Zero-quota items (`takes_up_space == Some(false)`) are IMMEDIATELY moved back into
    ///     Locked Folder (`StLnCe`) and skipped (never downloaded, trashed, or re-uploaded).
    ///   - Space-consuming items (`takes_up_space == Some(true)`) stay unlocked with their full
    ///     metadata (real filename, size, active normal `media_key`), recorded in crash-safe
    ///     `locked_probe_pending`, and are launched straight into the Reclaimer job (`is_locked=true`),
    ///     which downloads -> fixes EXIF -> trashes -> empties Trash -> re-uploads zero-quota ->
    ///     automatically moves every re-uploaded copy back into Locked Folder (`StLnCe`).
    pub async fn smart_reclaim_locked_folder(
        self: &Arc<Self>,
    ) -> Result<crate::db::ReclaimJobRecord, String> {
        struct ProbeGuard(Arc<AtomicBool>);
        impl Drop for ProbeGuard {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }

        if self
            .locked_probe_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("A Locked Folder quota scan is already running.".to_string());
        }
        let _guard = ProbeGuard(self.locked_probe_running.clone());
        self.locked_probe_stop.store(false, Ordering::SeqCst);

        let email = self.active_email()?;
        self.ensure_locked_folder_unlocked()?;
        if self
            .secrets
            .load_web_session(&email)
            .map_err(|e| e.to_string())?
            .is_none()
        {
            return Err(format!("No web session saved for {email}. Sign in via Google first."));
        }

        let pre_recover = self.recover_pending_relock().await?;
        if pre_recover.remaining > 0 {
            return Err(format!(
                "Cannot start Smart Reclaim: {} item(s) from a previous interrupted run still need to be moved back into Locked Folder. Re-authorize Locked Folder and click 'Re-lock Pending Items' first. ({})",
                pre_recover.remaining,
                pre_recover.error.unwrap_or_default()
            ));
        }

        let mut snap = self.get_locked_folder_cache_unchecked().await.unwrap_or_default();
        if snap.items.is_empty() {
            snap = self.sync_locked_folder_full().await?;
        }
        if snap.items.is_empty() {
            return Err("No items found in Locked Folder.".to_string());
        }

        let target_indices: Vec<usize> = snap
            .items
            .iter()
            .enumerate()
            .filter_map(|(idx, it)| {
                let has_dk = it
                    .dedup_key
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty());
                if !has_dk {
                    return None;
                }
                // If an item was already verified as zero-quota in an earlier scan, skip it without unlocking!
                if it.takes_up_space == Some(false) {
                    return None;
                }
                Some(idx)
            })
            .collect();

        let total_to_check = target_indices.len();
        if total_to_check == 0 {
            return Err("All Locked Folder items are already zero-quota (0 items use storage).".to_string());
        }

        const BATCH_SIZE: usize = 100;
        const SNAPSHOT_CHECKPOINT_BATCHES: usize = 2;
        const SNAPSHOT_CHECKPOINT_SECS: u64 = 8;
        let mut checked = 0usize;
        let mut skipped_zero_quota = 0usize;
        let mut space_items: Vec<crate::rpc::types::MediaItem> = Vec::new();
        let mut space_bytes_found = 0i64;
        let mut kept_unlocked_dks: Vec<String> = Vec::new();
        let mut batches_since_checkpoint = 0usize;
        let mut last_checkpoint = std::time::Instant::now();
        let mut snapshot_dirty = false;

        for batch_idxs in target_indices.chunks(BATCH_SIZE) {
            if self.locked_probe_stop.load(Ordering::SeqCst) {
                // Safely re-lock any space-consuming items that were unlocked during this cancelled pass
                let _ = self.db.flush_encrypted(&self.vault, true);
                self.clear_pending_relock_wal();
                let _ = self.recover_pending_relock().await;
                self.save_locked_folder_snapshot(&email, &snap).await;
                return Err("Smart Reclaim stopped by user. All items have been safely moved back to Locked Folder.".to_string());
            }

            let mut seen_dks = std::collections::HashSet::new();
            let mut batch_dks: Vec<String> = Vec::with_capacity(batch_idxs.len());
            for &i in batch_idxs {
                if let Some(ref dk) = snap.items[i].dedup_key {
                    let t = dk.trim();
                    if !t.is_empty() && seen_dks.insert(t.to_string()) {
                        batch_dks.push(t.to_string());
                    }
                }
            }
            if batch_dks.is_empty() {
                continue;
            }

            // 1. Record in crash-safe WAL + SQLite BEFORE unlock (no multi-MB DB flush per batch)
            self.db
                .add_pending_relock(&email, &batch_dks, "smart_reclaim")
                .map_err(|e| e.to_string())?;
            let mut wal_dks = kept_unlocked_dks.clone();
            wal_dks.extend(batch_dks.iter().cloned());
            self.write_pending_relock_wal(&email, &wal_dks, "smart_reclaim")?;

            self.emit(
                "locked:probe_progress",
                json!({
                    "phase": "unlocking",
                    "checked": checked,
                    "matched": space_items.len(),
                    "skipped": skipped_zero_quota,
                    "total": total_to_check,
                    "batchSize": batch_dks.len(),
                    "spaceConsumingCount": space_items.len(),
                    "spaceConsumingBytes": space_bytes_found,
                }),
            );

            // 2. Temporarily unlock micro-batch (Pp2Xxe)
            let unlock_dks = batch_dks.clone();
            if let Err(err) = self
                .rpc_with_refresh(&email, move |rpc| {
                    let d = unlock_dks.clone();
                    async move { rpc.remove_from_locked_folder(&d).await }
                })
                .await
            {
                if let Some((kind, _)) = classify_auth_or_account_error(&err, None) {
                    if matches!(kind, "rapt_required" | "session_expired") {
                        let _ = self.db.remove_pending_relock(&email, &batch_dks);
                    }
                }
                let _ = self.db.flush_encrypted(&self.vault, true);
                self.clear_pending_relock_wal();
                self.save_locked_folder_snapshot(&email, &snap).await;
                return Err(err);
            }

            // 3. Query quota & active normal media_key while unlocked via swbisb -> EWgK9e (+ EzkLib fallback)
            self.emit(
                "locked:probe_progress",
                json!({
                    "phase": "checking",
                    "checked": checked,
                    "matched": space_items.len(),
                    "skipped": skipped_zero_quota,
                    "total": total_to_check,
                    "batchSize": batch_dks.len(),
                    "spaceConsumingCount": space_items.len(),
                    "spaceConsumingBytes": space_bytes_found,
                }),
            );

            let active_normal_mk = self
                .resolve_unlocked_batch_quota(
                    &email,
                    &mut snap.items,
                    batch_idxs,
                    &[0, 350, 900, 1600],
                )
                .await;

            // 4. Split: zero-quota -> re-lock & skip immediately; space-consuming -> queue for reclaim!
            // Unresolved items (takes_up_space == None) are re-locked safely WITHOUT counting as zero-quota.
            let mut to_relock_skip: Vec<String> = Vec::new();
            for &i in batch_idxs {
                let it = &snap.items[i];
                if it.takes_up_space == Some(true) {
                    let mut seed_item = it.clone();
                    if let Some(nmk) = active_normal_mk.get(&i) {
                        seed_item.media_key = nmk.clone();
                    }
                    if let Some(ref dk) = seed_item.dedup_key {
                        let t = dk.trim();
                        if !t.is_empty() {
                            kept_unlocked_dks.push(t.to_string());
                        }
                    }
                    space_bytes_found += seed_item.space_taken.or(seed_item.size).unwrap_or(0).max(0);
                    space_items.push(seed_item);
                } else {
                    if let Some(ref dk) = it.dedup_key {
                        if !dk.trim().is_empty() {
                            to_relock_skip.push(dk.clone());
                        }
                    }
                    if it.takes_up_space == Some(false) {
                        skipped_zero_quota += 1;
                    }
                }
            }

            if !to_relock_skip.is_empty() {
                self.emit(
                    "locked:probe_progress",
                    json!({
                        "phase": "relocking",
                        "checked": checked,
                        "matched": space_items.len(),
                        "skipped": skipped_zero_quota,
                        "total": total_to_check,
                        "batchSize": to_relock_skip.len(),
                        "spaceConsumingCount": space_items.len(),
                        "spaceConsumingBytes": space_bytes_found,
                    }),
                );
                let mut relocked = false;
                let mut last_err = String::new();
                for attempt in 0..3u64 {
                    let req = to_relock_skip.clone();
                    match self
                        .rpc_with_refresh(&email, move |rpc| {
                            let d = req.clone();
                            async move { rpc.move_to_locked_folder(&d).await }
                        })
                        .await
                    {
                        Ok(()) => {
                            relocked = true;
                            break;
                        }
                        Err(e) => {
                            last_err = e;
                            if attempt < 2 {
                                tokio::time::sleep(Duration::from_millis(700 * (attempt + 1))).await;
                            }
                        }
                    }
                }
                if !relocked {
                    let _ = self.db.flush_encrypted(&self.vault, true);
                    self.clear_pending_relock_wal();
                    let pending_cnt = self.db.count_pending_relock(&email).unwrap_or(to_relock_skip.len());
                    snap = Self::build_locked_snapshot(snap.items, Database::now_ms(), false, pending_cnt);
                    self.save_locked_folder_snapshot(&email, &snap).await;
                    return Err(format!(
                        "Re-locking {} skipped zero-quota item(s) failed ({}). Re-authorize Locked Folder and click 'Re-lock Pending Items' to move all pending items back.",
                        pending_cnt, last_err
                    ));
                }
                let _ = self.db.remove_pending_relock(&email, &to_relock_skip);
            }
            let _ = self.write_pending_relock_wal(&email, &kept_unlocked_dks, "smart_reclaim");

            checked += batch_idxs.len();
            let pending_cnt = self.db.count_pending_relock(&email).unwrap_or(0);
            snap = Self::build_locked_snapshot(snap.items, Database::now_ms(), false, pending_cnt);
            batches_since_checkpoint += 1;
            snapshot_dirty = true;
            if batches_since_checkpoint >= SNAPSHOT_CHECKPOINT_BATCHES
                || last_checkpoint.elapsed() >= Duration::from_secs(SNAPSHOT_CHECKPOINT_SECS)
            {
                self.save_locked_folder_snapshot(&email, &snap).await;
                batches_since_checkpoint = 0;
                last_checkpoint = std::time::Instant::now();
                snapshot_dirty = false;
            }

            self.emit(
                "locked:probe_progress",
                json!({
                    "phase": "progress",
                    "checked": checked,
                    "matched": space_items.len(),
                    "skipped": skipped_zero_quota,
                    "total": total_to_check,
                    "batchSize": batch_dks.len(),
                    "spaceConsumingCount": space_items.len(),
                    "spaceConsumingBytes": space_bytes_found,
                }),
            );
        }

        if snapshot_dirty {
            self.save_locked_folder_snapshot(&email, &snap).await;
        }
        let _ = self.db.flush_encrypted(&self.vault, true);
        self.clear_pending_relock_wal();

        if space_items.is_empty() {
            return Err("All Locked Folder items are already zero-quota (0 items use storage).".to_string());
        }

        self.register_ephemeral_thumbs(&email, &space_items).await;

        let seeds: Vec<crate::db::PhotoRecord> = space_items
            .into_iter()
            .map(|it| {
                let is_video = it.duration.unwrap_or(0) > 0;
                let ext = if is_video { "mp4" } else { "jpg" };
                let filename = it
                    .file_name
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("{}.{ext}", it.media_key));
                let size_bytes = it.size.unwrap_or(0);
                let space_taken = it.space_taken.unwrap_or(size_bytes);
                crate::db::PhotoRecord {
                    account_email: email.clone(),
                    media_key: it.media_key,
                    dedup_key: it.dedup_key.unwrap_or_default(),
                    filename,
                    thumb_url: it.thumb.unwrap_or_default(),
                    res_width: it.res_width.unwrap_or(0),
                    res_height: it.res_height.unwrap_or(0),
                    timestamp_ms: it.timestamp.or(it.creation_timestamp).unwrap_or(0),
                    timezone_offset_ms: it.timezone_offset.unwrap_or(25_200_000),
                    creation_timestamp_ms: it.creation_timestamp.or(it.timestamp).unwrap_or(0),
                    size_bytes,
                    takes_up_space: Some(true),
                    space_taken,
                    is_original_quality: it.is_original_quality,
                    is_archived: false,
                    is_favorite: false,
                    is_video,
                    duration_ms: it.duration.unwrap_or(0),
                    is_live_photo: false,
                    is_owned: true,
                    sha1_hex: None,
                    dhash_hex: None,
                    albums: Vec::new(),
                }
            })
            .collect();

        let job = self
            .db
            .create_reclaim_job_with_locked(&email, &seeds, true)
            .map_err(|e| e.to_string())?;
        self.spawn_reclaim_job(job.id.clone(), false, false)?;
        Ok(job)
    }

    pub async fn register_ephemeral_thumbs(
        &self,
        email: &str,
        items: &[crate::rpc::types::MediaItem],
    ) {
        let mut guard = self.ephemeral_thumbs.lock().await;
        if guard.len() > 15_000 {
            guard.clear();
        }
        let mut dur_guard = self.ephemeral_video_durations.lock().await;
        if dur_guard.len() > 15_000 {
            dur_guard.clear();
        }
        for it in items {
            if !it.media_key.is_empty() {
                if let Some(ref url) = it.thumb {
                    if !url.trim().is_empty() {
                        guard.insert(it.media_key.clone(), (email.to_string(), url.clone()));
                    }
                }
                if let Some(dur) = it.duration {
                    if dur > 0 {
                        dur_guard.insert(it.media_key.clone(), dur);
                    }
                }
            }
        }
    }

    /// Fetches a Google Photos thumbnail (or full-resolution photo when `full = true`).
    /// Never caches non-image responses (e.g. HTML sign-in redirects) to disk.
    pub async fn fetch_or_cache_thumb(
        &self,
        raw_media_key: &str,
        w: u32,
        h: u32,
        crop: bool,
        full: bool,
    ) -> Result<(Vec<u8>, String), String> {
        if self.vault.is_locked() {
            return Err("Vault is locked".into());
        }
        let decoded = urlencoding::decode(raw_media_key)
            .map(|s| s.into_owned())
            .unwrap_or_else(|_| raw_media_key.to_string());
        let safe_key = sanitize_thumb_key(&decoded);
        if safe_key.is_empty() {
            return Err("Invalid media key".into());
        }
        let want_original = full && (w >= 4096 || h >= 4096);
        let cw = w.clamp(64, 2048);
        let ch = h.clamp(64, 2048);
        let suffix = if crop { "c" } else { "n" };
        let file_name = if want_original {
            format!("{safe_key}_full.bin")
        } else if full {
            format!("{safe_key}_v{cw}x{ch}.bin")
        } else {
            format!("{safe_key}_{cw}x{ch}_{suffix}.bin")
        };

        // Fast-path: check active account's partitioned cache folder first (zero DB query)
        let active_hint = self.active_email().ok();
        if let Some(ref active_em) = active_hint {
            let fast_dir = if full {
                self.media_cache_dir_for(active_em)
            } else {
                self.thumbs_cache_dir_for(active_em)
            };
            let fast_path = fast_dir.join(&file_name);
            if let Ok(raw_bytes) = tokio::fs::read(&fast_path).await {
                if let Ok(bytes) = self.vault.decrypt_or_plain(&raw_bytes) {
                    let mime = sniff_image_mime(&bytes);
                    if !bytes.is_empty() && mime != "application/octet-stream" {
                        return Ok((bytes, mime.to_string()));
                    }
                }
                let _ = tokio::fs::remove_file(&fast_path).await;
            }
        }
        // Fallback read from legacy flat cache dir (pre-partition files)
        let legacy_dir = if full {
            self.media_cache_dir()
        } else {
            self.thumbs_cache_dir()
        };
        let legacy_path = legacy_dir.join(&file_name);
        if let Ok(raw_bytes) = tokio::fs::read(&legacy_path).await {
            if let Ok(bytes) = self.vault.decrypt_or_plain(&raw_bytes) {
                let mime = sniff_image_mime(&bytes);
                if !bytes.is_empty() && mime != "application/octet-stream" {
                    return Ok((bytes, mime.to_string()));
                }
            }
            let _ = tokio::fs::remove_file(&legacy_path).await;
        }

        // Resolve owning account + base URL so cache writes go strictly to that account's folder
        let (email, base_url) = match self.db.get_media_thumb(&decoded).map_err(|e| e.to_string())? {
            Some(pair) => pair,
            None => {
                let cached = self.ephemeral_thumbs.lock().await.get(&decoded).cloned();
                match cached {
                    Some(pair) => pair,
                    None => {
                        let email = self.active_email()?;
                        let mk_req = decoded.clone();
                        let info = self
                            .rpc_with_refresh(&email, move |rpc| {
                                let k = mk_req.clone();
                                async move { rpc.get_item_info(&k, None, None).await }
                            })
                            .await?;
                        let url = info
                            .thumb
                            .filter(|u| !u.trim().is_empty())
                            .or_else(|| info.download_url.filter(|u| !u.trim().is_empty()))
                            .ok_or_else(|| "Thumbnail not found in cache".to_string())?;
                        {
                            let mut guard = self.ephemeral_thumbs.lock().await;
                            if guard.len() > 400 {
                                guard.clear();
                            }
                            guard.insert(decoded.clone(), (email.clone(), url.clone()));
                        }
                        (email, url)
                    }
                }
            }
        };

        let target_dir = if full {
            self.media_cache_dir_for(&email)
        } else {
            self.thumbs_cache_dir_for(&email)
        };
        let cache_path = target_dir.join(&file_name);

        // If item belongs to a non-active account, check its partitioned cache folder now
        if active_hint
            .as_deref()
            .is_none_or(|a| !a.eq_ignore_ascii_case(&email))
        {
            if let Ok(raw_bytes) = tokio::fs::read(&cache_path).await {
                if let Ok(bytes) = self.vault.decrypt_or_plain(&raw_bytes) {
                    let mime = sniff_image_mime(&bytes);
                    if !bytes.is_empty() && mime != "application/octet-stream" {
                        return Ok((bytes, mime.to_string()));
                    }
                }
                let _ = tokio::fs::remove_file(&cache_path).await;
            }
        }

        // Singleflight deduplication: coalesce concurrent requests for the exact same cache file.
        let inflight_key = cache_path.to_string_lossy().into_owned();
        let leader_notify = loop {
            let existing = {
                let mut map = self.thumb_inflight.lock().await;
                if let Some(n) = map.get(&inflight_key) {
                    Some(n.clone())
                } else {
                    let n = Arc::new(tokio::sync::Notify::new());
                    map.insert(inflight_key.clone(), n.clone());
                    None
                }
            };
            if let Some(wait_notify) = existing {
                wait_notify.notified().await;
                if let Ok(raw_bytes) = tokio::fs::read(&cache_path).await {
                    if let Ok(bytes) = self.vault.decrypt_or_plain(&raw_bytes) {
                        let mime = sniff_image_mime(&bytes);
                        if !bytes.is_empty() && mime != "application/octet-stream" {
                            return Ok((bytes, mime.to_string()));
                        }
                    }
                }
                continue;
            }
            break self
                .thumb_inflight
                .lock()
                .await
                .get(&inflight_key)
                .cloned();
        };

        struct InflightGuard {
            map: Arc<Mutex<HashMap<String, Arc<tokio::sync::Notify>>>>,
            key: String,
            notify: Option<Arc<tokio::sync::Notify>>,
        }
        impl Drop for InflightGuard {
            fn drop(&mut self) {
                let map = self.map.clone();
                let key = std::mem::take(&mut self.key);
                let notify = self.notify.take();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        let mut guard = map.lock().await;
                        guard.remove(&key);
                        drop(guard);
                        if let Some(n) = notify {
                            n.notify_waiters();
                        }
                    });
                } else if let Some(n) = notify {
                    n.notify_waiters();
                }
            }
        }
        let _inflight_guard = InflightGuard {
            map: self.thumb_inflight.clone(),
            key: inflight_key,
            notify: leader_notify,
        };

        if base_url.trim().is_empty() {
            return Err("Empty thumbnail URL".into());
        }
        let target_url = if base_url.contains('=') {
            base_url
        } else if want_original {
            format!("{base_url}=s0")
        } else if full {
            // Request WebP (-rw) for Lightbox screen previews: 35-55% smaller than JPEG on 10 MB/s pipes
            format!("{base_url}=w{cw}-h{ch}-no-rw")
        } else if crop {
            format!("{base_url}=w{cw}-h{ch}-c-no-rw")
        } else {
            format!("{base_url}=w{cw}-h{ch}-no-rw")
        };

        struct PriorityFetchGuard(Arc<AtomicUsize>);
        impl Drop for PriorityFetchGuard {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::Relaxed);
            }
        }

        // Dedicated high-priority lane for Lightbox full-res photos (`full = true`):
        // NEVER waits behind queued grid thumbnails, and briefly pauses low-priority thumbnails so
        // 100% of bandwidth goes to the photo the user just clicked!
        let _priority_guard = if full {
            self.active_priority_fetches.fetch_add(1, Ordering::Relaxed);
            Some(PriorityFetchGuard(self.active_priority_fetches.clone()))
        } else {
            // Yield while a Lightbox photo/video is actively downloading (capped at 2.5s)
            for _ in 0..62 {
                if self.active_priority_fetches.load(Ordering::Relaxed) == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            None
        };

        let _permit = if full {
            self.full_media_semaphore
                .acquire()
                .await
                .map_err(|e| e.to_string())?
        } else {
            self.thumb_semaphore
                .acquire()
                .await
                .map_err(|e| e.to_string())?
        };

        for attempt in 0..2 {
            let client = self.ensure_media_client(&email, attempt == 1).await?;
            let resp = client
                .get(&target_url)
                .header(USER_AGENT, THUMB_UA)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                if attempt == 0 {
                    continue;
                }
                return Err(format!("Upstream thumbnail HTTP {}", resp.status()));
            }
            use futures_util::StreamExt;
            let mut bytes = Vec::with_capacity(
                resp.content_length().unwrap_or(0).min(64 * 1024 * 1024) as usize,
            );
            let mut stream = resp.bytes_stream();
            while let Some(chunk_res) = stream.next().await {
                let chunk = chunk_res.map_err(|e| e.to_string())?;
                self.bandwidth.download.record(chunk.len());
                bytes.extend_from_slice(&chunk);
            }
            let mime = sniff_image_mime(&bytes);
            if !bytes.is_empty() && mime != "application/octet-stream" {
                if !full || bytes.len() <= MAX_CACHE_SINGLE_PHOTO_BYTES {
                    let _ = tokio::fs::create_dir_all(&target_dir).await;
                    self.ensure_account_cache_tag(&email);
                    if let Ok(enc) = self.vault.encrypt_bytes(&bytes) {
                        if tokio::fs::write(&cache_path, enc).await.is_ok() {
                            self.note_cache_write();
                        }
                    }
                }
                return Ok((bytes, mime.to_string()));
            }
            // Likely HTML redirect to sign-in — refresh cookies and retry once
        }

        Err("Upstream did not return a valid image (try signing in again)".into())
    }

    async fn resolve_video_stream_candidates(
        &self,
        email: &str,
        media_key: &str,
        force_refresh: bool,
    ) -> Result<Vec<String>, String> {
        let cache_key = format!("{}:{}", email.trim().to_lowercase(), media_key);
        let now = Database::now_ms();
        if !force_refresh {
            if let Some((cached_at, urls)) = self.media_stream_cache.lock().await.get(&cache_key) {
                if !urls.is_empty() && now - *cached_at < 600_000 {
                    return Ok(urls.clone());
                }
            }
        }

        let mk_for_rpc = media_key.to_string();
        let info_res = self
            .rpc_with_refresh(email, move |rpc| {
                let mk = mk_for_rpc.clone();
                async move { rpc.get_item_info(&mk, None, None).await }
            })
            .await;

        let mut candidates: Vec<String> = Vec::new();
        let mut push_unique = |u: String| {
            let trimmed = u.trim().to_string();
            if !trimmed.is_empty() && !candidates.iter().any(|x| x == &trimmed) {
                candidates.push(trimmed);
            }
        };

        if let Ok(info) = info_res {
            let preferred_itags: Vec<i64> = {
                let mut picked: Vec<i64> = Vec::new();
                for itag in [37_i64, 22, 18] {
                    if info.video_formats.contains(&itag) {
                        picked.push(itag);
                    }
                }
                if picked.is_empty() {
                    vec![37, 22, 18]
                } else {
                    picked
                }
            };

            if let Some(ref thumb) = info.thumb {
                if !thumb.contains('=') {
                    for itag in &preferred_itags {
                        push_unique(format!("{thumb}=m{itag}"));
                    }
                }
            }
            if let Some(ref base) = info.video_stream_base_url {
                if !base.contains('=') {
                    for itag in [37_i64, 22] {
                        push_unique(format!("{base}=m{itag}"));
                    }
                }
            }
            if let Some(dl) = info.download_url {
                push_unique(dl);
            }
            if let Some(dl_orig) = info.download_original_url {
                push_unique(dl_orig);
            }
            if let Some(ref thumb) = info.thumb {
                if !thumb.contains('=') {
                    push_unique(format!("{thumb}=dv"));
                }
            }
        }

        drop(push_unique);

        if candidates.is_empty() {
            if let Ok(Some((_, db_thumb))) = self.db.get_media_thumb(media_key) {
                let db_thumb = db_thumb.trim();
                if !db_thumb.is_empty() && !db_thumb.contains('=') {
                    candidates.push(format!("{db_thumb}=m22"));
                    candidates.push(format!("{db_thumb}=m37"));
                    candidates.push(format!("{db_thumb}=dv"));
                }
            }
        }

        // Locked Folder / Trash / ephemeral videos: Google does NOT transcode Locked Folder videos
        // into =m37/=m22/=m18, so try FIFE `=dv` (HTTP 200 video/mp4) and `pLFTfd(/lockedfolder)`.
        if candidates.is_empty() {
            let mut effective_mk = media_key.to_string();
            let mut locked_thumb = if force_refresh {
                None
            } else {
                self.ephemeral_thumb_url(media_key).await
            };
            let mut cached_dk: Option<String> = None;
            if let Ok(cached) = self.get_locked_folder_cache().await {
                if let Some(it) = cached.items.iter().find(|x| x.media_key == media_key) {
                    if locked_thumb.is_none() {
                        locked_thumb = it.thumb.clone();
                    }
                    cached_dk = it.dedup_key.clone();
                }
            }
            // On retry (force_refresh=true), refresh live nMFwOc by dedup_key so stale Locked Folder
            // media_keys or expired FIFE URLs self-heal automatically.
            if force_refresh {
                if let Some(ref dk) = cached_dk {
                    if let Some((live_mk, live_thumb)) = self
                        .resolve_live_locked_item_by_dedup_key(email, dk, true)
                        .await
                    {
                        effective_mk = live_mk;
                        if live_thumb.is_some() {
                            locked_thumb = live_thumb;
                        }
                    }
                }
            }
            if let Some(eph) = locked_thumb {
                let t = eph.trim();
                if !t.is_empty() {
                    if t.contains('=') {
                        candidates.push(t.to_string());
                    } else {
                        candidates.push(format!("{t}=dv"));
                    }
                }
            }
            let mk_dl = effective_mk;
            if let Ok(Some(signed)) = self
                .rpc_with_refresh(email, move |rpc| {
                    let k = mk_dl.clone();
                    async move { rpc.get_download_url_locked(&[k]).await }
                })
                .await
            {
                if !signed.trim().is_empty() && !candidates.iter().any(|u| u == &signed) {
                    candidates.push(signed);
                }
            }
        }

        if candidates.is_empty() {
            return Err("No stream URL available for this video".to_string());
        }

        {
            let mut cache = self.media_stream_cache.lock().await;
            if cache.len() >= 32 && !cache.contains_key(&cache_key) {
                if let Some(oldest_key) = cache
                    .iter()
                    .min_by_key(|(_, (ts, _))| *ts)
                    .map(|(k, _)| k.clone())
                {
                    cache.remove(&oldest_key);
                }
            }
            cache.insert(cache_key, (now, candidates.clone()));
        }
        Ok(candidates)
    }

    /// Streams a video/media chunk on-demand with bounded Range requests (`MAX_STREAM_CHUNK_BYTES`)
    /// using cached FIFE MP4 candidate URLs so opening & seeking videos is fast and memory-safe.
    pub async fn fetch_media_stream(
        &self,
        raw_media_key: &str,
        range_header: Option<&str>,
    ) -> Result<(u16, String, Option<String>, Option<String>, Vec<u8>), String> {
        if self.vault.is_locked() {
            return Err("Vault is locked".into());
        }
        let decoded = urlencoding::decode(raw_media_key)
            .map(|s| s.into_owned())
            .unwrap_or_else(|_| raw_media_key.to_string());
        let email = self.active_email()?;
        let bounded_range = cap_range_header(range_header, MAX_STREAM_CHUNK_BYTES);
        let cache_key = format!("{}:{}", email.trim().to_lowercase(), decoded);
        let media_dir = self.media_cache_dir_for(&email);
        let legacy_media_dir = self.media_cache_dir();
        let safe_key = sanitize_thumb_key(&decoded);
        let range_tag = sanitize_thumb_key(&bounded_range);
        let bin_name = format!("v_{safe_key}_{range_tag}.bin");
        let meta_name = format!("v_{safe_key}_{range_tag}.meta");
        let chunk_bin_path = media_dir.join(&bin_name);
        let chunk_meta_path = media_dir.join(&meta_name);
        let full_bin_path = media_dir.join(format!("v_{safe_key}_full.bin"));
        let full_meta_path = media_dir.join(format!("v_{safe_key}_full.meta"));

        // Helper to slice a full MP4 buffer into the requested bounded byte range (206 Partial Content)
        let slice_full_for_range = |full_bytes: &[u8], ct: String| -> (u16, String, Option<String>, Option<String>, Vec<u8>) {
            let total = full_bytes.len() as u64;
            if total == 0 {
                return (200, ct, None, Some("bytes".to_string()), Vec::new());
            }
            if let Some(spec) = bounded_range
                .strip_prefix("bytes=")
                .or_else(|| bounded_range.strip_prefix("BYTES="))
            {
                if let Some((start_s, end_s)) = spec.split_once('-') {
                    if let Ok(start) = start_s.trim().parse::<u64>() {
                        if start < total {
                            let end = end_s
                                .trim()
                                .parse::<u64>()
                                .unwrap_or(total - 1)
                                .min(total - 1)
                                .max(start);
                            let slice = full_bytes[start as usize..=end as usize].to_vec();
                            return (
                                206,
                                ct,
                                Some(format!("bytes {start}-{end}/{total}")),
                                Some("bytes".to_string()),
                                slice,
                            );
                        }
                    }
                }
            }
            (200, ct, None, Some("bytes".to_string()), full_bytes.to_vec())
        };

        if !safe_key.is_empty() {
            // 1. Check cached full-video blob first (used for Locked Folder =dv / pLFTfd videos that ignore Range)
            if let (Ok(meta_raw), Ok(bin_raw)) = (
                tokio::fs::read(&full_meta_path).await,
                tokio::fs::read(&full_bin_path).await,
            ) {
                if let (Ok(meta_plain), Ok(full_bytes)) = (
                    self.vault.decrypt_or_plain(&meta_raw),
                    self.vault.decrypt_or_plain(&bin_raw),
                ) {
                    if !full_bytes.is_empty() {
                        if let Ok(meta) = serde_json::from_slice::<CachedVideoChunkMeta>(&meta_plain) {
                            return Ok(slice_full_for_range(&full_bytes, meta.content_type));
                        }
                    }
                }
            }
            for (cand_meta, cand_bin) in [
                (chunk_meta_path.clone(), chunk_bin_path.clone()),
                (legacy_media_dir.join(&meta_name), legacy_media_dir.join(&bin_name)),
            ] {
                if let (Ok(meta_raw), Ok(bin_raw)) = (
                    tokio::fs::read(&cand_meta).await,
                    tokio::fs::read(&cand_bin).await,
                ) {
                    if let (Ok(meta_plain), Ok(bytes)) = (
                        self.vault.decrypt_or_plain(&meta_raw),
                        self.vault.decrypt_or_plain(&bin_raw),
                    ) {
                        if !bytes.is_empty() {
                            if let Ok(meta) = serde_json::from_slice::<CachedVideoChunkMeta>(&meta_plain) {
                                return Ok((
                                    meta.status,
                                    meta.content_type,
                                    meta.content_range,
                                    meta.accept_ranges,
                                    bytes,
                                ));
                            }
                        }
                    }
                }
            }
        }
        let mut last_err = String::new();

        struct VideoPriorityGuard(Arc<AtomicUsize>);
        impl Drop for VideoPriorityGuard {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::Relaxed);
            }
        }
        self.active_priority_fetches.fetch_add(1, Ordering::Relaxed);
        let _video_priority_guard = VideoPriorityGuard(self.active_priority_fetches.clone());

        for round in 0..2 {
            let candidates = self
                .resolve_video_stream_candidates(&email, &decoded, round == 1)
                .await?;
            let client = self.ensure_media_client(&email, round == 1).await?;

            for (idx, url) in candidates.iter().enumerate() {
                let resp = match client
                    .get(url)
                    .header(USER_AGENT, THUMB_UA)
                    .header(RANGE, &bounded_range)
                    .send()
                    .await
                {
                    Ok(r) => r,
                    Err(e) => {
                        last_err = e.to_string();
                        continue;
                    }
                };
                let status = resp.status().as_u16();
                let content_type = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("video/mp4")
                    .to_string();
                if !matches!(status, 200 | 206) || content_type.to_lowercase().contains("text/html") {
                    last_err = format!("HTTP {status} ({content_type})");
                    continue;
                }
                let content_range = resp
                    .headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string());
                let accept_ranges = resp
                    .headers()
                    .get(reqwest::header::ACCEPT_RANGES)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string())
                    .or_else(|| Some("bytes".to_string()));
                use futures_util::StreamExt;
                let mut bytes = Vec::with_capacity(
                    resp.content_length().unwrap_or(0).min(150 * 1024 * 1024) as usize,
                );
                let mut stream = resp.bytes_stream();
                let mut stream_err: Option<String> = None;
                while let Some(chunk_res) = stream.next().await {
                    match chunk_res {
                        Ok(chunk) => {
                            self.bandwidth.download.record(chunk.len());
                            bytes.extend_from_slice(&chunk);
                        }
                        Err(e) => {
                            stream_err = Some(e.to_string());
                            break;
                        }
                    }
                }
                if let Some(err) = stream_err {
                    last_err = err;
                    continue;
                }
                if bytes.is_empty() {
                    last_err = "empty video chunk".to_string();
                    continue;
                }

                // Promote working URL to index 0 so subsequent Range requests hit it directly
                if idx > 0 {
                    let mut cache = self.media_stream_cache.lock().await;
                    if let Some((ts, list)) = cache.get_mut(&cache_key) {
                        if let Some(pos) = list.iter().position(|u| u == url) {
                            let winner = list.remove(pos);
                            list.insert(0, winner);
                            *ts = Database::now_ms();
                        }
                    }
                }
                if !safe_key.is_empty() {
                    let _ = tokio::fs::create_dir_all(&media_dir).await;
                    self.ensure_account_cache_tag(&email);
                    if status == 200 && content_range.is_none() {
                        // Upstream ignored Range and returned the full video (Locked Folder =dv / pLFTfd):
                        // cache full MP4 once (up to 150 MiB) so subsequent seeks slice instantly as 206!
                        if bytes.len() <= 150 * 1024 * 1024 {
                            let meta = CachedVideoChunkMeta {
                                status: 200,
                                content_type: content_type.clone(),
                                content_range: None,
                                accept_ranges: Some("bytes".to_string()),
                            };
                            if let Ok(meta_json) = serde_json::to_vec(&meta) {
                                if let (Ok(enc_bin), Ok(enc_meta)) = (
                                    self.vault.encrypt_bytes(&bytes),
                                    self.vault.encrypt_bytes(&meta_json),
                                ) {
                                    if tokio::fs::write(&full_bin_path, enc_bin).await.is_ok()
                                        && tokio::fs::write(&full_meta_path, enc_meta).await.is_ok()
                                    {
                                        self.note_cache_write();
                                    }
                                }
                            }
                        }
                        return Ok(slice_full_for_range(&bytes, content_type));
                    }
                    let meta = CachedVideoChunkMeta {
                        status,
                        content_type: content_type.clone(),
                        content_range: content_range.clone(),
                        accept_ranges: accept_ranges.clone(),
                    };
                    if let Ok(meta_json) = serde_json::to_vec(&meta) {
                        if let (Ok(enc_bin), Ok(enc_meta)) = (
                            self.vault.encrypt_bytes(&bytes),
                            self.vault.encrypt_bytes(&meta_json),
                        ) {
                            if tokio::fs::write(&chunk_bin_path, enc_bin).await.is_ok()
                                && tokio::fs::write(&chunk_meta_path, enc_meta).await.is_ok()
                            {
                                self.note_cache_write();
                            }
                        }
                    }
                }
                if status == 200 && content_range.is_none() {
                    return Ok(slice_full_for_range(&bytes, content_type));
                }
                return Ok((status, content_type, content_range, accept_ranges, bytes));
            }
        }

        let err_msg = format!("Failed to stream video {decoded}: {last_err}");
        let _ = crate::diagnostics::append_error_log(
            &self.paths.logs_dir,
            "media:stream",
            &err_msg,
            None,
            Some(&format!("range={bounded_range}")),
        );
        Err(err_msg)
    }

    /// Resolves and opens an authenticated streaming response for downloading an original item
    /// using the multi-domain cookie `Jar` (with 1 automatic session refresh retry).
    pub async fn fetch_original_response(
        &self,
        raw_media_key: &str,
    ) -> Result<(reqwest::Response, String), String> {
        let decoded = urlencoding::decode(raw_media_key)
            .map(|s| s.into_owned())
            .unwrap_or_else(|_| raw_media_key.to_string());
        let email = self.active_email()?;
        let mk_for_rpc = decoded.clone();
        let info = self
            .rpc_with_refresh(&email, move |rpc| {
                let mk = mk_for_rpc.clone();
                async move { rpc.get_item_info(&mk, None, None).await }
            })
            .await?;
        let mut url = info.download_original_url.or(info.download_url);
        if url.is_none() {
            let mk_dl = decoded.clone();
            if let Ok(Some(signed)) = self
                .rpc_with_refresh(&email, move |rpc| {
                    let mk = mk_dl.clone();
                    async move { rpc.get_download_url(&[mk], None).await }
                })
                .await
            {
                url = Some(signed);
            }
        }
        if url.is_none() {
            if let Some(ref thumb) = info.thumb {
                if !thumb.contains('=') {
                    let suf = if info.duration.unwrap_or(0) > 0 { "=dv" } else { "=d" };
                    url = Some(format!("{thumb}{suf}"));
                }
            }
        }
        if url.is_none() {
            if let Ok(Some((_, db_thumb))) = self.db.get_media_thumb(&decoded) {
                if !db_thumb.trim().is_empty() && !db_thumb.contains('=') {
                    let suf = if info.duration.unwrap_or(0) > 0 { "=dv" } else { "=d" };
                    url = Some(format!("{db_thumb}{suf}"));
                }
            }
        }
        let url = url.ok_or_else(|| "No download URL available for this item".to_string())?;
        let fallback_name = format!("{}.bin", sanitize_thumb_key(&decoded));
        let filename = self
            .db
            .get_media_filename(&decoded)
            .ok()
            .flatten()
            .unwrap_or(fallback_name);

        for attempt in 0..2 {
            let client = self.ensure_media_client(&email, attempt == 1).await?;
            let resp = client
                .get(&url)
                .header(USER_AGENT, THUMB_UA)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_lowercase();
            if !resp.status().is_success() || ct.contains("text/html") {
                if attempt == 0 {
                    continue;
                }
                return Err(format!(
                    "Upstream download failed (HTTP {}, content-type={ct})",
                    resp.status()
                ));
            }
            return Ok((resp, filename));
        }
        Err("Upstream download failed after refreshing session".into())
    }

    /// Streams an original photo/video to disk via the multi-domain cookie `Jar`, removing any
    /// partial file on error.
    pub async fn download_original_to_path(
        &self,
        raw_media_key: &str,
        dest_path: &Path,
    ) -> Result<u64, String> {
        use futures_util::StreamExt;
        use tokio::io::AsyncWriteExt;

        let (resp, _) = self.fetch_original_response(raw_media_key).await?;
        if let Some(parent) = dest_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut file = tokio::fs::File::create(dest_path)
            .await
            .map_err(|e| e.to_string())?;
        let mut stream = resp.bytes_stream();
        let mut written = 0u64;
        while let Some(chunk_res) = stream.next().await {
            let chunk = match chunk_res {
                Ok(c) => c,
                Err(e) => {
                    drop(file);
                    let _ = std::fs::remove_file(dest_path);
                    return Err(e.to_string());
                }
            };
            self.bandwidth.download.consume(chunk.len()).await;
            if let Err(e) = file.write_all(&chunk).await {
                drop(file);
                let _ = std::fs::remove_file(dest_path);
                return Err(e.to_string());
            }
            written += chunk.len() as u64;
        }
        if let Err(e) = file.flush().await {
            drop(file);
            let _ = std::fs::remove_file(dest_path);
            return Err(e.to_string());
        }
        Ok(written)
    }

    pub async fn share_media(
        self: &Arc<Self>,
        media_key: Option<&str>,
        local_path: Option<&str>,
        filename_hint: Option<&str>,
        provider_raw: &str,
        expiry_raw: &str,
        job_id: Option<&str>,
    ) -> Result<crate::share::ShareUploadResult, String> {
        use tokio::io::AsyncWriteExt;

        struct TempFileGuard(Option<PathBuf>);
        impl Drop for TempFileGuard {
            fn drop(&mut self) {
                if let Some(p) = self.0.take() {
                    let _ = std::fs::remove_file(p);
                }
            }
        }

        let provider = crate::share::ShareProvider::parse(provider_raw)?;
        let _ = provider.resolve_expiry(expiry_raw)?;
        let max_bytes = provider.max_bytes();
        let jid = job_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
        let proxy = {
            let s = self.settings();
            (!s.proxy_url.trim().is_empty()).then_some(s.proxy_url)
        };

        let mut _temp_guard = TempFileGuard(None);
        let mut local_candidate: Option<(PathBuf, u64, String)> = None;
        if let Some(raw_lp) = local_path.map(str::trim).filter(|s| !s.is_empty()) {
            let p = PathBuf::from(raw_lp);
            if let Ok(meta) = tokio::fs::metadata(&p).await {
                if meta.is_file() {
                    let size = meta.len();
                    if size > max_bytes {
                        return Err(format!(
                            "File is too large for {} ({:.1} MB > {} limit).",
                            provider.display_domain(),
                            size as f64 / 1_000_000.0,
                            crate::share::format_limit_label(max_bytes)
                        ));
                    }
                    let name = filename_hint
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .or_else(|| p.file_name().and_then(|n| n.to_str()).map(str::to_string))
                        .unwrap_or_else(|| "shared_media.bin".to_string());
                    local_candidate = Some((p, size, name));
                }
            }
        }

        let (upload_path, total_bytes, filename) = match local_candidate {
            Some(triple) => triple,
            None => {
                let key = media_key
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        "No local file or cloud media key available to share.".to_string()
                    })?;
                let (mut resp, fetched_name) = self.fetch_original_response(key).await?;
                let name = filename_hint
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or(fetched_name);
                let expected = resp.content_length().unwrap_or(0);
                if expected > max_bytes {
                    return Err(format!(
                        "File is too large for {} ({:.1} MB > {} limit).",
                        provider.display_domain(),
                        expected as f64 / 1_000_000.0,
                        crate::share::format_limit_label(max_bytes)
                    ));
                }
                let tmp_path = std::env::temp_dir()
                    .join(format!("zq_share_{}.tmp", uuid::Uuid::new_v4().simple()));
                let mut file = tokio::fs::File::create(&tmp_path)
                    .await
                    .map_err(|e| format!("Failed creating temp share file: {e}"))?;
                _temp_guard.0 = Some(tmp_path.clone());

                let started = std::time::Instant::now();
                let mut last_emit_ms = 0u64;
                let mut written = 0u64;
                self.emit(
                    "share:progress",
                    serde_json::to_value(crate::share::ShareProgressEvent {
                        job_id: jid.clone(),
                        phase: "downloading".to_string(),
                        sent_bytes: 0,
                        total_bytes: expected,
                        percent: 0,
                        speed_bps: 0,
                        provider: provider.display_domain().to_string(),
                        filename: name.clone(),
                    })
                    .unwrap_or_default(),
                );
                while let Some(chunk) = resp
                    .chunk()
                    .await
                    .map_err(|e| format!("Failed downloading media for sharing: {e}"))?
                {
                    self.bandwidth.download.consume(chunk.len()).await;
                    let next_len = written.saturating_add(chunk.len() as u64);
                    if next_len > max_bytes {
                        return Err(format!(
                            "File exceeds {} limit for {}.",
                            crate::share::format_limit_label(max_bytes),
                            provider.display_domain()
                        ));
                    }
                    file.write_all(&chunk)
                        .await
                        .map_err(|e| format!("Failed writing temp share file: {e}"))?;
                    written = next_len;
                    let elapsed_ms = started.elapsed().as_millis() as u64;
                    if elapsed_ms.saturating_sub(last_emit_ms) >= 100
                        || (expected > 0 && written >= expected)
                    {
                        last_emit_ms = elapsed_ms;
                        let secs = started.elapsed().as_secs_f64().max(0.001);
                        self.emit(
                            "share:progress",
                            serde_json::to_value(crate::share::ShareProgressEvent {
                                job_id: jid.clone(),
                                phase: "downloading".to_string(),
                                sent_bytes: written,
                                total_bytes: expected.max(written),
                                percent: crate::share::calc_percent(written, expected),
                                speed_bps: (written as f64 / secs) as u64,
                                provider: provider.display_domain().to_string(),
                                filename: name.clone(),
                            })
                            .unwrap_or_default(),
                        );
                    }
                }
                file.flush()
                    .await
                    .map_err(|e| format!("Failed flushing temp share file: {e}"))?;
                (tmp_path, written, name)
            }
        };

        let st_ev = self.clone();
        crate::share::upload_share_file(
            &upload_path,
            total_bytes,
            &filename,
            provider,
            expiry_raw,
            proxy.as_deref(),
            &jid,
            Some(self.bandwidth.clone()),
            move |ev| {
                st_ev.emit(
                    "share:progress",
                    serde_json::to_value(&ev).unwrap_or_default(),
                );
            },
        )
        .await
    }

    /// Starts (or reloads) the auto-sync filesystem watcher wired directly into the persistent
    /// upload queue so watcher events show up in Transfer Queue, respect Pause/Stop, and survive
    /// offline transitions.
    pub async fn start_auto_sync(self: &Arc<Self>) -> Result<(), String> {
        let st = self.clone();
        let enqueue_fn: crate::sync_engine::SyncEnqueueFn =
            Arc::new(move |path, album, folder_id, account_email| {
                let _ = st.enqueue_upload_paths(
                    vec![path],
                    album,
                    "autosync",
                    Some(folder_id),
                    Some(account_email),
                );
            });
        self.sync_manager
            .start(self.db.clone(), self.sync_tx.clone(), enqueue_fn)
            .await
    }

    /// Fetches detailed Google One + per-service storage quota for the active account (cached for 5 minutes).
    pub async fn get_quota_details(&self, force_refresh: bool) -> Result<QuotaDetails, String> {
        self.get_quota_details_for(None, force_refresh).await
    }

    /// Fetches detailed Google One + per-service storage quota for a specific account (or active account if `None`).
    pub async fn get_quota_details_for(
        &self,
        email_opt: Option<&str>,
        force_refresh: bool,
    ) -> Result<QuotaDetails, String> {
        let email = match email_opt.map(str::trim).filter(|s| !s.is_empty()) {
            Some(e) => e.to_string(),
            None => self.active_email()?,
        };
        let now = Database::now_ms();
        let quota_file_name = format!("quota_{}.json", sanitize_thumb_key(&email.trim().to_lowercase()));
        let quota_meta_dir = self.metadata_cache_dir_for(&email);
        let quota_disk_path = quota_meta_dir.join(&quota_file_name);
        let legacy_quota_disk_path = self.metadata_cache_dir().join(&quota_file_name);
        if !force_refresh {
            if let Some((cached_email, cached_at, details)) = self.quota_details_cache.lock().await.as_ref() {
                if cached_email.eq_ignore_ascii_case(&email) && now - *cached_at < 300_000 {
                    return Ok(details.clone());
                }
            }
            let offline = self.is_offline.load(Ordering::Relaxed);
            for candidate in [&quota_disk_path, &legacy_quota_disk_path] {
                if let Ok(raw_bytes) = tokio::fs::read(candidate).await {
                    if let Ok(plain) = self.vault.decrypt_or_plain(&raw_bytes) {
                        if let Ok(entry) = serde_json::from_slice::<CachedJsonEntry<QuotaDetails>>(&plain) {
                            if offline || now - entry.cached_at_ms < DISK_QUOTA_DETAILS_TTL_MS {
                                if self
                                    .active_email()
                                    .ok()
                                    .is_some_and(|a| a.eq_ignore_ascii_case(&email))
                                {
                                    *self.quota_details_cache.lock().await =
                                        Some((email.clone(), entry.cached_at_ms, entry.data.clone()));
                                }
                                return Ok(entry.data);
                            }
                        }
                    }
                }
            }
        }

        if let Ok(client) = self.ensure_media_client(&email, false).await {
            if let Ok(details) = fetch_google_one_quota_details(&client, &email).await {
                let _ = self.db.update_account_quota(
                    &email,
                    details.used_bytes,
                    details.total_bytes,
                    details
                        .services
                        .iter()
                        .find(|s| s.code == 3)
                        .map(|s| s.bytes)
                        .unwrap_or(0),
                );
                if self
                    .active_email()
                    .ok()
                    .is_some_and(|a| a.eq_ignore_ascii_case(&email))
                {
                    *self.quota_details_cache.lock().await = Some((email.clone(), now, details.clone()));
                }
                let _ = tokio::fs::create_dir_all(&quota_meta_dir).await;
                self.ensure_account_cache_tag(&email);
                if let Ok(payload) = serde_json::to_vec(&CachedJsonEntry {
                    cached_at_ms: now,
                    data: details.clone(),
                }) {
                    if let Ok(enc) = self.vault.encrypt_bytes(&payload) {
                        if tokio::fs::write(&quota_disk_path, enc).await.is_ok() {
                            self.note_cache_write();
                        }
                    }
                }
                return Ok(details);
            }
        }

        // Fallback to cached DB / EzwWhf quota for this specific account
        let acc = self
            .db
            .list_accounts()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|a| a.email.eq_ignore_ascii_case(&email));
        let (total, used, photos_used) = if let Ok(rpc) = self.rpc_client_for(&email) {
            if let Ok(q) = rpc.get_storage_quota().await {
                let _ = self
                    .db
                    .update_account_quota(&email, q.total_used, q.total_available, q.used_by_gphotos);
                (q.total_available, q.total_used, q.used_by_gphotos)
            } else {
                acc.as_ref()
                    .map(|a| (a.total_available, a.total_used, a.used_by_gphotos))
                    .unwrap_or((0, 0, 0))
            }
        } else {
            acc.as_ref()
                .map(|a| (a.total_available, a.total_used, a.used_by_gphotos))
                .unwrap_or((0, 0, 0))
        };
        let remaining = (total - used).max(0);
        let pct_photos = if total > 0 {
            (photos_used as f64 / total as f64) * 100.0
        } else {
            0.0
        };
        let other = (used - photos_used).max(0);
        let pct_other = if total > 0 {
            (other as f64 / total as f64) * 100.0
        } else {
            0.0
        };
        Ok(QuotaDetails {
            account_email: email,
            owner_name: None,
            total_bytes: total,
            total_label: format_bytes_simple(total),
            used_bytes: used,
            used_label: format_bytes_simple(used),
            remaining_bytes: remaining,
            remaining_label: format_bytes_simple(remaining),
            services: vec![
                ServiceQuotaItem {
                    code: 3,
                    name: "Google Photos".to_string(),
                    bytes: photos_used,
                    label: format_bytes_simple(photos_used),
                    percent: pct_photos,
                    color_hex: "#FBBC04".to_string(),
                    manage_url: Some("https://photos.google.com".to_string()),
                },
                ServiceQuotaItem {
                    code: 2,
                    name: "Drive / Gmail / Other".to_string(),
                    bytes: other,
                    label: format_bytes_simple(other),
                    percent: pct_other,
                    color_hex: "#4285F4".to_string(),
                    manage_url: Some("https://one.google.com/storage".to_string()),
                },
            ],
            family_members: Vec::new(),
            plan: None,
            source: "gphotos_fallback".to_string(),
            fetched_at_ms: now,
        })
    }

    // ---------------- Live Upload / Sync Queue ----------------

    pub fn queue_snapshot(&self) -> UploadQueueSnapshot {
        self.queue_state
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn queue_snapshot_for(&self, account_email: Option<&str>) -> UploadQueueSnapshot {
        let Some(email) = account_email.map(str::trim).filter(|s| !s.is_empty()) else {
            return UploadQueueSnapshot {
                status: "idle".to_string(),
                total: 0,
                completed: 0,
                skipped: 0,
                failed: 0,
                current_id: None,
                items: Vec::new(),
            };
        };
        let mut snap = self.queue_snapshot();
        snap.items
            .retain(|i| i.account_email.eq_ignore_ascii_case(email));
        recompute_queue_stats(&mut snap);
        if !snap
            .items
            .iter()
            .any(|i| i.id == snap.current_id.as_deref().unwrap_or(""))
        {
            snap.current_id = None;
        }
        snap
    }

    pub async fn purge_account_runtime(&self, email: &str) {
        if self
            .active_email()
            .ok()
            .is_some_and(|a| a.eq_ignore_ascii_case(email))
        {
            self.reclaim_stop.store(true, Ordering::Relaxed);
            self.reclaim_pause.store(false, Ordering::Relaxed);
        }
        // Delete any reclaim staging folders belonging to this account's jobs before DB rows are removed
        if let Ok(jobs) = self.db.list_reclaim_jobs(Some(email)) {
            for job in jobs {
                let job_dir = self.paths.reclaim_staging_dir.join(&job.id);
                if job_dir.is_dir() {
                    let _ = std::fs::remove_dir_all(&job_dir);
                }
            }
        }
        // Delete this account's entire partitioned disk cache (thumbs, media, metadata, .account tag)
        let acc_cache_dir = self.account_cache_root(email);
        if acc_cache_dir.is_dir() {
            let _ = std::fs::remove_dir_all(&acc_cache_dir);
        }
        if let Ok(mut guard) = self.queue_state.lock() {
            guard
                .items
                .retain(|i| !i.account_email.eq_ignore_ascii_case(email));
            recompute_queue_stats(&mut guard);
            if guard.items.is_empty() {
                guard.status = "idle".to_string();
                guard.current_id = None;
            }
        }
        self.clear_cached_session_client(email).await;
        let email_prefix = format!("{}:", email.trim().to_lowercase());
        self.photo_details_cache
            .lock()
            .await
            .retain(|k, _| !k.starts_with(&email_prefix));
        self.media_stream_cache
            .lock()
            .await
            .retain(|k, _| !k.starts_with(&email_prefix));
        self.ephemeral_thumbs
            .lock()
            .await
            .retain(|_, (em, _)| !em.eq_ignore_ascii_case(email));
        {
            let mut qguard = self.quota_details_cache.lock().await;
            if qguard
                .as_ref()
                .is_some_and(|(em, _, _)| em.eq_ignore_ascii_case(email))
            {
                *qguard = None;
            }
        }
        self.emit_queue();
    }

    fn emit_queue(&self) {
        let active = self.active_email().ok();
        let snap = self.queue_snapshot_for(active.as_deref());
        self.emit("queue:updated", serde_json::to_value(&snap).unwrap_or(json!({})));
    }

    pub fn enqueue_upload_paths(
        self: &Arc<Self>,
        paths: Vec<PathBuf>,
        album: Option<String>,
        source: &str,
        folder_id: Option<String>,
        account_email: Option<String>,
    ) -> UploadQueueSnapshot {
        self.enqueue_upload_paths_to(paths, album, source, folder_id, account_email, false)
    }

    pub fn enqueue_upload_paths_to(
        self: &Arc<Self>,
        paths: Vec<PathBuf>,
        album: Option<String>,
        source: &str,
        folder_id: Option<String>,
        account_email: Option<String>,
        lock_after_upload: bool,
    ) -> UploadQueueSnapshot {
        let effective_album = if lock_after_upload { None } else { album };
        let target_email = account_email
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.active_email().ok())
            .unwrap_or_default();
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
                    let already = guard.items.iter().any(|i| {
                        i.path == fp_str
                            && i.account_email.eq_ignore_ascii_case(&target_email)
                            && matches!(i.status.as_str(), "queued" | "uploading")
                    });
                    if already {
                        continue;
                    }
                    let size_bytes = std::fs::metadata(&fp).map(|m| m.len()).unwrap_or(0);
                    let filename = fp
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| fp_str.clone());
                    let item = UploadQueueItem {
                        id: uuid::Uuid::new_v4().to_string(),
                        account_email: target_email.clone(),
                        path: fp_str,
                        filename,
                        is_video: is_video_path(&fp),
                        size_bytes,
                        source: source.to_string(),
                        album: effective_album.clone(),
                        folder_id: folder_id.clone(),
                        lock_after_upload,
                        status: "queued".to_string(),
                        progress_pct: 0,
                        error: None,
                        updated_at: now,
                    };
                    let _ = self.db.upsert_queue_item(&item);
                    guard.items.push(item);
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
                if !self.spawn_bg(async move {
                    run_queue_worker(st).await;
                }) {
                    self.queue_running.store(false, Ordering::SeqCst);
                }
            }
        }
        self.queue_snapshot_for((!target_email.is_empty()).then_some(target_email.as_str()))
    }

    pub fn pause_queue(&self) -> UploadQueueSnapshot {
        self.queue_pause.store(true, Ordering::Relaxed);
        if let Ok(mut guard) = self.queue_state.lock() {
            if guard.status == "running" {
                guard.status = "paused".to_string();
            }
        }
        self.emit_queue();
        self.queue_snapshot_for(self.active_email().ok().as_deref())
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
            if !self.spawn_bg(async move {
                run_queue_worker(st).await;
            }) {
                self.queue_running.store(false, Ordering::SeqCst);
            }
        }
        self.emit_queue();
        self.queue_snapshot_for(self.active_email().ok().as_deref())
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
                    let _ = self.db.upsert_queue_item(item);
                }
            }
            guard.status = "stopped".to_string();
            guard.current_id = None;
            recompute_queue_stats(&mut guard);
        }
        self.emit_queue();
        self.queue_snapshot_for(self.active_email().ok().as_deref())
    }

    pub fn clear_queue(&self, account_email: Option<&str>) -> UploadQueueSnapshot {
        if let Ok(mut guard) = self.queue_state.lock() {
            guard.items.retain(|i| {
                let is_active_status = matches!(i.status.as_str(), "queued" | "uploading");
                if let Some(email) = account_email.filter(|s| !s.trim().is_empty()) {
                    if !i.account_email.eq_ignore_ascii_case(email) {
                        return true;
                    }
                }
                is_active_status
            });
            recompute_queue_stats(&mut guard);
            if guard.items.is_empty() {
                guard.status = "idle".to_string();
                guard.current_id = None;
            }
        }
        let _ = self.db.clear_finished_queue_items(account_email);
        self.emit_queue();
        self.queue_snapshot_for(account_email)
    }

    /// Silently mints and stores a multi-domain web session (`photos.google.com`,
    /// `accounts.google.com`, and `photos.fife.usercontent.google.com`) from the account's
    /// Android master token in `gotohp.config`.
    pub async fn link_web_session_from_mobile(
        &self,
        email: &str,
    ) -> Result<crate::rpc::types::StorageQuota, String> {
        let settings = self.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
        let stored = crate::weblogin::mint_web_session_from_gotohp_config_with_vault(
            &self.paths.gotohp_config_path,
            Some(&self.vault),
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

        // Update cached jar client immediately
        let jar_client = build_jar_client_from_session(&stored, proxy);
        self.session_clients
            .lock()
            .await
            .insert(final_email.to_lowercase(), jar_client);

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

    pub async fn mint_weblogin_url(
        &self,
        email: &str,
        continue_url: &str,
    ) -> Result<String, String> {
        let settings = self.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
        crate::weblogin::mint_weblogin_merge_url_with_vault(
            &self.paths.gotohp_config_path,
            Some(&self.vault),
            email,
            continue_url,
            proxy,
        )
        .await
    }

    pub async fn clear_cached_session_client(&self, email: &str) {
        self.session_clients
            .lock()
            .await
            .remove(&email.trim().to_lowercase());
    }

    /// Spawns (or resumes) a reclaim job with a duplicate-run guard, offline guard,
    /// full error logging, auto-empty-trash chaining, and automatic count reconciliation.
    /// Returns the next status string (`"running"` or `"reuploading"`).
    pub fn get_reclaim_power_action(&self) -> ReclaimPowerConfig {
        self.reclaim_power
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_reclaim_power_action(
        &self,
        action: &str,
        scope: &str,
    ) -> Result<ReclaimPowerConfig, String> {
        let norm_action = normalize_power_action(action)?;
        let norm_scope = normalize_power_scope(scope)?;
        if norm_action == "none" {
            self.reclaim_power_cancel.store(true, Ordering::SeqCst);
        }
        let next = ReclaimPowerConfig {
            action: norm_action.to_string(),
            scope: norm_scope.to_string(),
            countdown_secs: None,
            trigger_job_id: None,
        };
        if let Ok(mut g) = self.reclaim_power.lock() {
            *g = next.clone();
        }
        self.emit(
            "reclaim:power_updated",
            serde_json::to_value(&next).unwrap_or(json!({})),
        );
        Ok(next)
    }

    pub fn cancel_reclaim_power_action(&self) -> ReclaimPowerConfig {
        self.reclaim_power_cancel.store(true, Ordering::SeqCst);
        let next = ReclaimPowerConfig::default();
        if let Ok(mut g) = self.reclaim_power.lock() {
            *g = next.clone();
        }
        self.emit(
            "reclaim:power_countdown",
            json!({
                "action": "none",
                "scope": "this_job",
                "remainingSecs": 0,
                "cancelled": true,
                "executing": false,
            }),
        );
        self.emit(
            "reclaim:power_updated",
            serde_json::to_value(&next).unwrap_or(json!({})),
        );
        next
    }

    fn should_fire_power_action(&self, completed_job_id: &str) -> Option<(String, String)> {
        let cfg = self.get_reclaim_power_action();
        if cfg.action == "none" || cfg.countdown_secs.is_some() {
            return None;
        }
        if cfg.scope == "all_jobs" {
            if self.queue_running.load(Ordering::Relaxed) {
                return None;
            }
            let jobs = self.db.list_reclaim_jobs(None).unwrap_or_default();
            let others_pending = jobs.iter().any(|j| {
                j.id != completed_job_id
                    && matches!(
                        j.status.as_str(),
                        "running" | "reuploading" | "await_trash_purge" | "paused_offline" | "paused"
                    )
            });
            if others_pending {
                return None;
            }
        }
        Some((cfg.action, cfg.scope))
    }

    pub fn maybe_trigger_reclaim_power_action(self: &Arc<Self>, completed_job_id: &str) {
        let Some((action, scope)) = self.should_fire_power_action(completed_job_id) else {
            return;
        };
        self.reclaim_power_cancel.store(false, Ordering::SeqCst);
        if let Ok(mut g) = self.reclaim_power.lock() {
            g.countdown_secs = Some(60);
            g.trigger_job_id = Some(completed_job_id.to_string());
        }
        let st = self.clone();
        let jid = completed_job_id.to_string();
        self.spawn_bg(async move {
            for rem in (1..=60u32).rev() {
                if st.reclaim_power_cancel.load(Ordering::SeqCst) {
                    return;
                }
                if let Ok(mut g) = st.reclaim_power.lock() {
                    g.countdown_secs = Some(rem);
                }
                st.emit(
                    "reclaim:power_countdown",
                    json!({
                        "action": action,
                        "scope": scope,
                        "jobId": jid,
                        "remainingSecs": rem,
                        "cancelled": false,
                        "executing": false,
                    }),
                );
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            if st.reclaim_power_cancel.load(Ordering::SeqCst) {
                return;
            }
            let _ = st.flush_db_if_dirty(true);
            let reset = ReclaimPowerConfig::default();
            if let Ok(mut g) = st.reclaim_power.lock() {
                *g = reset.clone();
            }
            st.emit(
                "reclaim:power_updated",
                serde_json::to_value(&reset).unwrap_or(json!({})),
            );
            st.emit(
                "reclaim:power_countdown",
                json!({
                    "action": action,
                    "scope": scope,
                    "jobId": jid,
                    "remainingSecs": 0,
                    "cancelled": false,
                    "executing": true,
                }),
            );
            if let Err(err) = execute_os_power_action(&action) {
                let _ = crate::diagnostics::append_error_log(
                    &st.paths.logs_dir,
                    "reclaimer:power_action",
                    &err,
                    None,
                    Some(&format!("action={action}")),
                );
                st.emit(
                    "reclaim:power_countdown",
                    json!({
                        "action": "none",
                        "scope": scope,
                        "jobId": jid,
                        "remainingSecs": 0,
                        "cancelled": false,
                        "executing": false,
                        "error": err,
                    }),
                );
            }
        });
    }

    /// Subscribes to instant Pause/Stop signals for the active Reclaimer task.
    pub fn reclaim_interrupt_rx(&self) -> tokio::sync::watch::Receiver<u64> {
        match self.reclaim_interrupt_tx.lock() {
            Ok(tx) => tx.subscribe(),
            Err(e) => e.into_inner().subscribe(),
        }
    }

    fn signal_reclaim_interrupt(&self) {
        let tx = match self.reclaim_interrupt_tx.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let next = tx.borrow().wrapping_add(1);
        let _ = tx.send(next);
    }

    /// Immediately interrupts any active Reclaimer job and marks intent as resumable Pause.
    pub fn interrupt_reclaim_pause(&self) {
        self.reclaim_pause.store(true, Ordering::Relaxed);
        self.reclaim_stop.store(false, Ordering::Relaxed);
        self.signal_reclaim_interrupt();
    }

    /// Immediately interrupts any active Reclaimer job and marks intent as permanent Cancel.
    pub fn interrupt_reclaim_stop(&self) {
        self.reclaim_stop.store(true, Ordering::Relaxed);
        self.reclaim_pause.store(false, Ordering::Relaxed);
        self.signal_reclaim_interrupt();
    }

    /// Persists a clean resumable (`paused`) or terminal (`cancelled`) snapshot after instant interrupt.
    pub fn finalize_interrupted_reclaim(
        &self,
        job_id: &str,
        cancel_permanently: bool,
    ) -> Result<crate::db::ReclaimJobRecord, String> {
        let job = crate::reclaimer::checkpoint_interrupted_job(&self.db, job_id, cancel_permanently)
            .map_err(|e| e.to_string())?;
        let _ = self.flush_db_if_dirty(true);
        let status = job.status.clone();
        self.emit(
            "reclaim:progress",
            json!({
                "jobId": job_id,
                "status": status,
                "itemId": null,
                "filename": null,
                "isVideo": false,
                "step": status,
                "itemPercent": 0,
                "downloadedBytes": 0,
                "totalBytes": null,
                "completed": job.completed_items,
                "failed": job.failed_items,
                "total": job.total_items,
                "message": if cancel_permanently {
                    "Cancelled permanently by user"
                } else {
                    "Paused by user"
                },
            }),
        );
        self.emit("reclaim:updated", json!({ "jobId": job_id, "status": status }));
        Ok(job)
    }

    /// Atomically reserves `reclaim_running_job` for `job_id`.
    /// Returns `Ok(Some(guard))` when acquired, `Ok(None)` if the same `job_id` is already running,
    /// or `Err` if a different job holds the lock.
    pub fn try_acquire_reclaim_job(
        self: &Arc<Self>,
        job_id: &str,
    ) -> Result<Option<ReclaimJobRunGuard>, String> {
        let mut guard = self
            .reclaim_running_job
            .lock()
            .map_err(|_| "reclaim lock poisoned".to_string())?;
        if let Some(ref running_id) = *guard {
            if running_id == job_id {
                return Ok(None);
            }
            return Err(format!("Another reclaim job ({running_id}) is already running."));
        }
        *guard = Some(job_id.to_string());
        Ok(Some(ReclaimJobRunGuard(self.clone())))
    }

    pub fn spawn_reclaim_job(
        self: &Arc<Self>,
        job_id: String,
        force_phase2: bool,
        skip_trash_check: bool,
    ) -> Result<String, String> {
        if self.is_offline.load(Ordering::Relaxed) {
            let _ = self.db.update_reclaim_job_status(&job_id, "paused_offline");
            self.emit("reclaim:updated", json!({ "jobId": job_id, "status": "paused_offline" }));
            return Err("Offline — job will resume automatically when internet connection is restored.".to_string());
        }
        let email = self.active_email()?;
        if self
            .secrets
            .load_web_session(&email)
            .map_err(|e| e.to_string())?
            .is_none()
        {
            return Err(format!("No web session saved for {email}. Sign in via Google first."));
        }
        let Some(_run_guard) = self.try_acquire_reclaim_job(&job_id)? else {
            return Ok("running".to_string());
        };
        if let Ok(Some(existing)) = self.db.get_reclaim_job(&job_id) {
            if existing.status == "cancelled" {
                return Err("This job was permanently cancelled and cannot be resumed.".to_string());
            }
        }

        self.reclaim_pause.store(false, Ordering::Relaxed);
        self.reclaim_stop.store(false, Ordering::Relaxed);
        let mut interrupt_rx = self.reclaim_interrupt_rx();
        let items = self.db.list_reclaim_items(&job_id).unwrap_or_default();
        let is_phase2 = force_phase2 || crate::reclaimer::should_resume_phase2(&items);
        // Do not flip job status to "reuploading" before Trash & Locked Folder safety checks pass.
        let next_status = if is_phase2 {
            if skip_trash_check {
                "reuploading"
            } else {
                "await_trash_purge"
            }
        } else {
            "running"
        };
        let _ = self.db.update_reclaim_job_status(&job_id, next_status);
        self.emit(
            "reclaim:updated",
            json!({ "jobId": job_id, "status": next_status }),
        );
        let total_items = items.len() as i64;
        let st = self.clone();
        let jid = job_id.clone();

        self.spawn_bg(async move {
            let _run_guard = _run_guard;
            let email_for_reconcile = email.clone();
            let cloud = crate::reclaimer::LiveReclaimCloudClient::new(st.clone(), email.clone());
            let et = st.exiftool_path();
            let settings = st.settings();
            let tz = settings.default_timezone_offset_hours;
            let download_concurrency = crate::config::OPTIMAL_DOWNLOAD_CONCURRENCY;
            let upload_concurrency = crate::config::OPTIMAL_UPLOAD_THREADS as usize;
            let st_cb = st.clone();
            let last_flush = Arc::new(std::sync::Mutex::new(std::time::Instant::now()));
            let cb: crate::reclaimer::ReclaimProgressCallback = Arc::new(move |ev| {
                let should_flush = ev.item_id.is_none()
                    || matches!(ev.step.as_str(), "verified" | "exif_fixed" | "done" | "failed" | "skipped")
                        && last_flush
                            .lock()
                            .map(|mut t| {
                                if t.elapsed() >= std::time::Duration::from_millis(1000) {
                                    *t = std::time::Instant::now();
                                    true
                                } else {
                                    false
                                }
                            })
                            .unwrap_or(false);
                if should_flush {
                    let _ = st_cb.flush_db_if_dirty(false);
                }
                st_cb.emit(
                    "reclaim:progress",
                    serde_json::to_value(&ev).unwrap_or(json!({})),
                );
            });
            let work_fut = async {
                if is_phase2 {
                    let mut opts = settings.to_upload_options(Some(email), None);
                    opts.use_quota = false;
                    opts.saver = false;
                    opts.recursive = false;
                    opts.delete_from_host = false;
                    crate::reclaimer::run_reclaim_finalize(
                        &st.db,
                        &cloud,
                        st.uploader.as_ref(),
                        &jid,
                        skip_trash_check,
                        &opts,
                        st.reclaim_pause.clone(),
                        st.reclaim_stop.clone(),
                        upload_concurrency,
                        Some(cb),
                    )
                    .await
                } else {
                    let stage_res = crate::reclaimer::run_reclaim_stage_to_trash(
                        &st.db,
                        &cloud,
                        et.as_deref(),
                        &st.paths.reclaim_staging_dir,
                        &jid,
                        st.reclaim_pause.clone(),
                        st.reclaim_stop.clone(),
                        tz,
                        download_concurrency,
                        Some(cb.clone()),
                    )
                    .await;
                    match stage_res {
                        Ok(job_after)
                            if job_after.status == "await_trash_purge"
                                && settings.reclaim_auto_empty_trash
                                && !st.reclaim_stop.load(Ordering::Relaxed)
                                && !st.reclaim_pause.load(Ordering::Relaxed) =>
                        {
                            match crate::reclaimer::purge_job_items_from_trash(
                                &st.db,
                                &cloud,
                                &jid,
                                Some(cb.clone()),
                            )
                            .await
                            {
                                Ok(_) => {
                                    let mut opts = settings.to_upload_options(Some(email), None);
                                    opts.use_quota = false;
                                    opts.saver = false;
                                    opts.recursive = false;
                                    opts.delete_from_host = false;
                                    crate::reclaimer::run_reclaim_finalize(
                                        &st.db,
                                        &cloud,
                                        st.uploader.as_ref(),
                                        &jid,
                                        true,
                                        &opts,
                                        st.reclaim_pause.clone(),
                                        st.reclaim_stop.clone(),
                                        upload_concurrency,
                                        Some(cb),
                                    )
                                    .await
                                }
                                Err(e) => {
                                    let _ = crate::diagnostics::append_error_log(
                                        &st.paths.logs_dir,
                                        "reclaimer:auto_empty_trash",
                                        &e.to_string(),
                                        None,
                                        Some(&format!("job_id={jid}")),
                                    );
                                    Ok(job_after)
                                }
                            }
                        }
                        other => other,
                    }
                }
            };
            let res = tokio::select! {
                biased;
                _ = interrupt_rx.changed() => {
                    let is_cancel = st.reclaim_stop.load(Ordering::Relaxed);
                    let _ = st.finalize_interrupted_reclaim(&jid, is_cancel);
                    return;
                }
                r = work_fut => r,
            };
            match res {
                Ok(fin_job) => {
                    let _ = st.db.reconcile_reclaim_job_counts(&jid);
                    let _ = st.flush_db_if_dirty(true);
                    if fin_job.status == "done"
                        || (fin_job.status == "completed_with_errors" && fin_job.completed_items > 0)
                    {
                        let _ = st
                            .reconcile_space_consuming_after_reclaim(&email_for_reconcile)
                            .await;
                    }
                    let _ = st.flush_db_if_dirty(true);
                    st.emit("reclaim:updated", json!({ "jobId": jid, "ok": true }));
                    if fin_job.status == "done" {
                        st.maybe_trigger_reclaim_power_action(&jid);
                    }
                }
                Err(e) => {
                    let msg = e.to_string();
                    let next_err_status = if matches!(e, crate::reclaimer::ReclaimError::SafetyViolation(_)) {
                        "paused"
                    } else if crate::reclaimer::is_network_error_msg(&msg) {
                        "paused_offline"
                    } else {
                        "failed"
                    };
                    let _ = st.db.reconcile_reclaim_job_counts(&jid);
                    let _ = st.db.update_reclaim_job_status(&jid, next_err_status);
                    let _ = st.flush_db_if_dirty(true);
                    let _ = crate::diagnostics::append_error_log(
                        &st.paths.logs_dir,
                        "reclaimer",
                        &msg,
                        None,
                        Some(&format!("job_id={jid}")),
                    );
                    st.emit(
                        "reclaim:progress",
                        json!({
                            "jobId": jid,
                            "status": next_err_status,
                            "itemId": null,
                            "filename": null,
                            "isVideo": false,
                            "step": next_err_status,
                            "itemPercent": 0,
                            "downloadedBytes": 0,
                            "totalBytes": null,
                            "completed": 0,
                            "failed": 0,
                            "total": total_items,
                            "message": msg,
                        }),
                    );
                    st.emit(
                        "reclaim:updated",
                        json!({ "jobId": jid, "ok": false, "error": msg }),
                    );
                }
            }
        });
        Ok(next_status.to_string())
    }

    /// Saves an edited photo (copy or replace-original) with optional EXIF/GPS/album/metadata
    /// preservation and zero-quota upload. Original is ONLY trashed when `mode == "replace"`
    /// AND the new upload strictly succeeded.
    pub async fn save_edited_photo(
        self: &Arc<Self>,
        source_media_key: &str,
        filename: &str,
        image_bytes: Vec<u8>,
        mode: &str,
        preserve_metadata: bool,
    ) -> Result<SaveEditedPhotoResult, String> {
        let mode_norm = mode.trim().to_ascii_lowercase();
        if mode_norm != "copy" && mode_norm != "replace" {
            return Err("Invalid save mode: expected 'copy' or 'replace'".to_string());
        }
        if image_bytes.is_empty() {
            return Err("Edited image data is empty".to_string());
        }
        if image_bytes.len() > 100 * 1024 * 1024 {
            return Err("Edited image exceeds 100 MiB limit".to_string());
        }
        let ext = detect_supported_image_ext(&image_bytes)
            .ok_or_else(|| "Unsupported image format (expected JPEG, PNG, or WebP)".to_string())?;

        let email = self.active_email()?;
        let details = self
            .get_photo_details_cached(&email, source_media_key)
            .await
            .ok();
        let db_rec = self.db.get_media_record(source_media_key).ok().flatten();

        let source_dedup_key = details
            .as_ref()
            .and_then(|d| d.dedup_key.clone())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| db_rec.as_ref().map(|r| r.dedup_key.clone()).filter(|s| !s.trim().is_empty()));
        let timestamp_ms = details
            .as_ref()
            .map(|d| d.timestamp_ms)
            .filter(|t| *t > 0)
            .or_else(|| db_rec.as_ref().map(|r| r.timestamp_ms))
            .unwrap_or(0);
        let tz_offset_ms = details
            .as_ref()
            .map(|d| d.timezone_offset_ms)
            .filter(|t| *t != 0)
            .or_else(|| db_rec.as_ref().map(|r| r.timezone_offset_ms))
            .unwrap_or(0);
        let is_favorite = details
            .as_ref()
            .map(|d| d.is_favorite)
            .or_else(|| db_rec.as_ref().map(|r| r.is_favorite))
            .unwrap_or(false);
        let description = details
            .as_ref()
            .map(|d| d.description.clone())
            .unwrap_or_default();
        let album_keys: Vec<String> = if let Some(ref d) = details {
            d.albums.iter().map(|a| a.album_key.clone()).collect()
        } else {
            db_rec.as_ref().map(|r| r.albums.clone()).unwrap_or_default()
        };
        let orig_name = details
            .as_ref()
            .map(|d| d.filename.clone())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| db_rec.as_ref().map(|r| r.filename.clone()).filter(|s| !s.trim().is_empty()))
            .unwrap_or_else(|| "photo".to_string());

        let base_name = if !filename.trim().is_empty() {
            filename.trim().to_string()
        } else {
            orig_name.clone()
        };
        let sanitized_name = sanitize_edited_filename(&base_name, ext, mode_norm == "copy");

        let staging_dir = self
            .paths
            .data_dir
            .join("edited_uploads")
            .join(uuid::Uuid::new_v4().to_string());
        tokio::fs::create_dir_all(&staging_dir)
            .await
            .map_err(|e| format!("Failed creating staging dir: {e}"))?;
        let edited_path = staging_dir.join(&sanitized_name);
        tokio::fs::write(&edited_path, &image_bytes)
            .await
            .map_err(|e| {
                let _ = std::fs::remove_dir_all(&staging_dir);
                format!("Failed writing edited image: {e}")
            })?;

        let settings = self.settings();
        if preserve_metadata {
            let fallback_dt = chrono::DateTime::from_timestamp_millis(timestamp_ms).map(|dt_utc| {
                let off_sec = if tz_offset_ms != 0 {
                    (tz_offset_ms / 1000) as i32
                } else {
                    settings.default_timezone_offset_hours * 3600
                };
                let tz = chrono::FixedOffset::east_opt(off_sec)
                    .unwrap_or_else(|| chrono::FixedOffset::east_opt(7 * 3600).unwrap());
                dt_utc.with_timezone(&tz)
            });

            if let Some(et) = self.exiftool_path() {
                let orig_tmp = staging_dir.join(format!("__orig_{}.bin", uuid::Uuid::new_v4().simple()));
                let orig_ok = self
                    .download_original_to_path(source_media_key, &orig_tmp)
                    .await
                    .is_ok();
                let edited_c = edited_path.clone();
                if orig_ok {
                    let orig_c = orig_tmp.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        crate::exif::copy_exif_from_original(&et, &orig_c, &edited_c, fallback_dt)
                    })
                    .await;
                    let _ = tokio::fs::remove_file(&orig_tmp).await;
                } else if let Some(dt) = fallback_dt {
                    let file_type = match ext {
                        "png" => "PNG",
                        "webp" => "WEBP",
                        _ => "JPEG",
                    }
                    .to_string();
                    let _ = tokio::task::spawn_blocking(move || {
                        crate::exif::write_dates_batch(
                            &et,
                            &[crate::exif::ExifWriteItem {
                                path: edited_c,
                                file_type,
                                dt,
                            }],
                        )
                    })
                    .await;
                }
            }
            if let Some(dt) = fallback_dt {
                let _ = crate::exif::set_file_mtime(&edited_path, dt.timestamp());
            }
        }

        let mut opts = settings.to_upload_options(Some(email.clone()), None);
        opts.use_quota = false;
        opts.saver = false;
        opts.recursive = false;
        opts.delete_from_host = false;
        opts.force = true;
        opts.date_from_filename = false;

        let upload_res = self
            .uploader
            .upload_paths(std::slice::from_ref(&edited_path), &opts)
            .await;

        let summary = match upload_res {
            Ok(s) => s,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&staging_dir);
                return Err(format!("Upload failed: {e}"));
            }
        };
        let first_ok = summary.results.first().map(|r| r.success).unwrap_or(false);
        if summary.succeeded == 0 && !first_ok {
            let err_msg = summary
                .results
                .first()
                .and_then(|r| r.error.clone())
                .unwrap_or_else(|| "upload failed".to_string());
            let _ = std::fs::remove_dir_all(&staging_dir);
            return Err(format!("Upload failed: {err_msg}"));
        }

        let new_media_key = summary.results.first().and_then(|r| r.media_key.clone());
        let mut restored_albums = 0usize;
        let mut restored_favorite = false;
        let mut restored_description = false;

        if preserve_metadata {
            if let Some(ref new_mk) = new_media_key {
                for ak in &album_keys {
                    let is_shared = self.db.is_album_shared(ak).unwrap_or(false);
                    let mk_c = new_mk.clone();
                    let ak_c = ak.clone();
                    let ok = self
                        .rpc_with_refresh(&email, move |rpc| {
                            let mk_c = mk_c.clone();
                            let ak_c = ak_c.clone();
                            async move {
                                if is_shared {
                                    rpc.add_items_to_shared_album(&[mk_c], &ak_c).await
                                } else {
                                    rpc.add_items_to_album(&[mk_c], &ak_c).await
                                }
                            }
                        })
                        .await
                        .is_ok();
                    if ok {
                        let _ = self
                            .db
                            .add_items_to_album_local(ak, std::slice::from_ref(new_mk));
                        restored_albums += 1;
                    }
                }
                if is_favorite || !description.trim().is_empty() {
                    let mk_c = new_mk.clone();
                    if let Ok(info) = self
                        .rpc_with_refresh(&email, move |rpc| {
                            let mk_c = mk_c.clone();
                            async move { rpc.get_item_info_ext(&mk_c, None).await }
                        })
                        .await
                    {
                        if let Some(new_dk) = info.dedup_key.filter(|s| !s.trim().is_empty()) {
                            if is_favorite {
                                let dk_c = new_dk.clone();
                                if self
                                    .rpc_with_refresh(&email, move |rpc| {
                                        let dk_c = dk_c.clone();
                                        async move { rpc.set_favorite(&[dk_c], true).await }
                                    })
                                    .await
                                    .is_ok()
                                {
                                    restored_favorite = true;
                                }
                            }
                            if !description.trim().is_empty() {
                                let dk_c = new_dk.clone();
                                let desc_c = description.clone();
                                if self
                                    .rpc_with_refresh(&email, move |rpc| {
                                        let dk_c = dk_c.clone();
                                        let desc_c = desc_c.clone();
                                        async move { rpc.set_item_description(&dk_c, &desc_c).await }
                                    })
                                    .await
                                    .is_ok()
                                {
                                    restored_description = true;
                                }
                            }
                        }
                    }
                }
            }
        }

        let mut trashed_original = false;
        if mode_norm == "replace" {
            if let Some(dk) = source_dedup_key {
                let dk_c = dk.clone();
                if self
                    .rpc_with_refresh(&email, move |rpc| {
                        let dk_c = dk_c.clone();
                        async move { rpc.move_items_to_trash(&[dk_c]).await }
                    })
                    .await
                    .is_ok()
                {
                    let _ = self
                        .db
                        .delete_media_by_keys(&[source_media_key.to_string()]);
                    self.invalidate_photo_details(&[source_media_key.to_string()])
                        .await;
                    trashed_original = true;
                }
            }
        }

        let _ = tokio::fs::remove_dir_all(&staging_dir).await;
        self.emit(
            "upload:done",
            serde_json::to_value(&summary).unwrap_or(json!({})),
        );
        let st_bg = self.clone();
        self.spawn_bg(async move {
            let _ = st_bg.smart_resync_library(0, false).await;
        });

        Ok(SaveEditedPhotoResult {
            mode: mode_norm,
            filename: sanitized_name,
            new_media_key,
            trashed_original,
            restored_albums,
            restored_favorite,
            restored_description,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveEditedPhotoResult {
    pub mode: String,
    pub filename: String,
    pub new_media_key: Option<String>,
    pub trashed_original: bool,
    pub restored_albums: usize,
    pub restored_favorite: bool,
    pub restored_description: bool,
}

/// Decodes a standard base64 string (stripping any optional `data:...;base64,` URL prefix).
pub fn decode_base64_bytes(b64: &str) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    let trimmed = b64.trim();
    let raw = trimmed
        .split_once(";base64,")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    base64::engine::general_purpose::STANDARD
        .decode(raw)
        .map_err(|e| format!("Invalid base64 image data: {e}"))
}

fn detect_supported_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        Some("jpg")
    } else if bytes.len() >= 8 && bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("png")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

fn sanitize_edited_filename(raw: &str, ext: &str, append_edited: bool) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let cleaned: String = base
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
        .collect();
    let stem = Path::new(&cleaned)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.trim_matches('.').trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("photo");
    if append_edited && !stem.to_ascii_lowercase().ends_with("_edited") {
        format!("{stem}_edited.{ext}")
    } else {
        format!("{stem}.{ext}")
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

        if state.is_offline.load(Ordering::Relaxed) {
            if let Ok(mut guard) = state.queue_state.lock() {
                if guard.status != "waiting_network" {
                    guard.status = "waiting_network".to_string();
                }
            }
            state.emit_queue();
            tokio::time::sleep(Duration::from_secs(3)).await;
            let _ = state.check_connectivity().await;
            continue;
        }

        let settings = state.settings();
        let threads = crate::config::OPTIMAL_UPLOAD_THREADS;
        let max_batch = crate::config::OPTIMAL_UPLOAD_BATCH_ITEMS;
        let max_batch_bytes = crate::config::OPTIMAL_UPLOAD_BATCH_BYTES as u64;

        // Pop a homogeneous adaptive micro-batch (same account & album, up to 48 files / 256 MiB)
        // so one `gotohp-cli -t 6` process reuses one OAuth token + HTTP/2 connection pool.
        let batch_items: Vec<UploadQueueItem> = {
            let Ok(mut guard) = state.queue_state.lock() else {
                break;
            };
            let first_pos = guard.items.iter().position(|i| i.status == "queued");
            if let Some(idx0) = first_pos {
                let target_email = guard.items[idx0].account_email.clone();
                let target_album = guard.items[idx0].album.clone();
                let target_lock = guard.items[idx0].lock_after_upload;
                let mut picked = Vec::with_capacity(max_batch);
                let mut picked_bytes: u64 = 0;
                let now = Database::now_ms();
                guard.status = "running".to_string();
                guard.current_id = Some(guard.items[idx0].id.clone());
                for item in guard.items.iter_mut() {
                    if picked.len() >= max_batch {
                        break;
                    }
                    if item.status == "queued"
                        && item.account_email == target_email
                        && item.album == target_album
                        && item.lock_after_upload == target_lock
                    {
                        let sz = item.size_bytes;
                        if !picked.is_empty() && picked_bytes.saturating_add(sz) > max_batch_bytes {
                            break;
                        }
                        picked_bytes = picked_bytes.saturating_add(sz);
                        item.status = "uploading".to_string();
                        item.progress_pct = 25;
                        item.updated_at = now;
                        let _ = state.db.upsert_queue_item(item);
                        picked.push(item.clone());
                    }
                }
                picked
            } else {
                guard.status = "idle".to_string();
                guard.current_id = None;
                recompute_queue_stats(&mut guard);
                Vec::new()
            }
        };

        if batch_items.is_empty() {
            state.emit_queue();
            let snap = state.queue_snapshot();
            let completed = snap.completed;
            state.emit("upload:done", json!({ "queue": snap }));
            if completed > 0 {
                let st = state.clone();
                state.spawn_bg(async move {
                    let _ = st.smart_resync_library(15_000, false).await;
                });
            }
            break;
        }
        state.emit_queue();

        let first_item = &batch_items[0];
        let lock_batch = first_item.lock_after_upload;
        let item_email = if !first_item.account_email.trim().is_empty() {
            first_item.account_email.clone()
        } else {
            state.active_email().unwrap_or_default()
        };
        if lock_batch {
            let has_web = !item_email.is_empty()
                && state
                    .secrets
                    .load_web_session(&item_email)
                    .ok()
                    .flatten()
                    .is_some();
            if !has_web {
                let err_msg = "Locked Folder upload requires a linked Google Photos web session (Accounts → Link Web).".to_string();
                if let Ok(mut guard) = state.queue_state.lock() {
                    let now = Database::now_ms();
                    for it in &batch_items {
                        if let Some(slot) = guard.items.iter_mut().find(|i| i.id == it.id) {
                            slot.status = "failed".to_string();
                            slot.progress_pct = 0;
                            slot.error = Some(err_msg.clone());
                            slot.updated_at = now;
                            let _ = state.db.upsert_queue_item(slot);
                        }
                    }
                    recompute_queue_stats(&mut guard);
                }
                state.emit_queue();
                continue;
            }
        }
        let mut opts = settings.to_upload_options(
            (!item_email.is_empty()).then_some(item_email.clone()),
            if lock_batch { None } else { first_item.album.clone() },
        );
        opts.recursive = false;
        opts.threads = threads;

        // Hash auto-sync folder items and Locked Folder items in parallel on blocking pool
        let hash_targets: Vec<(usize, PathBuf)> = batch_items
            .iter()
            .enumerate()
            .filter(|(_, it)| it.folder_id.is_some() || it.lock_after_upload)
            .map(|(i, it)| (i, PathBuf::from(&it.path)))
            .collect();
        let sha1_map: std::collections::HashMap<usize, String> = if hash_targets.is_empty() {
            std::collections::HashMap::new()
        } else {
            tokio::task::spawn_blocking(move || {
                use rayon::prelude::*;
                hash_targets
                    .into_par_iter()
                    .filter_map(|(i, p)| sha1_file_hex(&p).ok().map(|h| (i, h)))
                    .collect::<std::collections::HashMap<usize, String>>()
            })
            .await
            .unwrap_or_default()
        };

        let delete_folders: std::collections::HashSet<String> = state
            .db
            .list_sync_folders(None)
            .unwrap_or_default()
            .into_iter()
            .filter(|f| f.delete_after_upload)
            .map(|f| f.id)
            .collect();

        // Partition into instant SHA-1 skips vs paths to send to gotohp-cli
        let mut outcomes: Vec<Option<(String, Option<String>)>> = vec![None; batch_items.len()];
        let mut uploaded_media_keys: Vec<Option<String>> = vec![None; batch_items.len()];
        let mut to_upload_indices: Vec<usize> = Vec::with_capacity(batch_items.len());
        let mut to_upload_paths: Vec<PathBuf> = Vec::with_capacity(batch_items.len());
        for (idx, it) in batch_items.iter().enumerate() {
            if !it.lock_after_upload {
                if let (Some(sha1), Some(_)) = (sha1_map.get(&idx), &it.folder_id) {
                    if !settings.force_upload
                        && state.db.has_sha1_for_account(&item_email, sha1).unwrap_or(false)
                    {
                        outcomes[idx] = Some(("skipped".to_string(), None));
                        continue;
                    }
                }
            }
            to_upload_indices.push(idx);
            to_upload_paths.push(PathBuf::from(&it.path));
        }

        if !to_upload_paths.is_empty() {
            let norm_path = |s: &str| -> String {
                s.trim().replace('\\', "/").to_lowercase()
            };
            match state.uploader.upload_paths(&to_upload_paths, &opts).await {
                Ok(summary) => {
                    let mut by_path: std::collections::HashMap<String, usize> =
                        std::collections::HashMap::new();
                    let mut by_name: std::collections::HashMap<String, Vec<usize>> =
                        std::collections::HashMap::new();
                    for (ri, r) in summary.results.iter().enumerate() {
                        if !r.path.trim().is_empty() {
                            by_path.insert(norm_path(&r.path), ri);
                            if let Some(fname) = Path::new(&r.path)
                                .file_name()
                                .and_then(|n| n.to_str())
                            {
                                by_name.entry(fname.to_lowercase()).or_default().push(ri);
                            }
                        }
                    }
                    for (pos, &idx) in to_upload_indices.iter().enumerate() {
                        let it = &batch_items[idx];
                        let matched = by_path
                            .get(&norm_path(&it.path))
                            .copied()
                            .or_else(|| {
                                by_name
                                    .get(&it.filename.to_lowercase())
                                    .and_then(|v| (v.len() == 1).then_some(v[0]))
                            })
                            .or_else(|| {
                                (summary.results.len() == to_upload_indices.len()).then_some(pos)
                            })
                            .and_then(|ri| summary.results.get(ri));
                        let (st, err_opt, mk_opt) = if let Some(r) = matched {
                            if r.success {
                                ("done".to_string(), None, r.media_key.clone())
                            } else if r.skipped {
                                ("skipped".to_string(), None, r.media_key.clone())
                            } else {
                                (
                                    "failed".to_string(),
                                    Some(r.error.clone().unwrap_or_else(|| "upload failed".into())),
                                    None,
                                )
                            }
                        } else if summary.failed == 0 && summary.succeeded >= to_upload_indices.len()
                        {
                            ("done".to_string(), None, None)
                        } else if summary.failed == 0 && summary.skipped > 0 {
                            ("skipped".to_string(), None, None)
                        } else {
                            ("failed".to_string(), Some("upload failed".into()), None)
                        };

                        if let Some(sha1) = sha1_map.get(&idx) {
                            if st == "done" {
                                if !item_email.is_empty() {
                                    let _ = state.db.insert_sha1(
                                        sha1,
                                        &item_email,
                                        mk_opt.as_deref(),
                                        &it.filename,
                                        "queue",
                                    );
                                }
                                if let Some(fid) = it.folder_id.as_deref() {
                                    let _ = state.db.record_sync_history(
                                        &item_email,
                                        fid,
                                        &it.path,
                                        sha1,
                                        "uploaded",
                                        mk_opt.as_deref(),
                                        None,
                                    );
                                    if delete_folders.contains(fid) {
                                        let _ = std::fs::remove_file(Path::new(&it.path));
                                    }
                                }
                            } else if st == "skipped" {
                                if let Some(fid) = it.folder_id.as_deref() {
                                    let _ = state.db.record_sync_history(
                                        &item_email,
                                        fid,
                                        &it.path,
                                        sha1,
                                        "skipped",
                                        None,
                                        None,
                                    );
                                }
                            } else if let Some(fid) = it.folder_id.as_deref() {
                                let _ = state.db.record_sync_history(
                                    &item_email,
                                    fid,
                                    &it.path,
                                    sha1,
                                    "failed",
                                    None,
                                    err_opt.as_deref(),
                                );
                            }
                        }
                        uploaded_media_keys[idx] = mk_opt;
                        outcomes[idx] = Some((st, err_opt));
                    }
                }
                Err(e) => {
                    let es = e.to_string();
                    for &idx in &to_upload_indices {
                        let it = &batch_items[idx];
                        if let (Some(sha1), Some(fid)) =
                            (sha1_map.get(&idx), it.folder_id.as_deref())
                        {
                            let _ = state.db.record_sync_history(
                                &item_email,
                                fid,
                                &it.path,
                                sha1,
                                "failed",
                                None,
                                Some(&es),
                            );
                        }
                        outcomes[idx] = Some(("failed".to_string(), Some(es.clone())));
                    }
                }
            }
        }

        if lock_batch {
            use crate::reclaimer::ReclaimCloudClient;
            use base64::Engine;

            let lock_indices: Vec<usize> = outcomes
                .iter()
                .enumerate()
                .filter_map(|(idx, o)| {
                    matches!(o.as_ref().map(|(st, _)| st.as_str()), Some("done" | "skipped"))
                        .then_some(idx)
                })
                .collect();

            if !lock_indices.is_empty() {
                let cloud = crate::reclaimer::LiveReclaimCloudClient::new(
                    state.clone(),
                    item_email.clone(),
                );
                let sha1_b64_for = |idx: usize| -> Option<String> {
                    let h = sha1_map.get(&idx)?;
                    let raw = hex::decode(h).ok()?;
                    Some(base64::engine::general_purpose::STANDARD.encode(raw))
                };

                let mut with_mk: Vec<(usize, String, Option<String>)> = Vec::new();
                let mut hash_only: Vec<(usize, String)> = Vec::new();
                for &idx in &lock_indices {
                    let sha1_b64 = sha1_b64_for(idx);
                    if let Some(mk) = uploaded_media_keys[idx]
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                    {
                        with_mk.push((idx, mk.to_string(), sha1_b64));
                    } else if let Some(hb64) = sha1_b64 {
                        hash_only.push((idx, hb64));
                    } else {
                        outcomes[idx] = Some((
                            "failed".to_string(),
                            Some("Uploaded to Photos, but could not resolve dedup key to move into Locked Folder.".to_string()),
                        ));
                    }
                }

                let mut resolved_to_move: Vec<(usize, Option<String>, String)> = Vec::new();
                let mut already_locked_indices: std::collections::HashSet<usize> =
                    std::collections::HashSet::new();

                if !with_mk.is_empty() {
                    let pairs: Vec<(String, Option<String>)> = with_mk
                        .iter()
                        .map(|(_, mk, h)| (mk.clone(), h.clone()))
                        .collect();
                    let found = cloud.resolve_uploaded_batch(&pairs).await;
                    let mut missing_locked_pairs: Vec<(String, Option<String>)> = Vec::new();
                    let mut missing_by_mk: HashMap<String, usize> = HashMap::new();
                    for (idx, mk, h) in &with_mk {
                        if let Some((dk, _)) = found.get(mk) {
                            resolved_to_move.push((*idx, Some(mk.clone()), dk.clone()));
                        } else if h.is_some() {
                            missing_locked_pairs.push((mk.clone(), h.clone()));
                            missing_by_mk.insert(mk.clone(), *idx);
                        } else {
                            outcomes[*idx] = Some((
                                "failed".to_string(),
                                Some("Uploaded to Photos, but could not resolve dedup key to move into Locked Folder.".to_string()),
                            ));
                        }
                    }
                    if !missing_locked_pairs.is_empty() {
                        let locked_found = cloud
                            .resolve_locked_uploaded_batch(&missing_locked_pairs)
                            .await;
                        for (mk, idx) in missing_by_mk {
                            if locked_found.contains_key(&mk) {
                                already_locked_indices.insert(idx);
                            } else {
                                outcomes[idx] = Some((
                                    "failed".to_string(),
                                    Some("Uploaded to Photos, but could not resolve dedup key to move into Locked Folder.".to_string()),
                                ));
                            }
                        }
                    }
                }

                if !hash_only.is_empty() {
                    let hashes: Vec<String> = hash_only.iter().map(|(_, h)| h.clone()).collect();
                    let h_req = hashes.clone();
                    let normal_matches = state
                        .rpc_with_refresh(&item_email, move |rpc| {
                            let req = h_req.clone();
                            async move { rpc.get_remote_matches_by_hash(&req).await }
                        })
                        .await
                        .unwrap_or_default();
                    let mut normal_by_hash: HashMap<String, (Option<String>, String)> = HashMap::new();
                    for m in normal_matches {
                        if let Some(dk) = m.dedup_key.filter(|s| !s.is_empty()) {
                            let key = crate::state::dedup_key_to_sha1_b64(&dk).unwrap_or_default();
                            if !key.is_empty() {
                                normal_by_hash.entry(key).or_insert((m.media_key, dk));
                            }
                        }
                    }
                    let mut still_missing: Vec<(usize, String)> = Vec::new();
                    for (idx, hb64) in hash_only {
                        if let Some((mk_opt, dk)) = normal_by_hash.get(&hb64) {
                            resolved_to_move.push((idx, mk_opt.clone(), dk.clone()));
                        } else {
                            still_missing.push((idx, hb64));
                        }
                    }
                    if !still_missing.is_empty() {
                        let lh: Vec<String> = still_missing.iter().map(|(_, h)| h.clone()).collect();
                        let locked_matches = state
                            .rpc_with_refresh(&item_email, move |rpc| {
                                let req = lh.clone();
                                async move { rpc.get_remote_matches_by_hash_including_locked(&req).await }
                            })
                            .await
                            .unwrap_or_default();
                        let locked_hashes: std::collections::HashSet<String> = locked_matches
                            .into_iter()
                            .filter_map(|m| m.dedup_key)
                            .filter_map(|dk| crate::state::dedup_key_to_sha1_b64(&dk))
                            .collect();
                        for (idx, hb64) in still_missing {
                            if locked_hashes.contains(&hb64) {
                                already_locked_indices.insert(idx);
                            } else {
                                outcomes[idx] = Some((
                                    "failed".to_string(),
                                    Some("Uploaded to Photos, but could not resolve dedup key to move into Locked Folder.".to_string()),
                                ));
                            }
                        }
                    }
                }

                for idx in already_locked_indices {
                    outcomes[idx] = Some(("done".to_string(), None));
                }

                if !resolved_to_move.is_empty() {
                    let mut moved_mks: Vec<String> = Vec::new();
                    for chunk in resolved_to_move.chunks(50) {
                        let dks: Vec<String> = chunk.iter().map(|(_, _, dk)| dk.clone()).collect();
                        match cloud.move_to_locked_folder_checked(&dks).await {
                            Ok(not_found) => {
                                let nf_set: std::collections::HashSet<String> = not_found
                                    .into_iter()
                                    .map(|s| s.trim().to_string())
                                    .collect();
                                for (idx, mk_opt, dk) in chunk {
                                    if nf_set.contains(dk.trim()) {
                                        outcomes[*idx] = Some((
                                            "failed".to_string(),
                                            Some("Uploaded to Photos, but Locked Folder move returned NOT_FOUND.".to_string()),
                                        ));
                                    } else {
                                        outcomes[*idx] = Some(("done".to_string(), None));
                                        if let Some(mk) = mk_opt.as_deref().filter(|s| !s.is_empty()) {
                                            moved_mks.push(mk.to_string());
                                        }
                                    }
                                }
                            }
                            Err(e) => {
                                let msg = format!(
                                    "Uploaded to Photos, but failed moving to Locked Folder: {e}"
                                );
                                for (idx, _, _) in chunk {
                                    outcomes[*idx] = Some(("failed".to_string(), Some(msg.clone())));
                                }
                            }
                        }
                    }
                    if !moved_mks.is_empty() {
                        let _ = state.db.delete_media_by_keys(&moved_mks);
                        state.invalidate_photo_details(&moved_mks).await;
                        state.invalidate_locked_folder_cache(&item_email);
                    }
                }
            }
        }

        let any_net_fail = outcomes.iter().any(|o| {
            matches!(
                o,
                Some((st, Some(err)))
                    if st == "failed"
                        && !err.starts_with("Uploaded to Photos,")
                        && crate::reclaimer::is_network_error_msg(err)
            )
        });

        if any_net_fail {
            state.is_offline.store(true, Ordering::Relaxed);
            state.emit("network:status", json!({ "online": false }));
        }

        if let Ok(mut guard) = state.queue_state.lock() {
            let now = Database::now_ms();
            for (idx, it) in batch_items.iter().enumerate() {
                let Some((new_status, err_msg)) = outcomes[idx].clone() else {
                    continue;
                };
                let requeue_offline = new_status == "failed"
                    && err_msg
                        .as_deref()
                        .is_some_and(|e| {
                            !e.starts_with("Uploaded to Photos,")
                                && crate::reclaimer::is_network_error_msg(e)
                        });
                if let Some(slot) = guard.items.iter_mut().find(|i| i.id == it.id) {
                    if requeue_offline {
                        slot.status = "queued".to_string();
                        slot.progress_pct = 0;
                        slot.error = Some("waiting for network".to_string());
                    } else {
                        slot.status = new_status;
                        slot.progress_pct = 100;
                        slot.error = err_msg;
                    }
                    slot.updated_at = now;
                    let _ = state.db.upsert_queue_item(slot);
                }
            }
            if any_net_fail {
                guard.status = "waiting_network".to_string();
                guard.current_id = None;
            }
            recompute_queue_stats(&mut guard);
        }
        state.emit_queue();
    }
    state.queue_running.store(false, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::cookie::CookieStore;

    #[test]
    fn test_jar_isolates_host_only_osid_cookies() {
        let session = StoredWebSession {
            cookie_header: "SID=shared_sid; OSID=photos_osid; __Secure-OSID=photos_sec_osid; COMPASS=p_comp".to_string(),
            wiz: crate::rpc::types::WizSession {
                at: "at".into(),
                f_sid: "fsid".into(),
                bl: "bl".into(),
                path: "/_/PhotosUi/".into(),
                account: "op@gmail.com".into(),
                rapt: None,
            },
            accounts_cookie_header: Some("SID=shared_sid; LSID=acc_lsid; __Host-1PLSID=acc_h1".to_string()),
            fife_cookie_header: Some("SID=shared_sid; OSID=fife_osid; __Secure-OSID=fife_sec_osid".to_string()),
        };
        let jar = build_jar_from_session(&session);

        let fife_hdr = jar
            .cookies(&reqwest::Url::parse("https://photos.fife.usercontent.google.com/pw/abc").unwrap())
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(fife_hdr.contains("OSID=fife_osid"), "fife_hdr={fife_hdr}");
        assert!(fife_hdr.contains("__Secure-OSID=fife_sec_osid"), "fife_hdr={fife_hdr}");
        assert!(!fife_hdr.contains("photos_osid"), "leaked photos OSID into fife: {fife_hdr}");
        assert!(!fife_hdr.contains("photos_sec_osid"), "leaked photos __Secure-OSID into fife: {fife_hdr}");
        assert!(fife_hdr.contains("SID=shared_sid"), "missing shared SID: {fife_hdr}");

        let photos_hdr = jar
            .cookies(&reqwest::Url::parse("https://photos.google.com/").unwrap())
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(photos_hdr.contains("OSID=photos_osid"), "photos_hdr={photos_hdr}");
        assert!(photos_hdr.contains("__Secure-OSID=photos_sec_osid"), "photos_hdr={photos_hdr}");
        assert!(!photos_hdr.contains("fife_osid"), "leaked fife OSID into photos: {photos_hdr}");

        let acc_hdr = jar
            .cookies(&reqwest::Url::parse("https://accounts.google.com/ServiceLogin").unwrap())
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(acc_hdr.contains("LSID=acc_lsid"), "acc_hdr={acc_hdr}");
        assert!(acc_hdr.contains("__Host-1PLSID=acc_h1"), "acc_hdr={acc_hdr}");
    }

    #[test]
    fn test_cap_range_header_bounds_open_and_large_ranges() {
        let max = 4 * 1024 * 1024;
        assert_eq!(cap_range_header(None, max), "bytes=0-4194303");
        assert_eq!(cap_range_header(Some(""), max), "bytes=0-4194303");
        assert_eq!(cap_range_header(Some("bytes=0-"), max), "bytes=0-4194303");
        assert_eq!(
            cap_range_header(Some("bytes=1048576-"), max),
            "bytes=1048576-5242879"
        );
        assert_eq!(
            cap_range_header(Some("bytes=0-99999999"), max),
            "bytes=0-4194303"
        );
        assert_eq!(
            cap_range_header(Some("bytes=100-500"), max),
            "bytes=100-500"
        );
    }

    #[test]
    fn test_thumb_cache_stats_prune_and_clear() {
        let dir = std::env::temp_dir().join(format!("zq_thumb_cache_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let base = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        for i in 0..5u64 {
            let p = dir.join(format!("k{i}_256x256_n.bin"));
            std::fs::write(&p, vec![1u8; 100]).unwrap();
            let f = std::fs::File::options().write(true).open(&p).unwrap();
            let _ = f.set_modified(base + Duration::from_secs(i * 10));
        }
        let (cnt, bytes) = thumb_cache_stats_dir(&dir);
        assert_eq!(cnt, 5);
        assert_eq!(bytes, 500);

        let pruned = prune_thumb_cache_dir(&dir, 350, 10);
        assert!(pruned >= 2, "expected at least 2 pruned, got {pruned}");
        let (cnt_after, bytes_after) = thumb_cache_stats_dir(&dir);
        assert!(bytes_after <= 280, "bytes_after={bytes_after}");
        assert!(cnt_after <= 3, "cnt_after={cnt_after}");
        assert!(dir.join("k4_256x256_n.bin").exists());
        assert!(!dir.join("k0_256x256_n.bin").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_unified_cache_stats_prune_clear_and_move() {
        let base = std::env::temp_dir().join(format!("zq_unified_cache_{}", uuid::Uuid::new_v4()));
        let new_dir = std::env::temp_dir().join(format!("zq_unified_cache_new_{}", uuid::Uuid::new_v4()));
        let paths = AppPaths::from_base_dir(&base);
        let db = Database::open_in_memory().unwrap();
        let state = AppState::for_tests(paths.clone(), db, Arc::new(crate::uploader::MockUploadEngine));

        let t_file = paths.cache_dir.join("thumbs").join("a.bin");
        let m_file = paths.cache_dir.join("media").join("v_a_bytes0-10.bin");
        let m_meta = paths.cache_dir.join("media").join("v_a_bytes0-10.meta");
        let j_file = paths.cache_dir.join("metadata").join("details_op_mk1.json");
        let base_time = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);

        std::fs::write(&t_file, vec![1u8; 100]).unwrap();
        std::fs::write(&m_file, vec![2u8; 200]).unwrap();
        std::fs::write(&m_meta, b"{}").unwrap();
        std::fs::write(&j_file, vec![3u8; 50]).unwrap();

        let _ = std::fs::File::options().write(true).open(&t_file).unwrap().set_modified(base_time);
        let _ = std::fs::File::options().write(true).open(&m_file).unwrap().set_modified(base_time + Duration::from_secs(20));
        let _ = std::fs::File::options().write(true).open(&m_meta).unwrap().set_modified(base_time + Duration::from_secs(21));
        let _ = std::fs::File::options().write(true).open(&j_file).unwrap().set_modified(base_time + Duration::from_secs(30));

        let stats = state.cache_stats();
        assert_eq!(stats.thumbs_files, 1);
        assert_eq!(stats.thumbs_bytes, 100);
        assert_eq!(stats.media_files, 2);
        assert_eq!(stats.media_bytes, 202);
        assert_eq!(stats.metadata_files, 1);
        assert_eq!(stats.metadata_bytes, 50);
        assert_eq!(stats.total_files, 4);
        assert_eq!(stats.total_bytes, 352);

        // Move cache dir with migration
        let moved = state.change_cache_dir(&new_dir.to_string_lossy(), true).unwrap();
        assert_eq!(moved.total_files, 4);
        assert_eq!(state.settings().cache_dir, new_dir.to_string_lossy());
        assert!(new_dir.join("thumbs").join("a.bin").exists());
        assert!(new_dir.join("media").join("v_a_bytes0-10.bin").exists());
        assert!(new_dir.join("metadata").join("details_op_mk1.json").exists());

        // Reject nested directory
        let nested = new_dir.join("inside");
        assert!(state.change_cache_dir(&nested.to_string_lossy(), true).is_err());

        // Prune oldest-first across unified cache (budget 300 -> target 240 bytes)
        let keep_media = new_dir.join("media").join("keep_full.bin");
        std::fs::write(&keep_media, vec![4u8; 80]).unwrap();
        let _ = std::fs::File::options().write(true).open(&keep_media).unwrap().set_modified(base_time + Duration::from_secs(40));

        let pruned = prune_unified_cache_dir(&new_dir, 300, 100);
        assert!(pruned >= 2);
        assert!(!new_dir.join("thumbs").join("a.bin").exists());
        assert!(!new_dir.join("media").join("v_a_bytes0-10.bin").exists());
        assert!(!new_dir.join("media").join("v_a_bytes0-10.meta").exists());
        assert!(new_dir.join("metadata").join("details_op_mk1.json").exists());
        assert!(keep_media.exists());

        // Clear metadata bucket only
        let (rm_meta, _, after_meta) = state.clear_cache(Some("metadata"), None).await.unwrap();
        assert_eq!(rm_meta, 1);
        assert_eq!(after_meta.metadata_files, 0);
        assert_eq!(after_meta.media_files, 1);

        // Clear all
        let (_, _, after_all) = state.clear_cache(None, None).await.unwrap();
        assert_eq!(after_all.total_files, 0);
        assert_eq!(after_all.total_bytes, 0);

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&new_dir);
    }

    #[tokio::test]
    async fn test_per_account_cache_stats_clear_and_delete_purge() {
        let base = std::env::temp_dir().join(format!("zq_per_acc_cache_{}", uuid::Uuid::new_v4()));
        let paths = AppPaths::from_base_dir(&base);
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("alice@gmail.com", Some(true), Some(true), true)
            .unwrap();
        db.upsert_account("bob@gmail.com", Some(true), Some(true), false)
            .unwrap();
        let state = AppState::for_tests(paths.clone(), db, Arc::new(crate::uploader::MockUploadEngine));

        // Populate isolated caches for alice and bob
        std::fs::create_dir_all(state.thumbs_cache_dir_for("alice@gmail.com")).unwrap();
        std::fs::create_dir_all(state.media_cache_dir_for("alice@gmail.com")).unwrap();
        std::fs::create_dir_all(state.thumbs_cache_dir_for("bob@gmail.com")).unwrap();
        state.ensure_account_cache_tag("alice@gmail.com");
        state.ensure_account_cache_tag("bob@gmail.com");

        let enc_a1 = state.vault.encrypt_bytes(&vec![1u8; 400]).unwrap();
        let enc_a2 = state.vault.encrypt_bytes(&vec![2u8; 600]).unwrap();
        let enc_b1 = state.vault.encrypt_bytes(&vec![3u8; 250]).unwrap();
        std::fs::write(state.thumbs_cache_dir_for("alice@gmail.com").join("t1.bin"), &enc_a1).unwrap();
        std::fs::write(state.media_cache_dir_for("alice@gmail.com").join("m1.bin"), &enc_a2).unwrap();
        std::fs::write(state.thumbs_cache_dir_for("bob@gmail.com").join("t1.bin"), &enc_b1).unwrap();

        // Encrypted thumbs must NOT be purged as corrupt
        assert_eq!(state.purge_corrupt_thumb_cache(), 0);

        let stats = state.cache_stats();
        assert_eq!(stats.accounts.len(), 2);
        let alice = stats.accounts.iter().find(|a| a.email == "alice@gmail.com").unwrap();
        let bob = stats.accounts.iter().find(|a| a.email == "bob@gmail.com").unwrap();
        assert!(alice.is_active);
        assert_eq!(alice.total_files, 2);
        assert_eq!(alice.thumbs_files, 1);
        assert_eq!(alice.media_files, 1);
        assert_eq!(bob.total_files, 1);
        assert_eq!(stats.total_files, 3);
        assert_eq!(stats.total_bytes, alice.total_bytes + bob.total_bytes);

        // Clearing only bob's cache must preserve alice's cache
        let (removed_bob, _, after_bob) = state
            .clear_cache(Some("all"), Some("bob@gmail.com"))
            .await
            .unwrap();
        assert_eq!(removed_bob, 1);
        assert!(!state.account_cache_root("bob@gmail.com").exists());
        assert_eq!(after_bob.total_files, 2);

        // Removing alice via purge_account_runtime wipes alice's cache folder completely
        state.purge_account_runtime("alice@gmail.com").await;
        assert!(!state.account_cache_root("alice@gmail.com").exists());
        let after_alice = state.cache_stats();
        assert_eq!(after_alice.total_files, 0);
        assert_eq!(after_alice.total_bytes, 0);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn test_queue_scoping_and_purge_account_runtime() {
        let base = std::env::temp_dir().join(format!("zq_purge_{}", uuid::Uuid::new_v4()));
        let paths = AppPaths::from_base_dir(&base);
        let db = Database::open_in_memory().unwrap();
        let state = AppState::for_tests(paths, db, Arc::new(crate::uploader::MockUploadEngine));

        {
            let mut q = state.queue_state.lock().unwrap();
            q.status = "running".to_string();
            q.items.push(UploadQueueItem {
                id: "1".into(),
                account_email: "a@gmail.com".into(),
                path: "a.jpg".into(),
                filename: "a.jpg".into(),
                is_video: false,
                size_bytes: 100,
                source: "manual".into(),
                album: None,
                folder_id: None,
                lock_after_upload: false,
                status: "queued".into(),
                progress_pct: 0,
                error: None,
                updated_at: 1000,
            });
            q.items.push(UploadQueueItem {
                id: "2".into(),
                account_email: "b@gmail.com".into(),
                path: "b.jpg".into(),
                filename: "b.jpg".into(),
                is_video: false,
                size_bytes: 200,
                source: "manual".into(),
                album: None,
                folder_id: None,
                lock_after_upload: false,
                status: "queued".into(),
                progress_pct: 0,
                error: None,
                updated_at: 1000,
            });
            recompute_queue_stats(&mut q);
        }

        // No active account must NEVER leak items
        assert!(state.queue_snapshot_for(None).items.is_empty());
        assert!(state.queue_snapshot_for(Some("")).items.is_empty());
        assert_eq!(state.queue_snapshot_for(Some("a@gmail.com")).items.len(), 1);

        state.purge_account_runtime("a@gmail.com").await;
        assert!(state.queue_snapshot_for(Some("a@gmail.com")).items.is_empty());
        assert_eq!(state.queue_snapshot_for(Some("b@gmail.com")).items.len(), 1);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn test_enqueue_upload_paths_from_non_tokio_thread_does_not_panic() {
        let base = std::env::temp_dir().join(format!("zq_bg_spawn_{}", uuid::Uuid::new_v4()));
        let paths = AppPaths::from_base_dir(&base);
        let db = Database::open_in_memory().unwrap();
        let state = AppState::for_tests(paths.clone(), db, Arc::new(crate::uploader::MockUploadEngine));
        state.set_runtime_handle(tokio::runtime::Handle::current());

        let img = base.join("sample.jpg");
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(&img, b"fake-jpeg").unwrap();

        let state_bg = state.clone();
        let img_bg = img.clone();
        let snap = std::thread::spawn(move || {
            state_bg.enqueue_upload_paths(
                vec![img_bg],
                None,
                "manual",
                None,
                Some("op@example.com".to_string()),
            )
        })
        .join()
        .expect("enqueue_upload_paths panicked on non-tokio thread");

        assert_eq!(snap.total, 1);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn test_locked_upload_fails_fast_without_web_session() {
        let base = std::env::temp_dir().join(format!("zq_locked_upload_{}", uuid::Uuid::new_v4()));
        let paths = AppPaths::from_base_dir(&base);
        let db = Database::open_in_memory().unwrap();
        let state = AppState::for_tests(paths, db, Arc::new(crate::uploader::MockUploadEngine));
        state.set_runtime_handle(tokio::runtime::Handle::current());

        let img = base.join("secret.jpg");
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(&img, b"fake-jpeg").unwrap();

        let snap = state.enqueue_upload_paths_to(
            vec![img],
            Some("ShouldBeDropped".to_string()),
            "manual",
            None,
            Some("op@example.com".to_string()),
            true,
        );
        assert_eq!(snap.total, 1);
        assert!(snap.items[0].lock_after_upload);
        assert!(snap.items[0].album.is_none());

        tokio::time::sleep(Duration::from_millis(250)).await;
        let after = state.queue_snapshot_for(Some("op@example.com"));
        assert_eq!(after.items[0].status, "failed");
        assert!(
            after.items[0]
                .error
                .as_deref()
                .unwrap_or("")
                .contains("web session"),
            "unexpected error: {:?}",
            after.items[0].error
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_classify_auth_or_account_error() {
        assert_eq!(
            classify_auth_or_account_error("weblogin failed: AccountDisabled", None),
            Some(("account_disabled", true))
        );
        assert_eq!(
            classify_auth_or_account_error("Account suspended due to activity", None),
            Some(("account_disabled", true))
        );
        assert_eq!(
            classify_auth_or_account_error("NeedsBrowser challenge required", None),
            Some(("account_locked", true))
        );
        assert_eq!(
            classify_auth_or_account_error("policy_violation blocked", None),
            Some(("account_blocked", true))
        );
        assert_eq!(
            classify_auth_or_account_error("BadAuthentication invalid_grant", None),
            Some(("session_expired", true))
        );
        assert_eq!(
            classify_auth_or_account_error("missing rapt token Dbw5Ud", None),
            Some(("rapt_required", false))
        );
        assert_eq!(
            classify_auth_or_account_error("RPC failed: HTTP 503", Some(503)),
            Some(("service_unavailable", false))
        );
        assert_eq!(
            classify_auth_or_account_error("HTTP 401", Some(401)),
            Some(("session_expired", false))
        );
        assert_eq!(
            classify_auth_or_account_error("HTTP 403", Some(403)),
            Some(("session_expired", false))
        );
        assert_eq!(classify_auth_or_account_error("disk full", None), None);
    }

    #[tokio::test]
    async fn test_save_edited_photo_validation_and_copy() {
        let base = std::env::temp_dir().join(format!("zq_edit_test_{}", uuid::Uuid::new_v4()));
        let paths = AppPaths::from_base_dir(&base);
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("ed@gmail.com", Some(true), Some(true), true)
            .unwrap();
        let state = AppState::for_tests(paths, db, Arc::new(crate::uploader::MockUploadEngine));

        // Invalid mode
        let bad_mode = state
            .save_edited_photo("mk1", "a.jpg", b"\xff\xd8\xff\xe0\x00\x10JFIF".to_vec(), "delete", true)
            .await;
        assert!(bad_mode.is_err());

        // Invalid magic bytes
        let bad_bytes = state
            .save_edited_photo("mk1", "a.jpg", b"not an image".to_vec(), "copy", true)
            .await;
        assert!(bad_bytes.is_err());

        // Valid JPEG copy mode
        let ok = state
            .save_edited_photo(
                "mk1",
                "vacation.jpg",
                b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01".to_vec(),
                "copy",
                false,
            )
            .await
            .unwrap();
        assert_eq!(ok.mode, "copy");
        assert_eq!(ok.filename, "vacation_edited.jpg");
        assert!(!ok.trashed_original);

        // Base64 helper strips data URL prefix
        let decoded = decode_base64_bytes("data:image/jpeg;base64,/9j/4AAQ").unwrap();
        assert_eq!(&decoded[0..3], &[0xFF, 0xD8, 0xFF]);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn test_undecryptable_data_detection_and_discard_recovery() {
        let base = std::env::temp_dir().join(format!("zq_recovery_test_{}", uuid::Uuid::new_v4()));
        let paths = AppPaths::from_base_dir(&base);
        paths.ensure_dirs().unwrap();

        // Create encrypted files with vault A, then corrupt / replace vault with vault B
        let vault_a = Arc::new(crate::vault::DataVault::open(base.clone(), true));
        {
            let db_a = Database::open_encrypted(&paths.db_path, &vault_a).unwrap();
            db_a.upsert_account("old@gmail.com", Some(true), Some(true), true)
                .unwrap();
            db_a.flush_encrypted(&vault_a, true).unwrap();
            let enc_cfg = vault_a.encrypt_bytes(b"account:\n  credentials: []").unwrap();
            std::fs::write(&paths.gotohp_config_path, enc_cfg).unwrap();
            let enc_fb = vault_a.encrypt_bytes(b"{}").unwrap();
            std::fs::write(&paths.fallback_secrets_path, enc_fb).unwrap();
            let bad_thumb = vault_a.encrypt_bytes(b"old-thumb-bytes").unwrap();
            std::fs::write(paths.cache_dir.join("thumbs").join("old.bin"), bad_thumb).unwrap();
        }

        // Simulate OS Keyring / device KEK loss on a new machine
        let _ = std::fs::remove_file(base.join(".vault.kek"));
        let vault_b = Arc::new(crate::vault::DataVault::open(base.clone(), true));
        assert!(vault_b.recovery_state().key_regenerated);

        // Opening DB with vault_b must NOT crash; it holds recovery_hold until user confirms discard
        let db_b = Database::open_encrypted(&paths.db_path, &vault_b).unwrap();
        assert!(vault_b.recovery_state().pending);
        assert!(vault_b
            .recovery_state()
            .items
            .iter()
            .any(|i| i.kind == "database"));

        // Write a brand-new valid cache file under vault_b (must survive discard!)
        let good_thumb = vault_b.encrypt_bytes(b"\xff\xd8\xff\xe0valid").unwrap();
        let good_path = paths.cache_dir.join("thumbs").join("good.bin");
        std::fs::write(&good_path, good_thumb).unwrap();

        let state = AppState::for_tests(paths.clone(), db_b, Arc::new(crate::uploader::MockUploadEngine));
        // Point state's vault to vault_b isn't needed if we build directly; let's test via a helper state
        drop(state);

        // Verify vault_b detects corrupt credentials/web_sessions/cache via scan
        let secrets_b = SecretStore::file_only_for_tests_with_vault(
            paths.fallback_secrets_path.clone(),
            vault_b.clone(),
        );
        let (sync_tx, _) = broadcast::channel(8);
        let (events_tx, _) = broadcast::channel(8);
        let db_b2 = Database::open_encrypted(&paths.db_path, &vault_b).unwrap();
        let st = Arc::new(AppState {
            paths: paths.clone(),
            db: db_b2,
            secrets: secrets_b,
            vault: vault_b.clone(),
            bandwidth: Arc::new(crate::bandwidth::BandwidthManager::default()),
            uploader: Arc::new(crate::uploader::MockUploadEngine),
            sync_manager: SyncManager::new(),
            sync_tx,
            events_tx,
            reclaim_pause: Arc::new(AtomicBool::new(false)),
            reclaim_stop: Arc::new(AtomicBool::new(false)),
            reclaim_interrupt_tx: std::sync::Mutex::new(tokio::sync::watch::channel(0u64).0),
            reclaim_running_job: std::sync::Mutex::new(None),
            reclaim_power: std::sync::Mutex::new(ReclaimPowerConfig::default()),
            reclaim_power_cancel: Arc::new(AtomicBool::new(false)),
            locked_probe_running: Arc::new(AtomicBool::new(false)),
            locked_probe_stop: Arc::new(AtomicBool::new(false)),
            locked_folder_unlocked: AtomicBool::new(false),
            locked_folder_away_since_ms: std::sync::Mutex::new(None),
            queue_pause: Arc::new(AtomicBool::new(false)),
            queue_stop: Arc::new(AtomicBool::new(false)),
            is_offline: Arc::new(AtomicBool::new(false)),
            queue_running: Arc::new(AtomicBool::new(false)),
            queue_state: std::sync::Mutex::new(UploadQueueSnapshot::default()),
            web_server: Mutex::new(None),
            web_clients: std::sync::Mutex::new(HashMap::new()),
            web_client_kick_tx: broadcast::channel(64).0,
            web_clients_last_emit_ms: AtomicU64::new(0),
            tunnel: Arc::new(crate::tunnel::TunnelManager::new(paths.data_dir.clone())),
            session_clients: Mutex::new(HashMap::new()),
            session_refresh_lock: Mutex::new(()),
            thumb_semaphore: Arc::new(Semaphore::new(4)),
            full_media_semaphore: Arc::new(Semaphore::new(2)),
            active_priority_fetches: Arc::new(AtomicUsize::new(0)),
            thumb_inflight: Arc::new(Mutex::new(HashMap::new())),
            quota_details_cache: Mutex::new(None),
            media_stream_cache: Mutex::new(HashMap::new()),
            photo_details_cache: Mutex::new(HashMap::new()),
            ephemeral_thumbs: Mutex::new(HashMap::new()),
            ephemeral_video_durations: Mutex::new(HashMap::new()),
            thumb_write_counter: Arc::new(AtomicU64::new(0)),
            exiftool_ver_cache: std::sync::Mutex::new(None),
            library_sync_lock: Arc::new(Mutex::new(())),
            locked_live_refresh_ts: Mutex::new(0),
            sync_timestamps: std::sync::Mutex::new(HashMap::new()),
            metrics_sampler: std::sync::Mutex::new(crate::metrics::MetricsSampler::default()),
            vault_migration: std::sync::Mutex::new(VaultMigrationStatus {
                direction: "encrypt".to_string(),
                phase: "idle".to_string(),
                ..Default::default()
            }),
            runtime_handle: std::sync::RwLock::new(None),
        });

        let rec = st.scan_undecryptable_local_data();
        assert!(rec.pending);
        let kinds: std::collections::HashSet<&str> = rec.items.iter().map(|i| i.kind.as_str()).collect();
        assert!(kinds.contains("database"));
        assert!(kinds.contains("credentials"));
        assert!(kinds.contains("web_sessions"));
        assert!(kinds.contains("cache"));

        // User accepts discarding undecryptable data
        let res = st.discard_undecryptable_data().await.unwrap();
        assert!(!res.status.recovery.pending);
        assert!(res.discarded_files >= 4);
        assert!(!paths.gotohp_config_path.exists());
        assert!(!paths.fallback_secrets_path.exists());
        assert!(!paths.cache_dir.join("thumbs").join("old.bin").exists());
        // Valid file encrypted with current key MUST be preserved!
        assert!(good_path.exists());
        // DB flush now works cleanly under vault_b
        st.db.upsert_account("fresh@gmail.com", Some(true), Some(true), true).unwrap();
        assert!(st.flush_db_if_dirty(true).unwrap());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_dedup_key_to_standard_b64_and_pending_relock_journal() {
        // 20-byte SHA1 URL-safe unpadded base64 -> 28-char padded standard base64
        let url_safe = "abc-def_1234567890123456789";
        let std_b64 = dedup_key_to_standard_b64(url_safe);
        assert_eq!(std_b64, "abc+def/1234567890123456789=");
        assert_eq!(std_b64.len() & 3, 0);

        // Already padded standard base64 stays intact
        assert_eq!(dedup_key_to_standard_b64("AAAA"), "AAAA");

        // Strict swbisb SHA-1 extractor strips composite :timestamp_hex suffixes and rejects non-SHA1 inputs
        assert_eq!(
            dedup_key_to_sha1_b64("nc__wOrS5Ci9RW0bI6udnXrKPFI:18b4baa697d").as_deref(),
            Some("nc//wOrS5Ci9RW0bI6udnXrKPFI=")
        );
        assert_eq!(
            dedup_key_to_sha1_b64("G5KA-eb0pA1aqzXVascdmKWc9Ro").as_deref(),
            Some("G5KA+eb0pA1aqzXVascdmKWc9Ro=")
        );
        assert_eq!(dedup_key_to_sha1_b64("AAAA"), None);
        assert_eq!(dedup_key_to_sha1_b64(""), None);
        assert_eq!(dedup_key_to_sha1_b64("not_valid_base64!!!:123"), None);

        // Crash-safe SQLite pending-relock journal roundtrip & per-account isolation
        let db = Database::open_in_memory().unwrap();
        db.add_pending_relock(
            "a@gmail.com",
            &["dk_1".to_string(), "dk_2".to_string()],
            "quota_probe",
        )
        .unwrap();
        db.add_pending_relock("b@gmail.com", &["dk_3".to_string()], "reclaim")
            .unwrap();
        assert_eq!(db.count_pending_relock("a@gmail.com").unwrap(), 2);
        assert_eq!(db.count_pending_relock("b@gmail.com").unwrap(), 1);
        assert_eq!(
            db.list_pending_relock("a@gmail.com").unwrap(),
            vec!["dk_1".to_string(), "dk_2".to_string()]
        );

        db.remove_pending_relock("a@gmail.com", &["dk_1".to_string()])
            .unwrap();
        assert_eq!(db.count_pending_relock("a@gmail.com").unwrap(), 1);
        assert_eq!(
            db.list_pending_relock("a@gmail.com").unwrap(),
            vec!["dk_2".to_string()]
        );

        // Merging probed quota preserves takes_up_space & filename across fresh nMFwOc keys
        let prev = vec![crate::rpc::types::MediaItem {
            media_key: "OLD_MK".to_string(),
            dedup_key: Some("dk_2".to_string()),
            file_name: Some("secret.jpg".to_string()),
            size: Some(4_200_000),
            takes_up_space: Some(true),
            space_taken: Some(4_200_000),
            is_original_quality: Some(true),
            ..Default::default()
        }];
        let mut fresh = vec![crate::rpc::types::MediaItem {
            media_key: "NEW_MK_AFTER_RELOCK".to_string(),
            dedup_key: Some("dk_2".to_string()),
            ..Default::default()
        }];
        AppState::merge_cached_locked_quota(&mut fresh, &prev);
        assert_eq!(fresh[0].media_key, "NEW_MK_AFTER_RELOCK");
        assert_eq!(fresh[0].takes_up_space, Some(true));
        assert_eq!(fresh[0].space_taken, Some(4_200_000));
        assert_eq!(fresh[0].file_name.as_deref(), Some("secret.jpg"));
    }

    #[test]
    fn test_vault_migration_progress_tracks_plaintext_files() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::from_base_dir(dir.path());
        let db = Database::open_in_memory().unwrap();
        let uploader: Arc<dyn UploadEngine> = Arc::new(crate::uploader::MockUploadEngine);
        let state = AppState::for_tests(paths.clone(), db, uploader);

        // No plaintext files -> pre-flight returns false and overlay stays inactive
        assert!(!state.prepare_vault_migration_if_needed());
        assert!(!state.get_vault_migration_status().active);

        // Plant legacy plaintext cache + boot_prefs.json
        let thumb = paths.cache_dir.join("thumbs").join("legacy_thumb.bin");
        let media = paths.cache_dir.join("media").join("legacy_photo.bin");
        std::fs::write(&thumb, b"\xff\xd8\xff\xe0legacy-jpeg-bytes").unwrap();
        std::fs::write(&media, b"legacy-media-payload-1234567890").unwrap();
        std::fs::write(&paths.boot_prefs_path, br#"{"theme":"dark","language":"vi"}"#).unwrap();

        assert!(state.prepare_vault_migration_if_needed());
        let pre = state.get_vault_migration_status();
        assert!(pre.active);
        assert_eq!(pre.direction, "encrypt");
        assert_eq!(pre.phase, "encrypting");
        assert_eq!(pre.total_files, 3);
        assert!(pre.total_bytes > 0);

        let migrated = state.migrate_all_local_data_to_encrypted();
        assert_eq!(migrated, 3);
        let done = state.get_vault_migration_status();
        assert!(!done.active);
        assert_eq!(done.phase, "done");
        assert_eq!(done.percent, 100);
        assert_eq!(done.processed_files, 3);
        assert!(!state.vault_transition_path().exists());

        // All 3 files now have ZQENC1 encrypted header
        assert!(crate::vault::DataVault::is_encrypted_blob(&std::fs::read(&thumb).unwrap()));
        assert!(crate::vault::DataVault::is_encrypted_blob(&std::fs::read(&media).unwrap()));
        assert!(crate::vault::DataVault::is_encrypted_blob(
            &std::fs::read(&paths.boot_prefs_path).unwrap()
        ));

        // Second pre-flight finds 0 plaintext files
        assert!(!state.prepare_vault_migration_if_needed());
    }

    #[test]
    fn test_vault_disable_and_enable_encryption_with_crash_resume() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::from_base_dir(dir.path());
        paths.ensure_dirs().unwrap();

        let vault1 = Arc::new(crate::vault::DataVault::open(paths.data_dir.clone(), true));
        let db1 = Database::open_encrypted(&paths.db_path, &vault1).unwrap();
        db1.save_settings(&AppSettings {
            language: "vi".to_string(),
            ..AppSettings::default()
        })
        .unwrap();
        db1.flush_encrypted(&vault1, true).unwrap();
        vault1.enable_password("supersecret99").unwrap();

        // Encrypt two cache files + boot_prefs
        let t1 = paths.cache_dir.join("thumbs").join("t1.bin");
        let t2 = paths.cache_dir.join("thumbs").join("t2.bin");
        std::fs::write(&t1, vault1.encrypt_bytes(b"thumb-one").unwrap()).unwrap();
        std::fs::write(&t2, vault1.encrypt_bytes(b"thumb-two").unwrap()).unwrap();
        crate::config::BootPrefs::default().save_encrypted(&paths.boot_prefs_path, &vault1);

        // Simulate a CRASH mid-decryption: t1 was decrypted, t2 + DB + vault_transition.json ("decrypt") remain!
        std::fs::write(&t1, b"thumb-one").unwrap();
        let transition_path = paths.data_dir.join("vault_transition.json");
        std::fs::write(
            &transition_path,
            r#"{"target":"decrypt","startedAtMs":1700000000000}"#,
        )
        .unwrap();
        drop(db1);
        drop(vault1);

        // Reopen after crash: vault MUST still be locked and require password FIRST!
        let vault2 = Arc::new(crate::vault::DataVault::open(paths.data_dir.clone(), true));
        assert!(vault2.is_locked());
        assert!(vault2.status().enabled);
        let db2 = Database::open_encrypted(&paths.db_path, &vault2).unwrap();
        let secrets2 = SecretStore::file_only_for_tests_with_vault(
            paths.fallback_secrets_path.clone(),
            vault2.clone(),
        );
        let (sync_tx, _) = broadcast::channel(8);
        let (events_tx, _) = broadcast::channel(8);
        let state2 = Arc::new(AppState {
            paths: paths.clone(),
            db: db2,
            secrets: secrets2,
            vault: vault2.clone(),
            bandwidth: Arc::new(crate::bandwidth::BandwidthManager::default()),
            uploader: Arc::new(crate::uploader::MockUploadEngine),
            sync_manager: SyncManager::new(),
            sync_tx,
            events_tx,
            reclaim_pause: Arc::new(AtomicBool::new(false)),
            reclaim_stop: Arc::new(AtomicBool::new(false)),
            reclaim_interrupt_tx: std::sync::Mutex::new(tokio::sync::watch::channel(0u64).0),
            reclaim_running_job: std::sync::Mutex::new(None),
            reclaim_power: std::sync::Mutex::new(ReclaimPowerConfig::default()),
            reclaim_power_cancel: Arc::new(AtomicBool::new(false)),
            locked_probe_running: Arc::new(AtomicBool::new(false)),
            locked_probe_stop: Arc::new(AtomicBool::new(false)),
            locked_folder_unlocked: AtomicBool::new(false),
            locked_folder_away_since_ms: std::sync::Mutex::new(None),
            queue_pause: Arc::new(AtomicBool::new(false)),
            queue_stop: Arc::new(AtomicBool::new(false)),
            is_offline: Arc::new(AtomicBool::new(false)),
            queue_running: Arc::new(AtomicBool::new(false)),
            queue_state: std::sync::Mutex::new(UploadQueueSnapshot::default()),
            web_server: Mutex::new(None),
            web_clients: std::sync::Mutex::new(HashMap::new()),
            web_client_kick_tx: broadcast::channel(64).0,
            web_clients_last_emit_ms: AtomicU64::new(0),
            tunnel: Arc::new(crate::tunnel::TunnelManager::new(paths.data_dir.clone())),
            session_clients: Mutex::new(HashMap::new()),
            session_refresh_lock: Mutex::new(()),
            thumb_semaphore: Arc::new(Semaphore::new(4)),
            full_media_semaphore: Arc::new(Semaphore::new(2)),
            active_priority_fetches: Arc::new(AtomicUsize::new(0)),
            thumb_inflight: Arc::new(Mutex::new(HashMap::new())),
            quota_details_cache: Mutex::new(None),
            media_stream_cache: Mutex::new(HashMap::new()),
            photo_details_cache: Mutex::new(HashMap::new()),
            ephemeral_thumbs: Mutex::new(HashMap::new()),
            ephemeral_video_durations: Mutex::new(HashMap::new()),
            thumb_write_counter: Arc::new(AtomicU64::new(0)),
            exiftool_ver_cache: std::sync::Mutex::new(None),
            library_sync_lock: Arc::new(Mutex::new(())),
            locked_live_refresh_ts: Mutex::new(0),
            sync_timestamps: std::sync::Mutex::new(HashMap::new()),
            metrics_sampler: std::sync::Mutex::new(crate::metrics::MetricsSampler::default()),
            vault_migration: std::sync::Mutex::new(VaultMigrationStatus {
                direction: "encrypt".to_string(),
                phase: "idle".to_string(),
                ..Default::default()
            }),
            runtime_handle: std::sync::RwLock::new(None),
        });

        // While locked, pre-flight does NOT run yet
        assert!(!state2.prepare_vault_migration_if_needed());

        // Unlock with password -> pre-flight detects pending decrypt transition
        state2.vault.unlock("supersecret99").unwrap();
        state2.db.unseal_from_vault(&state2.vault).unwrap();
        assert!(state2.prepare_vault_migration_if_needed());
        assert_eq!(state2.get_vault_migration_status().direction, "decrypt");

        // Resume decryption finishes t2, DB, boot_prefs, disables encryption, clears journal!
        let dec_count = state2.run_pending_vault_transition_or_migration();
        assert!(dec_count >= 2);
        assert!(state2.vault.is_disabled());
        assert!(!state2.vault.status().enabled);
        assert!(!transition_path.exists());
        assert_eq!(std::fs::read(&t1).unwrap(), b"thumb-one");
        assert_eq!(std::fs::read(&t2).unwrap(), b"thumb-two");
        assert!(paths.db_path.is_file());
        assert!(!paths.db_path.with_extension("db.enc").exists());

        // Re-enable encryption -> encrypts DB + cache + boot_prefs cleanly
        state2.vault.enable_encryption().unwrap();
        state2.write_vault_transition("encrypt").unwrap();
        assert!(state2.prepare_vault_migration_if_needed());
        assert_eq!(state2.get_vault_migration_status().direction, "encrypt");
        let enc_count = state2.run_pending_vault_transition_or_migration();
        assert!(enc_count >= 3);
        assert!(!state2.vault.is_disabled());
        assert!(state2.vault.status().enabled);
        assert!(!transition_path.exists());
        assert!(crate::vault::DataVault::is_encrypted_blob(&std::fs::read(&t1).unwrap()));
        assert!(crate::vault::DataVault::is_encrypted_blob(&std::fs::read(&t2).unwrap()));
        assert!(paths.db_path.with_extension("db.enc").is_file());
        assert!(!paths.db_path.exists());
    }

    #[tokio::test]
    async fn test_locked_probe_wal_crash_recovery_and_checkpoint_bench() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::from_base_dir(dir.path());
        paths.ensure_dirs().unwrap();
        let vault = Arc::new(crate::vault::DataVault::open(paths.data_dir.clone(), true));
        let db = Database::open_encrypted(&paths.db_path, &vault).unwrap();
        let email = "bench-locked@gmail.com";
        db.upsert_account(email, Some(false), Some(true), true)
            .unwrap();

        // Populate realistic ~2,000 library rows so DB size resembles a live account (~0.8-1 MB)
        let mut lib_items = Vec::with_capacity(2000);
        for i in 0..2000usize {
            lib_items.push(crate::rpc::types::MediaItem {
                media_key: format!("AF1QipBenchLibKey_{i:06}"),
                dedup_key: Some(format!("dedup_lib_{i:06}_abcdef1234567890")),
                file_name: Some(format!("IMG_{i:06}.jpg")),
                thumb: Some(format!("https://lh3.googleusercontent.com/pw/bench_{i:06}")),
                size: Some(2_500_000),
                takes_up_space: Some(i % 4 == 0),
                space_taken: Some(if i % 4 == 0 { 2_500_000 } else { 0 }),
                ..Default::default()
            });
        }
        db.upsert_media_items(email, &lib_items).unwrap();
        db.flush_encrypted(&vault, true).unwrap();

        let secrets = SecretStore::file_only_for_tests_with_vault(
            paths.fallback_secrets_path.clone(),
            vault.clone(),
        );
        let (sync_tx, _) = broadcast::channel(8);
        let (events_tx, _) = broadcast::channel(8);
        let state = Arc::new(AppState {
            paths: paths.clone(),
            db,
            secrets,
            vault: vault.clone(),
            bandwidth: Arc::new(crate::bandwidth::BandwidthManager::default()),
            uploader: Arc::new(crate::uploader::MockUploadEngine),
            sync_manager: SyncManager::new(),
            sync_tx,
            events_tx,
            reclaim_pause: Arc::new(AtomicBool::new(false)),
            reclaim_stop: Arc::new(AtomicBool::new(false)),
            reclaim_interrupt_tx: std::sync::Mutex::new(tokio::sync::watch::channel(0u64).0),
            reclaim_running_job: std::sync::Mutex::new(None),
            reclaim_power: std::sync::Mutex::new(ReclaimPowerConfig::default()),
            reclaim_power_cancel: Arc::new(AtomicBool::new(false)),
            locked_probe_running: Arc::new(AtomicBool::new(false)),
            locked_probe_stop: Arc::new(AtomicBool::new(false)),
            locked_folder_unlocked: AtomicBool::new(false),
            locked_folder_away_since_ms: std::sync::Mutex::new(None),
            queue_pause: Arc::new(AtomicBool::new(false)),
            queue_stop: Arc::new(AtomicBool::new(false)),
            is_offline: Arc::new(AtomicBool::new(false)),
            queue_running: Arc::new(AtomicBool::new(false)),
            queue_state: std::sync::Mutex::new(UploadQueueSnapshot::default()),
            web_server: Mutex::new(None),
            web_clients: std::sync::Mutex::new(HashMap::new()),
            web_client_kick_tx: broadcast::channel(64).0,
            web_clients_last_emit_ms: AtomicU64::new(0),
            tunnel: Arc::new(crate::tunnel::TunnelManager::new(paths.data_dir.clone())),
            session_clients: Mutex::new(HashMap::new()),
            session_refresh_lock: Mutex::new(()),
            thumb_semaphore: Arc::new(Semaphore::new(4)),
            full_media_semaphore: Arc::new(Semaphore::new(2)),
            active_priority_fetches: Arc::new(AtomicUsize::new(0)),
            thumb_inflight: Arc::new(Mutex::new(HashMap::new())),
            quota_details_cache: Mutex::new(None),
            media_stream_cache: Mutex::new(HashMap::new()),
            photo_details_cache: Mutex::new(HashMap::new()),
            ephemeral_thumbs: Mutex::new(HashMap::new()),
            ephemeral_video_durations: Mutex::new(HashMap::new()),
            thumb_write_counter: Arc::new(AtomicU64::new(0)),
            exiftool_ver_cache: std::sync::Mutex::new(None),
            library_sync_lock: Arc::new(Mutex::new(())),
            locked_live_refresh_ts: Mutex::new(0),
            sync_timestamps: std::sync::Mutex::new(HashMap::new()),
            metrics_sampler: std::sync::Mutex::new(crate::metrics::MetricsSampler::default()),
            vault_migration: std::sync::Mutex::new(VaultMigrationStatus {
                direction: "encrypt".to_string(),
                phase: "idle".to_string(),
                ..Default::default()
            }),
            runtime_handle: std::sync::RwLock::new(None),
        });

        // Part 1: Verify crash recovery from encrypted WAL sidecar without full DB flush
        let crash_dks: Vec<String> = (0..50).map(|i| format!("crash_dk_{i:03}")).collect();
        state
            .write_pending_relock_wal(email, &crash_dks, "quota_probe")
            .unwrap();
        let wal_bytes = std::fs::read(state.pending_relock_wal_path()).unwrap();
        assert!(crate::vault::DataVault::is_encrypted_blob(&wal_bytes));
        assert_eq!(state.get_pending_relock_count().unwrap(), 50);
        assert!(!state.pending_relock_wal_path().exists());
        state.db.remove_pending_relock(email, &crash_dks).unwrap();
        state.db.flush_encrypted(&state.vault, true).unwrap();

        // Part 2: Benchmark local I/O & crypto overhead on 4,645 Locked Folder items
        // Measure 20 batches of old pattern (batch=25, 2x full DB flush + full snapshot per batch)
        // vs 10 batches of new pattern (batch=50, 2KB WAL + snapshot every 4 batches) covering the same 500 items,
        // then scale cleanly to 4,645 items (186 vs 93 batches).
        let mut items: Vec<crate::rpc::types::MediaItem> = (0..4645usize)
            .map(|i| crate::rpc::types::MediaItem {
                media_key: format!("AF1QipLocked_{i:05}"),
                dedup_key: Some(format!("locked_dk_{i:05}_xyz987654321")),
                file_name: Some(format!("VID_{i:05}.mp4")),
                thumb: Some(format!("https://lh3.googleusercontent.com/pw/locked_{i:05}")),
                size: Some(3_000_000),
                takes_up_space: Some(i % 6 == 0),
                space_taken: Some(if i % 6 == 0 { 3_000_000 } else { 0 }),
                ..Default::default()
            })
            .collect();
        let mut snap = AppState::build_locked_snapshot(items.clone(), Database::now_ms(), false, 0);
        state.save_locked_folder_snapshot(email, &snap).await;

        let sample_items = 500usize;
        let old_batches = sample_items / 25; // 20 batches
        let new_batches = sample_items / 50; // 10 batches
        let opt100_batches = sample_items / 100; // 5 batches
        let batch25: Vec<String> = (0..25).map(|i| format!("b25_dk_{i:03}")).collect();
        let batch50: Vec<String> = (0..50).map(|i| format!("b50_dk_{i:03}")).collect();
        let batch100: Vec<String> = (0..100).map(|i| format!("b100_dk_{i:03}")).collect();

        let t_old = std::time::Instant::now();
        for b in 0..old_batches {
            state.db.add_pending_relock(email, &batch25, "quota_probe").unwrap();
            state.db.flush_encrypted(&state.vault, true).unwrap();
            state.db.remove_pending_relock(email, &batch25).unwrap();
            state.db.flush_encrypted(&state.vault, true).unwrap();
            snap.items[b].takes_up_space = Some(b % 2 == 0);
            snap = AppState::build_locked_snapshot(snap.items, Database::now_ms(), false, 0);
            state.save_locked_folder_snapshot(email, &snap).await;
        }
        let old_ms = t_old.elapsed().as_secs_f64() * 1000.0;

        items.iter_mut().take(10).for_each(|it| it.takes_up_space = Some(true));
        snap = AppState::build_locked_snapshot(items.clone(), Database::now_ms(), false, 0);

        let t_new = std::time::Instant::now();
        for b in 0..new_batches {
            state.db.add_pending_relock(email, &batch50, "quota_probe").unwrap();
            state.write_pending_relock_wal(email, &batch50, "quota_probe").unwrap();
            state.db.remove_pending_relock(email, &batch50).unwrap();
            state.clear_pending_relock_wal();
            snap.items[100 + b].takes_up_space = Some(b % 2 == 0);
            snap = AppState::build_locked_snapshot(snap.items, Database::now_ms(), false, 0);
            if (b + 1) % 4 == 0 || b + 1 == new_batches {
                state.save_locked_folder_snapshot(email, &snap).await;
            }
        }
        let new_ms = t_new.elapsed().as_secs_f64() * 1000.0;

        snap = AppState::build_locked_snapshot(items, Database::now_ms(), false, 0);
        let t_100 = std::time::Instant::now();
        for b in 0..opt100_batches {
            state.db.add_pending_relock(email, &batch100, "quota_probe").unwrap();
            state.write_pending_relock_wal(email, &batch100, "quota_probe").unwrap();
            state.db.remove_pending_relock(email, &batch100).unwrap();
            state.clear_pending_relock_wal();
            snap.items[200 + b].takes_up_space = Some(b % 2 == 0);
            snap = AppState::build_locked_snapshot(snap.items, Database::now_ms(), false, 0);
            if (b + 1) % 4 == 0 || b + 1 == opt100_batches {
                state.save_locked_folder_snapshot(email, &snap).await;
            }
        }
        let b100_ms = t_100.elapsed().as_secs_f64() * 1000.0;

        let db_enc_size = std::fs::metadata(paths.db_path.with_extension("db.enc"))
            .map(|m| m.len())
            .unwrap_or(0);
        let snap_enc_size = std::fs::metadata(state.locked_folder_cache_path(email))
            .map(|m| m.len())
            .unwrap_or(0);
        let quota_map_size = std::fs::metadata(state.locked_quota_map_path(email))
            .map(|m| m.len())
            .unwrap_or(0);
        let scale = 4645.0 / (sample_items as f64);
        println!(
            "[LOCKED_SCAN_BENCH] 500 items local overhead: OLD(batch=25,2xDB+snap)={old_ms:.1}ms vs NEW(batch=50,WAL+snap/4)={new_ms:.1}ms ({:.2}x faster) vs OPT(batch=100,WAL+snap/4)={b100_ms:.1}ms ({:.2}x faster) | scaled 4,645 items: OLD={:.2}s vs B50={:.2}s vs B100={:.2}s | sizes: db.enc={}KB snap={}KB qmap={}KB wal={}B",
            old_ms / new_ms.max(0.1),
            old_ms / b100_ms.max(0.1),
            (old_ms * scale) / 1000.0,
            (new_ms * scale) / 1000.0,
            (b100_ms * scale) / 1000.0,
            db_enc_size / 1024,
            snap_enc_size / 1024,
            quota_map_size / 1024,
            wal_bytes.len(),
        );
        assert!(new_ms < old_ms);
    }

    #[test]
    fn test_reclaim_power_action_validation_and_normalization() {
        assert_eq!(normalize_power_action("off").unwrap(), "none");
        assert_eq!(normalize_power_action("Sleep").unwrap(), "sleep");
        assert_eq!(normalize_power_action("shutdown").unwrap(), "shutdown");
        assert_eq!(normalize_power_action("reboot").unwrap(), "restart");
        assert!(normalize_power_action("explode").is_err());
        assert_eq!(normalize_power_scope("this").unwrap(), "this_job");
        assert_eq!(normalize_power_scope("all_jobs").unwrap(), "all_jobs");
        assert!(normalize_power_scope("invalid").is_err());
    }

    #[tokio::test]
    async fn test_locked_folder_password_gate_and_auto_lock_expiry() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::from_base_dir(dir.path());
        paths.ensure_dirs().unwrap();
        let vault = Arc::new(crate::vault::DataVault::open(paths.data_dir.clone(), true));
        let db = Database::open_encrypted(&paths.db_path, &vault).unwrap();
        let secrets = SecretStore::file_only_for_tests_with_vault(
            paths.fallback_secrets_path.clone(),
            vault.clone(),
        );
        let (sync_tx, _) = broadcast::channel(8);
        let (events_tx, _) = broadcast::channel(8);
        let st = AppState {
            paths: paths.clone(),
            db,
            secrets,
            vault: vault.clone(),
            bandwidth: Arc::new(crate::bandwidth::BandwidthManager::default()),
            uploader: Arc::new(crate::uploader::MockUploadEngine),
            sync_manager: SyncManager::new(),
            sync_tx,
            events_tx,
            reclaim_pause: Arc::new(AtomicBool::new(false)),
            reclaim_stop: Arc::new(AtomicBool::new(false)),
            reclaim_interrupt_tx: std::sync::Mutex::new(tokio::sync::watch::channel(0u64).0),
            reclaim_running_job: std::sync::Mutex::new(None),
            reclaim_power: std::sync::Mutex::new(ReclaimPowerConfig::default()),
            reclaim_power_cancel: Arc::new(AtomicBool::new(false)),
            locked_probe_running: Arc::new(AtomicBool::new(false)),
            locked_probe_stop: Arc::new(AtomicBool::new(false)),
            locked_folder_unlocked: AtomicBool::new(false),
            locked_folder_away_since_ms: std::sync::Mutex::new(None),
            queue_pause: Arc::new(AtomicBool::new(false)),
            queue_stop: Arc::new(AtomicBool::new(false)),
            is_offline: Arc::new(AtomicBool::new(false)),
            queue_running: Arc::new(AtomicBool::new(false)),
            queue_state: std::sync::Mutex::new(UploadQueueSnapshot::default()),
            web_server: Mutex::new(None),
            web_clients: std::sync::Mutex::new(HashMap::new()),
            web_client_kick_tx: broadcast::channel(64).0,
            web_clients_last_emit_ms: AtomicU64::new(0),
            tunnel: Arc::new(crate::tunnel::TunnelManager::new(paths.data_dir.clone())),
            session_clients: Mutex::new(HashMap::new()),
            session_refresh_lock: Mutex::new(()),
            thumb_semaphore: Arc::new(Semaphore::new(4)),
            full_media_semaphore: Arc::new(Semaphore::new(2)),
            active_priority_fetches: Arc::new(AtomicUsize::new(0)),
            thumb_inflight: Arc::new(Mutex::new(HashMap::new())),
            quota_details_cache: Mutex::new(None),
            media_stream_cache: Mutex::new(HashMap::new()),
            photo_details_cache: Mutex::new(HashMap::new()),
            ephemeral_thumbs: Mutex::new(HashMap::new()),
            ephemeral_video_durations: Mutex::new(HashMap::new()),
            thumb_write_counter: Arc::new(AtomicU64::new(0)),
            exiftool_ver_cache: std::sync::Mutex::new(None),
            library_sync_lock: Arc::new(Mutex::new(())),
            locked_live_refresh_ts: Mutex::new(0),
            sync_timestamps: std::sync::Mutex::new(HashMap::new()),
            metrics_sampler: std::sync::Mutex::new(crate::metrics::MetricsSampler::default()),
            vault_migration: std::sync::Mutex::new(VaultMigrationStatus {
                direction: "encrypt".to_string(),
                phase: "idle".to_string(),
                ..Default::default()
            }),
            runtime_handle: std::sync::RwLock::new(None),
        };

        // Without a vault password, Locked Folder stays directly accessible.
        assert!(!st.locked_folder_access_status().requires_password);
        assert!(st.ensure_locked_folder_unlocked().is_ok());

        // Enable password -> Locked Folder immediately requires unlock.
        vault.enable_password("secretpass12").unwrap();
        assert!(st.locked_folder_access_status().requires_password);
        assert!(!st.locked_folder_access_status().unlocked);
        assert_eq!(
            st.ensure_locked_folder_unlocked().unwrap_err(),
            LOCKED_FOLDER_PASSWORD_REQUIRED
        );

        // Wrong password stays locked; right password unlocks.
        assert!(st.unlock_locked_folder("wrongpass", true).await.is_err());
        assert!(!st.locked_folder_access_status().unlocked);
        assert!(st.unlock_locked_folder("secretpass12", true).await.unwrap().unlocked);

        // With timeout=60s, short away keeps unlocked; expired away locks immediately.
        let _ = st.set_locked_folder_presence(true);
        assert!(st.ensure_locked_folder_unlocked().is_ok());
        *st.locked_folder_away_since_ms.lock().unwrap() = Some(Database::now_ms() - 61_000);
        assert_eq!(
            st.ensure_locked_folder_unlocked().unwrap_err(),
            LOCKED_FOLDER_PASSWORD_REQUIRED
        );

        // With timeout=0s (instant), going away locks immediately.
        st.db.save_settings(&AppSettings {
            locked_folder_auto_lock_secs: 0,
            ..AppSettings::default()
        })
        .unwrap();
        assert!(st.unlock_locked_folder("secretpass12", false).await.unwrap().unlocked);
        let after_away = st.set_locked_folder_presence(true);
        assert!(!after_away.unlocked);

        // Turning off protect bypasses the password gate even while vault password is set.
        st.db.save_settings(&AppSettings {
            locked_folder_protect_enabled: false,
            ..AppSettings::default()
        })
        .unwrap();
        assert!(!st.locked_folder_access_status().requires_password);
        assert!(st.ensure_locked_folder_unlocked().is_ok());

        // Turning protect back on enforces the password gate again.
        st.db.save_settings(&AppSettings {
            locked_folder_protect_enabled: true,
            ..AppSettings::default()
        })
        .unwrap();
        assert!(st.locked_folder_access_status().requires_password);
        assert_eq!(
            st.ensure_locked_folder_unlocked().unwrap_err(),
            LOCKED_FOLDER_PASSWORD_REQUIRED
        );
    }

    #[tokio::test]
    async fn test_locked_video_details_poison_guard_and_ephemeral_duration() {
        let poisoned = crate::rpc::types::RichMediaDetails {
            media_key: "AF1QipVID".to_string(),
            filename: "clip.jpg".to_string(),
            is_video: false,
            duration_ms: 0,
            size_bytes: 0,
            upload_source: Some("Locked Folder".to_string()),
            ..Default::default()
        };
        assert!(AppState::is_unverified_locked_details(&poisoned));

        let valid_photo = crate::rpc::types::RichMediaDetails {
            size_bytes: 123_456,
            ..poisoned.clone()
        };
        assert!(!AppState::is_unverified_locked_details(&valid_photo));

        let valid_video = crate::rpc::types::RichMediaDetails {
            is_video: true,
            duration_ms: 81_146,
            ..poisoned.clone()
        };
        assert!(!AppState::is_unverified_locked_details(&valid_video));

        let normal_item = crate::rpc::types::RichMediaDetails {
            upload_source: Some("Mobile · Android".to_string()),
            ..poisoned.clone()
        };
        assert!(!AppState::is_unverified_locked_details(&normal_item));

        let tmp = tempfile::tempdir().unwrap();
        let paths = AppPaths::from_base_dir(tmp.path());
        let db = Database::open_in_memory().unwrap();
        let st = AppState::for_tests(paths, db, Arc::new(crate::uploader::MockUploadEngine));
        let item = crate::rpc::types::MediaItem {
            media_key: "AF1QipVID".to_string(),
            thumb: Some("https://lh3.googleusercontent.com/sample".to_string()),
            duration: Some(81_146),
            ..Default::default()
        };
        st.register_ephemeral_thumbs("user@gmail.com", &[item]).await;
        assert_eq!(
            st.ephemeral_video_durations.lock().await.get("AF1QipVID").copied(),
            Some(81_146)
        );
    }
}
