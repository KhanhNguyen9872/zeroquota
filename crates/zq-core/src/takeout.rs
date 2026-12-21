use chrono::{DateTime, FixedOffset, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

use crate::db::{Database, TakeoutRunRecord};
use crate::dedup::sha1_file_hex;
use crate::exif::{self, ExifWriteItem};
use crate::uploader::{UploadEngine, UploadOptions};

#[derive(Debug, thiserror::Error)]
pub enum TakeoutError {
    #[error("io error: {0}")]
    Io(#[from] io::Error),
    #[error("zip error: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("exif error: {0}")]
    Exif(#[from] exif::ExifError),
    #[error("db error: {0}")]
    Db(#[from] crate::db::DbError),
    #[error("upload error: {0}")]
    Upload(#[from] crate::uploader::UploadError),
    #[error("invalid source path: {0}")]
    InvalidSource(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TakeoutReport {
    pub run_id: String,
    pub total_media: usize,
    pub mp_sidecars_skipped: usize,
    pub intra_archive_dupes: usize,
    pub cross_db_dupes: usize,
    pub staged_count: usize,
    pub kept_original_exif: usize,
    pub exif_injected_from_json: usize,
    pub exif_injected_from_filename: usize,
    pub exif_errors: usize,
    pub uploaded: usize,
    pub skipped_cloud: usize,
    pub failed: usize,
    pub staging_dir: String,
}

#[derive(Debug, Deserialize)]
struct TakeoutJsonMeta {
    title: Option<String>,
    #[serde(rename = "photoTakenTime")]
    photo_taken_time: Option<TakeoutTimestamp>,
}

#[derive(Debug, Deserialize)]
struct TakeoutTimestamp {
    timestamp: Option<String>,
}

fn find_json_date(
    dir: &Path,
    filename: &str,
    title_index: &HashMap<String, DateTime<FixedOffset>>,
    json_names: &[String],
    tz: FixedOffset,
) -> Option<DateTime<FixedOffset>> {
    let exact = dir.join(format!("{filename}.supplemental-metadata.json"));
    if exact.is_file() {
        if let Some(dt) = read_json_ts(&exact, tz) {
            return Some(dt);
        }
    }
    if let Some(dt) = title_index.get(&filename.to_lowercase()) {
        return Some(*dt);
    }
    let prefix = format!("{filename}.").to_lowercase();
    for jn in json_names {
        if jn.to_lowercase().starts_with(&prefix) {
            if let Some(dt) = read_json_ts(&dir.join(jn), tz) {
                return Some(dt);
            }
        }
    }
    None
}

fn read_json_ts(path: &Path, tz: FixedOffset) -> Option<DateTime<FixedOffset>> {
    let raw = std::fs::read_to_string(path).ok()?;
    let meta: TakeoutJsonMeta = serde_json::from_str(&raw).ok()?;
    let ts_str = meta.photo_taken_time?.timestamp?;
    let secs: i64 = ts_str.parse().ok()?;
    let utc = DateTime::from_timestamp(secs, 0)?;
    Some(utc.with_timezone(&tz))
}

fn build_dir_json_index(dir: &Path, tz: FixedOffset) -> (HashMap<String, DateTime<FixedOffset>>, Vec<String>) {
    let mut title_map = HashMap::new();
    let mut json_names = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() && path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("json")) {
                let name = entry.file_name().to_string_lossy().to_string();
                if let Ok(raw) = std::fs::read_to_string(&path) {
                    if let Ok(meta) = serde_json::from_str::<TakeoutJsonMeta>(&raw) {
                        if let (Some(title), Some(ptt)) = (meta.title, meta.photo_taken_time) {
                            if let Some(ts_str) = ptt.timestamp {
                                if let Ok(secs) = ts_str.parse::<i64>() {
                                    if let Some(utc) = DateTime::from_timestamp(secs, 0) {
                                        title_map.insert(title.to_lowercase(), utc.with_timezone(&tz));
                                    }
                                }
                            }
                        }
                    }
                }
                json_names.push(name);
            }
        }
    }
    (title_map, json_names)
}

fn extract_zip_to(zip_path: &Path, dest: &Path) -> Result<(), TakeoutError> {
    if dest.exists() {
        std::fs::remove_dir_all(dest)?;
    }
    std::fs::create_dir_all(dest)?;
    let file = std::fs::File::open(zip_path)?;
    let mut archive = zip::ZipArchive::new(file)?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        if entry.is_symlink() {
            continue;
        }
        let Some(rel) = entry.enclosed_name() else {
            continue;
        };
        let out_path = dest.join(rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path)?;
        } else {
            if let Some(parent) = out_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut out_file = std::fs::File::create(&out_path)?;
            io::copy(&mut entry, &mut out_file)?;
            out_file.flush()?;
        }
    }
    Ok(())
}

/// Smart Takeout Importer:
/// - Accepts either a `takeout-*.zip` archive or an already-extracted directory.
/// - Skips Motion Photo `.MP` sidecars ONLY when a paired `.MP.jpg` exists in the same folder.
/// - Deduplicates by raw SHA-1 against both the current batch and SQLite `sha1_index`.
/// - Leaves bytes untouched on files that ALREADY have valid internal EXIF/QuickTime dates
///   so Google Photos cloud SHA-1 deduplication continues to work.
/// - Injects EXIF/QuickTime dates from Takeout `.json` (fallback filename parser) ONLY into
///   files missing valid internal dates.
type DirMetadataCache = HashMap<PathBuf, (HashMap<String, DateTime<FixedOffset>>, Vec<String>)>;

#[allow(clippy::too_many_arguments)]
pub async fn run_smart_takeout_import(
    db: &Database,
    uploader: &dyn UploadEngine,
    exiftool_path: Option<&Path>,
    staging_root: &Path,
    source_path: &Path,
    account_email: &str,
    tz_offset_hours: i32,
    upload_opts: &UploadOptions,
    dry_run: bool,
) -> Result<TakeoutReport, TakeoutError> {
    let run_id = uuid::Uuid::new_v4().to_string();
    let tz = FixedOffset::east_opt(tz_offset_hours * 3600)
        .unwrap_or_else(|| FixedOffset::east_opt(7 * 3600).unwrap());

    let extract_dir = staging_root.join(format!("extract_{run_id}"));
    let ready_dir = staging_root.join(format!("ready_{run_id}"));
    std::fs::create_dir_all(&ready_dir)?;

    let scan_root = if source_path.is_file()
        && source_path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("zip"))
    {
        extract_zip_to(source_path, &extract_dir)?;
        let gp = extract_dir.join("Takeout").join("Google Photos");
        if gp.is_dir() { gp } else { extract_dir.clone() }
    } else if source_path.is_dir() {
        source_path.to_path_buf()
    } else {
        return Err(TakeoutError::InvalidSource(source_path.to_string_lossy().to_string()));
    };

    let mut mp_sidecars_skipped = 0usize;
    let mut real_media: Vec<PathBuf> = Vec::new();

    for entry in WalkDir::new(&scan_root).into_iter().filter_map(|e| e.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path().to_path_buf();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();
        if ext == "json" {
            continue;
        }
        if ext == "mp" {
            let paired = path.with_file_name(format!(
                "{}.jpg",
                path.file_name().unwrap().to_string_lossy()
            ));
            if paired.is_file() {
                mp_sidecars_skipped += 1;
                continue;
            }
        }
        real_media.push(path);
    }

    let total_media = real_media.len();

    // Scan internal EXIF/QuickTime metadata when ExifTool is available
    let meta_map = match exiftool_path {
        Some(et) if et.is_file() || et.to_string_lossy().contains("exiftool") => {
            exif::scan_metadata_batch(et, &real_media).unwrap_or_default()
        }
        _ => HashMap::new(),
    };

    let mut dir_cache: DirMetadataCache = HashMap::new();
    let mut seen_hashes: HashSet<String> = HashSet::new();
    let mut intra_archive_dupes = 0usize;
    let mut cross_db_dupes = 0usize;
    let mut kept_original_exif = 0usize;
    let mut exif_injected_from_json = 0usize;
    let mut exif_injected_from_filename = 0usize;
    let mut exif_targets: Vec<ExifWriteItem> = Vec::new();
    let mut staged_hashes: Vec<(String, String)> = Vec::new();

    for src in &real_media {
        let sha1 = sha1_file_hex(src)?;
        if !seen_hashes.insert(sha1.clone()) {
            intra_archive_dupes += 1;
            continue;
        }
        if db.has_sha1_for_account(account_email, &sha1)? {
            cross_db_dupes += 1;
            continue;
        }

        let rel = src.strip_prefix(&scan_root).unwrap_or(src);
        let dest = ready_dir.join(rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(src, &dest)?;

        let parent_dir = src.parent().unwrap_or(&scan_root).to_path_buf();
        let file_name = src
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        let (title_map, json_names) = dir_cache
            .entry(parent_dir.clone())
            .or_insert_with(|| build_dir_json_index(&parent_dir, tz));
        let json_dt = find_json_date(&parent_dir, &file_name, title_map, json_names, tz);

        let key = exif::normalize_path_key(&src.to_string_lossy());
        let meta = meta_map.get(&key);
        let already_valid = meta.is_some_and(exif::has_valid_internal_date);

        if already_valid {
            // Preserve exact original bytes so Google Photos cloud SHA-1 dedup stays intact
            kept_original_exif += 1;
            if let Some(dt) = json_dt {
                let _ = exif::set_file_mtime(&dest, dt.timestamp());
            }
        } else {
            let (chosen_dt, from_json) = if let Some(dt) = json_dt {
                (Some(dt), true)
            } else {
                (exif::parse_filename_date(&file_name, tz_offset_hours), false)
            };

            if let Some(dt) = chosen_dt {
                let ftype = meta
                    .and_then(|m| m.file_type.clone())
                    .unwrap_or_else(|| {
                        src.extension()
                            .and_then(|e| e.to_str())
                            .unwrap_or("JPEG")
                            .to_uppercase()
                    });
                if let Some(et) = exiftool_path {
                    if et.is_file() || et.to_string_lossy().to_lowercase().contains("exiftool") {
                        exif_targets.push(ExifWriteItem {
                            path: dest.clone(),
                            file_type: ftype,
                            dt,
                        });
                        if from_json {
                            exif_injected_from_json += 1;
                        } else {
                            exif_injected_from_filename += 1;
                        }
                    }
                }
                let _ = exif::set_file_mtime(&dest, dt.timestamp());
            }
        }

        staged_hashes.push((sha1, file_name));
    }

    let mut exif_errors = 0usize;
    if !exif_targets.is_empty() {
        if let Some(et) = exiftool_path {
            let rep = exif::write_dates_batch(et, &exif_targets)?;
            exif_errors = rep.errors.len();
        }
    }

    let staged_count = staged_hashes.len();
    let (mut uploaded, mut skipped_cloud, mut failed) = (0usize, 0usize, 0usize);

    if !dry_run && staged_count > 0 {
        let mut opts = upload_opts.clone();
        opts.recursive = true;
        opts.account = Some(account_email.to_string());
        let summary = uploader.upload_paths(std::slice::from_ref(&ready_dir), &opts).await?;
        uploaded = summary.succeeded;
        skipped_cloud = summary.skipped;
        failed = summary.failed;

        for (sha1, fname) in &staged_hashes {
            let _ = db.insert_sha1(sha1, account_email, None, fname, "takeout");
        }
    }

    let rec = TakeoutRunRecord {
        id: run_id.clone(),
        account_email: account_email.to_string(),
        source_path: source_path.to_string_lossy().to_string(),
        status: if dry_run {
            "analyzed".to_string()
        } else if failed == 0 {
            "completed".to_string()
        } else {
            "completed_with_errors".to_string()
        },
        total_media: total_media as i64,
        mp_skipped: mp_sidecars_skipped as i64,
        dupes_skipped: (intra_archive_dupes + cross_db_dupes) as i64,
        kept_original_exif: kept_original_exif as i64,
        exif_injected: (exif_injected_from_json + exif_injected_from_filename) as i64,
        uploaded: uploaded as i64,
        failed: failed as i64,
        created_at: Utc::now().timestamp_millis(),
    };
    db.record_takeout_run(&rec)?;

    Ok(TakeoutReport {
        run_id,
        total_media,
        mp_sidecars_skipped,
        intra_archive_dupes,
        cross_db_dupes,
        staged_count,
        kept_original_exif,
        exif_injected_from_json,
        exif_injected_from_filename,
        exif_errors,
        uploaded,
        skipped_cloud,
        failed,
        staging_dir: ready_dir.to_string_lossy().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::uploader::MockUploadEngine;

    #[tokio::test]
    async fn test_takeout_dedup_and_mp_skip() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("takeout_dir");
        let yr = src.join("Ảnh từ năm 2024");
        std::fs::create_dir_all(&yr).unwrap();

        // Real image + duplicate inside same folder + paired .MP sidecar + JSON
        std::fs::write(yr.join("PXL_20240101_000000.MP.jpg"), b"JPEG_DATA_1").unwrap();
        std::fs::write(yr.join("PXL_20240101_000000.MP"), b"MOTION_VIDEO_BYTES").unwrap();
        std::fs::write(yr.join("duplicate_copy.jpg"), b"JPEG_DATA_1").unwrap();
        std::fs::write(yr.join("unique_photo.jpg"), b"JPEG_DATA_2").unwrap();
        std::fs::write(
            yr.join("unique_photo.jpg.supplemental-metadata.json"),
            r#"{"title":"unique_photo.jpg","photoTakenTime":{"timestamp":"1704067200"}}"#,
        )
        .unwrap();

        let db = Database::open_in_memory().unwrap();
        let uploader = MockUploadEngine;
        let report = run_smart_takeout_import(
            &db,
            &uploader,
            None,
            &tmp.path().join("staging"),
            &src,
            "user@gmail.com",
            7,
            &UploadOptions::default(),
            false,
        )
        .await
        .unwrap();

        assert_eq!(report.total_media, 3);
        assert_eq!(report.mp_sidecars_skipped, 1);
        assert_eq!(report.intra_archive_dupes, 1);
        assert_eq!(report.staged_count, 2);
        assert_eq!(report.failed, 0);
    }
}
