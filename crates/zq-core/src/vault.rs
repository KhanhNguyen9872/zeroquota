use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

const SERVICE_NAME: &str = "zeroquota";
const KEYRING_KEK_USER: &str = "vault_device_kek";
const VAULT_MAGIC: &[u8; 6] = b"ZQENC1";
const VAULT_VERSION: u32 = 1;
const PBKDF2_ITERATIONS: u32 = 210_000;
const DEK_LEN: usize = 32;
const SALT_LEN: usize = 16;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultMeta {
    version: u32,
    mode: String, // "basic" | "password"
    salt_b64: String,
    iterations: u32,
    wrapped_dek_b64: String,
    created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndecryptableItem {
    pub kind: String, // "database" | "credentials" | "web_sessions" | "cache"
    pub label: String,
    pub path: String,
    pub count: usize,
    pub size_bytes: u64,
    pub error: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultRecoveryState {
    pub pending: bool,
    pub key_regenerated: bool,
    pub reason: String,
    pub items: Vec<UndecryptableItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    pub initialized: bool,
    pub mode: String,
    pub locked: bool,
    pub has_password: bool,
    pub cipher: String,
    pub kdf: String,
    pub created_at_ms: i64,
    #[serde(default)]
    pub recovery: VaultRecoveryState,
}

struct VaultInner {
    meta: VaultMeta,
    dek: Option<[u8; DEK_LEN]>,
}

/// Persistent two-tier encryption vault for local cache & metadata.
/// - **Basic mode (default)**: Random 256-bit DEK wrapped by a random 256-bit device KEK
///   stored in OS Keyring (with 0600 local fallback for headless/CI environments). Zero prompt,
///   persists seamlessly across app version updates.
/// - **Enhanced Password mode**: Same DEK re-wrapped with a key derived from the user's password
///   via PBKDF2-HMAC-SHA256 (210,000 iterations). Device KEK is removed so cache files cannot be
///   decrypted without the password.
pub struct DataVault {
    vault_path: PathBuf,
    fallback_kek_path: PathBuf,
    use_fallback_only: bool,
    rng: SystemRandom,
    inner: RwLock<VaultInner>,
    recovery: RwLock<VaultRecoveryState>,
}

impl DataVault {
    pub fn open(data_dir: PathBuf, use_fallback_only: bool) -> Self {
        let vault_path = data_dir.join("vault.json");
        let fallback_kek_path = data_dir.join(".vault.kek");
        let rng = SystemRandom::new();
        let had_existing_vault = vault_path.is_file();

        if let Ok(raw) = std::fs::read_to_string(&vault_path) {
            if let Ok(meta) = serde_json::from_str::<VaultMeta>(&raw) {
                if meta.mode == "password" {
                    return Self {
                        vault_path,
                        fallback_kek_path,
                        use_fallback_only,
                        rng,
                        inner: RwLock::new(VaultInner { meta, dek: None }),
                        recovery: RwLock::new(VaultRecoveryState::default()),
                    };
                }
                if let Some(kek) = Self::load_device_kek(&fallback_kek_path, use_fallback_only) {
                    if let Ok(dek) = Self::unwrap_dek(&kek, &meta.wrapped_dek_b64) {
                        return Self {
                            vault_path,
                            fallback_kek_path,
                            use_fallback_only,
                            rng,
                            inner: RwLock::new(VaultInner {
                                meta,
                                dek: Some(dek),
                            }),
                            recovery: RwLock::new(VaultRecoveryState::default()),
                        };
                    }
                }
            }
        }

        // First-time setup (or missing/corrupt basic key): create a fresh persistent basic vault.
        let (meta, dek) = Self::create_basic_vault(&rng, &vault_path, &fallback_kek_path, use_fallback_only)
            .unwrap_or_else(|_| {
                let fallback_dek = [0u8; DEK_LEN];
                let fallback_meta = VaultMeta {
                    version: VAULT_VERSION,
                    mode: "basic".to_string(),
                    salt_b64: String::new(),
                    iterations: 0,
                    wrapped_dek_b64: String::new(),
                    created_at_ms: now_ms(),
                };
                (fallback_meta, fallback_dek)
            });

        let initial_recovery = if had_existing_vault {
            VaultRecoveryState {
                pending: false, // becomes pending if any encrypted files fail to decrypt
                key_regenerated: true,
                reason: "Previous device encryption key was missing or unreadable; a new key was initialized.".to_string(),
                items: Vec::new(),
            }
        } else {
            VaultRecoveryState::default()
        };

        Self {
            vault_path,
            fallback_kek_path,
            use_fallback_only,
            rng,
            inner: RwLock::new(VaultInner {
                meta,
                dek: Some(dek),
            }),
            recovery: RwLock::new(initial_recovery),
        }
    }

    fn create_basic_vault(
        rng: &SystemRandom,
        vault_path: &Path,
        fallback_kek_path: &Path,
        use_fallback_only: bool,
    ) -> Result<(VaultMeta, [u8; DEK_LEN]), String> {
        let mut dek = [0u8; DEK_LEN];
        let mut kek = [0u8; DEK_LEN];
        rng.fill(&mut dek).map_err(|_| "rng failed for DEK".to_string())?;
        rng.fill(&mut kek).map_err(|_| "rng failed for KEK".to_string())?;
        Self::save_device_kek(fallback_kek_path, use_fallback_only, &kek)?;
        let wrapped = Self::wrap_dek(rng, &kek, &dek)?;
        let meta = VaultMeta {
            version: VAULT_VERSION,
            mode: "basic".to_string(),
            salt_b64: String::new(),
            iterations: 0,
            wrapped_dek_b64: wrapped,
            created_at_ms: now_ms(),
        };
        Self::write_meta(vault_path, &meta)?;
        Ok((meta, dek))
    }

    fn save_device_kek(fallback_path: &Path, use_fallback_only: bool, kek: &[u8; DEK_LEN]) -> Result<(), String> {
        let encoded = B64.encode(kek);
        if !use_fallback_only {
            if let Ok(entry) = keyring::Entry::new(SERVICE_NAME, KEYRING_KEK_USER) {
                if entry.set_password(&encoded).is_ok() {
                    let _ = std::fs::remove_file(fallback_path);
                    return Ok(());
                }
            }
        }
        if let Some(parent) = fallback_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(fallback_path, encoded).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(fallback_path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    fn load_device_kek(fallback_path: &Path, use_fallback_only: bool) -> Option<[u8; DEK_LEN]> {
        if !use_fallback_only {
            if let Ok(entry) = keyring::Entry::new(SERVICE_NAME, KEYRING_KEK_USER) {
                if let Ok(raw) = entry.get_password() {
                    if let Ok(bytes) = B64.decode(raw.trim()) {
                        if bytes.len() == DEK_LEN {
                            let mut out = [0u8; DEK_LEN];
                            out.copy_from_slice(&bytes);
                            return Some(out);
                        }
                    }
                }
            }
        }
        let raw = std::fs::read_to_string(fallback_path).ok()?;
        let bytes = B64.decode(raw.trim()).ok()?;
        if bytes.len() != DEK_LEN {
            return None;
        }
        let mut out = [0u8; DEK_LEN];
        out.copy_from_slice(&bytes);
        Some(out)
    }

    fn delete_device_kek(fallback_path: &Path, use_fallback_only: bool) {
        if !use_fallback_only {
            if let Ok(entry) = keyring::Entry::new(SERVICE_NAME, KEYRING_KEK_USER) {
                let _ = entry.delete_credential();
            }
        }
        let _ = std::fs::remove_file(fallback_path);
    }

    fn write_meta(path: &Path, meta: &VaultMeta) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let body = serde_json::to_string_pretty(meta).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })
    }

    fn derive_password_kek(password: &str, salt: &[u8], iterations: u32) -> Result<[u8; DEK_LEN], String> {
        let iters = NonZeroU32::new(iterations.max(1)).ok_or_else(|| "invalid iterations".to_string())?;
        let mut kek = [0u8; DEK_LEN];
        pbkdf2::derive(
            pbkdf2::PBKDF2_HMAC_SHA256,
            iters,
            salt,
            password.as_bytes(),
            &mut kek,
        );
        Ok(kek)
    }

    fn wrap_dek(rng: &SystemRandom, kek: &[u8; DEK_LEN], dek: &[u8; DEK_LEN]) -> Result<String, String> {
        let sealed = aead_encrypt(rng, kek, dek)?;
        Ok(B64.encode(sealed))
    }

    fn unwrap_dek(kek: &[u8; DEK_LEN], wrapped_b64: &str) -> Result<[u8; DEK_LEN], String> {
        let blob = B64.decode(wrapped_b64.trim()).map_err(|_| "corrupt wrapped key".to_string())?;
        let plain = aead_decrypt(kek, &blob)?;
        if plain.len() != DEK_LEN {
            return Err("invalid unwrapped key length".to_string());
        }
        let mut out = [0u8; DEK_LEN];
        out.copy_from_slice(&plain);
        Ok(out)
    }

    pub fn is_encrypted_blob(data: &[u8]) -> bool {
        data.starts_with(VAULT_MAGIC)
    }

    pub fn is_locked(&self) -> bool {
        self.inner
            .read()
            .map(|g| g.dek.is_none())
            .unwrap_or(true)
    }

    pub fn recovery_state(&self) -> VaultRecoveryState {
        self.recovery
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn record_undecryptable(&self, item: UndecryptableItem) {
        let mut guard = self.recovery.write().unwrap_or_else(|e| e.into_inner());
        guard.pending = true;
        if guard.reason.is_empty() {
            guard.reason = "Some encrypted local files could not be decrypted with the active vault key.".to_string();
        }
        if let Some(existing) = guard
            .items
            .iter_mut()
            .find(|x| x.kind == item.kind && (x.kind == "cache" || x.path == item.path))
        {
            if item.kind == "cache" {
                existing.count = existing.count.max(item.count);
                existing.size_bytes = existing.size_bytes.max(item.size_bytes);
                existing.error = item.error;
            } else {
                *existing = item;
            }
        } else {
            guard.items.push(item);
        }
    }

    pub fn clear_recovery_state(&self) {
        let mut guard = self.recovery.write().unwrap_or_else(|e| e.into_inner());
        *guard = VaultRecoveryState::default();
    }

    fn build_status(&self, guard: &VaultInner) -> VaultStatus {
        let is_pw = guard.meta.mode == "password";
        VaultStatus {
            initialized: true,
            mode: guard.meta.mode.clone(),
            locked: guard.dek.is_none(),
            has_password: is_pw,
            cipher: "AES-256-GCM".to_string(),
            kdf: if is_pw {
                format!("PBKDF2-HMAC-SHA256 ({}x)", guard.meta.iterations)
            } else {
                "OS Keyring (256-bit)".to_string()
            },
            created_at_ms: guard.meta.created_at_ms,
            recovery: self.recovery_state(),
        }
    }

    pub fn status(&self) -> VaultStatus {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        self.build_status(&guard)
    }

    pub fn encrypt_bytes(&self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let dek = guard.dek.ok_or_else(|| "Vault is locked".to_string())?;
        aead_encrypt(&self.rng, &dek, plaintext)
    }

    pub fn decrypt_or_plain(&self, data: &[u8]) -> Result<Vec<u8>, String> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let dek = guard.dek.ok_or_else(|| "Vault is locked".to_string())?;
        if data.starts_with(VAULT_MAGIC) {
            aead_decrypt(&dek, data)
        } else {
            Ok(data.to_vec())
        }
    }

    pub fn enable_password(&self, new_password: &str) -> Result<VaultStatus, String> {
        if new_password.chars().count() < 4 {
            return Err("Password must be at least 4 characters".to_string());
        }
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode == "password" {
            return Err("Password lock is already enabled".to_string());
        }
        let dek = guard.dek.ok_or_else(|| "Vault is locked".to_string())?;
        let mut salt = [0u8; SALT_LEN];
        self.rng.fill(&mut salt).map_err(|_| "rng failed for salt".to_string())?;
        let kek = Self::derive_password_kek(new_password, &salt, PBKDF2_ITERATIONS)?;
        let wrapped = Self::wrap_dek(&self.rng, &kek, &dek)?;
        let meta = VaultMeta {
            version: VAULT_VERSION,
            mode: "password".to_string(),
            salt_b64: B64.encode(salt),
            iterations: PBKDF2_ITERATIONS,
            wrapped_dek_b64: wrapped,
            created_at_ms: guard.meta.created_at_ms,
        };
        Self::write_meta(&self.vault_path, &meta)?;
        Self::delete_device_kek(&self.fallback_kek_path, self.use_fallback_only);
        guard.meta = meta;
        Ok(self.build_status(&guard))
    }

    pub fn unlock(&self, password: &str) -> Result<VaultStatus, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode != "password" {
            return Ok(self.build_status(&guard));
        }
        let salt = B64
            .decode(guard.meta.salt_b64.trim())
            .map_err(|_| "corrupt vault salt".to_string())?;
        let kek = Self::derive_password_kek(password, &salt, guard.meta.iterations)?;
        let dek = Self::unwrap_dek(&kek, &guard.meta.wrapped_dek_b64)
            .map_err(|_| "Invalid password".to_string())?;
        guard.dek = Some(dek);
        Ok(self.build_status(&guard))
    }

    pub fn lock(&self) -> Result<VaultStatus, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode != "password" {
            return Err("Enable password lock before locking the app".to_string());
        }
        if let Some(ref mut d) = guard.dek {
            d.fill(0);
        }
        guard.dek = None;
        Ok(self.build_status(&guard))
    }

    pub fn change_password(&self, current_password: &str, new_password: &str) -> Result<VaultStatus, String> {
        if new_password.chars().count() < 4 {
            return Err("New password must be at least 4 characters".to_string());
        }
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode != "password" {
            return Err("Password lock is not enabled".to_string());
        }
        let old_salt = B64
            .decode(guard.meta.salt_b64.trim())
            .map_err(|_| "corrupt vault salt".to_string())?;
        let old_kek = Self::derive_password_kek(current_password, &old_salt, guard.meta.iterations)?;
        let dek = Self::unwrap_dek(&old_kek, &guard.meta.wrapped_dek_b64)
            .map_err(|_| "Current password is incorrect".to_string())?;

        let mut new_salt = [0u8; SALT_LEN];
        self.rng.fill(&mut new_salt).map_err(|_| "rng failed for salt".to_string())?;
        let new_kek = Self::derive_password_kek(new_password, &new_salt, PBKDF2_ITERATIONS)?;
        let wrapped = Self::wrap_dek(&self.rng, &new_kek, &dek)?;
        let meta = VaultMeta {
            version: VAULT_VERSION,
            mode: "password".to_string(),
            salt_b64: B64.encode(new_salt),
            iterations: PBKDF2_ITERATIONS,
            wrapped_dek_b64: wrapped,
            created_at_ms: guard.meta.created_at_ms,
        };
        Self::write_meta(&self.vault_path, &meta)?;
        guard.meta = meta;
        guard.dek = Some(dek);
        Ok(self.build_status(&guard))
    }

    pub fn disable_password(&self, current_password: &str) -> Result<VaultStatus, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode != "password" {
            return Err("Password lock is not enabled".to_string());
        }
        let old_salt = B64
            .decode(guard.meta.salt_b64.trim())
            .map_err(|_| "corrupt vault salt".to_string())?;
        let old_kek = Self::derive_password_kek(current_password, &old_salt, guard.meta.iterations)?;
        let dek = Self::unwrap_dek(&old_kek, &guard.meta.wrapped_dek_b64)
            .map_err(|_| "Current password is incorrect".to_string())?;

        let mut device_kek = [0u8; DEK_LEN];
        self.rng.fill(&mut device_kek).map_err(|_| "rng failed for KEK".to_string())?;
        Self::save_device_kek(&self.fallback_kek_path, self.use_fallback_only, &device_kek)?;
        let wrapped = Self::wrap_dek(&self.rng, &device_kek, &dek)?;
        let meta = VaultMeta {
            version: VAULT_VERSION,
            mode: "basic".to_string(),
            salt_b64: String::new(),
            iterations: 0,
            wrapped_dek_b64: wrapped,
            created_at_ms: guard.meta.created_at_ms,
        };
        Self::write_meta(&self.vault_path, &meta)?;
        guard.meta = meta;
        guard.dek = Some(dek);
        Ok(self.build_status(&guard))
    }

    pub fn reset(&self) -> Result<VaultStatus, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut d) = guard.dek {
            d.fill(0);
        }
        let _ = std::fs::remove_file(&self.vault_path);
        Self::delete_device_kek(&self.fallback_kek_path, self.use_fallback_only);
        let (meta, dek) = Self::create_basic_vault(
            &self.rng,
            &self.vault_path,
            &self.fallback_kek_path,
            self.use_fallback_only,
        )?;
        guard.meta = meta;
        guard.dek = Some(dek);
        self.clear_recovery_state();
        Ok(self.build_status(&guard))
    }
}

fn aead_encrypt(rng: &SystemRandom, key_bytes: &[u8; DEK_LEN], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "failed initializing AES-256-GCM key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rng.fill(&mut nonce_bytes)
        .map_err(|_| "rng failed for nonce".to_string())?;
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let mut in_out = plaintext.to_vec();
    key.seal_in_place_append_tag(nonce, Aad::empty(), &mut in_out)
        .map_err(|_| "encryption failed".to_string())?;
    let mut out = Vec::with_capacity(VAULT_MAGIC.len() + NONCE_LEN + in_out.len());
    out.extend_from_slice(VAULT_MAGIC);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&in_out);
    Ok(out)
}

fn aead_decrypt(key_bytes: &[u8; DEK_LEN], blob: &[u8]) -> Result<Vec<u8>, String> {
    let header_len = VAULT_MAGIC.len() + NONCE_LEN;
    if blob.len() < header_len || !blob.starts_with(VAULT_MAGIC) {
        return Err("invalid encrypted blob header".to_string());
    }
    let nonce_bytes: [u8; NONCE_LEN] = blob[VAULT_MAGIC.len()..header_len]
        .try_into()
        .map_err(|_| "invalid nonce".to_string())?;
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "failed initializing AES-256-GCM key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let mut buf = blob[header_len..].to_vec();
    let plain = key
        .open_in_place(Nonce::assume_unique_for_key(nonce_bytes), Aad::empty(), &mut buf)
        .map_err(|_| "decryption failed (wrong key or corrupt data)".to_string())?;
    Ok(plain.to_vec())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_vault_basic_encrypt_decrypt_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DataVault::open(dir.path().to_path_buf(), true);
        let st = vault.status();
        assert_eq!(st.mode, "basic");
        assert!(!st.locked);
        assert!(!st.has_password);

        let ct = vault.encrypt_bytes(b"hello zeroquota").unwrap();
        assert!(DataVault::is_encrypted_blob(&ct));
        assert_ne!(ct, b"hello zeroquota");
        assert_eq!(vault.decrypt_or_plain(&ct).unwrap(), b"hello zeroquota");
        assert_eq!(vault.decrypt_or_plain(b"legacy plain").unwrap(), b"legacy plain");
    }

    #[test]
    fn test_vault_password_upgrade_lock_unlock_and_wrong_password() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DataVault::open(dir.path().to_path_buf(), true);
        let ct = vault.encrypt_bytes(b"secret thumb").unwrap();

        let st = vault.enable_password("1234").unwrap();
        assert_eq!(st.mode, "password");
        assert!(st.has_password);
        assert!(!st.locked);
        assert!(!dir.path().join(".vault.kek").exists());

        let locked = vault.lock().unwrap();
        assert!(locked.locked);
        assert!(vault.encrypt_bytes(b"x").is_err());
        assert!(vault.decrypt_or_plain(&ct).is_err());
        assert!(vault.unlock("wrong").is_err());

        let unlocked = vault.unlock("1234").unwrap();
        assert!(!unlocked.locked);
        assert_eq!(vault.decrypt_or_plain(&ct).unwrap(), b"secret thumb");
    }

    #[test]
    fn test_vault_change_and_disable_password_preserves_dek() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DataVault::open(dir.path().to_path_buf(), true);
        let ct = vault.encrypt_bytes(b"persistent data").unwrap();

        vault.enable_password("oldpass").unwrap();
        assert!(vault.change_password("bad", "newpass").is_err());
        vault.change_password("oldpass", "newpass").unwrap();
        vault.lock().unwrap();
        assert!(vault.unlock("oldpass").is_err());
        vault.unlock("newpass").unwrap();
        assert_eq!(vault.decrypt_or_plain(&ct).unwrap(), b"persistent data");

        vault.disable_password("newpass").unwrap();
        let reopened = DataVault::open(dir.path().to_path_buf(), true);
        assert!(!reopened.is_locked());
        assert_eq!(reopened.decrypt_or_plain(&ct).unwrap(), b"persistent data");
    }

    #[test]
    fn test_vault_persists_across_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let vault1 = DataVault::open(dir.path().to_path_buf(), true);
        let ct = vault1.encrypt_bytes(b"survives update").unwrap();
        drop(vault1);

        let vault2 = DataVault::open(dir.path().to_path_buf(), true);
        assert!(!vault2.is_locked());
        assert_eq!(vault2.decrypt_or_plain(&ct).unwrap(), b"survives update");

        vault2.enable_password("pw1234").unwrap();
        drop(vault2);

        let vault3 = DataVault::open(dir.path().to_path_buf(), true);
        assert!(vault3.is_locked());
        assert!(vault3.status().has_password);
        vault3.unlock("pw1234").unwrap();
        assert_eq!(vault3.decrypt_or_plain(&ct).unwrap(), b"survives update");
    }
}
