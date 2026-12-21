mod auth_webview;

use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use zq_core::config::AppSettings;
use zq_core::db::{
    AccountRecord, AlbumRecord, PhotoFilter, PhotoQueryResult, ReclaimItemRecord, ReclaimJobRecord,
    SyncFolderRecord, SyncHistoryRecord, TakeoutRunRecord,
};
use zq_core::keyring_store::StoredWebSession;
use zq_core::quota_details::QuotaDetails;
use zq_core::reclaimer::{self, LiveReclaimCloudClient, ReclaimProgressCallback};
use zq_core::rpc::{types::RichMediaDetails, GooglePhotosRpcClient};
use zq_core::sync_engine::UploadQueueSnapshot;
use zq_core::takeout::{run_smart_takeout_import, TakeoutReport};
use zq_core::uploader::UploadSummary;
use zq_core::web;
use zq_core::AppState;

type CmdResult<T> = Result<T, String>;

fn restore_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    if let Some(st) = app.try_state::<Arc<AppState>>() {
        let st = st.inner().clone();
        tauri::async_runtime::spawn(async move {
            let _ = st.smart_resync_library(90_000, true).await;
        });
    }
}

#[tauri::command]
async fn open_mobile_login(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    web_only: Option<bool>,
    email_hint: Option<String>,
) -> CmdResult<()> {
    auth_webview::open_mobile_login_window(
        app,
        state.inner().clone(),
        web_only.unwrap_or(false),
        email_hint,
    )
    .await
}

#[tauri::command]
async fn check_account_health(
    state: State<'_, Arc<AppState>>,
    email: Option<String>,
) -> CmdResult<zq_core::state::AccountHealthStatus> {
    state.check_account_health(email.as_deref()).await
}

#[tauri::command]
async fn open_trash_window(app: AppHandle, state: State<'_, Arc<AppState>>) -> CmdResult<()> {
    auth_webview::open_trash_window(app, state.inner().clone()).await
}

#[tauri::command]
fn show_main_window(app: AppHandle) {
    if std::env::args().any(|a| a == "--minimized") {
        return;
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[tauri::command]
async fn open_locked_folder_window(app: AppHandle, state: State<'_, Arc<AppState>>) -> CmdResult<()> {
    auth_webview::open_locked_folder_window(app, state.inner().clone()).await
}

#[tauri::command]
async fn open_reauth_window(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    target_url: Option<String>,
) -> CmdResult<()> {
    auth_webview::open_reauth_window(app, state.inner().clone(), target_url).await
}

#[tauri::command]
async fn list_trash_items(
    state: State<'_, Arc<AppState>>,
    page_id: Option<String>,
) -> CmdResult<zq_core::rpc::types::TrashPage> {
    let email = state.active_email()?;
    let pid = page_id.filter(|s| !s.trim().is_empty());
    let page = state
        .rpc_with_refresh(&email, move |rpc| {
            let pid = pid.clone();
            async move { rpc.get_trash_items(pid.as_deref()).await }
        })
        .await?;
    state.register_ephemeral_thumbs(&email, &page.items).await;
    Ok(page)
}

#[tauri::command]
async fn restore_trash_items(
    state: State<'_, Arc<AppState>>,
    dedup_keys: Vec<String>,
) -> CmdResult<usize> {
    if dedup_keys.is_empty() {
        return Ok(0);
    }
    let email = state.active_email()?;
    let count = dedup_keys.len();
    let dks = dedup_keys.clone();
    state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dks.clone();
            async move { rpc.restore_from_trash(&dks).await }
        })
        .await?;
    let st = state.inner().clone();
    tokio::spawn(async move {
        let _ = st.smart_resync_library(0, false).await;
    });
    Ok(count)
}

#[tauri::command]
async fn delete_trash_permanently(
    state: State<'_, Arc<AppState>>,
    dedup_keys: Vec<String>,
) -> CmdResult<usize> {
    if dedup_keys.is_empty() {
        return Ok(0);
    }
    let email = state.active_email()?;
    let count = dedup_keys.len();
    let dks = dedup_keys.clone();
    state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dks.clone();
            async move { rpc.delete_permanently_from_trash(&dks).await }
        })
        .await?;
    Ok(count)
}

#[tauri::command]
async fn empty_trash(state: State<'_, Arc<AppState>>) -> CmdResult<usize> {
    let email = state.active_email()?;
    let mut page_id: Option<String> = None;
    let mut visited = std::collections::HashSet::<String>::new();
    let mut all_dks: Vec<String> = Vec::new();
    for _ in 0..200 {
        if let Some(ref pid) = page_id {
            if !visited.insert(pid.clone()) {
                break;
            }
        }
        let pid_req = page_id.clone();
        let page = state
            .rpc_with_refresh(&email, move |rpc| {
                let p = pid_req.clone();
                async move { rpc.get_trash_items(p.as_deref()).await }
            })
            .await?;
        for it in page.items {
            if let Some(dk) = it.dedup_key.filter(|s| !s.is_empty()) {
                all_dks.push(dk);
            }
        }
        page_id = page.next_page_id.filter(|s| !s.is_empty());
        if page_id.is_none() {
            break;
        }
    }
    if all_dks.is_empty() {
        return Ok(0);
    }
    let total = all_dks.len();
    let dks = all_dks.clone();
    state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dks.clone();
            async move { rpc.delete_permanently_from_trash(&dks).await }
        })
        .await?;
    Ok(total)
}

#[tauri::command]
async fn list_locked_folder_items(
    state: State<'_, Arc<AppState>>,
    page_id: Option<String>,
) -> CmdResult<zq_core::rpc::types::LockedFolderPage> {
    let email = state.active_email()?;
    let pid = page_id.filter(|s| !s.trim().is_empty());
    let page = state
        .rpc_with_refresh(&email, move |rpc| {
            let pid = pid.clone();
            async move { rpc.get_locked_folder_items(pid.as_deref()).await }
        })
        .await?;
    state.register_ephemeral_thumbs(&email, &page.items).await;
    Ok(page)
}

#[tauri::command]
async fn move_to_locked_folder(
    state: State<'_, Arc<AppState>>,
    dedup_keys: Vec<String>,
    media_keys: Option<Vec<String>>,
) -> CmdResult<usize> {
    if dedup_keys.is_empty() {
        return Ok(0);
    }
    let email = state.active_email()?;
    let count = dedup_keys.len();
    let dks = dedup_keys.clone();
    state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dks.clone();
            async move { rpc.move_to_locked_folder(&dks).await }
        })
        .await?;
    if let Some(mks) = media_keys {
        let _ = state.db.delete_media_by_keys(&mks);
        state.invalidate_photo_details(&mks).await;
    }
    Ok(count)
}

#[tauri::command]
async fn remove_from_locked_folder(
    state: State<'_, Arc<AppState>>,
    dedup_keys: Vec<String>,
) -> CmdResult<usize> {
    if dedup_keys.is_empty() {
        return Ok(0);
    }
    let email = state.active_email()?;
    let count = dedup_keys.len();
    let dks = dedup_keys.clone();
    state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dks.clone();
            async move { rpc.remove_from_locked_folder(&dks).await }
        })
        .await?;
    let st = state.inner().clone();
    tokio::spawn(async move {
        let _ = st.smart_resync_library(0, false).await;
    });
    Ok(count)
}

#[tauri::command]
fn list_accounts(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<AccountRecord>> {
    state.db.list_accounts().map_err(|e| e.to_string())
}

#[tauri::command]
async fn add_account_manual(
    state: State<'_, Arc<AppState>>,
    oauth_token: Option<String>,
    web_cookies: Option<String>,
) -> CmdResult<serde_json::Value> {
    let settings = state.settings();
    let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
    let mut email = String::new();
    let mut has_mobile = None;
    let mut has_web = None;

    if let Some(tok) = oauth_token.as_deref().filter(|s| !s.trim().is_empty()) {
        email = state
            .uploader
            .creds_add_stdin(tok.trim(), proxy)
            .await
            .map_err(|e| format!("oauth_token exchange failed: {e}"))?;
        has_mobile = Some(true);
    }

    if let Some(cookies) = web_cookies.as_deref().filter(|s| !s.trim().is_empty()) {
        let client = GooglePhotosRpcClient::bootstrap_from_cookies(cookies.trim(), proxy)
            .await
            .map_err(|e| format!("web cookie bootstrap failed: {e}"))?;
        if email.is_empty() {
            email = client.wiz.account.clone();
        }
        if !email.is_empty() {
            state
                .secrets
                .save_web_session(
                    &email,
                    &StoredWebSession {
                        cookie_header: cookies.trim().to_string(),
                        wiz: client.wiz,
                        accounts_cookie_header: None,
                        fife_cookie_header: None,
                    },
                )
                .map_err(|e| e.to_string())?;
            has_web = Some(true);
        }
    }

    if email.is_empty() {
        return Err("Provide oauth_token or web cookies".into());
    }
    if has_mobile == Some(true) && has_web.is_none() && state.link_web_session_from_mobile(&email).await.is_ok() {
        has_web = Some(true);
    }
    state
        .db
        .upsert_account(&email, has_mobile, has_web, true)
        .map_err(|e| e.to_string())?;
    let payload = json!({
        "email": email,
        "hasMobileAuth": has_mobile.unwrap_or(false),
        "hasWebSession": has_web.unwrap_or(false),
    });
    state.emit("auth:complete", payload.clone());
    Ok(payload)
}

#[tauri::command]
async fn set_active_account(state: State<'_, Arc<AppState>>, email: String) -> CmdResult<()> {
    let switching = state
        .active_email()
        .ok()
        .is_some_and(|cur| !cur.eq_ignore_ascii_case(&email));
    if switching {
        let snap = state.queue_snapshot();
        if matches!(snap.status.as_str(), "running" | "waiting_network") {
            let _ = state.pause_queue();
        }
        state.reclaim_pause.store(true, Ordering::Relaxed);
        state.emit("reclaim:updated", json!({ "pausedBySwitch": true }));
    }
    let _ = state.uploader.creds_set(&email).await;
    state.db.set_active_account(&email).map_err(|e| e.to_string())?;
    state.emit("account:switched", json!({ "email": email }));
    let st = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        let _ = st.smart_resync_library(30_000, true).await;
    });
    Ok(())
}

#[tauri::command]
fn export_accounts_json(state: State<'_, Arc<AppState>>, email: Option<String>) -> CmdResult<String> {
    let bundle = zq_core::account_io::build_export_bundle(&state, email.as_deref())?;
    serde_json::to_string_pretty(&bundle).map_err(|e| e.to_string())
}

#[tauri::command]
fn export_accounts_to_file(
    state: State<'_, Arc<AppState>>,
    path: String,
    email: Option<String>,
) -> CmdResult<usize> {
    let bundle = zq_core::account_io::build_export_bundle(&state, email.as_deref())?;
    let count = bundle.accounts.len();
    let json_text = serde_json::to_string_pretty(&bundle).map_err(|e| e.to_string())?;
    if let Some(parent) = std::path::Path::new(&path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&path, json_text).map_err(|e| e.to_string())?;
    Ok(count)
}

#[tauri::command]
async fn import_accounts_json(
    state: State<'_, Arc<AppState>>,
    json_text: String,
) -> CmdResult<zq_core::account_io::AccountImportReport> {
    zq_core::account_io::import_accounts_from_json(&state, &json_text).await
}

#[tauri::command]
async fn import_accounts_from_file(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> CmdResult<zq_core::account_io::AccountImportReport> {
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("failed reading file: {e}"))?;
    zq_core::account_io::import_accounts_from_json(&state, &raw).await
}

#[tauri::command]
async fn remove_account(state: State<'_, Arc<AppState>>, email: String) -> CmdResult<()> {
    let _ = state.uploader.creds_remove(&email).await;
    let _ = state.secrets.delete_web_session(&email);
    state.purge_account_runtime(&email).await;
    state.db.remove_account(&email).map_err(|e| e.to_string())?;
    let next_active = state.active_email().ok();
    if let Some(ref next) = next_active {
        let _ = state.uploader.creds_set(next).await;
    }
    state.emit(
        "account:switched",
        json!({ "email": next_active.unwrap_or_default() }),
    );
    Ok(())
}

#[tauri::command]
async fn get_quota(state: State<'_, Arc<AppState>>) -> CmdResult<serde_json::Value> {
    let Ok(email) = state.active_email() else {
        return Ok(json!({ "totalUsed": 0, "totalAvailable": 0, "usedByGphotos": 0 }));
    };
    if let Ok(rpc) = state.rpc_client_for(&email) {
        if let Ok(q) = rpc.get_storage_quota().await {
            let _ = state
                .db
                .update_account_quota(&email, q.total_used, q.total_available, q.used_by_gphotos);
            return Ok(serde_json::to_value(q).unwrap());
        }
    }
    let acc = state.db.active_account().map_err(|e| e.to_string())?;
    Ok(match acc {
        Some(a) => json!({
            "totalUsed": a.total_used,
            "totalAvailable": a.total_available,
            "usedByGphotos": a.used_by_gphotos,
        }),
        None => json!({ "totalUsed": 0, "totalAvailable": 0, "usedByGphotos": 0 }),
    })
}

#[tauri::command]
fn get_network_status(state: State<'_, Arc<AppState>>) -> CmdResult<bool> {
    Ok(state.get_network_status())
}

#[tauri::command]
async fn get_quota_details(
    state: State<'_, Arc<AppState>>,
    refresh: Option<bool>,
) -> CmdResult<QuotaDetails> {
    state.get_quota_details(refresh.unwrap_or(false)).await
}

#[tauri::command]
async fn get_photo_details(
    state: State<'_, Arc<AppState>>,
    media_key: String,
) -> CmdResult<RichMediaDetails> {
    let email = state.active_email()?;
    state.get_photo_details_cached(&email, &media_key).await
}

#[tauri::command]
fn get_cache_stats(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::state::CacheStats> {
    Ok(state.cache_stats())
}

#[tauri::command]
fn get_thumb_cache_stats(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::state::CacheStats> {
    Ok(state.cache_stats())
}

#[tauri::command]
async fn clear_cache(
    state: State<'_, Arc<AppState>>,
    scope: Option<String>,
) -> CmdResult<serde_json::Value> {
    let (files, bytes, stats) = state.clear_cache(scope.as_deref()).await?;
    Ok(json!({ "files": files, "bytes": bytes, "stats": stats }))
}

#[tauri::command]
async fn clear_thumb_cache(state: State<'_, Arc<AppState>>) -> CmdResult<serde_json::Value> {
    let (files, bytes, stats) = state.clear_cache(None).await?;
    Ok(json!({ "files": files, "bytes": bytes, "stats": stats }))
}

#[tauri::command]
fn set_cache_dir(
    state: State<'_, Arc<AppState>>,
    path: String,
    migrate: Option<bool>,
) -> CmdResult<zq_core::state::CacheStats> {
    state.change_cache_dir(&path, migrate.unwrap_or(true))
}

#[tauri::command]
fn open_cache_dir(state: State<'_, Arc<AppState>>) -> CmdResult<()> {
    let dir = state.active_cache_dir();
    let _ = std::fs::create_dir_all(&dir);
    open_folder_in_os(&dir)
}

#[tauri::command]
fn query_photos(state: State<'_, Arc<AppState>>, mut filter: PhotoFilter) -> CmdResult<PhotoQueryResult> {
    if filter.account_email.is_none() {
        let Ok(email) = state.active_email() else {
            return Ok(PhotoQueryResult::default());
        };
        filter.account_email = Some(email);
    }
    state.db.query_photos(&filter).map_err(|e| e.to_string())
}

#[tauri::command]
async fn sync_library(
    state: State<'_, Arc<AppState>>,
    force_full: Option<bool>,
) -> CmdResult<serde_json::Value> {
    state
        .inner()
        .manual_sync_library(force_full.unwrap_or(false))
        .await
}

#[tauri::command]
async fn trash_photos(
    state: State<'_, Arc<AppState>>,
    dedup_keys: Vec<String>,
    media_keys: Option<Vec<String>>,
) -> CmdResult<usize> {
    let email = state.active_email()?;
    let count = dedup_keys.len();
    state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dedup_keys.clone();
            async move { rpc.move_items_to_trash(&dks).await }
        })
        .await?;
    if let Some(mks) = media_keys {
        let _ = state.db.delete_media_by_keys(&mks);
        state.invalidate_photo_details(&mks).await;
    }
    Ok(count)
}

#[tauri::command]
async fn set_photo_timestamp(
    state: State<'_, Arc<AppState>>,
    dedup_key: String,
    media_key: Option<String>,
    timestamp_sec: i64,
    timezone_sec: i64,
) -> CmdResult<()> {
    let email = state.active_email()?;
    state
        .rpc_with_refresh(&email, move |rpc| {
            let dk = dedup_key.clone();
            async move { rpc.set_items_timestamp(&[(dk, timestamp_sec, timezone_sec)]).await }
        })
        .await?;
    if let Some(mk) = media_key.filter(|s| !s.is_empty()) {
        let _ = state
            .db
            .update_media_timestamp(&mk, timestamp_sec * 1000, timezone_sec * 1000);
        state.invalidate_photo_details(&[mk]).await;
    } else {
        state.clear_photo_details_cache().await;
    }
    Ok(())
}

#[tauri::command]
async fn set_photo_favorite(
    state: State<'_, Arc<AppState>>,
    dedup_keys: Vec<String>,
    media_keys: Option<Vec<String>>,
    favorite: bool,
) -> CmdResult<()> {
    let email = state.active_email()?;
    state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dedup_keys.clone();
            async move { rpc.set_favorite(&dks, favorite).await }
        })
        .await?;
    if let Some(mks) = media_keys {
        let _ = state.db.set_media_favorite(&mks, favorite);
        state.invalidate_photo_details(&mks).await;
    }
    Ok(())
}

#[tauri::command]
async fn set_photo_archive(
    state: State<'_, Arc<AppState>>,
    dedup_keys: Vec<String>,
    media_keys: Option<Vec<String>>,
    archived: bool,
) -> CmdResult<()> {
    let email = state.active_email()?;
    state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dedup_keys.clone();
            async move { rpc.set_archive(&dks, archived).await }
        })
        .await?;
    if let Some(mks) = media_keys {
        let _ = state.db.set_media_archived(&mks, archived);
        state.invalidate_photo_details(&mks).await;
    }
    Ok(())
}

#[tauri::command]
async fn set_photo_description(
    state: State<'_, Arc<AppState>>,
    dedup_key: String,
    description: String,
) -> CmdResult<()> {
    let email = state.active_email()?;
    state
        .rpc_with_refresh(&email, move |rpc| {
            let dk = dedup_key.clone();
            let desc = description.clone();
            async move { rpc.set_item_description(&dk, &desc).await }
        })
        .await?;
    state.clear_photo_details_cache().await;
    Ok(())
}

#[tauri::command]
async fn create_album(state: State<'_, Arc<AppState>>, name: String) -> CmdResult<String> {
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() {
        return Err("Album name cannot be empty".into());
    }
    let email = state.active_email()?;
    let n_rpc = trimmed.clone();
    let album_key = state
        .rpc_with_refresh(&email, move |rpc| {
            let n = n_rpc.clone();
            async move { rpc.create_album(&n).await }
        })
        .await?;
    let _ = state.db.upsert_albums(
        &email,
        &[zq_core::rpc::types::Album {
            media_key: album_key.clone(),
            title: Some(trimmed),
            item_count: Some(0),
            ..Default::default()
        }],
    );
    Ok(album_key)
}

#[tauri::command]
async fn download_photo_original(
    state: State<'_, Arc<AppState>>,
    media_key: String,
    dest_path: String,
) -> CmdResult<u64> {
    state
        .download_original_to_path(&media_key, std::path::Path::new(&dest_path))
        .await
}

#[tauri::command]
async fn add_to_album(
    state: State<'_, Arc<AppState>>,
    media_keys: Vec<String>,
    album_key: Option<String>,
    album_name: Option<String>,
) -> CmdResult<String> {
    let email = state.active_email()?;
    let target = match (album_key, album_name) {
        (Some(k), _) if !k.is_empty() => k,
        (_, Some(n)) if !n.trim().is_empty() => {
            let trimmed = n.trim().to_string();
            let n_rpc = trimmed.clone();
            let k = state
                .rpc_with_refresh(&email, move |rpc| {
                    let n = n_rpc.clone();
                    async move { rpc.create_album(&n).await }
                })
                .await?;
            let _ = state.db.upsert_albums(
                &email,
                &[zq_core::rpc::types::Album {
                    media_key: k.clone(),
                    title: Some(trimmed),
                    item_count: Some(0),
                    ..Default::default()
                }],
            );
            k
        }
        _ => return Err("Provide albumKey or albumName".into()),
    };
    let is_shared = state.db.is_album_shared(&target).unwrap_or(false);
    let mks_rpc = media_keys.clone();
    let ak_rpc = target.clone();
    state
        .rpc_with_refresh(&email, move |rpc| {
            let mks = mks_rpc.clone();
            let ak = ak_rpc.clone();
            async move {
                if is_shared {
                    rpc.add_items_to_shared_album(&mks, &ak).await
                } else {
                    rpc.add_items_to_album(&mks, &ak).await
                }
            }
        })
        .await?;
    let _ = state.db.add_items_to_album_local(&target, &media_keys);
    state.invalidate_photo_details(&media_keys).await;
    Ok(target)
}

#[tauri::command]
async fn delete_album(state: State<'_, Arc<AppState>>, album_key: String) -> CmdResult<()> {
    let email = state.active_email()?;
    let ak_rpc = album_key.clone();
    state
        .rpc_with_refresh(&email, move |rpc| {
            let ak = ak_rpc.clone();
            async move { rpc.delete_album(&ak).await }
        })
        .await?;
    let _ = state.db.delete_album_local(&album_key);
    state.clear_photo_details_cache().await;
    Ok(())
}

#[tauri::command]
async fn remove_from_album(
    state: State<'_, Arc<AppState>>,
    album_key: String,
    media_keys: Vec<String>,
) -> CmdResult<()> {
    let email = state.active_email()?;
    let is_shared = state.db.is_album_shared(&album_key).unwrap_or(false);
    let ak_rpc = album_key.clone();
    let mks_rpc = media_keys.clone();
    state
        .rpc_with_refresh(&email, move |rpc| {
            let ak = ak_rpc.clone();
            let mks = mks_rpc.clone();
            async move { rpc.remove_items_from_album(&ak, &mks, is_shared).await }
        })
        .await?;
    let _ = state.db.remove_items_from_album_local(&album_key, &media_keys);
    state.invalidate_photo_details(&media_keys).await;
    Ok(())
}

#[tauri::command]
fn report_client_error(
    state: State<'_, Arc<AppState>>,
    source: String,
    message: String,
    stack: Option<String>,
    context: Option<String>,
    client_meta: Option<String>,
) -> CmdResult<zq_core::diagnostics::ErrorReportResult> {
    Ok(zq_core::diagnostics::build_error_report(
        &state.paths.logs_dir,
        &source,
        &message,
        &message,
        stack.as_deref(),
        context.as_deref(),
        client_meta.as_deref(),
    ))
}

#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> CmdResult<()> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("Only http/https URLs are allowed".into());
    }
    #[allow(deprecated)]
    if tauri_plugin_shell::ShellExt::shell(&app)
        .open(trimmed, None)
        .is_ok()
    {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", trimmed])
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

fn open_folder_in_os(target: &std::path::Path) -> CmdResult<()> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("explorer");
        if target.is_file() {
            cmd.arg(format!("/select,{}", target.to_string_lossy()));
        } else {
            cmd.arg(target);
        }
        cmd.creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if target.is_file() {
            cmd.arg("-R").arg(target);
        } else {
            cmd.arg(target);
        }
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = if target.is_file() {
            target.parent().unwrap_or(target).to_path_buf()
        } else {
            target.to_path_buf()
        };
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[tauri::command]
fn reveal_log_file(state: State<'_, Arc<AppState>>, path: Option<String>) -> CmdResult<()> {
    let target = path
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .unwrap_or_else(|| {
            let err_log = state.paths.logs_dir.join("errors.log");
            if err_log.is_file() {
                err_log
            } else {
                let _ = std::fs::create_dir_all(&state.paths.logs_dir);
                state.paths.logs_dir.clone()
            }
        });
    open_folder_in_os(&target)
}

#[tauri::command]
fn list_albums(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<AlbumRecord>> {
    let Ok(email) = state.active_email() else {
        return Ok(Vec::new());
    };
    state.db.list_albums(Some(&email)).map_err(|e| e.to_string())
}

#[tauri::command]
async fn upload_paths(
    state: State<'_, Arc<AppState>>,
    paths: Vec<String>,
    album: Option<String>,
    date_from_filename: Option<bool>,
) -> CmdResult<UploadSummary> {
    let email = state.active_email()?;
    let settings = state.settings();
    let mut opts = settings.to_upload_options(Some(email), album);
    if let Some(dff) = date_from_filename {
        opts.date_from_filename = dff;
    }
    let pb: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let summary = state
        .uploader
        .upload_paths(&pb, &opts)
        .await
        .map_err(|e| e.to_string())?;
    state.emit("upload:done", serde_json::to_value(&summary).unwrap_or(json!({})));
    Ok(summary)
}

#[tauri::command]
async fn enqueue_uploads(
    state: State<'_, Arc<AppState>>,
    paths: Vec<String>,
    album: Option<String>,
) -> CmdResult<UploadQueueSnapshot> {
    let email = state.active_email()?;
    let pb: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        st.enqueue_upload_paths(pb, album, "manual", None, Some(email))
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_upload_queue(state: State<'_, Arc<AppState>>) -> CmdResult<UploadQueueSnapshot> {
    let email = state.active_email().ok();
    Ok(state.queue_snapshot_for(email.as_deref()))
}

#[tauri::command]
fn pause_upload_queue(app: AppHandle, state: State<'_, Arc<AppState>>) -> CmdResult<UploadQueueSnapshot> {
    let snap = state.pause_queue();
    let s = state.settings();
    refresh_tray(&app, &s.language, s.auto_sync_enabled, true);
    Ok(snap)
}

#[tauri::command]
async fn resume_upload_queue(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> CmdResult<UploadQueueSnapshot> {
    let snap = state.inner().resume_queue();
    let s = state.settings();
    refresh_tray(&app, &s.language, s.auto_sync_enabled, false);
    Ok(snap)
}

#[tauri::command]
fn stop_upload_queue(state: State<'_, Arc<AppState>>) -> CmdResult<UploadQueueSnapshot> {
    Ok(state.stop_queue())
}

#[tauri::command]
fn clear_upload_queue(state: State<'_, Arc<AppState>>) -> CmdResult<UploadQueueSnapshot> {
    let Ok(email) = state.active_email() else {
        return Ok(state.queue_snapshot_for(None));
    };
    Ok(state.clear_queue(Some(&email)))
}

#[tauri::command]
fn list_reclaim_jobs(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<ReclaimJobRecord>> {
    let Ok(email) = state.active_email() else {
        return Ok(Vec::new());
    };
    state.db.list_reclaim_jobs(Some(&email)).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_reclaim_job(state: State<'_, Arc<AppState>>, job_id: String) -> CmdResult<bool> {
    let deleted = state.db.delete_reclaim_job(&job_id).map_err(|e| e.to_string())?;
    if deleted {
        state.emit("reclaim:updated", json!({ "jobId": job_id, "deleted": true }));
    }
    Ok(deleted)
}

#[tauri::command]
fn clear_reclaim_jobs(state: State<'_, Arc<AppState>>) -> CmdResult<usize> {
    let Ok(email) = state.active_email() else {
        return Ok(0);
    };
    let deleted = state.db.clear_reclaim_jobs(Some(&email)).map_err(|e| e.to_string())?;
    state.emit("reclaim:updated", json!({ "cleared": deleted }));
    Ok(deleted)
}

#[tauri::command]
fn list_reclaim_items(state: State<'_, Arc<AppState>>, job_id: String) -> CmdResult<Vec<ReclaimItemRecord>> {
    state.db.list_reclaim_items(&job_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_reclaim_staging_stats(
    state: State<'_, Arc<AppState>>,
    job_id: String,
) -> CmdResult<reclaimer::ReclaimStagingStats> {
    Ok(reclaimer::get_job_staging_stats(
        &state.paths.reclaim_staging_dir,
        &job_id,
    ))
}

#[tauri::command]
async fn cleanup_reclaim_staging(
    state: State<'_, Arc<AppState>>,
    job_id: String,
) -> CmdResult<serde_json::Value> {
    let st = state.inner().clone();
    let (deleted_files, freed_bytes) = tokio::task::spawn_blocking(move || {
        reclaimer::cleanup_job_staging(&st.db, &st.paths.reclaim_staging_dir, &job_id)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    Ok(json!({
        "deletedFiles": deleted_files,
        "freedBytes": freed_bytes,
    }))
}

#[tauri::command]
async fn start_reclaim(
    state: State<'_, Arc<AppState>>,
    media_keys: Option<Vec<String>>,
) -> CmdResult<ReclaimJobRecord> {
    let email = state.active_email()?;
    if state.secrets.load_web_session(&email).map_err(|e| e.to_string())?.is_none() {
        return Err(format!("No web session saved for {email}. Sign in via Google first."));
    }
    // Pre-flight reconcile so stale already-reclaimed keys don't trigger VrseUb error 5.
    let _ = state.reconcile_space_consuming_after_reclaim(&email).await;
    let job = reclaimer::create_job_from_space_consuming(&state.db, &email, media_keys.as_deref())
        .map_err(|e| e.to_string())?;
    state.reclaim_pause.store(false, Ordering::Relaxed);
    state.reclaim_stop.store(false, Ordering::Relaxed);
    let st = state.inner().clone();
    let jid = job.id.clone();
    let total_items = job.total_items;
    tokio::spawn(async move {
        let cloud = LiveReclaimCloudClient::new(st.clone(), email.clone());
        let settings = st.settings();
        let et = st.exiftool_path();
        let tz = settings.default_timezone_offset_hours;
        let concurrency = settings.reclaim_threads.clamp(1, 16) as usize;
        let st_cb = st.clone();
        let cb: ReclaimProgressCallback = Arc::new(move |ev| {
            st_cb.emit("reclaim:progress", serde_json::to_value(&ev).unwrap_or(json!({})));
        });
        match reclaimer::run_reclaim_stage_to_trash(
            &st.db,
            &cloud,
            et.as_deref(),
            &st.paths.reclaim_staging_dir,
            &jid,
            st.reclaim_pause.clone(),
            st.reclaim_stop.clone(),
            tz,
            concurrency,
            Some(cb.clone()),
        )
        .await
        {
            Ok(job_after) => {
                if job_after.status == "await_trash_purge"
                    && settings.reclaim_auto_empty_trash
                    && !st.reclaim_stop.load(Ordering::Relaxed)
                    && !st.reclaim_pause.load(Ordering::Relaxed)
                {
                    match reclaimer::purge_job_items_from_trash(
                        &st.db,
                        &cloud,
                        &jid,
                        Some(cb.clone()),
                    )
                    .await
                    {
                        Ok(_) => {
                            let email_for_reconcile = email.clone();
                            let mut opts = settings.to_upload_options(Some(email), None);
                            opts.use_quota = false;
                            opts.saver = false;
                            opts.recursive = false;
                            opts.delete_from_host = false;
                            match reclaimer::run_reclaim_finalize(
                                &st.db,
                                &cloud,
                                st.uploader.as_ref(),
                                &jid,
                                true,
                                &opts,
                                st.reclaim_pause.clone(),
                                st.reclaim_stop.clone(),
                                concurrency,
                                Some(cb),
                            )
                            .await
                            {
                                Ok(fin_job) => {
                                    if fin_job.status == "done"
                                        || (fin_job.status == "completed_with_errors" && fin_job.completed_items > 0)
                                    {
                                        let _ = st.reconcile_space_consuming_after_reclaim(&email_for_reconcile).await;
                                    }
                                }
                                Err(e) => {
                                    let msg = e.to_string();
                                    let _ = st.db.update_reclaim_job_status(&jid, "failed");
                                    let _ = zq_core::diagnostics::append_error_log(
                                        &st.paths.logs_dir,
                                        "reclaimer",
                                        &msg,
                                        None,
                                        Some(&format!("job_id={jid}")),
                                    );
                                    st.emit("reclaim:updated", json!({ "jobId": jid, "ok": false, "error": msg }));
                                    return;
                                }
                            }
                        }
                        Err(e) => {
                            let _ = zq_core::diagnostics::append_error_log(
                                &st.paths.logs_dir,
                                "reclaimer:auto_empty_trash",
                                &e.to_string(),
                                None,
                                Some(&format!("job_id={jid}")),
                            );
                        }
                    }
                }
                st.emit("reclaim:updated", json!({ "jobId": jid, "ok": true }));
            }
            Err(e) => {
                let msg = e.to_string();
                let _ = st.db.update_reclaim_job_status(&jid, "failed");
                let _ = zq_core::diagnostics::append_error_log(
                    &st.paths.logs_dir,
                    "reclaimer",
                    &msg,
                    None,
                    Some(&format!("job_id={jid}")),
                );
                st.emit(
                    "reclaim:progress",
                    json!({
                        "jobId": jid,
                        "status": "failed",
                        "itemId": null,
                        "filename": null,
                        "isVideo": false,
                        "step": "failed",
                        "itemPercent": 0,
                        "downloadedBytes": 0,
                        "totalBytes": null,
                        "completed": 0,
                        "failed": 0,
                        "total": total_items,
                        "message": msg,
                    }),
                );
                st.emit("reclaim:updated", json!({ "jobId": jid, "ok": false, "error": msg }));
            }
        }
    });
    Ok(job)
}

#[tauri::command]
fn pause_reclaim(state: State<'_, Arc<AppState>>) {
    state.reclaim_pause.store(true, Ordering::Relaxed);
}

#[tauri::command]
fn stop_reclaim(state: State<'_, Arc<AppState>>) {
    state.reclaim_stop.store(true, Ordering::Relaxed);
    state.reclaim_pause.store(false, Ordering::Relaxed);
}

#[tauri::command]
async fn resume_reclaim(state: State<'_, Arc<AppState>>, job_id: String) -> CmdResult<()> {
    let email = state.active_email()?;
    if state.secrets.load_web_session(&email).map_err(|e| e.to_string())?.is_none() {
        return Err(format!("No web session saved for {email}. Sign in via Google first."));
    }
    state.reclaim_pause.store(false, Ordering::Relaxed);
    state.reclaim_stop.store(false, Ordering::Relaxed);
    let items = state.db.list_reclaim_items(&job_id).unwrap_or_default();
    let is_phase2 = reclaimer::should_resume_phase2(&items);
    let next_status = if is_phase2 { "reuploading" } else { "running" };
    let _ = state.db.update_reclaim_job_status(&job_id, next_status);
    state.emit("reclaim:updated", json!({ "jobId": job_id, "status": next_status }));
    let total_items = items.len() as i64;
    let st = state.inner().clone();
    tokio::spawn(async move {
        let email_for_reconcile = email.clone();
        let cloud = LiveReclaimCloudClient::new(st.clone(), email.clone());
        let et = st.exiftool_path();
        let settings = st.settings();
        let tz = settings.default_timezone_offset_hours;
        let concurrency = settings.reclaim_threads.clamp(1, 16) as usize;
        let st_cb = st.clone();
        let cb: ReclaimProgressCallback = Arc::new(move |ev| {
            st_cb.emit("reclaim:progress", serde_json::to_value(&ev).unwrap_or(json!({})));
        });
        let res = if is_phase2 {
            let mut opts = settings.to_upload_options(Some(email), None);
            opts.use_quota = false;
            opts.saver = false;
            opts.recursive = false;
            opts.delete_from_host = false;
            reclaimer::run_reclaim_finalize(
                &st.db,
                &cloud,
                st.uploader.as_ref(),
                &job_id,
                false,
                &opts,
                st.reclaim_pause.clone(),
                st.reclaim_stop.clone(),
                concurrency,
                Some(cb),
            )
            .await
        } else {
            let stage_res = reclaimer::run_reclaim_stage_to_trash(
                &st.db,
                &cloud,
                et.as_deref(),
                &st.paths.reclaim_staging_dir,
                &job_id,
                st.reclaim_pause.clone(),
                st.reclaim_stop.clone(),
                tz,
                concurrency,
                Some(cb.clone()),
            )
            .await;
            match stage_res {
                Ok(job_after)
                    if job_after.status == "await_trash_purge"
                        && settings.reclaim_auto_empty_trash
                        && !st.reclaim_stop.load(Ordering::Relaxed)
                        && !st.reclaim_pause.load(Ordering::Relaxed) =>
                {
                    match reclaimer::purge_job_items_from_trash(
                        &st.db,
                        &cloud,
                        &job_id,
                        Some(cb.clone()),
                    )
                    .await
                    {
                        Ok(_) => {
                            let mut opts = settings.to_upload_options(Some(email), None);
                            opts.use_quota = false;
                            opts.saver = false;
                            opts.recursive = false;
                            opts.delete_from_host = false;
                            reclaimer::run_reclaim_finalize(
                                &st.db,
                                &cloud,
                                st.uploader.as_ref(),
                                &job_id,
                                true,
                                &opts,
                                st.reclaim_pause.clone(),
                                st.reclaim_stop.clone(),
                                concurrency,
                                Some(cb),
                            )
                            .await
                        }
                        Err(e) => {
                            let _ = zq_core::diagnostics::append_error_log(
                                &st.paths.logs_dir,
                                "reclaimer:auto_empty_trash",
                                &e.to_string(),
                                None,
                                Some(&format!("job_id={job_id}")),
                            );
                            Ok(job_after)
                        }
                    }
                }
                other => other,
            }
        };
        match res {
            Ok(fin_job) => {
                if fin_job.status == "done"
                    || (fin_job.status == "completed_with_errors" && fin_job.completed_items > 0)
                {
                    let _ = st.reconcile_space_consuming_after_reclaim(&email_for_reconcile).await;
                }
                st.emit("reclaim:updated", json!({ "jobId": job_id, "ok": true }));
            }
            Err(e) => {
                let msg = e.to_string();
                let _ = st.db.update_reclaim_job_status(&job_id, "failed");
                let _ = zq_core::diagnostics::append_error_log(
                    &st.paths.logs_dir,
                    "reclaimer",
                    &msg,
                    None,
                    Some(&format!("job_id={job_id}")),
                );
                st.emit(
                    "reclaim:progress",
                    json!({
                        "jobId": job_id,
                        "status": "failed",
                        "itemId": null,
                        "filename": null,
                        "isVideo": false,
                        "step": "failed",
                        "itemPercent": 0,
                        "downloadedBytes": 0,
                        "totalBytes": null,
                        "completed": 0,
                        "failed": 0,
                        "total": total_items,
                        "message": msg,
                    }),
                );
                st.emit("reclaim:updated", json!({ "jobId": job_id, "ok": false, "error": msg }));
            }
        }
    });
    Ok(())
}

#[tauri::command]
async fn finalize_reclaim(
    state: State<'_, Arc<AppState>>,
    job_id: String,
    skip_trash_check: Option<bool>,
) -> CmdResult<ReclaimJobRecord> {
    let email = state.active_email()?;
    if state.secrets.load_web_session(&email).map_err(|e| e.to_string())?.is_none() {
        return Err(format!("No web session saved for {email}. Sign in via Google first."));
    }
    state.reclaim_pause.store(false, Ordering::Relaxed);
    state.reclaim_stop.store(false, Ordering::Relaxed);
    let cloud = LiveReclaimCloudClient::new(state.inner().clone(), email.clone());
    let settings = state.settings();
    let concurrency = settings.reclaim_threads.clamp(1, 16) as usize;
    let email_for_reconcile = email.clone();
    let mut opts = settings.to_upload_options(Some(email), None);
    opts.use_quota = false;
    opts.saver = false;
    opts.recursive = false;
    opts.delete_from_host = false;
    let st_cb = state.inner().clone();
    let cb: ReclaimProgressCallback = Arc::new(move |ev| {
        st_cb.emit("reclaim:progress", serde_json::to_value(&ev).unwrap_or(json!({})));
    });
    let res = reclaimer::run_reclaim_finalize(
        &state.db,
        &cloud,
        state.uploader.as_ref(),
        &job_id,
        skip_trash_check.unwrap_or(false),
        &opts,
        state.reclaim_pause.clone(),
        state.reclaim_stop.clone(),
        concurrency,
        Some(cb),
    )
    .await
    .map_err(|e| e.to_string())?;
    if res.status == "done"
        || (res.status == "completed_with_errors" && res.completed_items > 0)
    {
        let _ = state.reconcile_space_consuming_after_reclaim(&email_for_reconcile).await;
    }
    state.emit("reclaim:updated", json!({ "jobId": job_id }));
    Ok(res)
}

#[tauri::command]
async fn copy_image_to_clipboard(
    state: State<'_, Arc<AppState>>,
    media_key: String,
) -> CmdResult<()> {
    let (bytes, _ct) = state
        .fetch_or_cache_thumb(&media_key, 2048, 2048, false, true)
        .await?;
    let (rgba, width, height) = tokio::task::spawn_blocking(move || -> CmdResult<(Vec<u8>, usize, usize)> {
        let img = image::load_from_memory(&bytes)
            .map_err(|e| format!("Failed decoding image: {e}"))?
            .to_rgba8();
        let (w, h) = img.dimensions();
        Ok((img.into_raw(), w as usize, h as usize))
    })
    .await
    .map_err(|e| e.to_string())??;
    tokio::task::spawn_blocking(move || -> CmdResult<()> {
        let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        cb.set_image(arboard::ImageData {
            width,
            height,
            bytes: std::borrow::Cow::Owned(rgba),
        })
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(())
}

#[tauri::command]
fn list_sync_folders(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<SyncFolderRecord>> {
    let Ok(email) = state.active_email() else {
        return Ok(Vec::new());
    };
    state.db.list_sync_folders(Some(&email)).map_err(|e| e.to_string())
}

#[tauri::command]
async fn add_sync_folder(
    state: State<'_, Arc<AppState>>,
    mut record: SyncFolderRecord,
) -> CmdResult<SyncFolderRecord> {
    if record.id.is_empty() {
        record.id = uuid::Uuid::new_v4().to_string();
    }
    if record.account_email.is_empty() {
        record.account_email = state.active_email().unwrap_or_default();
    }
    state.db.add_sync_folder(&record).map_err(|e| e.to_string())?;
    let _ = state.sync_manager.reload_watches(&state.db).await;
    Ok(record)
}

#[tauri::command]
async fn toggle_sync_folder(state: State<'_, Arc<AppState>>, id: String, enabled: bool) -> CmdResult<()> {
    state
        .db
        .set_sync_folder_enabled(&id, enabled)
        .map_err(|e| e.to_string())?;
    let _ = state.sync_manager.reload_watches(&state.db).await;
    Ok(())
}

#[tauri::command]
async fn remove_sync_folder(state: State<'_, Arc<AppState>>, id: String) -> CmdResult<()> {
    state.db.remove_sync_folder(&id).map_err(|e| e.to_string())?;
    let _ = state.sync_manager.reload_watches(&state.db).await;
    Ok(())
}

#[tauri::command]
async fn scan_sync_folder(state: State<'_, Arc<AppState>>, id: String) -> CmdResult<UploadQueueSnapshot> {
    let folders = state.db.list_sync_folders(None).map_err(|e| e.to_string())?;
    let folder = folders
        .into_iter()
        .find(|f| f.id == id)
        .ok_or_else(|| "Folder not found".to_string())?;
    let album = if folder.create_album {
        std::path::Path::new(&folder.folder_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
    } else {
        None
    };
    let st = state.inner().clone();
    let folder_path = PathBuf::from(folder.folder_path);
    let folder_id = folder.id;
    let folder_email = folder.account_email;
    tokio::task::spawn_blocking(move || {
        st.enqueue_upload_paths(
            vec![folder_path],
            album,
            "autosync",
            Some(folder_id),
            Some(folder_email),
        )
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn list_sync_history(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<SyncHistoryRecord>> {
    let Ok(email) = state.active_email() else {
        return Ok(Vec::new());
    };
    state.db.list_sync_history(Some(&email), 100).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_sync_history_entry(state: State<'_, Arc<AppState>>, id: i64) -> CmdResult<bool> {
    state.db.delete_sync_history_entry(id).map_err(|e| e.to_string())
}

#[tauri::command]
fn clear_sync_history(state: State<'_, Arc<AppState>>) -> CmdResult<usize> {
    let Ok(email) = state.active_email() else {
        return Ok(0);
    };
    state.db.clear_sync_history(Some(&email)).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_takeout_runs(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<TakeoutRunRecord>> {
    let Ok(email) = state.active_email() else {
        return Ok(Vec::new());
    };
    state.db.list_takeout_runs(Some(&email)).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_takeout_run(state: State<'_, Arc<AppState>>, id: String) -> CmdResult<bool> {
    state.db.delete_takeout_run(&id).map_err(|e| e.to_string())
}

#[tauri::command]
fn clear_takeout_runs(state: State<'_, Arc<AppState>>) -> CmdResult<usize> {
    let Ok(email) = state.active_email() else {
        return Ok(0);
    };
    state.db.clear_takeout_runs(Some(&email)).map_err(|e| e.to_string())
}

#[tauri::command]
async fn import_takeout(
    state: State<'_, Arc<AppState>>,
    source_path: String,
    dry_run: Option<bool>,
) -> CmdResult<TakeoutReport> {
    let email = state.active_email()?;
    let settings = state.settings();
    let mut opts = settings.to_upload_options(Some(email.clone()), None);
    opts.recursive = true;
    opts.delete_from_host = false;
    opts.date_from_filename = true;
    let et = state.exiftool_path();
    let rep = run_smart_takeout_import(
        &state.db,
        state.uploader.as_ref(),
        et.as_deref(),
        &state.paths.takeout_staging_dir,
        &PathBuf::from(source_path),
        &email,
        settings.default_timezone_offset_hours,
        &opts,
        dry_run.unwrap_or(false),
    )
    .await
    .map_err(|e| e.to_string())?;
    state.emit("takeout:done", serde_json::to_value(&rep).unwrap_or(json!({})));
    Ok(rep)
}

#[tauri::command]
async fn scan_all_sync_folders(state: State<'_, Arc<AppState>>) -> CmdResult<UploadQueueSnapshot> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.scan_all_enabled_folders())
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_settings(state: State<'_, Arc<AppState>>) -> CmdResult<AppSettings> {
    Ok(state.settings())
}

struct TrayLabels {
    show: &'static str,
    toggle_sync: &'static str,
    toggle_pause: &'static str,
    scan_folders: &'static str,
    sync_library: &'static str,
    quit: &'static str,
    tooltip: &'static str,
}

fn tray_labels(lang: &str, auto_sync: bool, queue_paused: bool) -> TrayLabels {
    if lang.eq_ignore_ascii_case("vi") {
        TrayLabels {
            show: "Mở ZeroQuota",
            toggle_sync: if auto_sync {
                "✓ Tự động đồng bộ: Bật"
            } else {
                "Tự động đồng bộ: Tắt"
            },
            toggle_pause: if queue_paused {
                "Tiếp tục tải lên"
            } else {
                "Tạm dừng tải lên"
            },
            scan_folders: "Quét thư mục ngay",
            sync_library: "Đồng bộ thư viện ngay",
            quit: "Thoát ZeroQuota",
            tooltip: match (auto_sync, queue_paused) {
                (true, true) => "ZeroQuota — Tự động đồng bộ: Bật (Tạm dừng)",
                (true, false) => "ZeroQuota — Tự động đồng bộ: Bật",
                (false, true) => "ZeroQuota — Tự động đồng bộ: Tắt (Tạm dừng)",
                (false, false) => "ZeroQuota — Tự động đồng bộ: Tắt",
            },
        }
    } else {
        TrayLabels {
            show: "Open ZeroQuota",
            toggle_sync: if auto_sync {
                "✓ Auto-Sync: On"
            } else {
                "Auto-Sync: Off"
            },
            toggle_pause: if queue_paused {
                "Resume Uploads"
            } else {
                "Pause Uploads"
            },
            scan_folders: "Scan Folders Now",
            sync_library: "Sync Library Now",
            quit: "Quit ZeroQuota",
            tooltip: match (auto_sync, queue_paused) {
                (true, true) => "ZeroQuota — Auto-Sync: On (Paused)",
                (true, false) => "ZeroQuota — Auto-Sync: On",
                (false, true) => "ZeroQuota — Auto-Sync: Off (Paused)",
                (false, false) => "ZeroQuota — Auto-Sync: Off",
            },
        }
    }
}

fn build_tray_menu(
    app: &AppHandle,
    lang: &str,
    auto_sync: bool,
    queue_paused: bool,
) -> tauri::Result<(Menu<tauri::Wry>, &'static str)> {
    let labels = tray_labels(lang, auto_sync, queue_paused);
    let show_i = MenuItem::with_id(app, "show", labels.show, true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sync_i = MenuItem::with_id(app, "toggle_sync", labels.toggle_sync, true, None::<&str>)?;
    let pause_i = MenuItem::with_id(app, "toggle_queue_pause", labels.toggle_pause, true, None::<&str>)?;
    let scan_i = MenuItem::with_id(app, "scan_folders_now", labels.scan_folders, true, None::<&str>)?;
    let lib_i = MenuItem::with_id(app, "sync_library_now", labels.sync_library, true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_i = MenuItem::with_id(app, "quit", labels.quit, true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&show_i, &sep1, &sync_i, &pause_i, &scan_i, &lib_i, &sep2, &quit_i],
    )?;
    Ok((menu, labels.tooltip))
}

fn refresh_tray(app: &AppHandle, lang: &str, auto_sync: bool, queue_paused: bool) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        if let Ok((menu, tooltip)) = build_tray_menu(app, lang, auto_sync, queue_paused) {
            let _ = tray.set_menu(Some(menu));
            let _ = tray.set_tooltip(Some(tooltip));
        }
    }
}

#[tauri::command]
async fn set_auto_sync(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> CmdResult<AppSettings> {
    let updated = state.inner().set_auto_sync_enabled(enabled).await?;
    let paused = state.queue_pause.load(Ordering::Relaxed);
    refresh_tray(&app, &updated.language, updated.auto_sync_enabled, paused);
    Ok(updated)
}

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    mut settings: AppSettings,
) -> CmdResult<AppSettings> {
    if settings.web_enabled
        && !web::is_loopback_host(&settings.web_host)
        && settings.web_token.trim().is_empty()
    {
        settings.web_token = uuid::Uuid::new_v4().simple().to_string();
    }
    state.db.save_settings(&settings).map_err(|e| e.to_string())?;
    let paused = state.queue_pause.load(Ordering::Relaxed);
    refresh_tray(&app, &settings.language, settings.auto_sync_enabled, paused);
    let _ = zq_core::autostart::set_auto_start(settings.auto_start_enabled);
    if settings.web_enabled {
        let _ = web::start_web_server(state.inner().clone(), &settings.web_host, settings.web_port).await;
    } else {
        web::stop_web_server(&state).await;
    }
    if settings.auto_sync_enabled {
        let _ = state.inner().start_auto_sync().await;
    } else {
        state.sync_manager.stop().await;
    }
    state.emit(
        "sync:state",
        json!({
            "enabled": settings.auto_sync_enabled,
            "running": state.sync_manager.is_running()
        }),
    );
    let st_prune = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let _ = st_prune.prune_cache_if_needed();
    });
    Ok(settings)
}

#[tauri::command]
fn tools_status(state: State<'_, Arc<AppState>>) -> CmdResult<serde_json::Value> {
    let (et_path, et_ver) = state.cached_exiftool_version();
    let gotohp_path = zq_core::uploader::detect_gotohp_binary();
    Ok(json!({
        "appVersion": zq_core::updater::CURRENT_VERSION,
        "exiftoolPath": et_path.map(|p| p.to_string_lossy().to_string()),
        "exiftoolVersion": et_ver,
        "gotohpPath": gotohp_path.map(|p| p.to_string_lossy().to_string()),
        "syncRunning": state.sync_manager.is_running(),
        "dataDir": state.paths.data_dir.to_string_lossy().to_string(),
    }))
}

#[tauri::command]
fn get_app_version() -> CmdResult<String> {
    Ok(zq_core::updater::CURRENT_VERSION.to_string())
}

#[tauri::command]
async fn check_for_updates(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::updater::UpdateInfo> {
    let settings = state.settings();
    let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
    zq_core::updater::check_github_update(proxy).await
}

#[tauri::command]
async fn download_and_install_update(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    asset_url: String,
    asset_name: String,
) -> CmdResult<serde_json::Value> {
    let settings = state.settings();
    let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
    let st_ev = state.inner().clone();
    let path = match zq_core::updater::download_update_asset(&asset_url, &asset_name, proxy, move |p| {
        st_ev.emit(
            "update:progress",
            serde_json::to_value(&p).unwrap_or(json!({})),
        );
    })
    .await
    {
        Ok(p) => p,
        Err(err) => {
            state.emit(
                "update:progress",
                json!({
                    "stage": "error",
                    "downloadedBytes": 0,
                    "totalBytes": 0,
                    "percent": 0,
                    "filePath": null,
                    "message": err
                }),
            );
            return Err(err);
        }
    };

    state.emit(
        "update:progress",
        json!({
            "stage": "installing",
            "downloadedBytes": 0,
            "totalBytes": 0,
            "percent": 100,
            "filePath": path.to_string_lossy().to_string(),
            "message": null
        }),
    );

    let path_for_launch = path.clone();
    let launch_res = tokio::task::spawn_blocking(move || {
        zq_core::updater::launch_installer(&path_for_launch)
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);

    let should_exit = match launch_res {
        Ok(v) => v,
        Err(err) => {
            state.emit(
                "update:progress",
                json!({
                    "stage": "error",
                    "downloadedBytes": 0,
                    "totalBytes": 0,
                    "percent": 100,
                    "filePath": path.to_string_lossy().to_string(),
                    "message": err
                }),
            );
            return Err(err);
        }
    };
    state.emit(
        "update:progress",
        json!({
            "stage": "ready",
            "downloadedBytes": 0,
            "totalBytes": 0,
            "percent": 100,
            "filePath": path.to_string_lossy().to_string(),
            "message": null
        }),
    );

    if should_exit {
        let app_c = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(800)).await;
            app_c.exit(0);
        });
    }

    Ok(json!({
        "filePath": path.to_string_lossy().to_string(),
        "exiting": should_exit,
    }))
}

fn parse_query_param(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        if k == name {
            Some(v.to_string())
        } else {
            None
        }
    })
}

pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .try_init();

    let state = AppState::init_default().expect("failed initializing ZeroQuota AppState");
    let panic_logs_dir = state.paths.logs_dir.clone();
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic".to_string());
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()));
        let _ = zq_core::diagnostics::append_error_log(
            &panic_logs_dir,
            "rust:panic",
            &msg,
            loc.as_deref(),
            None,
        );
        prev_hook(info);
    }));
    let boot_state = state.clone();
    let thumb_state = state.clone();
    let media_state = state.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            restore_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .register_asynchronous_uri_scheme_protocol("zqthumb", move |_ctx, request, responder| {
            let st = thumb_state.clone();
            let raw_key = request.uri().path().trim_start_matches('/').to_string();
            let query = request.uri().query().unwrap_or("").to_string();

            if raw_key == "__local__" {
                let raw_path = parse_query_param(&query, "path").unwrap_or_default();
                let thumb = parse_query_param(&query, "thumb")
                    .map(|s| s != "0")
                    .unwrap_or(true);
                tauri::async_runtime::spawn(async move {
                    let decoded_path = zq_core::urlencoding_decode(&raw_path);
                    let res = zq_core::state::read_local_media_preview(&decoded_path, thumb).await;
                    let response = match res {
                        Ok((bytes, mime)) => {
                            let (out_bytes, out_mime) = if thumb
                                && mime.starts_with("image/")
                                && bytes.len() > 300 * 1024
                            {
                                let scaled = tokio::task::spawn_blocking(move || {
                                    let img = image::load_from_memory(&bytes).ok()?;
                                    let small = img.thumbnail(160, 160);
                                    let mut buf = Vec::new();
                                    let mut cursor = std::io::Cursor::new(&mut buf);
                                    small
                                        .write_to(&mut cursor, image::ImageFormat::Jpeg)
                                        .ok()?;
                                    Some(buf)
                                })
                                .await
                                .ok()
                                .flatten();
                                match scaled {
                                    Some(buf) => (buf, "image/jpeg".to_string()),
                                    None => (Vec::new(), mime),
                                }
                            } else {
                                (bytes, mime)
                            };
                            if out_bytes.is_empty() {
                                http::Response::builder()
                                    .status(404)
                                    .body(Vec::new())
                                    .unwrap()
                            } else {
                                http::Response::builder()
                                    .status(200)
                                    .header("Content-Type", out_mime)
                                    .header("Cache-Control", "private, max-age=300")
                                    .header("Access-Control-Allow-Origin", "*")
                                    .body(out_bytes)
                                    .unwrap()
                            }
                        }
                        Err(_) => http::Response::builder()
                            .status(404)
                            .body(Vec::new())
                            .unwrap(),
                    };
                    responder.respond(response);
                });
                return;
            }

            let w = parse_query_param(&query, "w")
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(280);
            let h = parse_query_param(&query, "h")
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(280);
            let crop = parse_query_param(&query, "crop")
                .map(|s| s != "0")
                .unwrap_or(true);
            let full = parse_query_param(&query, "full")
                .map(|s| s == "1")
                .unwrap_or(false);

            tauri::async_runtime::spawn(async move {
                let response = match st.fetch_or_cache_thumb(&raw_key, w, h, crop, full).await {
                    Ok((bytes, mime)) => http::Response::builder()
                        .status(200)
                        .header("Content-Type", mime)
                        .header(
                            "Cache-Control",
                            if full {
                                "private, max-age=3600"
                            } else {
                                "public, max-age=604800, immutable"
                            },
                        )
                        .header("Access-Control-Allow-Origin", "*")
                        .body(bytes)
                        .unwrap(),
                    Err(_) => http::Response::builder()
                        .status(404)
                        .body(Vec::new())
                        .unwrap(),
                };
                responder.respond(response);
            });
        })
        .register_asynchronous_uri_scheme_protocol("zqmedia", move |_ctx, request, responder| {
            if request.method() == http::Method::OPTIONS {
                let resp = http::Response::builder()
                    .status(204)
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Access-Control-Allow-Methods", "GET, OPTIONS")
                    .header("Access-Control-Allow-Headers", "Range, Content-Type")
                    .header(
                        "Access-Control-Expose-Headers",
                        "Content-Range, Accept-Ranges, Content-Length",
                    )
                    .body(Vec::new())
                    .unwrap();
                responder.respond(resp);
                return;
            }
            let st = media_state.clone();
            let raw_key = request.uri().path().trim_start_matches('/').to_string();
            let range = request
                .headers()
                .get("range")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());

            tauri::async_runtime::spawn(async move {
                let response = match st.fetch_media_stream(&raw_key, range.as_deref()).await {
                    Ok((status, ct, cr, ar, bytes)) => {
                        let mut b = http::Response::builder()
                            .status(status)
                            .header("Content-Type", ct)
                            .header("Content-Length", bytes.len().to_string())
                            .header("Access-Control-Allow-Origin", "*")
                            .header(
                                "Access-Control-Expose-Headers",
                                "Content-Range, Accept-Ranges, Content-Length",
                            );
                        if let Some(v) = cr {
                            b = b.header("Content-Range", v);
                        }
                        if let Some(v) = ar {
                            b = b.header("Accept-Ranges", v);
                        }
                        b.body(bytes).unwrap()
                    }
                    Err(_) => http::Response::builder()
                        .status(404)
                        .body(Vec::new())
                        .unwrap(),
                };
                responder.respond(response);
            });
        })
        .manage(state)
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        // Stay alive in background system tray; quit only via tray menu -> Quit ZeroQuota
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    WindowEvent::Focused(true) => {
                        if let Some(st) = window.try_state::<Arc<AppState>>() {
                            let st = st.inner().clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = st.smart_resync_library(90_000, true).await;
                            });
                        }
                    }
                    _ => {}
                }
            }
        })
        .setup(move |app| {
            boot_state.set_runtime_handle(tauri::async_runtime::handle().inner().clone());
            let boot_settings = boot_state.settings();
            if let Some(main_win) = app.get_webview_window("main") {
                let bg = if boot_settings.theme.eq_ignore_ascii_case("dark") {
                    tauri::window::Color(9, 9, 11, 255)
                } else {
                    tauri::window::Color(248, 250, 252, 255)
                };
                let _ = main_win.set_background_color(Some(bg));
            }
            let boot_minimized = std::env::args().any(|a| a == "--minimized");
            if !boot_minimized {
                let app_reveal = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
                    if let Some(w) = app_reveal.get_webview_window("main") {
                        if !w.is_visible().unwrap_or(false) {
                            let _ = w.show();
                        }
                    }
                });
            }
            let boot_paused = boot_state.queue_pause.load(Ordering::Relaxed);
            let (menu, tooltip) = build_tray_menu(
                app.handle(),
                &boot_settings.language,
                boot_settings.auto_sync_enabled,
                boot_paused,
            )?;
            let _tray = TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip(tooltip)
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, ev| match ev.id().as_ref() {
                    "show" => restore_main_window(app),
                    "toggle_sync" => {
                        let app_c = app.clone();
                        let st = app.state::<Arc<AppState>>().inner().clone();
                        tauri::async_runtime::spawn(async move {
                            let next = !st.settings().auto_sync_enabled;
                            if let Ok(updated) = st.set_auto_sync_enabled(next).await {
                                let paused = st.queue_pause.load(Ordering::Relaxed);
                                refresh_tray(&app_c, &updated.language, updated.auto_sync_enabled, paused);
                            }
                        });
                    }
                    "toggle_queue_pause" => {
                        let app_c = app.clone();
                        let st = app.state::<Arc<AppState>>().inner().clone();
                        tauri::async_runtime::spawn(async move {
                            let is_paused = st.queue_pause.load(Ordering::Relaxed);
                            if is_paused {
                                let _ = st.resume_queue();
                            } else {
                                let _ = st.pause_queue();
                            }
                            let s = st.settings();
                            refresh_tray(&app_c, &s.language, s.auto_sync_enabled, !is_paused);
                        });
                    }
                    "scan_folders_now" => {
                        let st = app.state::<Arc<AppState>>().inner().clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = st.scan_all_enabled_folders();
                        });
                    }
                    "sync_library_now" => {
                        let st = app.state::<Arc<AppState>>().inner().clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = st.smart_resync_library(0, true).await;
                        });
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } = event
                    {
                        restore_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            // Forward AppState events to Tauri frontend
            let app_handle = app.handle().clone();
            let st_ev_tray = boot_state.clone();
            let mut ev_rx = boot_state.events_tx.subscribe();
            tauri::async_runtime::spawn(async move {
                loop {
                    match ev_rx.recv().await {
                        Ok(ev) => {
                            if ev.kind == "sync:state" || ev.kind == "queue:updated" {
                                let s = st_ev_tray.settings();
                                let paused = st_ev_tray.queue_pause.load(Ordering::Relaxed);
                                refresh_tray(&app_handle, &s.language, s.auto_sync_enabled, paused);
                            }
                            let _ = app_handle.emit(&ev.kind, &ev.payload);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });

            // Boot silently in system tray if launched by OS auto-start with --minimized
            if std::env::args().any(|a| a == "--minimized") {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }

            let settings = boot_state.settings();
            let st_sync = boot_state.clone();
            let app_bg = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let _ = st_sync.purge_corrupt_thumb_cache();
                if settings.auto_sync_enabled {
                    let _ = st_sync.start_auto_sync().await;
                }
                if settings.web_enabled {
                    let _ = web::start_web_server(st_sync.clone(), &settings.web_host, settings.web_port).await;
                }
                let st_prune = st_sync.clone();
                tokio::task::spawn_blocking(move || {
                    let _ = st_prune.prune_cache_if_needed();
                });
                // Initial smart metadata resync after a short settle delay (foreground or --minimized tray boot)
                let initial_online = st_sync.check_connectivity().await;
                if initial_online {
                    let st_boot = st_sync.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
                        let _ = st_boot.smart_resync_library(0, true).await;
                    });
                }
                // Background connectivity watchdog, crash-recovery auto-resume & adaptive smart resync
                loop {
                    let online = st_sync.check_connectivity().await;
                    if online {
                        let is_visible = app_bg
                            .get_webview_window("main")
                            .and_then(|w| w.is_visible().ok())
                            .unwrap_or(false);
                        let interval_ms = if is_visible { 180_000 } else { 600_000 };
                        let st_tick = st_sync.clone();
                        tokio::spawn(async move {
                            let _ = st_tick.smart_resync_library(interval_ms, false).await;
                        });
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(12)).await;
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            show_main_window,
            open_mobile_login,
            open_trash_window,
            open_locked_folder_window,
            open_reauth_window,
            list_trash_items,
            restore_trash_items,
            delete_trash_permanently,
            empty_trash,
            list_locked_folder_items,
            move_to_locked_folder,
            remove_from_locked_folder,
            list_accounts,
            check_account_health,
            add_account_manual,
            set_active_account,
            remove_account,
            export_accounts_json,
            export_accounts_to_file,
            import_accounts_json,
            import_accounts_from_file,
            get_network_status,
            get_quota,
            get_quota_details,
            get_photo_details,
            get_cache_stats,
            get_thumb_cache_stats,
            clear_cache,
            clear_thumb_cache,
            set_cache_dir,
            open_cache_dir,
            query_photos,
            sync_library,
            trash_photos,
            set_photo_timestamp,
            set_photo_favorite,
            set_photo_archive,
            set_photo_description,
            create_album,
            delete_album,
            remove_from_album,
            download_photo_original,
            copy_image_to_clipboard,
            add_to_album,
            list_albums,
            report_client_error,
            open_external_url,
            reveal_log_file,
            upload_paths,
            enqueue_uploads,
            get_upload_queue,
            pause_upload_queue,
            resume_upload_queue,
            stop_upload_queue,
            clear_upload_queue,
            list_reclaim_jobs,
            delete_reclaim_job,
            clear_reclaim_jobs,
            list_reclaim_items,
            get_reclaim_staging_stats,
            cleanup_reclaim_staging,
            start_reclaim,
            pause_reclaim,
            stop_reclaim,
            resume_reclaim,
            finalize_reclaim,
            list_sync_folders,
            add_sync_folder,
            toggle_sync_folder,
            remove_sync_folder,
            scan_sync_folder,
            scan_all_sync_folders,
            set_auto_sync,
            list_sync_history,
            delete_sync_history_entry,
            clear_sync_history,
            list_takeout_runs,
            delete_takeout_run,
            clear_takeout_runs,
            import_takeout,
            get_settings,
            save_settings,
            tools_status,
            get_app_version,
            check_for_updates,
            download_and_install_update,
        ])
        .run(tauri::generate_context!())
        .expect("error running ZeroQuota Tauri application");
}
