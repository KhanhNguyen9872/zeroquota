use chrono::{DateTime, FixedOffset, Utc};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use walkdir::WalkDir;

use crate::config::{OPTIMAL_UPLOAD_BATCH_BYTES, OPTIMAL_UPLOAD_BATCH_ITEMS};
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TakeoutProgressEvent {
    pub run_id: String,
    pub phase: String, // "indexing" | "scanning" | "staging" | "exif" | "uploading" | "done"
    pub processed: usize,
    pub total: usize,
    pub percent: u8,
    pub message: String,
}

pub type TakeoutProgressCallback = Arc<dyn Fn(TakeoutProgressEvent) + Send + Sync>;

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

fn is_takeout_media_path(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "jpg"
            | "jpeg"
            | "png"
            | "webp"
            | "gif"
            | "heic"
            | "heif"
            | "bmp"
            | "tif"
            | "tiff"
            | "avif"
            | "jxl"
            | "dng"
            | "raw"
            | "cr2"
            | "cr3"
            | "nef"
            | "arw"
            | "orf"
            | "rw2"
            | "mp4"
            | "mov"
            | "m4v"
            | "mkv"
            | "webm"
            | "avi"
            | "3gp"
            | "3g2"
            | "mts"
            | "m2ts"
            | "ts"
            | "mpg"
            | "mpeg"
            | "wmv"
            | "flv"
            | "mp"
    )
}

/// Splits a trailing Google Takeout duplicate counter like `010(1).jpg` into `("010.jpg", "(1)")`.
/// Note: files with a space like `20250905_061351 (1).jpg` usually keep their own exact JSON
/// (`20250905_061351 (1).jpg.supplemental-metadata.json`), so exact match is always tried first.
fn split_numbered_duplicate(filename: &str) -> Option<(String, String)> {
    let dot = filename.rfind('.')?;
    let stem = &filename[..dot];
    let ext = &filename[dot..]; // includes '.'
    let open = stem.rfind('(')?;
    if !stem.ends_with(')') || open == 0 {
        return None;
    }
    let digits = &stem[open + 1..stem.len() - 1];
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let base_stem = &stem[..open];
    let suffix = &stem[open..]; // e.g. "(1)"
    Some((format!("{base_stem}{ext}"), suffix.to_string()))
}

/// Strips `-edited` / `-EFFECTS` suffixes when matching edited copies to their original JSON.
fn strip_edited_suffix(filename: &str) -> Option<String> {
    let dot = filename.rfind('.')?;
    let stem = &filename[..dot];
    let ext = &filename[dot..];
    let low = stem.to_ascii_lowercase();
    for tag in ["-edited", "-effects", "-smile", "-mix", "-collage"] {
        if low.ends_with(tag) && stem.len() > tag.len() {
            return Some(format!("{}{}", &stem[..stem.len() - tag.len()], ext));
        }
    }
    None
}

fn parse_json_bytes_meta(raw: &[u8], tz: FixedOffset) -> Option<(Option<String>, DateTime<FixedOffset>)> {
    let meta: TakeoutJsonMeta = serde_json::from_slice(raw).ok()?;
    let ts_str = meta.photo_taken_time?.timestamp?;
    let secs: i64 = ts_str.parse().ok()?;
    let utc = DateTime::from_timestamp(secs, 0)?;
    Some((meta.title, utc.with_timezone(&tz)))
}

#[derive(Default)]
struct DirJsonIndex {
    /// lowercased JSON filename -> parsed taken timestamp
    by_json_name: HashMap<String, DateTime<FixedOffset>>,
    /// lowercased `meta.title` -> parsed taken timestamp (non-numbered JSONs preferred)
    by_title: HashMap<String, DateTime<FixedOffset>>,
}

impl DirJsonIndex {
    fn insert(&mut self, json_filename: &str, raw: &[u8], tz: FixedOffset) {
        let Some((title_opt, dt)) = parse_json_bytes_meta(raw, tz) else {
            return;
        };
        let low_name = json_filename.to_lowercase();
        let is_numbered_json = low_name.ends_with(").json")
            && low_name
                .rfind('(')
                .is_some_and(|idx| {
                    let mid = &low_name[idx + 1..low_name.len() - 6];
                    !mid.is_empty() && mid.bytes().all(|b| b.is_ascii_digit())
                });
        self.by_json_name.insert(low_name, dt);
        if let Some(title) = title_opt {
            let key = title.to_lowercase();
            // Do not let numbered duplicate JSONs (e.g. `010.jpg.supplemental-metadata(1).json`)
            // overwrite the primary file's `title` entry (`010.jpg`).
            if !is_numbered_json || !self.by_title.contains_key(&key) {
                self.by_title.insert(key, dt);
            }
        }
    }

    fn find_date(&self, filename: &str) -> Option<DateTime<FixedOffset>> {
        let low = filename.to_lowercase();

        // 1. Exact standard Takeout JSON names
        for candidate in [
            format!("{low}.supplemental-metadata.json"),
            format!("{low}.supplemental-metadat.json"),
            format!("{low}.supplemental-meta.json"),
            format!("{low}.suppl.json"),
            format!("{low}.json"),
        ] {
            if let Some(&dt) = self.by_json_name.get(&candidate) {
                return Some(dt);
            }
        }

        // 2. Numbered duplicate pattern: `010(1).jpg` -> `010.jpg.supplemental-metadata(1).json`
        if let Some((base_name, suffix)) = split_numbered_duplicate(&low) {
            let suffix_tail = format!("{suffix}.json");
            for candidate in [
                format!("{base_name}.supplemental-metadata{suffix}.json"),
                format!("{base_name}.supplemental-metadat{suffix}.json"),
                format!("{base_name}.supplemental-meta{suffix}.json"),
                format!("{base_name}.suppl{suffix}.json"),
                format!("{base_name}{suffix}.json"),
            ] {
                if let Some(&dt) = self.by_json_name.get(&candidate) {
                    return Some(dt);
                }
            }
            // Truncated numbered JSON fallback
            let base_prefix = format!("{base_name}.");
            for (jn, &dt) in &self.by_json_name {
                if jn.starts_with(&base_prefix) && jn.ends_with(&suffix_tail) {
                    return Some(dt);
                }
            }
        }

        // 3. Exact `title` match from JSON (safe because numbered duplicates don't overwrite base)
        if let Some(&dt) = self.by_title.get(&low) {
            return Some(dt);
        }

        // 4. Truncated prefix match (Google Takeout caps prefix at ~46 chars before `.supplemental-...`)
        let prefix = format!("{low}.");
        for (jn, &dt) in &self.by_json_name {
            if jn.starts_with(&prefix) && !jn.ends_with(").json") {
                return Some(dt);
            }
        }
        if low.chars().count() >= 46 {
            let trunc46: String = low.chars().take(46).collect();
            for (jn, &dt) in &self.by_json_name {
                if jn.starts_with(&trunc46) && jn.ends_with(".json") {
                    return Some(dt);
                }
            }
        }

        // 5. Edited copy fallback (`IMG_1234-edited.jpg` -> `IMG_1234.jpg`)
        if let Some(orig) = strip_edited_suffix(&low) {
            return self.find_date(&orig);
        }

        None
    }
}

fn build_dir_json_index_from_fs(dir: &Path, tz: FixedOffset) -> DirJsonIndex {
    let mut idx = DirJsonIndex::default();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file()
                && path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("json"))
            {
                let name = entry.file_name().to_string_lossy().to_string();
                if let Ok(raw) = std::fs::read(&path) {
                    idx.insert(&name, &raw, tz);
                }
            }
        }
    }
    idx
}

struct ZipMediaEntry {
    zip_index: usize,
    rel_path: PathBuf,
    dir_key: String,
    filename: String,
    size_bytes: u64,
    crc32: u32,
}

fn split_zip_dir_and_name(rel: &Path) -> (String, String) {
    let dir = rel
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    let name = rel
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    (dir, name)
}

fn strip_takeout_root(rel: &Path) -> PathBuf {
    let comps: Vec<_> = rel.components().collect();
    if comps.len() >= 3 {
        let c0 = comps[0].as_os_str().to_string_lossy();
        let c1 = comps[1].as_os_str().to_string_lossy();
        if c0.eq_ignore_ascii_case("Takeout") && c1.eq_ignore_ascii_case("Google Photos") {
            return comps[2..].iter().collect();
        }
    }
    rel.to_path_buf()
}

type ZipIndexTuple = (Vec<ZipMediaEntry>, HashMap<String, DirJsonIndex>, usize);

struct ExtractedZipBatchItem {
    dest: PathBuf,
    sha1: String,
    dir_key: String,
    filename: String,
    in_db: bool,
}

fn index_zip_archive(
    zip_path: &Path,
    tz: FixedOffset,
) -> Result<ZipIndexTuple, TakeoutError> {
    let file = std::fs::File::open(zip_path)?;
    let mut archive = zip::ZipArchive::new(file)?;
    let mut json_indices: HashMap<String, DirJsonIndex> = HashMap::new();
    let mut raw_media: Vec<ZipMediaEntry> = Vec::new();
    let mut all_lower_paths: HashSet<String> = HashSet::new();

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        if entry.is_dir() || entry.is_symlink() {
            continue;
        }
        let Some(rel_raw) = entry.enclosed_name() else {
            continue;
        };
        let rel = strip_takeout_root(&rel_raw);
        let (dir_key, filename) = split_zip_dir_and_name(&rel);
        if filename.is_empty() || filename.starts_with("._") {
            continue;
        }
        let ext_low = rel
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        if ext_low == "json" {
            // Read small JSON sidecar directly from ZIP in memory (zero disk writes)
            if entry.size() <= 2 * 1024 * 1024 {
                let mut buf = Vec::with_capacity(entry.size() as usize);
                if entry.read_to_end(&mut buf).is_ok() {
                    json_indices
                        .entry(dir_key)
                        .or_default()
                        .insert(&filename, &buf, tz);
                }
            }
            continue;
        }

        if !is_takeout_media_path(&rel) {
            continue;
        }

        all_lower_paths.insert(format!("{}/{}", dir_key.to_lowercase(), filename.to_lowercase()));
        raw_media.push(ZipMediaEntry {
            zip_index: i,
            rel_path: rel,
            dir_key,
            filename,
            size_bytes: entry.size(),
            crc32: entry.crc32(),
        });
    }

    let mut mp_sidecars_skipped = 0usize;
    let mut filtered_media = Vec::with_capacity(raw_media.len());
    for item in raw_media {
        if item
            .rel_path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("mp"))
        {
            let paired_key = format!(
                "{}/{}.jpg",
                item.dir_key.to_lowercase(),
                item.filename.to_lowercase()
            );
            if all_lower_paths.contains(&paired_key) {
                mp_sidecars_skipped += 1;
                continue;
            }
        }
        filtered_media.push(item);
    }

    Ok((filtered_media, json_indices, mp_sidecars_skipped))
}

/// Extracts a single ZIP entry to `dest` while computing its SHA-1 in one streaming pass
/// (256 KiB buffered I/O, zero second-pass read).
fn extract_zip_entry_and_sha1(
    archive: &mut zip::ZipArchive<std::fs::File>,
    zip_index: usize,
    dest: &Path,
) -> Result<String, TakeoutError> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut entry = archive.by_index(zip_index)?;
    let out_file = std::fs::File::create(dest)?;
    let mut writer = io::BufWriter::with_capacity(256 * 1024, out_file);
    let mut hasher = Sha1::new();
    let mut buf = [0u8; 256 * 1024];
    loop {
        let n = entry.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        writer.write_all(&buf[..n])?;
    }
    writer.flush()?;
    Ok(hex::encode(hasher.finalize()))
}

fn sha1_zip_entry_streaming(
    archive: &mut zip::ZipArchive<std::fs::File>,
    zip_index: usize,
) -> Result<String, TakeoutError> {
    let mut entry = archive.by_index(zip_index)?;
    let mut hasher = Sha1::new();
    let mut buf = [0u8; 256 * 1024];
    loop {
        let n = entry.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn apply_exif_batch_safely(exiftool_path: Option<&Path>, targets: &[ExifWriteItem]) -> usize {
    let Some(et) = exiftool_path else {
        return 0;
    };
    if !(et.is_file() || et.to_string_lossy().to_lowercase().contains("exiftool")) {
        return 0;
    }
    if targets.is_empty() {
        return 0;
    }
    let mut errors = 0usize;
    for chunk in targets.chunks(50) {
        let rep = exif::write_dates_batch(et, chunk);
        if matches!(rep, Ok(ref r) if r.errors.is_empty()) {
            continue;
        }
        // Per-item fallback so one fragmented MP4 / corrupt file never aborts the batch
        for item in chunk {
            let one = exif::write_dates_batch(et, std::slice::from_ref(item));
            match one {
                Ok(r)
                    if r.errors.is_empty()
                        || r.errors
                            .iter()
                            .all(|e| exif::is_nonfatal_exif_write_limitation(e)) =>
                {
                    if !r.errors.is_empty() {
                        let _ = exif::set_file_mtime(&item.path, item.dt.timestamp());
                    }
                }
                _ => {
                    let _ = exif::set_file_mtime(&item.path, item.dt.timestamp());
                    errors += 1;
                }
            }
        }
    }
    errors
}

fn emit_progress(cb: &Option<TakeoutProgressCallback>, ev: TakeoutProgressEvent) {
    if let Some(ref f) = cb {
        f(ev);
    }
}

/// Smart Takeout Importer (supports both multi-dozen-GB ZIP64 archives & extracted directories):
/// - Direct ZIP streaming in adaptive batches (48 files / 256 MiB): never extracts the entire
///   archive to disk and deletes each batch right after upload (~256 MiB peak staging vs 70+ GB).
/// - Dry Run / Preview on ZIP archives uses zero disk extraction.
/// - Accurately matches Google Takeout JSON sidecars including numbered duplicates
///   (`010(1).jpg` -> `010.jpg.supplemental-metadata(1).json`), 46-char truncated names, and `-edited`.
/// - Skips non-media files and paired Motion Photo `.MP` sidecars.
/// - Preserves original bytes when internal EXIF/QuickTime dates are valid (keeps cloud SHA-1 dedup);
///   injects dates via ExifTool (with real magic-byte type detection & non-fatal fMP4 fallback) only when missing.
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
    run_smart_takeout_import_with_progress(
        db,
        uploader,
        exiftool_path,
        staging_root,
        source_path,
        account_email,
        tz_offset_hours,
        upload_opts,
        dry_run,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn run_smart_takeout_import_with_progress(
    db: &Database,
    uploader: &dyn UploadEngine,
    exiftool_path: Option<&Path>,
    staging_root: &Path,
    source_path: &Path,
    account_email: &str,
    tz_offset_hours: i32,
    upload_opts: &UploadOptions,
    dry_run: bool,
    on_progress: Option<TakeoutProgressCallback>,
) -> Result<TakeoutReport, TakeoutError> {
    let run_id = uuid::Uuid::new_v4().to_string();
    let tz = FixedOffset::east_opt(tz_offset_hours * 3600)
        .unwrap_or_else(|| FixedOffset::east_opt(7 * 3600).unwrap());

    let is_zip = source_path.is_file()
        && source_path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("zip"));

    if !is_zip && !source_path.is_dir() {
        return Err(TakeoutError::InvalidSource(
            source_path.to_string_lossy().to_string(),
        ));
    }

    let ready_dir = staging_root.join(format!("ready_{run_id}"));
    let total_media: usize;
    let mp_sidecars_skipped: usize;
    let mut intra_archive_dupes = 0usize;
    let mut cross_db_dupes = 0usize;
    let mut staged_count = 0usize;
    let mut kept_original_exif = 0usize;
    let mut exif_injected_from_json = 0usize;
    let mut exif_injected_from_filename = 0usize;
    let mut exif_errors = 0usize;
    let mut uploaded = 0usize;
    let mut skipped_cloud = 0usize;
    let mut failed = 0usize;

    if is_zip {
        emit_progress(
            &on_progress,
            TakeoutProgressEvent {
                run_id: run_id.clone(),
                phase: "indexing".to_string(),
                processed: 0,
                total: 0,
                percent: 2,
                message: "Reading Takeout ZIP central directory & JSON sidecars...".to_string(),
            },
        );
        let zip_buf = source_path.to_path_buf();
        let (media_entries, json_indices, mp_skipped) =
            tokio::task::spawn_blocking(move || index_zip_archive(&zip_buf, tz))
                .await
                .map_err(|e| TakeoutError::Io(io::Error::other(e.to_string())))??;

        total_media = media_entries.len();
        mp_sidecars_skipped = mp_skipped;

        if dry_run {
            // Zero-disk-write Dry Run: use ZIP central directory CRC32+size for instant intra-archive
            // dedup on huge archives (>512 MiB), or exact streaming SHA-1 on smaller archives.
            let total_bytes: u64 = media_entries.iter().map(|m| m.size_bytes).sum();
            let exact_sha1_preview = total_bytes <= 512 * 1024 * 1024;
            let zip_buf2 = source_path.to_path_buf();
            let db_c = db.clone();
            let acc_c = account_email.to_string();
            let cb_c = on_progress.clone();
            let rid_c = run_id.clone();

            let (i_dupes, c_dupes, stg, from_json, from_fn) =
                tokio::task::spawn_blocking(move || -> Result<(usize, usize, usize, usize, usize), TakeoutError> {
                    let mut archive = if exact_sha1_preview {
                        Some(zip::ZipArchive::new(std::fs::File::open(&zip_buf2)?)?)
                    } else {
                        None
                    };
                    let mut seen_crc: HashSet<(u32, u64)> = HashSet::new();
                    let mut seen_sha1: HashSet<String> = HashSet::new();
                    let mut i_dupes = 0usize;
                    let mut c_dupes = 0usize;
                    let mut stg = 0usize;
                    let mut from_json = 0usize;
                    let mut from_fn = 0usize;
                    let total = media_entries.len();

                    for (idx, item) in media_entries.iter().enumerate() {
                        if let Some(ref mut arch) = archive {
                            let sha1 = sha1_zip_entry_streaming(arch, item.zip_index)?;
                            if !seen_sha1.insert(sha1.clone()) {
                                i_dupes += 1;
                                continue;
                            }
                            if db_c.has_sha1_for_account(&acc_c, &sha1)? {
                                c_dupes += 1;
                                continue;
                            }
                        } else if !seen_crc.insert((item.crc32, item.size_bytes)) {
                            i_dupes += 1;
                            continue;
                        }

                        stg += 1;
                        let json_dt = json_indices
                            .get(&item.dir_key)
                            .and_then(|j| j.find_date(&item.filename));
                        if json_dt.is_some() {
                            from_json += 1;
                        } else if exif::parse_filename_date(&item.filename, tz_offset_hours).is_some() {
                            from_fn += 1;
                        }

                        if idx % 200 == 0 || idx + 1 == total {
                            let pct = ((idx + 1).saturating_mul(95))
                                .checked_div(total)
                                .map(|v| v.min(98) as u8)
                                .unwrap_or(98);
                            emit_progress(
                                &cb_c,
                                TakeoutProgressEvent {
                                    run_id: rid_c.clone(),
                                    phase: "scanning".to_string(),
                                    processed: idx + 1,
                                    total,
                                    percent: pct,
                                    message: format!("Analyzing {} / {} items...", idx + 1, total),
                                },
                            );
                        }
                    }
                    Ok((i_dupes, c_dupes, stg, from_json, from_fn))
                })
                .await
                .map_err(|e| TakeoutError::Io(io::Error::other(e.to_string())))??;

            intra_archive_dupes = i_dupes;
            cross_db_dupes = c_dupes;
            staged_count = stg;
            exif_injected_from_json = from_json;
            exif_injected_from_filename = from_fn;
        } else {
            // Real Import: stream in adaptive micro-batches (<= 48 files / 256 MiB per batch)
            // directly from the ZIP -> fix missing EXIF -> upload batch -> immediately delete batch!
            let max_items = OPTIMAL_UPLOAD_BATCH_ITEMS;
            let max_bytes = OPTIMAL_UPLOAD_BATCH_BYTES as u64;
            let mut batches: Vec<Vec<&ZipMediaEntry>> = Vec::new();
            let mut cur_batch: Vec<&ZipMediaEntry> = Vec::new();
            let mut cur_bytes = 0u64;
            for item in &media_entries {
                if !cur_batch.is_empty()
                    && (cur_batch.len() >= max_items
                        || cur_bytes.saturating_add(item.size_bytes) > max_bytes)
                {
                    batches.push(cur_batch);
                    cur_batch = Vec::new();
                    cur_bytes = 0;
                }
                cur_bytes = cur_bytes.saturating_add(item.size_bytes);
                cur_batch.push(item);
            }
            if !cur_batch.is_empty() {
                batches.push(cur_batch);
            }

            let mut seen_hashes: HashSet<String> = HashSet::new();
            let mut processed_total = 0usize;
            let et_owned = exiftool_path.map(Path::to_path_buf);

            for (b_idx, batch) in batches.iter().enumerate() {
                let batch_dir = ready_dir.join(format!("b_{b_idx}"));
                std::fs::create_dir_all(&batch_dir)?;

                let zip_for_batch = source_path.to_path_buf();
                let batch_specs: Vec<(usize, PathBuf, String, String)> = batch
                    .iter()
                    .map(|it| {
                        (
                            it.zip_index,
                            it.rel_path.clone(),
                            it.dir_key.clone(),
                            it.filename.clone(),
                        )
                    })
                    .collect();
                let batch_dir_c = batch_dir.clone();
                let db_c = db.clone();
                let acc_c = account_email.to_string();

                let extracted = tokio::task::spawn_blocking(
                    move || -> Result<Vec<ExtractedZipBatchItem>, TakeoutError> {
                        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_for_batch)?)?;
                        let mut out = Vec::with_capacity(batch_specs.len());
                        for (zidx, rel, dir_key, fname) in batch_specs {
                            let dest = batch_dir_c.join(&rel);
                            let sha1 = extract_zip_entry_and_sha1(&mut archive, zidx, &dest)?;
                            let in_db = db_c.has_sha1_for_account(&acc_c, &sha1)?;
                            out.push(ExtractedZipBatchItem {
                                dest,
                                sha1,
                                dir_key,
                                filename: fname,
                                in_db,
                            });
                        }
                        Ok(out)
                    },
                )
                .await
                .map_err(|e| TakeoutError::Io(io::Error::other(e.to_string())))??;

                let mut batch_staged: Vec<(PathBuf, String, String, String)> = Vec::new();
                for ExtractedZipBatchItem {
                    dest,
                    sha1,
                    dir_key,
                    filename: fname,
                    in_db,
                } in extracted
                {
                    if !seen_hashes.insert(sha1.clone()) {
                        intra_archive_dupes += 1;
                        let _ = std::fs::remove_file(&dest);
                        continue;
                    }
                    if in_db {
                        cross_db_dupes += 1;
                        let _ = std::fs::remove_file(&dest);
                        continue;
                    }
                    batch_staged.push((dest, sha1, dir_key, fname));
                }

                if !batch_staged.is_empty() {
                    let paths_to_scan: Vec<PathBuf> =
                        batch_staged.iter().map(|(p, _, _, _)| p.clone()).collect();
                    let et_scan = et_owned.clone();
                    let meta_map = tokio::task::spawn_blocking(move || match et_scan {
                        Some(ref et)
                            if et.is_file()
                                || et.to_string_lossy().to_lowercase().contains("exiftool") =>
                        {
                            exif::scan_metadata_batch(et, &paths_to_scan).unwrap_or_default()
                        }
                        _ => HashMap::new(),
                    })
                    .await
                    .unwrap_or_default();

                    let mut exif_targets: Vec<ExifWriteItem> = Vec::new();
                    for (dest, _, dir_key, fname) in &batch_staged {
                        let json_dt = json_indices
                            .get(dir_key)
                            .and_then(|j| j.find_date(fname));
                        let key = exif::normalize_path_key(&dest.to_string_lossy());
                        let meta = meta_map.get(&key);
                        let already_valid = meta.is_some_and(exif::has_valid_internal_date);

                        if already_valid {
                            kept_original_exif += 1;
                            if let Some(dt) = json_dt {
                                let _ = exif::set_file_mtime(dest, dt.timestamp());
                            }
                        } else {
                            let (chosen_dt, from_json) = if let Some(dt) = json_dt {
                                (Some(dt), true)
                            } else {
                                (exif::parse_filename_date(fname, tz_offset_hours), false)
                            };
                            if let Some(dt) = chosen_dt {
                                let ftype = exif::detect_real_file_type(dest)
                                    .map(|s| s.to_string())
                                    .or_else(|| meta.and_then(|m| m.file_type.clone()))
                                    .unwrap_or_else(|| {
                                        dest.extension()
                                            .and_then(|e| e.to_str())
                                            .unwrap_or("JPEG")
                                            .to_uppercase()
                                    });
                                if et_owned.is_some() {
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
                                let _ = exif::set_file_mtime(dest, dt.timestamp());
                            }
                        }
                    }

                    if !exif_targets.is_empty() {
                        let et_w = et_owned.clone();
                        let errs = tokio::task::spawn_blocking(move || {
                            apply_exif_batch_safely(et_w.as_deref(), &exif_targets)
                        })
                        .await
                        .unwrap_or(0);
                        exif_errors += errs;
                    }

                    staged_count += batch_staged.len();
                    let mut opts = upload_opts.clone();
                    opts.recursive = true;
                    opts.account = Some(account_email.to_string());
                    let summary = uploader
                        .upload_paths(std::slice::from_ref(&batch_dir), &opts)
                        .await?;
                    uploaded += summary.succeeded;
                    skipped_cloud += summary.skipped;
                    failed += summary.failed;

                    if summary.failed == 0 {
                        for (_, sha1, _, fname) in &batch_staged {
                            let _ = db.insert_sha1(sha1, account_email, None, fname, "takeout");
                        }
                    }
                }

                // Always delete temporary batch directory immediately so disk stays bounded!
                let _ = std::fs::remove_dir_all(&batch_dir);

                processed_total += batch.len();
                let pct = processed_total
                    .saturating_mul(95)
                    .checked_div(total_media)
                    .map(|v| v.min(98) as u8)
                    .unwrap_or(98);
                emit_progress(
                    &on_progress,
                    TakeoutProgressEvent {
                        run_id: run_id.clone(),
                        phase: "uploading".to_string(),
                        processed: processed_total,
                        total: total_media,
                        percent: pct,
                        message: format!(
                            "Processed {processed_total} / {total_media} items ({uploaded} uploaded)..."
                        ),
                    },
                );
            }
            let _ = std::fs::remove_dir_all(&ready_dir);
        }
    } else {
        // Extracted folder mode
        let scan_root = {
            let gp = source_path.join("Takeout").join("Google Photos");
            if gp.is_dir() {
                gp
            } else {
                source_path.to_path_buf()
            }
        };

        let scan_root_c = scan_root.clone();
        let (real_media, mp_skipped) = tokio::task::spawn_blocking(move || {
            let mut mp_skipped = 0usize;
            let mut media: Vec<PathBuf> = Vec::new();
            for entry in WalkDir::new(&scan_root_c).into_iter().filter_map(|e| e.ok()) {
                if !entry.file_type().is_file() {
                    continue;
                }
                let path = entry.path().to_path_buf();
                if path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|n| n.starts_with("._"))
                {
                    continue;
                }
                if !is_takeout_media_path(&path) {
                    continue;
                }
                if path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("mp"))
                {
                    let paired = path.with_file_name(format!(
                        "{}.jpg",
                        path.file_name().unwrap_or_default().to_string_lossy()
                    ));
                    if paired.is_file() {
                        mp_skipped += 1;
                        continue;
                    }
                }
                media.push(path);
            }
            (media, mp_skipped)
        })
        .await
        .map_err(|e| TakeoutError::Io(io::Error::other(e.to_string())))?;

        total_media = real_media.len();
        mp_sidecars_skipped = mp_skipped;

        // Parallel Rayon SHA-1 hashing
        let media_for_hash = real_media.clone();
        let hashed: Vec<(PathBuf, Option<String>)> = tokio::task::spawn_blocking(move || {
            use rayon::prelude::*;
            media_for_hash
                .into_par_iter()
                .map(|p| {
                    let h = sha1_file_hex(&p).ok();
                    (p, h)
                })
                .collect()
        })
        .await
        .unwrap_or_default();

        let et_owned = exiftool_path.map(Path::to_path_buf);
        let media_for_scan = real_media.clone();
        let et_scan = et_owned.clone();
        let meta_map = tokio::task::spawn_blocking(move || match et_scan {
            Some(ref et)
                if et.is_file() || et.to_string_lossy().to_lowercase().contains("exiftool") =>
            {
                exif::scan_metadata_batch(et, &media_for_scan).unwrap_or_default()
            }
            _ => HashMap::new(),
        })
        .await
        .unwrap_or_default();

        let mut dir_cache: HashMap<PathBuf, DirJsonIndex> = HashMap::new();
        let mut seen_hashes: HashSet<String> = HashSet::new();
        let mut staged_entries: Vec<(PathBuf, PathBuf, String, String)> = Vec::new();
        let mut exif_targets: Vec<ExifWriteItem> = Vec::new();

        if !dry_run {
            std::fs::create_dir_all(&ready_dir)?;
        }

        for (src, sha1_opt) in hashed {
            let Some(sha1) = sha1_opt else {
                failed += 1;
                continue;
            };
            if !seen_hashes.insert(sha1.clone()) {
                intra_archive_dupes += 1;
                continue;
            }
            if db.has_sha1_for_account(account_email, &sha1)? {
                cross_db_dupes += 1;
                continue;
            }

            let parent_dir = src.parent().unwrap_or(&scan_root).to_path_buf();
            let file_name = src
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            let idx = dir_cache
                .entry(parent_dir.clone())
                .or_insert_with(|| build_dir_json_index_from_fs(&parent_dir, tz));
            let json_dt = idx.find_date(&file_name);

            let key = exif::normalize_path_key(&src.to_string_lossy());
            let meta = meta_map.get(&key);
            let already_valid = meta.is_some_and(exif::has_valid_internal_date);

            let dest = if dry_run {
                src.clone()
            } else {
                let rel = src.strip_prefix(&scan_root).unwrap_or(&src);
                let d = ready_dir.join(rel);
                if let Some(parent) = d.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::copy(&src, &d)?;
                d
            };

            if already_valid {
                kept_original_exif += 1;
                if !dry_run {
                    if let Some(dt) = json_dt {
                        let _ = exif::set_file_mtime(&dest, dt.timestamp());
                    }
                }
            } else {
                let (chosen_dt, from_json) = if let Some(dt) = json_dt {
                    (Some(dt), true)
                } else {
                    (exif::parse_filename_date(&file_name, tz_offset_hours), false)
                };
                if let Some(dt) = chosen_dt {
                    if from_json {
                        exif_injected_from_json += 1;
                    } else {
                        exif_injected_from_filename += 1;
                    }
                    if !dry_run {
                        let ftype = exif::detect_real_file_type(&dest)
                            .map(|s| s.to_string())
                            .or_else(|| meta.and_then(|m| m.file_type.clone()))
                            .unwrap_or_else(|| {
                                src.extension()
                                    .and_then(|e| e.to_str())
                                    .unwrap_or("JPEG")
                                    .to_uppercase()
                            });
                        if et_owned.is_some() {
                            exif_targets.push(ExifWriteItem {
                                path: dest.clone(),
                                file_type: ftype,
                                dt,
                            });
                        }
                        let _ = exif::set_file_mtime(&dest, dt.timestamp());
                    }
                }
            }
            staged_entries.push((src, dest, sha1, file_name));
        }

        staged_count = staged_entries.len();

        if !dry_run && staged_count > 0 {
            if !exif_targets.is_empty() {
                let et_w = et_owned.clone();
                exif_errors = tokio::task::spawn_blocking(move || {
                    apply_exif_batch_safely(et_w.as_deref(), &exif_targets)
                })
                .await
                .unwrap_or(0);
            }

            let mut opts = upload_opts.clone();
            opts.recursive = true;
            opts.account = Some(account_email.to_string());
            let summary = uploader
                .upload_paths(std::slice::from_ref(&ready_dir), &opts)
                .await?;
            uploaded = summary.succeeded;
            skipped_cloud = summary.skipped;
            failed += summary.failed;

            if summary.failed == 0 {
                for (_, _, sha1, fname) in &staged_entries {
                    let _ = db.insert_sha1(sha1, account_email, None, fname, "takeout");
                }
                let _ = std::fs::remove_dir_all(&ready_dir);
            }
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

    emit_progress(
        &on_progress,
        TakeoutProgressEvent {
            run_id: run_id.clone(),
            phase: "done".to_string(),
            processed: total_media,
            total: total_media,
            percent: 100,
            message: "Completed".to_string(),
        },
    );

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
    use zip::write::SimpleFileOptions;

    #[test]
    fn test_takeout_json_numbered_duplicate_and_edited_matching() {
        let tz = FixedOffset::east_opt(7 * 3600).unwrap();
        let mut idx = DirJsonIndex::default();
        idx.insert(
            "010.jpg.supplemental-metadata(1).json",
            br#"{"title":"010.jpg","photoTakenTime":{"timestamp":"1661305109"}}"#,
            tz,
        );
        idx.insert(
            "010.jpg.supplemental-metadata.json",
            br#"{"title":"010.jpg","photoTakenTime":{"timestamp":"1695657018"}}"#,
            tz,
        );
        idx.insert(
            "IMG_001.jpg.supplemental-metadata.json",
            br#"{"title":"IMG_001.jpg","photoTakenTime":{"timestamp":"1700000000"}}"#,
            tz,
        );

        assert_eq!(idx.find_date("010.jpg").map(|d| d.timestamp()), Some(1695657018));
        assert_eq!(idx.find_date("010(1).jpg").map(|d| d.timestamp()), Some(1661305109));
        assert_eq!(idx.find_date("IMG_001-edited.jpg").map(|d| d.timestamp()), Some(1700000000));
    }

    #[tokio::test]
    async fn test_takeout_dedup_and_mp_skip() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("takeout_dir");
        let yr = src.join("Ảnh từ năm 2024");
        std::fs::create_dir_all(&yr).unwrap();

        // Real image + duplicate inside same folder + paired .MP sidecar + JSON + non-media HTML
        std::fs::write(yr.join("PXL_20240101_000000.MP.jpg"), b"JPEG_DATA_1").unwrap();
        std::fs::write(yr.join("PXL_20240101_000000.MP"), b"MOTION_VIDEO_BYTES").unwrap();
        std::fs::write(yr.join("duplicate_copy.jpg"), b"JPEG_DATA_1").unwrap();
        std::fs::write(yr.join("unique_photo.jpg"), b"JPEG_DATA_2").unwrap();
        std::fs::write(yr.join("archive_browser.html"), b"<html>ignored</html>").unwrap();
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
        // Staging directory cleaned up after successful upload
        assert!(!PathBuf::from(&report.staging_dir).exists());
    }

    #[tokio::test]
    async fn test_takeout_zip_streaming_dry_run_and_import_cleanup() {
        let tmp = tempfile::tempdir().unwrap();
        let zip_path = tmp.path().join("takeout-test.zip");
        {
            let f = std::fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = SimpleFileOptions::default();
            zw.start_file("Takeout/Google Photos/Thư mục bảo mật/010.jpg", opts).unwrap();
            zw.write_all(b"\xff\xd8\xff\xe0PHOTO_A").unwrap();
            zw.start_file("Takeout/Google Photos/Thư mục bảo mật/010.jpg.supplemental-metadata.json", opts).unwrap();
            zw.write_all(br#"{"title":"010.jpg","photoTakenTime":{"timestamp":"1695657018"}}"#).unwrap();
            zw.start_file("Takeout/Google Photos/Thư mục bảo mật/010(1).jpg", opts).unwrap();
            zw.write_all(b"\xff\xd8\xff\xe0PHOTO_B").unwrap();
            zw.start_file("Takeout/Google Photos/Thư mục bảo mật/010.jpg.supplemental-metadata(1).json", opts).unwrap();
            zw.write_all(br#"{"title":"010.jpg","photoTakenTime":{"timestamp":"1661305109"}}"#).unwrap();
            zw.start_file("Takeout/archive_browser.html", opts).unwrap();
            zw.write_all(b"<html>skip me</html>").unwrap();
            zw.finish().unwrap();
        }

        let db = Database::open_in_memory().unwrap();
        let uploader = MockUploadEngine;
        let staging = tmp.path().join("staging");

        // Dry run writes ZERO files to staging
        let dry = run_smart_takeout_import(
            &db,
            &uploader,
            None,
            &staging,
            &zip_path,
            "user@gmail.com",
            7,
            &UploadOptions::default(),
            true,
        )
        .await
        .unwrap();
        assert_eq!(dry.total_media, 2);
        assert_eq!(dry.exif_injected_from_json, 2);
        assert_eq!(dry.staged_count, 2);
        assert!(!staging.exists());

        // Real import uploads in streaming batches and deletes temp staging cleanly
        let real = run_smart_takeout_import(
            &db,
            &uploader,
            None,
            &staging,
            &zip_path,
            "user@gmail.com",
            7,
            &UploadOptions::default(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(real.total_media, 2);
        assert_eq!(real.staged_count, 2);
        assert_eq!(real.failed, 0);
        assert!(!PathBuf::from(&real.staging_dir).exists());
    }

    #[tokio::test]
    #[ignore = "Manual real-archive dry-run check via ZQ_TAKEOUT_TEST_ZIP env var"]
    async fn test_takeout_env_zip_dry_run() {
        let Ok(raw_path) = std::env::var("ZQ_TAKEOUT_TEST_ZIP") else {
            return;
        };
        let zip_path = PathBuf::from(raw_path);
        assert!(zip_path.is_file(), "Takeout ZIP not found: {:?}", zip_path);
        let tmp = tempfile::tempdir().unwrap();
        let staging = tmp.path().join("staging");
        let db = Database::open_in_memory().unwrap();
        let uploader = MockUploadEngine;
        let started = std::time::Instant::now();
        let report = run_smart_takeout_import(
            &db,
            &uploader,
            None,
            &staging,
            &zip_path,
            "bench@example.com",
            7,
            &UploadOptions::default(),
            true,
        )
        .await
        .unwrap();
        let elapsed = started.elapsed();
        println!(
            "REAL_TAKEOUT_DRY_RUN elapsed={:.2?} total_media={} mp_skipped={} intra_dupes={} staged={} json_dates={} fn_dates={} staging_exists={}",
            elapsed,
            report.total_media,
            report.mp_sidecars_skipped,
            report.intra_archive_dupes,
            report.staged_count,
            report.exif_injected_from_json,
            report.exif_injected_from_filename,
            staging.exists()
        );
        assert!(report.total_media > 0);
        assert!(!staging.exists(), "Dry-run must write zero staging files to disk");
    }
}
