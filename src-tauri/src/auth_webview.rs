use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use zq_core::keyring_store::StoredWebSession;
use zq_core::rpc::GooglePhotosRpcClient;
use zq_core::AppState;

const EMBEDDED_SETUP_URL: &str = "https://accounts.google.com/EmbeddedSetup";
const PHOTOS_TRASH_URL: &str = "https://photos.google.com/trash";
const PHOTOS_LOCKED_URL: &str = "https://photos.google.com/lockedfolder";

/// Matches Google Pixel XL (marlin, Android 10 QP1A.191005.007.A3) Android System WebView
/// so `/EmbeddedSetup` device telemetry matches the Android OAuth token exchange fingerprint.
const PIXEL_ANDROID_UA: &str = "Mozilla/5.0 (Linux; Android 10; Pixel XL Build/QP1A.191005.007.A3; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.200 Mobile Safari/537.36";

const PIXEL_ANDROID_INIT_JS: &str = r#"
(function() {
  try {
    const define = (obj, prop, getter) => {
      try {
        Object.defineProperty(obj, prop, { get: getter, configurable: true });
      } catch (_) {}
    };
    const proto = Navigator.prototype;
    define(proto, 'platform', () => 'Linux aarch64');
    define(proto, 'vendor', () => 'Google Inc.');
    define(proto, 'maxTouchPoints', () => 5);
    define(proto, 'webdriver', () => false);
    const brands = [
      { brand: 'Chromium', version: '131' },
      { brand: 'Android WebView', version: '131' },
      { brand: 'Not_A Brand', version: '24' }
    ];
    const fullVersionList = [
      { brand: 'Chromium', version: '131.0.6778.200' },
      { brand: 'Android WebView', version: '131.0.6778.200' },
      { brand: 'Not_A Brand', version: '24.0.0.0' }
    ];
    const uaData = {
      brands,
      mobile: true,
      platform: 'Android',
      getHighEntropyValues: async (hints) => {
        const out = { brands, mobile: true, platform: 'Android' };
        if (Array.isArray(hints)) {
          for (const h of hints) {
            if (h === 'architecture') out.architecture = 'arm';
            else if (h === 'bitness') out.bitness = '64';
            else if (h === 'model') out.model = 'Pixel XL';
            else if (h === 'platformVersion') out.platformVersion = '10.0.0';
            else if (h === 'uaFullVersion') out.uaFullVersion = '131.0.6778.200';
            else if (h === 'fullVersionList') out.fullVersionList = fullVersionList;
            else if (h === 'wow64') out.wow64 = false;
          }
        }
        return out;
      },
      toJSON: () => ({ brands, mobile: true, platform: 'Android' })
    };
    define(proto, 'userAgentData', () => uaData);
  } catch (_) {}
})();
"#;

fn apply_shared_browser_args<'a>(
    app: &AppHandle,
    builder: WebviewWindowBuilder<'a, tauri::Wry, AppHandle>,
) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    if let Some(args) = app
        .config()
        .app
        .windows
        .first()
        .and_then(|w| w.additional_browser_args.as_deref())
        .filter(|s| !s.trim().is_empty())
    {
        builder.additional_browser_args(args)
    } else {
        builder
    }
}

fn build_service_login_url(continue_url: &str, email_hint: Option<&str>) -> Result<tauri::Url, String> {
    let mut params: Vec<(&str, &str)> = vec![("service", "lh2"), ("continue", continue_url)];
    if let Some(em) = email_hint.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(("Email", em));
    }
    tauri::Url::parse_with_params("https://accounts.google.com/ServiceLogin", &params)
        .map_err(|e| format!("invalid ServiceLogin url: {e}"))
}

fn build_embedded_setup_url(email_hint: Option<&str>) -> Result<tauri::Url, String> {
    if let Some(em) = email_hint.map(str::trim).filter(|s| !s.is_empty()) {
        tauri::Url::parse_with_params(EMBEDDED_SETUP_URL, &[("Email", em)])
            .map_err(|e| format!("invalid EmbeddedSetup url: {e}"))
    } else {
        EMBEDDED_SETUP_URL
            .parse()
            .map_err(|e| format!("invalid EmbeddedSetup url: {e}"))
    }
}

/// Opens Google sign-in once in a compact mini-window.
/// - When `web_only` is true ("Link Library"), tries silent `weblogin` → `MergeSession` minting
///   from the saved mobile master token first so zero popup window is needed.
/// - When `web_only` is false ("Sign in with Google" / "Re-OAuth"), captures `oauth_token` from
///   `EmbeddedSetup`, **closes the popup immediately**, exchanges the mobile credential, and
///   mints the `photos.google.com` web session automatically via `MergeSession`.
pub async fn open_mobile_login_window(
    app: AppHandle,
    state: Arc<AppState>,
    web_only: bool,
    email_hint: Option<String>,
) -> Result<(), String> {
    let effective_email = email_hint
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| if web_only { state.active_email().ok() } else { None });

    if web_only {
        if let Some(ref email) = effective_email {
            if state.link_web_session_from_mobile(email).await.is_ok() {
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
        delete_all_cookies(&existing).await;
        let _ = existing.close();
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    }

    let url = if web_only {
        build_service_login_url("https://photos.google.com/", effective_email.as_deref())?
    } else {
        build_embedded_setup_url(effective_email.as_deref())?
    };
    let is_vi = state.settings().language.eq_ignore_ascii_case("vi");
    let title = if is_vi {
        "Đăng nhập Google — ZeroQuota"
    } else {
        "Sign in to Google — ZeroQuota"
    };
    let blank_url: tauri::Url = "about:blank"
        .parse()
        .map_err(|e| format!("invalid blank url: {e}"))?;
    // Spoof an authentic Android Pixel XL WebView (User-Agent, Client Hints, navigator.platform,
    // maxTouchPoints, and mobile viewport) on Google sign-in windows so Google's device telemetry
    // stays consistent with the Android Pixel XL token exchange.
    let win = apply_shared_browser_args(
        &app,
        WebviewWindowBuilder::new(&app, "google-login", WebviewUrl::External(blank_url)),
    )
    .title(title)
    .inner_size(412.0, 732.0)
    .user_agent(PIXEL_ANDROID_UA)
    .initialization_script(PIXEL_ANDROID_INIT_JS)
    .incognito(true)
    .resizable(true)
    .center()
    .build()
    .map_err(|e| format!("failed opening login window: {e}"))?;

    delete_all_cookies(&win).await;
    win.navigate(url)
        .map_err(|e| format!("failed navigating login window: {e}"))?;

    spawn_cookie_watcher(app, win, state, web_only, effective_email);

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
    apply_shared_browser_args(
        &app,
        WebviewWindowBuilder::new(&app, "google-trash", WebviewUrl::External(url)),
    )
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
    apply_shared_browser_args(
        &app,
        WebviewWindowBuilder::new(&app, "google-locked", WebviewUrl::External(url)),
    )
        .title(title)
        .inner_size(1024.0, 720.0)
        .center()
        .build()
        .map_err(|e| format!("failed opening locked folder window: {e}"))?;
    Ok(())
}

/// Opens a compact pre-authenticated mini-webview pointing at `target_url` (default Locked Folder)
/// so the user only enters their password / RAPT verification when Google challenges them.
/// Captures updated cookies + `WIZ_global_data` (`rapt` / `Dbw5Ud`), saves them, invalidates cached
/// HTTP clients, closes the window automatically, and emits `"auth:reverified"`.
pub async fn open_reauth_window(
    app: AppHandle,
    state: Arc<AppState>,
    target_url: Option<String>,
) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("google-reauth") {
        delete_all_cookies(&existing).await;
        let _ = existing.close();
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    }

    let target = target_url
        .map(|s| s.trim().to_string())
        .filter(|s| s.starts_with("https://"))
        .unwrap_or_else(|| PHOTOS_LOCKED_URL.to_string());

    let active_email = state.active_email().ok();
    let url: tauri::Url = if let Some(ref email) = active_email {
        match state.mint_weblogin_url(email, &target).await {
            Ok(merge_url) => merge_url
                .parse()
                .map_err(|e| format!("invalid merge url: {e}"))?,
            Err(_) => build_service_login_url(&target, Some(email))?,
        }
    } else {
        build_service_login_url(&target, None)?
    };
    let is_vi = state.settings().language.eq_ignore_ascii_case("vi");
    let title = if is_vi {
        "Xác minh tài khoản — ZeroQuota"
    } else {
        "Verify Account — ZeroQuota"
    };

    let blank_url: tauri::Url = "about:blank"
        .parse()
        .map_err(|e| format!("invalid blank url: {e}"))?;
    let win = apply_shared_browser_args(
        &app,
        WebviewWindowBuilder::new(&app, "google-reauth", WebviewUrl::External(blank_url)),
    )
        .title(title)
        .inner_size(412.0, 732.0)
        .user_agent(PIXEL_ANDROID_UA)
        .initialization_script(PIXEL_ANDROID_INIT_JS)
        .incognito(true)
        .resizable(true)
        .center()
        .build()
        .map_err(|e| format!("failed opening verification window: {e}"))?;

    delete_all_cookies(&win).await;
    win.navigate(url)
        .map_err(|e| format!("failed navigating verification window: {e}"))?;

    spawn_reauth_watcher(app, win, state, target, active_email);
    Ok(())
}

async fn capture_and_save_web_session(
    win: &tauri::WebviewWindow,
    state: &Arc<AppState>,
    bootstrap_target: &str,
    proxy: Option<&str>,
    expected_email: Option<&str>,
) -> Option<(String, bool)> {
    let mut merged: BTreeMap<String, String> = BTreeMap::new();
    for origin in ["https://www.google.com", "https://photos.google.com"] {
        if let Ok(list) = get_cookies_for_url(win, origin).await {
            for (k, v) in list {
                merged.insert(k, v);
            }
        }
    }
    let has_session = merged.contains_key("SAPISID")
        || merged.contains_key("__Secure-1PSID")
        || merged.contains_key("__Secure-3PSID");
    if !has_session {
        return None;
    }

    let cookie_header = merged
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ");

    let accounts_cookie_header = get_cookies_for_url(win, "https://accounts.google.com")
        .await
        .ok()
        .filter(|v| !v.is_empty())
        .map(|v| {
            v.into_iter()
                .map(|(k, val)| format!("{k}={val}"))
                .collect::<Vec<_>>()
                .join("; ")
        });

    let fife_cookie_header =
        get_cookies_for_url(win, "https://photos.fife.usercontent.google.com")
            .await
            .ok()
            .filter(|v| !v.is_empty())
            .map(|v| {
                v.into_iter()
                    .map(|(k, val)| format!("{k}={val}"))
                    .collect::<Vec<_>>()
                    .join("; ")
            });

    let client = match GooglePhotosRpcClient::bootstrap_from_cookies_at(
        &cookie_header,
        bootstrap_target,
        proxy,
    )
    .await
    {
        Ok(c) => c,
        Err(_) => GooglePhotosRpcClient::bootstrap_from_cookies(&cookie_header, proxy)
            .await
            .ok()?,
    };

    let has_rapt = client
        .wiz
        .rapt
        .as_ref()
        .is_some_and(|r| !r.trim().is_empty());

    let email = if !client.wiz.account.trim().is_empty() {
        client.wiz.account.trim().to_string()
    } else {
        expected_email.unwrap_or("").trim().to_string()
    };
    if email.is_empty() {
        return None;
    }

    let _ = state.secrets.save_web_session(
        &email,
        &StoredWebSession {
            cookie_header,
            wiz: client.wiz.clone(),
            accounts_cookie_header,
            fife_cookie_header,
        },
    );
    state.clear_cached_session_client(&email).await;
    let _ = state.db.upsert_account(&email, None, Some(true), true);
    if let Ok(q) = client.get_storage_quota().await {
        let _ = state.db.update_account_quota(
            &email,
            q.total_used,
            q.total_available,
            q.used_by_gphotos,
        );
    }
    Some((email, has_rapt))
}

fn spawn_reauth_watcher(
    app: AppHandle,
    win: tauri::WebviewWindow,
    state: Arc<AppState>,
    target_url: String,
    expected_email: Option<String>,
) {
    tokio::spawn(async move {
        let settings = state.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
        let mut saw_accounts_challenge = false;
        let mut ticks_on_photos: u32 = 0;

        for tick in 0..800u32 {
            if app.get_webview_window("google-reauth").is_none() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;

            // Brief grace window (~1s) for initial MergeSession redirect chain to start.
            if tick < 2 {
                continue;
            }

            let Ok(cur_url) = win.url() else {
                continue;
            };
            let host = cur_url.host_str().unwrap_or("").to_lowercase();
            let path = cur_url.path().to_lowercase();

            if host == "accounts.google.com" {
                saw_accounts_challenge = true;
                ticks_on_photos = 0;
                continue;
            }
            if host != "photos.google.com" {
                continue;
            }

            ticks_on_photos = ticks_on_photos.saturating_add(1);
            // If Google went straight to photos.google.com without showing any accounts.google.com
            // prompt, wait ~1.5s (3 ticks) to confirm no client-side redirect to login/RAPT fires,
            // then capture session, close the window automatically, and trigger live re-check!
            if !saw_accounts_challenge && ticks_on_photos < 3 {
                continue;
            }

            let bootstrap_target = if target_url.contains("lockedfolder") && path.contains("lockedfolder") {
                target_url.as_str()
            } else {
                cur_url.as_str()
            };

            let Some((email, has_rapt)) = capture_and_save_web_session(
                &win,
                &state,
                bootstrap_target,
                proxy,
                expected_email.as_deref(),
            )
            .await
            else {
                continue;
            };

            delete_all_cookies(&win).await;
            let _ = win.close();

            // Run live health check right after auto-closing so status updates immediately.
            let health = state.check_account_health(Some(&email)).await.ok();
            state.emit(
                "auth:reverified",
                json!({
                    "email": email,
                    "targetUrl": target_url,
                    "hasRapt": has_rapt,
                    "autoSkippedAuth": !saw_accounts_challenge,
                    "health": health,
                }),
            );
            return;
        }
    });
}

fn spawn_cookie_watcher(
    app: AppHandle,
    win: tauri::WebviewWindow,
    state: Arc<AppState>,
    web_only: bool,
    expected_email: Option<String>,
) {
    tokio::spawn(async move {
        let settings = state.settings();
        let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());

        if !web_only {
            // 1-shot mobile sign-in / Re-OAuth:
            // - Primary: capture `oauth_token` on `accounts.google.com`, close popup, link mobile + web.
            // - Fallback: if Google skips auth and redirects straight to `photos.google.com` /
            //   `myaccount.google.com` / `www.google.com` with an active session, auto-close and re-check.
            let mut ticks_bypassed_auth: u32 = 0;
            for _ in 0..800 {
                if app.get_webview_window("google-login").is_none() {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;

                let Ok(cur_url) = win.url() else {
                    continue;
                };
                let host = cur_url.host_str().unwrap_or("").to_lowercase();

                if host == "accounts.google.com" {
                    ticks_bypassed_auth = 0;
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

                    // Wipe the consumed one-time oauth_token before closing so adding another account never replays it (HTTP 403)
                    delete_all_cookies(&win).await;
                    let _ = win.close();
                    let _ = app.emit(
                        "auth:progress",
                        json!({
                            "stage": "mobile_connecting",
                            "message": "Completing sign-in..."
                        }),
                    );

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
                            let health = state.check_account_health(Some(&em)).await.ok();
                            let payload = json!({
                                "email": em,
                                "hasMobileAuth": true,
                                "hasWebSession": has_web,
                                "health": health,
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

                // If Google bypassed the login prompt and landed directly on a Google app page
                // (e.g. photos.google.com / myaccount.google.com / www.google.com) with session cookies:
                let is_google_dest = host == "photos.google.com"
                    || host == "myaccount.google.com"
                    || host == "www.google.com";
                if !is_google_dest {
                    ticks_bypassed_auth = 0;
                    continue;
                }
                ticks_bypassed_auth = ticks_bypassed_auth.saturating_add(1);
                if ticks_bypassed_auth < 3 {
                    continue;
                }

                let target_bootstrap = if host == "photos.google.com" {
                    cur_url.as_str()
                } else {
                    "https://photos.google.com/"
                };
                if let Some((email, has_rapt)) = capture_and_save_web_session(
                    &win,
                    &state,
                    target_bootstrap,
                    proxy,
                    expected_email.as_deref(),
                )
                .await
                {
                    delete_all_cookies(&win).await;
                    let _ = win.close();
                    let health = state.check_account_health(Some(&email)).await.ok();
                    state.emit(
                        "auth:reverified",
                        json!({
                            "email": email,
                            "targetUrl": target_bootstrap,
                            "hasRapt": has_rapt,
                            "autoSkippedAuth": true,
                            "health": health,
                        }),
                    );
                    state.emit(
                        "auth:complete",
                        json!({
                            "email": email,
                            "hasWebSession": true,
                            "autoSkippedAuth": true,
                            "health": health,
                        }),
                    );
                    return;
                }
            }
            return;
        }

        // Fallback web-only sign-in / Link Library (only reached if silent MergeSession failed)
        let mut ticks_on_photos: u32 = 0;
        for _ in 0..800 {
            if app.get_webview_window("google-login").is_none() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            let Ok(cur_url) = win.url() else {
                continue;
            };
            let host = cur_url.host_str().unwrap_or("").to_lowercase();
            if host != "photos.google.com" {
                ticks_on_photos = 0;
                continue;
            }
            ticks_on_photos = ticks_on_photos.saturating_add(1);
            if ticks_on_photos < 2 {
                continue;
            }
            if let Some((email, has_rapt)) = capture_and_save_web_session(
                &win,
                &state,
                cur_url.as_str(),
                proxy,
                expected_email.as_deref(),
            )
            .await
            {
                delete_all_cookies(&win).await;
                let _ = win.close();
                let health = state.check_account_health(Some(&email)).await.ok();
                state.emit(
                    "auth:reverified",
                    json!({
                        "email": email,
                        "targetUrl": cur_url.as_str(),
                        "hasRapt": has_rapt,
                        "health": health,
                    }),
                );
                state.emit(
                    "auth:complete",
                    json!({
                        "email": email,
                        "hasWebSession": true,
                        "health": health,
                    }),
                );
                break;
            }
        }
    });
}

#[cfg(not(windows))]
async fn delete_all_cookies(win: &tauri::WebviewWindow) {
    let _ = win.clear_all_browsing_data();
}

#[cfg(windows)]
async fn delete_all_cookies(win: &tauri::WebviewWindow) {
    use tokio::sync::oneshot;
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_2;
    use windows_core::Interface;

    let (tx, rx) = oneshot::channel::<()>();
    let _ = win.with_webview(move |platform_wv| {
        unsafe {
            if let Ok(core) = platform_wv.controller().CoreWebView2() {
                if let Ok(core2) = core.cast::<ICoreWebView2_2>() {
                    if let Ok(manager) = core2.CookieManager() {
                        let _ = manager.DeleteAllCookies();
                    }
                }
            }
        }
        let _ = tx.send(());
    });
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), rx).await;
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
