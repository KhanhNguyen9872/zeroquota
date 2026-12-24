use futures_util::StreamExt;
use regex::Regex;
use reqwest::header::{COOKIE, CONTENT_TYPE, ORIGIN, REFERER, USER_AGENT};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

use super::parser;
use super::types::*;
use crate::db::Database;

const DEFAULT_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, thiserror::Error)]
pub enum RpcError {
    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("missing WIZ_global_data field: {0}")]
    Bootstrap(String),
    #[error("RPC {rpcid} rejected (code={code:?}): {message}")]
    Api {
        rpcid: String,
        code: Option<i64>,
        message: String,
        retryable: bool,
    },
    #[error("database error: {0}")]
    Db(#[from] crate::db::DbError),
}

impl RpcError {
    /// Returns `true` when the failure looks like an expired web session / CSRF (`at`) token
    /// so callers can silently re-mint cookies from the saved mobile credential and retry once.
    pub fn is_auth_error(&self) -> bool {
        match self {
            RpcError::Bootstrap(_) => true,
            RpcError::Api { code, message, .. } => {
                if matches!(code, Some(400 | 401 | 403)) {
                    return true;
                }
                let m = message.to_lowercase();
                [
                    "no wrb.fr envelope",
                    "malformed wrb.fr",
                    "http 401",
                    "http 403",
                ]
                .iter()
                .any(|k| m.contains(k))
            }
            _ => false,
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    pub phase: String,
    pub pages: usize,
    pub items: usize,
    pub enriched: usize,
    pub albums: usize,
}

#[derive(Clone)]
pub struct GooglePhotosRpcClient {
    http: reqwest::Client,
    cookie_header: String,
    pub wiz: WizSession,
    download_limiter: Option<std::sync::Arc<crate::bandwidth::BandwidthLimiter>>,
    upload_limiter: Option<std::sync::Arc<crate::bandwidth::BandwidthLimiter>>,
}

pub(crate) fn build_batch_media_info_payload(media_keys: &[String]) -> Value {
    let mapped: Vec<Vec<&str>> = media_keys.iter().map(|k| vec![k.as_str()]).collect();
    // Exact 36-element GPTK v3.3.2 EWgK9e field mask: 24 nulls, [], 10 nulls, []
    // (`[]` must be at indices 24 and 35 so Google returns quota flags [takesUpSpace, spaceTaken, isOriginalQuality]).
    json!([[[mapped], [[
        null, null, null, null, null, null, null, null, null, null, null, null,
        null, null, null, null, null, null, null, null, null, null, null, null,
        [],
        null, null, null, null, null, null, null, null, null, null,
        []
    ]]]])
}

pub(crate) fn build_permanent_delete_payload(dedup_keys: &[String]) -> Value {
    json!([null, 2, dedup_keys, 2])
}

pub(crate) fn build_move_to_locked_payload(dedup_keys: &[String]) -> Value {
    json!([dedup_keys, []])
}

pub(crate) fn build_remove_from_locked_payload(dedup_keys: &[String]) -> Value {
    json!([dedup_keys])
}

impl GooglePhotosRpcClient {
    pub fn new(cookie_header: String, wiz: WizSession, proxy_url: Option<&str>) -> Result<Self, RpcError> {
        let mut builder = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .tcp_nodelay(true)
            .pool_max_idle_per_host(32)
            .http2_adaptive_window(true)
            .user_agent(DEFAULT_UA);
        if let Some(p) = proxy_url {
            if !p.trim().is_empty() {
                builder = builder.proxy(reqwest::Proxy::all(p.trim())?);
            }
        }
        Ok(Self {
            http: builder.build()?,
            cookie_header,
            wiz,
            download_limiter: None,
            upload_limiter: None,
        })
    }

    pub fn with_download_limiter(
        mut self,
        limiter: std::sync::Arc<crate::bandwidth::BandwidthLimiter>,
    ) -> Self {
        self.download_limiter = Some(limiter);
        self
    }

    pub fn with_upload_limiter(
        mut self,
        limiter: std::sync::Arc<crate::bandwidth::BandwidthLimiter>,
    ) -> Self {
        self.upload_limiter = Some(limiter);
        self
    }

    pub fn cookie_header(&self) -> &str {
        &self.cookie_header
    }

    /// Fetches `target_url` (e.g. `https://photos.google.com/lockedfolder`) using session cookies
    /// and extracts `WIZ_global_data` (including `Dbw5Ud` / `rapt` when present).
    pub async fn bootstrap_from_cookies_at(
        cookie_header: &str,
        target_url: &str,
        proxy_url: Option<&str>,
    ) -> Result<Self, RpcError> {
        let mut builder = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(30))
            .tcp_nodelay(true)
            .pool_max_idle_per_host(32)
            .http2_adaptive_window(true)
            .redirect(reqwest::redirect::Policy::limited(5))
            .user_agent(DEFAULT_UA);
        if let Some(p) = proxy_url {
            if !p.trim().is_empty() {
                builder = builder.proxy(reqwest::Proxy::all(p.trim())?);
            }
        }
        let http = builder.build()?;
        let html = http
            .get(target_url)
            .header(COOKIE, cookie_header)
            .send()
            .await?
            .error_for_status()?
            .text()
            .await?;

        let wiz = parse_wiz_global_data(&html)?;
        Ok(Self {
            http,
            cookie_header: cookie_header.to_string(),
            wiz,
            download_limiter: None,
            upload_limiter: None,
        })
    }

    /// Fetches `https://photos.google.com/` using session cookies and extracts `WIZ_global_data`.
    pub async fn bootstrap_from_cookies(cookie_header: &str, proxy_url: Option<&str>) -> Result<Self, RpcError> {
        Self::bootstrap_from_cookies_at(cookie_header, "https://photos.google.com/", proxy_url).await
    }

    pub async fn call_rpc(&self, rpcid: &str, request_data: Value) -> Result<Value, RpcError> {
        self.call_rpc_with_source_path(rpcid, request_data, "/").await
    }

    pub async fn call_rpc_with_source_path(
        &self,
        rpcid: &str,
        request_data: Value,
        source_path: &str,
    ) -> Result<Value, RpcError> {
        let payload_str = serde_json::to_string(&request_data).unwrap_or_else(|_| "[]".into());
        let wrapped = json!([[[rpcid, payload_str, null, "generic"]]]);
        let wrapped_str = serde_json::to_string(&wrapped).unwrap();

        let body = format!(
            "f.req={}&at={}&",
            urlencoding::encode(&wrapped_str),
            urlencoding::encode(&self.wiz.at)
        );

        let sp = if source_path.is_empty() { "/" } else { source_path };
        let mut query = format!(
            "rpcids={}&source-path={}&f.sid={}&bl={}&pageId=none&rt=c",
            urlencoding::encode(rpcid),
            urlencoding::encode(sp),
            urlencoding::encode(&self.wiz.f_sid),
            urlencoding::encode(&self.wiz.bl)
        );
        if let Some(rapt) = &self.wiz.rapt {
            if !rapt.is_empty() {
                query.push_str(&format!("&rapt={}", urlencoding::encode(rapt)));
            }
        }

        let path = if self.wiz.path.is_empty() {
            "/_/PhotosUi/"
        } else {
            &self.wiz.path
        };
        let url = format!("https://photos.google.com{path}data/batchexecute?{query}");
        let referer = format!("https://photos.google.com{sp}");

        let mut last_err: Option<RpcError> = None;
        for attempt in 1..=3u64 {
            let res = self
                .http
                .post(&url)
                .header(COOKIE, &self.cookie_header)
                .header(CONTENT_TYPE, "application/x-www-form-urlencoded;charset=UTF-8")
                .header(ORIGIN, "https://photos.google.com")
                .header(REFERER, &referer)
                .header(USER_AGENT, DEFAULT_UA)
                .body(body.clone())
                .send()
                .await;

            match res {
                Ok(resp) => {
                    if let Some(ref lim) = self.upload_limiter {
                        lim.record(body.len());
                    }
                    if !resp.status().is_success() {
                        last_err = Some(RpcError::Api {
                            rpcid: rpcid.to_string(),
                            code: Some(resp.status().as_u16() as i64),
                            message: format!("HTTP {}", resp.status()),
                            retryable: true,
                        });
                    } else {
                        let text = resp.text().await?;
                        if let Some(ref lim) = self.download_limiter {
                            lim.record(text.len());
                        }
                        match parser::extract_wrb_payload(&text, rpcid) {
                            Ok(val) => return Ok(val),
                            Err((message, code, retryable)) => {
                                let err = RpcError::Api {
                                    rpcid: rpcid.to_string(),
                                    code,
                                    message,
                                    retryable,
                                };
                                if !retryable {
                                    return Err(err);
                                }
                                last_err = Some(err);
                            }
                        }
                    }
                }
                Err(e) => {
                    last_err = Some(RpcError::Http(e));
                }
            }

            if attempt < 3 {
                tokio::time::sleep(Duration::from_millis(1500 * attempt)).await;
            }
        }

        Err(last_err.unwrap_or_else(|| RpcError::Api {
            rpcid: rpcid.to_string(),
            code: None,
            message: "unknown RPC failure".into(),
            retryable: true,
        }))
    }

    pub async fn get_storage_quota(&self) -> Result<StorageQuota, RpcError> {
        let val = self.call_rpc("EzwWhf", json!([])).await?;
        Ok(parser::parse_storage_quota(&val))
    }

    pub async fn get_items_by_taken_date(
        &self,
        timestamp: Option<i64>,
        source: &str,
        page_id: Option<&str>,
        page_size: i64,
    ) -> Result<LibraryTimelinePage, RpcError> {
        let source_code = match source {
            "library" => 1,
            "archive" => 2,
            _ => 3,
        };
        let payload = json!([page_id, timestamp, page_size, null, 1, source_code]);
        let val = self.call_rpc("lcxiM", payload).await?;
        Ok(parser::parse_timeline_page(&val))
    }

    pub async fn get_items_by_uploaded_date(
        &self,
        page_id: Option<&str>,
    ) -> Result<LibraryGenericPage, RpcError> {
        let payload = json!(["", [[4, "ra", 0, 0]], page_id]);
        let val = self.call_rpc("EzkLib", payload).await?;
        Ok(parser::parse_generic_page(&val))
    }

    pub async fn search(
        &self,
        query: &str,
        page_id: Option<&str>,
    ) -> Result<LibraryGenericPage, RpcError> {
        let payload = json!([query, null, page_id]);
        let val = self.call_rpc("EzkLib", payload).await?;
        Ok(parser::parse_generic_page(&val))
    }

    pub async fn get_favorite_items(
        &self,
        page_id: Option<&str>,
    ) -> Result<LibraryGenericPage, RpcError> {
        let payload = json!(["Favorites", [[5, "8", 0, 9]], page_id]);
        let val = self.call_rpc("EzkLib", payload).await?;
        Ok(parser::parse_generic_page(&val))
    }

    pub async fn get_trash_items(&self, page_id: Option<&str>) -> Result<TrashPage, RpcError> {
        let payload = json!([page_id]);
        let val = self.call_rpc("zy0IHe", payload).await?;
        Ok(parser::parse_trash_page(&val))
    }

    pub async fn get_albums(&self, page_id: Option<&str>, page_size: i64) -> Result<AlbumsPage, RpcError> {
        let payload = json!([page_id, null, null, null, 1, null, null, page_size, [2], 5]);
        let val = self.call_rpc("Z5xsfc", payload).await?;
        Ok(parser::parse_albums_page(&val))
    }

    pub async fn get_album_page(
        &self,
        album_media_key: &str,
        page_id: Option<&str>,
        auth_key: Option<&str>,
    ) -> Result<AlbumItemsPage, RpcError> {
        let payload = json!([album_media_key, page_id, null, auth_key]);
        let val = self.call_rpc("snAcKc", payload).await?;
        Ok(parser::parse_album_items_page(&val))
    }

    pub async fn create_album(&self, name: &str) -> Result<String, RpcError> {
        let val = self.call_rpc("OXvT9d", json!([name, null, 2])).await?;
        val.get(0)
            .and_then(|v| v.get(0))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .ok_or_else(|| RpcError::Api {
                rpcid: "OXvT9d".into(),
                code: None,
                message: format!("No album key returned for '{name}'"),
                retryable: false,
            })
    }

    pub async fn delete_album(&self, album_media_key: &str) -> Result<(), RpcError> {
        match self
            .call_rpc("nV6Qv", json!([null, null, [[album_media_key, null, 1]]]))
            .await
        {
            Ok(_) => Ok(()),
            Err(RpcError::Api {
                retryable: false, ..
            }) => {
                self.call_rpc(
                    "nV6Qv",
                    json!([null, null, [[album_media_key, null, 0]], null, 0]),
                )
                .await?;
                Ok(())
            }
            Err(e) => Err(e),
        }
    }

    pub async fn add_items_to_album(&self, media_keys: &[String], album_media_key: &str) -> Result<(), RpcError> {
        self.call_rpc("E1Cajb", json!([media_keys, album_media_key])).await?;
        Ok(())
    }

    pub async fn add_items_to_shared_album(&self, media_keys: &[String], album_media_key: &str) -> Result<(), RpcError> {
        let mapped: Vec<Value> = media_keys.iter().map(|k| json!([[k]])).collect();
        self.call_rpc(
            "laUYf",
            json!([album_media_key, [2, null, mapped, null, null, null, [1]]]),
        )
        .await?;
        Ok(())
    }

    pub async fn remove_items_from_album(
        &self,
        album_media_key: &str,
        media_keys: &[String],
        is_shared: bool,
    ) -> Result<(), RpcError> {
        if media_keys.is_empty() {
            return Ok(());
        }
        if is_shared {
            self.call_rpc(
                "LjmOue",
                json!([
                    [album_media_key],
                    [media_keys],
                    [[null, null, null, [null, [], []], null, null, null, null, null, null, null, null, null, []]]
                ]),
            )
            .await?;
            return Ok(());
        }
        // Regular albums use album-scoped item keys from `snAcKc` (`ycV3Nd` names no album).
        let wanted: std::collections::HashSet<&str> = media_keys.iter().map(|s| s.as_str()).collect();
        let mut scoped_keys: Vec<String> = Vec::new();
        let mut page_id: Option<String> = None;
        let mut visited: std::collections::HashSet<String> = std::collections::HashSet::new();
        for _ in 0..30 {
            if let Some(ref pid) = page_id {
                if !visited.insert(pid.clone()) {
                    break;
                }
            }
            let Ok(page) = self
                .get_album_page(album_media_key, page_id.as_deref(), None)
                .await
            else {
                break;
            };
            for item in page.items {
                if wanted.contains(item.media_key.as_str())
                    || item
                        .dedup_key
                        .as_deref()
                        .is_some_and(|dk| wanted.contains(dk))
                {
                    scoped_keys.push(item.media_key);
                }
            }
            page_id = page.next_page_id;
            if page_id.is_none() {
                break;
            }
        }
        let keys_to_send: Vec<String> = if scoped_keys.is_empty() {
            media_keys.to_vec()
        } else {
            scoped_keys
        };
        self.call_rpc("ycV3Nd", json!([keys_to_send])).await?;
        Ok(())
    }

    pub async fn get_batch_media_info(&self, media_keys: &[String]) -> Result<Vec<BulkMediaInfo>, RpcError> {
        self.get_batch_media_info_with_source_path(media_keys, "/").await
    }

    pub async fn get_batch_media_info_locked(
        &self,
        media_keys: &[String],
    ) -> Result<Vec<BulkMediaInfo>, RpcError> {
        self.get_batch_media_info_with_source_path(media_keys, "/lockedfolder")
            .await
    }

    async fn get_batch_media_info_with_source_path(
        &self,
        media_keys: &[String],
        source_path: &str,
    ) -> Result<Vec<BulkMediaInfo>, RpcError> {
        if media_keys.is_empty() {
            return Ok(Vec::new());
        }
        let payload = build_batch_media_info_payload(media_keys);
        let val = self
            .call_rpc_with_source_path("EWgK9e", payload, source_path)
            .await?;
        let inner = val
            .get(0)
            .and_then(|v| v.get(1))
            .unwrap_or(&Value::Null);
        Ok(parser::parse_bulk_media_info(inner))
    }

    pub async fn get_item_info(
        &self,
        media_key: &str,
        album_media_key: Option<&str>,
        auth_key: Option<&str>,
    ) -> Result<ItemInfo, RpcError> {
        let val = self
            .call_rpc("VrseUb", json!([media_key, null, auth_key, null, album_media_key]))
            .await?;
        Ok(parser::parse_item_info(&val))
    }

    pub async fn get_item_info_locked(&self, media_key: &str) -> Result<ItemInfo, RpcError> {
        let val = self
            .call_rpc_with_source_path(
                "VrseUb",
                json!([media_key, null, null, null, null]),
                "/lockedfolder",
            )
            .await?;
        Ok(parser::parse_item_info(&val))
    }

    pub async fn get_download_url(
        &self,
        media_keys: &[String],
        auth_key: Option<&str>,
    ) -> Result<Option<String>, RpcError> {
        self.get_download_url_with_source_path(media_keys, auth_key, "/")
            .await
    }

    pub async fn get_download_url_locked(
        &self,
        media_keys: &[String],
    ) -> Result<Option<String>, RpcError> {
        self.get_download_url_with_source_path(media_keys, None, "/lockedfolder")
            .await
    }

    async fn get_download_url_with_source_path(
        &self,
        media_keys: &[String],
        auth_key: Option<&str>,
        source_path: &str,
    ) -> Result<Option<String>, RpcError> {
        let val = self
            .call_rpc_with_source_path("pLFTfd", json!([media_keys, null, auth_key]), source_path)
            .await?;
        Ok(val
            .get(0)
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()))
    }

    pub async fn get_item_info_ext(&self, media_key: &str, auth_key: Option<&str>) -> Result<ItemInfoExt, RpcError> {
        let val = self
            .call_rpc("fDcn4b", json!([media_key, 1, auth_key, null, 1]))
            .await?;
        Ok(parser::parse_item_info_ext(&val))
    }

    /// Fetches rich on-demand metadata for a single photo/video (`VrseUb` + `fDcn4b`).
    pub async fn get_rich_media_details(&self, media_key: &str) -> Result<RichMediaDetails, RpcError> {
        let (info_res, ext_res) = tokio::join!(
            self.call_rpc("VrseUb", json!([media_key, null, null, null, null])),
            self.call_rpc("fDcn4b", json!([media_key, 1, null, null, 1]))
        );
        let info_val = info_res?;
        let info = parser::parse_item_info(&info_val);

        let mut details = RichMediaDetails {
            media_key: media_key.to_string(),
            dedup_key: info.dedup_key.clone(),
            filename: String::new(),
            description: info.description_full.clone().unwrap_or_default(),
            timestamp_ms: info.timestamp.unwrap_or(0),
            timezone_offset_ms: info.timezone_offset.unwrap_or(25_200_000),
            upload_timestamp_ms: info.creation_timestamp.unwrap_or(0),
            size_bytes: 0,
            res_width: info.res_width.unwrap_or(0),
            res_height: info.res_height.unwrap_or(0),
            takes_up_space: info.takes_up_space,
            space_taken: info.space_taken.unwrap_or(0),
            is_original_quality: info.is_original_quality,
            is_video: info.duration.unwrap_or(0) > 0,
            duration_ms: info.duration.unwrap_or(0),
            is_favorite: info.is_favorite.unwrap_or(false),
            is_archived: info.is_archived.unwrap_or(false),
            download_url: info.download_original_url.or(info.download_url),
            ..Default::default()
        };

        if let Ok(ext_val) = ext_res {
            let ext = parser::parse_item_info_ext(&ext_val);
            if let Some(f) = ext.file_name {
                details.filename = f;
            }
            if let Some(d) = ext.description_full {
                if !d.is_empty() {
                    details.description = d;
                }
            }
            if let Some(s) = ext.size {
                details.size_bytes = s;
            }
            if let Some(w) = ext.res_width {
                if w > 0 {
                    details.res_width = w;
                }
            }
            if let Some(h) = ext.res_height {
                if h > 0 {
                    details.res_height = h;
                }
            }
            if let Some(ts) = ext.timestamp {
                if ts > 0 {
                    details.timestamp_ms = ts;
                }
            }
            if let Some(tz) = ext.timezone_offset {
                details.timezone_offset_ms = tz;
            }
            if ext.takes_up_space.is_some() {
                details.takes_up_space = ext.takes_up_space;
            }
            if let Some(st) = ext.space_taken {
                details.space_taken = st;
            }
            if ext.is_original_quality.is_some() {
                details.is_original_quality = ext.is_original_quality;
            }
            details.albums = ext
                .albums
                .into_iter()
                .filter(|a| !a.media_key.is_empty())
                .map(|a| AlbumRef {
                    album_key: a.media_key,
                    title: a.title.unwrap_or_else(|| "Album".to_string()),
                })
                .collect();

            // Extract upload source/device from raw fDcn4b[0][27] (GPTK v3.3.2 mapping)
            if let Some(root) = ext_val.get(0).and_then(|v| v.as_array()) {
                if let Some(src_arr) = root.get(27).and_then(|v| v.as_array()) {
                    let src_code = src_arr.first().and_then(|v| v.as_i64()).unwrap_or(0);
                    let src_label = match src_code {
                        1 => "Mobile",
                        2 => "Web",
                        3 => "Shared",
                        4 => "Partner Shared",
                        7 => "Google Drive",
                        8 => "PC",
                        11 => "Gmail",
                        _ => "",
                    };
                    let os_code = src_arr
                        .get(1)
                        .and_then(|v| v.get(2))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    let os_label = match os_code {
                        1 => "Android",
                        3 => "iOS",
                        _ => "",
                    };
                    let app_tag = src_arr
                        .get(1)
                        .and_then(|v| v.get(1))
                        .and_then(|v| v.as_array())
                        .and_then(|arr| arr.first())
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let mut parts = Vec::new();
                    if !src_label.is_empty() {
                        parts.push(src_label);
                    }
                    if !os_label.is_empty() {
                        parts.push(os_label);
                    } else if !app_tag.is_empty() {
                        parts.push(app_tag);
                    }
                    if !parts.is_empty() {
                        details.upload_source = Some(parts.join(" · "));
                    }
                }
                // Camera EXIF block if present at fDcn4b[0][8]
                if let Some(cam) = root.get(8).and_then(|v| v.as_array()) {
                    details.camera_make = cam.first().and_then(|v| v.as_str()).map(|s| s.to_string());
                    details.camera_model = cam.get(1).and_then(|v| v.as_str()).map(|s| s.to_string());
                    details.focal_length = cam.get(2).and_then(|v| v.as_f64());
                    details.aperture = cam.get(3).and_then(|v| v.as_f64());
                    details.iso = cam.get(4).and_then(|v| v.as_i64());
                    if let Some(exp) = cam.get(5).and_then(|v| v.as_f64()) {
                        if exp > 0.0 && exp < 1.0 {
                            details.exposure_time = Some(format!("1/{}s", (1.0 / exp).round() as i64));
                        } else if exp >= 1.0 {
                            details.exposure_time = Some(format!("{exp:.1}s"));
                        }
                    }
                }
                // Location name: GPTK v3.3.2 path fDcn4b[0][13][2][0][1][0][0], fallback fDcn4b[0][13][0][0]
                let loc_gptk = root
                    .get(13)
                    .and_then(|v| v.get(2))
                    .and_then(|v| v.get(0))
                    .and_then(|v| v.get(1))
                    .and_then(|v| v.get(0))
                    .and_then(|v| v.get(0))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty());
                let loc_fallback = root
                    .get(13)
                    .and_then(|v| v.get(0))
                    .and_then(|v| v.get(0))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty());
                if let Some(loc_name) = loc_gptk.or(loc_fallback) {
                    details.location_name = Some(loc_name.to_string());
                }
                // Video flag check via fDcn4b[0][29] == 2
                if root.get(29).and_then(|v| v.as_i64()) == Some(2) {
                    details.is_video = true;
                }
            }
        }

        Ok(details)
    }

    async fn apply_batch_with_bisection<F, Fut>(
        keys: &[String],
        mut op: F,
    ) -> Result<(), RpcError>
    where
        F: FnMut(Vec<String>) -> Fut + Send,
        Fut: std::future::Future<Output = Result<(), RpcError>> + Send,
    {
        if keys.is_empty() {
            return Ok(());
        }
        let mut stack: Vec<Vec<String>> = vec![keys.to_vec()];
        let mut succeeded = 0usize;
        let mut rejections = 0usize;
        let mut last_err: Option<RpcError> = None;

        while let Some(chunk) = stack.pop() {
            match op(chunk.clone()).await {
                Ok(()) => succeeded += chunk.len(),
                Err(e @ RpcError::Api { retryable: false, .. }) => {
                    if chunk.len() == 1 {
                        rejections += 1;
                        last_err = Some(e);
                    } else if succeeded == 0 && rejections >= 16 {
                        last_err = Some(e);
                        break;
                    } else {
                        let mid = chunk.len() / 2;
                        let right = chunk[mid..].to_vec();
                        let left = chunk[..mid].to_vec();
                        stack.push(right);
                        stack.push(left);
                    }
                }
                Err(e) => return Err(e),
            }
        }
        if succeeded > 0 {
            Ok(())
        } else {
            Err(last_err.unwrap_or_else(|| RpcError::Api {
                rpcid: "batch".into(),
                code: None,
                message: "batch operation rejected".into(),
                retryable: false,
            }))
        }
    }

    pub async fn move_items_to_trash(&self, dedup_keys: &[String]) -> Result<(), RpcError> {
        Self::apply_batch_with_bisection(dedup_keys, |chunk| {
            let this = self.clone();
            async move {
                this.call_rpc("XwAOJf", json!([null, 1, chunk, 3])).await?;
                Ok(())
            }
        })
        .await
    }

    pub async fn restore_from_trash(&self, dedup_keys: &[String]) -> Result<(), RpcError> {
        if dedup_keys.is_empty() {
            return Ok(());
        }
        for chunk in dedup_keys.chunks(250) {
            self.call_rpc("XwAOJf", json!([null, 3, chunk, 2])).await?;
        }
        Ok(())
    }

    pub async fn delete_permanently_from_trash(&self, dedup_keys: &[String]) -> Result<(), RpcError> {
        if dedup_keys.is_empty() {
            return Ok(());
        }
        for chunk in dedup_keys.chunks(250) {
            let chunk_vec = chunk.to_vec();
            self.call_rpc("XwAOJf", build_permanent_delete_payload(&chunk_vec)).await?;
        }
        Ok(())
    }

    pub async fn move_items_to_trash_locked(&self, dedup_keys: &[String]) -> Result<(), RpcError> {
        Self::apply_batch_with_bisection(dedup_keys, |chunk| {
            let this = self.clone();
            async move {
                this.call_rpc_with_source_path(
                    "XwAOJf",
                    json!([null, 1, chunk, 3]),
                    "/lockedfolder",
                )
                .await?;
                Ok(())
            }
        })
        .await
    }

    pub async fn get_locked_folder_items(&self, page_id: Option<&str>) -> Result<LockedFolderPage, RpcError> {
        let payload = json!([page_id]);
        let val = self
            .call_rpc_with_source_path("nMFwOc", payload, "/lockedfolder")
            .await?;
        Ok(parser::parse_locked_folder_page(&val))
    }

    /// Moves items from normal library (`source-path=/`) into Locked Folder (`StLnCe`).
    /// Deduplicates keys and automatically bisects on non-retryable batch rejections (e.g. Google
    /// API error 5 when 1 key in a batch is already locked/deleted).
    /// Returns `(relocked_count, not_found_keys)` where `not_found_keys` are single keys confirmed
    /// as `code=5 (NOT_FOUND)` in normal library (already locked or deleted).
    pub async fn move_to_locked_folder_detailed(
        &self,
        dedup_keys: &[String],
    ) -> Result<(usize, Vec<String>), RpcError> {
        let mut unique: Vec<String> = Vec::with_capacity(dedup_keys.len());
        let mut seen = std::collections::HashSet::new();
        for dk in dedup_keys {
            let trimmed = dk.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                unique.push(trimmed.to_string());
            }
        }
        if unique.is_empty() {
            return Ok((0, Vec::new()));
        }

        let mut total_ok = 0usize;
        let mut not_found = Vec::new();
        for batch in unique.chunks(100) {
            let mut stack: Vec<Vec<String>> = vec![batch.to_vec()];
            let mut last_err: Option<RpcError> = None;
            while let Some(chunk) = stack.pop() {
                match self
                    .call_rpc_with_source_path("StLnCe", build_move_to_locked_payload(&chunk), "/")
                    .await
                {
                    Ok(_) => total_ok += chunk.len(),
                    Err(e @ RpcError::Api { retryable: false, code, .. }) => {
                        if chunk.len() == 1 {
                            if code == Some(5) {
                                not_found.push(chunk[0].clone());
                            } else {
                                last_err = Some(e);
                            }
                        } else {
                            let mid = chunk.len() / 2;
                            stack.push(chunk[mid..].to_vec());
                            stack.push(chunk[..mid].to_vec());
                        }
                    }
                    Err(e) => return Err(e),
                }
            }
            if let Some(err) = last_err {
                return Err(err);
            }
        }
        Ok((total_ok, not_found))
    }

    pub async fn move_to_locked_folder(&self, dedup_keys: &[String]) -> Result<(), RpcError> {
        let _ = self.move_to_locked_folder_detailed(dedup_keys).await?;
        Ok(())
    }

    pub async fn remove_from_locked_folder(&self, dedup_keys: &[String]) -> Result<(), RpcError> {
        let mut unique: Vec<String> = Vec::with_capacity(dedup_keys.len());
        let mut seen = std::collections::HashSet::new();
        for dk in dedup_keys {
            let trimmed = dk.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                unique.push(trimmed.to_string());
            }
        }
        if unique.is_empty() {
            return Ok(());
        }
        for batch in unique.chunks(100) {
            Self::apply_batch_with_bisection(batch, |chunk| {
                let this = self.clone();
                async move {
                    this.call_rpc_with_source_path(
                        "Pp2Xxe",
                        build_remove_from_locked_payload(&chunk),
                        "/lockedfolder",
                    )
                    .await?;
                    Ok(())
                }
            })
            .await?;
        }
        Ok(())
    }

    pub async fn set_items_timestamp(&self, items: &[(String, i64, i64)]) -> Result<(), RpcError> {
        if items.is_empty() {
            return Ok(());
        }
        let arr: Vec<Value> = items
            .iter()
            .map(|(dk, ts_sec, tz_sec)| json!([dk, ts_sec, tz_sec]))
            .collect();
        self.call_rpc("DaSgWe", json!([arr])).await?;
        Ok(())
    }

    pub async fn set_favorite(&self, dedup_keys: &[String], favorite: bool) -> Result<(), RpcError> {
        let action = if favorite { 1 } else { 2 };
        Self::apply_batch_with_bisection(dedup_keys, |chunk| {
            let this = self.clone();
            async move {
                let mapped: Vec<Value> = chunk.iter().map(|k| json!([null, k])).collect();
                this.call_rpc("Ftfh0", json!([mapped, [action]])).await?;
                Ok(())
            }
        })
        .await
    }

    pub async fn set_archive(&self, dedup_keys: &[String], archive: bool) -> Result<(), RpcError> {
        let action = if archive { 1 } else { 2 };
        Self::apply_batch_with_bisection(dedup_keys, |chunk| {
            let this = self.clone();
            async move {
                let mapped: Vec<Value> = chunk
                    .iter()
                    .map(|k| json!([null, [action], [null, k]]))
                    .collect();
                this.call_rpc("w7TP3c", json!([mapped, null, 1])).await?;
                Ok(())
            }
        })
        .await
    }

    pub async fn set_item_description(&self, dedup_key: &str, description: &str) -> Result<(), RpcError> {
        self.call_rpc("AQNOFd", json!([null, description, dedup_key])).await?;
        Ok(())
    }

    pub async fn get_remote_matches_by_hash(&self, hashes_b64: &[String]) -> Result<Vec<RemoteMatch>, RpcError> {
        let val = self
            .call_rpc("swbisb", json!([hashes_b64, null, 3, 0]))
            .await?;
        Ok(parser::parse_remote_matches(&val))
    }

    /// Queries `swbisb` with `flag = 1`, which includes items inside Locked Folder (whereas
    /// `flag = 0` and `VrseUb` hide them). Used as Phase-2 fallback when Google Photos deduplicates
    /// an upload into an already-locked item or an earlier run already moved it there.
    pub async fn get_remote_matches_by_hash_including_locked(
        &self,
        hashes_b64: &[String],
    ) -> Result<Vec<RemoteMatch>, RpcError> {
        let val = self
            .call_rpc("swbisb", json!([hashes_b64, null, 3, 1]))
            .await?;
        Ok(parser::parse_remote_matches(&val))
    }

    pub async fn download_original(&self, url: &str, dest_path: &Path) -> Result<u64, RpcError> {
        self.download_original_with_progress(url, dest_path, |_, _| {}).await
    }

    pub async fn download_original_with_progress<F>(
        &self,
        url: &str,
        dest_path: &Path,
        mut on_progress: F,
    ) -> Result<u64, RpcError>
    where
        F: FnMut(u64, Option<u64>) + Send,
    {
        if let Some(parent) = dest_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let resp = self
            .http
            .get(url)
            .header(COOKIE, &self.cookie_header)
            .header(USER_AGENT, DEFAULT_UA)
            .send()
            .await?
            .error_for_status()?;

        let total = resp.content_length();
        on_progress(0, total);

        let raw_file = tokio::fs::File::create(dest_path).await?;
        let mut file = tokio::io::BufWriter::with_capacity(256 * 1024, raw_file);
        let mut stream = resp.bytes_stream();
        let mut written = 0u64;
        let mut last_emit = 0u64;
        while let Some(chunk) = stream.next().await {
            let bytes = chunk?;
            if let Some(ref lim) = self.download_limiter {
                lim.consume(bytes.len()).await;
            }
            file.write_all(&bytes).await?;
            written += bytes.len() as u64;
            if written.saturating_sub(last_emit) >= 262_144 {
                last_emit = written;
                on_progress(written, total);
            }
        }
        file.flush().await?;
        on_progress(written, total.or(Some(written)));
        Ok(written)
    }
}

pub fn parse_wiz_global_data(html: &str) -> Result<WizSession, RpcError> {
    let extract = |key: &str| -> Option<String> {
        let pat = format!(r#""{key}"\s*:\s*"([^"]*)""#);
        let re = Regex::new(&pat).ok()?;
        re.captures(html).map(|c| c[1].to_string())
    };
    let at = extract("SNlM0e").ok_or_else(|| RpcError::Bootstrap("SNlM0e (at)".into()))?;
    let f_sid = extract("FdrFJe").ok_or_else(|| RpcError::Bootstrap("FdrFJe (f.sid)".into()))?;
    let bl = extract("cfb2h").ok_or_else(|| RpcError::Bootstrap("cfb2h (bl)".into()))?;
    let path = extract("eptZe").unwrap_or_else(|| "/_/PhotosUi/".to_string());
    let account = extract("oPEP7c").unwrap_or_default();
    let rapt = extract("Dbw5Ud");
    Ok(WizSession {
        at,
        f_sid,
        bl,
        path,
        account,
        rapt,
    })
}

/// Syncs quota, library timeline, batch quota enrichment (`EWgK9e`), and albums into SQLite.
pub async fn sync_library_to_db(
    db: &Database,
    rpc: &GooglePhotosRpcClient,
    account_email: &str,
    max_pages: usize,
) -> Result<(usize, usize, StorageQuota), RpcError> {
    sync_library_to_db_with_progress(db, rpc, account_email, max_pages, None).await
}

const ENRICH_BATCH_SIZE: usize = 1000;
const ENRICH_CONCURRENCY: usize = 8;
const ALBUM_CONCURRENCY: usize = 8;

async fn enrich_pending_parallel(
    db: &Database,
    rpc: &GooglePhotosRpcClient,
    account_email: &str,
    max_items: usize,
    on_batch: impl Fn(usize),
) -> Result<usize, RpcError> {
    let pending = db.list_keys_needing_enrichment(account_email, max_items as i64)?;
    if pending.is_empty() {
        return Ok(0);
    }

    let chunks: Vec<Vec<String>> = pending
        .chunks(ENRICH_BATCH_SIZE)
        .map(|c| c.to_vec())
        .collect();

    let mut stream = futures_util::stream::iter(chunks)
        .map(|chunk| async move {
            match rpc.get_batch_media_info(&chunk).await {
                Ok(info) => Ok((chunk, info)),
                Err(_) => {
                    // Fallback to smaller 200-key sub-batches if Google rejects a 1000-key payload.
                    let mut all_info = Vec::new();
                    for sub in chunk.chunks(200) {
                        let sub_vec = sub.to_vec();
                        match rpc.get_batch_media_info(&sub_vec).await {
                            Ok(info) => all_info.extend(info),
                            Err(e) => return Err(e),
                        }
                    }
                    Ok((chunk, all_info))
                }
            }
        })
        .buffer_unordered(ENRICH_CONCURRENCY);

    let mut enriched = 0usize;
    while let Some(res) = stream.next().await {
        let (chunk, info_list) = res?;
        if !info_list.is_empty() {
            db.update_media_enrichment_batch(&info_list)?;
        }
        let returned_keys: std::collections::HashSet<&str> = info_list
            .iter()
            .map(|i| i.media_key.as_str())
            .collect();
        let missing: Vec<String> = chunk
            .into_iter()
            .filter(|k| !returned_keys.contains(k.as_str()))
            .collect();
        if !missing.is_empty() {
            let _ = db.mark_enrichment_fallback(&missing);
        }
        enriched += info_list.len();
        on_batch(enriched);
    }

    Ok(enriched)
}

async fn fetch_album_memberships_parallel(
    db: &Database,
    rpc: &GooglePhotosRpcClient,
    albums: Vec<(String, Option<String>)>,
) -> usize {
    if albums.is_empty() {
        return 0;
    }
    let mut stream = futures_util::stream::iter(albums)
        .map(|(album_key, auth_key)| async move {
            let mut mkeys = Vec::new();
            let mut ap: Option<String> = None;
            let mut visited_ap: std::collections::HashSet<String> =
                std::collections::HashSet::new();
            for _ in 0..50 {
                if let Some(ref pid) = ap {
                    if !visited_ap.insert(pid.clone()) {
                        break;
                    }
                }
                if let Ok(items_page) = rpc
                    .get_album_page(&album_key, ap.as_deref(), auth_key.as_deref())
                    .await
                {
                    mkeys.extend(items_page.items.into_iter().map(|i| i.media_key));
                    ap = items_page.next_page_id;
                    if ap.is_none() {
                        break;
                    }
                } else {
                    break;
                }
            }
            (album_key, mkeys)
        })
        .buffer_unordered(ALBUM_CONCURRENCY);

    let mut updated = 0usize;
    while let Some((album_key, mkeys)) = stream.next().await {
        if db.set_album_membership(&album_key, &mkeys).is_ok() {
            updated += 1;
        }
    }
    updated
}

/// Syncs quota, full library timeline (with loop guard + stale pruning when complete),
/// parallel batch quota enrichment (`EWgK9e`), and parallel albums into SQLite, emitting live `SyncProgress`.
pub async fn sync_library_to_db_with_progress(
    db: &Database,
    rpc: &GooglePhotosRpcClient,
    account_email: &str,
    max_pages: usize,
    on_progress: Option<&(dyn Fn(SyncProgress) + Send + Sync)>,
) -> Result<(usize, usize, StorageQuota), RpcError> {
    let emit = |phase: &str, pages: usize, items: usize, enriched: usize, albums: usize| {
        if let Some(cb) = on_progress {
            cb(SyncProgress {
                phase: phase.to_string(),
                pages,
                items,
                enriched,
                albums,
            });
        }
    };

    let (quota_res, first_page_res) = tokio::join!(
        rpc.get_storage_quota(),
        rpc.get_items_by_taken_date(None, "both", None, 500)
    );
    let quota = quota_res?;
    db.update_account_quota(
        account_email,
        quota.total_used,
        quota.total_available,
        quota.used_by_gphotos,
    )?;

    let mut page_id: Option<String> = None;
    let mut visited_pages: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut seen_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut total_items = 0usize;
    let mut pages_fetched = 0usize;
    let mut timeline_complete = false;

    if max_pages > 0 {
        let first_page = first_page_res?;
        if first_page.items.is_empty() {
            timeline_complete = true;
        } else {
            pages_fetched = 1;
            for it in &first_page.items {
                if !it.media_key.is_empty() {
                    seen_keys.insert(it.media_key.clone());
                }
            }
            total_items += db.upsert_media_items(account_email, &first_page.items)?;
            emit("timeline", pages_fetched, total_items, 0, 0);
            page_id = first_page.next_page_id;
            if page_id.is_none() {
                timeline_complete = true;
            }
        }
    }

    // Run timeline pagination (with double-buffered async SQLite writes) AND full album sync
    // concurrently — 0 extra RPCs, hides 100% of album sync + DB write latency behind HTTP paging!
    let pages_atomic = std::sync::atomic::AtomicUsize::new(pages_fetched);
    let items_atomic = std::sync::atomic::AtomicUsize::new(total_items);

    let timeline_fut = async {
        let mut pending_db: Option<tokio::task::JoinHandle<Result<usize, crate::db::DbError>>> =
            None;
        if !timeline_complete {
            for _ in 1..max_pages {
                if let Some(ref pid) = page_id {
                    if !visited_pages.insert(pid.clone()) {
                        break;
                    }
                } else {
                    break;
                }
                let page = rpc
                    .get_items_by_taken_date(None, "both", page_id.as_deref(), 500)
                    .await?;
                if let Some(handle) = pending_db.take() {
                    let inserted = handle
                        .await
                        .map_err(|e| RpcError::Io(std::io::Error::other(format!("db upsert join error: {e}"))))??;
                    total_items += inserted;
                    items_atomic.store(total_items, std::sync::atomic::Ordering::Relaxed);
                }
                if page.items.is_empty() {
                    timeline_complete = true;
                    break;
                }
                pages_fetched += 1;
                pages_atomic.store(pages_fetched, std::sync::atomic::Ordering::Relaxed);
                for it in &page.items {
                    if !it.media_key.is_empty() {
                        seen_keys.insert(it.media_key.clone());
                    }
                }
                let next_pid = page.next_page_id;
                let items_for_db = page.items;
                let db_bg = db.clone();
                let acc_bg = account_email.to_string();
                let approx_total = total_items + items_for_db.len();
                emit("timeline", pages_fetched, approx_total, 0, 0);
                pending_db = Some(tokio::task::spawn_blocking(move || {
                    db_bg.upsert_media_items(&acc_bg, &items_for_db)
                }));
                page_id = next_pid;
                if page_id.is_none() {
                    timeline_complete = true;
                    break;
                }
            }
        }
        if let Some(handle) = pending_db.take() {
            let inserted = handle
                .await
                .map_err(|e| RpcError::Io(std::io::Error::other(format!("db upsert join error: {e}"))))??;
            total_items += inserted;
            items_atomic.store(total_items, std::sync::atomic::Ordering::Relaxed);
        }
        if timeline_complete && !seen_keys.is_empty() {
            let _ = db.prune_missing_media_for_account(account_email, &seen_keys);
        }
        Ok::<(), RpcError>(())
    };

    let albums_fut = async {
        let existing_albums: std::collections::HashMap<String, i64> = db
            .list_albums(Some(account_email))
            .unwrap_or_default()
            .into_iter()
            .map(|a| (a.album_key, a.item_count))
            .collect();
        let mut alb_page: Option<String> = None;
        let mut visited_alb_pages: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        let mut total_albums = 0usize;
        let mut albums_to_fetch: Vec<(String, Option<String>)> = Vec::new();
        for _ in 0..200 {
            if let Some(ref pid) = alb_page {
                if !visited_alb_pages.insert(pid.clone()) {
                    break;
                }
            }
            let page = rpc.get_albums(alb_page.as_deref(), 100).await?;
            if page.items.is_empty() {
                break;
            }
            total_albums += db.upsert_albums(account_email, &page.items)?;
            emit(
                "albums",
                pages_atomic.load(std::sync::atomic::Ordering::Relaxed),
                items_atomic.load(std::sync::atomic::Ordering::Relaxed),
                0,
                total_albums,
            );
            for alb in &page.items {
                let new_count = alb.item_count.unwrap_or(0);
                if let Some(&old_count) = existing_albums.get(&alb.media_key) {
                    if old_count == new_count
                        && db.has_album_memberships(&alb.media_key).unwrap_or(false)
                    {
                        continue;
                    }
                }
                albums_to_fetch.push((alb.media_key.clone(), alb.auth_key.clone()));
            }
            alb_page = page.next_page_id;
            if alb_page.is_none() {
                break;
            }
        }
        let _ = fetch_album_memberships_parallel(db, rpc, albums_to_fetch).await;
        Ok::<usize, RpcError>(total_albums)
    };

    let (timeline_res, albums_res) = tokio::join!(timeline_fut, albums_fut);
    timeline_res?;
    let total_albums = albums_res?;

    // Run parallel quota enrichment (`EWgK9e`, 1000 keys/batch x 8 concurrent) on all new keys.
    let enriched = enrich_pending_parallel(db, rpc, account_email, 250_000, |e| {
        emit("enriching", pages_fetched, total_items, e, total_albums);
    })
    .await?;
    emit("albums", pages_fetched, total_items, enriched, total_albums);

    Ok((total_items, total_albums, quota))
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartSyncReport {
    pub changed: bool,
    pub quota_changed: bool,
    pub items_upserted: usize,
    pub enriched: usize,
    pub albums_updated: usize,
    pub is_full: bool,
    pub quota: StorageQuota,
}

/// Lightweight incremental sync: checks storage quota and first timeline page concurrently,
/// walks recent pages until hitting an already-synced unchanged page (1 round-trip when idle),
/// enriches pending items in parallel (bounded to `max_enrich`), and refreshes albums concurrently.
pub async fn sync_library_smart_delta(
    db: &Database,
    rpc: &GooglePhotosRpcClient,
    account_email: &str,
    max_delta_pages: usize,
    refresh_albums: bool,
    max_enrich: usize,
    on_progress: Option<&(dyn Fn(SyncProgress) + Send + Sync)>,
) -> Result<SmartSyncReport, RpcError> {
    let prev_quota = db
        .list_accounts()
        .ok()
        .and_then(|accs| {
            accs.into_iter()
                .find(|a| a.email.eq_ignore_ascii_case(account_email))
                .map(|a| (a.total_used, a.total_available, a.used_by_gphotos))
        });

    let (quota_res, first_page_res) = tokio::join!(
        rpc.get_storage_quota(),
        rpc.get_items_by_taken_date(None, "both", None, 100)
    );
    let quota = quota_res?;
    db.update_account_quota(
        account_email,
        quota.total_used,
        quota.total_available,
        quota.used_by_gphotos,
    )?;
    let quota_changed = prev_quota
        .map(|(u, a, g)| u != quota.total_used || a != quota.total_available || g != quota.used_by_gphotos)
        .unwrap_or(true);

    let mut changed = quota_changed;
    let mut items_upserted = 0usize;
    let mut page_id: Option<String> = None;
    let mut visited_pages: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut keep_walking = max_delta_pages > 0;

    if keep_walking {
        let first_page = first_page_res?;
        if first_page.items.is_empty() || db.has_unchanged_media_batch(account_email, &first_page.items)? {
            keep_walking = false;
        } else {
            items_upserted += db.upsert_media_items(account_email, &first_page.items)?;
            changed = true;
            page_id = first_page.next_page_id;
            if page_id.is_none() {
                keep_walking = false;
            }
        }
    }

    if keep_walking {
        for _ in 1..max_delta_pages {
            if let Some(ref pid) = page_id {
                if !visited_pages.insert(pid.clone()) {
                    break;
                }
            } else {
                break;
            }
            let page = rpc
                .get_items_by_taken_date(None, "both", page_id.as_deref(), 100)
                .await?;
            if page.items.is_empty() || db.has_unchanged_media_batch(account_email, &page.items)? {
                break;
            }
            items_upserted += db.upsert_media_items(account_email, &page.items)?;
            changed = true;
            page_id = page.next_page_id;
            if page_id.is_none() {
                break;
            }
        }
    }

    // Parallel bounded enrichment so newly inserted or migrated pending items catch up quickly.
    let enriched = enrich_pending_parallel(db, rpc, account_email, max_enrich, |e| {
        if let Some(cb) = on_progress {
            cb(SyncProgress {
                phase: "enriching".to_string(),
                pages: 0,
                items: items_upserted,
                enriched: e,
                albums: 0,
            });
        }
    })
    .await?;
    if enriched > 0 {
        changed = true;
    }

    let mut albums_updated = 0usize;
    if refresh_albums || items_upserted > 0 || quota_changed {
        let existing_albums: std::collections::HashMap<String, (String, i64)> = db
            .list_albums(Some(account_email))
            .unwrap_or_default()
            .into_iter()
            .map(|a| (a.album_key, (a.title, a.item_count)))
            .collect();
        let mut alb_page: Option<String> = None;
        let mut visited_alb_pages: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        let mut albums_to_fetch: Vec<(String, Option<String>)> = Vec::new();
        for _ in 0..200 {
            if let Some(ref pid) = alb_page {
                if !visited_alb_pages.insert(pid.clone()) {
                    break;
                }
            }
            let page = rpc.get_albums(alb_page.as_deref(), 100).await?;
            if page.items.is_empty() {
                break;
            }
            let _ = db.upsert_albums(account_email, &page.items)?;
            for alb in &page.items {
                let new_title = alb.title.as_deref().unwrap_or("Untitled");
                let new_count = alb.item_count.unwrap_or(0);
                let has_members = db.has_album_memberships(&alb.media_key).unwrap_or(false);
                let needs_meta_update = match existing_albums.get(&alb.media_key) {
                    Some((old_title, old_count)) => old_title != new_title || *old_count != new_count,
                    None => true,
                };
                let needs_members_fetch = match existing_albums.get(&alb.media_key) {
                    Some((_, old_count)) => *old_count != new_count || !has_members,
                    None => true,
                };
                if needs_meta_update || needs_members_fetch {
                    albums_updated += 1;
                    changed = true;
                }
                if needs_members_fetch {
                    albums_to_fetch.push((alb.media_key.clone(), alb.auth_key.clone()));
                }
            }
            alb_page = page.next_page_id;
            if alb_page.is_none() {
                break;
            }
        }
        let _ = fetch_album_memberships_parallel(db, rpc, albums_to_fetch).await;
    }

    Ok(SmartSyncReport {
        changed: changed || quota_changed,
        quota_changed,
        items_upserted,
        enriched,
        albums_updated,
        is_full: false,
        quota,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_wiz_global_data() {
        let html = r#"<script>WIZ_global_data = {"SNlM0e":"AT_TOKEN_123","FdrFJe":"-987654321","cfb2h":"boq_photosuiserver_20261201","eptZe":"/_/PhotosUi/","oPEP7c":"operator@gmail.com"};</script>"#;
        let wiz = parse_wiz_global_data(html).unwrap();
        assert_eq!(wiz.at, "AT_TOKEN_123");
        assert_eq!(wiz.f_sid, "-987654321");
        assert_eq!(wiz.account, "operator@gmail.com");
        assert_eq!(wiz.path, "/_/PhotosUi/");
    }

    #[test]
    fn test_ewgk9e_field_mask_matches_gptk() {
        let payload = build_batch_media_info_payload(&["AF1QipTest".to_string()]);
        let mask = payload[0][1][0]
            .as_array()
            .expect("EWgK9e field mask must be an array");
        assert_eq!(mask.len(), 36, "EWgK9e field mask must have length 36");
        let array_indices: Vec<usize> = mask
            .iter()
            .enumerate()
            .filter_map(|(i, v)| v.is_array().then_some(i))
            .collect();
        assert_eq!(
            array_indices,
            vec![24, 35],
            "EWgK9e field mask must place empty arrays strictly at indices 24 and 35"
        );
    }

    #[test]
    fn test_trash_and_locked_payload_shapes() {
        let keys = vec!["dk1".to_string(), "dk2".to_string()];
        assert_eq!(
            build_permanent_delete_payload(&keys),
            json!([null, 2, ["dk1", "dk2"], 2])
        );
        assert_eq!(
            build_move_to_locked_payload(&keys),
            json!([["dk1", "dk2"], []])
        );
        assert_eq!(
            build_remove_from_locked_payload(&keys),
            json!([["dk1", "dk2"]])
        );
    }
}
