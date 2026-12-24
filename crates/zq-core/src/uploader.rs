use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::bandwidth::BandwidthManager;
use crate::vault::DataVault;

fn no_window_tokio(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

#[derive(Debug, thiserror::Error)]
pub enum UploadError {
    #[error("gotohp-cli sidecar binary not found")]
    SidecarNotFound,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("gotohp-cli failed: {0}")]
    Command(String),
    #[error("failed parsing gotohp-cli output: {0}")]
    Parse(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UploadOptions {
    pub account: Option<String>,
    pub proxy: Option<String>,
    pub use_quota: bool,
    pub saver: bool,
    pub recursive: bool,
    pub threads: u32,
    pub force: bool,
    pub delete_from_host: bool,
    pub date_from_filename: bool,
    pub disable_filter: bool,
    pub pair_live_photos: bool,
    pub upload_incomplete_live_photos: bool,
    pub update_existing_photos_to_live: bool,
    pub album: Option<String>,
}

impl Default for UploadOptions {
    fn default() -> Self {
        Self {
            account: None,
            proxy: None,
            use_quota: false,
            saver: false,
            recursive: true,
            threads: 3,
            force: false,
            delete_from_host: false,
            date_from_filename: true,
            disable_filter: false,
            pair_live_photos: false,
            upload_incomplete_live_photos: false,
            update_existing_photos_to_live: false,
            album: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UploadItemResult {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub success: bool,
    #[serde(default)]
    pub skipped: bool,
    #[serde(rename = "mediaKey", default)]
    pub media_key: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UploadSummary {
    #[serde(default)]
    pub total: usize,
    #[serde(default)]
    pub succeeded: usize,
    #[serde(default)]
    pub failed: usize,
    #[serde(default)]
    pub skipped: usize,
    #[serde(default)]
    pub results: Vec<UploadItemResult>,
}

#[async_trait]
pub trait UploadEngine: Send + Sync {
    async fn creds_add_stdin(&self, secret: &str, proxy: Option<&str>) -> Result<String, UploadError>;
    async fn creds_list(&self) -> Result<Vec<(String, bool)>, UploadError>;
    async fn creds_set(&self, email: &str) -> Result<(), UploadError>;
    async fn creds_remove(&self, email: &str) -> Result<(), UploadError>;
    async fn upload_paths(&self, paths: &[PathBuf], opts: &UploadOptions) -> Result<UploadSummary, UploadError>;
}

/// RAII wrapper for a short-lived decrypted copy of `gotohp.config` passed to `gotohp-cli`.
/// Automatically overwrites with zeroes and deletes the temp file on drop.
struct EphemeralConfigGuard {
    path: PathBuf,
    ephemeral: bool,
}

impl EphemeralConfigGuard {
    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for EphemeralConfigGuard {
    fn drop(&mut self) {
        if self.ephemeral {
            if let Ok(meta) = std::fs::metadata(&self.path) {
                let len = meta.len().min(4 * 1024 * 1024) as usize;
                if len > 0 {
                    let _ = std::fs::write(&self.path, vec![0u8; len]);
                }
            }
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Transparently encrypts a legacy plaintext `gotohp.config` file in place using the vault key.
pub fn migrate_gotohp_config_to_encrypted(
    config_path: &Path,
    vault: &DataVault,
) -> Result<bool, String> {
    if vault.is_locked() || !config_path.is_file() {
        return Ok(false);
    }
    let raw = std::fs::read(config_path).map_err(|e| e.to_string())?;
    if raw.is_empty() || DataVault::is_encrypted_blob(&raw) {
        return Ok(false);
    }
    let enc = vault.encrypt_bytes(&raw)?;
    let tmp = config_path.with_extension("config.enc.tmp");
    std::fs::write(&tmp, enc).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, config_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })?;
    Ok(true)
}

pub struct GotohpSidecarEngine {
    binary_path: PathBuf,
    config_path: PathBuf,
    vault: Option<Arc<DataVault>>,
    bandwidth: Option<Arc<BandwidthManager>>,
    config_lock: Arc<tokio::sync::Mutex<()>>,
}

impl GotohpSidecarEngine {
    pub fn new(binary_path: PathBuf, config_path: PathBuf) -> Self {
        Self {
            binary_path,
            config_path,
            vault: None,
            bandwidth: None,
            config_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn new_with_vault(
        binary_path: PathBuf,
        config_path: PathBuf,
        vault: Arc<DataVault>,
    ) -> Self {
        Self {
            binary_path,
            config_path,
            vault: Some(vault),
            bandwidth: None,
            config_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn with_bandwidth(mut self, bandwidth: Arc<BandwidthManager>) -> Self {
        self.bandwidth = Some(bandwidth);
        self
    }

    pub fn detect(config_path: PathBuf) -> Option<Self> {
        let binary_path = detect_gotohp_binary()?;
        Some(Self::new(binary_path, config_path))
    }

    pub fn detect_with_vault(config_path: PathBuf, vault: Arc<DataVault>) -> Option<Self> {
        let binary_path = detect_gotohp_binary()?;
        Some(Self::new_with_vault(binary_path, config_path, vault))
    }

    pub fn binary_path(&self) -> &Path {
        &self.binary_path
    }

    fn prepare_config_for_sidecar(&self) -> Result<EphemeralConfigGuard, UploadError> {
        let Some(ref vault) = self.vault else {
            return Ok(EphemeralConfigGuard {
                path: self.config_path.clone(),
                ephemeral: false,
            });
        };
        if vault.is_locked() {
            return Err(UploadError::Command("Vault is locked".to_string()));
        }
        let parent = self
            .config_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(std::env::temp_dir);
        let _ = std::fs::create_dir_all(&parent);
        let tmp_path = parent.join(format!(".zq_gcfg_{}.tmp", uuid::Uuid::new_v4().simple()));
        if self.config_path.is_file() {
            let raw = std::fs::read(&self.config_path)?;
            if !raw.is_empty() {
                let plain = vault
                    .decrypt_or_plain(&raw)
                    .map_err(UploadError::Command)?;
                std::fs::write(&tmp_path, plain)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600));
                }
            }
        }
        Ok(EphemeralConfigGuard {
            path: tmp_path,
            ephemeral: true,
        })
    }

    fn commit_ephemeral_config(&self, guard: &EphemeralConfigGuard) -> Result<(), UploadError> {
        if !guard.ephemeral {
            return Ok(());
        }
        let Some(ref vault) = self.vault else {
            return Ok(());
        };
        if !guard.path().is_file() {
            return Ok(());
        }
        let plain = std::fs::read(guard.path())?;
        let enc = vault.encrypt_bytes(&plain).map_err(UploadError::Command)?;
        let stage = self.config_path.with_extension("config.enc.tmp");
        std::fs::write(&stage, enc)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&stage, std::fs::Permissions::from_mode(0o600));
        }
        if let Err(e) = std::fs::rename(&stage, &self.config_path) {
            let _ = std::fs::remove_file(&stage);
            return Err(UploadError::Io(e));
        }
        Ok(())
    }
}

pub fn detect_gotohp_binary() -> Option<PathBuf> {
    let ext = if cfg!(windows) { ".exe" } else { "" };
    let triple_name = if cfg!(windows) {
        "gotohp-cli-x86_64-pc-windows-msvc.exe"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "gotohp-cli-aarch64-apple-darwin"
        } else {
            "gotohp-cli-x86_64-apple-darwin"
        }
    } else if cfg!(target_arch = "aarch64") {
        "gotohp-cli-aarch64-unknown-linux-gnu"
    } else {
        "gotohp-cli-x86_64-unknown-linux-gnu"
    };

    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(format!("gotohp-cli{ext}")));
            candidates.push(dir.join(triple_name));
            candidates.push(dir.join("binaries").join(triple_name));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("src-tauri").join("binaries").join(triple_name));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("src-tauri").join("binaries").join(triple_name));
        }
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        candidates.push(PathBuf::from(profile).join("Downloads").join("gotohp-cli-x64.exe"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

pub(crate) fn build_upload_args(
    config_path: &Path,
    paths: &[PathBuf],
    opts: &UploadOptions,
) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = Vec::new();
    args.push("--config".into());
    args.push(config_path.as_os_str().to_os_string());
    args.push("upload".into());
    for p in paths {
        args.push(p.as_os_str().to_os_string());
    }
    if let Some(acc) = &opts.account {
        if !acc.trim().is_empty() {
            args.push("--account".into());
            args.push(acc.trim().into());
        }
    }
    if let Some(proxy) = &opts.proxy {
        if !proxy.trim().is_empty() {
            args.push("--proxy".into());
            args.push(proxy.trim().into());
        }
    }
    args.push(format!("--use-quota={}", opts.use_quota).into());
    args.push(format!("--saver={}", opts.saver).into());
    args.push(format!("--recursive={}", opts.recursive).into());
    args.push("-t".into());
    args.push(opts.threads.max(1).to_string().into());
    args.push(format!("--force={}", opts.force).into());
    args.push(format!("--delete={}", opts.delete_from_host).into());
    args.push(format!("--date-from-filename={}", opts.date_from_filename).into());
    args.push(format!("--disable-filter={}", opts.disable_filter).into());
    args.push(format!("--pair-live-photos={}", opts.pair_live_photos).into());
    // gotohp-cli v0.11.1 rejects these sub-flags whenever --pair-live-photos is false.
    if opts.pair_live_photos {
        args.push(
            format!(
                "--upload-incomplete-live-photos={}",
                opts.upload_incomplete_live_photos
            )
            .into(),
        );
        args.push(
            format!(
                "--update-existing-photos-to-live={}",
                opts.update_existing_photos_to_live
            )
            .into(),
        );
    }
    if let Some(album) = &opts.album {
        if !album.trim().is_empty() {
            args.push("-a".into());
            args.push(album.trim().into());
        }
    }
    args.push("--no-tui".into());
    args.push("--log-level".into());
    args.push("info".into());
    args
}

#[async_trait]
impl UploadEngine for GotohpSidecarEngine {
    async fn creds_add_stdin(&self, secret: &str, proxy: Option<&str>) -> Result<String, UploadError> {
        if let Some(parent) = self.config_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _cfg_lock = self.config_lock.lock().await;
        let cfg_guard = self.prepare_config_for_sidecar()?;
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("--config").arg(cfg_guard.path());
        cmd.args(["creds", "add", "-"]);
        if let Some(p) = proxy {
            if !p.trim().is_empty() {
                cmd.args(["--proxy", p.trim()]);
            }
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = no_window_tokio(&mut cmd).spawn()?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(secret.trim().as_bytes()).await?;
            stdin.write_all(b"\n").await?;
            stdin.shutdown().await?;
        }
        let out = child.wait_with_output().await?;
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        if !out.status.success() {
            return Err(UploadError::Command(format!("{stdout} {stderr}").trim().to_string()));
        }
        self.commit_ephemeral_config(&cfg_guard)?;
        // Extract email from "✓ Account foo@gmail.com connected and selected"
        let email = stdout
            .split_whitespace()
            .find(|tok| tok.contains('@'))
            .map(|s| s.to_string())
            .unwrap_or_default();
        Ok(email)
    }

    async fn creds_list(&self) -> Result<Vec<(String, bool)>, UploadError> {
        let cfg_guard = {
            let _cfg_lock = self.config_lock.lock().await;
            self.prepare_config_for_sidecar()?
        };
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("--config")
            .arg(cfg_guard.path())
            .args(["creds", "list"]);
        let out = no_window_tokio(&mut cmd).output().await?;
        let stdout = String::from_utf8_lossy(&out.stdout);
        let mut res = Vec::new();
        for line in stdout.lines() {
            let trimmed = line.trim();
            if trimmed.contains('@') {
                let active = trimmed.starts_with('*');
                let email = trimmed.trim_start_matches('*').trim().to_string();
                res.push((email, active));
            }
        }
        Ok(res)
    }

    async fn creds_set(&self, email: &str) -> Result<(), UploadError> {
        let _cfg_lock = self.config_lock.lock().await;
        let cfg_guard = self.prepare_config_for_sidecar()?;
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("--config")
            .arg(cfg_guard.path())
            .args(["creds", "set", email]);
        let out = no_window_tokio(&mut cmd).output().await?;
        if !out.status.success() {
            return Err(UploadError::Command(
                String::from_utf8_lossy(&out.stderr).trim().to_string(),
            ));
        }
        self.commit_ephemeral_config(&cfg_guard)?;
        Ok(())
    }

    async fn creds_remove(&self, email: &str) -> Result<(), UploadError> {
        let _cfg_lock = self.config_lock.lock().await;
        let cfg_guard = self.prepare_config_for_sidecar()?;
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("--config")
            .arg(cfg_guard.path())
            .args(["creds", "remove", email]);
        let out = no_window_tokio(&mut cmd).output().await?;
        if !out.status.success() {
            return Err(UploadError::Command(
                String::from_utf8_lossy(&out.stderr).trim().to_string(),
            ));
        }
        self.commit_ephemeral_config(&cfg_guard)?;
        Ok(())
    }

    async fn upload_paths(&self, paths: &[PathBuf], opts: &UploadOptions) -> Result<UploadSummary, UploadError> {
        if paths.is_empty() {
            return Ok(UploadSummary::default());
        }
        let cfg_guard = {
            let _cfg_lock = self.config_lock.lock().await;
            self.prepare_config_for_sidecar()?
        };
        let mut effective_opts = opts.clone();
        let mut used_local_proxy = false;
        if let Some(ref bw) = self.bandwidth {
            let (proxy, local) = bw.effective_upload_proxy_tracked(opts.proxy.as_deref()).await;
            effective_opts.proxy = proxy;
            used_local_proxy = local;
        }
        let mut cmd = Command::new(&self.binary_path);
        cmd.args(build_upload_args(cfg_guard.path(), paths, &effective_opts));
        cmd.stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let out = no_window_tokio(&mut cmd).output().await?;
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);

        // gotohp-cli prints a JSON summary object even when exit code is 1 (partial failures).
        if let Some(start) = stdout.find('{') {
            if let Ok(summary) = serde_json::from_str::<UploadSummary>(&stdout[start..]) {
                // Fallback only when uploads bypassed the local metering proxy (e.g. SOCKS/HTTPS upstream proxy).
                if let Some(ref bw) = self.bandwidth {
                    if !used_local_proxy && summary.succeeded > 0 {
                        let mut uploaded_bytes: usize = 0;
                        for r in &summary.results {
                            if r.success && !r.path.trim().is_empty() {
                                if let Ok(meta) = std::fs::metadata(&r.path) {
                                    uploaded_bytes =
                                        uploaded_bytes.saturating_add(meta.len() as usize);
                                }
                            }
                        }
                        if uploaded_bytes == 0 {
                            for p in paths {
                                if let Ok(meta) = std::fs::metadata(p) {
                                    uploaded_bytes =
                                        uploaded_bytes.saturating_add(meta.len() as usize);
                                }
                            }
                        }
                        bw.upload.record(uploaded_bytes);
                    }
                }
                return Ok(summary);
            }
        }
        if !out.status.success() {
            return Err(UploadError::Command(format!("{stdout} {stderr}").trim().to_string()));
        }
        Err(UploadError::Parse(stdout.trim().to_string()))
    }
}

/// Deterministic mock upload engine for unit & integration tests.
pub struct MockUploadEngine;

#[async_trait]
impl UploadEngine for MockUploadEngine {
    async fn creds_add_stdin(&self, _secret: &str, _proxy: Option<&str>) -> Result<String, UploadError> {
        Ok("mock@gmail.com".to_string())
    }

    async fn creds_list(&self) -> Result<Vec<(String, bool)>, UploadError> {
        Ok(vec![("mock@gmail.com".to_string(), true)])
    }

    async fn creds_set(&self, _email: &str) -> Result<(), UploadError> {
        Ok(())
    }

    async fn creds_remove(&self, _email: &str) -> Result<(), UploadError> {
        Ok(())
    }

    async fn upload_paths(&self, paths: &[PathBuf], _opts: &UploadOptions) -> Result<UploadSummary, UploadError> {
        let mut results = Vec::new();
        for p in paths {
            let mk = format!("AF1QipMock_{}", uuid::Uuid::new_v4().simple());
            results.push(UploadItemResult {
                path: p.to_string_lossy().to_string(),
                success: true,
                skipped: false,
                media_key: Some(mk),
                error: None,
            });
        }
        Ok(UploadSummary {
            total: results.len(),
            succeeded: results.len(),
            failed: 0,
            skipped: 0,
            results,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_upload_args_omits_live_subflags_when_pair_disabled() {
        let cfg = Path::new("gotohp.config");
        let files = vec![PathBuf::from("a.jpg")];

        let off_opts = UploadOptions {
            pair_live_photos: false,
            upload_incomplete_live_photos: true,
            update_existing_photos_to_live: true,
            ..Default::default()
        };
        let off_args: Vec<String> = build_upload_args(cfg, &files, &off_opts)
            .into_iter()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert!(off_args.contains(&"--pair-live-photos=false".to_string()));
        assert!(!off_args.iter().any(|a| a.starts_with("--upload-incomplete-live-photos")));
        assert!(!off_args.iter().any(|a| a.starts_with("--update-existing-photos-to-live")));

        let on_opts = UploadOptions {
            pair_live_photos: true,
            upload_incomplete_live_photos: false,
            update_existing_photos_to_live: true,
            ..Default::default()
        };
        let on_args: Vec<String> = build_upload_args(cfg, &files, &on_opts)
            .into_iter()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert!(on_args.contains(&"--pair-live-photos=true".to_string()));
        assert!(on_args.contains(&"--upload-incomplete-live-photos=false".to_string()));
        assert!(on_args.contains(&"--update-existing-photos-to-live=true".to_string()));
    }
}
