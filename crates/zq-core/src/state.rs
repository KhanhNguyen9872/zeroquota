use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex};

use crate::config::{AppPaths, AppSettings};
use crate::db::Database;
use crate::keyring_store::SecretStore;
use crate::rpc::GooglePhotosRpcClient;
use crate::sync_engine::{SyncEvent, SyncManager};
use crate::uploader::{GotohpSidecarEngine, UploadEngine};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppEvent {
    pub kind: String,
    pub payload: serde_json::Value,
}

pub struct AppState {
    pub paths: AppPaths,
    pub db: Database,
    pub secrets: SecretStore,
    pub uploader: Arc<dyn UploadEngine>,
    pub sync_manager: SyncManager,
    pub sync_tx: broadcast::Sender<SyncEvent>,
    pub events_tx: broadcast::Sender<AppEvent>,
    pub reclaim_pause: Arc<AtomicBool>,
    pub web_shutdown: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    exiftool_ver_cache: std::sync::Mutex<Option<(String, Option<String>)>>,
}

impl AppState {
    pub fn init_default() -> Result<Arc<Self>, Box<dyn std::error::Error + Send + Sync>> {
        let paths = AppPaths::default_os();
        paths.ensure_dirs()?;
        let db = Database::open(&paths.db_path)?;
        let secrets = SecretStore::new(paths.fallback_secrets_path.clone());
        let sidecar = GotohpSidecarEngine::detect(paths.gotohp_config_path.clone())
            .unwrap_or_else(|| {
                GotohpSidecarEngine::new(
                    PathBuf::from("gotohp-cli"),
                    paths.gotohp_config_path.clone(),
                )
            });
        let uploader: Arc<dyn UploadEngine> = Arc::new(sidecar);
        let (sync_tx, _) = broadcast::channel(128);
        let (events_tx, _) = broadcast::channel(256);

        let state = Arc::new(Self {
            paths,
            db,
            secrets,
            uploader,
            sync_manager: SyncManager::new(),
            sync_tx,
            events_tx,
            reclaim_pause: Arc::new(AtomicBool::new(false)),
            web_shutdown: Mutex::new(None),
            exiftool_ver_cache: std::sync::Mutex::new(None),
        });
        Ok(state)
    }

    pub fn for_tests(paths: AppPaths, db: Database, uploader: Arc<dyn UploadEngine>) -> Arc<Self> {
        let _ = paths.ensure_dirs();
        let secrets = SecretStore::file_only_for_tests(paths.fallback_secrets_path.clone());
        let (sync_tx, _) = broadcast::channel(64);
        let (events_tx, _) = broadcast::channel(64);
        Arc::new(Self {
            paths,
            db,
            secrets,
            uploader,
            sync_manager: SyncManager::new(),
            sync_tx,
            events_tx,
            reclaim_pause: Arc::new(AtomicBool::new(false)),
            web_shutdown: Mutex::new(None),
            exiftool_ver_cache: std::sync::Mutex::new(None),
        })
    }

    pub fn emit(&self, kind: &str, payload: serde_json::Value) {
        let _ = self.events_tx.send(AppEvent {
            kind: kind.to_string(),
            payload,
        });
    }

    pub fn settings(&self) -> AppSettings {
        self.db.get_settings().unwrap_or_default()
    }

    pub fn rpc_client_for(&self, email: &str) -> Result<GooglePhotosRpcClient, String> {
        let stored = self
            .secrets
            .load_web_session(email)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("No web session saved for {email}. Sign in via Mobile Mini-Window first."))?;
        let settings = self.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
        GooglePhotosRpcClient::new(stored.cookie_header, stored.wiz, proxy).map_err(|e| e.to_string())
    }

    pub fn active_email(&self) -> Result<String, String> {
        self.db
            .active_account()
            .map_err(|e| e.to_string())?
            .map(|a| a.email)
            .ok_or_else(|| "No active account configured".to_string())
    }

    pub fn exiftool_path(&self) -> Option<PathBuf> {
        let cfg = self.settings().exiftool_path;
        if !cfg.trim().is_empty() {
            let p = PathBuf::from(cfg.trim());
            if p.is_file() || cfg.to_lowercase().contains("exiftool") {
                return Some(p);
            }
        }
        crate::exif::detect_exiftool_path()
    }

    pub fn cached_exiftool_version(&self) -> (Option<PathBuf>, Option<String>) {
        let et_path = self.exiftool_path();
        let Some(ref p) = et_path else {
            return (None, None);
        };
        let key = p.to_string_lossy().to_string();
        if let Ok(guard) = self.exiftool_ver_cache.lock() {
            if let Some((cached_key, cached_ver)) = guard.as_ref() {
                if cached_key == &key {
                    return (Some(p.clone()), cached_ver.clone());
                }
            }
        }
        let ver = crate::exif::exiftool_version(p).ok();
        if let Ok(mut guard) = self.exiftool_ver_cache.lock() {
            *guard = Some((key, ver.clone()));
        }
        (Some(p.clone()), ver)
    }

    /// Silently mints and stores a `photos.google.com` web session from the account's
    /// Android master token in `gotohp.config` via `weblogin` → `MergeSession`.
    pub async fn link_web_session_from_mobile(
        &self,
        email: &str,
    ) -> Result<crate::rpc::types::StorageQuota, String> {
        let settings = self.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
        let stored = crate::weblogin::mint_web_session_from_gotohp_config(
            &self.paths.gotohp_config_path,
            email,
            proxy,
        )
        .await?;
        let final_email = if !email.trim().is_empty() {
            email.trim().to_string()
        } else {
            stored.wiz.account.clone()
        };
        if final_email.is_empty() {
            return Err("Could not determine account email from web session".into());
        }
        self.secrets
            .save_web_session(&final_email, &stored)
            .map_err(|e| e.to_string())?;
        self.db
            .upsert_account(&final_email, Some(true), Some(true), true)
            .map_err(|e| e.to_string())?;

        let client = GooglePhotosRpcClient::new(stored.cookie_header, stored.wiz, proxy)
            .map_err(|e| e.to_string())?;
        let quota = client.get_storage_quota().await.unwrap_or_default();
        let _ = self.db.update_account_quota(
            &final_email,
            quota.total_used,
            quota.total_available,
            quota.used_by_gphotos,
        );
        Ok(quota)
    }
}
