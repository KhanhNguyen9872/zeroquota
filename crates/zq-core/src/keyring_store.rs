use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::rpc::types::WizSession;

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
}

/// Stores account web cookies and WIZ tokens in OS Keyring (Windows DPAPI / macOS Keychain / Secret Service).
/// Falls back to an app-local JSON file only when no OS keyring backend is available (e.g., headless CI).
pub struct SecretStore {
    fallback_path: PathBuf,
    use_fallback_only: bool,
    mem_lock: Mutex<()>,
}

impl SecretStore {
    pub fn new(fallback_path: PathBuf) -> Self {
        Self {
            fallback_path,
            use_fallback_only: false,
            mem_lock: Mutex::new(()),
        }
    }

    pub fn file_only_for_tests(fallback_path: PathBuf) -> Self {
        Self {
            fallback_path,
            use_fallback_only: true,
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

    fn read_fallback_map(&self) -> HashMap<String, String> {
        std::fs::read_to_string(&self.fallback_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn write_fallback_map(&self, map: &HashMap<String, String>) -> Result<(), SecretError> {
        if let Some(parent) = self.fallback_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let body = serde_json::to_string_pretty(map)?;
        std::fs::write(&self.fallback_path, body)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.fallback_path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }
}
