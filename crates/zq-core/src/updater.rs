use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

pub const GITHUB_REPO: &str = "KhanhNguyen9872/zeroquota";
pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub tag_name: String,
    pub release_name: String,
    pub changelog: String,
    pub published_at: Option<String>,
    pub release_url: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: Option<u64>,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub stage: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub file_path: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

pub fn parse_semver(s: &str) -> (u64, u64, u64) {
    let trimmed = s.trim().trim_start_matches('v').trim_start_matches('V');
    let core = trimmed
        .split(['-', '+'])
        .next()
        .unwrap_or(trimmed);
    let mut parts = core.split('.');
    let major = parts.next().and_then(|p| p.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|p| p.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|p| p.parse::<u64>().ok()).unwrap_or(0);
    (major, minor, patch)
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    parse_semver(latest) > parse_semver(current)
}

fn format_release_body_for_combined(tag_name: &str, body: &str) -> String {
    let tag_lc = tag_name.trim().to_lowercase();
    let tag_bare = tag_lc.trim_start_matches('v').to_string();
    let mut lines: Vec<&str> = body.trim().lines().collect();
    // Avoid duplicating the heading when the release already opens with "## What's New in vX.Y.Z".
    if let Some(first) = lines.first().map(|l| l.trim()) {
        let first_lc = first.to_lowercase();
        let is_redundant_header = (first_lc.starts_with("# ") || first_lc.starts_with("## "))
            && first_lc.contains("what's new")
            && ((!tag_lc.is_empty() && first_lc.contains(&tag_lc))
                || (!tag_bare.is_empty() && first_lc.contains(&tag_bare)));
        if is_redundant_header {
            lines.remove(0);
            while lines.first().is_some_and(|l| l.trim().is_empty()) {
                lines.remove(0);
            }
        }
    }
    lines
        .into_iter()
        .map(|line| {
            let trimmed = line.trim_start();
            if trimmed.starts_with("### ") {
                format!("#### {}", trimmed.trim_start_matches("### "))
            } else if trimmed.starts_with("## ") {
                format!("### {}", trimmed.trim_start_matches("## "))
            } else if trimmed.starts_with("# ") {
                format!("### {}", trimmed.trim_start_matches("# "))
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn build_combined_changelog(
    releases: &[GitHubRelease],
    current_version: &str,
    latest_version: &str,
) -> String {
    let current_sv = parse_semver(current_version);
    let latest_sv = parse_semver(latest_version);
    if latest_sv <= current_sv {
        return String::new();
    }

    let mut by_version: std::collections::BTreeMap<(u64, u64, u64), &GitHubRelease> =
        std::collections::BTreeMap::new();
    for r in releases {
        if r.draft || r.prerelease {
            continue;
        }
        let sv = parse_semver(&r.tag_name);
        if sv <= current_sv || sv > latest_sv {
            continue;
        }
        let body_non_empty = r.body.as_deref().is_some_and(|b| !b.trim().is_empty());
        match by_version.get(&sv) {
            None => {
                by_version.insert(sv, r);
            }
            Some(existing)
                if existing.body.as_deref().is_none_or(|b| b.trim().is_empty())
                    && body_non_empty =>
            {
                by_version.insert(sv, r);
            }
            _ => {}
        }
    }

    let entries: Vec<&GitHubRelease> = by_version
        .into_values()
        .rev()
        .filter(|r| r.body.as_deref().is_some_and(|b| !b.trim().is_empty()))
        .collect();

    if entries.is_empty() {
        return String::new();
    }
    if entries.len() == 1 {
        return entries[0].body.as_deref().unwrap_or("").trim().to_string();
    }

    entries
        .into_iter()
        .map(|r| {
            let date = r
                .published_at
                .as_deref()
                .and_then(|s| s.split('T').next())
                .filter(|d| !d.is_empty());
            let heading = match date {
                Some(d) => format!("## {} ({d})", r.tag_name.trim()),
                None => format!("## {}", r.tag_name.trim()),
            };
            let formatted_body =
                format_release_body_for_combined(&r.tag_name, r.body.as_deref().unwrap_or(""));
            format!("{heading}\n\n{formatted_body}")
        })
        .collect::<Vec<_>>()
        .join("\n\n---\n\n")
}

fn current_platform_label() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

fn pick_asset_for_platform<'a>(
    assets: &'a [GitHubAsset],
    os: &str,
    arch: &str,
) -> Option<&'a GitHubAsset> {
    let has_any_arch_token = |name_lc: &str| -> bool {
        [
            "aarch64", "arm64", "x86_64", "x64", "amd64", "_x86", "-x86", "i686", "win32",
            "386",
        ]
        .iter()
        .any(|tok| name_lc.contains(tok))
    };

    let arch_matches = |name_lc: &str| -> bool {
        let is_arm64 = name_lc.contains("aarch64") || name_lc.contains("arm64");
        let is_x64 = name_lc.contains("x86_64") || name_lc.contains("x64") || name_lc.contains("amd64");
        let is_x86 = !is_x64
            && !is_arm64
            && (name_lc.contains("_x86")
                || name_lc.contains("-x86")
                || name_lc.contains("i686")
                || name_lc.contains("win32")
                || name_lc.contains("386"));

        match arch {
            "aarch64" | "arm64" => is_arm64,
            "x86" | "i686" | "i386" => is_x86,
            "x86_64" | "amd64" => is_x64,
            _ => false,
        }
    };

    let checks: &[fn(&str) -> bool] = match os {
        "windows" => &[
            |n| n.ends_with("-setup.exe") || n.ends_with(".exe"),
            |n| n.ends_with(".msi"),
            |n| n.contains("portable") && n.ends_with(".zip"),
            |n| n.ends_with(".zip"),
        ],
        "macos" => &[
            |n| n.ends_with(".dmg"),
            |n| n.ends_with(".pkg"),
            |n| n.ends_with(".app.tar.gz"),
            |n| n.ends_with(".zip") && (n.contains("mac") || n.contains("darwin")),
        ],
        "linux" => &[
            |n| n.ends_with(".appimage"),
            |n| n.ends_with(".deb"),
            |n| n.ends_with(".rpm"),
        ],
        _ => return assets.first(),
    };

    // Pass 1: exact architecture match across ranked formats
    for check in checks {
        if let Some(a) = assets
            .iter()
            .find(|a| {
                let n = a.name.to_lowercase();
                check(&n) && arch_matches(&n)
            })
        {
            return Some(a);
        }
    }
    // Pass 2: arch-agnostic asset only (never hand an incompatible arch binary)
    for check in checks {
        if let Some(a) = assets
            .iter()
            .find(|a| {
                let n = a.name.to_lowercase();
                check(&n) && !has_any_arch_token(&n)
            })
        {
            return Some(a);
        }
    }
    None
}

fn build_http_client(proxy: Option<&str>, timeout_secs: u64) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(format!("ZeroQuota/{CURRENT_VERSION}"));
    if let Some(p) = proxy.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(pr) = reqwest::Proxy::all(p) {
            builder = builder.proxy(pr);
        }
    }
    builder.build().map_err(|e| e.to_string())
}

pub async fn check_github_update(proxy: Option<&str>) -> Result<UpdateInfo, String> {
    let client = build_http_client(proxy, 15)?;
    let latest_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/latest");
    let resp = client
        .get(&latest_url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("Failed to reach GitHub: {e}"))?;

    let release: GitHubRelease = if resp.status() == reqwest::StatusCode::NOT_FOUND {
        let list_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=1");
        let list_resp = client
            .get(&list_url)
            .header(reqwest::header::ACCEPT, "application/vnd.github+json")
            .send()
            .await
            .map_err(|e| format!("Failed to reach GitHub releases: {e}"))?;
        if !list_resp.status().is_success() {
            return Err(format!("GitHub API returned HTTP {}", list_resp.status()));
        }
        let mut items: Vec<GitHubRelease> = list_resp
            .json()
            .await
            .map_err(|e| format!("Invalid GitHub release JSON: {e}"))?;
        if items.is_empty() {
            return Ok(UpdateInfo {
                current_version: CURRENT_VERSION.to_string(),
                latest_version: CURRENT_VERSION.to_string(),
                has_update: false,
                tag_name: format!("v{CURRENT_VERSION}"),
                release_name: format!("ZeroQuota v{CURRENT_VERSION}"),
                changelog: String::new(),
                published_at: None,
                release_url: format!("https://github.com/{GITHUB_REPO}/releases"),
                asset_name: None,
                asset_url: None,
                asset_size: None,
                platform: current_platform_label(),
            });
        }
        items.remove(0)
    } else if !resp.status().is_success() {
        return Err(format!("GitHub API returned HTTP {}", resp.status()));
    } else {
        resp.json()
            .await
            .map_err(|e| format!("Invalid GitHub release JSON: {e}"))?
    };

    let latest_version = release
        .tag_name
        .trim()
        .trim_start_matches('v')
        .trim_start_matches('V')
        .to_string();
    let has_update = is_newer_version(CURRENT_VERSION, &latest_version);
    let mut changelog = release.body.clone().unwrap_or_default();
    if has_update {
        let list_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=100");
        if let Ok(list_resp) = client
            .get(&list_url)
            .header(reqwest::header::ACCEPT, "application/vnd.github+json")
            .send()
            .await
        {
            if list_resp.status().is_success() {
                if let Ok(mut items) = list_resp.json::<Vec<GitHubRelease>>().await {
                    let latest_sv = parse_semver(&latest_version);
                    if !items.iter().any(|r| parse_semver(&r.tag_name) == latest_sv) {
                        items.push(release.clone());
                    }
                    let combined =
                        build_combined_changelog(&items, CURRENT_VERSION, &latest_version);
                    if !combined.is_empty() {
                        changelog = combined;
                    }
                }
            }
        }
    }
    let asset = pick_asset_for_platform(
        &release.assets,
        std::env::consts::OS,
        std::env::consts::ARCH,
    );

    Ok(UpdateInfo {
        current_version: CURRENT_VERSION.to_string(),
        latest_version,
        has_update,
        tag_name: release.tag_name.clone(),
        release_name: release
            .name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("ZeroQuota {}", release.tag_name)),
        changelog,
        published_at: release.published_at,
        release_url: release.html_url,
        asset_name: asset.map(|a| a.name.clone()),
        asset_url: asset.map(|a| a.browser_download_url.clone()),
        asset_size: asset.map(|a| a.size),
        platform: current_platform_label(),
    })
}

/// Fetches the installer metadata for the currently installed version (`v{CURRENT_VERSION}`)
/// so users can cleanly re-download and reinstall the app in place. Falls back to the latest
/// GitHub release if the exact current tag is not published or lacks an asset for this platform.
pub async fn get_reinstall_release(proxy: Option<&str>) -> Result<UpdateInfo, String> {
    let client = build_http_client(proxy, 15)?;
    let tag_url = format!(
        "https://api.github.com/repos/{GITHUB_REPO}/releases/tags/v{CURRENT_VERSION}"
    );
    let resp = client
        .get(&tag_url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("Failed to reach GitHub: {e}"))?;

    if resp.status().is_success() {
        let release: GitHubRelease = resp
            .json()
            .await
            .map_err(|e| format!("Invalid GitHub release JSON: {e}"))?;
        let asset = pick_asset_for_platform(
            &release.assets,
            std::env::consts::OS,
            std::env::consts::ARCH,
        );
        if asset.is_some() {
            let ver = release
                .tag_name
                .trim()
                .trim_start_matches('v')
                .trim_start_matches('V')
                .to_string();
            return Ok(UpdateInfo {
                current_version: CURRENT_VERSION.to_string(),
                latest_version: ver,
                has_update: false,
                tag_name: release.tag_name.clone(),
                release_name: release
                    .name
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("ZeroQuota {}", release.tag_name)),
                changelog: release.body.unwrap_or_default(),
                published_at: release.published_at,
                release_url: release.html_url,
                asset_name: asset.map(|a| a.name.clone()),
                asset_url: asset.map(|a| a.browser_download_url.clone()),
                asset_size: asset.map(|a| a.size),
                platform: current_platform_label(),
            });
        }
    }

    check_github_update(proxy).await
}

fn sanitize_asset_filename(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("zeroquota-update");
    let cleaned: String = base
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(*c, '.' | '-' | '_'))
        .collect();
    if cleaned.is_empty() {
        "zeroquota-update".to_string()
    } else {
        cleaned
    }
}

pub async fn download_update_asset<F>(
    asset_url: &str,
    asset_name: &str,
    proxy: Option<&str>,
    mut on_progress: F,
) -> Result<PathBuf, String>
where
    F: FnMut(UpdateProgress),
{
    let safe_name = sanitize_asset_filename(asset_name);
    let dir = std::env::temp_dir().join("zeroquota-updates");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("Failed creating temp update directory: {e}"))?;
    let final_path = dir.join(&safe_name);
    let part_path = dir.join(format!("{safe_name}.part"));

    let client = build_http_client(proxy, 600)?;
    let resp = client
        .get(asset_url)
        .send()
        .await
        .map_err(|e| format!("Download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Download returned HTTP {}", resp.status()));
    }
    let total_bytes = resp.content_length().unwrap_or(0);
    on_progress(UpdateProgress {
        stage: "downloading".to_string(),
        downloaded_bytes: 0,
        total_bytes,
        percent: 0,
        file_path: None,
        message: None,
    });

    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("Failed creating temp file: {e}"))?;
    let mut stream = resp.bytes_stream();
    let mut downloaded = 0u64;
    let mut last_emit = Instant::now();

    while let Some(chunk_res) = stream.next().await {
        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                drop(file);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(format!("Download stream interrupted: {e}"));
            }
        };
        if let Err(e) = file.write_all(&chunk).await {
            drop(file);
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(format!("Failed writing update file: {e}"));
        }
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if last_emit.elapsed() >= Duration::from_millis(120) {
            let percent = downloaded
                .saturating_mul(100)
                .checked_div(total_bytes)
                .map(|v| v.min(99) as u8)
                .unwrap_or(0);
            on_progress(UpdateProgress {
                stage: "downloading".to_string(),
                downloaded_bytes: downloaded,
                total_bytes,
                percent,
                file_path: None,
                message: None,
            });
            last_emit = Instant::now();
        }
    }

    file.flush()
        .await
        .map_err(|e| format!("Failed flushing update file: {e}"))?;
    drop(file);

    if final_path.exists() {
        let _ = tokio::fs::remove_file(&final_path).await;
    }
    tokio::fs::rename(&part_path, &final_path)
        .await
        .map_err(|e| format!("Failed finalizing update file: {e}"))?;

    on_progress(UpdateProgress {
        stage: "downloaded".to_string(),
        downloaded_bytes: downloaded,
        total_bytes: total_bytes.max(downloaded),
        percent: 100,
        file_path: Some(final_path.to_string_lossy().to_string()),
        message: None,
    });

    Ok(final_path)
}

#[cfg(target_os = "windows")]
fn shell_execute_elevated(file: &Path, args: Option<&str>) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: isize,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    fn to_wide(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    let verb = to_wide(OsStr::new("runas"));
    let file_w = to_wide(file.as_os_str());
    let params_w = args.map(|a| to_wide(OsStr::new(a)));
    let params_ptr = params_w
        .as_ref()
        .map_or(std::ptr::null(), |v| v.as_ptr());

    // SW_SHOWNORMAL = 1
    let res = unsafe {
        ShellExecuteW(
            0,
            verb.as_ptr(),
            file_w.as_ptr(),
            params_ptr,
            std::ptr::null(),
            1,
        )
    };

    if res > 32 {
        Ok(())
    } else if res == 5 {
        Err("Administrator permission was cancelled (UAC declined).".to_string())
    } else {
        Err(format!(
            "Failed launching elevated installer (ShellExecuteW code {res})"
        ))
    }
}

/// Launches the downloaded platform installer.
/// Returns `Ok(true)` if the running app should exit so the installer can replace binaries.
pub fn launch_installer(file_path: &Path) -> Result<bool, String> {
    let ext = file_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        match ext.as_str() {
            "exe" => {
                shell_execute_elevated(file_path, None)?;
                Ok(true)
            }
            "msi" => {
                let args = format!("/i \"{}\"", file_path.display());
                shell_execute_elevated(Path::new("msiexec"), Some(&args))?;
                Ok(true)
            }
            _ => {
                std::process::Command::new("explorer")
                    .arg(format!("/select,{}", file_path.to_string_lossy()))
                    .creation_flags(0x0800_0000)
                    .spawn()
                    .map_err(|e| format!("Failed revealing update file: {e}"))?;
                Ok(false)
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let _ = ext;
        std::process::Command::new("open")
            .arg(file_path)
            .spawn()
            .map_err(|e| format!("Failed opening installer: {e}"))?;
        Ok(false)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        use std::os::unix::fs::PermissionsExt;
        if ext == "appimage" {
            let mut perms = std::fs::metadata(file_path)
                .map_err(|e| e.to_string())?
                .permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(file_path, perms).map_err(|e| e.to_string())?;

            if let Some(current_ai) = std::env::var_os("APPIMAGE").map(PathBuf::from) {
                if current_ai.exists() && std::fs::copy(file_path, &current_ai).is_ok() {
                    let _ = std::fs::set_permissions(
                        &current_ai,
                        std::fs::Permissions::from_mode(0o755),
                    );
                    std::process::Command::new(&current_ai)
                        .spawn()
                        .map_err(|e| format!("Failed relaunching AppImage: {e}"))?;
                    return Ok(true);
                }
            }
            std::process::Command::new(file_path)
                .spawn()
                .map_err(|e| format!("Failed launching AppImage: {e}"))?;
            return Ok(true);
        }
        std::process::Command::new("xdg-open")
            .arg(file_path)
            .spawn()
            .map_err(|e| format!("Failed opening package: {e}"))?;
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_semver_comparison() {
        assert_eq!(parse_semver("v0.1.1"), (0, 1, 1));
        assert_eq!(parse_semver("1.2.3-beta.1"), (1, 2, 3));
        assert!(is_newer_version("0.1.1", "v0.1.2"));
        assert!(!is_newer_version("v0.1.1", "0.1.1"));
        assert!(is_newer_version("0.1.9", "0.2.0"));
        assert!(is_newer_version("0.1.2", "0.1.10"));
        assert!(!is_newer_version("0.2.0", "0.1.9"));
    }

    #[test]
    fn test_pick_asset_for_platform() {
        let assets = vec![
            GitHubAsset {
                name: "zeroquota-windows-x64-portable.zip".into(),
                browser_download_url: "https://example.com/win-x64.zip".into(),
                size: 100,
            },
            GitHubAsset {
                name: "ZeroQuota_0.1.2_x64_en-US.msi".into(),
                browser_download_url: "https://example.com/win-x64.msi".into(),
                size: 200,
            },
            GitHubAsset {
                name: "ZeroQuota_0.1.2_x64-setup.exe".into(),
                browser_download_url: "https://example.com/win-x64.exe".into(),
                size: 150,
            },
            GitHubAsset {
                name: "ZeroQuota_0.1.2_x86-setup.exe".into(),
                browser_download_url: "https://example.com/win-x86.exe".into(),
                size: 140,
            },
            GitHubAsset {
                name: "ZeroQuota_0.1.2_arm64-setup.exe".into(),
                browser_download_url: "https://example.com/win-arm64.exe".into(),
                size: 145,
            },
            GitHubAsset {
                name: "ZeroQuota_0.1.2_aarch64.dmg".into(),
                browser_download_url: "https://example.com/mac-arm.dmg".into(),
                size: 300,
            },
            GitHubAsset {
                name: "ZeroQuota_0.1.2_x64.dmg".into(),
                browser_download_url: "https://example.com/mac-x64.dmg".into(),
                size: 310,
            },
            GitHubAsset {
                name: "ZeroQuota_0.1.2_amd64.deb".into(),
                browser_download_url: "https://example.com/linux-x64.deb".into(),
                size: 250,
            },
            GitHubAsset {
                name: "ZeroQuota_0.1.2_amd64.AppImage".into(),
                browser_download_url: "https://example.com/linux-x64.AppImage".into(),
                size: 400,
            },
            GitHubAsset {
                name: "ZeroQuota_0.1.2_aarch64.AppImage".into(),
                browser_download_url: "https://example.com/linux-arm64.AppImage".into(),
                size: 390,
            },
        ];

        assert_eq!(
            pick_asset_for_platform(&assets, "windows", "x86_64").map(|a| a.name.as_str()),
            Some("ZeroQuota_0.1.2_x64-setup.exe")
        );
        assert_eq!(
            pick_asset_for_platform(&assets, "windows", "x86").map(|a| a.name.as_str()),
            Some("ZeroQuota_0.1.2_x86-setup.exe")
        );
        assert_eq!(
            pick_asset_for_platform(&assets, "windows", "aarch64").map(|a| a.name.as_str()),
            Some("ZeroQuota_0.1.2_arm64-setup.exe")
        );
        assert_eq!(
            pick_asset_for_platform(&assets, "macos", "aarch64").map(|a| a.name.as_str()),
            Some("ZeroQuota_0.1.2_aarch64.dmg")
        );
        assert_eq!(
            pick_asset_for_platform(&assets, "macos", "x86_64").map(|a| a.name.as_str()),
            Some("ZeroQuota_0.1.2_x64.dmg")
        );
        assert_eq!(
            pick_asset_for_platform(&assets, "linux", "x86_64").map(|a| a.name.as_str()),
            Some("ZeroQuota_0.1.2_amd64.AppImage")
        );
        assert_eq!(
            pick_asset_for_platform(&assets, "linux", "aarch64").map(|a| a.name.as_str()),
            Some("ZeroQuota_0.1.2_aarch64.AppImage")
        );

        let linux_arm_alt = vec![GitHubAsset {
            name: "ZeroQuota_0.1.2_arm64.deb".into(),
            browser_download_url: "https://example.com/linux-arm64.deb".into(),
            size: 250,
        }];
        assert_eq!(
            pick_asset_for_platform(&linux_arm_alt, "linux", "aarch64").map(|a| a.name.as_str()),
            Some("ZeroQuota_0.1.2_arm64.deb")
        );

        // Must NOT hand x64/arm64 installer to incompatible x86 machine
        let no_x86 = vec![GitHubAsset {
            name: "ZeroQuota_0.1.2_x64-setup.exe".into(),
            browser_download_url: "https://example.com/win-x64.exe".into(),
            size: 150,
        }];
        assert!(pick_asset_for_platform(&no_x86, "windows", "x86").is_none());

        let deb_rpm_only = vec![
            GitHubAsset {
                name: "ZeroQuota_0.1.2-1.x86_64.rpm".into(),
                browser_download_url: "https://example.com/linux.rpm".into(),
                size: 260,
            },
            GitHubAsset {
                name: "ZeroQuota_0.1.2_amd64.deb".into(),
                browser_download_url: "https://example.com/linux.deb".into(),
                size: 250,
            },
        ];
        assert_eq!(
            pick_asset_for_platform(&deb_rpm_only, "linux", "x86_64").map(|a| a.name.as_str()),
            Some("ZeroQuota_0.1.2_amd64.deb")
        );
    }

    fn make_release(
        tag: &str,
        body: &str,
        published_at: Option<&str>,
        draft: bool,
        prerelease: bool,
    ) -> GitHubRelease {
        GitHubRelease {
            tag_name: tag.into(),
            name: Some(format!("ZeroQuota {tag}")),
            body: Some(body.into()),
            published_at: published_at.map(str::to_string),
            html_url: format!("https://example.com/{tag}"),
            draft,
            prerelease,
            assets: Vec::new(),
        }
    }

    #[test]
    fn test_build_combined_changelog_multi_version() {
        let releases = vec![
            make_release("v0.1.21", "## What's New in v0.1.21\n- Future", Some("2026-12-23T00:00:00Z"), false, false),
            make_release("v0.1.20-rc.1", "- Prerelease", Some("2026-12-22T01:00:00Z"), false, true),
            make_release("v0.1.20", "## What's New in v0.1.20\n### Fixes\n- Twenty fix", Some("2026-12-22T00:00:00Z"), false, false),
            make_release("v0.1.19", "## What's New in v0.1.19\n- Nineteen feature", Some("2026-12-21T00:00:00Z"), false, false),
            make_release("v0.1.19", "- Draft duplicate", Some("2026-12-21T00:00:00Z"), true, false),
            make_release("v0.1.18", "- Eighteen note", Some("2026-12-20T00:00:00Z"), false, false),
            make_release("v0.1.17", "- Already installed", Some("2026-12-19T00:00:00Z"), false, false),
        ];

        let combined = build_combined_changelog(&releases, "0.1.17", "0.1.20");
        assert!(combined.contains("## v0.1.20 (2026-12-22)"));
        assert!(combined.contains("#### Fixes"));
        assert!(combined.contains("- Twenty fix"));
        assert!(combined.contains("## v0.1.19 (2026-12-21)"));
        assert!(combined.contains("- Nineteen feature"));
        assert!(combined.contains("## v0.1.18 (2026-12-20)"));
        assert!(combined.contains("- Eighteen note"));
        assert!(combined.contains("\n\n---\n\n"));
        assert!(!combined.contains("What's New in v0.1.20"));
        assert!(!combined.contains("What's New in v0.1.19"));
        assert!(!combined.contains("Future"));
        assert!(!combined.contains("Prerelease"));
        assert!(!combined.contains("Draft duplicate"));
        assert!(!combined.contains("Already installed"));

        let pos_20 = combined.find("## v0.1.20").unwrap();
        let pos_19 = combined.find("## v0.1.19").unwrap();
        let pos_18 = combined.find("## v0.1.18").unwrap();
        assert!(pos_20 < pos_19 && pos_19 < pos_18);
    }

    #[test]
    fn test_build_combined_changelog_single_version_and_noop() {
        let releases = vec![
            make_release("v0.1.21", "## What's New in v0.1.21\n- Single note", Some("2026-12-23T00:00:00Z"), false, false),
            make_release("v0.1.20", "- Old note", Some("2026-12-22T00:00:00Z"), false, false),
        ];
        assert_eq!(
            build_combined_changelog(&releases, "0.1.20", "0.1.21"),
            "## What's New in v0.1.21\n- Single note"
        );
        assert_eq!(build_combined_changelog(&releases, "0.1.21", "0.1.21"), "");
    }
}
