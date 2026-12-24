//! Multi-provider anonymous public share-link uploads with streaming byte progress.
//!
//! Supported providers (all free, no API key required):
//! - `litterbox` (`litterbox.catbox.moe`): configurable expiry `1h`, `12h`, `24h`, `72h`, up to 1 GB.
//! - `catbox` (`catbox.moe`): permanent (no expiry parameter), up to 200 MiB.
//! - `temp_sh` (`temp.sh`): temporary host (service default ~3 days), up to 4 GB.
//! - `tmpfiles` (`tmpfiles.org`): configurable expiry `1h`, `6h`, `24h`, `48h`, up to 100 MB.
//! - `uguu` (`uguu.se`): temporary host with server-default expiry, up to 100 MB.
//! - `pomf` (`pomf2.lain.la`): permanent/indefinite Pomf host, up to 512 MB.
//! - `quax` (`qu.ax`): permanent/indefinite Pomf host, up to 256 MB.

use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;

pub const LITTERBOX_API_URL: &str = "https://litterbox.catbox.moe/resources/internals/api.php";
pub const CATBOX_API_URL: &str = "https://catbox.moe/user/api.php";
pub const TEMP_SH_API_URL: &str = "https://temp.sh/upload";
pub const TMPFILES_API_URL: &str = "https://tmpfiles.org/api/v1/upload";
pub const UGUU_API_URL: &str = "https://uguu.se/upload";
pub const POMF_API_URL: &str = "https://pomf2.lain.la/upload.php";
pub const QUAX_API_URL: &str = "https://qu.ax/upload.php";

const LITTERBOX_MAX_BYTES: u64 = 1_000_000_000;
const CATBOX_MAX_BYTES: u64 = 200 * 1024 * 1024;
const TEMP_SH_MAX_BYTES: u64 = 4_000_000_000;
const TMPFILES_MAX_BYTES: u64 = 100_000_000;
const UGUU_MAX_BYTES: u64 = 100_000_000;
const POMF_MAX_BYTES: u64 = 512_000_000;
const QUAX_MAX_BYTES: u64 = 256_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareProvider {
    Litterbox,
    Catbox,
    TempSh,
    Tmpfiles,
    Uguu,
    Pomf,
    Quax,
}

impl ShareProvider {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "litterbox" | "litterbox.catbox.moe" => Ok(Self::Litterbox),
            "catbox" | "catbox.moe" => Ok(Self::Catbox),
            "temp_sh" | "tempsh" | "temp.sh" => Ok(Self::TempSh),
            "tmpfiles" | "tmpfiles.org" => Ok(Self::Tmpfiles),
            "uguu" | "uguu.se" => Ok(Self::Uguu),
            "pomf" | "pomf2.lain.la" => Ok(Self::Pomf),
            "quax" | "qu.ax" => Ok(Self::Quax),
            other => Err(format!(
                "Unsupported share provider '{other}'. Supported: litterbox, catbox, temp_sh, tmpfiles, uguu, pomf, quax."
            )),
        }
    }

    pub fn as_key(self) -> &'static str {
        match self {
            Self::Litterbox => "litterbox",
            Self::Catbox => "catbox",
            Self::TempSh => "temp_sh",
            Self::Tmpfiles => "tmpfiles",
            Self::Uguu => "uguu",
            Self::Pomf => "pomf",
            Self::Quax => "quax",
        }
    }

    pub fn display_domain(self) -> &'static str {
        match self {
            Self::Litterbox => "litterbox.catbox.moe",
            Self::Catbox => "catbox.moe",
            Self::TempSh => "temp.sh",
            Self::Tmpfiles => "tmpfiles.org",
            Self::Uguu => "uguu.se",
            Self::Pomf => "pomf2.lain.la",
            Self::Quax => "qu.ax",
        }
    }

    pub fn max_bytes(self) -> u64 {
        match self {
            Self::Litterbox => LITTERBOX_MAX_BYTES,
            Self::Catbox => CATBOX_MAX_BYTES,
            Self::TempSh => TEMP_SH_MAX_BYTES,
            Self::Tmpfiles => TMPFILES_MAX_BYTES,
            Self::Uguu => UGUU_MAX_BYTES,
            Self::Pomf => POMF_MAX_BYTES,
            Self::Quax => QUAX_MAX_BYTES,
        }
    }

    pub fn resolve_expiry(self, raw: &str) -> Result<&'static str, String> {
        let low = raw.trim().to_ascii_lowercase();
        match self {
            Self::Litterbox => match low.as_str() {
                "1h" => Ok("1h"),
                "12h" => Ok("12h"),
                "" | "24h" => Ok("24h"),
                "72h" => Ok("72h"),
                other => Err(format!(
                    "Invalid Litterbox expiry '{other}'. Supported: 1h, 12h, 24h, 72h."
                )),
            },
            Self::Tmpfiles => match low.as_str() {
                "" | "1h" => Ok("1h"),
                "6h" => Ok("6h"),
                "24h" => Ok("24h"),
                "48h" => Ok("48h"),
                other => Err(format!(
                    "Invalid tmpfiles.org expiry '{other}'. Supported: 1h, 6h, 24h, 48h."
                )),
            },
            Self::Catbox | Self::Pomf | Self::Quax => Ok("never"),
            Self::TempSh => Ok("3d"),
            Self::Uguu => Ok("default"),
        }
    }
}

fn tmpfiles_expire_secs(expiry: &str) -> &'static str {
    match expiry {
        "6h" => "21600",
        "24h" => "86400",
        "48h" => "172800",
        _ => "3600",
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareUploadResult {
    pub url: String,
    pub provider: String,
    pub provider_id: String,
    pub expiry: String,
    pub size_bytes: u64,
    pub filename: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareProgressEvent {
    pub job_id: String,
    pub phase: String,
    pub sent_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub speed_bps: u64,
    pub provider: String,
    pub filename: String,
}

fn sanitize_share_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '"' | '\r' | '\n' | '<' | '>' | ':' | '|' | '?' | '*'))
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "shared_media.bin".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn validate_returned_share_url(body: &str) -> Result<String, String> {
    let trimmed = body.trim();
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| format!("Share host returned unexpected response: {}", truncate_chars(trimmed, 120)))?;
    if parsed.scheme() != "https" || parsed.host_str().is_none() {
        return Err(format!(
            "Share host returned non-HTTPS link: {}",
            truncate_chars(trimmed, 120)
        ));
    }
    Ok(trimmed.to_string())
}

pub fn parse_tmpfiles_response(body: &str) -> Result<String, String> {
    let val: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| format!("tmpfiles.org returned invalid JSON: {}", truncate_chars(body.trim(), 120)))?;
    let raw_url = val
        .get("data")
        .and_then(|d| d.get("url"))
        .and_then(|u| u.as_str())
        .ok_or_else(|| format!("tmpfiles.org response missing URL: {}", truncate_chars(body.trim(), 120)))?;
    let normalized = raw_url.replace("http://tmpfiles.org/", "https://tmpfiles.org/");
    validate_returned_share_url(&normalized)
}

pub fn parse_pomf_response(provider_label: &str, body: &str) -> Result<String, String> {
    let val: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| format!("{provider_label} returned invalid JSON: {}", truncate_chars(body.trim(), 120)))?;
    let raw_url = val
        .get("files")
        .and_then(|f| f.as_array())
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("url"))
        .and_then(|u| u.as_str())
        .ok_or_else(|| format!("{provider_label} response missing URL: {}", truncate_chars(body.trim(), 120)))?;
    validate_returned_share_url(raw_url)
}

fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

pub fn format_limit_label(bytes: u64) -> String {
    if bytes >= 1_000_000_000 {
        format!("{:.0} GB", bytes as f64 / 1_000_000_000.0)
    } else if bytes == 200 * 1024 * 1024 {
        "200 MiB".to_string()
    } else {
        format!("{:.0} MB", bytes as f64 / 1_000_000.0)
    }
}

pub fn calc_percent(sent: u64, total: u64) -> u8 {
    if total == 0 {
        return 0;
    }
    ((sent.min(total) as f64 / total as f64) * 100.0).round() as u8
}

#[allow(clippy::too_many_arguments)]
pub async fn upload_share_file<F>(
    file_path: &Path,
    total_bytes: u64,
    filename: &str,
    provider: ShareProvider,
    expiry_raw: &str,
    proxy_url: Option<&str>,
    job_id: &str,
    bandwidth: Option<Arc<crate::bandwidth::BandwidthManager>>,
    on_progress: F,
) -> Result<ShareUploadResult, String>
where
    F: Fn(ShareProgressEvent) + Send + Sync + 'static,
{
    if total_bytes == 0 {
        return Err("Cannot share an empty file.".to_string());
    }
    let max_bytes = provider.max_bytes();
    if total_bytes > max_bytes {
        return Err(format!(
            "File is too large for {} ({:.1} MB > {} limit).",
            provider.display_domain(),
            total_bytes as f64 / 1_000_000.0,
            format_limit_label(max_bytes)
        ));
    }
    let expiry = provider.resolve_expiry(expiry_raw)?;
    let safe_name = sanitize_share_filename(filename);
    let file = tokio::fs::File::open(file_path)
        .await
        .map_err(|e| format!("Failed opening file for sharing: {e}"))?;

    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(900))
        .user_agent(format!("ZeroQuota/{}", crate::updater::CURRENT_VERSION));
    if let Some(proxy) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(p) = reqwest::Proxy::all(proxy) {
            builder = builder.proxy(p);
        }
    }
    let client = builder.build().map_err(|e| format!("HTTP client init failed: {e}"))?;

    let cb = Arc::new(on_progress);
    let sent_counter = Arc::new(AtomicU64::new(0));
    let last_emit_ms = Arc::new(AtomicU64::new(0));
    let started = Instant::now();
    let provider_label = provider.display_domain().to_string();
    let jid = job_id.to_string();
    let fname = safe_name.clone();

    cb(ShareProgressEvent {
        job_id: jid.clone(),
        phase: "uploading".to_string(),
        sent_bytes: 0,
        total_bytes,
        percent: 0,
        speed_bps: 0,
        provider: provider_label.clone(),
        filename: fname.clone(),
    });

    let stream = futures_util::stream::unfold(
        (file, sent_counter, last_emit_ms, cb.clone(), jid.clone(), provider_label.clone(), fname.clone(), bandwidth.clone()),
        move |(mut f, sent, last_ms, cb, jid, provider_label, fname, bw)| async move {
            let mut buf = vec![0u8; 64 * 1024];
            match f.read(&mut buf).await {
                Ok(0) => None,
                Ok(n) => {
                    buf.truncate(n);
                    if let Some(ref bwm) = bw {
                        bwm.upload.consume(n).await;
                    }
                    let cur = sent.fetch_add(n as u64, Ordering::Relaxed) + n as u64;
                    let elapsed_ms = started.elapsed().as_millis() as u64;
                    let prev_ms = last_ms.load(Ordering::Relaxed);
                    if cur >= total_bytes || elapsed_ms.saturating_sub(prev_ms) >= 100 {
                        last_ms.store(elapsed_ms, Ordering::Relaxed);
                        let secs = started.elapsed().as_secs_f64().max(0.001);
                        let speed_bps = (cur as f64 / secs) as u64;
                        cb(ShareProgressEvent {
                            job_id: jid.clone(),
                            phase: "uploading".to_string(),
                            sent_bytes: cur.min(total_bytes),
                            total_bytes,
                            percent: calc_percent(cur, total_bytes),
                            speed_bps,
                            provider: provider_label.clone(),
                            filename: fname.clone(),
                        });
                    }
                    Some((
                        Ok::<axum::body::Bytes, std::io::Error>(axum::body::Bytes::from(buf)),
                        (f, sent, last_ms, cb, jid, provider_label, fname, bw),
                    ))
                }
                Err(e) => Some((Err(e), (f, sent, last_ms, cb, jid, provider_label, fname, bw))),
            }
        },
    );

    let body = reqwest::Body::wrap_stream(stream);
    let part = Part::stream_with_length(body, total_bytes).file_name(safe_name.clone());
    let (endpoint, form) = match provider {
        ShareProvider::Litterbox => (
            LITTERBOX_API_URL,
            Form::new()
                .text("reqtype", "fileupload")
                .text("time", expiry)
                .part("fileToUpload", part),
        ),
        ShareProvider::Catbox => (
            CATBOX_API_URL,
            Form::new()
                .text("reqtype", "fileupload")
                .part("fileToUpload", part),
        ),
        ShareProvider::TempSh => (TEMP_SH_API_URL, Form::new().part("file", part)),
        ShareProvider::Tmpfiles => (
            TMPFILES_API_URL,
            Form::new()
                .text("expire", tmpfiles_expire_secs(expiry))
                .part("file", part),
        ),
        ShareProvider::Uguu => (UGUU_API_URL, Form::new().part("files[]", part)),
        ShareProvider::Pomf => (POMF_API_URL, Form::new().part("files[]", part)),
        ShareProvider::Quax => (QUAX_API_URL, Form::new().part("files[]", part)),
    };

    let resp = client
        .post(endpoint)
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("Upload to {} failed: {e}", provider.display_domain()))?;
    let status = resp.status();
    let resp_body = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading response from {}: {e}", provider.display_domain()))?;
    if let Some(ref bwm) = bandwidth {
        bwm.download.record(resp_body.len());
    }
    if !status.is_success() {
        return Err(format!(
            "{} returned HTTP {}: {}",
            provider.display_domain(),
            status.as_u16(),
            truncate_chars(resp_body.trim(), 160)
        ));
    }

    let url = match provider {
        ShareProvider::Litterbox | ShareProvider::Catbox | ShareProvider::TempSh => {
            validate_returned_share_url(&resp_body)?
        }
        ShareProvider::Tmpfiles => parse_tmpfiles_response(&resp_body)?,
        ShareProvider::Uguu | ShareProvider::Pomf | ShareProvider::Quax => {
            parse_pomf_response(provider.display_domain(), &resp_body)?
        }
    };

    cb(ShareProgressEvent {
        job_id: job_id.to_string(),
        phase: "done".to_string(),
        sent_bytes: total_bytes,
        total_bytes,
        percent: 100,
        speed_bps: 0,
        provider: provider.display_domain().to_string(),
        filename: safe_name.clone(),
    });

    Ok(ShareUploadResult {
        url,
        provider: provider.display_domain().to_string(),
        provider_id: provider.as_key().to_string(),
        expiry: expiry.to_string(),
        size_bytes: total_bytes,
        filename: safe_name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_share_providers_expiry_and_parsers() {
        assert_eq!(ShareProvider::parse("litterbox").unwrap(), ShareProvider::Litterbox);
        assert_eq!(ShareProvider::parse("catbox").unwrap(), ShareProvider::Catbox);
        assert_eq!(ShareProvider::parse("temp.sh").unwrap(), ShareProvider::TempSh);
        assert_eq!(ShareProvider::parse("temp_sh").unwrap(), ShareProvider::TempSh);
        assert_eq!(ShareProvider::parse("tmpfiles").unwrap(), ShareProvider::Tmpfiles);
        assert_eq!(ShareProvider::parse("uguu").unwrap(), ShareProvider::Uguu);
        assert_eq!(ShareProvider::parse("pomf").unwrap(), ShareProvider::Pomf);
        assert_eq!(ShareProvider::parse("qu.ax").unwrap(), ShareProvider::Quax);
        assert_eq!(ShareProvider::parse("").unwrap(), ShareProvider::Litterbox);
        assert!(ShareProvider::parse("unknown-host").is_err());

        assert_eq!(ShareProvider::Litterbox.max_bytes(), 1_000_000_000);
        assert_eq!(ShareProvider::Catbox.max_bytes(), 200 * 1024 * 1024);
        assert_eq!(ShareProvider::TempSh.max_bytes(), 4_000_000_000);
        assert_eq!(ShareProvider::Tmpfiles.max_bytes(), 100_000_000);
        assert_eq!(ShareProvider::Uguu.max_bytes(), 100_000_000);
        assert_eq!(ShareProvider::Pomf.max_bytes(), 512_000_000);
        assert_eq!(ShareProvider::Quax.max_bytes(), 256_000_000);
        assert_eq!(calc_percent(50, 100), 50);
        assert_eq!(calc_percent(150, 100), 100);
        assert_eq!(calc_percent(0, 0), 0);

        assert_eq!(ShareProvider::Litterbox.resolve_expiry("").unwrap(), "24h");
        assert_eq!(ShareProvider::Litterbox.resolve_expiry("72h").unwrap(), "72h");
        assert!(ShareProvider::Litterbox.resolve_expiry("48h").is_err());

        assert_eq!(ShareProvider::Tmpfiles.resolve_expiry("").unwrap(), "1h");
        assert_eq!(ShareProvider::Tmpfiles.resolve_expiry("48h").unwrap(), "48h");
        assert_eq!(tmpfiles_expire_secs("6h"), "21600");
        assert!(ShareProvider::Tmpfiles.resolve_expiry("72h").is_err());

        assert_eq!(ShareProvider::Catbox.resolve_expiry("1h").unwrap(), "never");
        assert_eq!(ShareProvider::Pomf.resolve_expiry("1h").unwrap(), "never");
        assert_eq!(ShareProvider::Quax.resolve_expiry("1h").unwrap(), "never");
        assert_eq!(ShareProvider::TempSh.resolve_expiry("1h").unwrap(), "3d");
        assert_eq!(ShareProvider::Uguu.resolve_expiry("24h").unwrap(), "default");

        assert_eq!(
            validate_returned_share_url("  https://litter.catbox.moe/abc123.jpg\n").unwrap(),
            "https://litter.catbox.moe/abc123.jpg"
        );
        assert_eq!(
            validate_returned_share_url("https://temp.sh/abcde/photo.jpg").unwrap(),
            "https://temp.sh/abcde/photo.jpg"
        );
        assert_eq!(
            parse_tmpfiles_response(r#"{"status":"success","data":{"url":"http://tmpfiles.org/123/a.png"}}"#)
                .unwrap(),
            "https://tmpfiles.org/123/a.png"
        );
        assert_eq!(
            parse_pomf_response("uguu.se", r#"{"success":true,"files":[{"name":"a.png","url":"https://a.uguu.se/xyz.png"}]}"#)
                .unwrap(),
            "https://a.uguu.se/xyz.png"
        );
        assert_eq!(
            parse_pomf_response("pomf2.lain.la", r#"{"success":true,"files":[{"url":"https://pomf2.lain.la/f/test.png"}]}"#)
                .unwrap(),
            "https://pomf2.lain.la/f/test.png"
        );
        assert!(validate_returned_share_url("<html>error</html>").is_err());
        assert!(validate_returned_share_url("http://insecure.example/a.jpg").is_err());
        assert_eq!(sanitize_share_filename(r"C:\tmp\photo?.jpg"), "photo.jpg");
    }
}
