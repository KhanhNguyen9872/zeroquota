use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use zq_core::keyring_store::StoredWebSession;
use zq_core::rpc::GooglePhotosRpcClient;
use zq_core::AppState;

const EMBEDDED_SETUP_URL: &str = "https://accounts.google.com/EmbeddedSetup";
const SERVICE_LOGIN_PHOTOS_URL: &str =
    "https://accounts.google.com/ServiceLogin?service=lh2&continue=https%3A%2F%2Fphotos.google.com%2F";
const PHOTOS_TRASH_URL: &str = "https://photos.google.com/trash";
const PHOTOS_LOCKED_URL: &str = "https://photos.google.com/lockedfolder";

/// Opens Google sign-in once in a compact mini-window.
/// - When `web_only` is true ("Link Library"), tries silent `weblogin` → `MergeSession` minting
///   from the saved mobile master token first so zero popup window is needed.
/// - When `web_only` is false ("Sign in with Google"), captures `oauth_token` from
///   `EmbeddedSetup`, **closes the popup immediately**, exchanges the mobile credential, and
///   mints the `photos.google.com` web session automatically via `MergeSession`.
pub async fn open_mobile_login_window(
    app: AppHandle,
    state: Arc<AppState>,
    web_only: bool,
) -> Result<(), String> {
    if web_only {
        if let Ok(email) = state.active_email() {
            if state.link_web_session_from_mobile(&email).await.is_ok() {
                let payload = json!({
                    "email": email,
                    "hasMobileAuth": true,
                    "hasWebSession": true
                });
                state.emit("auth:complete", payload);
                return Ok(());
            }
        }
    }

    if let Some(existing) = app.get_webview_window("google-login") {
        let _ = existing.set_focus();
        return Ok(());
    }

    let start_url = if web_only {
        SERVICE_LOGIN_PHOTOS_URL
    } else {
        EMBEDDED_SETUP_URL
    };
    let url: tauri::Url = start_url.parse().map_err(|e| format!("invalid url: {e}"))?;
    let is_vi = state.settings().language.eq_ignore_ascii_case("vi");
    let title = if is_vi {
        "Đăng nhập Google — ZeroQuota"
    } else {
        "Sign in to Google — ZeroQuota"
    };
    let win = WebviewWindowBuilder::new(&app, "google-login", WebviewUrl::External(url))
        .title(title)
        .inner_size(460.0, 680.0)
        .resizable(true)
        .center()
        .build()
        .map_err(|e| format!("failed opening login window: {e}"))?;

    spawn_cookie_watcher(app, win, state, web_only);

    Ok(())
}

pub async fn open_trash_window(app: AppHandle, state: Arc<AppState>) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("google-trash") {
        let _ = existing.set_focus();
        return Ok(());
    }
    let url: tauri::Url = PHOTOS_TRASH_URL
        .parse()
        .map_err(|e| format!("invalid url: {e}"))?;
    let is_vi = state.settings().language.eq_ignore_ascii_case("vi");
    let title = if is_vi {
        "Dọn thùng rác — Google Photos"
    } else {
        "Empty Trash — Google Photos"
    };
    WebviewWindowBuilder::new(&app, "google-trash", WebviewUrl::External(url))
        .title(title)
        .inner_size(1024.0, 720.0)
        .center()
        .build()
        .map_err(|e| format!("failed opening trash window: {e}"))?;
    Ok(())
}

pub async fn open_locked_folder_window(app: AppHandle, state: Arc<AppState>) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("google-locked") {
        let _ = existing.set_focus();
        return Ok(());
    }
    let url: tauri::Url = PHOTOS_LOCKED_URL
        .parse()
        .map_err(|e| format!("invalid url: {e}"))?;
    let is_vi = state.settings().language.eq_ignore_ascii_case("vi");
    let title = if is_vi {
        "Thư mục khoá (Ảnh bí mật) — Google Photos"
    } else {
        "Locked Folder — Google Photos"
    };
    WebviewWindowBuilder::new(&app, "google-locked", WebviewUrl::External(url))
        .title(title)
        .inner_size(1024.0, 720.0)
        .center()
        .build()
        .map_err(|e| format!("failed opening locked folder window: {e}"))?;
    Ok(())
}

fn spawn_cookie_watcher(
    app: AppHandle,
    win: tauri::WebviewWindow,
    state: Arc<AppState>,
    web_only: bool,
) {
    tokio::spawn(async move {
        if !web_only {
            // 1-shot mobile sign-in: capture oauth_token, close popup immediately, then mint web session.
            for _ in 0..450 {
                if app.get_webview_window("google-login").is_none() {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(900)).await;

                let Ok(cookies) = get_cookies_for_url(&win, "https://accounts.google.com").await else {
                    continue;
                };
                let Some((_, tok)) = cookies
                    .iter()
                    .find(|(k, v)| k == "oauth_token" && !v.trim().is_empty())
                    .cloned()
                else {
                    continue;
                };

                // Close popup immediately so the user never sees a second sign-in page
                let _ = win.close();
                let _ = app.emit(
                    "auth:progress",
                    json!({
                        "stage": "mobile_connecting",
                        "message": "Completing sign-in..."
                    }),
                );

                let settings = state.settings();
                let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());

                match state.uploader.creds_add_stdin(tok.trim(), proxy).await {
                    Ok(em) if !em.is_empty() => {
                        let _ = state.db.upsert_account(&em, Some(true), None, true);
                        let _ = app.emit(
                            "auth:progress",
                            json!({
                                "stage": "mobile_connected",
                                "email": em,
                                "message": format!("Connected {em} — linking Photos library...")
                            }),
                        );
                        let has_web = state.link_web_session_from_mobile(&em).await.is_ok();
                        let payload = json!({
                            "email": em,
                            "hasMobileAuth": true,
                            "hasWebSession": has_web
                        });
                        state.emit("auth:complete", payload);
                    }
                    Ok(_) => {
                        let _ = app.emit(
                            "auth:progress",
                            json!({
                                "stage": "mobile_error",
                                "message": "Google sign-in completed but no email was returned."
                            }),
                        );
                    }
                    Err(e) => {
                        let _ = app.emit(
                            "auth:progress",
                            json!({
                                "stage": "mobile_error",
                                "message": format!("Sign-in failed: {e}")
                            }),
                        );
                    }
                }
                return;
            }
            return;
        }

        // Fallback web-only sign-in (only reached if silent MergeSession failed)
        let settings = state.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
        for _ in 0..450 {
            if app.get_webview_window("google-login").is_none() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
            let host = win
                .url()
                .ok()
                .and_then(|u| u.host_str().map(|h| h.to_lowercase()))
                .unwrap_or_default();
            if host != "photos.google.com" {
                continue;
            }
            let mut merged: BTreeMap<String, String> = BTreeMap::new();
            if let Ok(www_cookies) = get_cookies_for_url(&win, "https://www.google.com").await {
                for (k, v) in www_cookies {
                    merged.insert(k, v);
                }
            }
            if let Ok(photos_cookies) = get_cookies_for_url(&win, "https://photos.google.com").await {
                for (k, v) in photos_cookies {
                    merged.insert(k, v);
                }
            }
            let has_session = merged.contains_key("SAPISID")
                || merged.contains_key("__Secure-1PSID")
                || merged.contains_key("__Secure-3PSID");
            if !has_session {
                continue;
            }
            let cookie_header = merged
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("; ");
            if let Ok(client) =
                GooglePhotosRpcClient::bootstrap_from_cookies(&cookie_header, proxy).await
            {
                let email = client.wiz.account.trim().to_string();
                if email.is_empty() {
                    continue;
                }
                let _ = state.secrets.save_web_session(
                    &email,
                    &StoredWebSession {
                        cookie_header,
                        wiz: client.wiz.clone(),
                        accounts_cookie_header: None,
                        fife_cookie_header: None,
                    },
                );
                let _ = state.db.upsert_account(&email, None, Some(true), true);
                if let Ok(q) = client.get_storage_quota().await {
                    let _ = state.db.update_account_quota(
                        &email,
                        q.total_used,
                        q.total_available,
                        q.used_by_gphotos,
                    );
                }
                let payload = json!({ "email": email, "hasWebSession": true });
                state.emit("auth:complete", payload);
                let _ = win.close();
                break;
            }
        }
    });
}

#[cfg(not(windows))]
async fn get_cookies_for_url(
    win: &tauri::WebviewWindow,
    target_url: &str,
) -> Result<Vec<(String, String)>, String> {
    let parsed: tauri::Url = target_url
        .parse()
        .map_err(|e| format!("invalid url '{target_url}': {e}"))?;
    let cookies = win
        .cookies_for_url(parsed)
        .map_err(|e| format!("cookies_for_url failed: {e}"))?;
    Ok(cookies
        .into_iter()
        .map(|c| (c.name().to_string(), c.value().to_string()))
        .collect())
}

#[cfg(windows)]
async fn get_cookies_for_url(
    win: &tauri::WebviewWindow,
    target_url: &str,
) -> Result<Vec<(String, String)>, String> {
    use tokio::sync::oneshot;
    use webview2_com::GetCookiesCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2CookieList, ICoreWebView2_2,
    };
    use windows_core::{Interface, HSTRING};

    let (tx, rx) = oneshot::channel::<Result<Vec<(String, String)>, String>>();
    let url_owned = target_url.to_string();

    win.with_webview(move |platform_wv| {
        let res = (|| -> Result<(), String> {
            unsafe {
                let controller = platform_wv.controller();
                let core = controller
                    .CoreWebView2()
                    .map_err(|e| format!("CoreWebView2 failed: {e}"))?;
                let core2: ICoreWebView2_2 = core
                    .cast()
                    .map_err(|e| format!("ICoreWebView2_2 cast failed: {e}"))?;
                let manager = core2
                    .CookieManager()
                    .map_err(|e| format!("CookieManager failed: {e}"))?;
                let uri = HSTRING::from(url_owned);

                let tx_cell = std::sync::Mutex::new(Some(tx));
                let handler = GetCookiesCompletedHandler::create(Box::new(
                    move |hr, list: Option<ICoreWebView2CookieList>| {
                        let sender = tx_cell.lock().ok().and_then(|mut g| g.take());
                        let Some(sender) = sender else {
                            return Ok(());
                        };
                        if hr.is_err() {
                            let _ = sender.send(Err(format!("GetCookies error: {hr:?}")));
                            return Ok(());
                        }
                        let mut out = Vec::new();
                        if let Some(list) = list {
                            let mut count = 0u32;
                            if list.Count(&mut count).is_ok() {
                                for i in 0..count {
                                    if let Ok(cookie) = list.GetValueAtIndex(i) {
                                        if let Some(pair) = read_cookie_pair(&cookie) {
                                            out.push(pair);
                                        }
                                    }
                                }
                            }
                        }
                        let _ = sender.send(Ok(out));
                        Ok(())
                    },
                ));

                manager
                    .GetCookies(&uri, &handler)
                    .map_err(|e| format!("GetCookies invoke failed: {e}"))?;
                Ok(())
            }
        })();
        if let Err(err) = res {
            tracing::warn!("cookie watcher error: {err}");
        }
    })
    .map_err(|e| format!("with_webview failed: {e}"))?;

    tokio::time::timeout(std::time::Duration::from_secs(5), rx)
        .await
        .map_err(|_| "cookie read timed out".to_string())?
        .map_err(|_| "cookie channel closed".to_string())?
}

#[cfg(windows)]
unsafe fn read_cookie_pair(
    cookie: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Cookie,
) -> Option<(String, String)> {
    use windows_core::PWSTR;
    let mut name_ptr = PWSTR::null();
    let mut val_ptr = PWSTR::null();
    cookie.Name(&mut name_ptr).ok()?;
    cookie.Value(&mut val_ptr).ok()?;
    let name = name_ptr.to_string().ok()?;
    let val = val_ptr.to_string().ok()?;
    Some((name, val))
}
