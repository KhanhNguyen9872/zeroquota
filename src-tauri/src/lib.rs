mod auth_webview;

use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, State,
};
use zq_core::config::AppSettings;
use zq_core::db::{
    AccountRecord, AlbumRecord, PhotoFilter, PhotoQueryResult, ReclaimItemRecord, ReclaimJobRecord,
    SyncFolderRecord, SyncHistoryRecord, TakeoutRunRecord,
};
use zq_core::dedup::{find_duplicates_in_db, DuplicateGroup};
use zq_core::keyring_store::StoredWebSession;
use zq_core::reclaimer::{self, LiveReclaimCloudClient};
use zq_core::rpc::{client::sync_library_to_db, GooglePhotosRpcClient};
use zq_core::sync_engine::scan_folder_now;
use zq_core::takeout::{run_smart_takeout_import, TakeoutReport};
use zq_core::uploader::{UploadOptions, UploadSummary};
use zq_core::web;
use zq_core::AppState;

type CmdResult<T> = Result<T, String>;

#[tauri::command]
async fn open_mobile_login(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    web_only: Option<bool>,
) -> CmdResult<()> {
    auth_webview::open_mobile_login_window(app, state.inner().clone(), web_only.unwrap_or(false))
        .await
}

#[tauri::command]
async fn open_trash_window(app: AppHandle) -> CmdResult<()> {
    auth_webview::open_trash_window(app).await
}

#[tauri::command]
fn list_accounts(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<AccountRecord>> {
    state.db.list_accounts().map_err(|e| e.to_string())
}

#[tauri::command]
async fn add_account_manual(
    app: AppHandle,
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
                    },
                )
                .map_err(|e| e.to_string())?;
            has_web = Some(true);
        }
    }

    if email.is_empty() {
        return Err("Provide oauth_token or web cookies".into());
    }
    if has_mobile == Some(true) && has_web.is_none() {
        if state.link_web_session_from_mobile(&email).await.is_ok() {
            has_web = Some(true);
        }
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
    let _ = app.emit("auth:complete", payload.clone());
    Ok(payload)
}

#[tauri::command]
async fn set_active_account(state: State<'_, Arc<AppState>>, email: String) -> CmdResult<()> {
    let _ = state.uploader.creds_set(&email).await;
    state.db.set_active_account(&email).map_err(|e| e.to_string())
}

#[tauri::command]
async fn remove_account(state: State<'_, Arc<AppState>>, email: String) -> CmdResult<()> {
    let _ = state.uploader.creds_remove(&email).await;
    let _ = state.secrets.delete_web_session(&email);
    state.db.remove_account(&email).map_err(|e| e.to_string())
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
fn query_photos(state: State<'_, Arc<AppState>>, mut filter: PhotoFilter) -> CmdResult<PhotoQueryResult> {
    if filter.account_email.is_none() {
        filter.account_email = state.active_email().ok();
    }
    state.db.query_photos(&filter).map_err(|e| e.to_string())
}

#[tauri::command]
async fn sync_library(app: AppHandle, state: State<'_, Arc<AppState>>) -> CmdResult<serde_json::Value> {
    let email = state.active_email()?;
    let rpc = state.rpc_client_for(&email)?;
    let (items, albums, quota) = sync_library_to_db(&state.db, &rpc, &email, 40)
        .await
        .map_err(|e| e.to_string())?;
    let payload = json!({ "items": items, "albums": albums, "quota": quota });
    let _ = app.emit("library:synced", payload.clone());
    Ok(payload)
}

#[tauri::command]
async fn trash_photos(
    state: State<'_, Arc<AppState>>,
    dedup_keys: Vec<String>,
    media_keys: Option<Vec<String>>,
) -> CmdResult<usize> {
    let email = state.active_email()?;
    let rpc = state.rpc_client_for(&email)?;
    rpc.move_items_to_trash(&dedup_keys)
        .await
        .map_err(|e| e.to_string())?;
    if let Some(mks) = media_keys {
        let _ = state.db.delete_media_by_keys(&mks);
    }
    Ok(dedup_keys.len())
}

#[tauri::command]
async fn set_photo_timestamp(
    state: State<'_, Arc<AppState>>,
    dedup_key: String,
    timestamp_sec: i64,
    timezone_sec: i64,
) -> CmdResult<()> {
    let email = state.active_email()?;
    let rpc = state.rpc_client_for(&email)?;
    rpc.set_items_timestamp(&[(dedup_key, timestamp_sec, timezone_sec)])
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn add_to_album(
    state: State<'_, Arc<AppState>>,
    media_keys: Vec<String>,
    album_key: Option<String>,
    album_name: Option<String>,
) -> CmdResult<String> {
    let email = state.active_email()?;
    let rpc = state.rpc_client_for(&email)?;
    let target = match (album_key, album_name) {
        (Some(k), _) if !k.is_empty() => k,
        (_, Some(n)) if !n.is_empty() => rpc.create_album(&n).await.map_err(|e| e.to_string())?,
        _ => return Err("Provide albumKey or albumName".into()),
    };
    rpc.add_items_to_album(&media_keys, &target)
        .await
        .map_err(|e| e.to_string())?;
    Ok(target)
}

#[tauri::command]
fn list_albums(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<AlbumRecord>> {
    let email = state.active_email().ok();
    state.db.list_albums(email.as_deref()).map_err(|e| e.to_string())
}

#[tauri::command]
async fn upload_paths(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    paths: Vec<String>,
    album: Option<String>,
    date_from_filename: Option<bool>,
) -> CmdResult<UploadSummary> {
    let settings = state.settings();
    let opts = UploadOptions {
        account: state.active_email().ok(),
        proxy: (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url),
        use_quota: settings.use_quota,
        saver: settings.storage_saver,
        recursive: true,
        threads: settings.upload_threads,
        force: false,
        delete_from_host: false,
        date_from_filename: date_from_filename.unwrap_or(true),
        album,
    };
    let pb: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let summary = state
        .uploader
        .upload_paths(&pb, &opts)
        .await
        .map_err(|e| e.to_string())?;
    let _ = app.emit("upload:done", &summary);
    Ok(summary)
}

#[tauri::command]
fn list_reclaim_jobs(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<ReclaimJobRecord>> {
    state.db.list_reclaim_jobs().map_err(|e| e.to_string())
}

#[tauri::command]
fn list_reclaim_items(state: State<'_, Arc<AppState>>, job_id: String) -> CmdResult<Vec<ReclaimItemRecord>> {
    state.db.list_reclaim_items(&job_id).map_err(|e| e.to_string())
}

#[tauri::command]
async fn start_reclaim(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    media_keys: Option<Vec<String>>,
) -> CmdResult<ReclaimJobRecord> {
    let email = state.active_email()?;
    let rpc = state.rpc_client_for(&email)?;
    let job = reclaimer::create_job_from_space_consuming(&state.db, &email, media_keys.as_deref())
        .map_err(|e| e.to_string())?;
    state.reclaim_pause.store(false, Ordering::Relaxed);
    let st = state.inner().clone();
    let jid = job.id.clone();
    tokio::spawn(async move {
        let cloud = LiveReclaimCloudClient::new(rpc);
        let et = st.exiftool_path();
        let tz = st.settings().default_timezone_offset_hours;
        let _ = reclaimer::run_reclaim_stage_to_trash(
            &st.db,
            &cloud,
            et.as_deref(),
            &st.paths.reclaim_staging_dir,
            &jid,
            st.reclaim_pause.clone(),
            tz,
        )
        .await;
        let _ = app.emit("reclaim:updated", json!({ "jobId": jid }));
    });
    Ok(job)
}

#[tauri::command]
fn pause_reclaim(state: State<'_, Arc<AppState>>) {
    state.reclaim_pause.store(true, Ordering::Relaxed);
}

#[tauri::command]
async fn resume_reclaim(app: AppHandle, state: State<'_, Arc<AppState>>, job_id: String) -> CmdResult<()> {
    let email = state.active_email()?;
    let rpc = state.rpc_client_for(&email)?;
    state.reclaim_pause.store(false, Ordering::Relaxed);
    let st = state.inner().clone();
    tokio::spawn(async move {
        let cloud = LiveReclaimCloudClient::new(rpc);
        let et = st.exiftool_path();
        let tz = st.settings().default_timezone_offset_hours;
        let _ = reclaimer::run_reclaim_stage_to_trash(
            &st.db,
            &cloud,
            et.as_deref(),
            &st.paths.reclaim_staging_dir,
            &job_id,
            st.reclaim_pause.clone(),
            tz,
        )
        .await;
        let _ = app.emit("reclaim:updated", json!({ "jobId": job_id }));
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
    let rpc = state.rpc_client_for(&email)?;
    let cloud = LiveReclaimCloudClient::new(rpc);
    let settings = state.settings();
    let opts = UploadOptions {
        account: Some(email),
        proxy: (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url),
        use_quota: false,
        saver: false,
        recursive: false,
        threads: settings.upload_threads,
        force: false,
        delete_from_host: false,
        date_from_filename: true,
        album: None,
    };
    reclaimer::run_reclaim_finalize(
        &state.db,
        &cloud,
        state.uploader.as_ref(),
        &job_id,
        skip_trash_check.unwrap_or(false),
        &opts,
    )
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn list_sync_folders(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<SyncFolderRecord>> {
    state.db.list_sync_folders().map_err(|e| e.to_string())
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
async fn scan_sync_folder(state: State<'_, Arc<AppState>>, id: String) -> CmdResult<serde_json::Value> {
    let folders = state.db.list_sync_folders().map_err(|e| e.to_string())?;
    let folder = folders
        .into_iter()
        .find(|f| f.id == id)
        .ok_or_else(|| "Folder not found".to_string())?;
    let (up, sk, fa) = scan_folder_now(&state.db, state.uploader.as_ref(), &folder, &state.sync_tx).await;
    Ok(json!({ "uploaded": up, "skipped": sk, "failed": fa }))
}

#[tauri::command]
fn list_sync_history(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<SyncHistoryRecord>> {
    state.db.list_sync_history(100).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_takeout_runs(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<TakeoutRunRecord>> {
    state.db.list_takeout_runs().map_err(|e| e.to_string())
}

#[tauri::command]
async fn import_takeout(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    source_path: String,
    dry_run: Option<bool>,
) -> CmdResult<TakeoutReport> {
    let email = state.active_email()?;
    let settings = state.settings();
    let opts = UploadOptions {
        account: Some(email.clone()),
        proxy: (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url),
        use_quota: settings.use_quota,
        saver: settings.storage_saver,
        recursive: true,
        threads: settings.upload_threads,
        force: false,
        delete_from_host: false,
        date_from_filename: true,
        album: None,
    };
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
    let _ = app.emit("takeout:done", &rep);
    Ok(rep)
}

#[tauri::command]
fn find_duplicates(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<DuplicateGroup>> {
    find_duplicates_in_db(&state.db, 5).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_settings(state: State<'_, Arc<AppState>>) -> CmdResult<AppSettings> {
    Ok(state.settings())
}

#[tauri::command]
async fn save_settings(state: State<'_, Arc<AppState>>, settings: AppSettings) -> CmdResult<AppSettings> {
    state.db.save_settings(&settings).map_err(|e| e.to_string())?;
    if settings.web_enabled {
        let _ = web::start_web_server(state.inner().clone(), &settings.web_host, settings.web_port).await;
    } else {
        web::stop_web_server(&state).await;
    }
    if settings.auto_sync_enabled {
        let _ = state
            .sync_manager
            .start(state.db.clone(), state.uploader.clone(), state.sync_tx.clone())
            .await;
    } else {
        state.sync_manager.stop().await;
    }
    Ok(settings)
}

#[tauri::command]
fn tools_status(state: State<'_, Arc<AppState>>) -> CmdResult<serde_json::Value> {
    let (et_path, et_ver) = state.cached_exiftool_version();
    let gotohp_path = zq_core::uploader::detect_gotohp_binary();
    Ok(json!({
        "exiftoolPath": et_path.map(|p| p.to_string_lossy().to_string()),
        "exiftoolVersion": et_ver,
        "gotohpPath": gotohp_path.map(|p| p.to_string_lossy().to_string()),
        "syncRunning": state.sync_manager.is_running(),
        "dataDir": state.paths.data_dir.to_string_lossy().to_string(),
    }))
}

pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .try_init();

    let state = AppState::init_default().expect("failed initializing ZeroQuota AppState");
    let boot_state = state.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .manage(state)
        .setup(move |app| {
            let show_i = MenuItem::with_id(app, "show", "Show ZeroQuota", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;
            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .on_menu_event(|app, ev| match ev.id().as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            let settings = boot_state.settings();
            let st_sync = boot_state.clone();
            tauri::async_runtime::spawn(async move {
                if settings.auto_sync_enabled {
                    let _ = st_sync
                        .sync_manager
                        .start(st_sync.db.clone(), st_sync.uploader.clone(), st_sync.sync_tx.clone())
                        .await;
                }
                if settings.web_enabled {
                    let _ = web::start_web_server(st_sync, &settings.web_host, settings.web_port).await;
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_mobile_login,
            open_trash_window,
            list_accounts,
            add_account_manual,
            set_active_account,
            remove_account,
            get_quota,
            query_photos,
            sync_library,
            trash_photos,
            set_photo_timestamp,
            add_to_album,
            list_albums,
            upload_paths,
            list_reclaim_jobs,
            list_reclaim_items,
            start_reclaim,
            pause_reclaim,
            resume_reclaim,
            finalize_reclaim,
            list_sync_folders,
            add_sync_folder,
            toggle_sync_folder,
            remove_sync_folder,
            scan_sync_folder,
            list_sync_history,
            list_takeout_runs,
            import_takeout,
            find_duplicates,
            get_settings,
            save_settings,
            tools_status,
        ])
        .run(tauri::generate_context!())
        .expect("error running ZeroQuota Tauri application");
}
