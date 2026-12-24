mod auth_webview;

use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_notification::NotificationExt;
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
use zq_core::takeout::{
    run_smart_takeout_import_with_progress, TakeoutProgressCallback, TakeoutReport,
};
use zq_core::uploader::UploadSummary;
use zq_core::web;
use zq_core::AppState;

type CmdResult<T> = Result<T, String>;

static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);
static BOOT_MINIMIZED_SUPPRESS_SHOW: AtomicBool = AtomicBool::new(false);
static PENDING_SECOND_INSTANCE_NOTICE: AtomicBool = AtomicBool::new(false);

fn harden_main_webview(win: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
        use windows_core::Interface;
        let _ = win.with_webview(|platform_wv| unsafe {
            if let Ok(core) = platform_wv.controller().CoreWebView2() {
                if let Ok(settings) = core.Settings() {
                    let _ = settings.SetAreDevToolsEnabled(false);
                    let _ = settings.SetAreDefaultContextMenusEnabled(false);
                    if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() {
                        let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false);
                    }
                }
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = win;
    }
}

fn ensure_main_window_on_main_thread(app: &AppHandle) -> bool {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        // Briefly toggle always-on-top so Windows reliably brings the window in front of other apps
        let _ = w.set_always_on_top(true);
        let _ = w.set_always_on_top(false);
        let _ = w.set_focus();
        return true;
    }
    let Some(cfg) = app.config().app.windows.first().cloned() else {
        return false;
    };
    let is_dark = app
        .try_state::<Arc<AppState>>()
        .map(|st| st.settings().theme.eq_ignore_ascii_case("dark"))
        .unwrap_or(false);
    let bg = if is_dark {
        tauri::window::Color(9, 9, 11, 255)
    } else {
        tauri::window::Color(248, 250, 252, 255)
    };
    if let Ok(builder) = tauri::WebviewWindowBuilder::from_config(app, &cfg) {
        if let Ok(win) = builder.background_color(bg).build() {
            harden_main_webview(&win);
            let _ = win.set_focus();
            let app_reveal = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
                if let Some(w) = app_reveal.get_webview_window("main") {
                    if !w.is_visible().unwrap_or(false) {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            });
        }
    }
    false
}

fn restore_main_window_with_notice(app: &AppHandle, notify_second_instance: bool) {
    BOOT_MINIMIZED_SUPPRESS_SHOW.store(false, Ordering::SeqCst);
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let existed = ensure_main_window_on_main_thread(&app_handle);
        if notify_second_instance {
            if existed {
                let _ = app_handle.emit("app:second_instance", json!({ "restoredFromTray": false }));
            } else {
                PENDING_SECOND_INSTANCE_NOTICE.store(true, Ordering::SeqCst);
            }
        }
    });
    if let Some(st) = app.try_state::<Arc<AppState>>() {
        let st = st.inner().clone();
        tauri::async_runtime::spawn(async move {
            let _ = st.smart_resync_library(90_000, true).await;
        });
    }
}

fn restore_main_window(app: &AppHandle) {
    restore_main_window_with_notice(app, false);
}

fn format_bytes_short(bytes: i64) -> String {
    let b = bytes.max(0) as f64;
    if b >= 1024.0 * 1024.0 * 1024.0 {
        format!("{:.2} GB", b / (1024.0 * 1024.0 * 1024.0))
    } else if b >= 1024.0 * 1024.0 {
        format!("{:.1} MB", b / (1024.0 * 1024.0))
    } else if b >= 1024.0 {
        format!("{:.1} KB", b / 1024.0)
    } else {
        format!("{} B", bytes.max(0))
    }
}

fn send_os_notification(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

fn maybe_dispatch_os_notification(
    app: &AppHandle,
    state: &Arc<AppState>,
    kind: &str,
    payload: &serde_json::Value,
    dedup_map: &mut std::collections::HashMap<String, std::time::Instant>,
) {
    let settings = state.settings();
    if !settings.os_notifications_enabled {
        return;
    }
    let is_vi = settings.language.eq_ignore_ascii_case("vi");
    let now = std::time::Instant::now();
    // Prune old dedup entries
    dedup_map.retain(|_, ts| now.duration_since(*ts).as_secs() < 600);

    let mut emit_once = |dedup_key: String, min_cooldown_secs: u64, title: String, body: String| {
        if let Some(prev) = dedup_map.get(&dedup_key) {
            if now.duration_since(*prev).as_secs() < min_cooldown_secs {
                return;
            }
        }
        dedup_map.insert(dedup_key, now);
        send_os_notification(app, &title, &body);
    };

    match kind {
        "reclaim:progress" => {
            // Only notify on job-level transitions (itemId == null)
            if payload.get("itemId").is_some_and(|v| !v.is_null()) {
                return;
            }
            let job_id = payload.get("jobId").and_then(|v| v.as_str()).unwrap_or("");
            let status = payload.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let completed = payload.get("completed").and_then(|v| v.as_i64()).unwrap_or(0);
            let failed = payload.get("failed").and_then(|v| v.as_i64()).unwrap_or(0);
            let total = payload.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
            let msg = payload.get("message").and_then(|v| v.as_str()).unwrap_or("");

            match status {
                "done" => {
                    let (title, body) = if is_vi {
                        (
                            "ZeroQuota — Thu hồi dung lượng hoàn tất".to_string(),
                            format!("Đã hoàn tất {completed}/{total} tệp thành công."),
                        )
                    } else {
                        (
                            "ZeroQuota — Quota Reclaimer Finished".to_string(),
                            format!("Successfully reclaimed {completed}/{total} item(s)."),
                        )
                    };
                    emit_once(format!("reclaim:{job_id}:done"), 30, title, body);
                }
                "completed_with_errors" => {
                    let (title, body) = if is_vi {
                        (
                            "ZeroQuota — Thu hồi xong (có lỗi)".to_string(),
                            format!("Hoàn tất {completed} tệp, lỗi {failed} tệp (tổng {total})."),
                        )
                    } else {
                        (
                            "ZeroQuota — Reclaim Finished With Errors".to_string(),
                            format!("Completed {completed}, failed {failed} (total {total})."),
                        )
                    };
                    emit_once(format!("reclaim:{job_id}:cwe"), 30, title, body);
                }
                "failed" => {
                    let (title, body) = if is_vi {
                        (
                            "ZeroQuota — Thu hồi dung lượng gặp lỗi".to_string(),
                            if failed > 0 {
                                format!("Có {failed}/{total} tệp lỗi. Mở ứng dụng để xem chi tiết.")
                            } else {
                                "Tiến trình thu hồi gặp lỗi. Mở ứng dụng để xem chi tiết.".to_string()
                            },
                        )
                    } else {
                        (
                            "ZeroQuota — Quota Reclaimer Failed".to_string(),
                            if !msg.is_empty() {
                                msg.to_string()
                            } else {
                                format!("{failed} item(s) failed. Open ZeroQuota for details.")
                            },
                        )
                    };
                    emit_once(format!("reclaim:{job_id}:failed"), 30, title, body);
                }
                "await_trash_purge" => {
                    let (title, body) = if is_vi {
                        (
                            "ZeroQuota — Cần dọn Thùng rác".to_string(),
                            format!("Đã sao lưu & chuyển {total} tệp vào Thùng rác. Hãy dọn Thùng rác để tiếp tục tải lên lại."),
                        )
                    } else {
                        (
                            "ZeroQuota — Action Needed".to_string(),
                            format!("{total} item(s) moved to Trash. Empty Trash to continue re-uploading."),
                        )
                    };
                    emit_once(format!("reclaim:{job_id}:trash"), 60, title, body);
                }
                "paused_offline" => {
                    let (title, body) = if is_vi {
                        (
                            "ZeroQuota — Tạm dừng (mất kết nối)".to_string(),
                            "Tiến trình thu hồi đã tạm dừng an toàn và sẽ tự chạy tiếp khi có mạng.".to_string(),
                        )
                    } else {
                        (
                            "ZeroQuota — Paused (Offline)".to_string(),
                            "Reclaim job safely paused due to network loss and will resume when online.".to_string(),
                        )
                    };
                    emit_once(format!("reclaim:{job_id}:offline"), 60, title, body);
                }
                _ => {}
            }
        }
        "upload:done" => {
            let q = payload.get("queue").unwrap_or(payload);
            let completed = q.get("completed").and_then(|v| v.as_u64()).unwrap_or(0);
            let failed = q.get("failed").and_then(|v| v.as_u64()).unwrap_or(0);
            if completed == 0 && failed == 0 {
                return;
            }
            let (title, body) = if failed > 0 {
                if is_vi {
                    (
                        "ZeroQuota — Tải lên xong (có lỗi)".to_string(),
                        format!("Tải lên thành công {completed} tệp, thất bại {failed} tệp."),
                    )
                } else {
                    (
                        "ZeroQuota — Uploads Finished With Errors".to_string(),
                        format!("Uploaded {completed} file(s), {failed} failed."),
                    )
                }
            } else if is_vi {
                (
                    "ZeroQuota — Tải lên hoàn tất".to_string(),
                    format!("Đã tải lên thành công {completed} tệp."),
                )
            } else {
                (
                    "ZeroQuota — Uploads Completed".to_string(),
                    format!("Successfully uploaded {completed} file(s)."),
                )
            };
            emit_once(format!("upload:done:{completed}:{failed}"), 10, title, body);
        }
        "locked:probe_done" => {
            let found = payload
                .get("spaceConsumingCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let bytes = payload
                .get("spaceConsumingBytes")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let checked = payload.get("checked").and_then(|v| v.as_u64()).unwrap_or(0);
            let (title, body) = if is_vi {
                (
                    "ZeroQuota — Quét quota Thư mục khóa xong".to_string(),
                    if found > 0 {
                        format!(
                            "Đã quét {checked} tệp: phát hiện {found} tệp tốn dung lượng ({}).",
                            format_bytes_short(bytes)
                        )
                    } else {
                        format!("Đã quét {checked} tệp: tất cả đều không tốn dung lượng.")
                    },
                )
            } else {
                (
                    "ZeroQuota — Locked Folder Quota Scan Done".to_string(),
                    if found > 0 {
                        format!(
                            "Scanned {checked} item(s): found {found} using storage ({}).",
                            format_bytes_short(bytes)
                        )
                    } else {
                        format!("Scanned {checked} item(s): all items are zero-quota.")
                    },
                )
            };
            emit_once(format!("locked:probe_done:{checked}:{found}"), 15, title, body);
        }
        "auth:required" => {
            let email = payload.get("email").and_then(|v| v.as_str()).unwrap_or("");
            let (title, body) = if is_vi {
                (
                    "ZeroQuota — Cần xác minh tài khoản".to_string(),
                    format!("Phiên đăng nhập cho {email} đã hết hạn hoặc cần xác minh lại."),
                )
            } else {
                (
                    "ZeroQuota — Account Attention Needed".to_string(),
                    format!("Session for {email} expired or needs re-verification."),
                )
            };
            emit_once(format!("auth:required:{email}"), 300, title, body);
        }
        _ => {}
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
    if BOOT_MINIMIZED_SUPPRESS_SHOW.load(Ordering::SeqCst) {
        return;
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
    if PENDING_SECOND_INSTANCE_NOTICE.swap(false, Ordering::SeqCst) {
        let _ = app.emit("app:second_instance", json!({ "restoredFromTray": true }));
    }
}

#[tauri::command]
fn send_test_notification(app: AppHandle, state: State<'_, Arc<AppState>>) -> CmdResult<()> {
    let settings = state.settings();
    let is_vi = settings.language.eq_ignore_ascii_case("vi");
    let (title, body) = if is_vi {
        (
            "ZeroQuota — Thông báo hệ thống đang bật",
            "Bạn sẽ nhận thông báo khi tiến trình thu hồi dung lượng, tải lên hoặc quét hoàn tất hay gặp lỗi.",
        )
    } else {
        (
            "ZeroQuota — System Notifications Enabled",
            "You will be notified when reclaim jobs, uploads, or scans finish or encounter an error.",
        )
    };
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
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
    state.list_trash_page_enriched(page_id).await
}

#[tauri::command]
async fn get_trash_cache(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::state::TrashCacheSnapshot> {
    state.get_trash_cache().await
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
async fn restore_all_trash(state: State<'_, Arc<AppState>>) -> CmdResult<usize> {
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
            async move { rpc.restore_from_trash(&dks).await }
        })
        .await?;
    state.update_sidebar_trash_badge(&email, 0, false).await;
    Ok(total)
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
    state.update_sidebar_trash_badge(&email, 0, false).await;
    Ok(total)
}

#[tauri::command]
async fn get_sidebar_badges(
    state: State<'_, Arc<AppState>>,
    probe_remote: Option<bool>,
) -> CmdResult<zq_core::state::SidebarBadgeCounts> {
    state.get_sidebar_badges(probe_remote.unwrap_or(false)).await
}

#[tauri::command]
async fn list_locked_folder_items(
    state: State<'_, Arc<AppState>>,
    page_id: Option<String>,
) -> CmdResult<zq_core::rpc::types::LockedFolderPage> {
    state.list_locked_folder_page_enriched(page_id).await
}

#[tauri::command]
fn get_locked_folder_access_status(
    state: State<'_, Arc<AppState>>,
) -> zq_core::state::LockedFolderAccessStatus {
    state.locked_folder_access_status()
}

#[tauri::command]
async fn unlock_locked_folder(
    state: State<'_, Arc<AppState>>,
    password: String,
) -> CmdResult<zq_core::state::LockedFolderAccessStatus> {
    state.unlock_locked_folder(&password, false).await
}

#[tauri::command]
fn lock_locked_folder(state: State<'_, Arc<AppState>>) -> zq_core::state::LockedFolderAccessStatus {
    state.lock_locked_folder();
    state.locked_folder_access_status()
}

#[tauri::command]
fn set_locked_folder_presence(
    state: State<'_, Arc<AppState>>,
    away: bool,
) -> zq_core::state::LockedFolderAccessStatus {
    state.set_locked_folder_presence(away)
}

#[tauri::command]
async fn get_locked_folder_cache(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::state::LockedFolderCacheSnapshot> {
    state.get_locked_folder_cache().await
}

#[tauri::command]
async fn sync_locked_folder(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::state::LockedFolderCacheSnapshot> {
    state.sync_locked_folder_full().await
}

#[tauri::command]
async fn probe_locked_folder_quota(
    state: State<'_, Arc<AppState>>,
    rescan_all: Option<bool>,
    media_keys: Option<Vec<String>>,
) -> CmdResult<zq_core::state::LockedQuotaProbeResult> {
    state
        .probe_locked_folder_quota(rescan_all.unwrap_or(false), media_keys)
        .await
}

#[tauri::command]
async fn stop_locked_folder_quota_probe(state: State<'_, Arc<AppState>>) -> CmdResult<()> {
    state.stop_locked_folder_quota_probe();
    Ok(())
}

#[tauri::command]
async fn smart_reclaim_locked_folder(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::db::ReclaimJobRecord> {
    state.inner().smart_reclaim_locked_folder().await
}

#[tauri::command]
async fn get_pending_relock_count(state: State<'_, Arc<AppState>>) -> CmdResult<usize> {
    state.get_pending_relock_count()
}

#[tauri::command]
async fn recover_pending_relock(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::state::PendingRelockResult> {
    state.recover_pending_relock().await
}

#[tauri::command]
async fn move_to_locked_folder(
    state: State<'_, Arc<AppState>>,
    dedup_keys: Vec<String>,
    media_keys: Option<Vec<String>>,
) -> CmdResult<usize> {
    state
        .move_to_locked_folder_with_progress(dedup_keys, media_keys)
        .await
}

#[tauri::command]
async fn remove_from_locked_folder(
    state: State<'_, Arc<AppState>>,
    dedup_keys: Vec<String>,
) -> CmdResult<usize> {
    let count = state
        .remove_from_locked_folder_with_progress(dedup_keys)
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
    state.lock_locked_folder();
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
    let _ = state.flush_db_if_dirty(true);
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
    email: Option<String>,
) -> CmdResult<QuotaDetails> {
    state
        .get_quota_details_for(email.as_deref(), refresh.unwrap_or(false))
        .await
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
    account_email: Option<String>,
) -> CmdResult<serde_json::Value> {
    let (files, bytes, stats) = state
        .clear_cache(scope.as_deref(), account_email.as_deref())
        .await?;
    Ok(json!({ "files": files, "bytes": bytes, "stats": stats }))
}

#[tauri::command]
async fn clear_thumb_cache(state: State<'_, Arc<AppState>>) -> CmdResult<serde_json::Value> {
    let (files, bytes, stats) = state.clear_cache(None, None).await?;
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
    state.invalidate_locked_folder_cache(&email);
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
async fn share_media(
    state: State<'_, Arc<AppState>>,
    media_key: Option<String>,
    local_path: Option<String>,
    filename: Option<String>,
    provider: Option<String>,
    expiry: Option<String>,
    job_id: Option<String>,
) -> CmdResult<zq_core::share::ShareUploadResult> {
    state
        .inner()
        .share_media(
            media_key.as_deref(),
            local_path.as_deref(),
            filename.as_deref(),
            provider.as_deref().unwrap_or("litterbox"),
            expiry.as_deref().unwrap_or(""),
            job_id.as_deref(),
        )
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
    lock_after_upload: Option<bool>,
) -> CmdResult<UploadQueueSnapshot> {
    let email = state.active_email()?;
    let pb: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let st = state.inner().clone();
    let lock = lock_after_upload.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        st.enqueue_upload_paths_to(pb, album, "manual", None, Some(email), lock)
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
fn rename_reclaim_job(
    state: State<'_, Arc<AppState>>,
    job_id: String,
    name: String,
) -> CmdResult<ReclaimJobRecord> {
    let job = state
        .db
        .rename_reclaim_job(&job_id, &name)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Reclaim job not found".to_string())?;
    state.emit("reclaim:updated", json!({ "jobId": job.id, "name": job.name }));
    Ok(job)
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
    state.inner().spawn_reclaim_job(job.id.clone(), false, false)?;
    Ok(job)
}

#[tauri::command]
async fn start_locked_reclaim(
    state: State<'_, Arc<AppState>>,
    media_keys: Option<Vec<String>>,
    force_all: Option<bool>,
) -> CmdResult<ReclaimJobRecord> {
    state
        .inner()
        .start_locked_folder_reclaim(media_keys, force_all.unwrap_or(false))
        .await
}

#[tauri::command]
fn pause_reclaim(state: State<'_, Arc<AppState>>) {
    state.inner().interrupt_reclaim_pause();
}

#[tauri::command]
fn stop_reclaim(state: State<'_, Arc<AppState>>) {
    state.inner().interrupt_reclaim_stop();
}

#[tauri::command]
async fn resume_reclaim(state: State<'_, Arc<AppState>>, job_id: String) -> CmdResult<()> {
    state.inner().spawn_reclaim_job(job_id, false, false)?;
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
    let Some(_run_guard) = state.inner().try_acquire_reclaim_job(&job_id)? else {
        return state
            .db
            .get_reclaim_job(&job_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("job not found: {job_id}"));
    };
    if let Ok(Some(existing)) = state.db.get_reclaim_job(&job_id) {
        if existing.status == "cancelled" {
            return Err("This job was permanently cancelled and cannot be resumed.".to_string());
        }
    }
    state.reclaim_pause.store(false, Ordering::Relaxed);
    state.reclaim_stop.store(false, Ordering::Relaxed);
    let mut interrupt_rx = state.inner().reclaim_interrupt_rx();
    let cloud = LiveReclaimCloudClient::new(state.inner().clone(), email.clone());
    let settings = state.settings();
    let concurrency = zq_core::config::OPTIMAL_UPLOAD_THREADS as usize;
    let email_for_reconcile = email.clone();
    let mut opts = settings.to_upload_options(Some(email), None);
    opts.use_quota = false;
    opts.saver = false;
    opts.recursive = false;
    opts.delete_from_host = false;
    let st_cb = state.inner().clone();
    let last_flush = Arc::new(std::sync::Mutex::new(std::time::Instant::now()));
    let cb: ReclaimProgressCallback = Arc::new(move |ev| {
        let should_flush = ev.item_id.is_none()
            || matches!(ev.step.as_str(), "verified" | "exif_fixed" | "done" | "failed" | "skipped")
                && last_flush
                    .lock()
                    .map(|mut t| {
                        if t.elapsed() >= std::time::Duration::from_millis(1000) {
                            *t = std::time::Instant::now();
                            true
                        } else {
                            false
                        }
                    })
                    .unwrap_or(false);
        if should_flush {
            let _ = st_cb.flush_db_if_dirty(false);
        }
        st_cb.emit("reclaim:progress", serde_json::to_value(&ev).unwrap_or(json!({})));
    });
    let res = tokio::select! {
        biased;
        _ = interrupt_rx.changed() => {
            let is_cancel = state.reclaim_stop.load(Ordering::Relaxed);
            return state.inner().finalize_interrupted_reclaim(&job_id, is_cancel);
        }
        r = reclaimer::run_reclaim_finalize(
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
        ) => r,
    }
    .map_err(|e| {
        let _ = state.flush_db_if_dirty(true);
        e.to_string()
    })?;
    let _ = state.flush_db_if_dirty(true);
    if res.status == "done"
        || (res.status == "completed_with_errors" && res.completed_items > 0)
    {
        let _ = state.reconcile_space_consuming_after_reclaim(&email_for_reconcile).await;
    }
    state.emit("reclaim:updated", json!({ "jobId": job_id }));
    if res.status == "done" {
        state.inner().maybe_trigger_reclaim_power_action(&job_id);
    }
    Ok(res)
}

#[tauri::command]
fn get_reclaim_power_action(
    state: State<'_, Arc<AppState>>,
) -> zq_core::state::ReclaimPowerConfig {
    state.get_reclaim_power_action()
}

#[tauri::command]
fn set_reclaim_power_action(
    state: State<'_, Arc<AppState>>,
    action: String,
    scope: String,
) -> CmdResult<zq_core::state::ReclaimPowerConfig> {
    state.set_reclaim_power_action(&action, &scope)
}

#[tauri::command]
fn cancel_reclaim_power_action(
    state: State<'_, Arc<AppState>>,
) -> zq_core::state::ReclaimPowerConfig {
    state.cancel_reclaim_power_action()
}

fn encode_clipboard_png_and_dibv5(
    rgba: &[u8],
    width: u32,
    height: u32,
) -> CmdResult<(Vec<u8>, Vec<u8>)> {
    use image::codecs::png::PngEncoder;
    use image::{ExtendedColorType, ImageEncoder};

    let expected_len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "Image dimensions overflow".to_string())?;
    if rgba.len() != expected_len {
        return Err(format!(
            "Invalid RGBA buffer length: got {}, expected {}",
            rgba.len(),
            expected_len
        ));
    }

    let mut png_bytes = Vec::new();
    PngEncoder::new(&mut png_bytes)
        .write_image(rgba, width, height, ExtendedColorType::Rgba8)
        .map_err(|e| format!("Failed encoding PNG for clipboard: {e}"))?;

    // 124-byte BITMAPV5HEADER with positive height (bottom-up rows) for universal Windows compatibility.
    const HEADER_SIZE: usize = 124;
    const BI_BITFIELDS: u32 = 3;
    const LCS_SRGB: u32 = 0x7352_4742;
    const LCS_GM_IMAGES: u32 = 4;

    let mut dib = vec![0u8; HEADER_SIZE + expected_len];
    dib[0..4].copy_from_slice(&(HEADER_SIZE as u32).to_le_bytes()); // bV5Size
    dib[4..8].copy_from_slice(&(width as i32).to_le_bytes()); // bV5Width
    dib[8..12].copy_from_slice(&(height as i32).to_le_bytes()); // bV5Height (positive = bottom-up)
    dib[12..14].copy_from_slice(&1u16.to_le_bytes()); // bV5Planes
    dib[14..16].copy_from_slice(&32u16.to_le_bytes()); // bV5BitCount
    dib[16..20].copy_from_slice(&BI_BITFIELDS.to_le_bytes()); // bV5Compression
    dib[20..24].copy_from_slice(&(expected_len as u32).to_le_bytes()); // bV5SizeImage
    dib[40..44].copy_from_slice(&0x00FF_0000u32.to_le_bytes()); // bV5RedMask
    dib[44..48].copy_from_slice(&0x0000_FF00u32.to_le_bytes()); // bV5GreenMask
    dib[48..52].copy_from_slice(&0x0000_00FFu32.to_le_bytes()); // bV5BlueMask
    dib[52..56].copy_from_slice(&0xFF00_0000u32.to_le_bytes()); // bV5AlphaMask
    dib[56..60].copy_from_slice(&LCS_SRGB.to_le_bytes()); // bV5CSType
    dib[108..112].copy_from_slice(&LCS_GM_IMAGES.to_le_bytes()); // bV5Intent

    let stride = (width as usize) * 4;
    let dst_pixels = &mut dib[HEADER_SIZE..];
    for y in 0..height as usize {
        let src_row = &rgba[y * stride..(y + 1) * stride];
        let dst_y = (height as usize) - 1 - y;
        let dst_row = &mut dst_pixels[dst_y * stride..(dst_y + 1) * stride];
        for (src, dst) in src_row
            .as_chunks::<4>()
            .0
            .iter()
            .zip(dst_row.as_chunks_mut::<4>().0.iter_mut())
        {
            dst[0] = src[2]; // B
            dst[1] = src[1]; // G
            dst[2] = src[0]; // R
            dst[3] = src[3]; // A
        }
    }

    Ok((png_bytes, dib))
}

#[cfg(target_os = "windows")]
fn set_windows_clipboard_image(
    owner_hwnd: isize,
    png_bytes: &[u8],
    dibv5_bytes: &[u8],
) -> CmdResult<()> {
    use windows_sys::Win32::Foundation::{GlobalFree, HANDLE, HWND};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GHND};

    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    const CF_DIBV5: u32 = 17;
    let hwnd = owner_hwnd as HWND;

    let mut opened = false;
    let mut last_err = String::new();
    for _ in 0..12 {
        if unsafe { OpenClipboard(hwnd) } != 0 {
            opened = true;
            break;
        }
        last_err = std::io::Error::last_os_error().to_string();
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    if !opened {
        return Err(format!("OpenClipboard failed: {last_err}"));
    }
    let _guard = ClipboardGuard;

    if unsafe { EmptyClipboard() } == 0 {
        return Err(format!(
            "EmptyClipboard failed: {}",
            std::io::Error::last_os_error()
        ));
    }

    let set_bytes = |format_id: u32, data: &[u8]| -> CmdResult<()> {
        let hmem = unsafe { GlobalAlloc(GHND, data.len()) };
        if hmem.is_null() {
            return Err(format!(
                "GlobalAlloc failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let dst = unsafe { GlobalLock(hmem) } as *mut u8;
        if dst.is_null() {
            let err = std::io::Error::last_os_error();
            unsafe {
                let _ = GlobalFree(hmem);
            }
            return Err(format!("GlobalLock failed: {err}"));
        }
        unsafe {
            std::ptr::copy_nonoverlapping(data.as_ptr(), dst, data.len());
            let _ = GlobalUnlock(hmem);
        }
        let res = unsafe { SetClipboardData(format_id, hmem as HANDLE) };
        if res.is_null() {
            let err = std::io::Error::last_os_error();
            unsafe {
                let _ = GlobalFree(hmem);
            }
            return Err(format!("SetClipboardData failed for format {format_id}: {err}"));
        }
        Ok(())
    };

    let png_name: Vec<u16> = "PNG\0".encode_utf16().collect();
    let png_format = unsafe { RegisterClipboardFormatW(png_name.as_ptr()) };
    if png_format != 0 {
        set_bytes(png_format, png_bytes)?;
    }
    set_bytes(CF_DIBV5, dibv5_bytes)?;
    Ok(())
}

#[tauri::command]
async fn copy_image_to_clipboard(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    media_key: String,
) -> CmdResult<()> {
    let (bytes, _ct) = state
        .fetch_or_cache_thumb(&media_key, 2048, 2048, false, true)
        .await?;

    #[cfg(target_os = "windows")]
    {
        let (png_bytes, dibv5_bytes) = tokio::task::spawn_blocking(
            move || -> CmdResult<(Vec<u8>, Vec<u8>)> {
                let img = image::load_from_memory(&bytes)
                    .map_err(|e| format!("Failed decoding image: {e}"))?
                    .to_rgba8();
                let (w, h) = img.dimensions();
                let rgba = img.into_raw();
                encode_clipboard_png_and_dibv5(&rgba, w, h)
            },
        )
        .await
        .map_err(|e| e.to_string())??;

        let owner_hwnd = app
            .get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);

        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let res = set_windows_clipboard_image(owner_hwnd, &png_bytes, &dibv5_bytes);
            let _ = tx.send(res);
        })
        .map_err(|e| format!("Failed dispatching clipboard write to main thread: {e}"))?;

        rx.await
            .map_err(|_| "Clipboard write task was cancelled".to_string())?
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        let (rgba, width, height) =
            tokio::task::spawn_blocking(move || -> CmdResult<(Vec<u8>, usize, usize)> {
                let img = image::load_from_memory(&bytes)
                    .map_err(|e| format!("Failed decoding image: {e}"))?
                    .to_rgba8();
                let (w, h) = img.dimensions();
                Ok((img.into_raw(), w as usize, h as usize))
            })
            .await
            .map_err(|e| e.to_string())??;
        tokio::task::spawn_blocking(move || -> CmdResult<()> {
            let mut last_err = String::new();
            for attempt in 0..3 {
                match arboard::Clipboard::new().and_then(|mut cb| {
                    cb.set_image(arboard::ImageData {
                        width,
                        height,
                        bytes: std::borrow::Cow::Borrowed(&rgba),
                    })
                }) {
                    Ok(()) => return Ok(()),
                    Err(e) => {
                        last_err = e.to_string();
                        if attempt < 2 {
                            std::thread::sleep(std::time::Duration::from_millis(25));
                        }
                    }
                }
            }
            Err(last_err)
        })
        .await
        .map_err(|e| e.to_string())?
    }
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
    let st_ev = state.inner().clone();
    let progress_cb: TakeoutProgressCallback = Arc::new(move |ev| {
        st_ev.emit(
            "takeout:progress",
            serde_json::to_value(&ev).unwrap_or(json!({})),
        );
    });
    let rep = run_smart_takeout_import_with_progress(
        &state.db,
        state.uploader.as_ref(),
        et.as_deref(),
        &state.paths.takeout_staging_dir,
        &PathBuf::from(source_path),
        &email,
        settings.default_timezone_offset_hours,
        &opts,
        dry_run.unwrap_or(false),
        Some(progress_cb),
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
        && (!web::is_loopback_host(&settings.web_host) || settings.web_tunnel_enabled)
        && settings.web_token.trim().is_empty()
    {
        settings.web_token = uuid::Uuid::new_v4().simple().to_string();
    }
    let prev = state.settings();
    state.persist_settings(&settings)?;
    if !prev.locked_folder_protect_enabled && settings.locked_folder_protect_enabled {
        state.lock_locked_folder();
    }
    let paused = state.queue_pause.load(Ordering::Relaxed);
    refresh_tray(&app, &settings.language, settings.auto_sync_enabled, paused);
    let _ = zq_core::autostart::set_auto_start(settings.auto_start_enabled);
    let mut web_err: Option<String> = None;
    if settings.web_enabled {
        if let Err(e) =
            web::start_web_server(state.inner().clone(), &settings.web_host, settings.web_port).await
        {
            tracing::error!("Failed starting WebUI during save_settings: {e}");
            let _ = zq_core::diagnostics::append_error_log(
                &state.paths.logs_dir,
                "web",
                &e,
                None,
                Some("phase=save_settings"),
            );
            web_err = Some(e);
        } else if settings.web_tunnel_enabled && !state.tunnel.is_active() {
            let st_tun = state.inner().clone();
            tokio::spawn(async move {
                if let Err(e) = st_tun.start_tunnel().await {
                    tracing::error!("Failed starting tunnel during save_settings: {e}");
                    let _ = zq_core::diagnostics::append_error_log(
                        &st_tun.paths.logs_dir,
                        "tunnel",
                        &e,
                        None,
                        Some("phase=save_settings"),
                    );
                }
            });
        } else if !settings.web_tunnel_enabled && state.tunnel.is_active() {
            let _ = state.inner().stop_tunnel().await;
        }
    } else {
        if state.tunnel.is_active() {
            let _ = state.inner().stop_tunnel().await;
        }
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
    if let Some(e) = web_err {
        return Err(e);
    }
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
        "lanIps": zq_core::web::detect_lan_ips(),
        "hostname": zq_core::web::detect_hostname(),
    }))
}

#[tauri::command]
fn get_tunnel_status(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::tunnel::TunnelStatus> {
    Ok(state.get_tunnel_status())
}

#[tauri::command]
async fn start_tunnel(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::tunnel::TunnelStatus> {
    state.inner().start_tunnel().await
}

#[tauri::command]
async fn stop_tunnel(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::tunnel::TunnelStatus> {
    Ok(state.inner().stop_tunnel().await)
}

#[tauri::command]
fn get_web_clients(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::state::WebClientsSnapshot> {
    Ok(state.get_web_clients())
}

#[tauri::command]
fn clear_web_clients(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::state::WebClientsSnapshot> {
    Ok(state.clear_inactive_web_clients())
}

#[tauri::command]
fn disconnect_web_client(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> CmdResult<zq_core::state::WebClientsSnapshot> {
    Ok(state.kick_web_client(&id))
}

#[tauri::command]
fn unblock_web_client(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> CmdResult<zq_core::state::WebClientsSnapshot> {
    Ok(state.unblock_web_client(&id))
}

#[tauri::command]
async fn get_app_metrics(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::metrics::AppResourceMetrics> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.sample_app_metrics())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_vault_status(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::vault::VaultStatus> {
    Ok(state.vault.status())
}

#[tauri::command]
fn get_vault_migration_status(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::state::VaultMigrationStatus> {
    Ok(state.get_vault_migration_status())
}

#[tauri::command]
async fn unlock_vault(
    state: State<'_, Arc<AppState>>,
    password: String,
) -> CmdResult<zq_core::vault::VaultStatus> {
    state.inner().unlock_vault(password).await
}

#[tauri::command]
async fn lock_vault(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::vault::VaultStatus> {
    state.inner().lock_vault().await
}

#[tauri::command]
async fn enable_vault_password(
    state: State<'_, Arc<AppState>>,
    password: String,
) -> CmdResult<zq_core::vault::VaultStatus> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.enable_vault_password(&password))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn change_vault_password(
    state: State<'_, Arc<AppState>>,
    current_password: String,
    new_password: String,
) -> CmdResult<zq_core::vault::VaultStatus> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.change_vault_password(&current_password, &new_password))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn disable_vault_password(
    state: State<'_, Arc<AppState>>,
    password: String,
) -> CmdResult<zq_core::vault::VaultStatus> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.disable_vault_password(&password))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn enable_vault_encryption(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::vault::VaultStatus> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.start_enable_encryption())
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn disable_vault_encryption(
    state: State<'_, Arc<AppState>>,
    password: Option<String>,
) -> CmdResult<zq_core::vault::VaultStatus> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.start_disable_encryption(password.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn update_vault_policy(
    state: State<'_, Arc<AppState>>,
    max_failed_attempts: u32,
    cooldown_after_attempts: u32,
    cooldown_seconds: u32,
    web_unlock_disabled: Option<bool>,
) -> CmdResult<zq_core::vault::VaultStatus> {
    state.inner().update_vault_policy(
        max_failed_attempts,
        cooldown_after_attempts,
        cooldown_seconds,
        web_unlock_disabled,
    )
}

#[tauri::command]
async fn reset_vault(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::vault::VaultStatus> {
    state.inner().reset_vault_and_cache().await
}

#[tauri::command]
async fn discard_undecryptable_data(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::state::DiscardRecoveryResult> {
    state.inner().discard_undecryptable_data().await
}

#[tauri::command]
fn open_data_dir(state: State<'_, Arc<AppState>>) -> CmdResult<()> {
    let dir = &state.paths.data_dir;
    let _ = std::fs::create_dir_all(dir);
    open_folder_in_os(dir)
}

#[tauri::command]
async fn save_edited_photo(
    state: State<'_, Arc<AppState>>,
    source_media_key: String,
    filename: String,
    data_base64: String,
    mode: String,
    preserve_metadata: bool,
) -> CmdResult<zq_core::state::SaveEditedPhotoResult> {
    let bytes = zq_core::state::decode_base64_bytes(&data_base64)?;
    state
        .inner()
        .save_edited_photo(&source_media_key, &filename, bytes, &mode, preserve_metadata)
        .await
}

#[tauri::command]
async fn write_binary_file(path: String, data_base64: String) -> CmdResult<u64> {
    let bytes = zq_core::state::decode_base64_bytes(&data_base64)?;
    let len = bytes.len() as u64;
    let p = std::path::PathBuf::from(&path);
    if let Some(parent) = p.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }
    tokio::fs::write(&p, &bytes)
        .await
        .map_err(|e| e.to_string())?;
    Ok(len)
}

#[tauri::command]
async fn find_duplicate_photos(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::db::DuplicateScanResult> {
    let email = state.active_email()?;
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.find_duplicate_groups(&email))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_duplicate_summary(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<zq_core::db::DuplicateSummary> {
    let email = state.active_email()?;
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.get_duplicate_summary(&email))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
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
async fn get_reinstall_info(state: State<'_, Arc<AppState>>) -> CmdResult<zq_core::updater::UpdateInfo> {
    let settings = state.settings();
    let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
    zq_core::updater::get_reinstall_release(proxy).await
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
            ALLOW_EXIT.store(true, Ordering::SeqCst);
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

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            restore_main_window_with_notice(app, true);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .register_asynchronous_uri_scheme_protocol("zqthumb", move |_ctx, request, responder| {
            let st = thumb_state.clone();
            if st.vault.is_locked() {
                responder.respond(
                    http::Response::builder()
                        .status(423)
                        .body(Vec::new())
                        .unwrap(),
                );
                return;
            }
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
                                    .header("Cache-Control", "no-store")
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
                        .header("Cache-Control", "no-store")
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
            if st.vault.is_locked() {
                responder.respond(
                    http::Response::builder()
                        .status(423)
                        .body(Vec::new())
                        .unwrap(),
                );
                return;
            }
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
                    WindowEvent::CloseRequested { .. } => {
                        // Destroy main WebView2 window so background RAM drops sharply;
                        // ExitRequested keeps backend daemon (tray, auto-sync, jobs, WebUI) alive.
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
            if !boot_state.vault.is_locked() {
                // Pre-scan synchronously so the frontend renders the encryption/decryption overlay
                // on frame 1 (zero flash) whenever a transition or upgrade needs to run.
                let _ = boot_state.prepare_vault_migration_if_needed();
                let st_enc = boot_state.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = tokio::task::spawn_blocking(move || {
                        let _ = st_enc.scan_undecryptable_local_data();
                        let _ = st_enc.run_pending_vault_transition_or_migration();
                    })
                    .await;
                });
            }
            // Background encrypted-DB dirty-flush loop (persists mutations every 1s without blocking queries)
            let st_db_flush = boot_state.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                    if !st_db_flush.vault.is_locked() {
                        let st_c = st_db_flush.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            let _ = st_c.flush_db_if_dirty(false);
                        })
                        .await;
                    }
                }
            });
            let boot_settings = boot_state.settings();
            if let Some(main_win) = app.get_webview_window("main") {
                let is_dark = if boot_settings.theme.eq_ignore_ascii_case("dark") {
                    true
                } else if boot_settings.theme.eq_ignore_ascii_case("light") {
                    false
                } else {
                    matches!(main_win.theme(), Ok(tauri::Theme::Dark))
                };
                let bg = if is_dark {
                    tauri::window::Color(9, 9, 11, 255)
                } else {
                    tauri::window::Color(248, 250, 252, 255)
                };
                let _ = main_win.set_background_color(Some(bg));
                harden_main_webview(&main_win);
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
                    "quit" => {
                        let st = app.state::<Arc<AppState>>().inner().clone();
                        let _ = st.flush_db_if_dirty(true);
                        ALLOW_EXIT.store(true, Ordering::SeqCst);
                        app.exit(0);
                    }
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

            // Forward AppState events to Tauri frontend + dispatch native OS notifications
            let app_handle = app.handle().clone();
            let st_ev_tray = boot_state.clone();
            let mut ev_rx = boot_state.events_tx.subscribe();
            tauri::async_runtime::spawn(async move {
                let mut notif_dedup = std::collections::HashMap::new();
                loop {
                    match ev_rx.recv().await {
                        Ok(ev) => {
                            if ev.kind == "sync:state" || ev.kind == "queue:updated" {
                                let s = st_ev_tray.settings();
                                let paused = st_ev_tray.queue_pause.load(Ordering::Relaxed);
                                refresh_tray(&app_handle, &s.language, s.auto_sync_enabled, paused);
                            }
                            maybe_dispatch_os_notification(
                                &app_handle,
                                &st_ev_tray,
                                &ev.kind,
                                &ev.payload,
                                &mut notif_dedup,
                            );
                            if !app_handle.webview_windows().is_empty() {
                                let _ = app_handle.emit(&ev.kind, &ev.payload);
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });

            // Boot directly into zero-WebView background daemon mode if launched with --minimized
            if std::env::args().any(|a| a == "--minimized") {
                BOOT_MINIMIZED_SUPPRESS_SHOW.store(true, Ordering::SeqCst);
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.destroy();
                }
            }

            let settings = boot_state.settings();
            let st_sync = boot_state.clone();
            let app_bg = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let _ = st_sync.purge_corrupt_thumb_cache();
                if !st_sync.vault.is_locked() {
                    if settings.auto_sync_enabled {
                        let _ = st_sync.start_auto_sync().await;
                    }
                    if settings.web_enabled {
                        if let Err(e) = web::start_web_server(
                            st_sync.clone(),
                            &settings.web_host,
                            settings.web_port,
                        )
                        .await
                        {
                            tracing::error!("Failed starting WebUI on boot: {e}");
                            let _ = zq_core::diagnostics::append_error_log(
                                &st_sync.paths.logs_dir,
                                "web",
                                &e,
                                None,
                                Some("phase=boot"),
                            );
                        } else if settings.web_tunnel_enabled {
                            let st_tun = st_sync.clone();
                            tokio::spawn(async move {
                                if let Err(e) = st_tun.start_tunnel().await {
                                    tracing::error!("Failed starting tunnel on boot: {e}");
                                    let _ = zq_core::diagnostics::append_error_log(
                                        &st_tun.paths.logs_dir,
                                        "tunnel",
                                        &e,
                                        None,
                                        Some("phase=boot"),
                                    );
                                }
                            });
                        }
                    }
                } else if settings.web_enabled
                    && (zq_core::web::is_loopback_host(&settings.web_host)
                        || !settings.web_token.trim().is_empty())
                {
                    // Even when WebUI starts on boot while locked, bearer_auth blocks all data
                    // endpoints with 423 Locked and requires both webToken + Vault password.
                    if let Err(e) =
                        web::start_web_server(st_sync.clone(), &settings.web_host, settings.web_port)
                            .await
                    {
                        tracing::error!("Failed starting WebUI on locked boot: {e}");
                        let _ = zq_core::diagnostics::append_error_log(
                            &st_sync.paths.logs_dir,
                            "web",
                            &e,
                            None,
                            Some("phase=boot_locked"),
                        );
                    }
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
            send_test_notification,
            open_mobile_login,
            open_trash_window,
            open_locked_folder_window,
            open_reauth_window,
            list_trash_items,
            get_trash_cache,
            restore_trash_items,
            restore_all_trash,
            delete_trash_permanently,
            empty_trash,
            list_locked_folder_items,
            get_locked_folder_access_status,
            unlock_locked_folder,
            lock_locked_folder,
            set_locked_folder_presence,
            get_locked_folder_cache,
            get_sidebar_badges,
            sync_locked_folder,
            probe_locked_folder_quota,
            stop_locked_folder_quota_probe,
            smart_reclaim_locked_folder,
            get_pending_relock_count,
            recover_pending_relock,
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
            find_duplicate_photos,
            get_duplicate_summary,
            save_edited_photo,
            write_binary_file,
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
            share_media,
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
            rename_reclaim_job,
            clear_reclaim_jobs,
            list_reclaim_items,
            get_reclaim_staging_stats,
            cleanup_reclaim_staging,
            start_reclaim,
            start_locked_reclaim,
            pause_reclaim,
            stop_reclaim,
            resume_reclaim,
            finalize_reclaim,
            get_reclaim_power_action,
            set_reclaim_power_action,
            cancel_reclaim_power_action,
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
            get_tunnel_status,
            start_tunnel,
            stop_tunnel,
            get_web_clients,
            clear_web_clients,
            disconnect_web_client,
            unblock_web_client,
            get_app_metrics,
            get_vault_status,
            get_vault_migration_status,
            unlock_vault,
            lock_vault,
            enable_vault_password,
            change_vault_password,
            disable_vault_password,
            enable_vault_encryption,
            disable_vault_encryption,
            update_vault_policy,
            reset_vault,
            discard_undecryptable_data,
            open_data_dir,
            get_app_version,
            check_for_updates,
            get_reinstall_info,
            download_and_install_update,
        ])
        .build(tauri::generate_context!())
        .expect("error building ZeroQuota Tauri application");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            if code.is_none() && !ALLOW_EXIT.load(Ordering::SeqCst) {
                api.prevent_exit();
            } else if let Some(st) = app_handle.try_state::<Arc<AppState>>() {
                let _ = st.flush_db_if_dirty(true);
            }
        }
        tauri::RunEvent::Exit => {
            if let Some(st) = app_handle.try_state::<Arc<AppState>>() {
                let _ = st.flush_db_if_dirty(true);
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::encode_clipboard_png_and_dibv5;

    #[test]
    fn test_encode_clipboard_png_and_dibv5() {
        // 2x2 RGBA:
        // top row:    red (255,0,0,255), green (0,255,0,255)
        // bottom row: blue (0,0,255,255), semi-white (200,210,220,128)
        let rgba = vec![
            255, 0, 0, 255, 0, 255, 0, 255, // row 0 (top)
            0, 0, 255, 255, 200, 210, 220, 128, // row 1 (bottom)
        ];
        let (png, dib) = encode_clipboard_png_and_dibv5(&rgba, 2, 2).expect("encode ok");

        // PNG signature
        assert!(png.len() > 8);
        assert_eq!(&png[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);

        // DIBV5 124-byte header + 16 pixel bytes
        assert_eq!(dib.len(), 124 + 16);
        assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 124);
        assert_eq!(i32::from_le_bytes(dib[4..8].try_into().unwrap()), 2);
        assert_eq!(i32::from_le_bytes(dib[8..12].try_into().unwrap()), 2);
        assert_eq!(u16::from_le_bytes(dib[14..16].try_into().unwrap()), 32);
        assert_eq!(u32::from_le_bytes(dib[16..20].try_into().unwrap()), 3);

        // Positive height -> bottom-up BGRA pixel order
        let pixels = &dib[124..];
        // First stored row is source row 1 (bottom): blue, semi-white in BGRA
        assert_eq!(&pixels[0..4], &[255, 0, 0, 255]);
        assert_eq!(&pixels[4..8], &[220, 210, 200, 128]);
        // Second stored row is source row 0 (top): red, green in BGRA
        assert_eq!(&pixels[8..12], &[0, 0, 255, 255]);
        assert_eq!(&pixels[12..16], &[0, 255, 0, 255]);
    }
}
