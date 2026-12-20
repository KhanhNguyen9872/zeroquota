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

#[derive(Clone)]
pub struct GooglePhotosRpcClient {
    http: reqwest::Client,
    cookie_header: String,
    pub wiz: WizSession,
}

impl GooglePhotosRpcClient {
    pub fn new(cookie_header: String, wiz: WizSession, proxy_url: Option<&str>) -> Result<Self, RpcError> {
        let mut builder = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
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
        })
    }

    pub fn cookie_header(&self) -> &str {
        &self.cookie_header
    }

    /// Fetches `https://photos.google.com/` using session cookies and extracts `WIZ_global_data`.
    pub async fn bootstrap_from_cookies(cookie_header: &str, proxy_url: Option<&str>) -> Result<Self, RpcError> {
        let mut builder = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::limited(5))
            .user_agent(DEFAULT_UA);
        if let Some(p) = proxy_url {
            if !p.trim().is_empty() {
                builder = builder.proxy(reqwest::Proxy::all(p.trim())?);
            }
        }
        let http = builder.build()?;
        let html = http
            .get("https://photos.google.com/")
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
        })
    }

    pub async fn call_rpc(&self, rpcid: &str, request_data: Value) -> Result<Value, RpcError> {
        let payload_str = serde_json::to_string(&request_data).unwrap_or_else(|_| "[]".into());
        let wrapped = json!([[[rpcid, payload_str, null, "generic"]]]);
        let wrapped_str = serde_json::to_string(&wrapped).unwrap();

        let body = format!(
            "f.req={}&at={}&",
            urlencoding::encode(&wrapped_str),
            urlencoding::encode(&self.wiz.at)
        );

        let mut query = format!(
            "rpcids={}&source-path=%2F&f.sid={}&bl={}&pageId=none&rt=c",
            urlencoding::encode(rpcid),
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

        let mut last_err: Option<RpcError> = None;
        for attempt in 1..=3u64 {
            let res = self
                .http
                .post(&url)
                .header(COOKIE, &self.cookie_header)
                .header(CONTENT_TYPE, "application/x-www-form-urlencoded;charset=UTF-8")
                .header(ORIGIN, "https://photos.google.com")
                .header(REFERER, "https://photos.google.com/")
                .header(USER_AGENT, DEFAULT_UA)
                .body(body.clone())
                .send()
                .await;

            match res {
                Ok(resp) => {
                    if !resp.status().is_success() {
                        last_err = Some(RpcError::Api {
                            rpcid: rpcid.to_string(),
                            code: Some(resp.status().as_u16() as i64),
                            message: format!("HTTP {}", resp.status()),
                            retryable: true,
                        });
                    } else {
                        let text = resp.text().await?;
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

    pub async fn add_items_to_album(&self, media_keys: &[String], album_media_key: &str) -> Result<(), RpcError> {
        self.call_rpc("E1Cajb", json!([media_keys, album_media_key])).await?;
        Ok(())
    }

    pub async fn get_batch_media_info(&self, media_keys: &[String]) -> Result<Vec<BulkMediaInfo>, RpcError> {
        if media_keys.is_empty() {
            return Ok(Vec::new());
        }
        let mapped: Vec<Vec<&str>> = media_keys.iter().map(|k| vec![k.as_str()]).collect();
        let payload = json!([[[mapped], [[
            null, null, null, null, null, null, null, null, null, null, null, null,
            null, null, null, null, null, null, null, null, null, null, null, null,
            [],
            null, null, null, null, null, null, null, null, null, null, null,
            []
        ]]]]);
        let val = self.call_rpc("EWgK9e", payload).await?;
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

    pub async fn get_item_info_ext(&self, media_key: &str, auth_key: Option<&str>) -> Result<ItemInfoExt, RpcError> {
        let val = self
            .call_rpc("fDcn4b", json!([media_key, 1, auth_key, null, 1]))
            .await?;
        Ok(parser::parse_item_info_ext(&val))
    }

    pub async fn move_items_to_trash(&self, dedup_keys: &[String]) -> Result<(), RpcError> {
        if dedup_keys.is_empty() {
            return Ok(());
        }
        self.call_rpc("XwAOJf", json!([null, 1, dedup_keys, 3])).await?;
        Ok(())
    }

    pub async fn restore_from_trash(&self, dedup_keys: &[String]) -> Result<(), RpcError> {
        if dedup_keys.is_empty() {
            return Ok(());
        }
        self.call_rpc("XwAOJf", json!([null, 3, dedup_keys, 2])).await?;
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
        let mapped: Vec<Value> = dedup_keys.iter().map(|k| json!([null, k])).collect();
        self.call_rpc("Ftfh0", json!([mapped, [action]])).await?;
        Ok(())
    }

    pub async fn set_archive(&self, dedup_keys: &[String], archive: bool) -> Result<(), RpcError> {
        let action = if archive { 1 } else { 2 };
        let mapped: Vec<Value> = dedup_keys
            .iter()
            .map(|k| json!([null, [action], [null, k]]))
            .collect();
        self.call_rpc("w7TP3c", json!([mapped, null, 1])).await?;
        Ok(())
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

        let mut file = tokio::fs::File::create(dest_path).await?;
        let mut stream = resp.bytes_stream();
        let mut written = 0u64;
        let mut last_emit = 0u64;
        while let Some(chunk) = stream.next().await {
            let bytes = chunk?;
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
    let quota = rpc.get_storage_quota().await?;
    db.update_account_quota(
        account_email,
        quota.total_used,
        quota.total_available,
        quota.used_by_gphotos,
    )?;

    let mut page_id: Option<String> = None;
    let mut total_items = 0usize;
    for _ in 0..max_pages {
        let page = rpc
            .get_items_by_taken_date(None, "both", page_id.as_deref(), 500)
            .await?;
        if page.items.is_empty() {
            break;
        }
        total_items += db.upsert_media_items(account_email, &page.items)?;
        page_id = page.next_page_id;
        if page_id.is_none() {
            break;
        }
    }

    // Batch-enrich quota flags (`takesUpSpace`, `spaceTaken`, `fileName`, `size`)
    let mut enriched = 0usize;
    loop {
        let pending = db.list_keys_needing_enrichment(account_email, 100)?;
        if pending.is_empty() || enriched >= 25_000 {
            break;
        }
        let info_list = rpc.get_batch_media_info(&pending).await?;
        if info_list.is_empty() {
            break;
        }
        for info in &info_list {
            db.update_media_enrichment(
                &info.media_key,
                info.file_name.as_deref(),
                info.size,
                info.takes_up_space,
                info.space_taken,
                info.is_original_quality,
            )?;
            enriched += 1;
        }
        if info_list.len() < pending.len() {
            break;
        }
    }

    // Sync albums and memberships
    let mut alb_page: Option<String> = None;
    let mut total_albums = 0usize;
    for _ in 0..20 {
        let page = rpc.get_albums(alb_page.as_deref(), 100).await?;
        if page.items.is_empty() {
            break;
        }
        total_albums += db.upsert_albums(account_email, &page.items)?;
        for alb in &page.items {
            let mut mkeys = Vec::new();
            let mut ap: Option<String> = None;
            for _ in 0..10 {
                if let Ok(items_page) = rpc
                    .get_album_page(&alb.media_key, ap.as_deref(), alb.auth_key.as_deref())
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
            let _ = db.set_album_membership(&alb.media_key, &mkeys);
        }
        alb_page = page.next_page_id;
        if alb_page.is_none() {
            break;
        }
    }

    Ok((total_items, total_albums, quota))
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
}
