use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, TimeZone, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

#[derive(Debug, thiserror::Error)]
pub enum ExifError {
    #[error("ExifTool not found (install via: winget install -e --id OliverBetz.ExifTool)")]
    NotFound,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json parse error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("ExifTool execution failed: {0}")]
    Exec(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MediaMetadata {
    #[serde(rename = "SourceFile")]
    pub source_file: String,
    #[serde(rename = "FileType")]
    pub file_type: Option<String>,
    #[serde(rename = "DateTimeOriginal")]
    pub date_time_original: Option<String>,
    #[serde(rename = "CreateDate")]
    pub create_date: Option<String>,
    #[serde(rename = "MediaCreateDate")]
    pub media_create_date: Option<String>,
    #[serde(rename = "TrackCreateDate")]
    pub track_create_date: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ExifWriteItem {
    pub path: PathBuf,
    pub file_type: String,
    pub dt: DateTime<FixedOffset>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExifWriteReport {
    pub updated: usize,
    pub errors: Vec<String>,
}

fn no_window(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

pub fn detect_exiftool_path() -> Option<PathBuf> {
    // Check well-known file paths FIRST (zero process spawn on Windows)
    let mut candidates = Vec::new();
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local).join("Programs").join("ExifTool").join("ExifTool.exe"));
    }
    candidates.push(PathBuf::from(r"C:\Program Files\ExifTool\ExifTool.exe"));
    candidates.push(PathBuf::from(r"C:\Program Files (x86)\ExifTool\ExifTool.exe"));
    candidates.push(PathBuf::from("/usr/bin/exiftool"));
    candidates.push(PathBuf::from("/usr/local/bin/exiftool"));
    candidates.push(PathBuf::from("/opt/homebrew/bin/exiftool"));
    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }

    for name in ["exiftool", "exiftool.exe", "ExifTool.exe"] {
        let mut cmd = Command::new(name);
        cmd.arg("-ver");
        if let Ok(out) = no_window(&mut cmd).output() {
            if out.status.success() {
                return Some(PathBuf::from(name));
            }
        }
    }
    None
}

pub fn exiftool_version(exiftool: &Path) -> Result<String, ExifError> {
    let mut cmd = Command::new(exiftool);
    cmd.arg("-ver");
    let out = no_window(&mut cmd).output()?;
    if !out.status.success() {
        return Err(ExifError::Exec(String::from_utf8_lossy(&out.stderr).trim().to_string()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub fn has_valid_internal_date(meta: &MediaMetadata) -> bool {
    static RE_EXIF: OnceLock<Regex> = OnceLock::new();
    let re = RE_EXIF.get_or_init(|| Regex::new(r"^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})").unwrap());

    for val in [
        meta.date_time_original.as_deref(),
        meta.create_date.as_deref(),
        meta.media_create_date.as_deref(),
        meta.track_create_date.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(cap) = re.captures(val.trim()) {
            let y: i32 = cap[1].parse().unwrap_or(0);
            let m: u32 = cap[2].parse().unwrap_or(0);
            let d: u32 = cap[3].parse().unwrap_or(0);
            if (2005..=2026).contains(&y) && (1..=12).contains(&m) && (1..=31).contains(&d) {
                return true;
            }
        }
    }
    false
}

/// Parses capture date from common phone/app filenames (strict calendar check 2010..=2026).
/// Intentionally skips `received_\d+` (Facebook attachment IDs, not timestamps).
pub fn parse_filename_date(name: &str, tz_offset_hours: i32) -> Option<DateTime<FixedOffset>> {
    static RE_RECEIVED: OnceLock<Regex> = OnceLock::new();
    static RE_PXL: OnceLock<Regex> = OnceLock::new();
    static RE_DASH_DT: OnceLock<Regex> = OnceLock::new();
    static RE_COMPACT_DT: OnceLock<Regex> = OnceLock::new();
    static RE_UNIX_MS: OnceLock<Regex> = OnceLock::new();
    static RE_DATE_ONLY: OnceLock<Regex> = OnceLock::new();

    if RE_RECEIVED
        .get_or_init(|| Regex::new(r"(?i)^received_\d+").unwrap())
        .is_match(name)
    {
        return None;
    }

    let tz = FixedOffset::east_opt(tz_offset_hours * 3600)?;
    let min_dt = tz.with_ymd_and_hms(2010, 1, 1, 0, 0, 0).single()?;
    let max_dt = Utc::now().with_timezone(&tz) + chrono::Duration::days(1);

    let validate = |dt: DateTime<FixedOffset>| -> Option<DateTime<FixedOffset>> {
        if dt >= min_dt && dt <= max_dt {
            Some(dt)
        } else {
            None
        }
    };

    // 1. PXL_YYYYMMDD_HHMMSS (UTC in Pixel filenames)
    if let Some(c) = RE_PXL
        .get_or_init(|| Regex::new(r"PXL_(20[1-2]\d)([01]\d)([0-3]\d)_([0-2]\d)([0-5]\d)([0-5]\d)").unwrap())
        .captures(name)
    {
        if let Some(ndt) = build_naive_dt(&c[1], &c[2], &c[3], &c[4], &c[5], &c[6]) {
            let dt = Utc.from_utc_datetime(&ndt).with_timezone(&tz);
            if let Some(ok) = validate(dt) {
                return Some(ok);
            }
        }
    }

    // 2. YYYY-MM-DD-HH-MM-SS (Screenshot_*, Record_*, etc.)
    if let Some(c) = RE_DASH_DT
        .get_or_init(|| {
            Regex::new(r"(20[1-2]\d)[-_]([01]\d)[-_]([0-3]\d)[-_ ]([0-2]\d)[-_.:]([0-5]\d)[-_.:]([0-5]\d)")
                .unwrap()
        })
        .captures(name)
    {
        if let Some(ndt) = build_naive_dt(&c[1], &c[2], &c[3], &c[4], &c[5], &c[6]) {
            if let Some(dt) = tz.from_local_datetime(&ndt).single() {
                if let Some(ok) = validate(dt) {
                    return Some(ok);
                }
            }
        }
    }

    // 3. YYYYMMDD_HHMMSS (IMG_*, VID_*, IMG2021..., 20220209111610.png)
    if let Some(c) = RE_COMPACT_DT
        .get_or_init(|| {
            Regex::new(r"(?:^|[^0-9])(20[1-2]\d)([01]\d)([0-3]\d)[_-]?([0-2]\d)([0-5]\d)([0-5]\d)(?:[^0-9]|$)")
                .unwrap()
        })
        .captures(name)
    {
        if let Some(ndt) = build_naive_dt(&c[1], &c[2], &c[3], &c[4], &c[5], &c[6]) {
            if let Some(dt) = tz.from_local_datetime(&ndt).single() {
                if let Some(ok) = validate(dt) {
                    return Some(ok);
                }
            }
        }
    }

    // 4. Unix milliseconds (1[4-7]xxxxxxxxxxx)
    if let Some(c) = RE_UNIX_MS
        .get_or_init(|| Regex::new(r"(?:^|[^0-9])(1[4-7]\d{11})(?:[^0-9]|$)").unwrap())
        .captures(name)
    {
        if let Ok(ms) = c[1].parse::<i64>() {
            if let Some(utc) = DateTime::from_timestamp_millis(ms) {
                if let Some(ok) = validate(utc.with_timezone(&tz)) {
                    return Some(ok);
                }
            }
        }
    }

    // 5. Date-only fallback (12:00:00 local)
    if let Some(c) = RE_DATE_ONLY
        .get_or_init(|| Regex::new(r"(?:^|[^0-9])(20[1-2]\d)[-_]([01]\d)[-_]([0-3]\d)(?:[^0-9]|$)").unwrap())
        .captures(name)
    {
        if let Some(ndt) = build_naive_dt(&c[1], &c[2], &c[3], "12", "00", "00") {
            if let Some(dt) = tz.from_local_datetime(&ndt).single() {
                if let Some(ok) = validate(dt) {
                    return Some(ok);
                }
            }
        }
    }

    None
}

fn build_naive_dt(y: &str, mo: &str, d: &str, h: &str, mi: &str, s: &str) -> Option<NaiveDateTime> {
    let date = NaiveDate::from_ymd_opt(y.parse().ok()?, mo.parse().ok()?, d.parse().ok()?)?;
    date.and_hms_opt(h.parse().ok()?, mi.parse().ok()?, s.parse().ok()?)
}

pub fn scan_metadata_batch(exiftool: &Path, paths: &[PathBuf]) -> Result<HashMap<String, MediaMetadata>, ExifError> {
    if paths.is_empty() {
        return Ok(HashMap::new());
    }
    let tmp = std::env::temp_dir().join(format!("zq_scan_{}.txt", uuid::Uuid::new_v4()));
    {
        let mut f = std::fs::File::create(&tmp)?;
        for p in paths {
            writeln!(f, "{}", p.to_string_lossy())?;
        }
    }

    let mut cmd = Command::new(exiftool);
    cmd.args([
        "-json",
        "-q",
        "-q",
        "-charset",
        "filename=utf8",
        "-DateTimeOriginal",
        "-CreateDate",
        "-MediaCreateDate",
        "-TrackCreateDate",
        "-FileType",
        "-@",
    ])
    .arg(&tmp);
    let output = no_window(&mut cmd).output();
    let _ = std::fs::remove_file(&tmp);

    let out = output?;
    if !out.status.success() && out.stdout.is_empty() {
        return Err(ExifError::Exec(String::from_utf8_lossy(&out.stderr).trim().to_string()));
    }

    let list: Vec<MediaMetadata> = serde_json::from_slice(&out.stdout)?;
    let mut map = HashMap::with_capacity(list.len());
    for item in list {
        let key = normalize_path_key(&item.source_file);
        map.insert(key, item);
    }
    Ok(map)
}

pub fn normalize_path_key(p: &str) -> String {
    p.replace('\\', "/").to_lowercase()
}

fn expected_ext_for_filetype(ftype: &str) -> Option<&'static str> {
    match ftype.to_uppercase().as_str() {
        "JPEG" => Some("jpg"),
        "PNG" => Some("png"),
        "WEBP" => Some("webp"),
        "MP4" => Some("mp4"),
        "MOV" => Some("mov"),
        _ => None,
    }
}

fn ext_matches_filetype(ext: &str, ftype: &str) -> bool {
    let e = ext.to_lowercase();
    match ftype.to_uppercase().as_str() {
        "JPEG" => matches!(e.as_str(), "jpg" | "jpeg" | "jpe"),
        "PNG" => e == "png",
        "WEBP" => e == "webp",
        "MP4" => e == "mp4",
        "MOV" => e == "mov",
        _ => true,
    }
}

/// Writes EXIF/QuickTime timestamps in one fast `-stay_open True` batch.
/// Automatically handles mismatched extension/FileType (e.g. JPEG bytes saved as `.png`)
/// via temp rename -> ExifTool write -> rename back to original filename.
pub fn write_dates_batch(exiftool: &Path, items: &[ExifWriteItem]) -> Result<ExifWriteReport, ExifError> {
    if items.is_empty() {
        return Ok(ExifWriteReport {
            updated: 0,
            errors: Vec::new(),
        });
    }

    let mut renamed: Vec<(PathBuf, PathBuf)> = Vec::new();
    let argfile = std::env::temp_dir().join(format!("zq_exif_{}.txt", uuid::Uuid::new_v4()));
    let mut target_names: Vec<String> = Vec::new();

    {
        let mut af = std::fs::File::create(&argfile)?;
        for (idx, item) in items.iter().enumerate() {
            let ftype = item.file_type.to_uppercase();
            if !matches!(ftype.as_str(), "JPEG" | "PNG" | "WEBP" | "MP4" | "MOV") {
                continue;
            }
            let ext = item
                .path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("");
            let mut write_path = item.path.clone();
            if !ext_matches_filetype(ext, &ftype) {
                if let Some(real_ext) = expected_ext_for_filetype(&ftype) {
                    let tmp_path = item
                        .path
                        .with_file_name(format!("{}.__zqfix__.{}", item.path.file_name().unwrap().to_string_lossy(), real_ext));
                    std::fs::rename(&item.path, &tmp_path)?;
                    renamed.push((item.path.clone(), tmp_path.clone()));
                    write_path = tmp_path;
                }
            }

            if matches!(ftype.as_str(), "JPEG" | "PNG" | "WEBP") {
                let dt_str = item.dt.format("%Y:%m:%d %H:%M:%S").to_string();
                let off = item.dt.format("%:z").to_string();
                writeln!(af, "-overwrite_original")?;
                writeln!(af, "-m")?;
                writeln!(af, "-DateTimeOriginal={dt_str}")?;
                writeln!(af, "-CreateDate={dt_str}")?;
                writeln!(af, "-ModifyDate={dt_str}")?;
                writeln!(af, "-OffsetTimeOriginal={off}")?;
                writeln!(af, "-OffsetTimeDigitized={off}")?;
                writeln!(af, "-OffsetTime={off}")?;
                writeln!(af, "{}", write_path.to_string_lossy())?;
                writeln!(af, "-execute{idx}")?;
            } else {
                let dt_utc = item.dt.with_timezone(&Utc).format("%Y:%m:%d %H:%M:%S").to_string();
                writeln!(af, "-overwrite_original")?;
                writeln!(af, "-m")?;
                writeln!(af, "-QuickTime:CreateDate={dt_utc}")?;
                writeln!(af, "-QuickTime:ModifyDate={dt_utc}")?;
                writeln!(af, "-QuickTime:MediaCreateDate={dt_utc}")?;
                writeln!(af, "-QuickTime:TrackCreateDate={dt_utc}")?;
                writeln!(af, "{}", write_path.to_string_lossy())?;
                writeln!(af, "-execute{idx}")?;
            }
            target_names.push(item.path.to_string_lossy().to_string());
        }
        writeln!(af, "-stay_open")?;
        writeln!(af, "False")?;
    }

    if target_names.is_empty() {
        let _ = std::fs::remove_file(&argfile);
        return Ok(ExifWriteReport {
            updated: 0,
            errors: Vec::new(),
        });
    }

    let mut cmd = Command::new(exiftool);
    cmd.args(["-charset", "filename=utf8", "-stay_open", "True", "-@"])
        .arg(&argfile);
    let output = no_window(&mut cmd).output();
    let _ = std::fs::remove_file(&argfile);

    // Always restore temporarily renamed filenames
    for (orig, tmp) in renamed {
        if tmp.exists() {
            let _ = std::fs::rename(&tmp, &orig);
        }
    }

    let out = output?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);

    let updated = stdout.matches("1 image files updated").count();
    let mut errors = Vec::new();
    for line in stderr.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() && trimmed.starts_with("Error:") {
            errors.push(trimmed.to_string());
        }
    }

    // Best-effort sync filesystem mtime
    for item in items {
        let _ = set_file_mtime(&item.path, item.dt.timestamp());
    }

    Ok(ExifWriteReport { updated, errors })
}

pub fn set_file_mtime(path: &Path, unix_secs: i64) -> std::io::Result<()> {
    let dur = if unix_secs >= 0 {
        std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(unix_secs as u64)
    } else {
        std::time::SystemTime::UNIX_EPOCH
    };
    let f = std::fs::OpenOptions::new().write(true).open(path)?;
    f.set_modified(dur)
}

/// Copies EXIF/GPS/IPTC/XMP tags from `src` to `dst`, forcing `Orientation=1` and clearing
/// `ThumbnailImage` so cropped/rotated edited images never render sideways or show stale previews.
/// Falls back to `write_dates_batch` with `fallback_dt` if copying fails.
pub fn copy_exif_from_original(
    exiftool: &Path,
    src: &Path,
    dst: &Path,
    fallback_dt: Option<DateTime<FixedOffset>>,
) -> Result<(), ExifError> {
    let mut cmd = Command::new(exiftool);
    cmd.args([
        "-charset",
        "filename=utf8",
        "-overwrite_original",
        "-m",
        "-TagsFromFile",
    ])
    .arg(src)
    .args([
        "-EXIF:all",
        "-GPS:all",
        "-IPTC:all",
        "-XMP:all",
        "-Orientation=1",
        "-ThumbnailImage=",
    ])
    .arg(dst);
    let copy_ok = no_window(&mut cmd)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);

    if let Some(dt) = fallback_dt {
        if !copy_ok {
            let ext = dst
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("jpg")
                .to_uppercase();
            let file_type = match ext.as_str() {
                "JPG" | "JPEG" => "JPEG",
                "PNG" => "PNG",
                "WEBP" => "WEBP",
                _ => "JPEG",
            }
            .to_string();
            let _ = write_dates_batch(
                exiftool,
                &[ExifWriteItem {
                    path: dst.to_path_buf(),
                    file_type,
                    dt,
                }],
            );
        }
        let _ = set_file_mtime(dst, dt.timestamp());
    }
    Ok(())
}

pub fn has_valid_media_magic(path: &Path) -> std::io::Result<bool> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let meta = f.metadata()?;
    if meta.len() < 12 {
        return Ok(false);
    }
    let mut buf = [0u8; 1024];
    let n = f.read(&mut buf)?;
    if n < 8 {
        return Ok(false);
    }
    Ok(is_valid_media_header_bytes(&buf[..n]))
}

pub fn describe_media_header(path: &Path) -> String {
    use std::io::Read;
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let mut head = [0u8; 12];
    let n = std::fs::File::open(path)
        .and_then(|mut f| f.read(&mut head))
        .unwrap_or(0);
    let hex: String = head[..n].iter().map(|b| format!("{b:02x}")).collect();
    format!("size={size}, head={hex}")
}

/// Detects the actual media container/image format from file magic bytes (ignoring mismatched extensions,
/// e.g. a PNG saved with a `.jpg` filename so ExifTool temp-rename works automatically).
pub fn detect_real_file_type(path: &Path) -> Option<&'static str> {
    use std::io::Read;
    let mut f = std::fs::File::open(path).ok()?;
    let mut buf = [0u8; 32];
    let n = f.read(&mut buf).ok()?;
    detect_real_file_type_bytes(&buf[..n])
}

fn detect_real_file_type_bytes(buf: &[u8]) -> Option<&'static str> {
    let n = buf.len();
    if n < 8 {
        return None;
    }
    if buf[0] == 0xFF && buf[1] == 0xD8 && buf[2] == 0xFF {
        return Some("JPEG");
    }
    if buf.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("PNG");
    }
    if &buf[0..4] == b"RIFF" && n >= 12 {
        if &buf[8..12] == b"WEBP" {
            return Some("WEBP");
        }
        if &buf[8..12] == b"AVI " {
            return Some("AVI");
        }
    }
    if buf.starts_with(b"GIF87a") || buf.starts_with(b"GIF89a") {
        return Some("GIF");
    }
    if n >= 12 && &buf[4..8] == b"ftyp" {
        let brand = &buf[8..12];
        if brand == b"qt  " {
            return Some("MOV");
        }
        if matches!(brand, b"heic" | b"heix" | b"mif1" | b"msf1" | b"hevc" | b"hevx") {
            return Some("HEIC");
        }
        if matches!(brand, b"avif" | b"avis") {
            return Some("AVIF");
        }
        return Some("MP4");
    }
    if n >= 12
        && matches!(
            &buf[4..8],
            b"moov" | b"mdat" | b"wide" | b"free" | b"skip" | b"pnot"
        )
    {
        return Some("MOV");
    }
    if buf.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return Some("MKV");
    }
    None
}

/// Returns `true` when an ExifTool error reflects a known container writing limitation
/// (e.g. fragmented MP4 / `moof` atoms from Twitter/TikTok/DASH) rather than file corruption.
/// For these valid media files, filesystem `mtime` + Google Photos upload metadata preserve the date safely.
pub fn is_nonfatal_exif_write_limitation(err_line: &str) -> bool {
    let lower = err_line.to_ascii_lowercase();
    lower.contains("can't yet handle movie fragments")
        || (lower.contains("writing of ") && lower.contains("not yet supported"))
        || (lower.contains("can't write ") && lower.contains("files"))
}

fn is_valid_media_header_bytes(buf: &[u8]) -> bool {
    let n = buf.len();
    if n < 8 {
        return false;
    }

    // Reject obvious HTML / XML / JSON error payloads returned by upstream endpoints
    let trimmed = {
        let mut s = buf;
        if s.starts_with(&[0xEF, 0xBB, 0xBF]) {
            s = &s[3..];
        }
        while let Some((&b, rest)) = s.split_first() {
            if b.is_ascii_whitespace() {
                s = rest;
            } else {
                break;
            }
        }
        s
    };
    let prefix_lower: Vec<u8> = trimmed
        .iter()
        .take(16)
        .map(|b| b.to_ascii_lowercase())
        .collect();
    if prefix_lower.starts_with(b"<!doctype")
        || prefix_lower.starts_with(b"<html")
        || prefix_lower.starts_with(b"<head")
        || prefix_lower.starts_with(b"<body")
        || prefix_lower.starts_with(b"<?xml")
        || prefix_lower.starts_with(b"{\"error\"")
    {
        return false;
    }

    // JPEG
    if buf[0] == 0xFF && buf[1] == 0xD8 && buf[2] == 0xFF {
        return true;
    }
    // PNG
    if buf.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return true;
    }
    // GIF
    if buf.starts_with(b"GIF87a") || buf.starts_with(b"GIF89a") {
        return true;
    }
    // WebP / AVI (RIFF container)
    if &buf[0..4] == b"RIFF" && n >= 12 && (&buf[8..12] == b"WEBP" || &buf[8..12] == b"AVI ") {
        return true;
    }
    // MP4 / MOV / M4V / 3GP / HEIC / AVIF / CR3 (ISO BMFF + legacy QuickTime top-level atoms)
    if n >= 12
        && matches!(
            &buf[4..8],
            b"ftyp" | b"moov" | b"mdat" | b"wide" | b"free" | b"skip" | b"pnot"
        )
    {
        return true;
    }
    // MKV / WebM (EBML)
    if buf.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return true;
    }
    // MPEG-TS (.ts) 188-byte packets & BDAV/M2TS (.m2ts/.mts) 192-byte packets
    // Scan first 512 bytes for repeating 0x47 sync byte stride to tolerate optional ID3/leading offset
    let scan_end = n.min(512);
    for i in 0..scan_end {
        if buf[i] != 0x47 {
            continue;
        }
        // 188-byte standard TS packet stride
        if i + 376 < n && buf[i + 188] == 0x47 && buf[i + 376] == 0x47 {
            return true;
        }
        if n <= 376 && i + 188 < n && buf[i + 188] == 0x47 {
            return true;
        }
        // 192-byte BDAV / M2TS packet stride (4-byte timestamp prefix + 188-byte TS packet)
        if i + 384 < n && buf[i + 192] == 0x47 && buf[i + 384] == 0x47 {
            return true;
        }
        if n <= 384 && i + 192 < n && buf[i + 192] == 0x47 {
            return true;
        }
    }
    // MPEG-PS / MPG / VOB / MOD / raw MPEG video
    if buf.starts_with(&[0x00, 0x00, 0x01, 0xBA])
        || buf.starts_with(&[0x00, 0x00, 0x01, 0xB3])
        || buf.starts_with(&[0x00, 0x00, 0x01, 0xB0])
    {
        return true;
    }
    // Raw Annex-B H.264 / H.265 elementary stream
    if buf.starts_with(&[0x00, 0x00, 0x00, 0x01]) && buf[4] != 0x00 {
        return true;
    }
    // ASF / WMV
    if buf.starts_with(&[0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11]) {
        return true;
    }
    // FLV
    if buf.starts_with(&[b'F', b'L', b'V', 0x01]) {
        return true;
    }
    // Ogg / OGV
    if buf.starts_with(b"OggS") {
        return true;
    }
    // TIFF / DNG / CR2 / NEF / ARW / ORF / RW2 (RAW photos)
    if buf.starts_with(&[0x49, 0x49, 0x2A, 0x00])
        || buf.starts_with(&[0x4D, 0x4D, 0x00, 0x2A])
        || buf.starts_with(&[0x49, 0x49, 0x52, 0x4F])
        || buf.starts_with(&[0x49, 0x49, 0x55, 0x00])
    {
        return true;
    }
    // Fujifilm RAF
    if n >= 16 && &buf[0..16] == b"FUJIFILMCCD-RAW " {
        return true;
    }
    // BMP
    if buf[0] == b'B' && buf[1] == b'M' && n >= 14 {
        return true;
    }
    // JPEG XL (codestream or ISOBMFF box)
    if buf.starts_with(&[0xFF, 0x0A])
        || (n >= 12 && buf.starts_with(&[0x00, 0x00, 0x00, 0x0C, 0x4A, 0x58, 0x4C, 0x20]))
    {
        return true;
    }
    // JPEG 2000
    if n >= 12 && buf.starts_with(&[0x00, 0x00, 0x00, 0x0C, 0x6A, 0x50, 0x20, 0x20]) {
        return true;
    }
    // ICO / PSD
    if buf.starts_with(&[0x00, 0x00, 0x01, 0x00]) || buf.starts_with(b"8BPS") {
        return true;
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_media_magic_headers() {
        // MPEG-TS (188-byte packets)
        let mut ts = vec![0u8; 600];
        ts[0] = 0x47;
        ts[188] = 0x47;
        ts[376] = 0x47;
        assert!(is_valid_media_header_bytes(&ts));

        // M2TS / BDAV (192-byte packets with 4-byte timestamp prefix)
        let mut m2ts = vec![0u8; 600];
        m2ts[4] = 0x47;
        m2ts[196] = 0x47;
        m2ts[388] = 0x47;
        assert!(is_valid_media_header_bytes(&m2ts));

        // AVI, legacy MOV, MPEG-PS, TIFF/DNG
        assert!(is_valid_media_header_bytes(b"RIFF\x00\x00\x00\x00AVI LIST"));
        assert!(is_valid_media_header_bytes(b"\x00\x00\x00\x08wide\x00\x00\x00\x00"));
        assert!(is_valid_media_header_bytes(b"\x00\x00\x01\xBA\x44\x00\x04\x00\x04\x01\x01\x89"));
        assert!(is_valid_media_header_bytes(b"II*\x00\x08\x00\x00\x00\x00\x00\x00\x00"));

        // Reject HTML/JSON error pages
        assert!(!is_valid_media_header_bytes(b"<!DOCTYPE html><html><body>404</body></html>"));
        assert!(!is_valid_media_header_bytes(b"  <html><head></head></html>"));
        assert!(!is_valid_media_header_bytes(b"{\"error\":\"not found\"}"));

        // Real file type detection (e.g. PNG bytes in a .jpg filename, MOV vs MP4)
        assert_eq!(
            detect_real_file_type_bytes(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0]),
            Some("PNG")
        );
        assert_eq!(
            detect_real_file_type_bytes(b"\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00"),
            Some("MOV")
        );
        assert_eq!(
            detect_real_file_type_bytes(b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00"),
            Some("MP4")
        );
        assert!(is_nonfatal_exif_write_limitation(
            "Error: Can't yet handle movie fragments when writing - foo.mp4"
        ));
        assert!(!is_nonfatal_exif_write_limitation(
            "Error: File is truncated - foo.jpg"
        ));
    }

    #[test]
    fn test_parse_filename_dates() {
        let dt = parse_filename_date("Screenshot_2021-05-30-23-03-43-90.jpg", 7).unwrap();
        assert_eq!(dt.format("%Y:%m:%d %H:%M:%S").to_string(), "2021:05:30 23:03:43");

        let dt = parse_filename_date("IMG_UPLOAD_20240823_163929.jpg", 7).unwrap();
        assert_eq!(dt.format("%Y:%m:%d %H:%M:%S").to_string(), "2024:08:23 16:39:29");

        let dt = parse_filename_date("FB_IMG_1725005121462.jpg", 7).unwrap();
        assert_eq!(dt.format("%Y:%m:%d %H:%M:%S").to_string(), "2024:08:30 15:05:21");

        let dt = parse_filename_date("PXL_20231024_065514867.mp4", 7).unwrap();
        assert_eq!(dt.format("%Y:%m:%d %H:%M:%S").to_string(), "2023:10:24 13:55:14");

        // Facebook attachment IDs must be ignored
        assert!(parse_filename_date("received_478773220051407.jpeg", 7).is_none());
        // Non-date names must return None
        assert!(parse_filename_date("1134204.png", 7).is_none());
    }
}
