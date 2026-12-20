use serde_json::json;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use zq_core::keyring_store::StoredWebSession;
use zq_core::rpc::GooglePhotosRpcClient;
use zq_core::AppState;

const EMBEDDED_SETUP_URL: &str = "https://accounts.google.com/EmbeddedSetup";
const PHOTOS_HOME_URL: &str = "https://photos.google.com/";
const PHOTOS_TRASH_URL: &str = "https://photos.google.com/trash";

/// Opens a mini embedded WebView window pointed at Google's mobile EmbeddedSetup flow.
/// On Windows, polls WebView2 `ICoreWebView2CookieManager` to auto-capture the `HttpOnly`
/// `oauth_token` cookie AND `photos.google.com` session cookies in a single login.
pub async fn open_mobile_login_window(app: AppHandle, state: Arc<AppState>) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("google-login") {
        let _ = existing.set_focus();
        return Ok(());
    }

    let url: tauri::Url = EMBEDDED_SETUP_URL
        .parse()
        .map_err(|e| format!("invalid url: {e}"))?;
    let win = WebviewWindowBuilder::new(&app, "google-login", WebviewUrl::External(url))
        .title("Sign in to Google — ZeroQuota")
        .inner_size(460.0, 680.0)
        .resizable(true)
        .center()
        .build()
        .map_err(|e| format!("failed opening login window: {e}"))?;

    #[cfg(windows)]
    {
        spawn_windows_cookie_watcher(app, win, state);
    }
    #[cfg(not(windows))]
    {
        let _ = (win, state);
    }

    Ok(())
}

pub async fn open_trash_window(app: AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("google-trash") {
        let _ = existing.set_focus();
        return Ok(());
    }
    let url: tauri::Url = PHOTOS_TRASH_URL
        .parse()
        .map_err(|e| format!("invalid url: {e}"))?;
    WebviewWindowBuilder::new(&app, "google-trash", WebviewUrl::External(url))
        .title("Empty Trash — Google Photos")
        .inner_size(1024.0, 720.0)
        .center()
        .build()
        .map_err(|e| format!("failed opening trash window: {e}"))?;
    Ok(())
}

#[cfg(windows)]
fn spawn_windows_cookie_watcher(app: AppHandle, win: tauri::WebviewWindow, state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut oauth_token: Option<String> = None;
        let mut navigated_to_photos = false;

        for _ in 0..300 {
            if app.get_webview_window("google-login").is_none() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;

            if oauth_token.is_none() {
                if let Ok(cookies) = get_cookies_for_url(&win, "https://accounts.google.com").await {
                    if let Some((_, val)) = cookies.iter().find(|(k, v)| k == "oauth_token" && !v.is_empty()) {
                        oauth_token = Some(val.clone());
                        let _ = app.emit(
                            "auth:progress",
                            json!({ "stage": "oauth_captured", "message": "Captured mobile oauth_token! Harvesting web session..." }),
                        );
                        if !navigated_to_photos {
                            navigated_to_photos = true;
                            if let Ok(u) = PHOTOS_HOME_URL.parse() {
                                let _ = win.navigate(u);
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
                        }
                    }
                }
            } else {
                // Capture photos.google.com cookies
                if let Ok(cookies) = get_cookies_for_url(&win, "https://photos.google.com").await {
                    let has_sapisid = cookies.iter().any(|(k, _)| k == "SAPISID" || k == "__Secure-1PSID");
                    if has_sapisid {
                        let cookie_header = cookies
                            .iter()
                            .map(|(k, v)| format!("{k}={v}"))
                            .collect::<Vec<_>>()
                            .join("; ");
                        let tok = oauth_token.clone().unwrap_or_default();
                        let settings = state.settings();
                        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());

                        let mut email = String::new();
                        let mut has_mobile = None;
                        let mut has_web = None;

                        if !tok.is_empty() {
                            if let Ok(em) = state.uploader.creds_add_stdin(&tok, proxy).await {
                                email = em;
                                has_mobile = Some(true);
                            }
                        }

                        if let Ok(client) = GooglePhotosRpcClient::bootstrap_from_cookies(&cookie_header, proxy).await {
                            if email.is_empty() {
                                email = client.wiz.account.clone();
                            }
                            if !email.is_empty() {
                                let _ = state.secrets.save_web_session(
                                    &email,
                                    &StoredWebSession {
                                        cookie_header,
                                        wiz: client.wiz,
                                    },
                                );
                                has_web = Some(true);
                            }
                        }

                        if !email.is_empty() {
                            let _ = state.db.upsert_account(&email, has_mobile, has_web, true);
                            state.emit("auth:complete", json!({ "email": email }));
                            let _ = app.emit("auth:complete", json!({ "email": email }));
                            let _ = win.close();
                            break;
                        }
                    }
                }
            }
        }
    });
}

#[cfg(windows)]
async fn get_cookies_for_url(
    win: &tauri::WebviewWindow,
    target_url: &str,
) -> Result<Vec<(String, String)>, String> {
    use tokio::sync::oneshot;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2CookieList, ICoreWebView2_2,
    };
    use webview2_com::GetCookiesCompletedHandler;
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
