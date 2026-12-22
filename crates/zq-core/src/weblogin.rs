//! Bridges an Android master token (`aas_et/...`) stored in `gotohp.config` into a full
//! authenticated `photos.google.com` web session using Google's `weblogin` → `MergeSession` flow.

use reqwest::cookie::{CookieStore, Jar};
use reqwest::header::{CONTENT_TYPE, USER_AGENT};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use crate::keyring_store::StoredWebSession;
use crate::rpc::client::{parse_wiz_global_data, RpcError};
use crate::vault::DataVault;

const ANDROID_AUTH_ENDPOINT: &str = "https://android.clients.google.com/auth";
const GMS_SIG: &str = "38918a453d07199354f8b19af05ec6562ced5788";
const WEBLOGIN_SERVICE: &str = "weblogin:continue=https%3A%2F%2Fphotos.google.com%2F";
const PIXEL_GMS_UA: &str = "GoogleAuth/1.4 (marlin QP1A.191005.007.A3); gzip";
const CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub fn read_gotohp_config_text(config_path: &Path, vault: Option<&DataVault>) -> Result<String, String> {
    let raw = std::fs::read(config_path)
        .map_err(|e| format!("failed reading {}: {e}", config_path.display()))?;
    let plain = if let Some(v) = vault {
        v.decrypt_or_plain(&raw)?
    } else {
        raw
    };
    String::from_utf8(plain).map_err(|e| format!("invalid utf-8 in gotohp.config: {e}"))
}

/// Returns the exact raw URL-encoded credential string (`Email=...&Token=...&androidId=...`)
/// stored in `gotohp.config` for the requested email (case-insensitive).
pub fn find_raw_gotohp_auth_string_for_email(config_path: &Path, email: &str) -> Option<String> {
    find_raw_gotohp_auth_string_for_email_with_vault(config_path, None, email)
}

pub fn find_raw_gotohp_auth_string_for_email_with_vault(
    config_path: &Path,
    vault: Option<&DataVault>,
    email: &str,
) -> Option<String> {
    let text = read_gotohp_config_text(config_path, vault).ok()?;
    let target = email.trim().to_lowercase();
    for raw_line in text.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = line.strip_prefix('-') {
            line = rest.trim();
        }
        line = line.trim_matches(|c| c == '"' || c == '\'');
        if !line.contains("Email=") || !line.contains("Token=") || !line.contains("androidId=") {
            continue;
        }
        let mut em = String::new();
        for (k, v) in url::form_urlencoded::parse(line.as_bytes()) {
            if k.eq_ignore_ascii_case("email") {
                em = v.into_owned();
                break;
            }
        }
        if !em.is_empty() && (target.is_empty() || em.to_lowercase() == target) {
            return Some(line.to_string());
        }
    }
    None
}

/// Extracts `(email, master_token, android_id)` from `gotohp.config` for the requested email
/// (case-insensitive). If `email` is empty, returns the first valid credential found.
pub fn parse_gotohp_credential_for_email(
    config_path: &Path,
    email: &str,
) -> Result<(String, String, String), String> {
    parse_gotohp_credential_for_email_with_vault(config_path, None, email)
}

pub fn parse_gotohp_credential_for_email_with_vault(
    config_path: &Path,
    vault: Option<&DataVault>,
    email: &str,
) -> Result<(String, String, String), String> {
    let text = read_gotohp_config_text(config_path, vault)?;
    let target = email.trim().to_lowercase();
    let mut first_valid: Option<(String, String, String)> = None;

    for raw_line in text.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = line.strip_prefix('-') {
            line = rest.trim();
        }
        line = line.trim_matches(|c| c == '"' || c == '\'');
        if !line.contains("Email=") || !line.contains("Token=") || !line.contains("androidId=") {
            continue;
        }

        let mut em = String::new();
        let mut tok = String::new();
        let mut aid = String::new();
        for (k, v) in url::form_urlencoded::parse(line.as_bytes()) {
            match k.to_lowercase().as_str() {
                "email" => em = v.into_owned(),
                "token" => tok = v.into_owned(),
                "androidid" => aid = v.into_owned(),
                _ => {}
            }
        }
        if em.is_empty() || tok.is_empty() || aid.is_empty() {
            continue;
        }
        if target.is_empty() || em.to_lowercase() == target {
            return Ok((em, tok, aid));
        }
        if first_valid.is_none() {
            first_valid = Some((em, tok, aid));
        }
    }

    if target.is_empty() {
        return first_valid.ok_or_else(|| "no mobile credential found in gotohp.config".to_string());
    }
    Err(format!("no mobile credential found for '{email}' in gotohp.config"))
}

/// Exchanges an Android master token (`aas_et/...`) for a live `photos.google.com` web session
/// (`cookie_header` + bootstrapped `WIZ_global_data`).
pub async fn mint_photos_web_session(
    email: &str,
    master_token: &str,
    android_id: &str,
    proxy_url: Option<&str>,
) -> Result<StoredWebSession, RpcError> {
    let jar = Arc::new(Jar::default());
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .cookie_provider(jar.clone())
        .redirect(reqwest::redirect::Policy::limited(10));
    if let Some(p) = proxy_url {
        if !p.trim().is_empty() {
            builder = builder.proxy(reqwest::Proxy::all(p.trim())?);
        }
    }
    let http = builder.build()?;

    let form = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("accountType", "HOSTED_OR_GOOGLE")
        .append_pair("Email", email)
        .append_pair("has_permission", "1")
        .append_pair("Token", master_token)
        .append_pair("service", WEBLOGIN_SERVICE)
        .append_pair("source", "android")
        .append_pair("androidId", android_id)
        .append_pair("app", "com.google.android.gms")
        .append_pair("client_sig", GMS_SIG)
        .append_pair("callerPkg", "com.google.android.gms")
        .append_pair("callerSig", GMS_SIG)
        .append_pair("device_country", "us")
        .append_pair("operatorCountry", "us")
        .append_pair("lang", "en")
        .append_pair("sdk_version", "29")
        .append_pair("google_play_services_version", "240913000")
        .finish();

    let auth_body = http
        .post(ANDROID_AUTH_ENDPOINT)
        .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
        .header(USER_AGENT, PIXEL_GMS_UA)
        .body(form)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;

    let mut merge_url = String::new();
    let mut auth_err = String::new();
    for line in auth_body.lines() {
        if let Some((k, v)) = line.split_once('=') {
            match k.trim() {
                "Auth" => merge_url = v.trim().to_string(),
                "Error" => auth_err = v.trim().to_string(),
                _ => {}
            }
        }
    }
    if merge_url.is_empty() || !merge_url.starts_with("https://") {
        return Err(RpcError::Bootstrap(if auth_err.is_empty() {
            "weblogin did not return a MergeSession URL".into()
        } else {
            format!("weblogin failed: {auth_err}")
        }));
    }

    let html = http
        .get(&merge_url)
        .header(USER_AGENT, CHROME_UA)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;

    let wiz = parse_wiz_global_data(&html)?;

    // Also mint OSID / __Secure-OSID on photos.fife.usercontent.google.com so thumbnails work
    let _ = http
        .get("https://accounts.google.com/ServiceLogin?passive=true&osid=1&continue=https%3A%2F%2Fphotos.fife.usercontent.google.com%2F")
        .header(USER_AGENT, CHROME_UA)
        .send()
        .await;

    let collect_cookies = |urls: &[&str]| -> String {
        let mut merged: BTreeMap<String, String> = BTreeMap::new();
        for u in urls {
            if let Ok(parsed_url) = reqwest::Url::parse(u) {
                if let Some(hdr) = jar.cookies(&parsed_url) {
                    if let Ok(s) = hdr.to_str() {
                        for pair in s.split(';') {
                            if let Some((k, v)) = pair.trim().split_once('=') {
                                merged.insert(k.trim().to_string(), v.trim().to_string());
                            }
                        }
                    }
                }
            }
        }
        merged
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("; ")
    };

    let cookie_header = collect_cookies(&["https://www.google.com/", "https://photos.google.com/"]);
    let accounts_raw = collect_cookies(&["https://accounts.google.com/"]);
    let fife_raw = collect_cookies(&[
        "https://www.google.com/",
        "https://photos.fife.usercontent.google.com/",
    ]);

    if cookie_header.is_empty() {
        return Err(RpcError::Bootstrap("MergeSession returned empty cookie jar".into()));
    }

    Ok(StoredWebSession {
        cookie_header,
        wiz,
        accounts_cookie_header: (!accounts_raw.is_empty()).then_some(accounts_raw),
        fife_cookie_header: (!fife_raw.is_empty()).then_some(fife_raw),
    })
}

pub async fn mint_web_session_from_gotohp_config(
    config_path: &Path,
    email: &str,
    proxy_url: Option<&str>,
) -> Result<StoredWebSession, String> {
    mint_web_session_from_gotohp_config_with_vault(config_path, None, email, proxy_url).await
}

pub async fn mint_web_session_from_gotohp_config_with_vault(
    config_path: &Path,
    vault: Option<&DataVault>,
    email: &str,
    proxy_url: Option<&str>,
) -> Result<StoredWebSession, String> {
    let (em, tok, aid) = parse_gotohp_credential_for_email_with_vault(config_path, vault, email)?;
    mint_photos_web_session(&em, &tok, &aid, proxy_url)
        .await
        .map_err(|e| e.to_string())
}

/// Mints a short-lived Google `MergeSession` URL pre-authenticated for `email`
/// that redirects straight to `continue_url` (used by the mini-webview for re-auth/RAPT).
pub async fn mint_weblogin_merge_url(
    config_path: &Path,
    email: &str,
    continue_url: &str,
    proxy_url: Option<&str>,
) -> Result<String, String> {
    mint_weblogin_merge_url_with_vault(config_path, None, email, continue_url, proxy_url).await
}

pub async fn mint_weblogin_merge_url_with_vault(
    config_path: &Path,
    vault: Option<&DataVault>,
    email: &str,
    continue_url: &str,
    proxy_url: Option<&str>,
) -> Result<String, String> {
    let (em, tok, aid) = parse_gotohp_credential_for_email_with_vault(config_path, vault, email)?;
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::limited(5));
    if let Some(p) = proxy_url {
        if !p.trim().is_empty() {
            builder = builder.proxy(reqwest::Proxy::all(p.trim()).map_err(|e| e.to_string())?);
        }
    }
    let http = builder.build().map_err(|e| e.to_string())?;
    let service = format!("weblogin:continue={}", urlencoding::encode(continue_url));
    let form = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("accountType", "HOSTED_OR_GOOGLE")
        .append_pair("Email", &em)
        .append_pair("has_permission", "1")
        .append_pair("Token", &tok)
        .append_pair("service", &service)
        .append_pair("source", "android")
        .append_pair("androidId", &aid)
        .append_pair("app", "com.google.android.gms")
        .append_pair("client_sig", GMS_SIG)
        .append_pair("callerPkg", "com.google.android.gms")
        .append_pair("callerSig", GMS_SIG)
        .append_pair("device_country", "us")
        .append_pair("operatorCountry", "us")
        .append_pair("lang", "en")
        .append_pair("sdk_version", "29")
        .append_pair("google_play_services_version", "240913000")
        .finish();

    let auth_body = http
        .post(ANDROID_AUTH_ENDPOINT)
        .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
        .header(USER_AGENT, PIXEL_GMS_UA)
        .body(form)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .text()
        .await
        .map_err(|e| e.to_string())?;

    let mut merge_url = String::new();
    let mut auth_err = String::new();
    for line in auth_body.lines() {
        if let Some((k, v)) = line.split_once('=') {
            match k.trim() {
                "Auth" => merge_url = v.trim().to_string(),
                "Error" => auth_err = v.trim().to_string(),
                _ => {}
            }
        }
    }
    if merge_url.is_empty() || !merge_url.starts_with("https://") {
        return Err(if auth_err.is_empty() {
            "weblogin did not return a MergeSession URL".into()
        } else {
            format!("weblogin failed: {auth_err}")
        });
    }
    Ok(merge_url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_gotohp_credential_for_email() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("gotohp.config");
        let content = r#"
account:
  credentials:
    - "Email=alice%40gmail.com&Token=aas_et%2FAK_SECRET_1&androidId=1111222233334444&app=com.google.android.apps.photos"
    - 'androidId=aaaabbbbccccdddd&Email=bob%40gmail.com&Token=aas_et%2FAK_SECRET_2&source=android'
  selected: bob@gmail.com
"#;
        std::fs::write(&cfg, content).unwrap();

        let (em, tok, aid) = parse_gotohp_credential_for_email(&cfg, "BOB@gmail.com").unwrap();
        assert_eq!(em, "bob@gmail.com");
        assert_eq!(tok, "aas_et/AK_SECRET_2");
        assert_eq!(aid, "aaaabbbbccccdddd");

        let (em2, tok2, aid2) = parse_gotohp_credential_for_email(&cfg, "alice@gmail.com").unwrap();
        assert_eq!(em2, "alice@gmail.com");
        assert_eq!(tok2, "aas_et/AK_SECRET_1");
        assert_eq!(aid2, "1111222233334444");

        // Must NOT cross-contaminate by falling back to another account when email is non-empty
        assert!(parse_gotohp_credential_for_email(&cfg, "charlie@gmail.com").is_err());

        // Empty email selects the first valid entry
        assert_eq!(parse_gotohp_credential_for_email(&cfg, "").unwrap().0, "alice@gmail.com");

        // Encrypted gotohp.config roundtrip & migration
        let vault = DataVault::open(dir.path().to_path_buf(), true);
        assert!(crate::uploader::migrate_gotohp_config_to_encrypted(&cfg, &vault).unwrap());
        let raw_enc = std::fs::read(&cfg).unwrap();
        assert!(DataVault::is_encrypted_blob(&raw_enc));
        assert!(!String::from_utf8_lossy(&raw_enc).contains("AK_SECRET_1"));
        let (em_enc, tok_enc, aid_enc) =
            parse_gotohp_credential_for_email_with_vault(&cfg, Some(&vault), "alice@gmail.com")
                .unwrap();
        assert_eq!(em_enc, "alice@gmail.com");
        assert_eq!(tok_enc, "aas_et/AK_SECRET_1");
        assert_eq!(aid_enc, "1111222233334444");
        assert!(
            find_raw_gotohp_auth_string_for_email_with_vault(&cfg, Some(&vault), "bob@gmail.com")
                .unwrap()
                .contains("AK_SECRET_2")
        );
    }
}
