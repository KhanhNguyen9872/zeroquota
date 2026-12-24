use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        ConnectInfo, DefaultBodyLimit, Multipart, Path as AxumPath, Query, Request, State,
    },
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::net::{SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::io::AsyncWriteExt;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

use crate::config::AppSettings;
use crate::db::{PhotoFilter, SyncFolderRecord};
use crate::keyring_store::StoredWebSession;
use crate::reclaimer::{
    self, LiveReclaimCloudClient, ReclaimProgressCallback,
};
use crate::rpc::GooglePhotosRpcClient;
use crate::state::AppState;
use crate::takeout::run_smart_takeout_import_with_progress;

pub fn is_loopback_host(host: &str) -> bool {
    matches!(
        host.trim().to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "::1" | "[::1]"
    )
}

pub fn detect_hostname() -> String {
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(name) = std::env::var("HOSTNAME") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(raw) = std::fs::read_to_string("/etc/hostname") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    "ZeroQuota".to_string()
}

async fn private_network_access_headers(req: Request, next: Next) -> Response {
    let wants_pna = req
        .headers()
        .get("access-control-request-private-network")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let mut res = next.run(req).await;
    if wants_pna {
        res.headers_mut().insert(
            axum::http::HeaderName::from_static("access-control-allow-private-network"),
            HeaderValue::from_static("true"),
        );
    }
    res
}

pub fn detect_lan_ips() -> Vec<String> {
    let mut ips: Vec<String> = Vec::new();
    for target in ["8.8.8.8:80", "1.1.1.1:80"] {
        if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(local) = sock.local_addr() {
                    let ip = local.ip();
                    if ip.is_ipv4() && !ip.is_loopback() && !ip.is_unspecified() {
                        let s = ip.to_string();
                        if !ips.contains(&s) {
                            ips.push(s);
                        }
                    }
                }
            }
        }
    }
    ips
}

fn sanitize_upload_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
        .collect();
    let trimmed = cleaned.trim_matches('.').trim();
    if trimmed.is_empty() {
        format!("upload_{}.bin", uuid::Uuid::new_v4().simple())
    } else {
        trimmed.to_string()
    }
}

fn prune_old_web_uploads(root: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let cutoff = std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(24 * 3600));
    let Some(cutoff) = cutoff else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = entry.metadata() {
            if let Ok(modified) = meta.modified() {
                if modified < cutoff {
                    let _ = if meta.is_dir() {
                        std::fs::remove_dir_all(&path)
                    } else {
                        std::fs::remove_file(&path)
                    };
                }
            }
        }
    }
}

#[derive(Debug, Serialize)]
struct ApiError {
    error: String,
}

fn bad_req(msg: impl Into<String>) -> (StatusCode, Json<ApiError>) {
    (StatusCode::BAD_REQUEST, Json(ApiError { error: msg.into() }))
}

fn internal_err(msg: impl Into<String>) -> (StatusCode, Json<ApiError>) {
    (StatusCode::INTERNAL_SERVER_ERROR, Json(ApiError { error: msg.into() }))
}

fn fnv1a_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn sanitize_client_id(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(64)
        .collect();
    if cleaned.len() >= 4 {
        Some(cleaned)
    } else {
        None
    }
}

fn extract_query_param<'a>(query: Option<&'a str>, key: &str) -> Option<&'a str> {
    let prefix = format!("{key}=");
    query?
        .split('&')
        .find_map(|kv| kv.strip_prefix(&prefix))
        .filter(|v| !v.is_empty())
}

fn extract_client_ip(headers: &HeaderMap, peer_ip: Option<std::net::IpAddr>) -> (String, bool) {
    if let Some(cf) = headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return (cf.to_string(), true);
    }
    if let Some(xff) = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return (xff.to_string(), true);
    }
    let host_is_tunnel = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(|h| {
            let low = h.to_ascii_lowercase();
            low.contains(".trycloudflare.com")
                || low.contains(".lhr.life")
                || low.contains(".pinggy.link")
                || low.contains(".serveo.net")
                || low.contains(".serveousercontent.com")
        })
        .unwrap_or(false);
    if let Some(real_ip) = headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return (real_ip.to_string(), host_is_tunnel);
    }
    let ip_str = peer_ip
        .map(|ip| ip.to_string())
        .unwrap_or_else(|| "unknown".to_string());
    (ip_str, host_is_tunnel)
}

fn parse_user_agent_device(ua: &str, client_mode: &str) -> (String, String, String, String) {
    let low = ua.to_ascii_lowercase();
    let (os, device_type) = if low.contains("iphone") || low.contains("ipod") {
        ("iOS", "mobile")
    } else if low.contains("ipad") {
        ("iPadOS", "tablet")
    } else if low.contains("android") {
        if low.contains("mobile") {
            ("Android", "mobile")
        } else {
            ("Android", "tablet")
        }
    } else if low.contains("windows") {
        ("Windows", "desktop")
    } else if low.contains("cros") {
        ("ChromeOS", "desktop")
    } else if low.contains("mac os x") || low.contains("macintosh") {
        ("macOS", "desktop")
    } else if low.contains("linux") {
        ("Linux", "desktop")
    } else {
        ("Unknown", "desktop")
    };

    let browser = if low.contains("edgios") || low.contains("edga") || low.contains("edg/") {
        "Edge"
    } else if low.contains("opr/") || low.contains("opera") {
        "Opera"
    } else if low.contains("samsungbrowser") {
        "Samsung"
    } else if low.contains("crios") || low.contains("chrome/") {
        "Chrome"
    } else if low.contains("fxios") || low.contains("firefox/") {
        "Firefox"
    } else if low.contains("safari/") {
        "Safari"
    } else {
        "Browser"
    };

    let device_label = if low.contains("iphone") {
        "iPhone"
    } else if low.contains("ipad") {
        "iPad"
    } else if low.contains("ipod") {
        "iPod"
    } else {
        os
    };

    let mode_suffix = if client_mode == "pwa" { " PWA" } else { "" };
    let name = format!("{device_label} · {browser}{mode_suffix}");
    (
        name,
        device_type.to_string(),
        browser.to_string(),
        os.to_string(),
    )
}

fn resolve_client_identity(
    headers: &HeaderMap,
    query: Option<&str>,
    peer_ip: Option<std::net::IpAddr>,
) -> (String, String, bool, String, String) {
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let mode_raw = headers
        .get("x-zq-client-mode")
        .and_then(|v| v.to_str().ok())
        .or_else(|| extract_query_param(query, "mode"))
        .unwrap_or("web");
    let client_mode = if mode_raw.trim().eq_ignore_ascii_case("pwa") {
        "pwa".to_string()
    } else {
        "web".to_string()
    };
    let (ip, via_tunnel) = extract_client_ip(headers, peer_ip);
    let id = headers
        .get("x-zq-client-id")
        .and_then(|v| v.to_str().ok())
        .and_then(sanitize_client_id)
        .or_else(|| extract_query_param(query, "cid").and_then(sanitize_client_id))
        .unwrap_or_else(|| format!("auto_{}", fnv1a_hex(&format!("{ip}|{ua}|{client_mode}"))));
    (id, ip, via_tunnel, client_mode, ua)
}

fn record_client_from_parts(
    state: &AppState,
    headers: &HeaderMap,
    query: Option<&str>,
    peer_ip: Option<std::net::IpAddr>,
    is_ws_open: bool,
) -> String {
    let (id, ip, via_tunnel, client_mode, ua) = resolve_client_identity(headers, query, peer_ip);
    let (device_name, device_type, browser, os) = parse_user_agent_device(&ua, &client_mode);
    state.record_web_client(
        id.clone(),
        device_name,
        device_type,
        browser,
        os,
        ip,
        client_mode,
        via_tunnel,
        is_ws_open,
    );
    id
}

async fn bearer_auth(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    let settings = state.settings();
    let token = settings.web_token.trim();
    if !req.uri().path().starts_with("/api/") || req.uri().path() == "/api/health" {
        return next.run(req).await;
    }
    let mut authorized = false;
    if token.is_empty() {
        let tunnel_active = settings.web_tunnel_enabled || state.tunnel.is_active();
        if is_loopback_host(&settings.web_host) && !tunnel_active {
            authorized = true;
        } else {
            return (
                StatusCode::UNAUTHORIZED,
                Json(ApiError {
                    error: "webToken is required for non-loopback or HTTPS Tunnel WebUI access".into(),
                }),
            )
                .into_response();
        }
    } else {
        let auth_header = req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let query_token = req
            .uri()
            .query()
            .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("token=")))
            .unwrap_or("");
        if auth_header == format!("Bearer {token}") || query_token == token {
            authorized = true;
        }
    }
    if !authorized {
        return (StatusCode::UNAUTHORIZED, Json(ApiError { error: "unauthorized".into() })).into_response();
    }
    let path = req.uri().path();
    let peer_ip = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip());
    if path != "/api/web/clients" {
        let (cid, _, _, _, _) =
            resolve_client_identity(req.headers(), req.uri().query(), peer_ip);
        if state.is_web_client_blocked(&cid) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(ApiError {
                    error: "session_disconnected".into(),
                }),
            )
                .into_response();
        }
    }
    if !matches!(path, "/api/health" | "/api/web/clients" | "/api/metrics" | "/api/ws") {
        record_client_from_parts(&state, req.headers(), req.uri().query(), peer_ip, false);
    }
    if state.vault.is_locked()
        && !matches!(
            path,
            "/api/health"
                | "/api/metrics"
                | "/api/ws"
                | "/api/vault/status"
                | "/api/vault/unlock"
        )
    {
        return (StatusCode::LOCKED, Json(ApiError { error: "vault_locked".into() })).into_response();
    }
    next.run(req).await
}

pub fn build_router(state: Arc<AppState>, dist_dir: Option<PathBuf>) -> Router {
    let api = Router::new()
        .route("/health", get(api_health))
        .route("/network/status", get(api_network_status))
        .route("/metrics", get(api_get_metrics))
        .route("/vault/status", get(api_vault_status))
        .route("/vault/migration-status", get(api_vault_migration_status))
        .route("/vault/unlock", post(api_vault_unlock))
        .route("/vault/lock", post(api_vault_lock))
        .route("/vault/password/enable", post(api_vault_enable_password))
        .route("/vault/password/change", post(api_vault_change_password))
        .route("/vault/password/disable", post(api_vault_disable_password))
        .route("/vault/encryption/enable", post(api_vault_enable_encryption))
        .route("/vault/encryption/disable", post(api_vault_disable_encryption))
        .route("/vault/policy", post(api_vault_update_policy))
        .route("/vault/reset", post(api_vault_reset))
        .route("/vault/recovery/discard", post(api_vault_discard_recovery))
        .route("/accounts", get(api_list_accounts).post(api_add_account_manual))
        .route("/accounts/health", get(api_check_account_health))
        .route("/accounts/active", post(api_set_active_account))
        .route("/accounts/remove", delete(api_remove_account))
        .route("/accounts/export", get(api_export_accounts))
        .route("/accounts/import", post(api_import_accounts))
        .route("/quota", get(api_get_quota))
        .route("/quota/details", get(api_get_quota_details))
        .route("/photos", get(api_query_photos))
        .route("/photos/details", get(api_photo_details))
        .route("/photos/duplicates", get(api_find_duplicates))
        .route("/photos/duplicates/summary", get(api_duplicate_summary))
        .route("/photos/sync", post(api_sync_library))
        .route("/photos/trash", post(api_trash_photos))
        .route("/photos/timestamp", post(api_set_timestamp))
        .route("/photos/favorite", post(api_set_favorite))
        .route("/photos/archive", post(api_set_archive))
        .route("/photos/description", post(api_set_description))
        .route("/photos/album", post(api_add_to_album))
        .route("/photos/album/remove", post(api_remove_from_album))
        .route(
            "/photos/edit/save",
            post(api_save_edited_photo).layer(DefaultBodyLimit::max(100 * 1024 * 1024)),
        )
        .route("/photos/download/{media_key}", get(api_download_original))
        .route("/thumb/{media_key}", get(api_thumb))
        .route("/local-media", get(api_local_media))
        .route("/media/{media_key}", get(api_media_stream))
        .route("/media/share", post(api_share_media))
        .route("/albums", get(api_list_albums))
        .route("/albums/create", post(api_create_album))
        .route("/albums/delete", post(api_delete_album))
        .route("/trash", get(api_list_trash_items))
        .route("/trash/cache", get(api_get_trash_cache))
        .route("/trash/restore", post(api_restore_trash_items))
        .route("/trash/restore-all", post(api_restore_all_trash))
        .route("/trash/delete", post(api_delete_trash_permanently))
        .route("/trash/empty", post(api_empty_trash))
        .route("/locked/access", get(api_locked_folder_access_status))
        .route("/locked/unlock", post(api_unlock_locked_folder))
        .route("/locked/lock", post(api_lock_locked_folder))
        .route("/locked/presence", post(api_locked_folder_presence))
        .route("/locked", get(api_list_locked_folder_items))
        .route("/locked/cache", get(api_get_locked_folder_cache))
        .route("/locked/sync", post(api_sync_locked_folder))
        .route("/locked/probe-quota", post(api_probe_locked_folder_quota))
        .route("/locked/probe-quota/stop", post(api_stop_locked_folder_quota_probe))
        .route("/locked/smart-reclaim", post(api_smart_reclaim_locked_folder))
        .route("/locked/pending-relock", get(api_get_pending_relock_count))
        .route("/locked/recover-relock", post(api_recover_pending_relock))
        .route("/locked/move", post(api_move_to_locked_folder))
        .route("/locked/remove", post(api_remove_from_locked_folder))
        .route("/sidebar/badges", get(api_get_sidebar_badges))
        .route("/diagnostics/error", post(api_report_error))
        .route("/upload", post(api_upload_paths))
        .route(
            "/upload/multipart",
            post(api_upload_multipart).layer(DefaultBodyLimit::max(2 * 1024 * 1024 * 1024)),
        )
        .route("/queue", get(api_get_queue))
        .route("/queue/enqueue", post(api_enqueue_queue))
        .route("/queue/pause", post(api_pause_queue))
        .route("/queue/resume", post(api_resume_queue))
        .route("/queue/stop", post(api_stop_queue))
        .route("/queue/clear", post(api_clear_queue))
        .route("/reclaimer/jobs", get(api_list_reclaim_jobs).delete(api_clear_reclaim_jobs))
        .route("/reclaimer/jobs/{job_id}", delete(api_delete_reclaim_job))
        .route("/reclaimer/jobs/{job_id}/rename", post(api_rename_reclaim_job))
        .route("/reclaimer/start", post(api_reclaim_start))
        .route("/reclaimer/start-locked", post(api_reclaim_start_locked))
        .route("/reclaimer/pause", post(api_reclaim_pause))
        .route("/reclaimer/resume", post(api_reclaim_resume))
        .route("/reclaimer/stop", post(api_reclaim_stop))
        .route("/reclaimer/finalize", post(api_reclaim_finalize))
        .route(
            "/reclaimer/power-action",
            get(api_get_reclaim_power_action)
                .post(api_set_reclaim_power_action)
                .delete(api_cancel_reclaim_power_action),
        )
        .route("/reclaimer/items", get(api_list_reclaim_items))
        .route(
            "/reclaimer/jobs/{job_id}/staging",
            get(api_get_reclaim_staging_stats).delete(api_cleanup_reclaim_staging),
        )
        .route("/sync/folders", get(api_list_sync_folders).post(api_add_sync_folder))
        .route("/sync/folders/toggle", post(api_toggle_sync_folder))
        .route("/sync/folders/remove", delete(api_remove_sync_folder))
        .route("/sync/scan", post(api_scan_sync_folder))
        .route("/sync/scan-all", post(api_scan_all_sync_folders))
        .route("/sync/toggle", post(api_toggle_auto_sync))
        .route("/sync/history", get(api_sync_history).delete(api_clear_sync_history))
        .route("/sync/history/{id}", delete(api_delete_sync_history_entry))
        .route("/takeout/runs", get(api_takeout_runs).delete(api_clear_takeout_runs))
        .route("/takeout/runs/{id}", delete(api_delete_takeout_run))
        .route("/takeout/import", post(api_takeout_import))
        .route("/settings", get(api_get_settings).post(api_save_settings))
        .route("/cache/stats", get(api_cache_stats))
        .route("/cache/clear", post(api_cache_clear))
        .route("/cache/dir", post(api_cache_set_dir))
        .route("/tools/status", get(api_tools_status))
        .route("/tunnel/status", get(api_tunnel_status))
        .route("/tunnel/start", post(api_tunnel_start))
        .route("/tunnel/stop", post(api_tunnel_stop))
        .route(
            "/web/clients",
            get(api_get_web_clients).delete(api_clear_web_clients),
        )
        .route("/web/clients/disconnect", post(api_disconnect_web_client))
        .route("/web/clients/unblock", post(api_unblock_web_client))
        .route("/updates/check", get(api_check_updates))
        .route("/updates/reinstall-info", get(api_get_reinstall_info))
        .route("/ws", get(api_ws));

    let settings_for_cors = state.settings();
    let bind_all = settings_for_cors.web_host.trim() == "0.0.0.0"
        || settings_for_cors.web_host.trim() == "::";
    let port_suffix = format!(":{}", settings_for_cors.web_port);
    let configured_origin = format!(
        "http://{}:{}",
        settings_for_cors.web_host.trim(),
        settings_for_cors.web_port
    );
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin: &HeaderValue, _req| {
            let Ok(s) = origin.to_str() else {
                return false;
            };
            let low = s.to_ascii_lowercase();
            low == configured_origin.to_ascii_lowercase()
                || (bind_all && low.starts_with("http://") && low.ends_with(&port_suffix))
                || low.starts_with("http://localhost")
                || low.starts_with("http://127.0.0.1")
                || low.starts_with("http://[::1]")
                || low.starts_with("https://localhost")
                || low == "https://khanhnguyen9872.github.io"
                || low == "tauri://localhost"
                || low == "http://tauri.localhost"
        }))
        .allow_methods([Method::GET, Method::POST, Method::DELETE, Method::OPTIONS])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::RANGE,
            HeaderName::from_static("x-zq-client-id"),
            HeaderName::from_static("x-zq-client-mode"),
        ])
        .expose_headers([
            header::CONTENT_RANGE,
            header::ACCEPT_RANGES,
            header::CONTENT_LENGTH,
            header::CONTENT_DISPOSITION,
        ]);

    let mut router = Router::new()
        .nest("/api", api)
        .layer(middleware::from_fn_with_state(state.clone(), bearer_auth))
        .layer(cors)
        .layer(middleware::from_fn(private_network_access_headers))
        .with_state(state);

    if let Some(dist) = dist_dir {
        if dist.join("index.html").is_file() {
            let serve = ServeDir::new(&dist).not_found_service(ServeFile::new(dist.join("index.html")));
            router = router.fallback_service(serve);
        }
    }
    router
}

pub fn parse_bind_addr(host: &str, port: u16) -> Result<SocketAddr, String> {
    let trimmed = host.trim();
    let normalized = match trimmed.to_ascii_lowercase().as_str() {
        "" | "localhost" => "127.0.0.1",
        "[::1]" => "::1",
        _ => trimmed,
    };
    if let Ok(ip) = normalized.parse::<std::net::IpAddr>() {
        return Ok(SocketAddr::new(ip, port));
    }
    format!("{normalized}:{port}")
        .parse()
        .map_err(|e| format!("invalid web bind address {host}:{port}: {e}"))
}

async fn shutdown_web_handle(mut prev: crate::state::WebServerHandle) {
    let _ = prev.shutdown.send(());
    if !prev.task.is_finished()
        && tokio::time::timeout(std::time::Duration::from_secs(3), &mut prev.task)
            .await
            .is_err()
    {
        prev.task.abort();
        let _ = prev.task.await;
    }
}

pub async fn start_web_server(state: Arc<AppState>, host: &str, port: u16) -> Result<SocketAddr, String> {
    let addr = parse_bind_addr(host, port)?;
    let settings = state.settings();
    let dist_dir = if !settings.frontend_dist_dir.trim().is_empty() {
        Some(PathBuf::from(settings.frontend_dist_dir))
    } else {
        crate::config::detect_frontend_dist()
    };

    let mut guard = state.web_server.lock().await;
    if let Some(existing) = guard.as_ref() {
        if !existing.task.is_finished() && existing.addr == addr && existing.dist_dir == dist_dir {
            return Ok(existing.addr);
        }
    }
    if let Some(prev) = guard.take() {
        shutdown_web_handle(prev).await;
    }

    let mut last_err = None;
    let mut listener = None;
    for attempt in 0..6 {
        match tokio::net::TcpListener::bind(addr).await {
            Ok(l) => {
                listener = Some(l);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && attempt < 5 => {
                last_err = Some(e);
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            Err(e) => {
                last_err = Some(e);
                break;
            }
        }
    }
    let listener = listener.ok_or_else(|| {
        format!(
            "failed binding WebUI on {addr}: {}",
            last_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "unknown bind error".to_string())
        )
    })?;
    let bound = listener.local_addr().map_err(|e| e.to_string())?;

    let router = build_router(state.clone(), dist_dir.clone());
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let logs_dir = state.paths.logs_dir.clone();
    let task = tokio::spawn(async move {
        if let Err(e) = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = rx.await;
        })
        .await
        {
            tracing::error!("WebUI server error on {bound}: {e}");
            let _ = crate::diagnostics::append_error_log(
                &logs_dir,
                "web",
                &format!("WebUI server error on {bound}: {e}"),
                None,
                Some("phase=serve"),
            );
        }
    });

    *guard = Some(crate::state::WebServerHandle {
        addr: bound,
        dist_dir,
        shutdown: tx,
        task,
    });

    Ok(bound)
}

pub async fn stop_web_server(state: &AppState) {
    let prev = state.web_server.lock().await.take();
    if let Some(handle) = prev {
        shutdown_web_handle(handle).await;
    }
}

async fn api_health() -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "ok": true,
            "service": "zeroquota",
            "version": env!("CARGO_PKG_VERSION"),
            "hostname": detect_hostname(),
        })),
    )
}

async fn api_network_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(json!({ "online": state.get_network_status() }))
}

async fn api_get_metrics(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let metrics = tokio::task::spawn_blocking(move || state.sample_app_metrics())
        .await
        .unwrap_or_default();
    Json(metrics)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultPasswordReq {
    password: String,
}

async fn api_vault_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.vault.status())
}

async fn api_vault_migration_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.get_vault_migration_status())
}

async fn api_vault_unlock(
    State(state): State<Arc<AppState>>,
    Json(req): Json<VaultPasswordReq>,
) -> impl IntoResponse {
    match state.unlock_vault_from(req.password, true).await {
        Ok(status) => Json(status).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

async fn api_vault_lock(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.lock_vault().await {
        Ok(status) => Json(status).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

fn desktop_only_err(action: &str) -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(ApiError {
            error: format!("{action} is only allowed directly from the Desktop app."),
        }),
    )
        .into_response()
}

fn redact_settings_for_web(mut s: AppSettings) -> AppSettings {
    s.web_token = String::new();
    s.proxy_url = String::new();
    s.exiftool_path = String::new();
    s.cache_dir = String::new();
    s.frontend_dist_dir = String::new();
    s
}

async fn api_vault_enable_password(
    State(_state): State<Arc<AppState>>,
) -> impl IntoResponse {
    desktop_only_err("Setting a vault password")
}

async fn api_vault_change_password(
    State(_state): State<Arc<AppState>>,
) -> impl IntoResponse {
    desktop_only_err("Changing the vault password")
}

async fn api_vault_disable_password(
    State(_state): State<Arc<AppState>>,
) -> impl IntoResponse {
    desktop_only_err("Disabling the vault password")
}

async fn api_vault_enable_encryption(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    desktop_only_err("Changing encryption settings")
}

async fn api_vault_disable_encryption(
    State(_state): State<Arc<AppState>>,
) -> impl IntoResponse {
    desktop_only_err("Disabling encryption")
}

async fn api_vault_update_policy(
    State(_state): State<Arc<AppState>>,
) -> impl IntoResponse {
    desktop_only_err("Updating vault policy")
}

/// Remote vault reset via WebUI is intentionally forbidden to prevent remote-wipe attacks.
async fn api_vault_reset(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    desktop_only_err("Vault reset")
}

async fn api_vault_discard_recovery(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    desktop_only_err("Discarding recovery data")
}

async fn api_list_accounts(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.db.list_accounts() {
        Ok(list) => Json(list).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
struct HealthQuery {
    email: Option<String>,
}

async fn api_check_account_health(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HealthQuery>,
) -> impl IntoResponse {
    match state.check_account_health(q.email.as_deref()).await {
        Ok(status) => Json(status).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManualAccountReq {
    oauth_token: Option<String>,
    web_cookies: Option<String>,
}

async fn api_add_account_manual(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ManualAccountReq>,
) -> impl IntoResponse {
    let settings = state.settings();
    let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
    let mut email = String::new();
    let mut has_mobile = None;
    let mut has_web = None;

    if let Some(tok) = req.oauth_token.as_deref().filter(|s| !s.trim().is_empty()) {
        match state.uploader.creds_add_stdin(tok.trim(), proxy).await {
            Ok(em) => {
                email = em;
                has_mobile = Some(true);
            }
            Err(e) => return bad_req(format!("oauth_token exchange failed: {e}")).into_response(),
        }
    }

    if let Some(cookies) = req.web_cookies.as_deref().filter(|s| !s.trim().is_empty()) {
        match GooglePhotosRpcClient::bootstrap_from_cookies(cookies.trim(), proxy).await {
            Ok(client) => {
                if email.is_empty() {
                    email = client.wiz.account.clone();
                }
                if !email.is_empty() {
                    let stored = StoredWebSession {
                        cookie_header: cookies.trim().to_string(),
                        wiz: client.wiz,
                        accounts_cookie_header: None,
                        fife_cookie_header: None,
                    };
                    if let Err(e) = state.secrets.save_web_session(&email, &stored) {
                        return internal_err(e.to_string()).into_response();
                    }
                    has_web = Some(true);
                }
            }
            Err(e) => return bad_req(format!("web cookie bootstrap failed: {e}")).into_response(),
        }
    }

    if email.is_empty() {
        return bad_req("Provide oauthToken or webCookies to sign in").into_response();
    }
    if has_mobile == Some(true)
        && has_web.is_none()
        && state.link_web_session_from_mobile(&email).await.is_ok()
    {
        has_web = Some(true);
    }
    let _ = state.db.upsert_account(&email, has_mobile, has_web, true);
    state.emit("auth:complete", json!({ "email": email }));
    Json(json!({ "email": email, "hasMobileAuth": has_mobile.unwrap_or(false), "hasWebSession": has_web.unwrap_or(false) })).into_response()
}

#[derive(Deserialize)]
struct EmailReq {
    email: String,
}

async fn api_set_active_account(
    State(state): State<Arc<AppState>>,
    Json(req): Json<EmailReq>,
) -> impl IntoResponse {
    let switching = state
        .active_email()
        .ok()
        .is_some_and(|cur| !cur.eq_ignore_ascii_case(&req.email));
    if switching {
        let snap = state.queue_snapshot();
        if matches!(snap.status.as_str(), "running" | "waiting_network") {
            let _ = state.pause_queue();
        }
        state.reclaim_pause.store(true, Ordering::Relaxed);
        state.emit("reclaim:updated", json!({ "pausedBySwitch": true }));
    }
    let _ = state.uploader.creds_set(&req.email).await;
    match state.db.set_active_account(&req.email) {
        Ok(()) => {
            state.lock_locked_folder();
            state.emit("account:switched", json!({ "email": req.email }));
            let st = state.clone();
            tokio::spawn(async move {
                let _ = st.smart_resync_library(30_000, true).await;
            });
            Json(json!({ "ok": true })).into_response()
        }
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
struct OptionalEmailQuery {
    email: Option<String>,
}

async fn api_export_accounts(
    State(state): State<Arc<AppState>>,
    Query(q): Query<OptionalEmailQuery>,
) -> impl IntoResponse {
    match crate::account_io::build_export_bundle(&state, q.email.as_deref()) {
        Ok(bundle) => Json(bundle).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

#[derive(Deserialize)]
struct ImportJsonReq {
    json: String,
}

async fn api_import_accounts(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ImportJsonReq>,
) -> impl IntoResponse {
    match crate::account_io::import_accounts_from_json(&state, &req.json).await {
        Ok(rep) => Json(rep).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

async fn api_remove_account(
    State(state): State<Arc<AppState>>,
    Query(req): Query<EmailReq>,
) -> impl IntoResponse {
    let _ = state.uploader.creds_remove(&req.email).await;
    let _ = state.secrets.delete_web_session(&req.email);
    state.purge_account_runtime(&req.email).await;
    match state.db.remove_account(&req.email) {
        Ok(()) => {
            let _ = state.flush_db_if_dirty(true);
            let next_active = state.active_email().ok();
            if let Some(ref next) = next_active {
                let _ = state.uploader.creds_set(next).await;
            }
            state.emit(
                "account:switched",
                json!({ "email": next_active.unwrap_or_default() }),
            );
            Json(json!({ "ok": true })).into_response()
        }
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_get_quota(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(_) => return Json(json!({ "totalUsed": 0, "totalAvailable": 0, "usedByGphotos": 0 })).into_response(),
    };
    if let Ok(rpc) = state.rpc_client_for(&email) {
        if let Ok(q) = rpc.get_storage_quota().await {
            let _ = state.db.update_account_quota(&email, q.total_used, q.total_available, q.used_by_gphotos);
            return Json(q).into_response();
        }
    }
    match state.db.active_account() {
        Ok(Some(a)) => Json(json!({
            "totalUsed": a.total_used,
            "totalAvailable": a.total_available,
            "usedByGphotos": a.used_by_gphotos,
        }))
        .into_response(),
        _ => Json(json!({ "totalUsed": 0, "totalAvailable": 0, "usedByGphotos": 0 })).into_response(),
    }
}

async fn api_query_photos(
    State(state): State<Arc<AppState>>,
    Query(mut filter): Query<PhotoFilter>,
) -> impl IntoResponse {
    if filter.account_email.is_none() {
        let Ok(email) = state.active_email() else {
            return Json(crate::db::PhotoQueryResult::default()).into_response();
        };
        filter.account_email = Some(email);
    }
    match state.db.query_photos(&filter) {
        Ok(res) => Json(res).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_sync_library(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.manual_sync_library(false).await {
        Ok(payload) => Json(payload).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
struct RefreshQuery {
    refresh: Option<u8>,
    email: Option<String>,
}

async fn api_get_quota_details(
    State(state): State<Arc<AppState>>,
    Query(q): Query<RefreshQuery>,
) -> impl IntoResponse {
    match state
        .get_quota_details_for(q.email.as_deref(), q.refresh.unwrap_or(0) != 0)
        .await
    {
        Ok(d) => Json(d).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MediaKeyQuery {
    media_key: String,
}

async fn api_photo_details(
    State(state): State<Arc<AppState>>,
    Query(q): Query<MediaKeyQuery>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    match state.get_photo_details_cached(&email, &q.media_key).await {
        Ok(d) => Json(d).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_cache_stats(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.cache_stats())
}

async fn api_cache_clear(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    desktop_only_err("Clearing host cache")
}

async fn api_cache_set_dir(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    desktop_only_err("Changing host cache directory")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShareMediaReq {
    media_key: Option<String>,
    local_path: Option<String>,
    filename: Option<String>,
    #[serde(default)]
    provider: String,
    #[serde(default)]
    expiry: String,
    job_id: Option<String>,
}

async fn api_share_media(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ShareMediaReq>,
) -> impl IntoResponse {
    match state
        .share_media(
            req.media_key.as_deref(),
            req.local_path.as_deref(),
            req.filename.as_deref(),
            &req.provider,
            &req.expiry,
            req.job_id.as_deref(),
        )
        .await
    {
        Ok(res) => Json(res).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

async fn api_download_original(
    State(state): State<Arc<AppState>>,
    AxumPath(media_key): AxumPath<String>,
) -> Response {
    match state.fetch_original_response(&media_key).await {
        Ok((resp, filename)) => {
            let ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_string();
            let safe_name: String = filename
                .chars()
                .map(|c| match c {
                    '"' | '\\' | '/' | '\r' | '\n' => '_',
                    _ => c,
                })
                .collect();
            let disp = format!("attachment; filename=\"{safe_name}\"");
            let mut b = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, ct)
                .header(header::CONTENT_DISPOSITION, disp);
            if let Some(len) = resp.content_length() {
                b = b.header(header::CONTENT_LENGTH, len.to_string());
            }
            use futures_util::StreamExt;
            let dl_lim = state.bandwidth.download.clone();
            let throttled_stream = resp.bytes_stream().then(move |chunk_res| {
                let lim = dl_lim.clone();
                async move {
                    if let Ok(ref bytes) = chunk_res {
                        lim.consume(bytes.len()).await;
                    }
                    chunk_res
                }
            });
            b.body(axum::body::Body::from_stream(throttled_stream))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
        Err(e) => (StatusCode::BAD_GATEWAY, Json(ApiError { error: e })).into_response(),
    }
}

#[derive(Deserialize)]
struct ThumbQuery {
    w: Option<u32>,
    h: Option<u32>,
    crop: Option<u8>,
    full: Option<u8>,
}

async fn api_thumb(
    State(state): State<Arc<AppState>>,
    AxumPath(media_key): AxumPath<String>,
    Query(q): Query<ThumbQuery>,
) -> Response {
    let w = q.w.unwrap_or(280);
    let h = q.h.unwrap_or(280);
    let crop = q.crop.unwrap_or(1) != 0;
    let full = q.full.unwrap_or(0) != 0;
    match state.fetch_or_cache_thumb(&media_key, w, h, crop, full).await {
        Ok((bytes, mime)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime),
                (
                    header::CACHE_CONTROL,
                    if full {
                        "private, max-age=60".to_string()
                    } else {
                        "private, max-age=180".to_string()
                    },
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
struct LocalMediaQuery {
    path: String,
    thumb: Option<u8>,
}

async fn api_local_media(Query(q): Query<LocalMediaQuery>) -> Response {
    let thumb = q.thumb.unwrap_or(1) != 0;
    match crate::state::read_local_media_preview(&q.path, thumb).await {
        Ok((bytes, mime)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime),
                (header::CACHE_CONTROL, "private, max-age=300".to_string()),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn api_media_stream(
    State(state): State<Arc<AppState>>,
    AxumPath(media_key): AxumPath<String>,
    req: Request,
) -> Response {
    let range = req
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    match state.fetch_media_stream(&media_key, range.as_deref()).await {
        Ok((status, ct, cr, ar, bytes)) => {
            let mut resp = Response::builder()
                .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
                .header(header::CONTENT_TYPE, ct)
                .header(header::CONTENT_LENGTH, bytes.len().to_string());
            if let Some(v) = cr {
                resp = resp.header(header::CONTENT_RANGE, v);
            }
            if let Some(v) = ar {
                resp = resp.header(header::ACCEPT_RANGES, v);
            }
            resp.body(axum::body::Body::from(bytes))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeysReq {
    dedup_keys: Vec<String>,
    media_keys: Option<Vec<String>>,
}

async fn api_trash_photos(
    State(state): State<Arc<AppState>>,
    Json(req): Json<KeysReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let dks = req.dedup_keys.clone();
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dks.clone();
            async move { rpc.move_items_to_trash(&dks).await }
        })
        .await
    {
        Ok(()) => {
            if let Some(mks) = req.media_keys {
                let _ = state.db.delete_media_by_keys(&mks);
                state.invalidate_photo_details(&mks).await;
            }
            Json(json!({ "ok": true, "trashed": req.dedup_keys.len() })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimestampReq {
    dedup_key: String,
    media_key: Option<String>,
    timestamp_sec: i64,
    timezone_sec: i64,
}

async fn api_set_timestamp(
    State(state): State<Arc<AppState>>,
    Json(req): Json<TimestampReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let dk = req.dedup_key;
    let ts = req.timestamp_sec;
    let tz = req.timezone_sec;
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let dk = dk.clone();
            async move { rpc.set_items_timestamp(&[(dk, ts, tz)]).await }
        })
        .await
    {
        Ok(()) => {
            if let Some(mk) = req.media_key.filter(|s| !s.is_empty()) {
                let _ = state.db.update_media_timestamp(&mk, ts * 1000, tz * 1000);
                state.invalidate_photo_details(&[mk]).await;
            } else {
                state.clear_photo_details_cache().await;
            }
            Json(json!({ "ok": true })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FavoriteReq {
    dedup_keys: Vec<String>,
    media_keys: Option<Vec<String>>,
    favorite: bool,
}

async fn api_set_favorite(
    State(state): State<Arc<AppState>>,
    Json(req): Json<FavoriteReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let dks = req.dedup_keys;
    let fav = req.favorite;
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dks.clone();
            async move { rpc.set_favorite(&dks, fav).await }
        })
        .await
    {
        Ok(()) => {
            if let Some(mks) = req.media_keys {
                let _ = state.db.set_media_favorite(&mks, fav);
                state.invalidate_photo_details(&mks).await;
            }
            Json(json!({ "ok": true })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveReq {
    dedup_keys: Vec<String>,
    media_keys: Option<Vec<String>>,
    archived: bool,
}

async fn api_set_archive(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ArchiveReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let dks = req.dedup_keys;
    let arch = req.archived;
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let dks = dks.clone();
            async move { rpc.set_archive(&dks, arch).await }
        })
        .await
    {
        Ok(()) => {
            if let Some(mks) = req.media_keys {
                let _ = state.db.set_media_archived(&mks, arch);
                state.invalidate_photo_details(&mks).await;
            }
            Json(json!({ "ok": true })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DescriptionReq {
    dedup_key: String,
    description: String,
}

async fn api_set_description(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DescriptionReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let dk = req.dedup_key;
    let desc = req.description;
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let dk = dk.clone();
            let desc = desc.clone();
            async move { rpc.set_item_description(&dk, &desc).await }
        })
        .await
    {
        Ok(()) => {
            state.clear_photo_details_cache().await;
            Json(json!({ "ok": true })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
struct CreateAlbumReq {
    name: String,
}

async fn api_create_album(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateAlbumReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let name = req.name.trim().to_string();
    if name.is_empty() {
        return bad_req("Album name cannot be empty").into_response();
    }
    let name_rpc = name.clone();
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let n = name_rpc.clone();
            async move { rpc.create_album(&n).await }
        })
        .await
    {
        Ok(album_key) => {
            let _ = state.db.upsert_albums(
                &email,
                &[crate::rpc::types::Album {
                    media_key: album_key.clone(),
                    title: Some(name.clone()),
                    item_count: Some(0),
                    ..Default::default()
                }],
            );
            Json(json!({ "albumKey": album_key, "title": name })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddAlbumReq {
    media_keys: Vec<String>,
    album_key: Option<String>,
    album_name: Option<String>,
}

async fn api_add_to_album(
    State(state): State<Arc<AppState>>,
    Json(req): Json<AddAlbumReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let alb_key = match (req.album_key, req.album_name) {
        (Some(k), _) if !k.is_empty() => k,
        (_, Some(name)) if !name.trim().is_empty() => {
            let trimmed = name.trim().to_string();
            let n_rpc = trimmed.clone();
            match state
                .rpc_with_refresh(&email, move |rpc| {
                    let n = n_rpc.clone();
                    async move { rpc.create_album(&n).await }
                })
                .await
            {
                Ok(k) => {
                    let _ = state.db.upsert_albums(
                        &email,
                        &[crate::rpc::types::Album {
                            media_key: k.clone(),
                            title: Some(trimmed),
                            item_count: Some(0),
                            ..Default::default()
                        }],
                    );
                    k
                }
                Err(e) => return internal_err(e).into_response(),
            }
        }
        _ => return bad_req("Provide albumKey or albumName").into_response(),
    };
    let is_shared = state.db.is_album_shared(&alb_key).unwrap_or(false);
    let mks_rpc = req.media_keys.clone();
    let ak_rpc = alb_key.clone();
    match state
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
        .await
    {
        Ok(()) => {
            let _ = state.db.add_items_to_album_local(&alb_key, &req.media_keys);
            state.invalidate_photo_details(&req.media_keys).await;
            Json(json!({ "ok": true, "albumKey": alb_key })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteAlbumReq {
    album_key: String,
}

async fn api_delete_album(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DeleteAlbumReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let ak_rpc = req.album_key.clone();
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let ak = ak_rpc.clone();
            async move { rpc.delete_album(&ak).await }
        })
        .await
    {
        Ok(()) => {
            let _ = state.db.delete_album_local(&req.album_key);
            state.clear_photo_details_cache().await;
            Json(json!({ "ok": true })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageIdQuery {
    page_id: Option<String>,
}

async fn api_list_trash_items(
    State(state): State<Arc<AppState>>,
    Query(q): Query<PageIdQuery>,
) -> impl IntoResponse {
    match state.list_trash_page_enriched(q.page_id).await {
        Ok(page) => Json(page).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_get_trash_cache(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.get_trash_cache().await {
        Ok(snap) => Json(snap).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_restore_trash_items(
    State(state): State<Arc<AppState>>,
    Json(req): Json<KeysReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let count = req.dedup_keys.len();
    let dks = req.dedup_keys;
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let d = dks.clone();
            async move { rpc.restore_from_trash(&d).await }
        })
        .await
    {
        Ok(()) => {
            state.invalidate_locked_folder_cache(&email);
            let st = state.clone();
            tokio::spawn(async move {
                let _ = st.smart_resync_library(0, false).await;
            });
            Json(json!({ "ok": true, "count": count })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_delete_trash_permanently(
    State(state): State<Arc<AppState>>,
    Json(req): Json<KeysReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let count = req.dedup_keys.len();
    let dks = req.dedup_keys;
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let d = dks.clone();
            async move { rpc.delete_permanently_from_trash(&d).await }
        })
        .await
    {
        Ok(()) => Json(json!({ "ok": true, "count": count })).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_restore_all_trash(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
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
        match state
            .rpc_with_refresh(&email, move |rpc| {
                let p = pid_req.clone();
                async move { rpc.get_trash_items(p.as_deref()).await }
            })
            .await
        {
            Ok(page) => {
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
            Err(e) => return internal_err(e).into_response(),
        }
    }
    if all_dks.is_empty() {
        return Json(json!({ "ok": true, "count": 0 })).into_response();
    }
    let total = all_dks.len();
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let d = all_dks.clone();
            async move { rpc.restore_from_trash(&d).await }
        })
        .await
    {
        Ok(()) => {
            state.update_sidebar_trash_badge(&email, 0, false).await;
            Json(json!({ "ok": true, "count": total })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_empty_trash(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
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
        match state
            .rpc_with_refresh(&email, move |rpc| {
                let p = pid_req.clone();
                async move { rpc.get_trash_items(p.as_deref()).await }
            })
            .await
        {
            Ok(page) => {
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
            Err(e) => return internal_err(e).into_response(),
        }
    }
    if all_dks.is_empty() {
        return Json(json!({ "ok": true, "count": 0 })).into_response();
    }
    let total = all_dks.len();
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let d = all_dks.clone();
            async move { rpc.delete_permanently_from_trash(&d).await }
        })
        .await
    {
        Ok(()) => {
            state.update_sidebar_trash_badge(&email, 0, false).await;
            Json(json!({ "ok": true, "count": total })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

fn locked_folder_err(msg: String) -> (StatusCode, Json<ApiError>) {
    if msg == crate::state::LOCKED_FOLDER_PASSWORD_REQUIRED {
        (StatusCode::LOCKED, Json(ApiError { error: msg }))
    } else {
        internal_err(msg)
    }
}

#[derive(Deserialize)]
struct LockedUnlockReq {
    password: String,
}

#[derive(Deserialize)]
struct LockedPresenceReq {
    away: bool,
}

async fn api_locked_folder_access_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.locked_folder_access_status())
}

async fn api_unlock_locked_folder(
    State(state): State<Arc<AppState>>,
    Json(req): Json<LockedUnlockReq>,
) -> impl IntoResponse {
    match state.unlock_locked_folder(&req.password, true).await {
        Ok(st) => Json(st).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

async fn api_lock_locked_folder(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    state.lock_locked_folder();
    Json(state.locked_folder_access_status())
}

async fn api_locked_folder_presence(
    State(state): State<Arc<AppState>>,
    Json(req): Json<LockedPresenceReq>,
) -> impl IntoResponse {
    Json(state.set_locked_folder_presence(req.away))
}

async fn api_list_locked_folder_items(
    State(state): State<Arc<AppState>>,
    Query(q): Query<PageIdQuery>,
) -> impl IntoResponse {
    match state.list_locked_folder_page_enriched(q.page_id).await {
        Ok(page) => Json(page).into_response(),
        Err(e) => locked_folder_err(e).into_response(),
    }
}

#[derive(Deserialize, Default)]
struct SidebarBadgesQuery {
    #[serde(default)]
    probe: bool,
}

async fn api_get_sidebar_badges(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SidebarBadgesQuery>,
) -> impl IntoResponse {
    match state.get_sidebar_badges(q.probe).await {
        Ok(b) => Json(b).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_get_locked_folder_cache(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.get_locked_folder_cache().await {
        Ok(snap) => Json(snap).into_response(),
        Err(e) => locked_folder_err(e).into_response(),
    }
}

async fn api_sync_locked_folder(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.sync_locked_folder_full().await {
        Ok(snap) => Json(snap).into_response(),
        Err(e) => locked_folder_err(e).into_response(),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ProbeLockedQuotaReq {
    #[serde(default)]
    rescan_all: bool,
    #[serde(default)]
    media_keys: Option<Vec<String>>,
}

async fn api_probe_locked_folder_quota(
    State(state): State<Arc<AppState>>,
    body: Option<Json<ProbeLockedQuotaReq>>,
) -> impl IntoResponse {
    let req = body.map(|b| b.0).unwrap_or_default();
    match state
        .probe_locked_folder_quota(req.rescan_all, req.media_keys)
        .await
    {
        Ok(res) => Json(res).into_response(),
        Err(e) => locked_folder_err(e).into_response(),
    }
}

async fn api_stop_locked_folder_quota_probe(
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    state.stop_locked_folder_quota_probe();
    Json(json!({ "ok": true })).into_response()
}

async fn api_smart_reclaim_locked_folder(
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    match state.smart_reclaim_locked_folder().await {
        Ok(job) => Json(job).into_response(),
        Err(e) => locked_folder_err(e).into_response(),
    }
}

async fn api_get_pending_relock_count(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.get_pending_relock_count() {
        Ok(count) => Json(json!({ "count": count })).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_recover_pending_relock(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.recover_pending_relock().await {
        Ok(res) => Json(res).into_response(),
        Err(e) => locked_folder_err(e).into_response(),
    }
}

async fn api_move_to_locked_folder(
    State(state): State<Arc<AppState>>,
    Json(req): Json<KeysReq>,
) -> impl IntoResponse {
    match state
        .move_to_locked_folder_with_progress(req.dedup_keys, req.media_keys)
        .await
    {
        Ok(count) => Json(json!({ "ok": true, "count": count })).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_remove_from_locked_folder(
    State(state): State<Arc<AppState>>,
    Json(req): Json<KeysReq>,
) -> impl IntoResponse {
    match state
        .remove_from_locked_folder_with_progress(req.dedup_keys)
        .await
    {
        Ok(count) => {
            let st = state.clone();
            tokio::spawn(async move {
                let _ = st.smart_resync_library(0, false).await;
            });
            Json(json!({ "ok": true, "count": count })).into_response()
        }
        Err(e) => locked_folder_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveFromAlbumReq {
    album_key: String,
    media_keys: Vec<String>,
}

async fn api_remove_from_album(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RemoveFromAlbumReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let is_shared = state.db.is_album_shared(&req.album_key).unwrap_or(false);
    let ak_rpc = req.album_key.clone();
    let mks_rpc = req.media_keys.clone();
    match state
        .rpc_with_refresh(&email, move |rpc| {
            let ak = ak_rpc.clone();
            let mks = mks_rpc.clone();
            async move { rpc.remove_items_from_album(&ak, &mks, is_shared).await }
        })
        .await
    {
        Ok(()) => {
            let _ = state
                .db
                .remove_items_from_album_local(&req.album_key, &req.media_keys);
            state.invalidate_photo_details(&req.media_keys).await;
            Json(json!({ "ok": true })).into_response()
        }
        Err(e) => internal_err(e).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientErrorReq {
    source: String,
    message: String,
    stack: Option<String>,
    context: Option<String>,
    client_meta: Option<String>,
}

async fn api_report_error(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ClientErrorReq>,
) -> impl IntoResponse {
    let rep = crate::diagnostics::build_error_report(
        &state.paths.logs_dir,
        &req.source,
        &req.message,
        &req.message,
        req.stack.as_deref(),
        req.context.as_deref(),
        req.client_meta.as_deref(),
    );
    Json(rep).into_response()
}

async fn api_list_albums(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let Ok(email) = state.active_email() else {
        return Json(Vec::<crate::db::AlbumRecord>::new()).into_response();
    };
    match state.db.list_albums(Some(&email)) {
        Ok(list) => Json(list).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadReq {
    paths: Vec<String>,
    album: Option<String>,
    date_from_filename: Option<bool>,
}

async fn api_save_edited_photo(
    State(state): State<Arc<AppState>>,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let mut source_media_key = String::new();
    let mut mode = "copy".to_string();
    let mut preserve_metadata = true;
    let mut filename = "edited.jpg".to_string();
    let mut image_bytes: Vec<u8> = Vec::new();

    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "sourceMediaKey" => {
                if let Ok(t) = field.text().await {
                    source_media_key = t.trim().to_string();
                }
            }
            "mode" => {
                if let Ok(t) = field.text().await {
                    let v = t.trim().to_ascii_lowercase();
                    if !v.is_empty() {
                        mode = v;
                    }
                }
            }
            "preserveMetadata" => {
                if let Ok(t) = field.text().await {
                    let v = t.trim().to_ascii_lowercase();
                    preserve_metadata = !(v == "false" || v == "0" || v == "no");
                }
            }
            "file" => {
                if let Some(fn_raw) = field.file_name() {
                    if !fn_raw.trim().is_empty() {
                        filename = fn_raw.trim().to_string();
                    }
                }
                match field.bytes().await {
                    Ok(b) => image_bytes = b.to_vec(),
                    Err(e) => return bad_req(format!("failed reading image bytes: {e}")).into_response(),
                }
            }
            _ => {}
        }
    }

    if source_media_key.is_empty() {
        return bad_req("missing sourceMediaKey").into_response();
    }
    if image_bytes.is_empty() {
        return bad_req("missing image file").into_response();
    }

    match state
        .save_edited_photo(&source_media_key, &filename, image_bytes, &mode, preserve_metadata)
        .await
    {
        Ok(res) => Json(res).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_find_duplicates(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let db = state.db.clone();
    match tokio::task::spawn_blocking(move || db.find_duplicate_groups(&email)).await {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => internal_err(e.to_string()).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_duplicate_summary(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let db = state.db.clone();
    match tokio::task::spawn_blocking(move || db.get_duplicate_summary(&email)).await {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => internal_err(e.to_string()).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_upload_multipart(
    State(state): State<Arc<AppState>>,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let uploads_root = state.paths.data_dir.join("web_uploads");
    let prune_root = uploads_root.clone();
    tokio::task::spawn_blocking(move || prune_old_web_uploads(&prune_root));

    let batch_dir = uploads_root.join(uuid::Uuid::new_v4().to_string());
    if let Err(e) = tokio::fs::create_dir_all(&batch_dir).await {
        return internal_err(format!("failed creating upload dir: {e}")).into_response();
    }

    let mut album: Option<String> = None;
    let mut lock_after_upload = false;
    let mut saved_paths: Vec<PathBuf> = Vec::new();
    let mut used_names: std::collections::HashSet<String> = std::collections::HashSet::new();

    while let Ok(Some(mut field)) = multipart.next_field().await {
        let field_name = field.name().unwrap_or("").to_string();
        if field_name == "album" {
            if let Ok(txt) = field.text().await {
                let t = txt.trim().to_string();
                if !t.is_empty() {
                    album = Some(t);
                }
            }
            continue;
        }
        if field_name == "lockAfterUpload" {
            if let Ok(txt) = field.text().await {
                let t = txt.trim();
                lock_after_upload = t == "1" || t.eq_ignore_ascii_case("true");
            }
            continue;
        }
        let raw_name = field
            .file_name()
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("upload_{}.bin", uuid::Uuid::new_v4().simple()));
        let base_name = sanitize_upload_filename(&raw_name);
        let mut final_name = base_name.clone();
        if used_names.contains(&final_name.to_ascii_lowercase()) {
            let p = std::path::Path::new(&base_name);
            let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
            let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("");
            let mut idx = 1usize;
            loop {
                let candidate = if ext.is_empty() {
                    format!("{stem}_{idx}")
                } else {
                    format!("{stem}_{idx}.{ext}")
                };
                if !used_names.contains(&candidate.to_ascii_lowercase()) {
                    final_name = candidate;
                    break;
                }
                idx += 1;
            }
        }
        used_names.insert(final_name.to_ascii_lowercase());
        let dest = batch_dir.join(&final_name);

        let mut file = match tokio::fs::File::create(&dest).await {
            Ok(f) => f,
            Err(e) => return internal_err(format!("failed creating file: {e}")).into_response(),
        };
        let mut wrote_any = false;
        while let Ok(Some(chunk)) = field.chunk().await {
            if chunk.is_empty() {
                continue;
            }
            wrote_any = true;
            if let Err(e) = file.write_all(&chunk).await {
                let _ = tokio::fs::remove_file(&dest).await;
                return internal_err(format!("failed writing upload chunk: {e}")).into_response();
            }
        }
        let _ = file.flush().await;
        if wrote_any {
            saved_paths.push(dest);
        } else {
            let _ = tokio::fs::remove_file(&dest).await;
        }
    }

    if saved_paths.is_empty() {
        let _ = tokio::fs::remove_dir_all(&batch_dir).await;
        return bad_req("no files received").into_response();
    }

    let snap = state.enqueue_upload_paths_to(
        saved_paths,
        if lock_after_upload { None } else { album },
        "web_upload",
        None,
        Some(email),
        lock_after_upload,
    );
    Json(snap).into_response()
}

async fn api_upload_paths(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UploadReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let settings = state.settings();
    let mut opts = settings.to_upload_options(Some(email), req.album);
    if let Some(dff) = req.date_from_filename {
        opts.date_from_filename = dff;
    }
    let paths: Vec<PathBuf> = req.paths.into_iter().map(PathBuf::from).collect();
    match state.uploader.upload_paths(&paths, &opts).await {
        Ok(summary) => {
            state.emit("upload:done", serde_json::to_value(&summary).unwrap_or(json!({})));
            Json(summary).into_response()
        }
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_get_queue(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let email = state.active_email().ok();
    Json(state.queue_snapshot_for(email.as_deref()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnqueueReq {
    paths: Vec<String>,
    album: Option<String>,
    #[serde(default)]
    lock_after_upload: bool,
}

async fn api_enqueue_queue(
    State(state): State<Arc<AppState>>,
    Json(req): Json<EnqueueReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let paths: Vec<PathBuf> = req.paths.into_iter().map(PathBuf::from).collect();
    Json(state.enqueue_upload_paths_to(
        paths,
        req.album,
        "manual",
        None,
        Some(email),
        req.lock_after_upload,
    ))
    .into_response()
}

async fn api_pause_queue(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.pause_queue())
}

async fn api_resume_queue(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.resume_queue())
}

async fn api_stop_queue(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.stop_queue())
}

async fn api_clear_queue(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let Ok(email) = state.active_email() else {
        return Json(state.queue_snapshot_for(None));
    };
    Json(state.clear_queue(Some(&email)))
}

async fn api_list_reclaim_jobs(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let Ok(email) = state.active_email() else {
        return Json(Vec::<crate::db::ReclaimJobRecord>::new()).into_response();
    };
    match state.db.list_reclaim_jobs(Some(&email)) {
        Ok(j) => Json(j).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
struct RenameJobReq {
    name: String,
}

async fn api_rename_reclaim_job(
    State(state): State<Arc<AppState>>,
    AxumPath(job_id): AxumPath<String>,
    Json(req): Json<RenameJobReq>,
) -> impl IntoResponse {
    match state.db.rename_reclaim_job(&job_id, &req.name) {
        Ok(Some(job)) => {
            state.emit("reclaim:updated", json!({ "jobId": job.id, "name": job.name }));
            Json(job).into_response()
        }
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "error": "Reclaim job not found" }))).into_response(),
        Err(crate::db::DbError::Invalid(msg)) => bad_req(msg).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_delete_reclaim_job(
    State(state): State<Arc<AppState>>,
    AxumPath(job_id): AxumPath<String>,
) -> impl IntoResponse {
    match state.db.delete_reclaim_job(&job_id) {
        Ok(deleted) => {
            if deleted {
                state.emit("reclaim:updated", json!({ "jobId": job_id, "deleted": true }));
            }
            Json(json!({ "deleted": deleted })).into_response()
        }
        Err(crate::db::DbError::Invalid(msg)) => bad_req(msg).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_clear_reclaim_jobs(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let Ok(email) = state.active_email() else {
        return Json(json!({ "deleted": 0 })).into_response();
    };
    match state.db.clear_reclaim_jobs(Some(&email)) {
        Ok(deleted) => {
            state.emit("reclaim:updated", json!({ "cleared": deleted }));
            Json(json!({ "deleted": deleted })).into_response()
        }
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobIdReq {
    job_id: String,
    skip_trash_check: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReclaimStartReq {
    media_keys: Option<Vec<String>>,
    force_all: Option<bool>,
}

async fn api_reclaim_start(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ReclaimStartReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    match state.secrets.load_web_session(&email) {
        Ok(Some(_)) => {}
        Ok(None) => return bad_req(format!("No web session saved for {email}. Sign in via Google first.")).into_response(),
        Err(e) => return bad_req(e.to_string()).into_response(),
    }
    // Pre-flight reconcile so stale already-reclaimed keys don't trigger VrseUb error 5.
    let _ = state.reconcile_space_consuming_after_reclaim(&email).await;
    let job = match reclaimer::create_job_from_space_consuming(&state.db, &email, req.media_keys.as_deref()) {
        Ok(j) => j,
        Err(e) => return bad_req(e.to_string()).into_response(),
    };
    if let Err(e) = state.spawn_reclaim_job(job.id.clone(), false, false) {
        return bad_req(e).into_response();
    }
    Json(job).into_response()
}

async fn api_reclaim_start_locked(
    State(state): State<Arc<AppState>>,
    body: Option<Json<ReclaimStartReq>>,
) -> impl IntoResponse {
    let (keys, force_all) = match body {
        Some(Json(r)) => (r.media_keys, r.force_all.unwrap_or(false)),
        None => (None, false),
    };
    match state.start_locked_folder_reclaim(keys, force_all).await {
        Ok(job) => Json(job).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

async fn api_reclaim_pause(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    state.interrupt_reclaim_pause();
    Json(json!({ "ok": true }))
}

async fn api_reclaim_stop(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    state.interrupt_reclaim_stop();
    Json(json!({ "ok": true }))
}

async fn api_reclaim_resume(
    State(state): State<Arc<AppState>>,
    Json(req): Json<JobIdReq>,
) -> impl IntoResponse {
    match state.spawn_reclaim_job(req.job_id, false, false) {
        Ok(status) => Json(json!({ "ok": true, "status": status })).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

async fn api_reclaim_finalize(
    State(state): State<Arc<AppState>>,
    Json(req): Json<JobIdReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    match state.secrets.load_web_session(&email) {
        Ok(Some(_)) => {}
        Ok(None) => return bad_req(format!("No web session saved for {email}. Sign in via Google first.")).into_response(),
        Err(e) => return bad_req(e.to_string()).into_response(),
    }
    let _run_guard = match state.try_acquire_reclaim_job(&req.job_id) {
        Ok(Some(g)) => g,
        Ok(None) => {
            return match state.db.get_reclaim_job(&req.job_id) {
                Ok(Some(job)) => Json(job).into_response(),
                Ok(None) => bad_req(format!("job not found: {}", req.job_id)).into_response(),
                Err(e) => internal_err(e.to_string()).into_response(),
            };
        }
        Err(e) => return bad_req(e).into_response(),
    };
    if let Ok(Some(existing)) = state.db.get_reclaim_job(&req.job_id) {
        if existing.status == "cancelled" {
            return bad_req("This job was permanently cancelled and cannot be resumed.").into_response();
        }
    }
    state.reclaim_pause.store(false, Ordering::Relaxed);
    state.reclaim_stop.store(false, Ordering::Relaxed);
    let mut interrupt_rx = state.reclaim_interrupt_rx();
    let cloud = LiveReclaimCloudClient::new(state.clone(), email.clone());
    let settings = state.settings();
    let concurrency = crate::config::OPTIMAL_UPLOAD_THREADS as usize;
    let mut opts = settings.to_upload_options(Some(email), None);
    opts.use_quota = false;
    opts.saver = false;
    opts.recursive = false;
    opts.delete_from_host = false;
    let st_cb = state.clone();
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
    let finalize_res = tokio::select! {
        biased;
        _ = interrupt_rx.changed() => {
            let is_cancel = state.reclaim_stop.load(Ordering::Relaxed);
            return match state.finalize_interrupted_reclaim(&req.job_id, is_cancel) {
                Ok(job) => Json(job).into_response(),
                Err(e) => internal_err(e).into_response(),
            };
        }
        r = reclaimer::run_reclaim_finalize(
            &state.db,
            &cloud,
            state.uploader.as_ref(),
            &req.job_id,
            req.skip_trash_check.unwrap_or(false),
            &opts,
            state.reclaim_pause.clone(),
            state.reclaim_stop.clone(),
            concurrency,
            Some(cb),
        ) => r,
    };
    match finalize_res
    {
        Ok(job) => {
            let _ = state.flush_db_if_dirty(true);
            if job.status == "done"
                || (job.status == "completed_with_errors" && job.completed_items > 0)
            {
                if let Ok(em) = state.active_email() {
                    let _ = state.reconcile_space_consuming_after_reclaim(&em).await;
                }
            }
            let _ = state.flush_db_if_dirty(true);
            state.emit("reclaim:updated", json!({ "jobId": req.job_id }));
            if job.status == "done" {
                state.maybe_trigger_reclaim_power_action(&req.job_id);
            }
            Json(job).into_response()
        }
        Err(e) => {
            let _ = state.flush_db_if_dirty(true);
            internal_err(e.to_string()).into_response()
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PowerActionReq {
    action: String,
    scope: Option<String>,
}

async fn api_get_reclaim_power_action(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.get_reclaim_power_action())
}

async fn api_set_reclaim_power_action(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PowerActionReq>,
) -> impl IntoResponse {
    match state.set_reclaim_power_action(&req.action, req.scope.as_deref().unwrap_or("this_job")) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

async fn api_cancel_reclaim_power_action(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.cancel_reclaim_power_action())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobQuery {
    job_id: String,
}

async fn api_list_reclaim_items(
    State(state): State<Arc<AppState>>,
    Query(q): Query<JobQuery>,
) -> impl IntoResponse {
    match state.db.list_reclaim_items(&q.job_id) {
        Ok(items) => Json(items).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_get_reclaim_staging_stats(
    State(state): State<Arc<AppState>>,
    AxumPath(job_id): AxumPath<String>,
) -> impl IntoResponse {
    let stats = reclaimer::get_job_staging_stats(&state.paths.reclaim_staging_dir, &job_id);
    Json(stats).into_response()
}

async fn api_cleanup_reclaim_staging(
    State(state): State<Arc<AppState>>,
    AxumPath(job_id): AxumPath<String>,
) -> impl IntoResponse {
    match reclaimer::cleanup_job_staging(&state.db, &state.paths.reclaim_staging_dir, &job_id) {
        Ok((deleted_files, freed_bytes)) => {
            Json(json!({ "deletedFiles": deleted_files, "freedBytes": freed_bytes })).into_response()
        }
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_list_sync_folders(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let Ok(email) = state.active_email() else {
        return Json(Vec::<SyncFolderRecord>::new()).into_response();
    };
    match state.db.list_sync_folders(Some(&email)) {
        Ok(list) => Json(list).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_add_sync_folder(
    State(state): State<Arc<AppState>>,
    Json(mut rec): Json<SyncFolderRecord>,
) -> impl IntoResponse {
    if rec.id.is_empty() {
        rec.id = uuid::Uuid::new_v4().to_string();
    }
    if rec.account_email.is_empty() {
        rec.account_email = state.active_email().unwrap_or_default();
    }
    if let Err(e) = state.db.add_sync_folder(&rec) {
        return internal_err(e.to_string()).into_response();
    }
    let _ = state.sync_manager.reload_watches(&state.db).await;
    Json(rec).into_response()
}

#[derive(Deserialize)]
struct ToggleReq {
    id: String,
    enabled: bool,
}

async fn api_toggle_sync_folder(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ToggleReq>,
) -> impl IntoResponse {
    let _ = state.db.set_sync_folder_enabled(&req.id, req.enabled);
    let _ = state.sync_manager.reload_watches(&state.db).await;
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
struct IdQuery {
    id: String,
}

async fn api_remove_sync_folder(
    State(state): State<Arc<AppState>>,
    Query(q): Query<IdQuery>,
) -> impl IntoResponse {
    let _ = state.db.remove_sync_folder(&q.id);
    let _ = state.sync_manager.reload_watches(&state.db).await;
    Json(json!({ "ok": true }))
}

async fn api_scan_sync_folder(
    State(state): State<Arc<AppState>>,
    Json(q): Json<IdQuery>,
) -> impl IntoResponse {
    let folders = state.db.list_sync_folders(None).unwrap_or_default();
    let Some(folder) = folders.into_iter().find(|f| f.id == q.id) else {
        return bad_req("Sync folder not found").into_response();
    };
    let album = if folder.create_album {
        std::path::Path::new(&folder.folder_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
    } else {
        None
    };
    let snap = state.enqueue_upload_paths(
        vec![PathBuf::from(folder.folder_path)],
        album,
        "autosync",
        Some(folder.id),
        Some(folder.account_email),
    );
    Json(snap).into_response()
}

async fn api_sync_history(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let Ok(email) = state.active_email() else {
        return Json(Vec::<crate::db::SyncHistoryRecord>::new()).into_response();
    };
    match state.db.list_sync_history(Some(&email), 100) {
        Ok(list) => Json(list).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_delete_sync_history_entry(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<i64>,
) -> impl IntoResponse {
    match state.db.delete_sync_history_entry(id) {
        Ok(deleted) => Json(json!({ "deleted": deleted })).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_clear_sync_history(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let Ok(email) = state.active_email() else {
        return Json(json!({ "deleted": 0 })).into_response();
    };
    match state.db.clear_sync_history(Some(&email)) {
        Ok(deleted) => Json(json!({ "deleted": deleted })).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_takeout_runs(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let Ok(email) = state.active_email() else {
        return Json(Vec::<crate::db::TakeoutRunRecord>::new()).into_response();
    };
    match state.db.list_takeout_runs(Some(&email)) {
        Ok(list) => Json(list).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_delete_takeout_run(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> impl IntoResponse {
    match state.db.delete_takeout_run(&id) {
        Ok(deleted) => Json(json!({ "deleted": deleted })).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_clear_takeout_runs(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let Ok(email) = state.active_email() else {
        return Json(json!({ "deleted": 0 })).into_response();
    };
    match state.db.clear_takeout_runs(Some(&email)) {
        Ok(deleted) => Json(json!({ "deleted": deleted })).into_response(),
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TakeoutReq {
    source_path: String,
    dry_run: Option<bool>,
}

async fn api_takeout_import(
    State(state): State<Arc<AppState>>,
    Json(req): Json<TakeoutReq>,
) -> impl IntoResponse {
    let email = match state.active_email() {
        Ok(e) => e,
        Err(e) => return bad_req(e).into_response(),
    };
    let settings = state.settings();
    let mut opts = settings.to_upload_options(Some(email.clone()), None);
    opts.recursive = true;
    opts.delete_from_host = false;
    opts.date_from_filename = true;
    let et = state.exiftool_path();
    let st_ev = state.clone();
    let progress_cb: crate::takeout::TakeoutProgressCallback = Arc::new(move |ev| {
        st_ev.emit(
            "takeout:progress",
            serde_json::to_value(&ev).unwrap_or(json!({})),
        );
    });
    match run_smart_takeout_import_with_progress(
        &state.db,
        state.uploader.as_ref(),
        et.as_deref(),
        &state.paths.takeout_staging_dir,
        &PathBuf::from(req.source_path),
        &email,
        settings.default_timezone_offset_hours,
        &opts,
        req.dry_run.unwrap_or(false),
        Some(progress_cb),
    )
    .await
    {
        Ok(rep) => {
            state.emit("takeout:done", serde_json::to_value(&rep).unwrap_or(json!({})));
            Json(rep).into_response()
        }
        Err(e) => internal_err(e.to_string()).into_response(),
    }
}

async fn api_get_settings(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(redact_settings_for_web(state.settings()))
}

#[derive(Deserialize)]
struct ToggleAutoSyncReq {
    enabled: bool,
}

async fn api_scan_all_sync_folders(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.scan_all_enabled_folders() {
        Ok(snap) => Json(snap).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_toggle_auto_sync(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ToggleAutoSyncReq>,
) -> impl IntoResponse {
    match state.set_auto_sync_enabled(req.enabled).await {
        Ok(settings) => Json(redact_settings_for_web(settings)).into_response(),
        Err(e) => internal_err(e).into_response(),
    }
}

async fn api_save_settings(
    State(state): State<Arc<AppState>>,
    Json(mut settings): Json<AppSettings>,
) -> impl IntoResponse {
    let prev = state.settings();
    // WebUI can only modify safe viewing/upload preferences; preserve all host, network,
    // WebUI access, storage, update, and security fields from the host configuration.
    settings.web_enabled = prev.web_enabled;
    settings.web_host = prev.web_host;
    settings.web_port = prev.web_port;
    settings.web_token = prev.web_token;
    settings.web_tunnel_enabled = prev.web_tunnel_enabled;
    settings.web_tunnel_provider = prev.web_tunnel_provider;
    settings.web_public_url = prev.web_public_url;
    settings.auto_start_enabled = prev.auto_start_enabled;
    settings.os_notifications_enabled = prev.os_notifications_enabled;
    settings.proxy_url = prev.proxy_url;
    settings.exiftool_path = prev.exiftool_path;
    settings.download_limit_kbps = prev.download_limit_kbps;
    settings.upload_limit_kbps = prev.upload_limit_kbps;
    settings.delete_from_host = prev.delete_from_host;
    settings.auto_check_updates = prev.auto_check_updates;
    settings.skipped_update_version = prev.skipped_update_version;
    settings.cache_dir = prev.cache_dir;
    settings.cache_max_size_mb = prev.cache_max_size_mb;
    settings.frontend_dist_dir = prev.frontend_dist_dir;
    settings.locked_folder_protect_enabled = prev.locked_folder_protect_enabled;
    settings.locked_folder_auto_lock_secs = prev.locked_folder_auto_lock_secs;

    if let Err(e) = state.persist_settings(&settings) {
        return internal_err(e).into_response();
    }
    if settings.auto_sync_enabled {
        let _ = state.start_auto_sync().await;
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
    Json(redact_settings_for_web(settings)).into_response()
}

async fn api_tools_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (et_path, et_ver) = state.cached_exiftool_version();
    let gotohp_path = crate::uploader::detect_gotohp_binary();
    Json(json!({
        "appVersion": crate::updater::CURRENT_VERSION,
        "exiftoolPath": et_path.map(|_| "available".to_string()),
        "exiftoolVersion": et_ver,
        "gotohpPath": gotohp_path.map(|_| "available".to_string()),
        "syncRunning": state.sync_manager.is_running(),
        "dataDir": "",
        "lanIps": Vec::<String>::new(),
        "hostname": detect_hostname(),
    }))
}

async fn api_tunnel_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.get_tunnel_status())
}

async fn api_tunnel_start(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    desktop_only_err("Starting the HTTPS tunnel")
}

async fn api_tunnel_stop(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    desktop_only_err("Stopping the HTTPS tunnel")
}

async fn api_check_updates(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let settings = state.settings();
    let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
    match crate::updater::check_github_update(proxy).await {
        Ok(info) => Json(info).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

async fn api_get_reinstall_info(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let settings = state.settings();
    let proxy = (!settings.proxy_url.trim().is_empty()).then_some(settings.proxy_url.as_str());
    match crate::updater::get_reinstall_release(proxy).await {
        Ok(info) => Json(info).into_response(),
        Err(e) => bad_req(e).into_response(),
    }
}

async fn api_get_web_clients(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(state.get_web_clients()),
    )
}

async fn api_clear_web_clients(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    desktop_only_err("Clearing connected device history")
}

async fn api_disconnect_web_client(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    desktop_only_err("Disconnecting WebUI clients")
}

async fn api_unblock_web_client(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    desktop_only_err("Unblocking WebUI clients")
}

struct WsClientGuard {
    state: Arc<AppState>,
    id: String,
}

impl Drop for WsClientGuard {
    fn drop(&mut self) {
        self.state.disconnect_web_client_ws(&self.id);
    }
}

async fn api_ws(
    State(state): State<Arc<AppState>>,
    req: Request,
) -> Response {
    let (mut parts, _body) = req.into_parts();
    let ws = match <WebSocketUpgrade as axum::extract::FromRequestParts<Arc<AppState>>>::from_request_parts(
        &mut parts,
        &state,
    )
    .await
    {
        Ok(w) => w,
        Err(e) => return e.into_response(),
    };
    let peer_ip = parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip());
    let (cid, _, _, _, _) =
        resolve_client_identity(&parts.headers, parts.uri.query(), peer_ip);
    if state.is_web_client_blocked(&cid) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(ApiError {
                error: "session_disconnected".into(),
            }),
        )
            .into_response();
    }
    let client_id = record_client_from_parts(
        &state,
        &parts.headers,
        parts.uri.query(),
        peer_ip,
        true,
    );
    ws.on_upgrade(move |socket| handle_ws(state, socket, client_id))
}

async fn handle_ws(state: Arc<AppState>, mut socket: WebSocket, client_id: String) {
    let _guard = WsClientGuard {
        state: state.clone(),
        id: client_id.clone(),
    };
    let mut rx = state.events_tx.subscribe();
    let mut sync_rx = state.sync_tx.subscribe();
    let mut kick_rx = state.web_client_kick_tx.subscribe();
    loop {
        tokio::select! {
            Ok(kicked_id) = kick_rx.recv() => {
                if kicked_id == client_id {
                    let msg = json!({
                        "kind": "web:session_disconnected",
                        "payload": { "reason": "session_disconnected" }
                    })
                    .to_string();
                    let _ = socket.send(Message::Text(msg.into())).await;
                    let _ = socket.send(Message::Close(None)).await;
                    break;
                }
            }
            Ok(ev) = rx.recv() => {
                // Never forward sensitive library/account/transfer events while vault is locked.
                if state.vault.is_locked()
                    && !matches!(ev.kind.as_str(), "vault:status_changed" | "vault:migration_progress")
                {
                    continue;
                }
                if let Ok(txt) = serde_json::to_string(&ev) {
                    if socket.send(Message::Text(txt.into())).await.is_err() {
                        break;
                    }
                }
            }
            Ok(sev) = sync_rx.recv() => {
                if state.vault.is_locked() {
                    continue;
                }
                let txt = json!({ "kind": "sync:event", "payload": sev }).to_string();
                if socket.send(Message::Text(txt.into())).await.is_err() {
                    break;
                }
            }
            msg = socket.recv() => {
                if msg.is_none() {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AppPaths;
    use crate::db::Database;
    use crate::uploader::MockUploadEngine;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    #[tokio::test]
    async fn test_web_api_health_and_photos() {
        let tmp = tempfile::tempdir().unwrap();
        let state = AppState::for_tests(
            AppPaths::from_base_dir(tmp.path()),
            Database::open_in_memory().unwrap(),
            Arc::new(MockUploadEngine),
        );
        let app = build_router(state, None);

        let res = app
            .clone()
            .oneshot(Request::builder().uri("/api/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json["ok"], true);
        assert_eq!(json["service"], "zeroquota");
        assert!(json["hostname"].as_str().is_some_and(|s| !s.is_empty()));

        // Preflight from ZeroQuota Connect PWA Hub on GitHub Pages + PNA header
        let preflight = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::OPTIONS)
                    .uri("/api/health")
                    .header("origin", "https://khanhnguyen9872.github.io")
                    .header("access-control-request-method", "GET")
                    .header("access-control-request-private-network", "true")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            preflight
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("https://khanhnguyen9872.github.io")
        );
        assert_eq!(
            preflight
                .headers()
                .get("access-control-allow-private-network")
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );

        let res = app
            .oneshot(Request::builder().uri("/api/photos").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn test_non_loopback_requires_token() {
        let tmp = tempfile::tempdir().unwrap();
        let state = AppState::for_tests(
            AppPaths::from_base_dir(tmp.path()),
            Database::open_in_memory().unwrap(),
            Arc::new(MockUploadEngine),
        );
        let mut s = state.settings();
        s.web_host = "0.0.0.0".to_string();
        s.web_token = String::new();
        state.db.save_settings(&s).unwrap();

        let app = build_router(state.clone(), None);
        let unauth = app
            .clone()
            .oneshot(Request::builder().uri("/api/photos").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        s.web_token = "secret123".to_string();
        state.db.save_settings(&s).unwrap();
        let ok = app
            .oneshot(
                Request::builder()
                    .uri("/api/photos")
                    .header(header::AUTHORIZATION, "Bearer secret123")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn test_non_loopback_locked_vault_preserves_web_token_and_blocks_data() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = AppPaths::from_base_dir(tmp.path());
        let state = AppState::for_tests(
            paths.clone(),
            Database::open_in_memory().unwrap(),
            Arc::new(MockUploadEngine),
        );
        let mut s = state.settings();
        s.web_enabled = true;
        s.web_host = "0.0.0.0".to_string();
        s.web_token = "lan-secret-token".to_string();
        state.persist_settings(&s).unwrap();
        state.enable_vault_password("strongPass123").unwrap();

        let locked = state.lock_vault().await.unwrap();
        assert!(locked.locked);

        let app = build_router(state.clone(), None);

        // 1. Vault status succeeds with valid webToken even when locked on 0.0.0.0
        let st_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/vault/status")
                    .header(header::AUTHORIZATION, "Bearer lan-secret-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(st_res.status(), StatusCode::OK);
        let st_body = st_res.into_body().collect().await.unwrap().to_bytes();
        let st_json: serde_json::Value = serde_json::from_slice(&st_body).unwrap();
        assert_eq!(st_json["locked"], true);

        // 2. All data endpoints & remote vault reset are blocked while vault is locked
        for path in ["/api/photos", "/api/accounts"] {
            let blocked = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(path)
                        .header(header::AUTHORIZATION, "Bearer lan-secret-token")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(blocked.status(), StatusCode::LOCKED, "expected 423 for {path}");
        }
        let reset_blocked = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/vault/reset")
                    .header(header::AUTHORIZATION, "Bearer lan-secret-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reset_blocked.status(), StatusCode::LOCKED);

        // 3. Unlock via WebUI API works with valid webToken + password
        let unlock_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/vault/unlock")
                    .header(header::AUTHORIZATION, "Bearer lan-secret-token")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"password":"strongPass123"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unlock_res.status(), StatusCode::OK);

        // 4. Even when unlocked, remote /api/vault/reset from WebUI is strictly 403 Forbidden
        let reset_forbidden = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/vault/reset")
                    .header(header::AUTHORIZATION, "Bearer lan-secret-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reset_forbidden.status(), StatusCode::FORBIDDEN);

        // 4. Data endpoints work again once unlocked
        let ok_res = app
            .oneshot(
                Request::builder()
                    .uri("/api/accounts")
                    .header(header::AUTHORIZATION, "Bearer lan-secret-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn test_web_server_idempotent_restart_and_clean_stop() {
        assert_eq!(
            parse_bind_addr("localhost", 47821).unwrap(),
            "127.0.0.1:47821".parse().unwrap()
        );
        assert_eq!(
            parse_bind_addr("", 47821).unwrap(),
            "127.0.0.1:47821".parse().unwrap()
        );
        assert_eq!(
            parse_bind_addr("[::1]", 47821).unwrap(),
            "[::1]:47821".parse().unwrap()
        );
        assert_eq!(
            parse_bind_addr("0.0.0.0", 47821).unwrap(),
            "0.0.0.0:47821".parse().unwrap()
        );
        assert!(parse_bind_addr("not-an-ip", 47821).is_err());

        let tmp = tempfile::tempdir().unwrap();
        let paths = AppPaths::from_base_dir(tmp.path());
        let state = AppState::for_tests(
            paths,
            Database::open_in_memory().unwrap(),
            Arc::new(MockUploadEngine),
        );
        let probe = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);

        let bound1 = start_web_server(state.clone(), "127.0.0.1", port).await.unwrap();
        assert_eq!(bound1.port(), port);
        assert!(state.is_web_server_running().await);

        let client = reqwest::Client::new();
        let health_url = format!("http://127.0.0.1:{port}/api/health");
        assert_eq!(client.get(&health_url).send().await.unwrap().status(), StatusCode::OK);

        // Simulate boot -> unlock calling start_web_server again on the same address immediately
        let bound2 = start_web_server(state.clone(), "127.0.0.1", port).await.unwrap();
        assert_eq!(bound2, bound1);
        assert!(state.is_web_server_running().await);
        assert_eq!(client.get(&health_url).send().await.unwrap().status(), StatusCode::OK);

        // Force an actual stop + rebind restart (127.0.0.1 -> 0.0.0.0 on the exact same port)
        let bound3 = start_web_server(state.clone(), "0.0.0.0", port).await.unwrap();
        assert_eq!(bound3, format!("0.0.0.0:{port}").parse::<SocketAddr>().unwrap());
        assert!(state.is_web_server_running().await);
        assert_eq!(client.get(&health_url).send().await.unwrap().status(), StatusCode::OK);

        // Stop must wait for the listener task to exit so rebind succeeds cleanly.
        drop(client);
        stop_web_server(&state).await;
        assert!(!state.is_web_server_running().await);
        let mut rebound = Err(std::io::Error::new(
            std::io::ErrorKind::AddrInUse,
            "not attempted",
        ));
        for _ in 0..10 {
            match tokio::net::TcpListener::bind(bound3).await {
                Ok(l) => {
                    rebound = Ok(l);
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                    rebound = Err(e);
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                Err(e) => {
                    rebound = Err(e);
                    break;
                }
            }
        }
        assert!(rebound.is_ok(), "port should be released after stop_web_server: {rebound:?}");
    }

    #[tokio::test]
    async fn test_web_clients_tracking_and_ua_parsing() {
        let (name, dtype, browser, os) = parse_user_agent_device(
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
            "pwa",
        );
        assert_eq!(name, "iPhone · Safari PWA");
        assert_eq!(dtype, "mobile");
        assert_eq!(browser, "Safari");
        assert_eq!(os, "iOS");

        let (name2, dtype2, browser2, os2) = parse_user_agent_device(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
            "web",
        );
        assert_eq!(name2, "Windows · Edge");
        assert_eq!(dtype2, "desktop");
        assert_eq!(browser2, "Edge");
        assert_eq!(os2, "Windows");

        let mut hm = HeaderMap::new();
        hm.insert("cf-connecting-ip", HeaderValue::from_static("203.0.113.9"));
        let (ip, tunnel) = extract_client_ip(&hm, Some("127.0.0.1".parse().unwrap()));
        assert_eq!(ip, "203.0.113.9");
        assert!(tunnel);

        let tmp = tempfile::tempdir().unwrap();
        let state = AppState::for_tests(
            AppPaths::from_base_dir(tmp.path()),
            Database::open_in_memory().unwrap(),
            Arc::new(MockUploadEngine),
        );
        let mut s = state.settings();
        s.web_host = "127.0.0.1".to_string();
        s.web_token = "tok-123".to_string();
        state.db.save_settings(&s).unwrap();

        let app = build_router(state.clone(), None);
        let _ = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/accounts")
                    .header(header::AUTHORIZATION, "Bearer tok-123")
                    .header("x-zq-client-id", "iphone-abc1")
                    .header("x-zq-client-mode", "pwa")
                    .header(
                        header::USER_AGENT,
                        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1",
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        // /api/web/clients itself does not register a fake client entry
        let list_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/web/clients")
                    .header(header::AUTHORIZATION, "Bearer tok-123")
                    .header("x-zq-client-id", "hub-observer")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(list_res.status(), StatusCode::OK);
        let body = list_res.into_body().collect().await.unwrap().to_bytes();
        let snap: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(snap["clients"].as_array().unwrap().len(), 1);
        assert_eq!(snap["clients"][0]["id"], "iphone-abc1");
        assert_eq!(snap["clients"][0]["deviceName"], "iPhone · Safari PWA");
        assert_eq!(snap["clients"][0]["connected"], true);

        // Kick disconnects and blocks the client until explicitly unblocked on Desktop
        let kicked = state.kick_web_client("iphone-abc1");
        assert!(kicked.clients.iter().any(|c| c.id == "iphone-abc1" && c.blocked && !c.connected));
        let blocked_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/accounts")
                    .header(header::AUTHORIZATION, "Bearer tok-123")
                    .header("x-zq-client-id", "iphone-abc1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(blocked_res.status(), StatusCode::UNAUTHORIZED);
        let bb = blocked_res.into_body().collect().await.unwrap().to_bytes();
        let bj: serde_json::Value = serde_json::from_slice(&bb).unwrap();
        assert_eq!(bj["error"], "session_disconnected");

        // Clearing inactive via Desktop keeps blocked clients so they stay kicked
        let after_clear = state.clear_inactive_web_clients();
        assert_eq!(after_clear.clients.len(), 1);
        assert!(after_clear.clients[0].blocked);

        // Unblocking allows the client again
        let unblocked = state.unblock_web_client("iphone-abc1");
        assert!(!unblocked.clients[0].blocked);
        let ok_again = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/accounts")
                    .header(header::AUTHORIZATION, "Bearer tok-123")
                    .header("x-zq-client-id", "iphone-abc1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_again.status(), StatusCode::OK);

        // Clearing inactive devices via WebUI is forbidden (Desktop only)
        let cleared = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::DELETE)
                    .uri("/api/web/clients")
                    .header(header::AUTHORIZATION, "Bearer tok-123")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cleared.status(), StatusCode::FORBIDDEN);
        let csnap = state.clear_inactive_web_clients();
        assert_eq!(csnap.clients.len(), 0);
    }

    #[tokio::test]
    async fn test_webui_restricts_host_and_security_endpoints() {
        let tmp = tempfile::tempdir().unwrap();
        let state = AppState::for_tests(
            AppPaths::from_base_dir(tmp.path()),
            Database::open_in_memory().unwrap(),
            Arc::new(MockUploadEngine),
        );
        let mut s = state.settings();
        s.web_host = "0.0.0.0".to_string();
        s.web_port = 47825;
        s.web_token = "secret-tok".to_string();
        s.proxy_url = "http://127.0.0.1:7890".to_string();
        s.cache_dir = "D:\\private-cache".to_string();
        s.exiftool_path = "C:\\tools\\exiftool.exe".to_string();
        s.delete_from_host = false;
        s.locked_folder_protect_enabled = true;
        s.cache_max_size_mb = 4096;
        state.db.save_settings(&s).unwrap();

        let app = build_router(state.clone(), None);
        for (method, path) in [
            (Method::POST, "/api/vault/password/enable"),
            (Method::POST, "/api/vault/password/change"),
            (Method::POST, "/api/vault/password/disable"),
            (Method::POST, "/api/vault/encryption/enable"),
            (Method::POST, "/api/vault/encryption/disable"),
            (Method::POST, "/api/vault/policy"),
            (Method::POST, "/api/vault/reset"),
            (Method::POST, "/api/vault/recovery/discard"),
            (Method::POST, "/api/cache/clear"),
            (Method::POST, "/api/cache/dir"),
            (Method::POST, "/api/tunnel/start"),
            (Method::POST, "/api/tunnel/stop"),
            (Method::DELETE, "/api/web/clients"),
        ] {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(path)
                        .header(header::AUTHORIZATION, "Bearer secret-tok")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "expected 403 for {path}");
        }

        // GET /api/settings redacts host secrets & filesystem paths
        let get_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/settings")
                    .header(header::AUTHORIZATION, "Bearer secret-tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(get_res.status(), StatusCode::OK);
        let gb = get_res.into_body().collect().await.unwrap().to_bytes();
        let gj: serde_json::Value = serde_json::from_slice(&gb).unwrap();
        assert_eq!(gj["webToken"], "");
        assert_eq!(gj["proxyUrl"], "");
        assert_eq!(gj["cacheDir"], "");
        assert_eq!(gj["exiftoolPath"], "");

        // POST /api/settings updates allowed prefs while preserving host/security fields
        let mut attempt = s.clone();
        attempt.language = "vi".to_string();
        attempt.use_quota = true;
        attempt.web_token = "hijacked".to_string();
        attempt.web_port = 9999;
        attempt.delete_from_host = true;
        attempt.locked_folder_protect_enabled = false;
        attempt.cache_max_size_mb = 500;
        let save_res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/settings")
                    .header(header::AUTHORIZATION, "Bearer secret-tok")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(serde_json::to_vec(&attempt).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(save_res.status(), StatusCode::OK);
        let saved = state.db.get_settings().unwrap();
        assert_eq!(saved.language, "vi");
        assert!(saved.use_quota);
        assert_eq!(saved.web_token, "secret-tok");
        assert_eq!(saved.web_port, 47825);
        assert!(!saved.delete_from_host);
        assert!(saved.locked_folder_protect_enabled);
        assert_eq!(saved.cache_max_size_mb, 4096);
    }
}
