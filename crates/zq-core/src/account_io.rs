//! Portable JSON export/import for ZeroQuota accounts (credentials, web session, and per-account sync folders).

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::db::SyncFolderRecord;
use crate::keyring_store::StoredWebSession;
use crate::state::AppState;

pub const EXPORT_FORMAT: &str = "zeroquota-accounts-v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedSyncFolder {
    pub folder_path: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub recursive: bool,
    #[serde(default)]
    pub create_album: bool,
    #[serde(default)]
    pub delete_after_upload: bool,
    #[serde(default = "default_excludes")]
    pub exclude_globs: String,
}

fn default_true() -> bool {
    true
}

fn default_excludes() -> String {
    ".part,.mdm.part,.crdownload,.tmp,~$".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedAccount {
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub mobile_auth_string: Option<String>,
    #[serde(default)]
    pub oauth_token: Option<String>,
    #[serde(default)]
    pub web_session: Option<StoredWebSession>,
    #[serde(default)]
    pub sync_folders: Vec<ExportedSyncFolder>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountExportBundle {
    pub format: String,
    pub exported_at: String,
    pub accounts: Vec<ExportedAccount>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AccountImportReport {
    pub imported: Vec<String>,
    pub failed: Vec<String>,
}

/// Flexibly parses a full `AccountExportBundle`, a JSON array of accounts, or a single account object.
pub fn parse_import_json(raw: &str) -> Result<Vec<ExportedAccount>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("JSON input is empty".to_string());
    }
    if let Ok(bundle) = serde_json::from_str::<AccountExportBundle>(trimmed) {
        if bundle.accounts.is_empty() {
            return Err("JSON bundle contains no accounts".to_string());
        }
        return Ok(bundle.accounts);
    }
    if let Ok(list) = serde_json::from_str::<Vec<ExportedAccount>>(trimmed) {
        if list.is_empty() {
            return Err("JSON array contains no accounts".to_string());
        }
        return Ok(list);
    }
    if let Ok(single) = serde_json::from_str::<ExportedAccount>(trimmed) {
        if single.email.trim().is_empty()
            && single.mobile_auth_string.is_none()
            && single.oauth_token.is_none()
            && single.web_session.is_none()
        {
            return Err("JSON object does not contain recognizable account credentials".to_string());
        }
        return Ok(vec![single]);
    }
    Err("Invalid account JSON format. Expected a ZeroQuota export bundle, account object, or array.".to_string())
}

pub fn build_export_bundle(
    state: &AppState,
    email_filter: Option<&str>,
) -> Result<AccountExportBundle, String> {
    let all = state.db.list_accounts().map_err(|e| e.to_string())?;
    let target = email_filter
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    let selected: Vec<_> = match target {
        Some(t) => all.into_iter().filter(|a| a.email.to_lowercase() == t).collect(),
        None => all,
    };

    if selected.is_empty() {
        return Err("No matching account(s) found to export".to_string());
    }

    let mut accounts = Vec::with_capacity(selected.len());
    for acc in selected {
        let mobile_auth_string =
            crate::weblogin::find_raw_gotohp_auth_string_for_email_with_vault(
                &state.paths.gotohp_config_path,
                Some(&state.vault),
                &acc.email,
            );
        let web_session = state
            .secrets
            .load_web_session(&acc.email)
            .ok()
            .flatten();
        let sync_folders = state
            .db
            .list_sync_folders(Some(&acc.email))
            .unwrap_or_default()
            .into_iter()
            .map(|f| ExportedSyncFolder {
                folder_path: f.folder_path,
                enabled: f.enabled,
                recursive: f.recursive,
                create_album: f.create_album,
                delete_after_upload: f.delete_after_upload,
                exclude_globs: f.exclude_globs,
            })
            .collect();

        accounts.push(ExportedAccount {
            email: acc.email,
            mobile_auth_string,
            oauth_token: None,
            web_session,
            sync_folders,
        });
    }

    Ok(AccountExportBundle {
        format: EXPORT_FORMAT.to_string(),
        exported_at: chrono::Utc::now().to_rfc3339(),
        accounts,
    })
}

pub async fn import_accounts_from_json(
    state: &AppState,
    raw_json: &str,
) -> Result<AccountImportReport, String> {
    let entries = parse_import_json(raw_json)?;
    let settings = state.settings();
    let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
    let mut report = AccountImportReport::default();

    for entry in entries {
        let mut email = entry.email.trim().to_string();
        let mut has_mobile: Option<bool> = None;
        let mut has_web: Option<bool> = None;

        let mobile_secret = entry
            .mobile_auth_string
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| entry.oauth_token.as_deref().filter(|s| !s.trim().is_empty()));

        if let Some(secret) = mobile_secret {
            match state.uploader.creds_add_stdin(secret.trim(), proxy).await {
                Ok(em) => {
                    if !em.trim().is_empty() {
                        email = em.trim().to_string();
                    }
                    has_mobile = Some(true);
                }
                Err(e) => {
                    let label = if email.is_empty() {
                        "unknown".to_string()
                    } else {
                        email.clone()
                    };
                    report.failed.push(format!("{label}: {e}"));
                    continue;
                }
            }
        }

        if let Some(ws) = entry.web_session {
            if email.is_empty() {
                email = ws.wiz.account.trim().to_string();
            }
            if !email.is_empty() {
                if let Err(e) = state.secrets.save_web_session(&email, &ws) {
                    report.failed.push(format!("{email}: {e}"));
                    continue;
                }
                has_web = Some(true);
            }
        }

        if email.is_empty() {
            report
                .failed
                .push("Entry missing email and valid credentials".to_string());
            continue;
        }

        if has_mobile == Some(true) && has_web.is_none() && state.link_web_session_from_mobile(&email).await.is_ok() {
            has_web = Some(true);
        }

        let _ = state.db.upsert_account(&email, has_mobile, has_web, true);

        for sf in entry.sync_folders {
            let rec = SyncFolderRecord {
                id: uuid::Uuid::new_v4().to_string(),
                account_email: email.clone(),
                folder_path: sf.folder_path,
                enabled: sf.enabled,
                recursive: sf.recursive,
                create_album: sf.create_album,
                delete_after_upload: sf.delete_after_upload,
                exclude_globs: sf.exclude_globs,
                last_scan_at: None,
            };
            let _ = state.db.add_sync_folder(&rec);
        }

        report.imported.push(email.clone());
        state.emit("auth:complete", json!({ "email": email }));
    }

    let _ = state.sync_manager.reload_watches(&state.db).await;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_import_json_variants() {
        let bundle = r#"{
            "format": "zeroquota-accounts-v1",
            "exportedAt": "2026-12-20T12:00:00Z",
            "accounts": [{
                "email": "a@gmail.com",
                "mobileAuthString": "Email=a%40gmail.com&Token=aas_et/123&androidId=abc",
                "syncFolders": [{ "folderPath": "C:/Photos", "enabled": true }]
            }]
        }"#;
        let parsed = parse_import_json(bundle).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].email, "a@gmail.com");
        assert_eq!(parsed[0].sync_folders.len(), 1);

        let single = r#"{"email":"b@gmail.com","oauthToken":"oauth_xyz"}"#;
        let parsed_single = parse_import_json(single).unwrap();
        assert_eq!(parsed_single.len(), 1);
        assert_eq!(parsed_single[0].oauth_token.as_deref(), Some("oauth_xyz"));

        let arr = r#"[{"email":"c@gmail.com","oauthToken":"t1"},{"email":"d@gmail.com","oauthToken":"t2"}]"#;
        let parsed_arr = parse_import_json(arr).unwrap();
        assert_eq!(parsed_arr.len(), 2);
    }
}
