use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::hkdf;
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

const SERVICE_NAME: &str = "zeroquota";
const KEYRING_KEK_USER: &str = "vault_device_kek";
const VAULT_MAGIC: &[u8; 6] = b"ZQENC1";
const VAULT_VERSION: u32 = 2;
const PBKDF2_ITERATIONS: u32 = 310_000;
pub const MIN_PASSWORD_LEN: usize = 8;
pub const DEFAULT_MAX_FAILED_ATTEMPTS: u32 = 10;
pub const DEFAULT_COOLDOWN_AFTER_ATTEMPTS: u32 = 3;
pub const DEFAULT_COOLDOWN_SECONDS: u32 = 60;
const DEK_LEN: usize = 32;
const SALT_LEN: usize = 16;
const HKDF_INFO_KEK_V2: &[u8] = b"zeroquota-vault-kek-v2";
const HKDF_INFO_BOOT_PREFS: &[u8] = b"zeroquota-boot-prefs-v2";

fn default_max_failed_attempts() -> u32 {
    DEFAULT_MAX_FAILED_ATTEMPTS
}

fn default_cooldown_after_attempts() -> u32 {
    DEFAULT_COOLDOWN_AFTER_ATTEMPTS
}

fn default_cooldown_seconds() -> u32 {
    DEFAULT_COOLDOWN_SECONDS
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultMeta {
    version: u32,
    mode: String, // "basic" | "password" | "disabled"
    salt_b64: String,
    iterations: u32,
    wrapped_dek_b64: String,
    created_at_ms: i64,
    #[serde(default = "default_max_failed_attempts")]
    max_failed_attempts: u32,
    #[serde(default = "default_cooldown_after_attempts")]
    cooldown_after_attempts: u32,
    #[serde(default = "default_cooldown_seconds")]
    cooldown_seconds: u32,
    #[serde(default)]
    failed_attempts: u32,
    #[serde(default)]
    cooldown_until_ms: i64,
    #[serde(default)]
    web_unlock_disabled: bool,
    #[serde(default)]
    web_failed_attempts: u32,
    #[serde(default)]
    web_cooldown_until_ms: i64,
    #[serde(default)]
    web_unlock_blocked: bool,
}

#[derive(Debug, Clone)]
pub enum UnlockOutcome {
    Unlocked(Box<VaultStatus>),
    MaxAttemptsReached,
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
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub mode: String, // "basic" | "password" | "disabled"
    pub locked: bool,
    pub has_password: bool,
    pub cipher: String,
    pub kdf: String,
    pub created_at_ms: i64,
    #[serde(default = "default_max_failed_attempts")]
    pub max_failed_attempts: u32,
    #[serde(default = "default_cooldown_after_attempts")]
    pub cooldown_after_attempts: u32,
    #[serde(default = "default_cooldown_seconds")]
    pub cooldown_seconds: u32,
    #[serde(default)]
    pub failed_attempts: u32,
    #[serde(default)]
    pub remaining_attempts: Option<u32>,
    #[serde(default)]
    pub cooldown_until_ms: i64,
    #[serde(default)]
    pub cooldown_remaining_secs: u64,
    #[serde(default)]
    pub web_unlock_disabled: bool,
    #[serde(default)]
    pub web_failed_attempts: u32,
    #[serde(default)]
    pub web_remaining_attempts: Option<u32>,
    #[serde(default)]
    pub web_cooldown_until_ms: i64,
    #[serde(default)]
    pub web_cooldown_remaining_secs: u64,
    #[serde(default)]
    pub web_unlock_blocked: bool,
    #[serde(default)]
    pub auto_reset_triggered: bool,
    #[serde(default)]
    pub recovery: VaultRecoveryState,
}

fn default_true() -> bool {
    true
}

struct VaultInner {
    meta: VaultMeta,
    dek: Option<[u8; DEK_LEN]>,
}

/// Persistent two-tier encryption vault for local database, config, tokens, and cache.
/// - **Basic mode (default)**: Random 256-bit DEK wrapped by a random 256-bit device secret
///   stored in OS Keyring (with 0600 local fallback for headless/CI environments). Zero prompt,
///   persists seamlessly across app version updates.
/// - **Enhanced Password mode (v2 dual-factor)**: DEK is wrapped with a key derived from BOTH
///   the user's password (min 8 chars, PBKDF2-HMAC-SHA256 310,000x) AND a fresh 256-bit device
///   secret stored in OS Keyring combined via HKDF-SHA256. Decrypting any local data requires
///   both the user's password and this device's OS Keyring secret.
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
                if meta.mode == "disabled" {
                    return Self {
                        vault_path,
                        fallback_kek_path,
                        use_fallback_only,
                        rng,
                        inner: RwLock::new(VaultInner { meta, dek: None }),
                        recovery: RwLock::new(VaultRecoveryState::default()),
                    };
                }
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
                    max_failed_attempts: DEFAULT_MAX_FAILED_ATTEMPTS,
                    cooldown_after_attempts: DEFAULT_COOLDOWN_AFTER_ATTEMPTS,
                    cooldown_seconds: DEFAULT_COOLDOWN_SECONDS,
                    failed_attempts: 0,
                    cooldown_until_ms: 0,
                    web_unlock_disabled: false,
                    web_failed_attempts: 0,
                    web_cooldown_until_ms: 0,
                    web_unlock_blocked: false,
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
            max_failed_attempts: DEFAULT_MAX_FAILED_ATTEMPTS,
            cooldown_after_attempts: DEFAULT_COOLDOWN_AFTER_ATTEMPTS,
            cooldown_seconds: DEFAULT_COOLDOWN_SECONDS,
            failed_attempts: 0,
            cooldown_until_ms: 0,
            web_unlock_disabled: false,
            web_failed_attempts: 0,
            web_cooldown_until_ms: 0,
            web_unlock_blocked: false,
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

    fn derive_dual_factor_kek(
        password: &str,
        device_secret: &[u8; DEK_LEN],
        salt: &[u8],
        iterations: u32,
    ) -> Result<[u8; DEK_LEN], String> {
        let mut pw_key = Self::derive_password_kek(password, salt, iterations)?;
        let mut ikm = [0u8; DEK_LEN * 2];
        ikm[..DEK_LEN].copy_from_slice(&pw_key);
        ikm[DEK_LEN..].copy_from_slice(device_secret);
        pw_key.fill(0);

        let hkdf_salt = hkdf::Salt::new(hkdf::HKDF_SHA256, salt);
        let prk = hkdf_salt.extract(&ikm);
        ikm.fill(0);
        let okm = prk
            .expand(&[HKDF_INFO_KEK_V2], hkdf::HKDF_SHA256)
            .map_err(|_| "failed deriving dual-factor key".to_string())?;
        let mut out = [0u8; DEK_LEN];
        okm.fill(&mut out)
            .map_err(|_| "failed filling dual-factor key".to_string())?;
        Ok(out)
    }

    fn derive_boot_prefs_key(device_secret: &[u8; DEK_LEN]) -> Result<[u8; DEK_LEN], String> {
        let hkdf_salt = hkdf::Salt::new(hkdf::HKDF_SHA256, b"zeroquota-boot-prefs");
        let prk = hkdf_salt.extract(device_secret);
        let okm = prk
            .expand(&[HKDF_INFO_BOOT_PREFS], hkdf::HKDF_SHA256)
            .map_err(|_| "failed deriving boot prefs key".to_string())?;
        let mut out = [0u8; DEK_LEN];
        okm.fill(&mut out)
            .map_err(|_| "failed filling boot prefs key".to_string())?;
        Ok(out)
    }

    /// Encrypts pre-unlock UI boot preferences with an HKDF subkey of the OS Keyring device secret.
    pub fn encrypt_boot_prefs(&self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        if self.is_disabled() {
            return Ok(plaintext.to_vec());
        }
        let mut device_secret = Self::load_device_kek(&self.fallback_kek_path, self.use_fallback_only)
            .ok_or_else(|| "Device encryption key unavailable".to_string())?;
        let mut key = Self::derive_boot_prefs_key(&device_secret)?;
        device_secret.fill(0);
        let res = aead_encrypt(&self.rng, &key, plaintext);
        key.fill(0);
        res
    }

    /// Decrypts pre-unlock UI boot preferences (accepting legacy plaintext JSON for migration).
    pub fn decrypt_boot_prefs_or_plain(&self, data: &[u8]) -> Result<Vec<u8>, String> {
        if !data.starts_with(VAULT_MAGIC) {
            return Ok(data.to_vec());
        }
        let mut device_secret = Self::load_device_kek(&self.fallback_kek_path, self.use_fallback_only)
            .ok_or_else(|| "Device encryption key unavailable".to_string())?;
        let mut key = Self::derive_boot_prefs_key(&device_secret)?;
        device_secret.fill(0);
        let res = aead_decrypt(&key, data);
        key.fill(0);
        res
    }

    fn unwrap_password_meta(&self, meta: &VaultMeta, password: &str) -> Result<[u8; DEK_LEN], String> {
        let salt = B64
            .decode(meta.salt_b64.trim())
            .map_err(|_| "corrupt vault salt".to_string())?;
        if meta.version >= 2 {
            let mut device_secret = Self::load_device_kek(&self.fallback_kek_path, self.use_fallback_only)
                .ok_or_else(|| {
                    "Device key missing from OS Keyring. Cannot unlock on this device without resetting vault."
                        .to_string()
                })?;
            let mut kek = Self::derive_dual_factor_kek(password, &device_secret, &salt, meta.iterations)?;
            device_secret.fill(0);
            let res = Self::unwrap_dek(&kek, &meta.wrapped_dek_b64);
            kek.fill(0);
            res.map_err(|_| "Invalid password".to_string())
        } else {
            let mut kek = Self::derive_password_kek(password, &salt, meta.iterations)?;
            let res = Self::unwrap_dek(&kek, &meta.wrapped_dek_b64);
            kek.fill(0);
            res.map_err(|_| "Invalid password".to_string())
        }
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

    pub fn is_disabled(&self) -> bool {
        self.inner
            .read()
            .map(|g| g.meta.mode == "disabled")
            .unwrap_or(false)
    }

    pub fn is_locked(&self) -> bool {
        self.inner
            .read()
            .map(|g| g.meta.mode != "disabled" && g.dek.is_none())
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
        let is_disabled = guard.meta.mode == "disabled";
        let is_pw = guard.meta.mode == "password";
        let now = now_ms();
        let cooldown_remaining_secs = if is_pw && guard.meta.cooldown_until_ms > now {
            ((guard.meta.cooldown_until_ms - now + 999) / 1000) as u64
        } else {
            0
        };
        let remaining_attempts = if is_pw && guard.meta.max_failed_attempts > 0 {
            Some(guard.meta.max_failed_attempts.saturating_sub(guard.meta.failed_attempts))
        } else {
            None
        };
        let web_limit = if guard.meta.max_failed_attempts > 0 {
            guard.meta.max_failed_attempts
        } else {
            DEFAULT_MAX_FAILED_ATTEMPTS
        };
        let web_cooldown_remaining_secs = if is_pw && guard.meta.web_cooldown_until_ms > now {
            ((guard.meta.web_cooldown_until_ms - now + 999) / 1000) as u64
        } else {
            0
        };
        let web_remaining_attempts = if is_pw {
            Some(web_limit.saturating_sub(guard.meta.web_failed_attempts))
        } else {
            None
        };
        VaultStatus {
            initialized: true,
            enabled: !is_disabled,
            mode: guard.meta.mode.clone(),
            locked: !is_disabled && guard.dek.is_none(),
            has_password: is_pw,
            cipher: if is_disabled {
                "Disabled".to_string()
            } else {
                "Protected".to_string()
            },
            kdf: if is_disabled {
                "None".to_string()
            } else if is_pw {
                "Password + OS Keyring".to_string()
            } else {
                "OS Keyring".to_string()
            },
            created_at_ms: guard.meta.created_at_ms,
            max_failed_attempts: guard.meta.max_failed_attempts,
            cooldown_after_attempts: guard.meta.cooldown_after_attempts,
            cooldown_seconds: guard.meta.cooldown_seconds,
            failed_attempts: if is_pw { guard.meta.failed_attempts } else { 0 },
            remaining_attempts,
            cooldown_until_ms: if cooldown_remaining_secs > 0 {
                guard.meta.cooldown_until_ms
            } else {
                0
            },
            cooldown_remaining_secs,
            web_unlock_disabled: guard.meta.web_unlock_disabled,
            web_failed_attempts: if is_pw { guard.meta.web_failed_attempts } else { 0 },
            web_remaining_attempts,
            web_cooldown_until_ms: if web_cooldown_remaining_secs > 0 {
                guard.meta.web_cooldown_until_ms
            } else {
                0
            },
            web_cooldown_remaining_secs,
            web_unlock_blocked: is_pw && guard.meta.web_unlock_blocked,
            auto_reset_triggered: false,
            recovery: self.recovery_state(),
        }
    }

    pub fn status(&self) -> VaultStatus {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        self.build_status(&guard)
    }

    pub fn encrypt_bytes(&self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode == "disabled" {
            return Ok(plaintext.to_vec());
        }
        let dek = guard.dek.ok_or_else(|| "Vault is locked".to_string())?;
        aead_encrypt(&self.rng, &dek, plaintext)
    }

    pub fn decrypt_or_plain(&self, data: &[u8]) -> Result<Vec<u8>, String> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode == "disabled" {
            if data.starts_with(VAULT_MAGIC) {
                return Err("Encrypted file found while encryption is disabled".to_string());
            }
            return Ok(data.to_vec());
        }
        let dek = guard.dek.ok_or_else(|| "Vault is locked".to_string())?;
        if data.starts_with(VAULT_MAGIC) {
            aead_decrypt(&dek, data)
        } else {
            Ok(data.to_vec())
        }
    }

    /// Verifies the user's current password when password mode is enabled.
    pub fn verify_password(&self, password: &str) -> Result<(), String> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode != "password" {
            return Ok(());
        }
        let mut dek = self.unwrap_password_meta(&guard.meta, password).map_err(|e| {
            if e == "Invalid password" {
                "Current password is incorrect".to_string()
            } else {
                e
            }
        })?;
        dek.fill(0);
        Ok(())
    }

    /// Switches a disabled vault back to OS Keyring basic encryption by creating a fresh DEK
    /// and device secret. Caller should immediately encrypt all local data on disk.
    pub fn enable_encryption(&self) -> Result<VaultStatus, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode != "disabled" {
            return Ok(self.build_status(&guard));
        }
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

    /// Finalizes disabling encryption AFTER all local files have been decrypted to plaintext.
    /// Zeroizes the in-memory DEK, removes the OS Keyring device secret, and records `mode = "disabled"`.
    pub fn finalize_disable_encryption(&self) -> Result<VaultStatus, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut d) = guard.dek {
            d.fill(0);
        }
        guard.dek = None;
        Self::delete_device_kek(&self.fallback_kek_path, self.use_fallback_only);
        let meta = VaultMeta {
            version: VAULT_VERSION,
            mode: "disabled".to_string(),
            salt_b64: String::new(),
            iterations: 0,
            wrapped_dek_b64: String::new(),
            created_at_ms: guard.meta.created_at_ms,
            max_failed_attempts: guard.meta.max_failed_attempts,
            cooldown_after_attempts: guard.meta.cooldown_after_attempts,
            cooldown_seconds: guard.meta.cooldown_seconds,
            failed_attempts: 0,
            cooldown_until_ms: 0,
            web_unlock_disabled: guard.meta.web_unlock_disabled,
            web_failed_attempts: 0,
            web_cooldown_until_ms: 0,
            web_unlock_blocked: false,
        };
        Self::write_meta(&self.vault_path, &meta)?;
        guard.meta = meta;
        self.clear_recovery_state();
        Ok(self.build_status(&guard))
    }

    pub fn enable_password(&self, new_password: &str) -> Result<VaultStatus, String> {
        if new_password.chars().count() < MIN_PASSWORD_LEN {
            return Err(format!("Password must be at least {MIN_PASSWORD_LEN} characters"));
        }
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode == "password" {
            return Err("Password lock is already enabled".to_string());
        }
        let dek = guard.dek.ok_or_else(|| "Vault is locked".to_string())?;
        // Rotate device secret in OS Keyring so any previously copied basic-mode vault.json
        // is immediately invalidated, and bind BOTH password + OS Keyring secret into KEK.
        let mut device_secret = [0u8; DEK_LEN];
        self.rng
            .fill(&mut device_secret)
            .map_err(|_| "rng failed for device secret".to_string())?;
        let mut salt = [0u8; SALT_LEN];
        self.rng
            .fill(&mut salt)
            .map_err(|_| "rng failed for salt".to_string())?;
        let mut kek =
            Self::derive_dual_factor_kek(new_password, &device_secret, &salt, PBKDF2_ITERATIONS)?;
        let wrapped = Self::wrap_dek(&self.rng, &kek, &dek)?;
        kek.fill(0);
        let save_res = Self::save_device_kek(&self.fallback_kek_path, self.use_fallback_only, &device_secret);
        device_secret.fill(0);
        save_res?;
        let meta = VaultMeta {
            version: VAULT_VERSION,
            mode: "password".to_string(),
            salt_b64: B64.encode(salt),
            iterations: PBKDF2_ITERATIONS,
            wrapped_dek_b64: wrapped,
            created_at_ms: guard.meta.created_at_ms,
            max_failed_attempts: guard.meta.max_failed_attempts,
            cooldown_after_attempts: guard.meta.cooldown_after_attempts,
            cooldown_seconds: guard.meta.cooldown_seconds,
            failed_attempts: 0,
            cooldown_until_ms: 0,
            web_unlock_disabled: guard.meta.web_unlock_disabled,
            web_failed_attempts: 0,
            web_cooldown_until_ms: 0,
            web_unlock_blocked: false,
        };
        Self::write_meta(&self.vault_path, &meta)?;
        guard.meta = meta;
        Ok(self.build_status(&guard))
    }

    pub fn update_policy(
        &self,
        max_failed_attempts: u32,
        cooldown_after_attempts: u32,
        cooldown_seconds: u32,
        web_unlock_disabled: Option<bool>,
    ) -> Result<VaultStatus, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode != "disabled" && guard.dek.is_none() {
            return Err("Vault is locked".to_string());
        }
        guard.meta.max_failed_attempts = if max_failed_attempts == 0 {
            0
        } else {
            max_failed_attempts.clamp(3, 50)
        };
        guard.meta.cooldown_after_attempts = if cooldown_after_attempts == 0 {
            0
        } else {
            cooldown_after_attempts.clamp(1, 20)
        };
        guard.meta.cooldown_seconds = cooldown_seconds.clamp(10, 3600);
        if let Some(disabled) = web_unlock_disabled {
            guard.meta.web_unlock_disabled = disabled;
        }
        Self::write_meta(&self.vault_path, &guard.meta)?;
        Ok(self.build_status(&guard))
    }

    pub fn unlock(&self, password: &str) -> Result<VaultStatus, String> {
        match self.unlock_checked(password)? {
            UnlockOutcome::Unlocked(st) => Ok(*st),
            UnlockOutcome::MaxAttemptsReached => {
                Err("Maximum failed password attempts reached".to_string())
            }
        }
    }

    pub fn unlock_checked(&self, password: &str) -> Result<UnlockOutcome, String> {
        self.unlock_checked_for(password, false)
    }

    /// Unlocks the vault with separate brute-force protection for Desktop (`from_web = false`)
    /// vs. WebUI (`from_web = true`):
    /// - **Desktop**: tracks `failed_attempts` & `cooldown_until_ms`; reaching `max_failed_attempts`
    ///   triggers `UnlockOutcome::MaxAttemptsReached` (auto-reset).
    /// - **WebUI**: NEVER triggers auto-reset and NEVER increments Desktop's counter. Uses an
    ///   isolated counter + exponential backoff cooldown (`1x, 2x, 4x...`), and blocks WebUI unlock
    ///   entirely once the limit is reached until the owner unlocks directly on Desktop.
    pub fn unlock_checked_for(
        &self,
        password: &str,
        from_web: bool,
    ) -> Result<UnlockOutcome, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode != "password" {
            return Ok(UnlockOutcome::Unlocked(Box::new(self.build_status(&guard))));
        }
        let now = now_ms();
        if from_web {
            if guard.meta.web_unlock_disabled {
                return Err("WEB_UNLOCK_DISABLED".to_string());
            }
            if guard.meta.web_unlock_blocked {
                return Err("WEB_UNLOCK_BLOCKED".to_string());
            }
            if guard.meta.web_cooldown_until_ms > now {
                let rem_secs = ((guard.meta.web_cooldown_until_ms - now + 999) / 1000) as u64;
                return Err(format!("COOLDOWN:{rem_secs}"));
            }
        } else if guard.meta.cooldown_until_ms > now {
            let rem_secs = ((guard.meta.cooldown_until_ms - now + 999) / 1000) as u64;
            return Err(format!("COOLDOWN:{rem_secs}"));
        }

        let dek = match self.unwrap_password_meta(&guard.meta, password) {
            Ok(d) => d,
            Err(err) if err == "Invalid password" => {
                if from_web {
                    guard.meta.web_failed_attempts =
                        guard.meta.web_failed_attempts.saturating_add(1);
                    let web_limit = if guard.meta.max_failed_attempts > 0 {
                        guard.meta.max_failed_attempts
                    } else {
                        DEFAULT_MAX_FAILED_ATTEMPTS
                    };
                    if guard.meta.web_failed_attempts >= web_limit {
                        guard.meta.web_unlock_blocked = true;
                        guard.meta.web_cooldown_until_ms = 0;
                        let _ = Self::write_meta(&self.vault_path, &guard.meta);
                        return Err("WEB_UNLOCK_BLOCKED".to_string());
                    }
                    if guard.meta.cooldown_after_attempts > 0
                        && guard.meta.cooldown_seconds > 0
                        && guard
                            .meta
                            .web_failed_attempts
                            .is_multiple_of(guard.meta.cooldown_after_attempts)
                    {
                        let stage = (guard.meta.web_failed_attempts
                            / guard.meta.cooldown_after_attempts)
                            .saturating_sub(1)
                            .min(4);
                        let multiplier = 1u32 << stage;
                        let wait_secs = guard
                            .meta
                            .cooldown_seconds
                            .saturating_mul(multiplier)
                            .min(3600);
                        guard.meta.web_cooldown_until_ms =
                            now.saturating_add(i64::from(wait_secs) * 1000);
                    } else if guard.meta.web_cooldown_until_ms > 0
                        && guard.meta.web_cooldown_until_ms <= now
                    {
                        guard.meta.web_cooldown_until_ms = 0;
                    }
                    let _ = Self::write_meta(&self.vault_path, &guard.meta);
                    return Err("Invalid password".to_string());
                }

                guard.meta.failed_attempts = guard.meta.failed_attempts.saturating_add(1);
                if guard.meta.max_failed_attempts > 0
                    && guard.meta.failed_attempts >= guard.meta.max_failed_attempts
                {
                    let _ = Self::write_meta(&self.vault_path, &guard.meta);
                    return Ok(UnlockOutcome::MaxAttemptsReached);
                }
                if guard.meta.cooldown_after_attempts > 0
                    && guard.meta.cooldown_seconds > 0
                    && guard
                        .meta
                        .failed_attempts
                        .is_multiple_of(guard.meta.cooldown_after_attempts)
                {
                    guard.meta.cooldown_until_ms =
                        now.saturating_add(i64::from(guard.meta.cooldown_seconds) * 1000);
                } else if guard.meta.cooldown_until_ms > 0 && guard.meta.cooldown_until_ms <= now {
                    guard.meta.cooldown_until_ms = 0;
                }
                let _ = Self::write_meta(&self.vault_path, &guard.meta);
                return Err("Invalid password".to_string());
            }
            Err(err) => return Err(err),
        };
        let had_attempts = guard.meta.failed_attempts > 0
            || guard.meta.cooldown_until_ms > 0
            || guard.meta.web_failed_attempts > 0
            || guard.meta.web_cooldown_until_ms > 0
            || guard.meta.web_unlock_blocked;
        guard.meta.failed_attempts = 0;
        guard.meta.cooldown_until_ms = 0;
        guard.meta.web_failed_attempts = 0;
        guard.meta.web_cooldown_until_ms = 0;
        guard.meta.web_unlock_blocked = false;
        // Transparently upgrade legacy v1 password-only vaults to v2 (Password + OS Keyring)
        let mut wrote_meta = false;
        if guard.meta.version < VAULT_VERSION {
            let mut device_secret = [0u8; DEK_LEN];
            let mut new_salt = [0u8; SALT_LEN];
            if self.rng.fill(&mut device_secret).is_ok()
                && self.rng.fill(&mut new_salt).is_ok()
            {
                if let Ok(mut new_kek) = Self::derive_dual_factor_kek(
                    password,
                    &device_secret,
                    &new_salt,
                    PBKDF2_ITERATIONS,
                ) {
                    if let Ok(wrapped) = Self::wrap_dek(&self.rng, &new_kek, &dek) {
                        if Self::save_device_kek(
                            &self.fallback_kek_path,
                            self.use_fallback_only,
                            &device_secret,
                        )
                        .is_ok()
                        {
                            let upgraded = VaultMeta {
                                version: VAULT_VERSION,
                                mode: "password".to_string(),
                                salt_b64: B64.encode(new_salt),
                                iterations: PBKDF2_ITERATIONS,
                                wrapped_dek_b64: wrapped,
                                created_at_ms: guard.meta.created_at_ms,
                                max_failed_attempts: guard.meta.max_failed_attempts,
                                cooldown_after_attempts: guard.meta.cooldown_after_attempts,
                                cooldown_seconds: guard.meta.cooldown_seconds,
                                failed_attempts: 0,
                                cooldown_until_ms: 0,
                                web_unlock_disabled: guard.meta.web_unlock_disabled,
                                web_failed_attempts: 0,
                                web_cooldown_until_ms: 0,
                                web_unlock_blocked: false,
                            };
                            if Self::write_meta(&self.vault_path, &upgraded).is_ok() {
                                guard.meta = upgraded;
                                wrote_meta = true;
                            }
                        }
                    }
                    new_kek.fill(0);
                }
            }
            device_secret.fill(0);
        }
        if had_attempts && !wrote_meta {
            let _ = Self::write_meta(&self.vault_path, &guard.meta);
        }
        guard.dek = Some(dek);
        Ok(UnlockOutcome::Unlocked(Box::new(self.build_status(&guard))))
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
        if new_password.chars().count() < MIN_PASSWORD_LEN {
            return Err(format!("New password must be at least {MIN_PASSWORD_LEN} characters"));
        }
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode != "password" {
            return Err("Password lock is not enabled".to_string());
        }
        let dek = self
            .unwrap_password_meta(&guard.meta, current_password)
            .map_err(|e| {
                if e == "Invalid password" {
                    "Current password is incorrect".to_string()
                } else {
                    e
                }
            })?;

        let mut device_secret = [0u8; DEK_LEN];
        self.rng
            .fill(&mut device_secret)
            .map_err(|_| "rng failed for device secret".to_string())?;
        let mut new_salt = [0u8; SALT_LEN];
        self.rng
            .fill(&mut new_salt)
            .map_err(|_| "rng failed for salt".to_string())?;
        let mut new_kek = Self::derive_dual_factor_kek(
            new_password,
            &device_secret,
            &new_salt,
            PBKDF2_ITERATIONS,
        )?;
        let wrapped = Self::wrap_dek(&self.rng, &new_kek, &dek)?;
        new_kek.fill(0);
        let save_res = Self::save_device_kek(&self.fallback_kek_path, self.use_fallback_only, &device_secret);
        device_secret.fill(0);
        save_res?;
        let meta = VaultMeta {
            version: VAULT_VERSION,
            mode: "password".to_string(),
            salt_b64: B64.encode(new_salt),
            iterations: PBKDF2_ITERATIONS,
            wrapped_dek_b64: wrapped,
            created_at_ms: guard.meta.created_at_ms,
            max_failed_attempts: guard.meta.max_failed_attempts,
            cooldown_after_attempts: guard.meta.cooldown_after_attempts,
            cooldown_seconds: guard.meta.cooldown_seconds,
            failed_attempts: 0,
            cooldown_until_ms: 0,
            web_unlock_disabled: guard.meta.web_unlock_disabled,
            web_failed_attempts: 0,
            web_cooldown_until_ms: 0,
            web_unlock_blocked: false,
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
        let dek = self
            .unwrap_password_meta(&guard.meta, current_password)
            .map_err(|e| {
                if e == "Invalid password" {
                    "Current password is incorrect".to_string()
                } else {
                    e
                }
            })?;

        let mut device_kek = [0u8; DEK_LEN];
        self.rng
            .fill(&mut device_kek)
            .map_err(|_| "rng failed for KEK".to_string())?;
        Self::save_device_kek(&self.fallback_kek_path, self.use_fallback_only, &device_kek)?;
        let wrapped = Self::wrap_dek(&self.rng, &device_kek, &dek)?;
        device_kek.fill(0);
        let meta = VaultMeta {
            version: VAULT_VERSION,
            mode: "basic".to_string(),
            salt_b64: String::new(),
            iterations: 0,
            wrapped_dek_b64: wrapped,
            created_at_ms: guard.meta.created_at_ms,
            max_failed_attempts: guard.meta.max_failed_attempts,
            cooldown_after_attempts: guard.meta.cooldown_after_attempts,
            cooldown_seconds: guard.meta.cooldown_seconds,
            failed_attempts: 0,
            cooldown_until_ms: 0,
            web_unlock_disabled: guard.meta.web_unlock_disabled,
            web_failed_attempts: 0,
            web_cooldown_until_ms: 0,
            web_unlock_blocked: false,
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

        // Enforce minimum 8-character password
        assert!(vault.enable_password("1234567").is_err());

        let st = vault.enable_password("myStrongPass1").unwrap();
        assert_eq!(st.mode, "password");
        assert!(st.has_password);
        assert!(!st.locked);
        // Dual-factor v2 keeps a fresh device secret in OS Keyring / fallback file
        assert!(dir.path().join(".vault.kek").exists());

        let locked = vault.lock().unwrap();
        assert!(locked.locked);
        assert!(vault.encrypt_bytes(b"x").is_err());
        assert!(vault.decrypt_or_plain(&ct).is_err());
        assert!(vault.unlock("wrongPassword").is_err());

        let unlocked = vault.unlock("myStrongPass1").unwrap();
        assert!(!unlocked.locked);
        assert_eq!(vault.decrypt_or_plain(&ct).unwrap(), b"secret thumb");

        // Removing the OS Keyring device secret makes unlock FAIL even with the right password!
        vault.lock().unwrap();
        std::fs::remove_file(dir.path().join(".vault.kek")).unwrap();
        assert!(vault.unlock("myStrongPass1").is_err());
    }

    #[test]
    fn test_vault_change_and_disable_password_preserves_dek() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DataVault::open(dir.path().to_path_buf(), true);
        let ct = vault.encrypt_bytes(b"persistent data").unwrap();

        vault.enable_password("oldpass123").unwrap();
        assert!(vault.change_password("badpass123", "newpass123").is_err());
        assert!(vault.change_password("oldpass123", "short77").is_err());
        vault.change_password("oldpass123", "newpass123").unwrap();
        vault.lock().unwrap();
        assert!(vault.unlock("oldpass123").is_err());
        vault.unlock("newpass123").unwrap();
        assert_eq!(vault.decrypt_or_plain(&ct).unwrap(), b"persistent data");

        vault.disable_password("newpass123").unwrap();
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

        vault2.enable_password("pw12345678").unwrap();
        drop(vault2);

        let vault3 = DataVault::open(dir.path().to_path_buf(), true);
        assert!(vault3.is_locked());
        assert!(vault3.status().has_password);
        vault3.unlock("pw12345678").unwrap();
        assert_eq!(vault3.decrypt_or_plain(&ct).unwrap(), b"survives update");
    }

    #[test]
    fn test_vault_v1_password_auto_upgrades_to_v2_dual_factor() {
        let dir = tempfile::tempdir().unwrap();
        let rng = SystemRandom::new();
        let mut dek = [0u8; DEK_LEN];
        let mut salt = [0u8; SALT_LEN];
        rng.fill(&mut dek).unwrap();
        rng.fill(&mut salt).unwrap();
        let legacy_kek = DataVault::derive_password_kek("legacy1234", &salt, 10_000).unwrap();
        let wrapped = DataVault::wrap_dek(&rng, &legacy_kek, &dek).unwrap();
        let legacy_meta = VaultMeta {
            version: 1,
            mode: "password".to_string(),
            salt_b64: B64.encode(salt),
            iterations: 10_000,
            wrapped_dek_b64: wrapped,
            created_at_ms: now_ms(),
            max_failed_attempts: DEFAULT_MAX_FAILED_ATTEMPTS,
            cooldown_after_attempts: DEFAULT_COOLDOWN_AFTER_ATTEMPTS,
            cooldown_seconds: DEFAULT_COOLDOWN_SECONDS,
            failed_attempts: 0,
            cooldown_until_ms: 0,
            web_unlock_disabled: false,
            web_failed_attempts: 0,
            web_cooldown_until_ms: 0,
            web_unlock_blocked: false,
        };
        DataVault::write_meta(&dir.path().join("vault.json"), &legacy_meta).unwrap();
        let ct = aead_encrypt(&rng, &dek, b"legacy payload").unwrap();

        let vault = DataVault::open(dir.path().to_path_buf(), true);
        assert!(vault.is_locked());
        vault.unlock("legacy1234").unwrap();
        assert_eq!(vault.decrypt_or_plain(&ct).unwrap(), b"legacy payload");
        // Upgraded to v2: device secret now exists and is required for future unlocks
        assert!(dir.path().join(".vault.kek").exists());
        let raw_meta: VaultMeta =
            serde_json::from_str(&std::fs::read_to_string(dir.path().join("vault.json")).unwrap())
                .unwrap();
        assert_eq!(raw_meta.version, VAULT_VERSION);
    }

    #[test]
    fn test_vault_boot_prefs_encrypted_at_rest() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DataVault::open(dir.path().to_path_buf(), true);
        vault.enable_password("strongpass8").unwrap();
        vault.lock().unwrap();
        let enc = vault.encrypt_boot_prefs(br#"{"theme":"dark"}"#).unwrap();
        assert!(DataVault::is_encrypted_blob(&enc));
        assert_ne!(enc, br#"{"theme":"dark"}"#);
        assert_eq!(
            vault.decrypt_boot_prefs_or_plain(&enc).unwrap(),
            br#"{"theme":"dark"}"#
        );
    }

    #[test]
    fn test_vault_lockout_cooldown_persists_across_reopen_and_triggers_max_attempts() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DataVault::open(dir.path().to_path_buf(), true);
        vault.enable_password("correctPass99").unwrap();
        let pol = vault.update_policy(4, 2, 60, Some(false)).unwrap();
        assert_eq!(pol.max_failed_attempts, 4);
        assert_eq!(pol.cooldown_after_attempts, 2);
        assert_eq!(pol.cooldown_seconds, 60);

        vault.lock().unwrap();
        // Cannot change policy while locked
        assert!(vault.update_policy(0, 0, 10, None).is_err());

        // Attempt 1 fails -> remaining 3, no cooldown yet
        assert!(vault.unlock_checked("wrong111").is_err());
        let st1 = vault.status();
        assert_eq!(st1.failed_attempts, 1);
        assert_eq!(st1.remaining_attempts, Some(3));
        assert_eq!(st1.cooldown_remaining_secs, 0);

        // Attempt 2 fails -> remaining 2, 60s cooldown triggered and persisted
        assert!(vault.unlock_checked("wrong222").is_err());
        let st2 = vault.status();
        assert_eq!(st2.failed_attempts, 2);
        assert_eq!(st2.remaining_attempts, Some(2));
        assert!(st2.cooldown_remaining_secs >= 58);

        // Simulate app restart: reopen vault from disk -> cooldown & count MUST persist
        drop(vault);
        let reopened = DataVault::open(dir.path().to_path_buf(), true);
        let st_reopen = reopened.status();
        assert_eq!(st_reopen.failed_attempts, 2);
        assert_eq!(st_reopen.remaining_attempts, Some(2));
        assert!(st_reopen.cooldown_remaining_secs >= 58);
        // Even correct password is blocked while cooldown is active
        let cd_err = reopened.unlock_checked("correctPass99").unwrap_err();
        assert!(cd_err.starts_with("COOLDOWN:"), "got {cd_err}");

        // Expire cooldown cleanly in memory/file to test reaching max attempts (3 -> 4)
        {
            let mut g = reopened.inner.write().unwrap();
            g.meta.cooldown_until_ms = 0;
            DataVault::write_meta(&reopened.vault_path, &g.meta).unwrap();
        }
        assert!(reopened.unlock_checked("wrong333").is_err());
        assert_eq!(reopened.status().remaining_attempts, Some(1));

        // Attempt 4 hits max_failed_attempts=4 -> returns MaxAttemptsReached
        match reopened.unlock_checked("wrong444").unwrap() {
            UnlockOutcome::MaxAttemptsReached => {}
            UnlockOutcome::Unlocked(_) => panic!("expected MaxAttemptsReached"),
        }
    }

    #[test]
    fn test_vault_webui_bruteforce_never_wipes_and_blocks_until_desktop_unlock() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DataVault::open(dir.path().to_path_buf(), true);
        vault.enable_password("correctPass99").unwrap();
        vault.update_policy(4, 2, 30, Some(false)).unwrap();
        vault.lock().unwrap();

        // Wrong attempts from WebUI NEVER touch Desktop failed_attempts and NEVER trigger MaxAttemptsReached
        assert_eq!(vault.unlock_checked_for("bad1", true).unwrap_err(), "Invalid password");
        assert_eq!(vault.status().failed_attempts, 0);
        assert_eq!(vault.status().web_failed_attempts, 1);

        // 2nd wrong attempt from WebUI triggers 1x (30s) web cooldown
        assert_eq!(vault.unlock_checked_for("bad2", true).unwrap_err(), "Invalid password");
        assert!(vault.status().web_cooldown_remaining_secs >= 28);
        assert_eq!(vault.status().cooldown_remaining_secs, 0);

        // Expire web cooldown, continue to 3rd and 4th wrong attempt
        {
            let mut g = vault.inner.write().unwrap();
            g.meta.web_cooldown_until_ms = 0;
        }
        assert_eq!(vault.unlock_checked_for("bad3", true).unwrap_err(), "Invalid password");
        // 4th attempt hits limit=4 -> blocks WebUI unlock instead of wiping data!
        assert_eq!(vault.unlock_checked_for("bad4", true).unwrap_err(), "WEB_UNLOCK_BLOCKED");
        assert!(vault.status().web_unlock_blocked);
        assert_eq!(vault.status().failed_attempts, 0);

        // Persists block across reopen
        drop(vault);
        let reopened = DataVault::open(dir.path().to_path_buf(), true);
        assert!(reopened.status().web_unlock_blocked);
        assert_eq!(
            reopened.unlock_checked_for("correctPass99", true).unwrap_err(),
            "WEB_UNLOCK_BLOCKED"
        );

        // Owner unlocks directly on Desktop -> succeeds AND clears WebUI block!
        let unlocked = reopened.unlock_checked_for("correctPass99", false).unwrap();
        match unlocked {
            UnlockOutcome::Unlocked(st) => {
                assert!(!st.locked);
                assert!(!st.web_unlock_blocked);
                assert_eq!(st.web_failed_attempts, 0);
            }
            UnlockOutcome::MaxAttemptsReached => panic!("Desktop unlock should succeed"),
        }
    }
}
