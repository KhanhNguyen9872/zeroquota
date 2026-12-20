use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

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

pub struct GotohpSidecarEngine {
    binary_path: PathBuf,
    config_path: PathBuf,
}

impl GotohpSidecarEngine {
    pub fn new(binary_path: PathBuf, config_path: PathBuf) -> Self {
        Self {
            binary_path,
            config_path,
        }
    }

    pub fn detect(config_path: PathBuf) -> Option<Self> {
        let binary_path = detect_gotohp_binary()?;
        Some(Self::new(binary_path, config_path))
    }

    pub fn binary_path(&self) -> &Path {
        &self.binary_path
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

#[async_trait]
impl UploadEngine for GotohpSidecarEngine {
    async fn creds_add_stdin(&self, secret: &str, proxy: Option<&str>) -> Result<String, UploadError> {
        if let Some(parent) = self.config_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("--config").arg(&self.config_path);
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
        // Extract email from "✓ Account foo@gmail.com connected and selected"
        let email = stdout
            .split_whitespace()
            .find(|tok| tok.contains('@'))
            .map(|s| s.to_string())
            .unwrap_or_default();
        Ok(email)
    }

    async fn creds_list(&self) -> Result<Vec<(String, bool)>, UploadError> {
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("--config")
            .arg(&self.config_path)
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
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("--config")
            .arg(&self.config_path)
            .args(["creds", "set", email]);
        let out = no_window_tokio(&mut cmd).output().await?;
        if !out.status.success() {
            return Err(UploadError::Command(
                String::from_utf8_lossy(&out.stderr).trim().to_string(),
            ));
        }
        Ok(())
    }

    async fn creds_remove(&self, email: &str) -> Result<(), UploadError> {
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("--config")
            .arg(&self.config_path)
            .args(["creds", "remove", email]);
        let out = no_window_tokio(&mut cmd).output().await?;
        if !out.status.success() {
            return Err(UploadError::Command(
                String::from_utf8_lossy(&out.stderr).trim().to_string(),
            ));
        }
        Ok(())
    }

    async fn upload_paths(&self, paths: &[PathBuf], opts: &UploadOptions) -> Result<UploadSummary, UploadError> {
        if paths.is_empty() {
            return Ok(UploadSummary::default());
        }
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("--config").arg(&self.config_path);
        cmd.arg("upload");
        for p in paths {
            cmd.arg(p);
        }
        if let Some(acc) = &opts.account {
            if !acc.trim().is_empty() {
                cmd.args(["--account", acc.trim()]);
            }
        }
        if let Some(proxy) = &opts.proxy {
            if !proxy.trim().is_empty() {
                cmd.args(["--proxy", proxy.trim()]);
            }
        }
        cmd.arg(format!("--use-quota={}", opts.use_quota));
        cmd.arg(format!("--saver={}", opts.saver));
        cmd.arg(format!("--recursive={}", opts.recursive));
        cmd.args(["-t", &opts.threads.max(1).to_string()]);
        cmd.arg(format!("--force={}", opts.force));
        cmd.arg(format!("--delete={}", opts.delete_from_host));
        cmd.arg(format!("--date-from-filename={}", opts.date_from_filename));
        cmd.arg(format!("--disable-filter={}", opts.disable_filter));
        cmd.arg(format!("--pair-live-photos={}", opts.pair_live_photos));
        cmd.arg(format!("--upload-incomplete-live-photos={}", opts.upload_incomplete_live_photos));
        cmd.arg(format!("--update-existing-photos-to-live={}", opts.update_existing_photos_to_live));
        if let Some(album) = &opts.album {
            if !album.trim().is_empty() {
                cmd.args(["-a", album.trim()]);
            }
        }
        cmd.args(["--no-tui", "--log-level", "info"]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

        let out = no_window_tokio(&mut cmd).output().await?;
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);

        // gotohp-cli prints a JSON summary object even when exit code is 1 (partial failures).
        if let Some(start) = stdout.find('{') {
            if let Ok(summary) = serde_json::from_str::<UploadSummary>(&stdout[start..]) {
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
