use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{oneshot, Mutex};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    pub status: String, // "stopped" | "installing" | "starting" | "running" | "error"
    pub public_url: Option<String>,
    pub error: Option<String>,
    pub installed: bool,
    pub binary_path: Option<String>,
    pub target_url: Option<String>,
}

impl TunnelStatus {
    pub fn stopped(bin: Option<PathBuf>) -> Self {
        Self {
            status: "stopped".to_string(),
            public_url: None,
            error: None,
            installed: bin.is_some(),
            binary_path: bin.map(|p| p.to_string_lossy().to_string()),
            target_url: None,
        }
    }
}

pub fn parse_trycloudflare_url(line: &str) -> Option<String> {
    let re = regex::Regex::new(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com").ok()?;
    re.find(line).map(|m| m.as_str().to_string())
}

fn bin_filename() -> &'static str {
    if cfg!(windows) {
        "cloudflared.exe"
    } else {
        "cloudflared"
    }
}

pub fn detect_cloudflared_binary(data_dir: &Path) -> Option<PathBuf> {
    let local = data_dir.join("bin").join(bin_filename());
    if local.is_file() {
        return Some(local);
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let cand = dir.join(bin_filename());
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn cloudflared_download_asset() -> Result<(&'static str, bool), String> {
    #[cfg(all(target_os = "windows", target_arch = "x86"))]
    {
        Ok(("cloudflared-windows-386.exe", false))
    }
    #[cfg(all(target_os = "windows", not(target_arch = "x86")))]
    {
        Ok(("cloudflared-windows-amd64.exe", false))
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        Ok(("cloudflared-linux-arm64", false))
    }
    #[cfg(all(target_os = "linux", not(target_arch = "aarch64")))]
    {
        Ok(("cloudflared-linux-amd64", false))
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Ok(("cloudflared-darwin-arm64.tgz", true))
    }
    #[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
    {
        Ok(("cloudflared-darwin-amd64.tgz", true))
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        Err("Automatic cloudflared download is not supported on this OS".to_string())
    }
}

fn validate_binary_magic(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 4 {
        return Err("Downloaded cloudflared binary is empty or truncated".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        if &bytes[..2] != b"MZ" {
            return Err("Downloaded cloudflared file is not a valid Windows executable".to_string());
        }
    }
    #[cfg(target_os = "linux")]
    {
        if &bytes[..4] != b"\x7fELF" {
            return Err("Downloaded cloudflared file is not a valid Linux ELF binary".to_string());
        }
    }
    #[cfg(target_os = "macos")]
    {
        let magic = &bytes[..4];
        let valid = magic == [0xcf, 0xfa, 0xed, 0xfe]
            || magic == [0xfe, 0xed, 0xfa, 0xcf]
            || magic == [0xca, 0xfe, 0xba, 0xbe]
            || magic == [0xbe, 0xba, 0xfe, 0xca];
        if !valid {
            return Err("Extracted cloudflared file is not a valid macOS Mach-O binary".to_string());
        }
    }
    Ok(())
}

pub async fn ensure_cloudflared_binary(
    data_dir: &Path,
    proxy: Option<&str>,
) -> Result<PathBuf, String> {
    if let Some(existing) = detect_cloudflared_binary(data_dir) {
        return Ok(existing);
    }

    let (asset, is_tgz) = cloudflared_download_asset()?;
    let url = format!(
        "https://github.com/cloudflare/cloudflared/releases/latest/download/{asset}"
    );
    let mut builder = reqwest::Client::builder()
        .user_agent("ZeroQuota/cloudflared-installer")
        .connect_timeout(std::time::Duration::from_secs(20))
        .timeout(std::time::Duration::from_secs(180));
    if let Some(p) = proxy.filter(|s| !s.trim().is_empty()) {
        if let Ok(prx) = reqwest::Proxy::all(p.trim()) {
            builder = builder.proxy(prx);
        }
    }
    let client = builder.build().map_err(|e| e.to_string())?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Failed downloading cloudflared: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Failed downloading cloudflared: HTTP {}",
            resp.status().as_u16()
        ));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading cloudflared download: {e}"))?;

    let bin_dir = data_dir.join("bin");
    tokio::fs::create_dir_all(&bin_dir)
        .await
        .map_err(|e| format!("Failed creating bin dir: {e}"))?;
    let dest = bin_dir.join(bin_filename());

    if is_tgz {
        let tgz_path = bin_dir.join("cloudflared.tgz.tmp");
        tokio::fs::write(&tgz_path, &bytes)
            .await
            .map_err(|e| format!("Failed writing cloudflared archive: {e}"))?;
        let out = tokio::process::Command::new("tar")
            .arg("-xzf")
            .arg(&tgz_path)
            .arg("-C")
            .arg(&bin_dir)
            .output()
            .await
            .map_err(|e| format!("Failed extracting cloudflared archive: {e}"))?;
        let _ = tokio::fs::remove_file(&tgz_path).await;
        if !out.status.success() {
            return Err(format!(
                "Failed extracting cloudflared archive: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        let extracted = tokio::fs::read(&dest)
            .await
            .map_err(|e| format!("Extracted cloudflared binary missing: {e}"))?;
        validate_binary_magic(&extracted)?;
    } else {
        validate_binary_magic(&bytes)?;
        let tmp = bin_dir.join(format!("{}.tmp", bin_filename()));
        tokio::fs::write(&tmp, &bytes)
            .await
            .map_err(|e| format!("Failed saving cloudflared binary: {e}"))?;
        tokio::fs::rename(&tmp, &dest)
            .await
            .map_err(|e| format!("Failed finalizing cloudflared binary: {e}"))?;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755));
    }

    Ok(dest)
}

pub struct TunnelManager {
    data_dir: PathBuf,
    status: Arc<RwLock<TunnelStatus>>,
    shutdown: Mutex<Option<oneshot::Sender<()>>>,
}

impl TunnelManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let bin = detect_cloudflared_binary(&data_dir);
        Self {
            data_dir,
            status: Arc::new(RwLock::new(TunnelStatus::stopped(bin))),
            shutdown: Mutex::new(None),
        }
    }

    pub fn status(&self) -> TunnelStatus {
        let mut st = self
            .status
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| TunnelStatus::stopped(None));
        if !st.installed {
            if let Some(bin) = detect_cloudflared_binary(&self.data_dir) {
                st.installed = true;
                st.binary_path = Some(bin.to_string_lossy().to_string());
            }
        }
        st
    }

    pub fn is_active(&self) -> bool {
        self.status
            .read()
            .map(|g| matches!(g.status.as_str(), "starting" | "running"))
            .unwrap_or(false)
    }

    fn set_status(&self, next: TunnelStatus, on_status: &Arc<dyn Fn(TunnelStatus) + Send + Sync>) {
        if let Ok(mut g) = self.status.write() {
            *g = next.clone();
        }
        on_status(next);
    }

    pub async fn stop(
        &self,
        on_status: Arc<dyn Fn(TunnelStatus) + Send + Sync>,
    ) -> TunnelStatus {
        if let Some(tx) = self.shutdown.lock().await.take() {
            let _ = tx.send(());
        }
        let next = TunnelStatus::stopped(detect_cloudflared_binary(&self.data_dir));
        self.set_status(next.clone(), &on_status);
        next
    }

    pub async fn start(
        &self,
        local_port: u16,
        proxy: Option<String>,
        on_status: Arc<dyn Fn(TunnelStatus) + Send + Sync>,
    ) -> Result<TunnelStatus, String> {
        // Stop any previous tunnel cleanly first
        if let Some(tx) = self.shutdown.lock().await.take() {
            let _ = tx.send(());
        }

        let target_url = format!("http://127.0.0.1:{local_port}");
        let existing_bin = detect_cloudflared_binary(&self.data_dir);
        if existing_bin.is_none() {
            self.set_status(
                TunnelStatus {
                    status: "installing".to_string(),
                    public_url: None,
                    error: None,
                    installed: false,
                    binary_path: None,
                    target_url: Some(target_url.clone()),
                },
                &on_status,
            );
        }

        let bin = match ensure_cloudflared_binary(&self.data_dir, proxy.as_deref()).await {
            Ok(p) => p,
            Err(e) => {
                let st = TunnelStatus {
                    status: "error".to_string(),
                    public_url: None,
                    error: Some(e.clone()),
                    installed: false,
                    binary_path: None,
                    target_url: Some(target_url),
                };
                self.set_status(st, &on_status);
                return Err(e);
            }
        };

        let bin_str = bin.to_string_lossy().to_string();
        self.set_status(
            TunnelStatus {
                status: "starting".to_string(),
                public_url: None,
                error: None,
                installed: true,
                binary_path: Some(bin_str.clone()),
                target_url: Some(target_url.clone()),
            },
            &on_status,
        );

        let mut cmd = tokio::process::Command::new(&bin);
        cmd.args([
            "tunnel",
            "--no-autoupdate",
            "--url",
            &target_url,
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("Failed starting cloudflared: {e}");
                self.set_status(
                    TunnelStatus {
                        status: "error".to_string(),
                        public_url: None,
                        error: Some(msg.clone()),
                        installed: true,
                        binary_path: Some(bin_str),
                        target_url: Some(target_url),
                    },
                    &on_status,
                );
                return Err(msg);
            }
        };

        let (url_tx, url_rx) = oneshot::channel::<String>();
        let url_tx = Arc::new(Mutex::new(Some(url_tx)));
        let last_err_line = Arc::new(Mutex::new(String::new()));

        if let Some(stderr) = child.stderr.take() {
            let utx = url_tx.clone();
            let err_buf = last_err_line.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(found) = parse_trycloudflare_url(&line) {
                        if let Some(tx) = utx.lock().await.take() {
                            let _ = tx.send(found);
                        }
                    } else if line.contains("ERR") || line.contains("failed") {
                        *err_buf.lock().await = line;
                    }
                }
            });
        }
        if let Some(stdout) = child.stdout.take() {
            let utx = url_tx.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(found) = parse_trycloudflare_url(&line) {
                        if let Some(tx) = utx.lock().await.take() {
                            let _ = tx.send(found);
                        }
                    }
                }
            });
        }

        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        *self.shutdown.lock().await = Some(stop_tx);

        let url_res = tokio::time::timeout(std::time::Duration::from_secs(30), url_rx).await;
        let public_url = match url_res {
            Ok(Ok(u)) => u,
            _ => {
                let _ = child.kill().await;
                let _ = self.shutdown.lock().await.take();
                let hint = last_err_line.lock().await.clone();
                let msg = if hint.is_empty() {
                    "Timed out waiting for Cloudflare Quick Tunnel URL (check internet connection or firewall).".to_string()
                } else {
                    format!("Cloudflare Quick Tunnel failed to start: {hint}")
                };
                self.set_status(
                    TunnelStatus {
                        status: "error".to_string(),
                        public_url: None,
                        error: Some(msg.clone()),
                        installed: true,
                        binary_path: Some(bin_str),
                        target_url: Some(target_url),
                    },
                    &on_status,
                );
                return Err(msg);
            }
        };

        let running_status = TunnelStatus {
            status: "running".to_string(),
            public_url: Some(public_url),
            error: None,
            installed: true,
            binary_path: Some(bin_str.clone()),
            target_url: Some(target_url.clone()),
        };
        self.set_status(running_status.clone(), &on_status);

        let status_arc = self.status.clone();
        let cb = on_status.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = &mut stop_rx => {
                    let _ = child.kill().await;
                }
                exit = child.wait() => {
                    let msg = match exit {
                        Ok(code) if code.success() => None,
                        Ok(code) => Some(format!("cloudflared exited unexpectedly ({code})")),
                        Err(e) => Some(format!("cloudflared monitor error: {e}")),
                    };
                    let next = TunnelStatus {
                        status: if msg.is_some() { "error".to_string() } else { "stopped".to_string() },
                        public_url: None,
                        error: msg,
                        installed: true,
                        binary_path: Some(bin_str),
                        target_url: None,
                    };
                    if let Ok(mut g) = status_arc.write() {
                        *g = next.clone();
                    }
                    cb(next);
                }
            }
        });

        Ok(running_status)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_trycloudflare_url() {
        let log_line = "2026-12-22T17:00:00Z INF |  https://gentle-river-4291.trycloudflare.com                                  |";
        assert_eq!(
            parse_trycloudflare_url(log_line).as_deref(),
            Some("https://gentle-river-4291.trycloudflare.com")
        );
        assert_eq!(parse_trycloudflare_url("no url here"), None);
    }

    #[test]
    fn test_validate_binary_magic_rejects_html() {
        assert!(validate_binary_magic(b"<html>404</html>").is_err());
        assert!(validate_binary_magic(b"").is_err());
    }
}
