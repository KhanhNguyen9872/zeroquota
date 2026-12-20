//! Structured error log capture and 1-click pre-filled GitHub Issue URL generation.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

pub const REPO_URL: &str = "https://github.com/KhanhNguyen9872/zeroquota";
pub const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ISSUE_URL_LEN: usize = 6200;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub app_version: String,
    pub os: String,
    pub arch: String,
    pub timestamp_utc: String,
    pub log_path: String,
    pub repo_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorReportResult {
    pub log_path: String,
    pub issue_url: String,
    pub markdown_report: String,
    pub device_info: DeviceInfo,
}

fn error_log_path(logs_dir: &Path) -> PathBuf {
    logs_dir.join("errors.log")
}

/// Appends a structured timestamped error record to `<logs_dir>/errors.log`, rotating to
/// `errors.log.1` when the active log exceeds `MAX_LOG_BYTES`.
pub fn append_error_log(
    logs_dir: &Path,
    source: &str,
    message: &str,
    stack: Option<&str>,
    context: Option<&str>,
) -> Result<PathBuf, std::io::Error> {
    fs::create_dir_all(logs_dir)?;
    let path = error_log_path(logs_dir);

    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > MAX_LOG_BYTES {
            let backup = logs_dir.join("errors.log.1");
            let _ = fs::remove_file(&backup);
            let _ = fs::rename(&path, &backup);
        }
    }

    let ts = Utc::now().to_rfc3339();
    let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
    writeln!(file, "=== [{ts}] source={source} ===")?;
    writeln!(file, "version={} os={} arch={}", env!("CARGO_PKG_VERSION"), std::env::consts::OS, std::env::consts::ARCH)?;
    if let Some(ctx) = context.map(str::trim).filter(|s| !s.is_empty()) {
        writeln!(file, "context: {ctx}")?;
    }
    writeln!(file, "message: {}", message.trim())?;
    if let Some(st) = stack.map(str::trim).filter(|s| !s.is_empty()) {
        writeln!(file, "stack:\n{st}")?;
    }
    writeln!(file)?;
    file.flush()?;
    Ok(path)
}

/// Reads the trailing `max_chars` characters of `<logs_dir>/errors.log` safely on UTF-8 boundaries.
pub fn read_recent_error_log(logs_dir: &Path, max_chars: usize) -> String {
    let path = error_log_path(logs_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return String::new();
    };
    let total_chars = raw.chars().count();
    if total_chars <= max_chars {
        return raw.trim().to_string();
    }
    let skip = total_chars.saturating_sub(max_chars);
    let byte_idx = raw
        .char_indices()
        .nth(skip)
        .map(|(i, _)| i)
        .unwrap_or(0);
    format!("...{}\n", raw[byte_idx..].trim())
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let cut: String = s.chars().take(max_chars).collect();
    format!("{cut}\n...(truncated)")
}

fn build_issue_url(title: &str, full_body: &str) -> String {
    let enc_title = urlencoding::encode(title);
    let base = format!("{REPO_URL}/issues/new?labels=bug&title={enc_title}&body=");
    let budget = MAX_ISSUE_URL_LEN.saturating_sub(base.len());
    if budget == 0 {
        return format!("{REPO_URL}/issues/new?labels=bug&title={enc_title}");
    }

    let mut body_chars = full_body.chars().count().min(3200);
    loop {
        let candidate = if body_chars < full_body.chars().count() {
            truncate_chars(full_body, body_chars)
        } else {
            full_body.to_string()
        };
        let encoded_body = urlencoding::encode(&candidate);
        if encoded_body.len() <= budget || body_chars <= 120 {
            return format!("{base}{encoded_body}");
        }
        body_chars = (body_chars * 3) / 4;
    }
}

/// Logs an error to disk and returns a pre-filled GitHub Issue URL + full markdown report.
pub fn build_error_report(
    logs_dir: &Path,
    source: &str,
    title_summary: &str,
    message: &str,
    stack: Option<&str>,
    context: Option<&str>,
    client_meta: Option<&str>,
) -> ErrorReportResult {
    let log_path = append_error_log(logs_dir, source, message, stack, context)
        .unwrap_or_else(|_| error_log_path(logs_dir));
    let log_path_str = log_path.to_string_lossy().to_string();
    let timestamp_utc = Utc::now().to_rfc3339();
    let app_version = env!("CARGO_PKG_VERSION").to_string();
    let os = std::env::consts::OS.to_string();
    let arch = std::env::consts::ARCH.to_string();

    let clean_summary = title_summary
        .lines()
        .next()
        .unwrap_or("Unexpected error")
        .trim();
    let short_title = format!(
        "[Bug] {}",
        if clean_summary.chars().count() > 80 {
            format!("{}...", clean_summary.chars().take(77).collect::<String>())
        } else if clean_summary.is_empty() {
            "Unexpected error".to_string()
        } else {
            clean_summary.to_string()
        }
    );

    let recent_log = read_recent_error_log(logs_dir, 1800);
    let mut md = String::new();
    md.push_str("### Summary\n");
    md.push_str(&format!("{}\n\n", message.trim()));
    md.push_str("### Environment\n");
    md.push_str(&format!("- **App Version**: `v{app_version}`\n"));
    md.push_str(&format!("- **OS / Arch**: `{os} / {arch}`\n"));
    md.push_str(&format!("- **Source**: `{source}`\n"));
    md.push_str(&format!("- **Timestamp (UTC)**: `{timestamp_utc}`\n"));
    if let Some(meta) = client_meta.map(str::trim).filter(|s| !s.is_empty()) {
        md.push_str(&format!("- **Client**: {meta}\n"));
    }
    md.push_str(&format!("- **Log File**: `{log_path_str}`\n\n"));

    if let Some(ctx) = context.map(str::trim).filter(|s| !s.is_empty()) {
        md.push_str("### Context\n```text\n");
        md.push_str(&truncate_chars(ctx, 800));
        md.push_str("\n```\n\n");
    }

    if let Some(st) = stack.map(str::trim).filter(|s| !s.is_empty()) {
        md.push_str("### Stack Trace\n```text\n");
        md.push_str(&truncate_chars(st, 1600));
        md.push_str("\n```\n\n");
    }

    if !recent_log.is_empty() {
        md.push_str("### Recent Error Log Tail\n```text\n");
        md.push_str(&recent_log);
        md.push_str("\n```\n\n");
    }

    md.push_str("### Steps to Reproduce\n1. \n2. \n\n");
    md.push_str("> Optional: drag-and-drop `errors.log` from the path above if more context is needed.\n");

    let issue_url = build_issue_url(&short_title, &md);

    ErrorReportResult {
        log_path: log_path_str.clone(),
        issue_url,
        markdown_report: md,
        device_info: DeviceInfo {
            app_version,
            os,
            arch,
            timestamp_utc,
            log_path: log_path_str,
            repo_url: REPO_URL.to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_append_read_and_issue_url_bounds() {
        let tmp = tempfile::tempdir().unwrap();
        let big_stack = "Error line\n".repeat(1200);
        let rep = build_error_report(
            tmp.path(),
            "react:render",
            "TypeError: cannot read x",
            "TypeError: cannot read properties of undefined (reading 'x')",
            Some(&big_stack),
            Some("PhotosPage"),
            Some("Desktop / Windows WebView2"),
        );

        assert!(Path::new(&rep.log_path).is_file());
        let tail = read_recent_error_log(tmp.path(), 500);
        assert!(!tail.is_empty());
        assert!(tail.chars().count() <= 510);

        assert!(rep.issue_url.starts_with("https://github.com/KhanhNguyen9872/zeroquota/issues/new?labels=bug&title="));
        assert!(rep.issue_url.len() <= MAX_ISSUE_URL_LEN);
        assert!(rep.markdown_report.contains("App Version"));
        assert!(rep.markdown_report.contains("TypeError"));
        assert!(rep.markdown_report.contains("PhotosPage"));
    }
}
