use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use crate::rpc::types::WizSession;
use crate::vault::DataVault;

const SERVICE_NAME: &str = "zeroquota";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredWebSession {
    pub cookie_header: String,
    pub wiz: WizSession,
    #[serde(default)]
    pub accounts_cookie_header: Option<String>,
    #[serde(default)]
    pub fife_cookie_header: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum SecretError {
    #[error("secret serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("secret io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("vault error: {0}")]
    Vault(String),
}

/// Stores account web cookies and WIZ tokens in OS Keyring (Windows DPAPI / macOS Keychain / Secret Service).
/// Falls back to an AES-256-GCM encrypted app-local file (`secrets.fallback.json`) when no OS keyring
/// backend is available (e.g., headless Linux/CI).
pub struct SecretStore {
    fallback_path: PathBuf,
    use_fallback_only: bool,
    vault: Option<Arc<DataVault>>,
    mem_lock: Mutex<()>,
}

impl SecretStore {
    pub fn new(fallback_path: PathBuf) -> Self {
        Self {
            fallback_path,
            use_fallback_only: false,
            vault: None,
            mem_lock: Mutex::new(()),
        }
    }

    pub fn new_with_vault(fallback_path: PathBuf, vault: Arc<DataVault>) -> Self {
        Self {
            fallback_path,
            use_fallback_only: false,
            vault: Some(vault),
            mem_lock: Mutex::new(()),
        }
    }

    pub fn file_only_for_tests(fallback_path: PathBuf) -> Self {
        Self {
            fallback_path,
            use_fallback_only: true,
            vault: None,
            mem_lock: Mutex::new(()),
        }
    }

    pub fn file_only_for_tests_with_vault(fallback_path: PathBuf, vault: Arc<DataVault>) -> Self {
        Self {
            fallback_path,
            use_fallback_only: true,
            vault: Some(vault),
            mem_lock: Mutex::new(()),
        }
    }

    fn key_for(email: &str) -> String {
        format!("web_session:{}", email.trim().to_lowercase())
    }

    pub fn save_web_session(&self, email: &str, session: &StoredWebSession) -> Result<(), SecretError> {
        let key = Self::key_for(email);
        let payload = serde_json::to_string(session)?;

        if !self.use_fallback_only {
            if let Ok(entry) = keyring::Entry::new(SERVICE_NAME, &key) {
                if entry.set_password(&payload).is_ok() {
                    return Ok(());
                }
            }
        }

        let _guard = self.mem_lock.lock().unwrap();
        let mut map = self.read_fallback_map();
        map.insert(key, payload);
        self.write_fallback_map(&map)
    }

    pub fn load_web_session(&self, email: &str) -> Result<Option<StoredWebSession>, SecretError> {
        let key = Self::key_for(email);

        if !self.use_fallback_only {
            if let Ok(entry) = keyring::Entry::new(SERVICE_NAME, &key) {
                if let Ok(raw) = entry.get_password() {
                    let parsed = serde_json::from_str::<StoredWebSession>(&raw)?;
                    return Ok(Some(parsed));
                }
            }
        }

        let _guard = self.mem_lock.lock().unwrap();
        let map = self.read_fallback_map();
        match map.get(&key) {
            Some(raw) => Ok(Some(serde_json::from_str::<StoredWebSession>(raw)?)),
            None => Ok(None),
        }
    }

    pub fn delete_web_session(&self, email: &str) -> Result<(), SecretError> {
        let key = Self::key_for(email);

        if !self.use_fallback_only {
            if let Ok(entry) = keyring::Entry::new(SERVICE_NAME, &key) {
                let _ = entry.delete_credential();
            }
        }

        let _guard = self.mem_lock.lock().unwrap();
        let mut map = self.read_fallback_map();
        if map.remove(&key).is_some() {
            self.write_fallback_map(&map)?;
        }
        Ok(())
    }

    /// Transparently encrypts any legacy plaintext `secrets.fallback.json` file in place.
    pub fn migrate_fallback_to_encrypted(&self) -> bool {
        let Some(ref vault) = self.vault else {
            return false;
        };
        if vault.is_locked() || !self.fallback_path.is_file() {
            return false;
        }
        let _guard = self.mem_lock.lock().unwrap();
        let Ok(raw) = std::fs::read(&self.fallback_path) else {
            return false;
        };
        if raw.is_empty() || DataVault::is_encrypted_blob(&raw) {
            return false;
        }
        let Ok(enc) = vault.encrypt_bytes(&raw) else {
            return false;
        };
        let tmp = self.fallback_path.with_extension("json.enc.tmp");
        if std::fs::write(&tmp, enc).is_ok() && std::fs::rename(&tmp, &self.fallback_path).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(
                    &self.fallback_path,
                    std::fs::Permissions::from_mode(0o600),
                );
            }
            return true;
        }
        let _ = std::fs::remove_file(&tmp);
        false
    }

    /// Reads the raw decrypted fallback map (for key rotation when unlocked).
    pub fn snapshot_fallback_map(&self) -> Option<HashMap<String, String>> {
        let _guard = self.mem_lock.lock().unwrap();
        if !self.fallback_path.is_file() {
            return None;
        }
        Some(self.read_fallback_map())
    }

    /// Re-writes a previously captured fallback map under the current (rotated) vault key.
    pub fn restore_fallback_map(&self, map: &HashMap<String, String>) -> Result<(), SecretError> {
        let _guard = self.mem_lock.lock().unwrap();
        self.write_fallback_map(map)
    }

    /// Removes the fallback secrets file (used on locked vault reset).
    pub fn clear_fallback_file(&self) {
        let _guard = self.mem_lock.lock().unwrap();
        let _ = std::fs::remove_file(&self.fallback_path);
    }

    fn read_fallback_map(&self) -> HashMap<String, String> {
        let Ok(raw) = std::fs::read(&self.fallback_path) else {
            return HashMap::new();
        };
        if raw.is_empty() {
            return HashMap::new();
        }
        let plain = if let Some(ref vault) = self.vault {
            match vault.decrypt_or_plain(&raw) {
                Ok(p) => p,
                Err(_) => return HashMap::new(),
            }
        } else {
            raw
        };
        serde_json::from_slice(&plain).unwrap_or_default()
    }

    fn write_fallback_map(&self, map: &HashMap<String, String>) -> Result<(), SecretError> {
        if let Some(parent) = self.fallback_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let body = serde_json::to_vec_pretty(map)?;
        let out = if let Some(ref vault) = self.vault {
            vault.encrypt_bytes(&body).map_err(SecretError::Vault)?
        } else {
            body
        };
        let tmp = self.fallback_path.with_extension("json.tmp");
        std::fs::write(&tmp, out)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        if let Err(e) = std::fs::rename(&tmp, &self.fallback_path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(SecretError::Io(e));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::types::WizSession;

    #[test]
    fn test_encrypted_fallback_secrets_and_migration() {
        let dir = tempfile::tempdir().unwrap();
        let fb = dir.path().join("secrets.fallback.json");
        let vault = Arc::new(DataVault::open(dir.path().to_path_buf(), true));

        // 1. Write legacy plaintext fallback file
        let plain_store = SecretStore::file_only_for_tests(fb.clone());
        let sess = StoredWebSession {
            cookie_header: "SID=secret_cookie_123".into(),
            wiz: WizSession {
                account: "alice@gmail.com".into(),
                at: "at_token".into(),
                f_sid: "123".into(),
                bl: "bl".into(),
                path: String::new(),
                rapt: None,
            },
            accounts_cookie_header: None,
            fife_cookie_header: None,
        };
        plain_store.save_web_session("alice@gmail.com", &sess).unwrap();
        let raw_before = std::fs::read(&fb).unwrap();
        assert!(!DataVault::is_encrypted_blob(&raw_before));

        // 2. Open with vault: reads legacy plaintext AND migrates to AES-256-GCM
        let enc_store = SecretStore::file_only_for_tests_with_vault(fb.clone(), vault.clone());
        assert!(enc_store.migrate_fallback_to_encrypted());
        let raw_after = std::fs::read(&fb).unwrap();
        assert!(DataVault::is_encrypted_blob(&raw_after));
        assert!(!String::from_utf8_lossy(&raw_after).contains("secret_cookie_123"));

        let loaded = enc_store.load_web_session("alice@gmail.com").unwrap().unwrap();
        assert_eq!(loaded.cookie_header, "SID=secret_cookie_123");

        // 3. New writes remain encrypted
        enc_store.save_web_session("bob@gmail.com", &sess).unwrap();
        let raw_after2 = std::fs::read(&fb).unwrap();
        assert!(DataVault::is_encrypted_blob(&raw_after2));
        assert!(enc_store.load_web_session("bob@gmail.com").unwrap().is_some());
    }
}
