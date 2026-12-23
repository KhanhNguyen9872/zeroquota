use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct AppPaths {
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub gotohp_config_path: PathBuf,
    pub reclaim_staging_dir: PathBuf,
    pub takeout_staging_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub thumb_cache_dir: PathBuf,
    pub logs_dir: PathBuf,
    pub fallback_secrets_path: PathBuf,
    pub boot_prefs_path: PathBuf,
}

impl AppPaths {
    pub fn default_os() -> Self {
        let base = if cfg!(windows) {
            std::env::var_os("APPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("."))
                .join("ZeroQuota")
        } else if cfg!(target_os = "macos") {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("."))
                .join("Library")
                .join("Application Support")
                .join("ZeroQuota")
        } else {
            std::env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
                .unwrap_or_else(|| PathBuf::from("."))
                .join("zeroquota")
        };
        Self::from_base_dir(base)
    }

    pub fn from_base_dir(data_dir: impl AsRef<Path>) -> Self {
        let data_dir = data_dir.as_ref().to_path_buf();
        let cache_dir = data_dir.join("cache");
        Self {
            db_path: data_dir.join("zeroquota.db"),
            gotohp_config_path: data_dir.join("gotohp.config"),
            reclaim_staging_dir: data_dir.join("reclaim_staging"),
            takeout_staging_dir: data_dir.join("takeout_staging"),
            thumb_cache_dir: cache_dir.join("thumbs"),
            cache_dir,
            logs_dir: data_dir.join("logs"),
            fallback_secrets_path: data_dir.join("secrets.fallback.json"),
            boot_prefs_path: data_dir.join("boot_prefs.json"),
            data_dir,
        }
    }

    pub fn ensure_dirs(&self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        std::fs::create_dir_all(&self.reclaim_staging_dir)?;
        std::fs::create_dir_all(&self.takeout_staging_dir)?;
        std::fs::create_dir_all(&self.cache_dir)?;
        std::fs::create_dir_all(self.cache_dir.join("thumbs"))?;
        std::fs::create_dir_all(self.cache_dir.join("media"))?;
        std::fs::create_dir_all(self.cache_dir.join("metadata"))?;
        std::fs::create_dir_all(&self.logs_dir)?;
        Ok(())
    }
}

/// Account-safe, high-throughput transfer profile used automatically across all operations:
/// - Downloads (FIFE CDN): 10 concurrent streams saturate gigabit/100Mbps links without RPC throttling.
/// - Uploads (`gotohp-cli` Android API): 6 threads stay safely inside `gotohp-cli`'s 10-conn/host pool
///   while avoiding Android Photos 429 rate-limits, paired with 48-item / 256 MiB adaptive batches.
pub const OPTIMAL_UPLOAD_THREADS: u32 = 6;
pub const OPTIMAL_DOWNLOAD_CONCURRENCY: usize = 10;
pub const OPTIMAL_UPLOAD_BATCH_ITEMS: usize = 48;
pub const OPTIMAL_UPLOAD_BATCH_BYTES: i64 = 256 * 1024 * 1024;
pub const DEFAULT_LOCKED_FOLDER_AUTO_LOCK_SECS: u32 = 60;

fn default_locked_folder_auto_lock_secs() -> u32 {
    DEFAULT_LOCKED_FOLDER_AUTO_LOCK_SECS
}

fn default_locked_folder_protect_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub upload_threads: u32,
    pub reclaim_threads: u32,
    pub reclaim_auto_empty_trash: bool,
    pub download_limit_kbps: u64,
    pub upload_limit_kbps: u64,
    pub proxy_url: String,
    pub exiftool_path: String,
    pub use_quota: bool,
    pub storage_saver: bool,
    pub recursive_upload: bool,
    pub force_upload: bool,
    pub pair_live_photos: bool,
    pub skip_incomplete_live_photos: bool,
    pub update_existing_to_live_photos: bool,
    pub disable_unsupported_filter: bool,
    pub date_from_filename: bool,
    pub delete_from_host: bool,
    pub default_timezone_offset_hours: i32,
    #[serde(default)]
    pub default_timezone_name: String,
    pub web_enabled: bool,
    pub web_host: String,
    pub web_port: u16,
    pub web_token: String,
    #[serde(default)]
    pub web_tunnel_enabled: bool,
    #[serde(default)]
    pub web_tunnel_provider: String,
    #[serde(default)]
    pub web_public_url: String,
    pub auto_sync_enabled: bool,
    pub auto_start_enabled: bool,
    pub os_notifications_enabled: bool,
    #[serde(default = "default_locked_folder_auto_lock_secs")]
    pub locked_folder_auto_lock_secs: u32,
    #[serde(default = "default_locked_folder_protect_enabled")]
    pub locked_folder_protect_enabled: bool,
    pub auto_check_updates: bool,
    pub skipped_update_version: String,
    pub theme: String,
    pub language: String,
    pub cache_dir: String,
    pub cache_max_size_mb: u64,
    pub frontend_dist_dir: String,
}

impl AppSettings {
    pub fn to_upload_options(
        &self,
        account: Option<String>,
        album: Option<String>,
    ) -> crate::uploader::UploadOptions {
        crate::uploader::UploadOptions {
            account,
            proxy: (!self.proxy_url.trim().is_empty()).then_some(self.proxy_url.trim().to_string()),
            use_quota: self.use_quota,
            saver: self.storage_saver,
            recursive: self.recursive_upload,
            threads: OPTIMAL_UPLOAD_THREADS,
            force: self.force_upload,
            delete_from_host: self.delete_from_host,
            date_from_filename: self.date_from_filename,
            disable_filter: self.disable_unsupported_filter,
            pair_live_photos: self.pair_live_photos,
            upload_incomplete_live_photos: self.pair_live_photos && !self.skip_incomplete_live_photos,
            update_existing_photos_to_live: self.pair_live_photos && self.update_existing_to_live_photos,
            album,
        }
    }
}

pub fn detect_os_timezone_offset_hours() -> i32 {
    let secs = chrono::Local::now().offset().local_minus_utc();
    (secs / 3600).clamp(-12, 14)
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            upload_threads: OPTIMAL_UPLOAD_THREADS,
            reclaim_threads: OPTIMAL_DOWNLOAD_CONCURRENCY as u32,
            reclaim_auto_empty_trash: false,
            download_limit_kbps: 0,
            upload_limit_kbps: 0,
            proxy_url: String::new(),
            exiftool_path: crate::exif::detect_exiftool_path()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
            use_quota: false,
            storage_saver: false,
            recursive_upload: true,
            force_upload: false,
            pair_live_photos: false,
            skip_incomplete_live_photos: true,
            update_existing_to_live_photos: false,
            disable_unsupported_filter: false,
            date_from_filename: true,
            delete_from_host: false,
            default_timezone_offset_hours: detect_os_timezone_offset_hours(),
            default_timezone_name: String::new(),
            web_enabled: false,
            web_host: "127.0.0.1".to_string(),
            web_port: 47821,
            web_token: String::new(),
            web_tunnel_enabled: false,
            web_tunnel_provider: "auto".to_string(),
            web_public_url: String::new(),
            auto_sync_enabled: false,
            auto_start_enabled: false,
            os_notifications_enabled: true,
            locked_folder_auto_lock_secs: DEFAULT_LOCKED_FOLDER_AUTO_LOCK_SECS,
            locked_folder_protect_enabled: true,
            auto_check_updates: true,
            skipped_update_version: String::new(),
            theme: "auto".to_string(),
            language: "en".to_string(),
            cache_dir: String::new(),
            cache_max_size_mb: 5120,
            frontend_dist_dir: detect_frontend_dist()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
        }
    }
}

pub fn detect_frontend_dist() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("dist"));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("dist"));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("dist"));
            candidates.push(dir.join("..").join("dist"));
            candidates.push(dir.join("..").join("..").join("dist"));
        }
    }
    candidates.into_iter().find(|p| p.join("index.html").is_file())
}

/// Non-sensitive UI/WebUI preferences mirrored to `boot_prefs.json` so the lock screen
/// respects theme, language, and WebUI host/port before the encrypted DB is unlocked.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BootPrefs {
    pub theme: String,
    pub language: String,
    pub web_enabled: bool,
    pub web_host: String,
    pub web_port: u16,
    pub web_token: String,
    #[serde(default)]
    pub web_tunnel_enabled: bool,
    #[serde(default)]
    pub web_tunnel_provider: String,
    #[serde(default)]
    pub web_public_url: String,
}

impl Default for BootPrefs {
    fn default() -> Self {
        Self {
            theme: "auto".to_string(),
            language: "en".to_string(),
            web_enabled: false,
            web_host: "127.0.0.1".to_string(),
            web_port: 47821,
            web_token: String::new(),
            web_tunnel_enabled: false,
            web_tunnel_provider: "auto".to_string(),
            web_public_url: String::new(),
        }
    }
}

impl BootPrefs {
    pub fn from_settings(s: &AppSettings) -> Self {
        Self {
            theme: s.theme.clone(),
            language: s.language.clone(),
            web_enabled: s.web_enabled,
            web_host: s.web_host.clone(),
            web_port: s.web_port,
            web_token: s.web_token.clone(),
            web_tunnel_enabled: s.web_tunnel_enabled,
            web_tunnel_provider: s.web_tunnel_provider.clone(),
            web_public_url: s.web_public_url.clone(),
        }
    }

    pub fn load(path: &Path) -> Option<Self> {
        let raw = std::fs::read_to_string(path).ok()?;
        serde_json::from_str(&raw).ok()
    }

    pub fn load_encrypted(path: &Path, vault: &crate::vault::DataVault) -> Option<Self> {
        let raw = std::fs::read(path).ok()?;
        let plain = vault.decrypt_boot_prefs_or_plain(&raw).ok()?;
        serde_json::from_slice(&plain).ok()
    }

    pub fn save_encrypted(&self, path: &Path, vault: &crate::vault::DataVault) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(body) = serde_json::to_vec(self) {
            let payload = vault.encrypt_boot_prefs(&body).unwrap_or(body);
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, payload).is_ok() && std::fs::rename(&tmp, path).is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }

    pub fn save(&self, path: &Path) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(body) = serde_json::to_string_pretty(self) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, body).is_ok() && std::fs::rename(&tmp, path).is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_skipped_update_version_serde_defaults() {
        let missing: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(missing.skipped_update_version, "");

        let present: AppSettings =
            serde_json::from_str(r#"{"skippedUpdateVersion":"v0.1.6"}"#).unwrap();
        assert_eq!(present.skipped_update_version, "v0.1.6");
    }

    #[test]
    fn test_optimal_transfer_profile_overrides_legacy_threads() {
        let legacy: AppSettings =
            serde_json::from_str(r#"{"uploadThreads":1,"reclaimThreads":16}"#).unwrap();
        assert_eq!(legacy.to_upload_options(None, None).threads, OPTIMAL_UPLOAD_THREADS);
        assert_eq!(OPTIMAL_UPLOAD_THREADS, 6);
        assert_eq!(OPTIMAL_DOWNLOAD_CONCURRENCY, 10);
        assert_eq!(OPTIMAL_UPLOAD_BATCH_ITEMS, 48);
        assert_eq!(OPTIMAL_UPLOAD_BATCH_BYTES, 256 * 1024 * 1024);
    }
}
