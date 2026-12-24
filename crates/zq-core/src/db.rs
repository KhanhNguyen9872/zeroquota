use rusqlite::{params, Connection, DatabaseName, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::config::AppSettings;
use crate::rpc::types::{Album, MediaItem};
use crate::vault::DataVault;

#[derive(Debug, thiserror::Error)]
pub enum DbError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Invalid(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRecord {
    pub email: String,
    pub has_mobile_auth: bool,
    pub has_web_session: bool,
    pub is_active: bool,
    pub total_used: i64,
    pub total_available: i64,
    pub used_by_gphotos: i64,
    pub last_synced_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoRecord {
    pub account_email: String,
    pub media_key: String,
    pub dedup_key: String,
    pub filename: String,
    pub thumb_url: String,
    pub res_width: i64,
    pub res_height: i64,
    pub timestamp_ms: i64,
    pub timezone_offset_ms: i64,
    pub creation_timestamp_ms: i64,
    pub size_bytes: i64,
    pub takes_up_space: Option<bool>,
    pub space_taken: i64,
    pub is_original_quality: Option<bool>,
    pub is_archived: bool,
    pub is_favorite: bool,
    pub is_video: bool,
    pub duration_ms: i64,
    pub is_live_photo: bool,
    pub is_owned: bool,
    pub sha1_hex: Option<String>,
    pub dhash_hex: Option<String>,
    pub albums: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PhotoFilter {
    pub account_email: Option<String>,
    /// all | space_consuming | free | videos | favorites | archived | missing_exif
    pub mode: Option<String>,
    pub min_size_bytes: Option<i64>,
    pub max_size_bytes: Option<i64>,
    pub search: Option<String>,
    pub album_key: Option<String>,
    pub date_from_ms: Option<i64>,
    pub date_to_ms: Option<i64>,
    /// "taken" (default) | "uploaded"
    pub date_field: Option<String>,
    /// "photo" | "video" | "live"
    pub media_type: Option<String>,
    /// "original" | "storage_saver"
    pub quality: Option<String>,
    /// "owned" | "shared"
    pub owned: Option<String>,
    /// "landscape" | "portrait" | "square"
    pub orientation: Option<String>,
    /// "jpg" | "png" | "heic" | "webp" | "gif" | "mp4" | "mov" | "raw" | custom ext
    pub file_ext: Option<String>,
    pub min_duration_ms: Option<i64>,
    pub max_duration_ms: Option<i64>,
    pub min_width: Option<i64>,
    pub min_height: Option<i64>,
    pub no_album_only: Option<bool>,
    pub exclude_archived: Option<bool>,
    pub favorites_only: Option<bool>,
    /// "newest" | "oldest" | "largest" | "smallest" | "longest" | "recently_uploaded" | "name_asc"
    pub sort_by: Option<String>,
    pub offset: Option<i64>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoQueryResult {
    pub items: Vec<PhotoRecord>,
    pub total: i64,
    pub total_space_consuming: i64,
    pub bytes_space_consuming: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub id: String,
    /// "exact_hash" | "same_file_size" | "same_resolution_time"
    pub reason: String,
    pub items: Vec<PhotoRecord>,
    pub reclaimable_bytes: i64,
    pub recommended_keep_key: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateScanResult {
    pub groups: Vec<DuplicateGroup>,
    pub total_duplicate_items: usize,
    pub total_wasted_bytes: i64,
    pub scanned_items: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateSummary {
    pub total_duplicate_items: usize,
    pub total_wasted_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumRecord {
    pub account_email: String,
    pub album_key: String,
    pub title: String,
    pub thumb_url: String,
    pub item_count: i64,
    pub is_shared: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFolderRecord {
    pub id: String,
    pub account_email: String,
    pub folder_path: String,
    pub enabled: bool,
    pub recursive: bool,
    pub create_album: bool,
    pub delete_after_upload: bool,
    pub exclude_globs: String,
    pub last_scan_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncHistoryRecord {
    pub id: i64,
    pub account_email: String,
    pub folder_id: String,
    pub file_path: String,
    pub sha1_hex: String,
    pub status: String,
    pub media_key: Option<String>,
    pub error: Option<String>,
    pub uploaded_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReclaimJobRecord {
    pub id: String,
    pub account_email: String,
    #[serde(default)]
    pub name: String,
    pub status: String,
    pub total_items: i64,
    pub completed_items: i64,
    pub failed_items: i64,
    pub bytes_reclaimed: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReclaimItemRecord {
    pub id: i64,
    pub job_id: String,
    pub media_key: String,
    pub dedup_key: String,
    pub filename: String,
    pub timestamp_ms: i64,
    pub timezone_offset_ms: i64,
    pub size_bytes: i64,
    pub album_keys: Vec<String>,
    pub is_video: bool,
    pub is_favorite: bool,
    pub is_archived: bool,
    #[serde(default)]
    pub is_locked: bool,
    pub description: String,
    pub local_path: Option<String>,
    pub local_sha1: Option<String>,
    pub state: String,
    pub new_media_key: Option<String>,
    pub error: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TakeoutRunRecord {
    pub id: String,
    pub account_email: String,
    pub source_path: String,
    pub status: String,
    pub total_media: i64,
    pub mp_skipped: i64,
    pub dupes_skipped: i64,
    pub kept_original_exif: i64,
    pub exif_injected: i64,
    pub uploaded: i64,
    pub failed: i64,
    pub created_at: i64,
}

struct EncryptedDbBacking {
    enc_path: PathBuf,
    legacy_path: PathBuf,
    sealed: AtomicBool,
    recovery_hold: AtomicBool,
    last_flushed_changes: AtomicU64,
    flush_lock: Mutex<()>,
}

fn deserialize_sqlite_bytes(plain: &[u8]) -> Result<Connection, DbError> {
    if plain.is_empty() {
        return Ok(Connection::open_in_memory()?);
    }
    let mut mem = Connection::open_in_memory()?;
    let owned = unsafe {
        let raw = rusqlite::ffi::sqlite3_malloc64(plain.len() as u64) as *mut u8;
        if raw.is_null() {
            return Err(DbError::Invalid("sqlite3_malloc64 failed".to_string()));
        }
        std::ptr::copy_nonoverlapping(plain.as_ptr(), raw, plain.len());
        // SQLite's sqlite3_deserialize rejects images with WAL header version bytes (2, 2).
        // Normalize header bytes 18..20 to rollback/memory format (1, 1) cleanly in memory.
        if plain.len() >= 20 {
            let hdr = std::slice::from_raw_parts_mut(raw, 20);
            if hdr[18] == 2 {
                hdr[18] = 1;
            }
            if hdr[19] == 2 {
                hdr[19] = 1;
            }
        }
        rusqlite::serialize::OwnedData::from_raw_nonnull(
            std::ptr::NonNull::new_unchecked(raw),
            plain.len(),
        )
    };
    mem.deserialize(DatabaseName::Main, owned, false)?;
    Ok(mem)
}

fn remove_legacy_sqlite_files(legacy_path: &Path) {
    let _ = std::fs::remove_file(legacy_path);
    let mut wal = legacy_path.as_os_str().to_os_string();
    wal.push("-wal");
    let _ = std::fs::remove_file(PathBuf::from(wal));
    let mut shm = legacy_path.as_os_str().to_os_string();
    shm.push("-shm");
    let _ = std::fs::remove_file(PathBuf::from(shm));
}

fn load_decrypted_connection(
    enc_path: &Path,
    legacy_path: &Path,
    vault: &DataVault,
) -> Result<(Connection, bool, bool), DbError> {
    if vault.is_disabled() {
        if legacy_path.is_file() {
            let src = Connection::open(legacy_path)?;
            let _ = src.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            let mut mem = Connection::open_in_memory()?;
            {
                let backup = rusqlite::backup::Backup::new(&src, &mut mem)?;
                backup.step(-1)?;
            }
            drop(src);
            return Ok((mem, false, false));
        }
        return Ok((Connection::open_in_memory()?, true, false));
    }
    if enc_path.is_file() {
        let raw = std::fs::read(enc_path)
            .map_err(|e| DbError::Invalid(format!("failed reading encrypted DB: {e}")))?;
        let plain = vault.decrypt_or_plain(&raw).map_err(DbError::Invalid)?;
        let mem = deserialize_sqlite_bytes(&plain)?;
        return Ok((mem, false, false));
    }
    if legacy_path.is_file() {
        let src = Connection::open(legacy_path)?;
        let _ = src.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        let mut mem = Connection::open_in_memory()?;
        {
            let backup = rusqlite::backup::Backup::new(&src, &mut mem)?;
            backup.step(-1)?;
        }
        drop(src);
        return Ok((mem, true, true));
    }
    Ok((Connection::open_in_memory()?, true, false))
}

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
    read_conn: Arc<Mutex<Connection>>,
    encrypted_backing: Option<Arc<EncryptedDbBacking>>,
}

impl Database {
    pub fn open(path: &Path) -> Result<Self, DbError> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Arc::new(Mutex::new(Connection::open(path)?));
        let db = Self {
            conn: conn.clone(),
            read_conn: conn,
            encrypted_backing: None,
        };
        db.init()?;
        if let Ok(rconn) = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            let _ = rconn.execute_batch(
                "PRAGMA query_only = ON;
                 PRAGMA cache_size = -2000;
                 PRAGMA temp_store = MEMORY;
                 PRAGMA mmap_size = 33554432;",
            );
            return Ok(Self {
                conn: db.conn,
                read_conn: Arc::new(Mutex::new(rconn)),
                encrypted_backing: None,
            });
        }
        Ok(db)
    }

    /// Opens an AES-256-GCM encrypted SQLite database (`zeroquota.db.enc`) backed by an in-memory
    /// SQLite engine so zero plaintext DB/WAL/SHM bytes ever sit on disk.
    /// - When `vault` is unlocked: decrypts `zeroquota.db.enc` (or seamlessly migrates legacy
    ///   plaintext `zeroquota.db` + `-wal` and removes plaintext files after verifying encryption).
    /// - When `vault` is locked (Enhanced Password mode on boot): opens a sealed empty placeholder
    ///   until `unseal_from_vault` is called after password unlock.
    pub fn open_encrypted(legacy_db_path: &Path, vault: &DataVault) -> Result<Self, DbError> {
        if let Some(parent) = legacy_db_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let enc_path = legacy_db_path.with_extension("db.enc");
        if vault.is_locked() {
            let conn = Arc::new(Mutex::new(Connection::open_in_memory()?));
            let backing = Arc::new(EncryptedDbBacking {
                enc_path,
                legacy_path: legacy_db_path.to_path_buf(),
                sealed: AtomicBool::new(true),
                recovery_hold: AtomicBool::new(false),
                last_flushed_changes: AtomicU64::new(0),
                flush_lock: Mutex::new(()),
            });
            let db = Self {
                conn: conn.clone(),
                read_conn: conn,
                encrypted_backing: Some(backing),
            };
            db.init()?;
            return Ok(db);
        }

        let (mem, needs_flush, legacy_migrated, recovery_hold) =
            match load_decrypted_connection(&enc_path, legacy_db_path, vault) {
                Ok((m, nf, lm)) => (m, nf, lm, false),
                Err(err) if enc_path.is_file() => {
                    let size_bytes = std::fs::metadata(&enc_path).map(|m| m.len()).unwrap_or(0);
                    vault.record_undecryptable(crate::vault::UndecryptableItem {
                        kind: "database".to_string(),
                        label: enc_path
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("zeroquota.db.enc")
                            .to_string(),
                        path: enc_path.to_string_lossy().to_string(),
                        count: 1,
                        size_bytes,
                        error: err.to_string(),
                    });
                    (Connection::open_in_memory()?, false, false, true)
                }
                Err(err) => return Err(err),
            };
        let initial_changes = mem.total_changes();
        let conn = Arc::new(Mutex::new(mem));
        let backing = Arc::new(EncryptedDbBacking {
            enc_path: enc_path.clone(),
            legacy_path: legacy_db_path.to_path_buf(),
            sealed: AtomicBool::new(false),
            recovery_hold: AtomicBool::new(recovery_hold),
            last_flushed_changes: AtomicU64::new(initial_changes),
            flush_lock: Mutex::new(()),
        });
        let db = Self {
            conn: conn.clone(),
            read_conn: conn,
            encrypted_backing: Some(backing),
        };
        db.init()?;
        if needs_flush {
            db.flush_encrypted(vault, true).map_err(DbError::Invalid)?;
            if legacy_migrated {
                if let Ok(written) = std::fs::read(&enc_path) {
                    if DataVault::is_encrypted_blob(&written)
                        && vault.decrypt_or_plain(&written).is_ok()
                    {
                        remove_legacy_sqlite_files(legacy_db_path);
                    }
                }
            }
        }
        Ok(db)
    }

    pub fn is_sealed(&self) -> bool {
        self.encrypted_backing
            .as_ref()
            .is_some_and(|b| b.sealed.load(Ordering::SeqCst))
    }

    pub fn is_encrypted_mode(&self) -> bool {
        self.encrypted_backing.is_some()
    }

    /// Serializes and atomically persists the in-memory SQLite database.
    /// - When encryption is enabled: writes encrypted `zeroquota.db.enc` (and cleans up plaintext `zeroquota.db`).
    /// - When encryption is disabled: writes plaintext `zeroquota.db` (and cleans up `zeroquota.db.enc`).
    pub fn flush_encrypted(&self, vault: &DataVault, force: bool) -> Result<bool, String> {
        let Some(ref backing) = self.encrypted_backing else {
            return Ok(false);
        };
        if backing.sealed.load(Ordering::SeqCst)
            || backing.recovery_hold.load(Ordering::SeqCst)
            || vault.is_locked()
        {
            return Ok(false);
        }
        let disabled = vault.is_disabled();
        let target_path = if disabled {
            &backing.legacy_path
        } else {
            &backing.enc_path
        };
        let (snapshot, cur_changes) = {
            let conn = self.conn.lock().unwrap();
            let cur = conn.total_changes();
            if !force
                && cur == backing.last_flushed_changes.load(Ordering::SeqCst)
                && target_path.is_file()
            {
                return Ok(false);
            }
            let data = conn
                .serialize(DatabaseName::Main)
                .map_err(|e| format!("sqlite serialize failed: {e}"))?;
            (data.to_vec(), cur)
        };

        let _flush_guard = backing.flush_lock.lock().unwrap();
        if backing.sealed.load(Ordering::SeqCst)
            || backing.recovery_hold.load(Ordering::SeqCst)
            || vault.is_locked()
        {
            return Ok(false);
        }
        if let Some(parent) = target_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if disabled {
            let tmp = backing.legacy_path.with_extension("db.tmp");
            std::fs::write(&tmp, &snapshot).map_err(|e| e.to_string())?;
            std::fs::rename(&tmp, &backing.legacy_path).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                e.to_string()
            })?;
            let _ = std::fs::remove_file(&backing.enc_path);
        } else {
            let enc = vault.encrypt_bytes(&snapshot)?;
            let tmp = backing.enc_path.with_extension("enc.tmp");
            std::fs::write(&tmp, enc).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
            }
            std::fs::rename(&tmp, &backing.enc_path).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                e.to_string()
            })?;
            remove_legacy_sqlite_files(&backing.legacy_path);
        }
        backing.last_flushed_changes.store(cur_changes, Ordering::SeqCst);
        Ok(true)
    }

    /// Exports the live in-memory SQLite database atomically to plaintext `zeroquota.db`
    /// and removes `zeroquota.db.enc` once the plaintext file is verified readable.
    /// Used during crash-safe encryption disablement BEFORE `vault.json` flips to `"disabled"`.
    pub fn export_to_plaintext_and_remove_enc(&self) -> Result<(), String> {
        let Some(ref backing) = self.encrypted_backing else {
            return Ok(());
        };
        if backing.sealed.load(Ordering::SeqCst) || backing.recovery_hold.load(Ordering::SeqCst) {
            return Err("Database is sealed or in recovery hold".to_string());
        }
        let (snapshot, cur_changes) = {
            let conn = self.conn.lock().unwrap();
            let cur = conn.total_changes();
            let data = conn
                .serialize(DatabaseName::Main)
                .map_err(|e| format!("sqlite serialize failed: {e}"))?;
            (data.to_vec(), cur)
        };
        let _flush_guard = backing.flush_lock.lock().unwrap();
        if let Some(parent) = backing.legacy_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let tmp = backing.legacy_path.with_extension("db.tmp");
        std::fs::write(&tmp, &snapshot).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &backing.legacy_path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })?;
        // Verify plaintext SQLite header before removing encrypted copy
        if let Ok(hdr) = std::fs::read(&backing.legacy_path) {
            if hdr.starts_with(b"SQLite format 3\0") {
                let _ = std::fs::remove_file(&backing.enc_path);
            }
        }
        backing.last_flushed_changes.store(cur_changes, Ordering::SeqCst);
        Ok(())
    }

    /// Flushes encrypted DB to disk, then wipes the live in-memory SQLite connection before locking.
    pub fn seal_in_memory(&self, vault: &DataVault) -> Result<(), String> {
        let Some(ref backing) = self.encrypted_backing else {
            return Ok(());
        };
        if !backing.sealed.load(Ordering::SeqCst) && !vault.is_locked() {
            self.flush_encrypted(vault, true)?;
        }
        let _flush_guard = backing.flush_lock.lock().unwrap();
        backing.sealed.store(true, Ordering::SeqCst);
        {
            let mut conn = self.conn.lock().unwrap();
            *conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        }
        self.init().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Decrypts `zeroquota.db.enc` (or migrates legacy `zeroquota.db`) and swaps it into the live
    /// in-memory SQLite engine after password unlock.
    pub fn unseal_from_vault(&self, vault: &DataVault) -> Result<(), String> {
        let Some(ref backing) = self.encrypted_backing else {
            return Ok(());
        };
        if vault.is_locked() {
            return Err("Vault is locked".to_string());
        }
        let (mem, needs_flush, legacy_migrated, recovery_hold) =
            match load_decrypted_connection(&backing.enc_path, &backing.legacy_path, vault) {
                Ok((m, nf, lm)) => (m, nf, lm, false),
                Err(err) if backing.enc_path.is_file() => {
                    let size_bytes = std::fs::metadata(&backing.enc_path)
                        .map(|m| m.len())
                        .unwrap_or(0);
                    vault.record_undecryptable(crate::vault::UndecryptableItem {
                        kind: "database".to_string(),
                        label: backing
                            .enc_path
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("zeroquota.db.enc")
                            .to_string(),
                        path: backing.enc_path.to_string_lossy().to_string(),
                        count: 1,
                        size_bytes,
                        error: err.to_string(),
                    });
                    (
                        Connection::open_in_memory().map_err(|e| e.to_string())?,
                        false,
                        false,
                        true,
                    )
                }
                Err(err) => return Err(err.to_string()),
            };
        let changes = mem.total_changes();
        {
            let mut conn = self.conn.lock().unwrap();
            *conn = mem;
        }
        self.init().map_err(|e| e.to_string())?;
        backing.sealed.store(false, Ordering::SeqCst);
        backing.recovery_hold.store(recovery_hold, Ordering::SeqCst);
        backing.last_flushed_changes.store(changes, Ordering::SeqCst);
        if needs_flush {
            self.flush_encrypted(vault, true)?;
            if legacy_migrated {
                if let Ok(written) = std::fs::read(&backing.enc_path) {
                    if DataVault::is_encrypted_blob(&written)
                        && vault.decrypt_or_plain(&written).is_ok()
                    {
                        remove_legacy_sqlite_files(&backing.legacy_path);
                    }
                }
            }
        }
        Ok(())
    }

    /// Resets or re-encrypts the backing `zeroquota.db.enc` after vault key rotation/reset.
    pub fn reset_encrypted_store(&self, vault: &DataVault, wipe_data: bool) -> Result<(), String> {
        let Some(ref backing) = self.encrypted_backing else {
            return Ok(());
        };
        {
            let _flush_guard = backing.flush_lock.lock().unwrap();
            if wipe_data {
                let _ = std::fs::remove_file(&backing.enc_path);
                remove_legacy_sqlite_files(&backing.legacy_path);
                {
                    let mut conn = self.conn.lock().unwrap();
                    *conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
                }
                self.init().map_err(|e| e.to_string())?;
            }
            backing.sealed.store(false, Ordering::SeqCst);
            backing.recovery_hold.store(false, Ordering::SeqCst);
        }
        self.flush_encrypted(vault, true)?;
        Ok(())
    }

    /// Discards an undecryptable `zeroquota.db.enc` after user confirmation, releases recovery hold,
    /// and initializes a clean encrypted DB file under the active vault key.
    pub fn release_recovery_hold_and_reset(&self, vault: &DataVault) -> Result<u64, String> {
        let Some(ref backing) = self.encrypted_backing else {
            return Ok(0);
        };
        let freed = std::fs::metadata(&backing.enc_path)
            .map(|m| m.len())
            .unwrap_or(0);
        self.reset_encrypted_store(vault, true)?;
        Ok(freed)
    }

    pub fn open_in_memory() -> Result<Self, DbError> {
        let conn = Arc::new(Mutex::new(Connection::open_in_memory()?));
        let db = Self {
            conn: conn.clone(),
            read_conn: conn,
            encrypted_backing: None,
        };
        db.init()?;
        Ok(db)
    }

    fn init(&self) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        if self.encrypted_backing.is_none() {
            let _ = conn.execute_batch("PRAGMA journal_mode = WAL;");
        } else {
            let _ = conn.execute_batch("PRAGMA journal_mode = MEMORY;");
        }
        conn.execute_batch(
            "
            PRAGMA synchronous = NORMAL;
            PRAGMA cache_size = -4000;
            PRAGMA temp_store = MEMORY;
            PRAGMA mmap_size = 33554432;
            PRAGMA foreign_keys = ON;

            CREATE TABLE IF NOT EXISTS accounts (
                email TEXT PRIMARY KEY,
                has_mobile_auth INTEGER NOT NULL DEFAULT 0,
                has_web_session INTEGER NOT NULL DEFAULT 0,
                is_active INTEGER NOT NULL DEFAULT 0,
                total_used INTEGER NOT NULL DEFAULT 0,
                total_available INTEGER NOT NULL DEFAULT 0,
                used_by_gphotos INTEGER NOT NULL DEFAULT 0,
                last_synced_at INTEGER
            );

            CREATE TABLE IF NOT EXISTS media_items (
                account_email TEXT NOT NULL,
                media_key TEXT PRIMARY KEY,
                dedup_key TEXT NOT NULL DEFAULT '',
                filename TEXT NOT NULL DEFAULT '',
                thumb_url TEXT NOT NULL DEFAULT '',
                res_width INTEGER NOT NULL DEFAULT 0,
                res_height INTEGER NOT NULL DEFAULT 0,
                timestamp_ms INTEGER NOT NULL DEFAULT 0,
                timezone_offset_ms INTEGER NOT NULL DEFAULT 25200000,
                creation_timestamp_ms INTEGER NOT NULL DEFAULT 0,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                takes_up_space INTEGER,
                space_taken INTEGER NOT NULL DEFAULT 0,
                is_original_quality INTEGER,
                is_archived INTEGER NOT NULL DEFAULT 0,
                is_favorite INTEGER NOT NULL DEFAULT 0,
                is_video INTEGER NOT NULL DEFAULT 0,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                is_live_photo INTEGER NOT NULL DEFAULT 0,
                is_owned INTEGER NOT NULL DEFAULT 1,
                sha1_hex TEXT,
                dhash_hex TEXT,
                updated_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_media_account_ts ON media_items(account_email, timestamp_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_media_space ON media_items(account_email, takes_up_space);
            CREATE INDEX IF NOT EXISTS idx_media_video ON media_items(account_email, is_video, timestamp_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_media_fav ON media_items(account_email, is_favorite, timestamp_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_media_arch ON media_items(account_email, is_archived, timestamp_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_media_sha1 ON media_items(sha1_hex);
            CREATE INDEX IF NOT EXISTS idx_media_account_size ON media_items(account_email, size_bytes DESC);
            CREATE INDEX IF NOT EXISTS idx_media_account_created ON media_items(account_email, creation_timestamp_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_media_account_space_size ON media_items(account_email, takes_up_space, space_taken DESC);

            CREATE TABLE IF NOT EXISTS albums (
                account_email TEXT NOT NULL,
                album_key TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                thumb_url TEXT NOT NULL DEFAULT '',
                item_count INTEGER NOT NULL DEFAULT 0,
                is_shared INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS album_items (
                album_key TEXT NOT NULL,
                media_key TEXT NOT NULL,
                PRIMARY KEY (album_key, media_key)
            );
            CREATE INDEX IF NOT EXISTS idx_album_items_media ON album_items(media_key);

            CREATE TABLE IF NOT EXISTS account_sha1_index (
                account_email TEXT NOT NULL,
                sha1_hex TEXT NOT NULL,
                media_key TEXT,
                filename TEXT NOT NULL,
                source_label TEXT NOT NULL,
                indexed_at INTEGER NOT NULL,
                PRIMARY KEY (account_email, sha1_hex)
            );

            CREATE TABLE IF NOT EXISTS upload_queue (
                id TEXT PRIMARY KEY,
                account_email TEXT NOT NULL DEFAULT '',
                path TEXT NOT NULL,
                filename TEXT NOT NULL,
                is_video INTEGER NOT NULL DEFAULT 0,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                source TEXT NOT NULL,
                album TEXT,
                folder_id TEXT,
                lock_after_upload INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL,
                progress_pct INTEGER NOT NULL DEFAULT 0,
                error TEXT,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sha1_index (
                sha1_hex TEXT PRIMARY KEY,
                account_email TEXT NOT NULL,
                media_key TEXT,
                filename TEXT NOT NULL,
                source_label TEXT NOT NULL,
                indexed_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_folders (
                id TEXT PRIMARY KEY,
                account_email TEXT NOT NULL,
                folder_path TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                recursive INTEGER NOT NULL DEFAULT 1,
                create_album INTEGER NOT NULL DEFAULT 0,
                delete_after_upload INTEGER NOT NULL DEFAULT 0,
                exclude_globs TEXT NOT NULL DEFAULT '.part,.mdm.part,.crdownload,.tmp,~$',
                last_scan_at INTEGER,
                UNIQUE(account_email, folder_path)
            );

            CREATE TABLE IF NOT EXISTS sync_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_email TEXT NOT NULL DEFAULT '',
                folder_id TEXT NOT NULL,
                file_path TEXT NOT NULL,
                sha1_hex TEXT NOT NULL,
                status TEXT NOT NULL,
                media_key TEXT,
                error TEXT,
                uploaded_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS reclaim_jobs (
                id TEXT PRIMARY KEY,
                account_email TEXT NOT NULL,
                name TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL,
                total_items INTEGER NOT NULL DEFAULT 0,
                completed_items INTEGER NOT NULL DEFAULT 0,
                failed_items INTEGER NOT NULL DEFAULT 0,
                bytes_reclaimed INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS reclaim_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                job_id TEXT NOT NULL,
                media_key TEXT NOT NULL,
                dedup_key TEXT NOT NULL,
                filename TEXT NOT NULL,
                timestamp_ms INTEGER NOT NULL,
                timezone_offset_ms INTEGER NOT NULL,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                album_keys_json TEXT NOT NULL DEFAULT '[]',
                is_video INTEGER NOT NULL DEFAULT 0,
                is_favorite INTEGER NOT NULL DEFAULT 0,
                is_archived INTEGER NOT NULL DEFAULT 0,
                is_locked INTEGER NOT NULL DEFAULT 0,
                description TEXT NOT NULL DEFAULT '',
                local_path TEXT,
                local_sha1 TEXT,
                state TEXT NOT NULL,
                new_media_key TEXT,
                error TEXT,
                updated_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_reclaim_items_job ON reclaim_items(job_id, state);

            CREATE TABLE IF NOT EXISTS takeout_runs (
                id TEXT PRIMARY KEY,
                account_email TEXT NOT NULL,
                source_path TEXT NOT NULL,
                status TEXT NOT NULL,
                total_media INTEGER NOT NULL DEFAULT 0,
                mp_skipped INTEGER NOT NULL DEFAULT 0,
                dupes_skipped INTEGER NOT NULL DEFAULT 0,
                kept_original_exif INTEGER NOT NULL DEFAULT 0,
                exif_injected INTEGER NOT NULL DEFAULT 0,
                uploaded INTEGER NOT NULL DEFAULT 0,
                failed INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS locked_probe_pending (
                account_email TEXT NOT NULL,
                dedup_key TEXT NOT NULL,
                reason TEXT NOT NULL DEFAULT 'quota_probe',
                created_at INTEGER NOT NULL,
                PRIMARY KEY (account_email, dedup_key)
            );
            ",
        )?;
        // Idempotent migrations for existing SQLite databases
        for sql in [
            "ALTER TABLE reclaim_jobs ADD COLUMN name TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE reclaim_items ADD COLUMN is_video INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE reclaim_items ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE reclaim_items ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE reclaim_items ADD COLUMN is_locked INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE reclaim_items ADD COLUMN description TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE sync_history ADD COLUMN account_email TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE upload_queue ADD COLUMN account_email TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE upload_queue ADD COLUMN lock_after_upload INTEGER NOT NULL DEFAULT 0",
        ] {
            let _ = conn.execute(sql, []);
        }
        // Migrate legacy sha1_index -> account_sha1_index
        let _ = conn.execute(
            "INSERT OR IGNORE INTO account_sha1_index (account_email, sha1_hex, media_key, filename, source_label, indexed_at)
             SELECT account_email, sha1_hex, media_key, filename, source_label, indexed_at FROM sha1_index",
            [],
        );
        // Backfill account_email on legacy sync_history rows
        let _ = conn.execute(
            "UPDATE sync_history SET account_email = COALESCE(
                (SELECT account_email FROM sync_folders WHERE sync_folders.id = sync_history.folder_id),
                ''
            ) WHERE account_email = ''",
            [],
        );
        // Migrate legacy sync_folders UNIQUE(folder_path) -> UNIQUE(account_email, folder_path)
        let ddl: String = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='sync_folders'",
                [],
                |r| r.get(0),
            )
            .unwrap_or_default();
        if ddl.contains("folder_path TEXT NOT NULL UNIQUE") {
            let _ = conn.execute_batch(
                "BEGIN TRANSACTION;
                 CREATE TABLE sync_folders_new (
                     id TEXT PRIMARY KEY,
                     account_email TEXT NOT NULL,
                     folder_path TEXT NOT NULL,
                     enabled INTEGER NOT NULL DEFAULT 1,
                     recursive INTEGER NOT NULL DEFAULT 1,
                     create_album INTEGER NOT NULL DEFAULT 0,
                     delete_after_upload INTEGER NOT NULL DEFAULT 0,
                     exclude_globs TEXT NOT NULL DEFAULT '.part,.mdm.part,.crdownload,.tmp,~$',
                     last_scan_at INTEGER,
                     UNIQUE(account_email, folder_path)
                 );
                 INSERT OR IGNORE INTO sync_folders_new SELECT * FROM sync_folders;
                 DROP TABLE sync_folders;
                 ALTER TABLE sync_folders_new RENAME TO sync_folders;
                 COMMIT;",
            );
        }
        // One-time migration: old EWgK9e field mask was off by 1 slot (length 37 vs 36),
        // leaving legacy rows with takes_up_space = 0 and is_original_quality = NULL.
        // Reset those rows once so the fixed 36-element mask re-enriches them.
        let migrated_ewgk9e: Option<String> = conn
            .query_row(
                "SELECT value_json FROM settings WHERE key = 'migration_ewgk9e_mask_v1'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if migrated_ewgk9e.is_none() {
            conn.execute(
                "UPDATE media_items SET takes_up_space = NULL WHERE is_original_quality IS NULL",
                [],
            )?;
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value_json) VALUES ('migration_ewgk9e_mask_v1', '1')",
                [],
            )?;
        }
        // Clean up legacy 0-item ghost reclaim jobs created before empty-list validation.
        let _ = conn.execute(
            "DELETE FROM reclaim_jobs WHERE total_items = 0 AND id NOT IN (SELECT DISTINCT job_id FROM reclaim_items)",
            [],
        );
        Ok(())
    }

    pub fn now_ms() -> i64 {
        chrono::Utc::now().timestamp_millis()
    }

    // ---------------- Settings ----------------

    pub fn get_settings(&self) -> Result<AppSettings, DbError> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<String> = conn
            .query_row("SELECT value_json FROM settings WHERE key = 'app'", [], |r| r.get(0))
            .optional()?;
        match raw {
            Some(s) => Ok(serde_json::from_str(&s)?),
            None => Ok(AppSettings::default()),
        }
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        let json = serde_json::to_string(settings)?;
        conn.execute(
            "INSERT INTO settings (key, value_json) VALUES ('app', ?1)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            params![json],
        )?;
        Ok(())
    }

    // ---------------- Accounts ----------------

    pub fn upsert_account(
        &self,
        email: &str,
        has_mobile_auth: Option<bool>,
        has_web_session: Option<bool>,
        set_active: bool,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        if set_active {
            conn.execute("UPDATE accounts SET is_active = 0", [])?;
        }
        conn.execute(
            "INSERT INTO accounts (email, has_mobile_auth, has_web_session, is_active)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(email) DO UPDATE SET
               has_mobile_auth = COALESCE(?5, accounts.has_mobile_auth),
               has_web_session = COALESCE(?6, accounts.has_web_session),
               is_active = CASE WHEN ?4 = 1 THEN 1 ELSE accounts.is_active END",
            params![
                email,
                has_mobile_auth.unwrap_or(false) as i64,
                has_web_session.unwrap_or(false) as i64,
                set_active as i64,
                has_mobile_auth.map(|b| b as i64),
                has_web_session.map(|b| b as i64),
            ],
        )?;
        Ok(())
    }

    pub fn update_account_quota(
        &self,
        email: &str,
        total_used: i64,
        total_available: i64,
        used_by_gphotos: i64,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE accounts SET total_used = ?2, total_available = ?3, used_by_gphotos = ?4, last_synced_at = ?5 WHERE email = ?1",
            params![email, total_used, total_available, used_by_gphotos, Self::now_ms()],
        )?;
        Ok(())
    }

    pub fn set_active_account(&self, email: &str) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute("UPDATE accounts SET is_active = 0", [])?;
        conn.execute("UPDATE accounts SET is_active = 1 WHERE email = ?1", params![email])?;
        Ok(())
    }

    pub fn remove_account(&self, email: &str) -> Result<(), DbError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let was_active: bool = tx
            .query_row(
                "SELECT is_active FROM accounts WHERE email = ?1",
                params![email],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .unwrap_or(0)
            != 0;
        tx.execute(
            "DELETE FROM reclaim_items WHERE job_id IN (SELECT id FROM reclaim_jobs WHERE account_email = ?1)",
            params![email],
        )?;
        tx.execute("DELETE FROM reclaim_jobs WHERE account_email = ?1", params![email])?;
        tx.execute(
            "DELETE FROM album_items WHERE album_key IN (SELECT album_key FROM albums WHERE account_email = ?1)",
            params![email],
        )?;
        tx.execute("DELETE FROM media_items WHERE account_email = ?1", params![email])?;
        tx.execute("DELETE FROM albums WHERE account_email = ?1", params![email])?;
        tx.execute("DELETE FROM account_sha1_index WHERE account_email = ?1", params![email])?;
        tx.execute("DELETE FROM upload_queue WHERE account_email = ?1", params![email])?;
        tx.execute("DELETE FROM sync_folders WHERE account_email = ?1", params![email])?;
        tx.execute("DELETE FROM sync_history WHERE account_email = ?1", params![email])?;
        tx.execute("DELETE FROM takeout_runs WHERE account_email = ?1", params![email])?;
        tx.execute("DELETE FROM locked_probe_pending WHERE account_email = ?1", params![email])?;
        tx.execute("DELETE FROM accounts WHERE email = ?1", params![email])?;
        if was_active {
            let next_email: Option<String> = tx
                .query_row(
                    "SELECT email FROM accounts ORDER BY email ASC LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(next) = next_email {
                tx.execute(
                    "UPDATE accounts SET is_active = 1 WHERE email = ?1",
                    params![next],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_accounts(&self) -> Result<Vec<AccountRecord>, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT email, has_mobile_auth, has_web_session, is_active, total_used, total_available, used_by_gphotos, last_synced_at
             FROM accounts ORDER BY is_active DESC, email ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(AccountRecord {
                email: r.get(0)?,
                has_mobile_auth: r.get::<_, i64>(1)? != 0,
                has_web_session: r.get::<_, i64>(2)? != 0,
                is_active: r.get::<_, i64>(3)? != 0,
                total_used: r.get(4)?,
                total_available: r.get(5)?,
                used_by_gphotos: r.get(6)?,
                last_synced_at: r.get(7)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn active_account(&self) -> Result<Option<AccountRecord>, DbError> {
        let list = self.list_accounts()?;
        Ok(list.into_iter().find(|a| a.is_active))
    }

    // ---------------- Media Items & Albums ----------------

    pub fn upsert_media_items(&self, account_email: &str, items: &[MediaItem]) -> Result<usize, DbError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let now = Self::now_ms();
        let mut count = 0;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO media_items (
                    account_email, media_key, dedup_key, thumb_url, res_width, res_height,
                    timestamp_ms, timezone_offset_ms, creation_timestamp_ms,
                    is_archived, is_favorite, is_video, duration_ms, is_live_photo, is_owned, updated_at
                ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)
                ON CONFLICT(media_key) DO UPDATE SET
                    dedup_key = CASE WHEN excluded.dedup_key != '' THEN excluded.dedup_key ELSE media_items.dedup_key END,
                    thumb_url = CASE WHEN excluded.thumb_url != '' THEN excluded.thumb_url ELSE media_items.thumb_url END,
                    res_width = CASE WHEN excluded.res_width > 0 THEN excluded.res_width ELSE media_items.res_width END,
                    res_height = CASE WHEN excluded.res_height > 0 THEN excluded.res_height ELSE media_items.res_height END,
                    timestamp_ms = CASE WHEN excluded.timestamp_ms > 0 THEN excluded.timestamp_ms ELSE media_items.timestamp_ms END,
                    timezone_offset_ms = excluded.timezone_offset_ms,
                    creation_timestamp_ms = CASE WHEN excluded.creation_timestamp_ms > 0 THEN excluded.creation_timestamp_ms ELSE media_items.creation_timestamp_ms END,
                    is_archived = excluded.is_archived,
                    is_favorite = excluded.is_favorite,
                    is_video = excluded.is_video,
                    duration_ms = excluded.duration_ms,
                    is_live_photo = excluded.is_live_photo,
                    is_owned = excluded.is_owned,
                    updated_at = excluded.updated_at",
            )?;
            for item in items {
                if item.media_key.is_empty() {
                    continue;
                }
                let dur = item.duration.unwrap_or(0);
                stmt.execute(params![
                    account_email,
                    item.media_key,
                    item.dedup_key.as_deref().unwrap_or(""),
                    item.thumb.as_deref().unwrap_or(""),
                    item.res_width.unwrap_or(0),
                    item.res_height.unwrap_or(0),
                    item.timestamp.unwrap_or(0),
                    item.timezone_offset.unwrap_or(25_200_000),
                    item.creation_timestamp.unwrap_or(0),
                    item.is_archived.unwrap_or(false) as i64,
                    item.is_favorite.unwrap_or(false) as i64,
                    (dur > 0) as i64,
                    dur,
                    item.is_live_photo.unwrap_or(false) as i64,
                    item.is_owned.unwrap_or(true) as i64,
                    now,
                ])?;
                count += 1;
            }
        }
        tx.commit()?;
        Ok(count)
    }

    pub fn update_media_enrichment(
        &self,
        media_key: &str,
        filename: Option<&str>,
        size_bytes: Option<i64>,
        takes_up_space: Option<bool>,
        space_taken: Option<i64>,
        is_original_quality: Option<bool>,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE media_items SET
                filename = COALESCE(?2, filename),
                size_bytes = COALESCE(?3, size_bytes),
                takes_up_space = COALESCE(?4, takes_up_space),
                space_taken = COALESCE(?5, space_taken),
                is_original_quality = COALESCE(?6, is_original_quality),
                updated_at = ?7
             WHERE media_key = ?1",
            params![
                media_key,
                filename,
                size_bytes,
                takes_up_space.map(|b| b as i64),
                space_taken,
                is_original_quality.map(|b| b as i64),
                Self::now_ms(),
            ],
        )?;
        Ok(())
    }

    pub fn update_media_enrichment_batch(
        &self,
        list: &[crate::rpc::types::BulkMediaInfo],
    ) -> Result<(), DbError> {
        if list.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let now = Self::now_ms();
        {
            let mut stmt = tx.prepare(
                "UPDATE media_items SET
                    filename = COALESCE(?2, filename),
                    size_bytes = COALESCE(?3, size_bytes),
                    takes_up_space = COALESCE(?4, takes_up_space, 0),
                    space_taken = COALESCE(?5, space_taken),
                    is_original_quality = COALESCE(?6, is_original_quality),
                    updated_at = ?7
                 WHERE media_key = ?1",
            )?;
            for info in list {
                stmt.execute(params![
                    info.media_key,
                    info.file_name,
                    info.size,
                    info.takes_up_space.map(|b| b as i64),
                    info.space_taken,
                    info.is_original_quality.map(|b| b as i64),
                    now,
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Marks keys that Google omitted from an `EWgK9e` batch response so they do not remain
    /// `takes_up_space IS NULL` and loop indefinitely on every sync.
    pub fn mark_enrichment_fallback(&self, media_keys: &[String]) -> Result<(), DbError> {
        if media_keys.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let now = Self::now_ms();
        {
            let mut stmt = tx.prepare(
                "UPDATE media_items SET
                    takes_up_space = COALESCE(takes_up_space, 0),
                    updated_at = ?2
                 WHERE media_key = ?1",
            )?;
            for mk in media_keys {
                stmt.execute(params![mk, now])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn update_media_hashes(
        &self,
        media_key: &str,
        sha1_hex: Option<&str>,
        dhash_hex: Option<&str>,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE media_items SET
                sha1_hex = COALESCE(?2, sha1_hex),
                dhash_hex = COALESCE(?3, dhash_hex)
             WHERE media_key = ?1",
            params![media_key, sha1_hex, dhash_hex],
        )?;
        Ok(())
    }

    pub fn delete_media_by_keys(&self, media_keys: &[String]) -> Result<(), DbError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for k in media_keys {
            tx.execute("DELETE FROM album_items WHERE media_key = ?1", params![k])?;
            tx.execute("DELETE FROM media_items WHERE media_key = ?1", params![k])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn upsert_albums(&self, account_email: &str, albums: &[Album]) -> Result<usize, DbError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut count = 0;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO albums (account_email, album_key, title, thumb_url, item_count, is_shared)
                 VALUES (?1,?2,?3,?4,?5,?6)
                 ON CONFLICT(album_key) DO UPDATE SET
                    title = excluded.title,
                    thumb_url = excluded.thumb_url,
                    item_count = excluded.item_count,
                    is_shared = excluded.is_shared",
            )?;
            for a in albums {
                if a.media_key.is_empty() {
                    continue;
                }
                stmt.execute(params![
                    account_email,
                    a.media_key,
                    a.title.as_deref().unwrap_or("Untitled"),
                    a.thumb.as_deref().unwrap_or(""),
                    a.item_count.unwrap_or(0),
                    a.is_shared.unwrap_or(false) as i64,
                ])?;
                count += 1;
            }
        }
        tx.commit()?;
        Ok(count)
    }

    pub fn set_album_membership(&self, album_key: &str, media_keys: &[String]) -> Result<(), DbError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM album_items WHERE album_key = ?1", params![album_key])?;
        {
            let mut stmt = tx.prepare(
                "INSERT OR IGNORE INTO album_items (album_key, media_key) VALUES (?1, ?2)",
            )?;
            for mk in media_keys {
                stmt.execute(params![album_key, mk])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_albums(&self, account_email: Option<&str>) -> Result<Vec<AlbumRecord>, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(email) = account_email {
            let mut stmt = conn.prepare(
                "SELECT account_email, album_key, title, thumb_url, item_count, is_shared
                 FROM albums WHERE account_email = ?1 ORDER BY title ASC",
            )?;
            let rows = stmt.query_map(params![email], |r| {
                Ok(AlbumRecord {
                    account_email: r.get(0)?,
                    album_key: r.get(1)?,
                    title: r.get(2)?,
                    thumb_url: r.get(3)?,
                    item_count: r.get(4)?,
                    is_shared: r.get::<_, i64>(5)? != 0,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT account_email, album_key, title, thumb_url, item_count, is_shared
                 FROM albums ORDER BY title ASC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(AlbumRecord {
                    account_email: r.get(0)?,
                    album_key: r.get(1)?,
                    title: r.get(2)?,
                    thumb_url: r.get(3)?,
                    item_count: r.get(4)?,
                    is_shared: r.get::<_, i64>(5)? != 0,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn add_items_to_album_local(
        &self,
        album_key: &str,
        media_keys: &[String],
    ) -> Result<(), DbError> {
        if media_keys.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut inserted = 0i64;
        {
            let mut stmt = tx.prepare(
                "INSERT OR IGNORE INTO album_items (album_key, media_key) VALUES (?1, ?2)",
            )?;
            for mk in media_keys {
                if !mk.trim().is_empty() {
                    inserted += stmt.execute(params![album_key, mk])? as i64;
                }
            }
        }
        let actual_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM album_items WHERE album_key = ?1",
            params![album_key],
            |r| r.get(0),
        )?;
        tx.execute(
            "UPDATE albums SET item_count = MAX(item_count + ?1, ?2) WHERE album_key = ?3",
            params![inserted, actual_count, album_key],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn prune_missing_media_for_account(
        &self,
        account_email: &str,
        seen_keys: &std::collections::HashSet<String>,
    ) -> Result<usize, DbError> {
        let mut conn = self.conn.lock().unwrap();
        let existing: Vec<String> = {
            let mut stmt = conn.prepare(
                "SELECT media_key FROM media_items WHERE account_email = ?1",
            )?;
            let rows = stmt.query_map(params![account_email], |r| r.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let to_remove: Vec<String> = existing
            .into_iter()
            .filter(|k| !seen_keys.contains(k))
            .collect();
        if to_remove.is_empty() {
            return Ok(0);
        }
        let tx = conn.transaction()?;
        {
            let mut del_media = tx.prepare("DELETE FROM media_items WHERE media_key = ?1")?;
            let mut del_album = tx.prepare("DELETE FROM album_items WHERE media_key = ?1")?;
            for mk in &to_remove {
                del_album.execute(params![mk])?;
                del_media.execute(params![mk])?;
            }
        }
        tx.commit()?;
        Ok(to_remove.len())
    }

    pub fn count_media_for_account(&self, account_email: &str) -> Result<i64, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM media_items WHERE account_email = ?1",
            params![account_email],
            |r| r.get(0),
        )?;
        Ok(count)
    }

    /// Returns `true` when every non-empty item in `items` already exists in SQLite for
    /// `account_email`, has been enriched (`takes_up_space IS NOT NULL`), and matches its
    /// timeline metadata (`timestamp_ms`, `is_archived`, `is_favorite`, `is_video`, `duration_ms`).
    pub fn has_unchanged_media_batch(
        &self,
        account_email: &str,
        items: &[MediaItem],
    ) -> Result<bool, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT timestamp_ms, is_archived, is_favorite, is_video, duration_ms, takes_up_space
             FROM media_items
             WHERE account_email = ?1 AND media_key = ?2",
        )?;
        let mut checked = 0usize;
        for item in items {
            if item.media_key.is_empty() {
                continue;
            }
            checked += 1;
            let row: Option<(i64, i64, i64, i64, i64, Option<i64>)> = stmt
                .query_row(params![account_email, item.media_key], |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                })
                .optional()?;
            let Some((ts, arch, fav, is_vid, dur, takes_space)) = row else {
                return Ok(false);
            };
            if takes_space.is_none() {
                return Ok(false);
            }
            let item_dur = item.duration.unwrap_or(0);
            let item_is_vid = (item_dur > 0) as i64;
            if ts != item.timestamp.unwrap_or(0)
                || arch != item.is_archived.unwrap_or(false) as i64
                || fav != item.is_favorite.unwrap_or(false) as i64
                || dur != item_dur
                || is_vid != item_is_vid
            {
                return Ok(false);
            }
        }
        Ok(checked > 0)
    }

    pub fn is_album_shared(&self, album_key: &str) -> Result<bool, DbError> {
        let conn = self.conn.lock().unwrap();
        let val: Option<i64> = conn
            .query_row(
                "SELECT is_shared FROM albums WHERE album_key = ?1",
                params![album_key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(val.unwrap_or(0) != 0)
    }

    pub fn remove_items_from_album_local(
        &self,
        album_key: &str,
        media_keys: &[String],
    ) -> Result<(), DbError> {
        if media_keys.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "DELETE FROM album_items WHERE album_key = ?1 AND media_key = ?2",
            )?;
            for mk in media_keys {
                stmt.execute(params![album_key, mk])?;
            }
        }
        let actual_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM album_items WHERE album_key = ?1",
            params![album_key],
            |r| r.get(0),
        )?;
        tx.execute(
            "UPDATE albums SET item_count = ?1 WHERE album_key = ?2",
            params![actual_count, album_key],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn delete_album_local(&self, album_key: &str) -> Result<(), DbError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM album_items WHERE album_key = ?1", params![album_key])?;
        tx.execute("DELETE FROM albums WHERE album_key = ?1", params![album_key])?;
        tx.commit()?;
        Ok(())
    }

    pub fn has_album_memberships(&self, album_key: &str) -> Result<bool, DbError> {
        let conn = self.conn.lock().unwrap();
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM album_items WHERE album_key = ?1 LIMIT 1",
                params![album_key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn get_albums_for_media(&self, media_key: &str) -> Result<Vec<String>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT album_key FROM album_items WHERE media_key = ?1")?;
        let rows = stmt.query_map(params![media_key], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn query_photos(&self, filter: &PhotoFilter) -> Result<PhotoQueryResult, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut clauses: Vec<String> = vec!["1=1".to_string()];
        let mut bind_values: Vec<rusqlite::types::Value> = Vec::new();

        if let Some(email) = &filter.account_email {
            if !email.trim().is_empty() {
                clauses.push(format!("m.account_email = ?{}", bind_values.len() + 1));
                bind_values.push(rusqlite::types::Value::Text(email.clone()));
            }
        }

        if let Some(mode) = &filter.mode {
            match mode.as_str() {
                "space_consuming" => clauses.push("m.takes_up_space = 1".to_string()),
                "free" => clauses.push("(m.takes_up_space = 0 OR m.takes_up_space IS NULL)".to_string()),
                "videos" => clauses.push("m.is_video = 1".to_string()),
                "favorites" => clauses.push("m.is_favorite = 1".to_string()),
                "archived" => clauses.push("m.is_archived = 1".to_string()),
                "missing_exif" => clauses.push("(m.timestamp_ms <= 0 OR m.timestamp_ms = m.creation_timestamp_ms)".to_string()),
                _ => {}
            }
        }

        if let Some(min_sz) = filter.min_size_bytes {
            if min_sz > 0 {
                clauses.push(format!("m.size_bytes >= ?{}", bind_values.len() + 1));
                bind_values.push(rusqlite::types::Value::Integer(min_sz));
            }
        }

        if let Some(max_sz) = filter.max_size_bytes {
            if max_sz > 0 {
                clauses.push(format!(
                    "(m.size_bytes > 0 AND m.size_bytes <= ?{})",
                    bind_values.len() + 1
                ));
                bind_values.push(rusqlite::types::Value::Integer(max_sz));
            }
        }

        if let Some(mt) = &filter.media_type {
            match mt.trim().to_ascii_lowercase().as_str() {
                "photo" | "image" => clauses.push("m.is_video = 0".to_string()),
                "video" => clauses.push("m.is_video = 1".to_string()),
                "live" => clauses.push("m.is_live_photo = 1".to_string()),
                _ => {}
            }
        }

        if let Some(q) = &filter.quality {
            match q.trim().to_ascii_lowercase().as_str() {
                "original" => clauses.push("m.is_original_quality = 1".to_string()),
                "storage_saver" | "saver" => clauses.push("m.is_original_quality = 0".to_string()),
                _ => {}
            }
        }

        if let Some(o) = &filter.owned {
            match o.trim().to_ascii_lowercase().as_str() {
                "owned" | "true" => clauses.push("m.is_owned = 1".to_string()),
                "shared" | "false" => clauses.push("m.is_owned = 0".to_string()),
                _ => {}
            }
        }

        if let Some(orient) = &filter.orientation {
            match orient.trim().to_ascii_lowercase().as_str() {
                "landscape" => {
                    clauses.push("(m.res_width > m.res_height AND m.res_height > 0)".to_string())
                }
                "portrait" => {
                    clauses.push("(m.res_height > m.res_width AND m.res_width > 0)".to_string())
                }
                "square" => {
                    clauses.push("(m.res_width = m.res_height AND m.res_width > 0)".to_string())
                }
                _ => {}
            }
        }

        if let Some(ext) = &filter.file_ext {
            let clean = ext.trim().trim_start_matches('.').to_ascii_lowercase();
            match clean.as_str() {
                "" => {}
                "jpg" | "jpeg" => clauses.push(
                    "(LOWER(m.filename) LIKE '%.jpg' OR LOWER(m.filename) LIKE '%.jpeg')"
                        .to_string(),
                ),
                "raw" => clauses.push(
                    "(LOWER(m.filename) LIKE '%.dng' OR LOWER(m.filename) LIKE '%.cr2' OR LOWER(m.filename) LIKE '%.cr3' OR LOWER(m.filename) LIKE '%.nef' OR LOWER(m.filename) LIKE '%.arw' OR LOWER(m.filename) LIKE '%.raf' OR LOWER(m.filename) LIKE '%.rw2')"
                        .to_string(),
                ),
                other if other.chars().all(|c| c.is_ascii_alphanumeric()) => {
                    clauses.push(format!("LOWER(m.filename) LIKE ?{}", bind_values.len() + 1));
                    bind_values.push(rusqlite::types::Value::Text(format!("%.{}", other)));
                }
                _ => {}
            }
        }

        if let Some(min_dur) = filter.min_duration_ms {
            if min_dur > 0 {
                clauses.push(format!("m.duration_ms >= ?{}", bind_values.len() + 1));
                bind_values.push(rusqlite::types::Value::Integer(min_dur));
            }
        }

        if let Some(max_dur) = filter.max_duration_ms {
            if max_dur > 0 {
                clauses.push(format!(
                    "(m.duration_ms > 0 AND m.duration_ms <= ?{})",
                    bind_values.len() + 1
                ));
                bind_values.push(rusqlite::types::Value::Integer(max_dur));
            }
        }

        if let Some(min_w) = filter.min_width {
            if min_w > 0 {
                clauses.push(format!("m.res_width >= ?{}", bind_values.len() + 1));
                bind_values.push(rusqlite::types::Value::Integer(min_w));
            }
        }

        if let Some(min_h) = filter.min_height {
            if min_h > 0 {
                clauses.push(format!("m.res_height >= ?{}", bind_values.len() + 1));
                bind_values.push(rusqlite::types::Value::Integer(min_h));
            }
        }

        if filter.favorites_only == Some(true) {
            clauses.push("m.is_favorite = 1".to_string());
        }

        if filter.exclude_archived == Some(true) {
            clauses.push("m.is_archived = 0".to_string());
        }

        if let Some(search) = &filter.search {
            let trimmed = search.trim();
            if !trimmed.is_empty() {
                clauses.push(format!("LOWER(m.filename) LIKE ?{}", bind_values.len() + 1));
                bind_values.push(rusqlite::types::Value::Text(format!("%{}%", trimmed.to_lowercase())));
            }
        }

        if filter.no_album_only == Some(true) || filter.album_key.as_deref() == Some("__none__") {
            clauses.push(
                "NOT EXISTS (SELECT 1 FROM album_items ai WHERE ai.media_key = m.media_key)"
                    .to_string(),
            );
        } else if let Some(album_key) = &filter.album_key {
            if !album_key.trim().is_empty() {
                clauses.push(format!(
                    "EXISTS (SELECT 1 FROM album_items ai WHERE ai.media_key = m.media_key AND ai.album_key = ?{})",
                    bind_values.len() + 1
                ));
                bind_values.push(rusqlite::types::Value::Text(album_key.clone()));
            }
        }

        let date_col = if filter
            .date_field
            .as_deref()
            .is_some_and(|s| s.eq_ignore_ascii_case("uploaded"))
        {
            "m.creation_timestamp_ms"
        } else {
            "m.timestamp_ms"
        };

        if let Some(from_ms) = filter.date_from_ms {
            clauses.push(format!("{date_col} >= ?{}", bind_values.len() + 1));
            bind_values.push(rusqlite::types::Value::Integer(from_ms));
        }

        if let Some(to_ms) = filter.date_to_ms {
            clauses.push(format!("{date_col} <= ?{}", bind_values.len() + 1));
            bind_values.push(rusqlite::types::Value::Integer(to_ms));
        }

        let where_sql = clauses.join(" AND ");
        let count_sql = format!("SELECT COUNT(*) FROM media_items m WHERE {where_sql}");
        let total: i64 = conn.query_row(
            &count_sql,
            rusqlite::params_from_iter(bind_values.iter()),
            |r| r.get(0),
        )?;

        let (total_space_consuming, bytes_space_consuming): (i64, i64) = if let Some(email) = &filter.account_email {
            if !email.is_empty() {
                conn.query_row(
                    "SELECT COUNT(*), COALESCE(SUM(CASE WHEN space_taken > 0 THEN space_taken ELSE size_bytes END), 0)
                     FROM media_items WHERE account_email = ?1 AND takes_up_space = 1",
                    params![email],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?
            } else {
                conn.query_row(
                    "SELECT COUNT(*), COALESCE(SUM(CASE WHEN space_taken > 0 THEN space_taken ELSE size_bytes END), 0)
                     FROM media_items WHERE takes_up_space = 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?
            }
        } else {
            conn.query_row(
                "SELECT COUNT(*), COALESCE(SUM(CASE WHEN space_taken > 0 THEN space_taken ELSE size_bytes END), 0)
                 FROM media_items WHERE takes_up_space = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?
        };

        let limit = filter.limit.unwrap_or(200).clamp(1, 2000);
        let offset = filter.offset.unwrap_or(0).max(0);
        let mut query_vals = bind_values;
        let limit_idx = query_vals.len() + 1;
        let offset_idx = query_vals.len() + 2;
        query_vals.push(rusqlite::types::Value::Integer(limit));
        query_vals.push(rusqlite::types::Value::Integer(offset));

        let order_sql = match filter
            .sort_by
            .as_deref()
            .unwrap_or("newest")
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "oldest" => "m.timestamp_ms ASC, m.media_key ASC",
            "largest" => "m.size_bytes DESC, m.timestamp_ms DESC",
            "smallest" => "CASE WHEN m.size_bytes > 0 THEN 0 ELSE 1 END ASC, m.size_bytes ASC, m.timestamp_ms DESC",
            "longest" => "m.duration_ms DESC, m.timestamp_ms DESC",
            "recently_uploaded" => "m.creation_timestamp_ms DESC, m.media_key ASC",
            "name_asc" => "LOWER(m.filename) ASC, m.media_key ASC",
            _ => "m.timestamp_ms DESC, m.media_key ASC",
        };

        let data_sql = format!(
            "SELECT m.account_email, m.media_key, m.dedup_key, m.filename, m.thumb_url,
                    m.res_width, m.res_height, m.timestamp_ms, m.timezone_offset_ms,
                    m.creation_timestamp_ms, m.size_bytes, m.takes_up_space, m.space_taken,
                    m.is_original_quality, m.is_archived, m.is_favorite, m.is_video,
                    m.duration_ms, m.is_live_photo, m.is_owned, m.sha1_hex, m.dhash_hex
             FROM media_items m
             WHERE {where_sql}
             ORDER BY {order_sql}
             LIMIT ?{limit_idx} OFFSET ?{offset_idx}"
        );

        let mut stmt = conn.prepare(&data_sql)?;
        let mut items: Vec<PhotoRecord> = stmt
            .query_map(rusqlite::params_from_iter(query_vals.iter()), |r| {
                Ok(PhotoRecord {
                    account_email: r.get(0)?,
                    media_key: r.get(1)?,
                    dedup_key: r.get(2)?,
                    filename: r.get(3)?,
                    thumb_url: r.get(4)?,
                    res_width: r.get(5)?,
                    res_height: r.get(6)?,
                    timestamp_ms: r.get(7)?,
                    timezone_offset_ms: r.get(8)?,
                    creation_timestamp_ms: r.get(9)?,
                    size_bytes: r.get(10)?,
                    takes_up_space: r.get::<_, Option<i64>>(11)?.map(|v| v != 0),
                    space_taken: r.get(12)?,
                    is_original_quality: r.get::<_, Option<i64>>(13)?.map(|v| v != 0),
                    is_archived: r.get::<_, i64>(14)? != 0,
                    is_favorite: r.get::<_, i64>(15)? != 0,
                    is_video: r.get::<_, i64>(16)? != 0,
                    duration_ms: r.get(17)?,
                    is_live_photo: r.get::<_, i64>(18)? != 0,
                    is_owned: r.get::<_, i64>(19)? != 0,
                    sha1_hex: r.get(20)?,
                    dhash_hex: r.get(21)?,
                    albums: Vec::new(),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        drop(stmt);
        // Batched album membership lookup (eliminates N+1 per-item queries)
        if !items.is_empty() {
            let mut map: std::collections::HashMap<String, Vec<String>> =
                std::collections::HashMap::new();
            for chunk in items.chunks(400) {
                let placeholders = (1..=chunk.len())
                    .map(|i| format!("?{i}"))
                    .collect::<Vec<_>>()
                    .join(",");
                let sql = format!(
                    "SELECT media_key, album_key FROM album_items WHERE media_key IN ({placeholders})"
                );
                let mut album_stmt = conn.prepare(&sql)?;
                let vals: Vec<rusqlite::types::Value> = chunk
                    .iter()
                    .map(|it| rusqlite::types::Value::Text(it.media_key.clone()))
                    .collect();
                let rows = album_stmt.query_map(rusqlite::params_from_iter(vals.iter()), |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?;
                for row in rows.flatten() {
                    map.entry(row.0).or_default().push(row.1);
                }
            }
            for item in &mut items {
                if let Some(keys) = map.remove(&item.media_key) {
                    item.albums = keys;
                }
            }
        }

        Ok(PhotoQueryResult {
            items,
            total,
            total_space_consuming,
            bytes_space_consuming,
        })
    }

    pub fn find_duplicate_groups(&self, account_email: &str) -> Result<DuplicateScanResult, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT m.account_email, m.media_key, m.dedup_key, m.filename, m.thumb_url,
                    m.res_width, m.res_height, m.timestamp_ms, m.timezone_offset_ms,
                    m.creation_timestamp_ms, m.size_bytes, m.takes_up_space, m.space_taken,
                    m.is_original_quality, m.is_archived, m.is_favorite, m.is_video,
                    m.duration_ms, m.is_live_photo, m.is_owned, m.sha1_hex, m.dhash_hex
             FROM media_items m
             WHERE m.account_email = ?1",
        )?;
        let mut all_items: Vec<PhotoRecord> = stmt
            .query_map(params![account_email], |r| {
                Ok(PhotoRecord {
                    account_email: r.get(0)?,
                    media_key: r.get(1)?,
                    dedup_key: r.get(2)?,
                    filename: r.get(3)?,
                    thumb_url: r.get(4)?,
                    res_width: r.get(5)?,
                    res_height: r.get(6)?,
                    timestamp_ms: r.get(7)?,
                    timezone_offset_ms: r.get(8)?,
                    creation_timestamp_ms: r.get(9)?,
                    size_bytes: r.get(10)?,
                    takes_up_space: r.get::<_, Option<i64>>(11)?.map(|v| v != 0),
                    space_taken: r.get(12)?,
                    is_original_quality: r.get::<_, Option<i64>>(13)?.map(|v| v != 0),
                    is_archived: r.get::<_, i64>(14)? != 0,
                    is_favorite: r.get::<_, i64>(15)? != 0,
                    is_video: r.get::<_, i64>(16)? != 0,
                    duration_ms: r.get(17)?,
                    is_live_photo: r.get::<_, i64>(18)? != 0,
                    is_owned: r.get::<_, i64>(19)? != 0,
                    sha1_hex: r.get(20)?,
                    dhash_hex: r.get(21)?,
                    albums: Vec::new(),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);

        if !all_items.is_empty() {
            let mut album_map: std::collections::HashMap<String, Vec<String>> =
                std::collections::HashMap::new();
            for chunk in all_items.chunks(400) {
                let placeholders = (1..=chunk.len())
                    .map(|i| format!("?{i}"))
                    .collect::<Vec<_>>()
                    .join(",");
                let sql = format!(
                    "SELECT media_key, album_key FROM album_items WHERE media_key IN ({placeholders})"
                );
                let mut album_stmt = conn.prepare(&sql)?;
                let vals: Vec<rusqlite::types::Value> = chunk
                    .iter()
                    .map(|it| rusqlite::types::Value::Text(it.media_key.clone()))
                    .collect();
                let rows = album_stmt.query_map(rusqlite::params_from_iter(vals.iter()), |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?;
                for row in rows.flatten() {
                    album_map.entry(row.0).or_default().push(row.1);
                }
            }
            for item in &mut all_items {
                if let Some(keys) = album_map.remove(&item.media_key) {
                    item.albums = keys;
                }
            }
        }
        drop(conn);

        let scanned_items = all_items.len();
        let mut used_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut groups: Vec<DuplicateGroup> = Vec::new();
        let mut next_group_id = 1usize;

        let finalize_group = |mut items: Vec<PhotoRecord>, reason: &str, id: String| -> DuplicateGroup {
            items.sort_by(|a, b| {
                let qa = if a.takes_up_space == Some(false) { 0 } else { 1 };
                let qb = if b.takes_up_space == Some(false) { 0 } else { 1 };
                let oa = if a.is_original_quality == Some(true) { 0 } else { 1 };
                let ob = if b.is_original_quality == Some(true) { 0 } else { 1 };
                let fa = if a.is_favorite { 0 } else { 1 };
                let fb = if b.is_favorite { 0 } else { 1 };
                let area_a = a.res_width.max(0) * a.res_height.max(0);
                let area_b = b.res_width.max(0) * b.res_height.max(0);
                qa.cmp(&qb)
                    .then_with(|| oa.cmp(&ob))
                    .then_with(|| fa.cmp(&fb))
                    .then_with(|| b.albums.len().cmp(&a.albums.len()))
                    .then_with(|| area_b.cmp(&area_a))
                    .then_with(|| a.creation_timestamp_ms.cmp(&b.creation_timestamp_ms))
                    .then_with(|| a.media_key.cmp(&b.media_key))
            });
            let recommended_keep_key = items[0].media_key.clone();
            let reclaimable_bytes: i64 = items[1..]
                .iter()
                .map(|i| if i.space_taken > 0 { i.space_taken } else { i.size_bytes.max(0) })
                .sum();
            DuplicateGroup {
                id,
                reason: reason.to_string(),
                items,
                reclaimable_bytes,
                recommended_keep_key,
            }
        };

        // Pass 1a: exact SHA-1
        let mut by_sha1: std::collections::HashMap<String, Vec<PhotoRecord>> =
            std::collections::HashMap::new();
        for item in &all_items {
            if let Some(sha) = item.sha1_hex.as_deref() {
                let s = sha.trim().to_ascii_lowercase();
                if !s.is_empty() {
                    by_sha1.entry(s).or_default().push(item.clone());
                }
            }
        }
        for (_k, list) in by_sha1 {
            if list.len() >= 2 {
                for it in &list {
                    used_keys.insert(it.media_key.clone());
                }
                groups.push(finalize_group(list, "exact_hash", format!("dup-{next_group_id}")));
                next_group_id += 1;
            }
        }

        // Pass 1b: perceptual dHash
        let mut by_dhash: std::collections::HashMap<String, Vec<PhotoRecord>> =
            std::collections::HashMap::new();
        for item in &all_items {
            if used_keys.contains(&item.media_key) {
                continue;
            }
            if let Some(dh) = item.dhash_hex.as_deref() {
                let s = dh.trim().to_ascii_lowercase();
                if !s.is_empty() {
                    by_dhash.entry(s).or_default().push(item.clone());
                }
            }
        }
        for (_k, list) in by_dhash {
            if list.len() >= 2 {
                for it in &list {
                    used_keys.insert(it.media_key.clone());
                }
                groups.push(finalize_group(list, "exact_hash", format!("dup-{next_group_id}")));
                next_group_id += 1;
            }
        }

        // Pass 2: same filename (case-insensitive) + same exact byte size
        let mut by_name_size: std::collections::HashMap<(String, i64), Vec<PhotoRecord>> =
            std::collections::HashMap::new();
        for item in &all_items {
            if used_keys.contains(&item.media_key) {
                continue;
            }
            let name = item.filename.trim().to_ascii_lowercase();
            if !name.is_empty() && item.size_bytes > 0 {
                by_name_size
                    .entry((name, item.size_bytes))
                    .or_default()
                    .push(item.clone());
            }
        }
        for (_k, list) in by_name_size {
            if list.len() >= 2 {
                for it in &list {
                    used_keys.insert(it.media_key.clone());
                }
                groups.push(finalize_group(list, "same_file_size", format!("dup-{next_group_id}")));
                next_group_id += 1;
            }
        }

        // Pass 3: same resolution + exact byte size + same 2-second capture bucket
        let mut by_res_time: std::collections::HashMap<(i64, i64, i64, i64), Vec<PhotoRecord>> =
            std::collections::HashMap::new();
        for item in &all_items {
            if used_keys.contains(&item.media_key) {
                continue;
            }
            if item.res_width > 0
                && item.res_height > 0
                && item.size_bytes > 0
                && item.timestamp_ms > 0
            {
                by_res_time
                    .entry((
                        item.res_width,
                        item.res_height,
                        item.size_bytes,
                        item.timestamp_ms / 2000,
                    ))
                    .or_default()
                    .push(item.clone());
            }
        }
        for (_k, list) in by_res_time {
            if list.len() >= 2 {
                for it in &list {
                    used_keys.insert(it.media_key.clone());
                }
                groups.push(finalize_group(
                    list,
                    "same_resolution_time",
                    format!("dup-{next_group_id}"),
                ));
                next_group_id += 1;
            }
        }

        groups.sort_by(|a, b| {
            b.reclaimable_bytes
                .cmp(&a.reclaimable_bytes)
                .then_with(|| b.items.len().cmp(&a.items.len()))
        });

        let total_duplicate_items: usize = groups.iter().map(|g| g.items.len().saturating_sub(1)).sum();
        let total_wasted_bytes: i64 = groups.iter().map(|g| g.reclaimable_bytes).sum();

        Ok(DuplicateScanResult {
            groups,
            total_duplicate_items,
            total_wasted_bytes,
            scanned_items,
        })
    }

    /// Lightweight duplicate count & wasted-bytes calculation for sidebar badges.
    /// Avoids loading thumb URLs, dedup keys, album memberships, or returning full group arrays.
    pub fn get_duplicate_summary(&self, account_email: &str) -> Result<DuplicateSummary, DbError> {
        #[derive(Clone)]
        struct LiteDupRow {
            media_key: String,
            sha1_hex: Option<String>,
            dhash_hex: Option<String>,
            filename: String,
            size_bytes: i64,
            space_taken: i64,
            takes_up_space: Option<bool>,
            res_width: i64,
            res_height: i64,
            timestamp_ms: i64,
            is_original_quality: Option<bool>,
            is_favorite: bool,
            creation_timestamp_ms: i64,
        }

        let conn = self.read_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT m.media_key, m.sha1_hex, m.dhash_hex, m.filename, m.size_bytes,
                    m.space_taken, m.takes_up_space, m.res_width, m.res_height,
                    m.timestamp_ms, m.is_original_quality, m.is_favorite, m.creation_timestamp_ms
             FROM media_items m
             WHERE m.account_email = ?1",
        )?;
        let rows: Vec<LiteDupRow> = stmt
            .query_map(params![account_email], |r| {
                Ok(LiteDupRow {
                    media_key: r.get(0)?,
                    sha1_hex: r.get(1)?,
                    dhash_hex: r.get(2)?,
                    filename: r.get(3)?,
                    size_bytes: r.get(4)?,
                    space_taken: r.get(5)?,
                    takes_up_space: r.get::<_, Option<i64>>(6)?.map(|v| v != 0),
                    res_width: r.get(7)?,
                    res_height: r.get(8)?,
                    timestamp_ms: r.get(9)?,
                    is_original_quality: r.get::<_, Option<i64>>(10)?.map(|v| v != 0),
                    is_favorite: r.get::<_, i64>(11)? != 0,
                    creation_timestamp_ms: r.get(12)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        drop(conn);

        let mut used: std::collections::HashSet<usize> = std::collections::HashSet::new();
        let mut total_duplicate_items: usize = 0;
        let mut total_wasted_bytes: i64 = 0;

        let mut accumulate = |used: &mut std::collections::HashSet<usize>, mut indices: Vec<usize>| {
            if indices.len() < 2 {
                return;
            }
            for &idx in &indices {
                used.insert(idx);
            }
            indices.sort_by(|&ia, &ib| {
                let a = &rows[ia];
                let b = &rows[ib];
                let qa = if a.takes_up_space == Some(false) { 0 } else { 1 };
                let qb = if b.takes_up_space == Some(false) { 0 } else { 1 };
                let oa = if a.is_original_quality == Some(true) { 0 } else { 1 };
                let ob = if b.is_original_quality == Some(true) { 0 } else { 1 };
                let fa = if a.is_favorite { 0 } else { 1 };
                let fb = if b.is_favorite { 0 } else { 1 };
                let area_a = a.res_width.max(0) * a.res_height.max(0);
                let area_b = b.res_width.max(0) * b.res_height.max(0);
                qa.cmp(&qb)
                    .then_with(|| oa.cmp(&ob))
                    .then_with(|| fa.cmp(&fb))
                    .then_with(|| area_b.cmp(&area_a))
                    .then_with(|| a.creation_timestamp_ms.cmp(&b.creation_timestamp_ms))
                    .then_with(|| a.media_key.cmp(&b.media_key))
            });
            total_duplicate_items += indices.len() - 1;
            for &idx in &indices[1..] {
                let it = &rows[idx];
                total_wasted_bytes += if it.space_taken > 0 {
                    it.space_taken
                } else {
                    it.size_bytes.max(0)
                };
            }
        };

        // Pass 1a: exact SHA-1
        let mut by_sha1: std::collections::HashMap<String, Vec<usize>> =
            std::collections::HashMap::new();
        for (idx, it) in rows.iter().enumerate() {
            if let Some(sha) = it.sha1_hex.as_deref() {
                let s = sha.trim().to_ascii_lowercase();
                if !s.is_empty() {
                    by_sha1.entry(s).or_default().push(idx);
                }
            }
        }
        for (_, list) in by_sha1 {
            accumulate(&mut used, list);
        }

        // Pass 1b: perceptual dHash
        let mut by_dhash: std::collections::HashMap<String, Vec<usize>> =
            std::collections::HashMap::new();
        for (idx, it) in rows.iter().enumerate() {
            if used.contains(&idx) {
                continue;
            }
            if let Some(dh) = it.dhash_hex.as_deref() {
                let s = dh.trim().to_ascii_lowercase();
                if !s.is_empty() {
                    by_dhash.entry(s).or_default().push(idx);
                }
            }
        }
        for (_, list) in by_dhash {
            accumulate(&mut used, list);
        }

        // Pass 2: same filename (case-insensitive) + same exact byte size
        let mut by_name_size: std::collections::HashMap<(String, i64), Vec<usize>> =
            std::collections::HashMap::new();
        for (idx, it) in rows.iter().enumerate() {
            if used.contains(&idx) {
                continue;
            }
            let name = it.filename.trim().to_ascii_lowercase();
            if !name.is_empty() && it.size_bytes > 0 {
                by_name_size
                    .entry((name, it.size_bytes))
                    .or_default()
                    .push(idx);
            }
        }
        for (_, list) in by_name_size {
            accumulate(&mut used, list);
        }

        // Pass 3: same resolution + exact byte size + same 2-second capture bucket
        let mut by_res_time: std::collections::HashMap<(i64, i64, i64, i64), Vec<usize>> =
            std::collections::HashMap::new();
        for (idx, it) in rows.iter().enumerate() {
            if used.contains(&idx) {
                continue;
            }
            if it.res_width > 0 && it.res_height > 0 && it.size_bytes > 0 && it.timestamp_ms > 0 {
                by_res_time
                    .entry((it.res_width, it.res_height, it.size_bytes, it.timestamp_ms / 2000))
                    .or_default()
                    .push(idx);
            }
        }
        for (_, list) in by_res_time {
            accumulate(&mut used, list);
        }

        Ok(DuplicateSummary {
            total_duplicate_items,
            total_wasted_bytes,
        })
    }

    pub fn list_space_consuming_keys(&self, account_email: &str) -> Result<Vec<PhotoRecord>, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT m.account_email, m.media_key, m.dedup_key, m.filename, m.thumb_url,
                    m.res_width, m.res_height, m.timestamp_ms, m.timezone_offset_ms,
                    m.creation_timestamp_ms, m.size_bytes, m.takes_up_space, m.space_taken,
                    m.is_original_quality, m.is_archived, m.is_favorite, m.is_video,
                    m.duration_ms, m.is_live_photo, m.is_owned, m.sha1_hex, m.dhash_hex
             FROM media_items m
             WHERE m.account_email = ?1 AND m.takes_up_space = 1
             ORDER BY m.space_taken DESC, m.size_bytes DESC, m.timestamp_ms DESC",
        )?;
        let mut items: Vec<PhotoRecord> = stmt
            .query_map(params![account_email], |r| {
                Ok(PhotoRecord {
                    account_email: r.get(0)?,
                    media_key: r.get(1)?,
                    dedup_key: r.get(2)?,
                    filename: r.get(3)?,
                    thumb_url: r.get(4)?,
                    res_width: r.get(5)?,
                    res_height: r.get(6)?,
                    timestamp_ms: r.get(7)?,
                    timezone_offset_ms: r.get(8)?,
                    creation_timestamp_ms: r.get(9)?,
                    size_bytes: r.get(10)?,
                    takes_up_space: r.get::<_, Option<i64>>(11)?.map(|v| v != 0),
                    space_taken: r.get(12)?,
                    is_original_quality: r.get::<_, Option<i64>>(13)?.map(|v| v != 0),
                    is_archived: r.get::<_, i64>(14)? != 0,
                    is_favorite: r.get::<_, i64>(15)? != 0,
                    is_video: r.get::<_, i64>(16)? != 0,
                    duration_ms: r.get(17)?,
                    is_live_photo: r.get::<_, i64>(18)? != 0,
                    is_owned: r.get::<_, i64>(19)? != 0,
                    sha1_hex: r.get(20)?,
                    dhash_hex: r.get(21)?,
                    albums: Vec::new(),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);

        if !items.is_empty() {
            let mut album_map: std::collections::HashMap<String, Vec<String>> =
                std::collections::HashMap::new();
            let mut alb_stmt = conn.prepare(
                "SELECT a.media_key, a.album_key
                 FROM album_items a
                 JOIN media_items m ON m.media_key = a.media_key
                 WHERE m.account_email = ?1 AND m.takes_up_space = 1",
            )?;
            let rows = alb_stmt.query_map(params![account_email], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in rows.flatten() {
                album_map.entry(row.0).or_default().push(row.1);
            }
            for item in &mut items {
                if let Some(keys) = album_map.remove(&item.media_key) {
                    item.albums = keys;
                }
            }
        }
        Ok(items)
    }

    pub fn get_media_record(&self, media_key: &str) -> Result<Option<PhotoRecord>, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut item = conn
            .query_row(
                "SELECT m.account_email, m.media_key, m.dedup_key, m.filename, m.thumb_url,
                        m.res_width, m.res_height, m.timestamp_ms, m.timezone_offset_ms,
                        m.creation_timestamp_ms, m.size_bytes, m.takes_up_space, m.space_taken,
                        m.is_original_quality, m.is_archived, m.is_favorite, m.is_video,
                        m.duration_ms, m.is_live_photo, m.is_owned, m.sha1_hex, m.dhash_hex
                 FROM media_items m WHERE m.media_key = ?1",
                params![media_key],
                |r| {
                    Ok(PhotoRecord {
                        account_email: r.get(0)?,
                        media_key: r.get(1)?,
                        dedup_key: r.get(2)?,
                        filename: r.get(3)?,
                        thumb_url: r.get(4)?,
                        res_width: r.get(5)?,
                        res_height: r.get(6)?,
                        timestamp_ms: r.get(7)?,
                        timezone_offset_ms: r.get(8)?,
                        creation_timestamp_ms: r.get(9)?,
                        size_bytes: r.get(10)?,
                        takes_up_space: r.get::<_, Option<i64>>(11)?.map(|v| v != 0),
                        space_taken: r.get(12)?,
                        is_original_quality: r.get::<_, Option<i64>>(13)?.map(|v| v != 0),
                        is_archived: r.get::<_, i64>(14)? != 0,
                        is_favorite: r.get::<_, i64>(15)? != 0,
                        is_video: r.get::<_, i64>(16)? != 0,
                        duration_ms: r.get(17)?,
                        is_live_photo: r.get::<_, i64>(18)? != 0,
                        is_owned: r.get::<_, i64>(19)? != 0,
                        sha1_hex: r.get(20)?,
                        dhash_hex: r.get(21)?,
                        albums: Vec::new(),
                    })
                },
            )
            .optional()?;
        if let Some(ref mut rec) = item {
            let mut stmt = conn.prepare(
                "SELECT album_key FROM album_items WHERE media_key = ?1",
            )?;
            let albums = stmt
                .query_map(params![media_key], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rec.albums = albums;
        }
        Ok(item)
    }

    pub fn get_media_filename(&self, media_key: &str) -> Result<Option<String>, DbError> {
        let conn = self.conn.lock().unwrap();
        let name = conn
            .query_row(
                "SELECT filename FROM media_items WHERE media_key = ?1",
                params![media_key],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        Ok(name.filter(|s| !s.trim().is_empty()))
    }

    pub fn get_media_thumb(&self, media_key: &str) -> Result<Option<(String, String)>, DbError> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT account_email, thumb_url FROM media_items WHERE media_key = ?1",
                params![media_key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        if row.is_some() {
            return Ok(row);
        }
        // Fallback to album cover thumbnails so Albums grid shares the same proxy/cache
        let album_row = conn
            .query_row(
                "SELECT account_email, thumb_url FROM albums WHERE album_key = ?1",
                params![media_key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        Ok(album_row)
    }

    pub fn set_media_favorite(&self, media_keys: &[String], favorite: bool) -> Result<(), DbError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for mk in media_keys {
            tx.execute(
                "UPDATE media_items SET is_favorite = ?2 WHERE media_key = ?1",
                params![mk, favorite as i64],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn set_media_archived(&self, media_keys: &[String], archived: bool) -> Result<(), DbError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for mk in media_keys {
            tx.execute(
                "UPDATE media_items SET is_archived = ?2 WHERE media_key = ?1",
                params![mk, archived as i64],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn update_media_timestamp(
        &self,
        media_key: &str,
        timestamp_ms: i64,
        timezone_offset_ms: i64,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE media_items SET timestamp_ms = ?2, timezone_offset_ms = ?3 WHERE media_key = ?1",
            params![media_key, timestamp_ms, timezone_offset_ms],
        )?;
        Ok(())
    }

    pub fn get_space_consuming_stats(&self, account_email: Option<&str>) -> Result<(i64, i64), DbError> {
        let conn = self.read_conn.lock().unwrap();
        let res = if let Some(email) = account_email.filter(|s| !s.trim().is_empty()) {
            conn.query_row(
                "SELECT COUNT(*), COALESCE(SUM(CASE WHEN space_taken > 0 THEN space_taken ELSE size_bytes END), 0)
                 FROM media_items WHERE account_email = ?1 AND takes_up_space = 1",
                params![email],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?
        } else {
            conn.query_row(
                "SELECT COUNT(*), COALESCE(SUM(CASE WHEN space_taken > 0 THEN space_taken ELSE size_bytes END), 0)
                 FROM media_items WHERE takes_up_space = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?
        };
        Ok(res)
    }

    pub fn list_space_consuming_media_keys(&self, account_email: &str) -> Result<Vec<String>, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT media_key FROM media_items
             WHERE account_email = ?1 AND takes_up_space = 1
             ORDER BY timestamp_ms DESC",
        )?;
        let rows = stmt.query_map(params![account_email], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn clear_space_consuming_for_account(&self, account_email: &str) -> Result<usize, DbError> {
        let conn = self.conn.lock().unwrap();
        let now = Self::now_ms();
        let updated = conn.execute(
            "UPDATE media_items SET takes_up_space = 0, space_taken = 0, updated_at = ?2
             WHERE account_email = ?1 AND takes_up_space = 1",
            params![account_email, now],
        )?;
        Ok(updated)
    }

    pub fn list_keys_needing_enrichment(&self, account_email: &str, limit: i64) -> Result<Vec<String>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT media_key FROM media_items
             WHERE account_email = ?1 AND takes_up_space IS NULL
             ORDER BY timestamp_ms DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![account_email, limit], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    // ---------------- Per-Account SHA-1 Index ----------------

    pub fn has_sha1_for_account(&self, account_email: &str, sha1_hex: &str) -> Result<bool, DbError> {
        let conn = self.conn.lock().unwrap();
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM account_sha1_index WHERE account_email = ?1 AND sha1_hex = ?2",
                params![account_email, sha1_hex],
                |r| r.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn has_sha1(&self, sha1_hex: &str) -> Result<bool, DbError> {
        let conn = self.conn.lock().unwrap();
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM account_sha1_index WHERE sha1_hex = ?1",
                params![sha1_hex],
                |r| r.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn insert_sha1(
        &self,
        sha1_hex: &str,
        account_email: &str,
        media_key: Option<&str>,
        filename: &str,
        source_label: &str,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        let now = Self::now_ms();
        conn.execute(
            "INSERT OR IGNORE INTO account_sha1_index (account_email, sha1_hex, media_key, filename, source_label, indexed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![account_email, sha1_hex, media_key, filename, source_label, now],
        )?;
        let _ = conn.execute(
            "INSERT OR IGNORE INTO sha1_index (sha1_hex, account_email, media_key, filename, source_label, indexed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![sha1_hex, account_email, media_key, filename, source_label, now],
        );
        Ok(())
    }

    // ---------------- Sync Folders ----------------

    pub fn add_sync_folder(&self, rec: &SyncFolderRecord) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO sync_folders (id, account_email, folder_path, enabled, recursive, create_album, delete_after_upload, exclude_globs, last_scan_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
             ON CONFLICT(account_email, folder_path) DO UPDATE SET
                enabled = excluded.enabled,
                recursive = excluded.recursive,
                create_album = excluded.create_album,
                delete_after_upload = excluded.delete_after_upload,
                exclude_globs = excluded.exclude_globs",
            params![
                rec.id,
                rec.account_email,
                rec.folder_path,
                rec.enabled as i64,
                rec.recursive as i64,
                rec.create_album as i64,
                rec.delete_after_upload as i64,
                rec.exclude_globs,
                rec.last_scan_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_sync_folders(&self, account_email: Option<&str>) -> Result<Vec<SyncFolderRecord>, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(email) = account_email.filter(|s| !s.trim().is_empty()) {
            let mut stmt = conn.prepare(
                "SELECT id, account_email, folder_path, enabled, recursive, create_album, delete_after_upload, exclude_globs, last_scan_at
                 FROM sync_folders WHERE account_email = ?1 ORDER BY folder_path ASC",
            )?;
            let rows = stmt.query_map(params![email], |r| {
                Ok(SyncFolderRecord {
                    id: r.get(0)?,
                    account_email: r.get(1)?,
                    folder_path: r.get(2)?,
                    enabled: r.get::<_, i64>(3)? != 0,
                    recursive: r.get::<_, i64>(4)? != 0,
                    create_album: r.get::<_, i64>(5)? != 0,
                    delete_after_upload: r.get::<_, i64>(6)? != 0,
                    exclude_globs: r.get(7)?,
                    last_scan_at: r.get(8)?,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, account_email, folder_path, enabled, recursive, create_album, delete_after_upload, exclude_globs, last_scan_at
                 FROM sync_folders ORDER BY account_email ASC, folder_path ASC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(SyncFolderRecord {
                    id: r.get(0)?,
                    account_email: r.get(1)?,
                    folder_path: r.get(2)?,
                    enabled: r.get::<_, i64>(3)? != 0,
                    recursive: r.get::<_, i64>(4)? != 0,
                    create_album: r.get::<_, i64>(5)? != 0,
                    delete_after_upload: r.get::<_, i64>(6)? != 0,
                    exclude_globs: r.get(7)?,
                    last_scan_at: r.get(8)?,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn set_sync_folder_enabled(&self, id: &str, enabled: bool) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute("UPDATE sync_folders SET enabled = ?2 WHERE id = ?1", params![id, enabled as i64])?;
        Ok(())
    }

    pub fn remove_sync_folder(&self, id: &str) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM sync_folders WHERE id = ?1", params![id])?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_sync_history(
        &self,
        account_email: &str,
        folder_id: &str,
        file_path: &str,
        sha1_hex: &str,
        status: &str,
        media_key: Option<&str>,
        error: Option<&str>,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO sync_history (account_email, folder_id, file_path, sha1_hex, status, media_key, error, uploaded_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![account_email, folder_id, file_path, sha1_hex, status, media_key, error, Self::now_ms()],
        )?;
        conn.execute(
            "UPDATE sync_folders SET last_scan_at = ?2 WHERE id = ?1",
            params![folder_id, Self::now_ms()],
        )?;
        Ok(())
    }

    pub fn list_sync_history(&self, account_email: Option<&str>, limit: i64) -> Result<Vec<SyncHistoryRecord>, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(email) = account_email.filter(|s| !s.trim().is_empty()) {
            let mut stmt = conn.prepare(
                "SELECT id, account_email, folder_id, file_path, sha1_hex, status, media_key, error, uploaded_at
                 FROM sync_history WHERE account_email = ?1 ORDER BY id DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![email, limit], |r| {
                Ok(SyncHistoryRecord {
                    id: r.get(0)?,
                    account_email: r.get(1)?,
                    folder_id: r.get(2)?,
                    file_path: r.get(3)?,
                    sha1_hex: r.get(4)?,
                    status: r.get(5)?,
                    media_key: r.get(6)?,
                    error: r.get(7)?,
                    uploaded_at: r.get(8)?,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, account_email, folder_id, file_path, sha1_hex, status, media_key, error, uploaded_at
                 FROM sync_history ORDER BY id DESC LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![limit], |r| {
                Ok(SyncHistoryRecord {
                    id: r.get(0)?,
                    account_email: r.get(1)?,
                    folder_id: r.get(2)?,
                    file_path: r.get(3)?,
                    sha1_hex: r.get(4)?,
                    status: r.get(5)?,
                    media_key: r.get(6)?,
                    error: r.get(7)?,
                    uploaded_at: r.get(8)?,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    /// Removes a single Sync Activity history row (never touches cloud or local files).
    pub fn delete_sync_history_entry(&self, id: i64) -> Result<bool, DbError> {
        let conn = self.conn.lock().unwrap();
        let affected = conn.execute("DELETE FROM sync_history WHERE id = ?1", params![id])?;
        Ok(affected > 0)
    }

    /// Clears Sync Activity history rows for an account (or all if omitted).
    pub fn clear_sync_history(&self, account_email: Option<&str>) -> Result<usize, DbError> {
        let conn = self.conn.lock().unwrap();
        let affected = if let Some(email) = account_email.filter(|s| !s.trim().is_empty()) {
            conn.execute("DELETE FROM sync_history WHERE account_email = ?1", params![email])?
        } else {
            conn.execute("DELETE FROM sync_history", [])?
        };
        Ok(affected)
    }

    // ---------------- Reclaimer ----------------

    fn auto_reclaim_job_name(items: &[PhotoRecord], is_locked: bool, now_ms: i64) -> String {
        let date_label = chrono::DateTime::from_timestamp_millis(now_ms)
            .map(|dt| dt.format("%Y-%m-%d").to_string())
            .unwrap_or_else(|| "Reclaim".to_string());
        let n = items.len();
        if n == 1 {
            let fname = items[0].filename.trim();
            if !fname.is_empty() {
                let short: String = fname.chars().take(36).collect();
                return if is_locked {
                    format!("Locked · {short}")
                } else {
                    short
                };
            }
        }
        if is_locked {
            return format!("Locked Folder ({n}) · {date_label}");
        }
        let video_count = items.iter().filter(|i| i.is_video).count();
        if n > 0 && video_count == n {
            format!("Videos ({n}) · {date_label}")
        } else if n > 0 && video_count == 0 {
            format!("Photos ({n}) · {date_label}")
        } else {
            format!("Library ({n}) · {date_label}")
        }
    }

    fn fallback_job_name(total_items: i64, has_locked: bool, created_at: i64) -> String {
        let date_label = chrono::DateTime::from_timestamp_millis(created_at)
            .map(|dt| dt.format("%Y-%m-%d").to_string())
            .unwrap_or_else(|| "Reclaim".to_string());
        if has_locked {
            format!("Locked Folder ({total_items}) · {date_label}")
        } else {
            format!("Library ({total_items}) · {date_label}")
        }
    }

    pub fn create_reclaim_job(&self, account_email: &str, items: &[PhotoRecord]) -> Result<ReclaimJobRecord, DbError> {
        self.create_reclaim_job_with_locked(account_email, items, false)
    }

    pub fn create_reclaim_job_with_locked(
        &self,
        account_email: &str,
        items: &[PhotoRecord],
        is_locked: bool,
    ) -> Result<ReclaimJobRecord, DbError> {
        let id = uuid::Uuid::new_v4().to_string();
        let now = Self::now_ms();
        let name = Self::auto_reclaim_job_name(items, is_locked, now);
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO reclaim_jobs (id, account_email, name, status, total_items, completed_items, failed_items, bytes_reclaimed, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'pending', ?4, 0, 0, 0, ?5, ?5)",
            params![id, account_email, name, items.len() as i64, now],
        )?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO reclaim_items (
                    job_id, media_key, dedup_key, filename, timestamp_ms, timezone_offset_ms,
                    size_bytes, album_keys_json, is_video, is_favorite, is_archived, is_locked, description,
                    state, updated_at
                ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,'','pending',?13)",
            )?;
            for item in items {
                let albums_json = serde_json::to_string(&item.albums)?;
                stmt.execute(params![
                    id,
                    item.media_key,
                    item.dedup_key,
                    item.filename,
                    item.timestamp_ms,
                    item.timezone_offset_ms,
                    if item.space_taken > 0 { item.space_taken } else { item.size_bytes },
                    albums_json,
                    item.is_video as i64,
                    item.is_favorite as i64,
                    item.is_archived as i64,
                    is_locked as i64,
                    now,
                ])?;
            }
        }
        tx.commit()?;
        Ok(ReclaimJobRecord {
            id,
            account_email: account_email.to_string(),
            name,
            status: "pending".to_string(),
            total_items: items.len() as i64,
            completed_items: 0,
            failed_items: 0,
            bytes_reclaimed: 0,
            created_at: now,
            updated_at: now,
        })
    }

    pub fn rename_reclaim_job(&self, job_id: &str, name: &str) -> Result<Option<ReclaimJobRecord>, DbError> {
        let trimmed: String = name.trim().chars().take(80).collect();
        if trimmed.is_empty() {
            return Err(DbError::Invalid("Job name cannot be empty.".into()));
        }
        {
            let conn = self.conn.lock().unwrap();
            let affected = conn.execute(
                "UPDATE reclaim_jobs SET name = ?2, updated_at = ?3 WHERE id = ?1",
                params![job_id, trimmed, Self::now_ms()],
            )?;
            if affected == 0 {
                return Ok(None);
            }
        }
        self.get_reclaim_job(job_id)
    }

    pub fn update_reclaim_job_status(&self, job_id: &str, status: &str) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE reclaim_jobs SET
                status = ?2,
                completed_items = (SELECT COUNT(*) FROM reclaim_items WHERE job_id = ?1 AND state = 'done'),
                failed_items = (SELECT COUNT(*) FROM reclaim_items WHERE job_id = ?1 AND state = 'failed'),
                bytes_reclaimed = COALESCE((SELECT SUM(size_bytes) FROM reclaim_items WHERE job_id = ?1 AND state = 'done'), 0),
                updated_at = ?3
             WHERE id = ?1",
            params![job_id, status, Self::now_ms()],
        )?;
        Ok(())
    }

    pub fn get_reclaim_job(&self, job_id: &str) -> Result<Option<ReclaimJobRecord>, DbError> {
        let conn = self.conn.lock().unwrap();
        let rec = conn
            .query_row(
                "SELECT j.id, j.account_email, j.name, j.status, j.total_items, j.completed_items, j.failed_items, j.bytes_reclaimed, j.created_at, j.updated_at,
                        EXISTS(SELECT 1 FROM reclaim_items ri WHERE ri.job_id = j.id AND ri.is_locked = 1)
                 FROM reclaim_jobs j WHERE j.id = ?1",
                params![job_id],
                |r| {
                    let stored_name: String = r.get(2)?;
                    let total_items: i64 = r.get(4)?;
                    let created_at: i64 = r.get(8)?;
                    let has_locked: bool = r.get::<_, i64>(10).unwrap_or(0) != 0;
                    let name = if stored_name.trim().is_empty() {
                        Self::fallback_job_name(total_items, has_locked, created_at)
                    } else {
                        stored_name
                    };
                    Ok(ReclaimJobRecord {
                        id: r.get(0)?,
                        account_email: r.get(1)?,
                        name,
                        status: r.get(3)?,
                        total_items,
                        completed_items: r.get(5)?,
                        failed_items: r.get(6)?,
                        bytes_reclaimed: r.get(7)?,
                        created_at,
                        updated_at: r.get(9)?,
                    })
                },
            )
            .optional()?;
        Ok(rec)
    }

    pub fn list_reclaim_jobs(&self, account_email: Option<&str>) -> Result<Vec<ReclaimJobRecord>, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut out = Vec::new();
        let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<ReclaimJobRecord> {
            let stored_name: String = r.get(2)?;
            let total_items: i64 = r.get(4)?;
            let created_at: i64 = r.get(8)?;
            let has_locked: bool = r.get::<_, i64>(10).unwrap_or(0) != 0;
            let name = if stored_name.trim().is_empty() {
                Self::fallback_job_name(total_items, has_locked, created_at)
            } else {
                stored_name
            };
            Ok(ReclaimJobRecord {
                id: r.get(0)?,
                account_email: r.get(1)?,
                name,
                status: r.get(3)?,
                total_items,
                completed_items: r.get(5)?,
                failed_items: r.get(6)?,
                bytes_reclaimed: r.get(7)?,
                created_at,
                updated_at: r.get(9)?,
            })
        };
        if let Some(email) = account_email.filter(|s| !s.trim().is_empty()) {
            let mut stmt = conn.prepare(
                "SELECT j.id, j.account_email, j.name, j.status, j.total_items, j.completed_items, j.failed_items, j.bytes_reclaimed, j.created_at, j.updated_at,
                        EXISTS(SELECT 1 FROM reclaim_items ri WHERE ri.job_id = j.id AND ri.is_locked = 1)
                 FROM reclaim_jobs j WHERE j.account_email = ?1 ORDER BY j.created_at DESC LIMIT 25",
            )?;
            let rows = stmt.query_map(params![email], map_row)?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT j.id, j.account_email, j.name, j.status, j.total_items, j.completed_items, j.failed_items, j.bytes_reclaimed, j.created_at, j.updated_at,
                        EXISTS(SELECT 1 FROM reclaim_items ri WHERE ri.job_id = j.id AND ri.is_locked = 1)
                 FROM reclaim_jobs j ORDER BY j.created_at DESC LIMIT 25",
            )?;
            let rows = stmt.query_map([], map_row)?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    /// Deletes a single reclaim job and its item records from SQLite ONLY (never touches staging files on disk).
    /// Refuses active jobs (`running` / `reuploading`).
    pub fn delete_reclaim_job(&self, job_id: &str) -> Result<bool, DbError> {
        let mut conn = self.conn.lock().unwrap();
        let status: Option<String> = conn
            .query_row(
                "SELECT status FROM reclaim_jobs WHERE id = ?1",
                params![job_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(st) = status else {
            return Ok(false);
        };
        if matches!(st.as_str(), "running" | "reuploading") {
            return Err(DbError::Invalid(
                "Cannot delete an active reclaim job. Stop it first.".into(),
            ));
        }
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM reclaim_items WHERE job_id = ?1", params![job_id])?;
        let affected = tx.execute("DELETE FROM reclaim_jobs WHERE id = ?1", params![job_id])?;
        tx.commit()?;
        Ok(affected > 0)
    }

    /// Clears all non-active reclaim jobs and their items from SQLite ONLY (never touches staging files on disk).
    pub fn clear_reclaim_jobs(&self, account_email: Option<&str>) -> Result<usize, DbError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let affected = if let Some(email) = account_email.filter(|s| !s.trim().is_empty()) {
            tx.execute(
                "DELETE FROM reclaim_items WHERE job_id IN (
                    SELECT id FROM reclaim_jobs
                    WHERE account_email = ?1 AND status NOT IN ('running', 'reuploading')
                )",
                params![email],
            )?;
            tx.execute(
                "DELETE FROM reclaim_jobs
                 WHERE account_email = ?1 AND status NOT IN ('running', 'reuploading')",
                params![email],
            )?
        } else {
            tx.execute(
                "DELETE FROM reclaim_items WHERE job_id IN (
                    SELECT id FROM reclaim_jobs
                    WHERE status NOT IN ('running', 'reuploading')
                )",
                [],
            )?;
            tx.execute(
                "DELETE FROM reclaim_jobs WHERE status NOT IN ('running', 'reuploading')",
                [],
            )?
        };
        tx.commit()?;
        Ok(affected)
    }

    pub fn list_reclaim_items(&self, job_id: &str) -> Result<Vec<ReclaimItemRecord>, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, job_id, media_key, dedup_key, filename, timestamp_ms, timezone_offset_ms,
                    size_bytes, album_keys_json, is_video, is_favorite, is_archived, description,
                    local_path, local_sha1, state, new_media_key, error, updated_at, is_locked
             FROM reclaim_items WHERE job_id = ?1 ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![job_id], |r| {
            let albums_raw: String = r.get(8)?;
            let album_keys: Vec<String> = serde_json::from_str(&albums_raw).unwrap_or_default();
            Ok(ReclaimItemRecord {
                id: r.get(0)?,
                job_id: r.get(1)?,
                media_key: r.get(2)?,
                dedup_key: r.get(3)?,
                filename: r.get(4)?,
                timestamp_ms: r.get(5)?,
                timezone_offset_ms: r.get(6)?,
                size_bytes: r.get(7)?,
                album_keys,
                is_video: r.get::<_, i64>(9)? != 0,
                is_favorite: r.get::<_, i64>(10)? != 0,
                is_archived: r.get::<_, i64>(11)? != 0,
                is_locked: r.get::<_, Option<i64>>(19)?.unwrap_or(0) != 0,
                description: r.get::<_, Option<String>>(12)?.unwrap_or_default(),
                local_path: r.get(13)?,
                local_sha1: r.get(14)?,
                state: r.get(15)?,
                new_media_key: r.get(16)?,
                error: r.get(17)?,
                updated_at: r.get(18)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn update_reclaim_item_metadata(
        &self,
        item_id: i64,
        album_keys: &[String],
        description: Option<&str>,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        let albums_json = serde_json::to_string(album_keys)?;
        conn.execute(
            "UPDATE reclaim_items SET
                album_keys_json = ?2,
                description = COALESCE(?3, description),
                updated_at = ?4
             WHERE id = ?1",
            params![item_id, albums_json, description, Self::now_ms()],
        )?;
        Ok(())
    }

    pub fn update_reclaim_item(
        &self,
        item_id: i64,
        state: &str,
        local_path: Option<&str>,
        local_sha1: Option<&str>,
        new_media_key: Option<&str>,
        error: Option<&str>,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE reclaim_items SET
                state = ?2,
                local_path = COALESCE(?3, local_path),
                local_sha1 = COALESCE(?4, local_sha1),
                new_media_key = COALESCE(?5, new_media_key),
                error = ?6,
                updated_at = ?7
             WHERE id = ?1",
            params![item_id, state, local_path, local_sha1, new_media_key, error, Self::now_ms()],
        )?;
        Ok(())
    }

    // ---------------- Persistent Upload Queue & Crash Recovery ----------------

    pub fn upsert_queue_item(&self, item: &crate::sync_engine::UploadQueueItem) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO upload_queue (
                id, account_email, path, filename, is_video, size_bytes, source, album, folder_id,
                lock_after_upload, status, progress_pct, error, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
            ON CONFLICT(id) DO UPDATE SET
                account_email = excluded.account_email,
                album = excluded.album,
                lock_after_upload = excluded.lock_after_upload,
                status = excluded.status,
                progress_pct = excluded.progress_pct,
                error = excluded.error,
                updated_at = excluded.updated_at",
            params![
                item.id,
                item.account_email,
                item.path,
                item.filename,
                item.is_video as i64,
                item.size_bytes as i64,
                item.source,
                item.album,
                item.folder_id,
                item.lock_after_upload as i64,
                item.status,
                item.progress_pct as i64,
                item.error,
                item.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn load_queue_items(&self) -> Result<Vec<crate::sync_engine::UploadQueueItem>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, account_email, path, filename, is_video, size_bytes, source, album, folder_id,
                    lock_after_upload, status, progress_pct, error, updated_at
             FROM upload_queue ORDER BY updated_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(crate::sync_engine::UploadQueueItem {
                id: r.get(0)?,
                account_email: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                path: r.get(2)?,
                filename: r.get(3)?,
                is_video: r.get::<_, i64>(4)? != 0,
                size_bytes: r.get::<_, i64>(5)?.max(0) as u64,
                source: r.get(6)?,
                album: r.get(7)?,
                folder_id: r.get(8)?,
                lock_after_upload: r.get::<_, Option<i64>>(9)?.unwrap_or(0) != 0,
                status: r.get(10)?,
                progress_pct: r.get::<_, i64>(11)?.clamp(0, 100) as u8,
                error: r.get(12)?,
                updated_at: r.get(13)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn clear_finished_queue_items(&self, account_email: Option<&str>) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        if let Some(email) = account_email.filter(|s| !s.trim().is_empty()) {
            conn.execute(
                "DELETE FROM upload_queue WHERE account_email = ?1 AND status NOT IN ('queued', 'uploading')",
                params![email],
            )?;
        } else {
            conn.execute(
                "DELETE FROM upload_queue WHERE status NOT IN ('queued', 'uploading')",
                [],
            )?;
        }
        Ok(())
    }

    pub fn reconcile_reclaim_job_counts(&self, job_id: &str) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE reclaim_jobs SET
                completed_items = (SELECT COUNT(*) FROM reclaim_items WHERE job_id = ?1 AND state = 'done'),
                failed_items = (SELECT COUNT(*) FROM reclaim_items WHERE job_id = ?1 AND state = 'failed'),
                bytes_reclaimed = COALESCE((SELECT SUM(size_bytes) FROM reclaim_items WHERE job_id = ?1 AND state = 'done'), 0),
                updated_at = ?2
             WHERE id = ?1",
            params![job_id, Self::now_ms()],
        )?;
        Ok(())
    }

    pub fn add_pending_relock(
        &self,
        account_email: &str,
        dedup_keys: &[String],
        reason: &str,
    ) -> Result<(), DbError> {
        if dedup_keys.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let now = Self::now_ms();
        for dk in dedup_keys {
            if dk.trim().is_empty() {
                continue;
            }
            tx.execute(
                "INSERT OR REPLACE INTO locked_probe_pending (account_email, dedup_key, reason, created_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![account_email, dk, reason, now],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn remove_pending_relock(
        &self,
        account_email: &str,
        dedup_keys: &[String],
    ) -> Result<(), DbError> {
        if dedup_keys.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for dk in dedup_keys {
            tx.execute(
                "DELETE FROM locked_probe_pending WHERE account_email = ?1 AND dedup_key = ?2",
                params![account_email, dk],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_pending_relock(&self, account_email: &str) -> Result<Vec<String>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT dedup_key FROM locked_probe_pending WHERE account_email = ?1 ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map(params![account_email], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn count_pending_relock(&self, account_email: &str) -> Result<usize, DbError> {
        let conn = self.conn.lock().unwrap();
        let n: i64 = conn.query_row(
            "SELECT COUNT(*) FROM locked_probe_pending WHERE account_email = ?1",
            params![account_email],
            |r| r.get(0),
        )?;
        Ok(n.max(0) as usize)
    }

    /// Returns all `dedup_key`s currently owned by an active or paused Reclaim job for this account
    /// so `recover_pending_relock()` never pulls unlocked items back into Locked Folder mid-reclaim.
    pub fn list_active_reclaim_dedup_keys(
        &self,
        account_email: &str,
    ) -> Result<std::collections::HashSet<String>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT DISTINCT i.dedup_key
             FROM reclaim_items i
             INNER JOIN reclaim_jobs j ON j.id = i.job_id
             WHERE j.account_email = ?1
               AND j.status NOT IN ('completed', 'cancelled', 'failed')
               AND i.state NOT IN ('done', 'skipped')
               AND i.dedup_key != ''",
        )?;
        let rows = stmt.query_map(params![account_email], |r| r.get::<_, String>(0))?;
        let mut set = std::collections::HashSet::new();
        for dk in rows {
            set.insert(dk?);
        }
        Ok(set)
    }

    /// Recovers interrupted upload queue items & reclaimer jobs after a crash/power-loss.
    pub fn recover_interrupted_on_boot(&self) -> Result<(usize, usize), DbError> {
        let conn = self.conn.lock().unwrap();
        let now = Self::now_ms();
        let queue_recovered = conn.execute(
            "UPDATE upload_queue SET status = 'queued', progress_pct = 0, updated_at = ?1 WHERE status = 'uploading'",
            params![now],
        )?;
        conn.execute(
            "UPDATE reclaim_items SET state = 'pending', updated_at = ?1 WHERE state = 'downloading'",
            params![now],
        )?;
        conn.execute(
            "UPDATE reclaim_items SET state = 'exif_fixed', updated_at = ?1 WHERE state = 'trashing'",
            params![now],
        )?;
        conn.execute(
            "UPDATE reclaim_items SET state = 'await_trash_purge', updated_at = ?1 WHERE state IN ('reuploading', 'restoring', 'restoring_albums')",
            params![now],
        )?;
        let reclaim_recovered = conn.execute(
            "UPDATE reclaim_jobs SET status = 'paused', updated_at = ?1 WHERE status IN ('running', 'reuploading', 'emptying_trash', 'trashing')",
            params![now],
        )?;
        Ok((queue_recovered, reclaim_recovered))
    }

    // ---------------- Takeout Runs ----------------

    pub fn record_takeout_run(&self, run: &TakeoutRunRecord) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO takeout_runs (
                id, account_email, source_path, status, total_media, mp_skipped,
                dupes_skipped, kept_original_exif, exif_injected, uploaded, failed, created_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
            ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                total_media = excluded.total_media,
                mp_skipped = excluded.mp_skipped,
                dupes_skipped = excluded.dupes_skipped,
                kept_original_exif = excluded.kept_original_exif,
                exif_injected = excluded.exif_injected,
                uploaded = excluded.uploaded,
                failed = excluded.failed",
            params![
                run.id,
                run.account_email,
                run.source_path,
                run.status,
                run.total_media,
                run.mp_skipped,
                run.dupes_skipped,
                run.kept_original_exif,
                run.exif_injected,
                run.uploaded,
                run.failed,
                run.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_takeout_runs(&self, account_email: Option<&str>) -> Result<Vec<TakeoutRunRecord>, DbError> {
        let conn = self.read_conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(email) = account_email.filter(|s| !s.trim().is_empty()) {
            let mut stmt = conn.prepare(
                "SELECT id, account_email, source_path, status, total_media, mp_skipped,
                        dupes_skipped, kept_original_exif, exif_injected, uploaded, failed, created_at
                 FROM takeout_runs WHERE account_email = ?1 ORDER BY created_at DESC LIMIT 25",
            )?;
            let rows = stmt.query_map(params![email], |r| {
                Ok(TakeoutRunRecord {
                    id: r.get(0)?,
                    account_email: r.get(1)?,
                    source_path: r.get(2)?,
                    status: r.get(3)?,
                    total_media: r.get(4)?,
                    mp_skipped: r.get(5)?,
                    dupes_skipped: r.get(6)?,
                    kept_original_exif: r.get(7)?,
                    exif_injected: r.get(8)?,
                    uploaded: r.get(9)?,
                    failed: r.get(10)?,
                    created_at: r.get(11)?,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, account_email, source_path, status, total_media, mp_skipped,
                        dupes_skipped, kept_original_exif, exif_injected, uploaded, failed, created_at
                 FROM takeout_runs ORDER BY created_at DESC LIMIT 25",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(TakeoutRunRecord {
                    id: r.get(0)?,
                    account_email: r.get(1)?,
                    source_path: r.get(2)?,
                    status: r.get(3)?,
                    total_media: r.get(4)?,
                    mp_skipped: r.get(5)?,
                    dupes_skipped: r.get(6)?,
                    kept_original_exif: r.get(7)?,
                    exif_injected: r.get(8)?,
                    uploaded: r.get(9)?,
                    failed: r.get(10)?,
                    created_at: r.get(11)?,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    /// Deletes a single Takeout run record from history.
    pub fn delete_takeout_run(&self, id: &str) -> Result<bool, DbError> {
        let conn = self.conn.lock().unwrap();
        let affected = conn.execute("DELETE FROM takeout_runs WHERE id = ?1", params![id])?;
        Ok(affected > 0)
    }

    /// Clears Takeout run history for an account (or all if omitted).
    pub fn clear_takeout_runs(&self, account_email: Option<&str>) -> Result<usize, DbError> {
        let conn = self.conn.lock().unwrap();
        let affected = if let Some(email) = account_email.filter(|s| !s.trim().is_empty()) {
            conn.execute("DELETE FROM takeout_runs WHERE account_email = ?1", params![email])?
        } else {
            conn.execute("DELETE FROM takeout_runs", [])?
        };
        Ok(affected)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_db_media_filters_and_albums() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("user@gmail.com", Some(true), Some(true), true).unwrap();

        let items = vec![
            MediaItem {
                media_key: "mk1".into(),
                dedup_key: Some("dk1".into()),
                thumb: Some("https://lh3/1".into()),
                res_width: Some(1920),
                res_height: Some(1080),
                timestamp: Some(1_700_000_000_000),
                timezone_offset: Some(25_200_000),
                creation_timestamp: Some(1_700_000_000_000),
                is_archived: Some(false),
                is_favorite: Some(true),
                duration: None,
                is_live_photo: Some(false),
                is_owned: Some(true),
                ..Default::default()
            },
            MediaItem {
                media_key: "mk2".into(),
                dedup_key: Some("dk2".into()),
                thumb: Some("https://lh3/2".into()),
                res_width: Some(3840),
                res_height: Some(2160),
                timestamp: Some(1_710_000_000_000),
                timezone_offset: Some(25_200_000),
                creation_timestamp: Some(1_720_000_000_000),
                is_archived: Some(false),
                is_favorite: Some(false),
                duration: Some(12_000),
                is_live_photo: Some(false),
                is_owned: Some(true),
                ..Default::default()
            },
        ];
        db.upsert_media_items("user@gmail.com", &items).unwrap();
        db.update_media_enrichment("mk1", Some("a.jpg"), Some(1_000_000), Some(true), Some(1_000_000), Some(true)).unwrap();
        db.update_media_enrichment("mk2", Some("b.mp4"), Some(50_000_000), Some(false), Some(0), Some(true)).unwrap();
        db.upsert_albums(
            "user@gmail.com",
            &[Album {
                media_key: "alb1".into(),
                title: Some("Trip".into()),
                thumb: None,
                item_count: Some(1),
                is_shared: Some(false),
                auth_key: None,
            }],
        )
        .unwrap();
        db.set_album_membership("alb1", &["mk1".into()]).unwrap();

        let space = db
            .query_photos(&PhotoFilter {
                account_email: Some("user@gmail.com".into()),
                mode: Some("space_consuming".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(space.total, 1);
        assert_eq!(space.items[0].media_key, "mk1");
        assert_eq!(space.items[0].albums, vec!["alb1".to_string()]);
        assert_eq!(space.bytes_space_consuming, 1_000_000);

        let vids = db
            .query_photos(&PhotoFilter {
                account_email: Some("user@gmail.com".into()),
                mode: Some("videos".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(vids.total, 1);
        assert_eq!(vids.items[0].media_key, "mk2");
    }

    #[test]
    fn test_queue_persistence_and_crash_recovery() {
        let db = Database::open_in_memory().unwrap();
        let item = crate::sync_engine::UploadQueueItem {
            id: "q1".into(),
            account_email: "acc1@gmail.com".into(),
            path: "/tmp/a.jpg".into(),
            filename: "a.jpg".into(),
            is_video: false,
            size_bytes: 1024,
            source: "manual".into(),
            album: None,
            folder_id: None,
            lock_after_upload: false,
            status: "uploading".into(),
            progress_pct: 50,
            error: None,
            updated_at: 100,
        };
        db.upsert_queue_item(&item).unwrap();
        let (q_rec, _) = db.recover_interrupted_on_boot().unwrap();
        assert_eq!(q_rec, 1);
        let loaded = db.load_queue_items().unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].status, "queued");
        assert_eq!(loaded[0].progress_pct, 0);
        assert!(!loaded[0].lock_after_upload);

        let mut locked_item = item.clone();
        locked_item.id = "q2".into();
        locked_item.lock_after_upload = true;
        db.upsert_queue_item(&locked_item).unwrap();
        let all = db.load_queue_items().unwrap();
        let q2 = all.iter().find(|i| i.id == "q2").unwrap();
        assert!(q2.lock_after_upload);

        db.clear_finished_queue_items(Some("acc1@gmail.com")).unwrap();
        assert_eq!(db.load_queue_items().unwrap().len(), 2);
    }

    #[test]
    fn test_per_account_sync_and_sha1_isolation() {
        let db = Database::open_in_memory().unwrap();
        db.add_sync_folder(&SyncFolderRecord {
            id: "f1".into(),
            account_email: "acc1@gmail.com".into(),
            folder_path: "C:/SharedPhotos".into(),
            enabled: true,
            recursive: true,
            create_album: false,
            delete_after_upload: false,
            exclude_globs: String::new(),
            last_scan_at: None,
        })
        .unwrap();
        db.add_sync_folder(&SyncFolderRecord {
            id: "f2".into(),
            account_email: "acc2@gmail.com".into(),
            folder_path: "C:/SharedPhotos".into(),
            enabled: true,
            recursive: true,
            create_album: false,
            delete_after_upload: false,
            exclude_globs: String::new(),
            last_scan_at: None,
        })
        .unwrap();
        assert_eq!(db.list_sync_folders(Some("acc1@gmail.com")).unwrap().len(), 1);
        assert_eq!(db.list_sync_folders(Some("acc2@gmail.com")).unwrap().len(), 1);
        assert_eq!(db.list_sync_folders(None).unwrap().len(), 2);

        db.insert_sha1("deadbeef", "acc1@gmail.com", None, "a.jpg", "sync")
            .unwrap();
        assert!(db.has_sha1_for_account("acc1@gmail.com", "deadbeef").unwrap());
        assert!(!db.has_sha1_for_account("acc2@gmail.com", "deadbeef").unwrap());
    }

    #[test]
    fn test_add_items_to_album_local_and_prune_missing() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("acc@gmail.com", Some(true), Some(true), true).unwrap();
        db.upsert_media_items(
            "acc@gmail.com",
            &[
                MediaItem {
                    media_key: "mk_keep".into(),
                    ..Default::default()
                },
                MediaItem {
                    media_key: "mk_drop".into(),
                    ..Default::default()
                },
            ],
        )
        .unwrap();
        db.upsert_albums(
            "acc@gmail.com",
            &[Album {
                media_key: "alb1".into(),
                title: Some("Trip".into()),
                item_count: Some(0),
                ..Default::default()
            }],
        )
        .unwrap();
        db.add_items_to_album_local("alb1", &["mk_keep".into(), "mk_drop".into()])
            .unwrap();
        let albs = db.list_albums(Some("acc@gmail.com")).unwrap();
        assert_eq!(albs[0].item_count, 2);

        let mut seen = std::collections::HashSet::new();
        seen.insert("mk_keep".to_string());
        let pruned = db.prune_missing_media_for_account("acc@gmail.com", &seen).unwrap();
        assert_eq!(pruned, 1);
        assert_eq!(db.get_albums_for_media("mk_drop").unwrap().len(), 0);
        assert_eq!(db.get_albums_for_media("mk_keep").unwrap(), vec!["alb1".to_string()]);

        db.remove_items_from_album_local("alb1", &["mk_keep".into()]).unwrap();
        assert_eq!(db.get_albums_for_media("mk_keep").unwrap().len(), 0);
        assert_eq!(db.list_albums(Some("acc@gmail.com")).unwrap()[0].item_count, 0);

        db.delete_album_local("alb1").unwrap();
        assert!(db.list_albums(Some("acc@gmail.com")).unwrap().is_empty());
    }

    #[test]
    fn test_has_unchanged_media_batch() {
        let db = Database::open_in_memory().unwrap();
        let email = "delta@gmail.com";
        db.upsert_account(email, Some(true), Some(true), true).unwrap();

        let item = MediaItem {
            media_key: "mk_1".into(),
            timestamp: Some(1_700_000_000_000),
            is_archived: Some(false),
            is_favorite: Some(false),
            duration: Some(0),
            ..Default::default()
        };

        assert_eq!(db.count_media_for_account(email).unwrap(), 0);
        assert!(!db.has_unchanged_media_batch(email, &[]).unwrap());
        assert!(!db.has_unchanged_media_batch(email, std::slice::from_ref(&item)).unwrap());

        db.upsert_media_items(email, std::slice::from_ref(&item)).unwrap();
        assert_eq!(db.count_media_for_account(email).unwrap(), 1);
        // Unenriched item (takes_up_space = NULL) must not stop delta sync.
        assert!(!db.has_unchanged_media_batch(email, std::slice::from_ref(&item)).unwrap());

        db.update_media_enrichment("mk_1", Some("a.jpg"), Some(1234), Some(false), Some(0), Some(true))
            .unwrap();
        assert!(db.has_unchanged_media_batch(email, std::slice::from_ref(&item)).unwrap());

        let mut fav_changed = item.clone();
        fav_changed.is_favorite = Some(true);
        assert!(!db.has_unchanged_media_batch(email, &[fav_changed]).unwrap());

        let mut arch_changed = item.clone();
        arch_changed.is_archived = Some(true);
        assert!(!db.has_unchanged_media_batch(email, &[arch_changed]).unwrap());

        let mut ts_changed = item.clone();
        ts_changed.timestamp = Some(1_700_000_001_000);
        assert!(!db.has_unchanged_media_batch(email, &[ts_changed]).unwrap());

        let new_item = MediaItem {
            media_key: "mk_new".into(),
            ..Default::default()
        };
        assert!(!db.has_unchanged_media_batch(email, &[item, new_item]).unwrap());
    }

    #[test]
    fn test_query_photos_advanced_filters() {
        let db = Database::open_in_memory().unwrap();
        let email = "filters@gmail.com";
        db.upsert_account(email, Some(true), Some(true), true).unwrap();

        db.upsert_media_items(
            email,
            &[
                MediaItem {
                    media_key: "m_jpg".into(),
                    res_width: Some(4000),
                    res_height: Some(2000),
                    timestamp: Some(1_700_000_000_000),
                    creation_timestamp: Some(1_700_000_500_000),
                    is_favorite: Some(true),
                    is_archived: Some(false),
                    is_owned: Some(true),
                    ..Default::default()
                },
                MediaItem {
                    media_key: "m_raw".into(),
                    res_width: Some(2000),
                    res_height: Some(4000),
                    timestamp: Some(1_700_000_100_000),
                    creation_timestamp: Some(1_700_000_200_000),
                    is_archived: Some(true),
                    is_owned: Some(false),
                    ..Default::default()
                },
                MediaItem {
                    media_key: "m_vid".into(),
                    res_width: Some(1080),
                    res_height: Some(1080),
                    timestamp: Some(1_700_000_200_000),
                    creation_timestamp: Some(1_700_000_900_000),
                    duration: Some(45_000),
                    is_live_photo: Some(true),
                    is_owned: Some(true),
                    ..Default::default()
                },
            ],
        )
        .unwrap();

        db.update_media_enrichment("m_jpg", Some("photo.JPEG"), Some(5_000_000), Some(true), Some(5_000_000), Some(true)).unwrap();
        db.update_media_enrichment("m_raw", Some("shot.DNG"), Some(25_000_000), Some(false), Some(0), Some(false)).unwrap();
        db.update_media_enrichment("m_vid", Some("clip.mp4"), Some(12_000_000), Some(true), Some(12_000_000), Some(true)).unwrap();
        db.upsert_albums(email, &[Album { media_key: "alb_x".into(), title: Some("X".into()), item_count: Some(1), ..Default::default() }]).unwrap();
        db.set_album_membership("alb_x", &["m_jpg".into()]).unwrap();

        let q = |f: PhotoFilter| db.query_photos(&PhotoFilter { account_email: Some(email.into()), ..f }).unwrap();

        assert_eq!(q(PhotoFilter { media_type: Some("video".into()), ..Default::default() }).items[0].media_key, "m_vid");
        assert_eq!(q(PhotoFilter { media_type: Some("live".into()), ..Default::default() }).items[0].media_key, "m_vid");
        assert_eq!(q(PhotoFilter { quality: Some("storage_saver".into()), ..Default::default() }).items[0].media_key, "m_raw");
        assert_eq!(q(PhotoFilter { owned: Some("shared".into()), ..Default::default() }).items[0].media_key, "m_raw");
        assert_eq!(q(PhotoFilter { orientation: Some("landscape".into()), ..Default::default() }).items[0].media_key, "m_jpg");
        assert_eq!(q(PhotoFilter { orientation: Some("portrait".into()), ..Default::default() }).items[0].media_key, "m_raw");
        assert_eq!(q(PhotoFilter { orientation: Some("square".into()), ..Default::default() }).items[0].media_key, "m_vid");
        assert_eq!(q(PhotoFilter { file_ext: Some("jpg".into()), ..Default::default() }).items[0].media_key, "m_jpg");
        assert_eq!(q(PhotoFilter { file_ext: Some("raw".into()), ..Default::default() }).items[0].media_key, "m_raw");
        assert_eq!(q(PhotoFilter { no_album_only: Some(true), ..Default::default() }).total, 2);
        assert_eq!(q(PhotoFilter { exclude_archived: Some(true), ..Default::default() }).total, 2);
        assert_eq!(q(PhotoFilter { favorites_only: Some(true), ..Default::default() }).items[0].media_key, "m_jpg");
        assert_eq!(q(PhotoFilter { min_size_bytes: Some(10_000_000), max_size_bytes: Some(20_000_000), ..Default::default() }).items[0].media_key, "m_vid");
        assert_eq!(q(PhotoFilter { min_duration_ms: Some(30_000), max_duration_ms: Some(60_000), ..Default::default() }).items[0].media_key, "m_vid");
        assert_eq!(q(PhotoFilter { min_width: Some(3000), ..Default::default() }).items[0].media_key, "m_jpg");
        assert_eq!(q(PhotoFilter { date_field: Some("uploaded".into()), date_from_ms: Some(1_700_000_800_000), ..Default::default() }).items[0].media_key, "m_vid");
        assert_eq!(q(PhotoFilter { sort_by: Some("largest".into()), ..Default::default() }).items[0].media_key, "m_raw");
        assert_eq!(q(PhotoFilter { sort_by: Some("oldest".into()), ..Default::default() }).items[0].media_key, "m_jpg");
    }

    #[test]
    fn test_migration_ewgk9e_mask_v1_resets_legacy_rows_once() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("legacy.db");

        // Create initial DB, then clear migration marker to simulate a pre-fix DB.
        {
            let db = Database::open(&db_path).unwrap();
            let email = "op@gmail.com";
            db.upsert_account(email, Some(true), Some(true), true).unwrap();
            db.upsert_media_items(
                email,
                &[
                    MediaItem {
                        media_key: "m_legacy".into(),
                        timestamp: Some(1_700_000_000_000),
                        ..Default::default()
                    },
                    MediaItem {
                        media_key: "m_known".into(),
                        timestamp: Some(1_700_000_001_000),
                        ..Default::default()
                    },
                ],
            )
            .unwrap();
            db.update_media_enrichment("m_legacy", Some("old.jpg"), Some(100), Some(false), Some(0), None)
                .unwrap();
            db.update_media_enrichment("m_known", Some("ok.jpg"), Some(200), Some(false), Some(0), Some(false))
                .unwrap();
            let conn = db.conn.lock().unwrap();
            conn.execute("DELETE FROM settings WHERE key = 'migration_ewgk9e_mask_v1'", [])
                .unwrap();
        }

        // First reopen runs migration: m_legacy -> takes_up_space IS NULL, m_known untouched.
        {
            let db = Database::open(&db_path).unwrap();
            let pending = db.list_keys_needing_enrichment("op@gmail.com", 100).unwrap();
            assert_eq!(pending, vec!["m_legacy".to_string()]);

            // Simulate fallback marking m_legacy back to 0 without quality info (e.g. Google omitted it).
            db.mark_enrichment_fallback(&["m_legacy".to_string()]).unwrap();
            assert!(db.list_keys_needing_enrichment("op@gmail.com", 100).unwrap().is_empty());
        }

        // Second reopen must NOT reset m_legacy again.
        {
            let db = Database::open(&db_path).unwrap();
            assert!(db.list_keys_needing_enrichment("op@gmail.com", 100).unwrap().is_empty());
        }
    }

    #[test]
    fn test_cleanup_empty_reclaim_jobs() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("ghost_jobs.db");
        {
            let db = Database::open(&db_path).unwrap();
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO reclaim_jobs (id, account_email, status, total_items, completed_items, failed_items, bytes_reclaimed, created_at, updated_at)
                 VALUES ('ghost-1', 'op@gmail.com', 'done', 0, 0, 0, 0, 1000, 1000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reclaim_jobs (id, account_email, status, total_items, completed_items, failed_items, bytes_reclaimed, created_at, updated_at)
                 VALUES ('real-1', 'op@gmail.com', 'done', 2, 2, 0, 500, 2000, 2000)",
                [],
            )
            .unwrap();
        }
        let db = Database::open(&db_path).unwrap();
        let jobs = db.list_reclaim_jobs(Some("op@gmail.com")).unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].id, "real-1");
    }

    #[test]
    fn test_space_consuming_keys_and_clear() {
        let db = Database::open_in_memory().unwrap();
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO media_items (media_key, dedup_key, account_email, filename, thumb_url, timestamp_ms, takes_up_space, space_taken, updated_at)
             VALUES ('m1', 'd1', 'op@gmail.com', 'a.jpg', '', 1000, 1, 1024, 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO media_items (media_key, dedup_key, account_email, filename, thumb_url, timestamp_ms, takes_up_space, space_taken, updated_at)
             VALUES ('m2', 'd2', 'op@gmail.com', 'b.jpg', '', 2000, 1, 2048, 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO media_items (media_key, dedup_key, account_email, filename, thumb_url, timestamp_ms, takes_up_space, space_taken, updated_at)
             VALUES ('m3', 'd3', 'other@gmail.com', 'c.jpg', '', 3000, 1, 4096, 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO media_items (media_key, dedup_key, account_email, filename, thumb_url, timestamp_ms, takes_up_space, space_taken, updated_at)
             VALUES ('m4', 'd4', 'op@gmail.com', 'd.jpg', '', 4000, 0, 0, 1000)",
            [],
        )
        .unwrap();
        drop(conn);

        let keys = db.list_space_consuming_media_keys("op@gmail.com").unwrap();
        assert_eq!(keys, vec!["m2".to_string(), "m1".to_string()]);
        assert_eq!(db.get_space_consuming_stats(Some("op@gmail.com")).unwrap(), (2, 3072));

        let cleared = db.clear_space_consuming_for_account("op@gmail.com").unwrap();
        assert_eq!(cleared, 2);
        assert!(db.list_space_consuming_media_keys("op@gmail.com").unwrap().is_empty());
        assert_eq!(db.get_space_consuming_stats(Some("op@gmail.com")).unwrap(), (0, 0));
        // Other account untouched
        assert_eq!(db.list_space_consuming_media_keys("other@gmail.com").unwrap(), vec!["m3".to_string()]);
    }

    #[test]
    fn test_delete_and_clear_job_and_history_records() {
        let db = Database::open_in_memory().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO reclaim_jobs (id, account_email, status, total_items, completed_items, failed_items, bytes_reclaimed, created_at, updated_at)
                 VALUES ('j-run', 'op@gmail.com', 'running', 1, 0, 0, 0, 1000, 1000),
                        ('j-done', 'op@gmail.com', 'done', 1, 1, 0, 500, 2000, 2000),
                        ('j-stop', 'op@gmail.com', 'stopped', 1, 0, 0, 0, 3000, 3000),
                        ('j-other', 'other@gmail.com', 'done', 1, 1, 0, 100, 4000, 4000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reclaim_items (job_id, media_key, dedup_key, filename, timestamp_ms, timezone_offset_ms, size_bytes, state, updated_at)
                 VALUES ('j-done', 'mk1', 'dk1', 'a.jpg', 1000, 0, 500, 'done', 1000),
                        ('j-stop', 'mk2', 'dk2', 'b.jpg', 1000, 0, 200, 'pending', 1000),
                        ('j-run', 'mk3', 'dk3', 'c.jpg', 1000, 0, 300, 'downloading', 1000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sync_history (account_email, folder_id, file_path, sha1_hex, status, uploaded_at)
                 VALUES ('op@gmail.com', 'f1', 'a.jpg', 's1', 'uploaded', 1000),
                        ('op@gmail.com', 'f1', 'b.jpg', 's2', 'uploaded', 2000),
                        ('other@gmail.com', 'f2', 'c.jpg', 's3', 'uploaded', 3000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO takeout_runs (id, account_email, source_path, status, total_media, created_at)
                 VALUES ('t1', 'op@gmail.com', 'z1.zip', 'done', 5, 1000),
                        ('t2', 'op@gmail.com', 'z2.zip', 'done', 3, 2000),
                        ('t3', 'other@gmail.com', 'z3.zip', 'done', 2, 3000)",
                [],
            )
            .unwrap();
        }

        // Active reclaim job must be refused
        assert!(db.delete_reclaim_job("j-run").is_err());
        assert!(db.delete_reclaim_job("j-done").unwrap());
        assert!(db.list_reclaim_items("j-done").unwrap().is_empty());
        assert_eq!(db.clear_reclaim_jobs(Some("op@gmail.com")).unwrap(), 1);
        assert!(db.list_reclaim_items("j-stop").unwrap().is_empty());
        let remaining_jobs = db.list_reclaim_jobs(None).unwrap();
        assert_eq!(remaining_jobs.len(), 2);
        assert!(remaining_jobs.iter().any(|j| j.id == "j-run"));
        assert!(remaining_jobs.iter().any(|j| j.id == "j-other"));

        // Sync history delete & clear
        let sh = db.list_sync_history(Some("op@gmail.com"), 10).unwrap();
        assert_eq!(sh.len(), 2);
        assert!(db.delete_sync_history_entry(sh[0].id).unwrap());
        assert_eq!(db.clear_sync_history(Some("op@gmail.com")).unwrap(), 1);
        assert!(db.list_sync_history(Some("op@gmail.com"), 10).unwrap().is_empty());
        assert_eq!(db.list_sync_history(Some("other@gmail.com"), 10).unwrap().len(), 1);

        // Takeout run delete & clear
        assert!(db.delete_takeout_run("t1").unwrap());
        assert_eq!(db.clear_takeout_runs(Some("op@gmail.com")).unwrap(), 1);
        assert!(db.list_takeout_runs(Some("op@gmail.com")).unwrap().is_empty());
        assert_eq!(db.list_takeout_runs(Some("other@gmail.com")).unwrap().len(), 1);
    }

    #[test]
    fn test_remove_account_cleans_data_and_promotes_next_active() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("a@gmail.com", Some(true), Some(true), true).unwrap();
        db.upsert_account("b@gmail.com", Some(true), Some(true), false).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO media_items (media_key, dedup_key, account_email, filename, thumb_url, timestamp_ms, takes_up_space, space_taken, updated_at)
                 VALUES ('ma', 'da', 'a@gmail.com', 'a.jpg', '', 1000, 1, 1024, 1000),
                        ('mb', 'db', 'b@gmail.com', 'b.jpg', '', 1000, 1, 2048, 1000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO albums (album_key, account_email, title, thumb_url, item_count, is_shared)
                 VALUES ('ala', 'a@gmail.com', 'Alb A', '', 1, 0),
                        ('alb', 'b@gmail.com', 'Alb B', '', 1, 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sync_folders (id, account_email, folder_path, enabled, recursive, create_album, delete_after_upload, exclude_globs)
                 VALUES ('fa', 'a@gmail.com', '/tmp/a', 1, 1, 0, 0, ''),
                        ('fb', 'b@gmail.com', '/tmp/b', 1, 1, 0, 0, '')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sync_history (account_email, folder_id, file_path, sha1_hex, status, uploaded_at)
                 VALUES ('a@gmail.com', 'fa', 'a.jpg', 's1', 'uploaded', 1000),
                        ('b@gmail.com', 'fb', 'b.jpg', 's2', 'uploaded', 1000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reclaim_jobs (id, account_email, status, total_items, completed_items, failed_items, bytes_reclaimed, created_at, updated_at)
                 VALUES ('ja', 'a@gmail.com', 'done', 1, 1, 0, 100, 1000, 1000),
                        ('jb', 'b@gmail.com', 'done', 1, 1, 0, 200, 1000, 1000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reclaim_items (job_id, media_key, dedup_key, filename, timestamp_ms, timezone_offset_ms, size_bytes, state, updated_at)
                 VALUES ('ja', 'ma', 'da', 'a.jpg', 1000, 0, 1024, 'done', 1000),
                        ('jb', 'mb', 'db', 'b.jpg', 1000, 0, 2048, 'done', 1000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO takeout_runs (id, account_email, source_path, status, total_media, created_at)
                 VALUES ('ta', 'a@gmail.com', 'a.zip', 'done', 1, 1000),
                        ('tb', 'b@gmail.com', 'b.zip', 'done', 1, 1000)",
                [],
            )
            .unwrap();
        }

        // Removing active account 'a' deletes its data and promotes 'b'
        db.remove_account("a@gmail.com").unwrap();
        assert_eq!(db.active_account().unwrap().map(|a| a.email), Some("b@gmail.com".to_string()));
        assert_eq!(db.list_reclaim_items("ja").unwrap().len(), 0);
        assert_eq!(db.list_reclaim_items("jb").unwrap().len(), 1);
        assert_eq!(db.list_reclaim_jobs(None).unwrap().len(), 1);
        assert_eq!(db.list_albums(None).unwrap().len(), 1);
        assert_eq!(db.list_sync_folders(None).unwrap().len(), 1);
        assert_eq!(db.list_sync_history(None, 10).unwrap().len(), 1);
        assert_eq!(db.list_takeout_runs(None).unwrap().len(), 1);
        assert_eq!(db.get_space_consuming_stats(None).unwrap(), (1, 2048));

        // Removing last account leaves no active account and zero rows
        db.remove_account("b@gmail.com").unwrap();
        assert!(db.active_account().unwrap().is_none());
        assert_eq!(db.get_space_consuming_stats(None).unwrap(), (0, 0));
    }

    #[test]
    fn test_find_duplicate_groups_all_passes() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_account("dup@gmail.com", Some(true), Some(false), true).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            // Pass 1: exact_hash (keep zero-quota copy over space-consuming copy)
            conn.execute(
                "INSERT INTO media_items (account_email, media_key, dedup_key, filename, thumb_url, res_width, res_height, timestamp_ms, timezone_offset_ms, creation_timestamp_ms, size_bytes, takes_up_space, space_taken, is_original_quality, is_archived, is_favorite, is_video, duration_ms, is_live_photo, is_owned, sha1_hex, dhash_hex, updated_at)
                 VALUES ('dup@gmail.com', 'h1', 'dh1', 'a.jpg', '', 4000, 3000, 10000, 0, 1000, 5000, 1, 5000, 1, 0, 0, 0, 0, 0, 1, 'deadbeef', NULL, 0),
                        ('dup@gmail.com', 'h2', 'dh2', 'a_copy.jpg', '', 4000, 3000, 10000, 0, 2000, 5000, 0, 0, 1, 0, 0, 0, 0, 0, 1, 'DEADBEEF', NULL, 0)",
                [],
            )
            .unwrap();
            // Pass 2: same_file_size (no hash)
            conn.execute(
                "INSERT INTO media_items (account_email, media_key, dedup_key, filename, thumb_url, res_width, res_height, timestamp_ms, timezone_offset_ms, creation_timestamp_ms, size_bytes, takes_up_space, space_taken, is_original_quality, is_archived, is_favorite, is_video, duration_ms, is_live_photo, is_owned, sha1_hex, dhash_hex, updated_at)
                 VALUES ('dup@gmail.com', 'f1', 'df1', 'IMG_01.JPG', '', 2000, 1500, 20000, 0, 1000, 8000, 1, 8000, 1, 0, 1, 0, 0, 0, 1, NULL, NULL, 0),
                        ('dup@gmail.com', 'f2', 'df2', 'img_01.jpg', '', 2000, 1500, 25000, 0, 2000, 8000, 1, 8000, 1, 0, 0, 0, 0, 0, 1, NULL, NULL, 0)",
                [],
            )
            .unwrap();
            // Pass 3: same_resolution_time (different filename, same res/size/2s bucket)
            conn.execute(
                "INSERT INTO media_items (account_email, media_key, dedup_key, filename, thumb_url, res_width, res_height, timestamp_ms, timezone_offset_ms, creation_timestamp_ms, size_bytes, takes_up_space, space_taken, is_original_quality, is_archived, is_favorite, is_video, duration_ms, is_live_photo, is_owned, sha1_hex, dhash_hex, updated_at)
                 VALUES ('dup@gmail.com', 'r1', 'dr1', 'one.jpg', '', 1920, 1080, 40100, 0, 1000, 3000, 1, 3000, 1, 0, 0, 0, 0, 0, 1, NULL, NULL, 0),
                        ('dup@gmail.com', 'r2', 'dr2', 'two.jpg', '', 1920, 1080, 41200, 0, 2000, 3000, 1, 3000, 1, 0, 0, 0, 0, 0, 1, NULL, NULL, 0),
                        ('dup@gmail.com', 'uniq', 'du', 'unique.jpg', '', 800, 600, 90000, 0, 3000, 999, 0, 0, 0, 0, 0, 0, 0, 0, 1, NULL, NULL, 0)",
                [],
            )
            .unwrap();
        }
        let res = db.find_duplicate_groups("dup@gmail.com").unwrap();
        assert_eq!(res.scanned_items, 7);
        assert_eq!(res.groups.len(), 3);
        assert_eq!(res.total_duplicate_items, 3);
        assert_eq!(res.total_wasted_bytes, 5000 + 8000 + 3000);

        let by_reason: std::collections::HashMap<&str, &DuplicateGroup> =
            res.groups.iter().map(|g| (g.reason.as_str(), g)).collect();
        assert_eq!(by_reason["exact_hash"].recommended_keep_key, "h2");
        assert_eq!(by_reason["same_file_size"].recommended_keep_key, "f1");
        assert_eq!(by_reason["same_resolution_time"].recommended_keep_key, "r1");

        let summary = db.get_duplicate_summary("dup@gmail.com").unwrap();
        assert_eq!(summary.total_duplicate_items, res.total_duplicate_items);
        assert_eq!(summary.total_wasted_bytes, res.total_wasted_bytes);
    }

    #[test]
    fn test_list_space_consuming_keys_exceeds_2000() {
        let db = Database::open_in_memory().unwrap();
        let email = "big@gmail.com";
        db.upsert_account(email, Some(true), Some(true), true).unwrap();
        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            for i in 0..2050 {
                tx.execute(
                    "INSERT INTO media_items (account_email, media_key, dedup_key, filename, thumb_url, size_bytes, takes_up_space, space_taken, updated_at)
                     VALUES (?1, ?2, ?3, ?4, '', 1024, 1, 1024, 0)",
                    params![email, format!("mk-{i}"), format!("dk-{i}"), format!("img_{i}.jpg")],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        let all = db.list_space_consuming_keys(email).unwrap();
        assert_eq!(all.len(), 2050);
    }

    #[test]
    fn test_recover_interrupted_on_boot_all_states() {
        let db = Database::open_in_memory().unwrap();
        let email = "rec@gmail.com";
        db.upsert_account(email, Some(true), Some(true), true).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO reclaim_jobs (id, account_email, status, total_items, completed_items, failed_items, bytes_reclaimed, created_at, updated_at)
                 VALUES ('j1', ?1, 'running', 5, 0, 0, 0, 100, 100),
                        ('j2', ?1, 'emptying_trash', 1, 0, 0, 0, 100, 100)",
                params![email],
            )
            .unwrap();
            for (i, st) in ["downloading", "trashing", "reuploading", "restoring", "restoring_albums"].iter().enumerate() {
                conn.execute(
                    "INSERT INTO reclaim_items (job_id, media_key, dedup_key, filename, timestamp_ms, timezone_offset_ms, state, new_media_key, updated_at)
                     VALUES ('j1', ?1, ?2, 'x.jpg', 0, 0, ?3, ?4, 100)",
                    params![
                        format!("m{i}"),
                        format!("d{i}"),
                        st,
                        if *st == "restoring" { Some("new-mk-1") } else { None }
                    ],
                )
                .unwrap();
            }
        }
        let (_, rec_jobs) = db.recover_interrupted_on_boot().unwrap();
        assert_eq!(rec_jobs, 2);
        assert_eq!(db.get_reclaim_job("j1").unwrap().unwrap().status, "paused");
        assert_eq!(db.get_reclaim_job("j2").unwrap().unwrap().status, "paused");
        let items = db.list_reclaim_items("j1").unwrap();
        assert_eq!(items[0].state, "pending");
        assert_eq!(items[1].state, "exif_fixed");
        assert_eq!(items[2].state, "await_trash_purge");
        assert_eq!(items[3].state, "await_trash_purge");
        assert_eq!(items[3].new_media_key.as_deref(), Some("new-mk-1"));
        assert_eq!(items[4].state, "await_trash_purge");
    }

    #[test]
    fn test_encrypted_db_migration_lock_unlock_and_reset() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_path = dir.path().join("zeroquota.db");
        let enc_path = dir.path().join("zeroquota.db.enc");

        // 1. Seed a legacy plaintext SQLite database
        {
            let legacy = Database::open(&legacy_path).unwrap();
            legacy
                .upsert_account("alice@gmail.com", Some(true), Some(true), true)
                .unwrap();
        }
        assert!(legacy_path.is_file());

        // 2. Open with DataVault -> migrates legacy DB into zeroquota.db.enc and deletes plaintext
        let vault = DataVault::open(dir.path().to_path_buf(), true);
        let db = Database::open_encrypted(&legacy_path, &vault).unwrap();
        assert!(enc_path.is_file());
        assert!(!legacy_path.is_file());
        let raw_enc = std::fs::read(&enc_path).unwrap();
        assert!(DataVault::is_encrypted_blob(&raw_enc));
        assert!(!String::from_utf8_lossy(&raw_enc).contains("alice@gmail.com"));
        assert_eq!(db.list_accounts().unwrap().len(), 1);

        // 3. Mutate, enable password lock, seal & lock -> in-memory DB is wiped
        db.upsert_account("bob@gmail.com", Some(true), Some(false), false)
            .unwrap();
        vault.enable_password("secret123").unwrap();
        db.seal_in_memory(&vault).unwrap();
        vault.lock().unwrap();
        assert!(db.is_sealed());
        assert_eq!(db.list_accounts().unwrap().len(), 0);

        // 4. Reopen while locked -> starts sealed with empty placeholder
        let db_locked = Database::open_encrypted(&legacy_path, &vault).unwrap();
        assert!(db_locked.is_sealed());
        assert_eq!(db_locked.list_accounts().unwrap().len(), 0);

        // 5. Unlock -> unseals real 2 accounts cleanly
        vault.unlock("secret123").unwrap();
        db_locked.unseal_from_vault(&vault).unwrap();
        assert!(!db_locked.is_sealed());
        assert_eq!(db_locked.list_accounts().unwrap().len(), 2);

        // 6. Reset with wipe_data -> starts clean under new key
        vault.reset().unwrap();
        db_locked.reset_encrypted_store(&vault, true).unwrap();
        assert_eq!(db_locked.list_accounts().unwrap().len(), 0);
        assert!(enc_path.is_file());
    }
}
