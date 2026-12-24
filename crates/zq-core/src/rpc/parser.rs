//! Faithful Rust port of Google-Photos-Toolkit (MIT, xob0t) v3.3.2 `src/api/parser.ts`.

use serde_json::Value;

use super::types::*;

fn get_str(v: Option<&Value>) -> Option<String> {
    v.and_then(|x| x.as_str()).map(|s| s.to_string())
}

fn get_i64(v: Option<&Value>) -> Option<i64> {
    match v {
        Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Some(Value::String(s)) => s.parse::<i64>().ok(),
        _ => None,
    }
}

fn get_bool(v: Option<&Value>) -> Option<bool> {
    match v {
        Some(Value::Bool(b)) => Some(*b),
        Some(Value::Number(n)) => Some(n.as_i64().unwrap_or(0) != 0),
        _ => None,
    }
}

fn idx(v: &Value, i: usize) -> Option<&Value> {
    v.as_array().and_then(|a| a.get(i))
}

/// Reads `arr[i]` supporting Google's sparse-tail encoding where trailing empty slots are
/// folded into a final object keyed by 1-based field index (e.g. `{"13": "https://..."}` = idx 12).
fn sparse_idx(v: &Value, i: usize) -> Option<&Value> {
    let arr = v.as_array()?;
    let tail = arr.last().and_then(|x| x.as_object());
    let tail_pos = tail.map(|_| arr.len().saturating_sub(1));
    if tail_pos.is_none_or(|tp| i < tp) {
        if let Some(val) = arr.get(i) {
            if !val.is_null() {
                return Some(val);
            }
        }
    }
    if let Some(obj) = tail {
        let key = (i + 1).to_string();
        if let Some(val) = obj.get(&key) {
            if !val.is_null() {
                return Some(val);
            }
        }
    }
    None
}

fn last_obj(v: &Value) -> Option<&serde_json::Map<String, Value>> {
    v.as_array().and_then(|a| a.last()).and_then(|x| x.as_object())
}

fn is_owned(item: &Value) -> bool {
    let Some(arr) = idx(item, 7).and_then(|v| v.as_array()) else {
        return true;
    };
    !arr.iter().any(|sub| {
        sub.as_array()
            .is_some_and(|s| s.iter().any(|n| n.as_i64() == Some(27)))
    })
}

pub fn parse_library_item(item: &Value) -> MediaItem {
    let ext = last_obj(item);
    let duration = ext
        .and_then(|o| o.get("76647426"))
        .and_then(|v| idx(v, 0))
        .and_then(|v| get_i64(Some(v)));
    let is_fav = ext
        .and_then(|o| o.get("163238866"))
        .and_then(|v| idx(v, 0))
        .and_then(|v| get_bool(Some(v)));
    let is_live = ext.is_some_and(|o| o.contains_key("146008172"));

    let media_info = idx(item, 1);
    MediaItem {
        media_key: get_str(idx(item, 0)).unwrap_or_default(),
        thumb: media_info.and_then(|m| get_str(idx(m, 0))),
        res_width: media_info.and_then(|m| get_i64(idx(m, 1))),
        res_height: media_info.and_then(|m| get_i64(idx(m, 2))),
        timestamp: get_i64(idx(item, 2)),
        dedup_key: get_str(idx(item, 3)),
        timezone_offset: get_i64(idx(item, 4)),
        creation_timestamp: get_i64(idx(item, 5)),
        is_archived: get_bool(idx(item, 13)),
        is_favorite: is_fav,
        duration,
        is_live_photo: Some(is_live),
        is_owned: Some(is_owned(item)),
        ..Default::default()
    }
}

pub fn parse_timeline_page(data: &Value) -> LibraryTimelinePage {
    let items = idx(data, 0)
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(parse_library_item).collect())
        .unwrap_or_default();
    LibraryTimelinePage {
        items,
        next_page_id: get_str(idx(data, 1)),
        last_item_timestamp: get_i64(idx(data, 2)),
    }
}

pub fn parse_generic_page(data: &Value) -> LibraryGenericPage {
    let items = idx(data, 0)
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(parse_library_item).collect())
        .unwrap_or_default();
    LibraryGenericPage {
        items,
        next_page_id: get_str(idx(data, 1)),
    }
}

pub fn parse_album(item: &Value) -> Album {
    let ext = last_obj(item).and_then(|o| o.get("72930366"));
    Album {
        media_key: get_str(idx(item, 0)).unwrap_or_default(),
        thumb: idx(item, 1).and_then(|m| get_str(idx(m, 0))),
        title: ext.and_then(|e| get_str(idx(e, 1))),
        item_count: ext.and_then(|e| get_i64(idx(e, 3))),
        is_shared: ext.and_then(|e| get_bool(idx(e, 4))),
        auth_key: ext.and_then(|e| get_str(idx(e, 5))),
    }
}

pub fn parse_albums_page(data: &Value) -> AlbumsPage {
    let items = idx(data, 0)
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(parse_album).collect())
        .unwrap_or_default();
    AlbumsPage {
        items,
        next_page_id: get_str(idx(data, 1)),
    }
}

pub fn parse_album_items_page(data: &Value) -> AlbumItemsPage {
    let items = idx(data, 1)
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(parse_library_item).collect())
        .unwrap_or_default();
    let header = idx(data, 3);
    AlbumItemsPage {
        items,
        next_page_id: get_str(idx(data, 2)),
        media_key: header.and_then(|h| get_str(idx(h, 0))),
        title: header.and_then(|h| get_str(idx(h, 1))),
        item_count: header.and_then(|h| get_i64(idx(h, 21))),
    }
}

pub fn parse_trash_page(data: &Value) -> TrashPage {
    let items = idx(data, 0)
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(parse_library_item).collect())
        .unwrap_or_default();
    TrashPage {
        items,
        next_page_id: get_str(idx(data, 1)),
    }
}

fn parse_takes_up_space_code(code: Option<i64>) -> Option<bool> {
    match code {
        Some(1) => Some(true),
        Some(2) => Some(false),
        _ => None,
    }
}

pub fn parse_locked_folder_page(data: &Value) -> LockedFolderPage {
    let next_page_id = get_str(idx(data, 0));
    let items = idx(data, 1)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|item| {
                    let media_arr = idx(item, 1);
                    let tail = item.as_array().and_then(|arr| {
                        arr.iter().rev().find(|elem| {
                            elem.as_object().is_some_and(|obj| {
                                obj.contains_key("76647426")
                                    || obj.contains_key("318563170")
                                    || obj.contains_key("129168200")
                            })
                        })
                    });
                    let duration = tail
                        .and_then(|t| t.get("76647426"))
                        .and_then(|v| get_i64(idx(v, 0)));
                    let q_inner = tail
                        .and_then(|t| t.get("318563170"))
                        .and_then(|v| idx(v, 0));
                    let takes_up_space =
                        parse_takes_up_space_code(q_inner.and_then(|q| get_i64(idx(q, 0))));
                    let space_taken = q_inner.and_then(|q| get_i64(idx(q, 1)));
                    let is_original_quality = q_inner
                        .and_then(|q| get_i64(idx(q, 2)))
                        .map(|c| c == 2);
                    MediaItem {
                        media_key: get_str(idx(item, 0)).unwrap_or_default(),
                        thumb: media_arr.and_then(|m| get_str(idx(m, 0))),
                        res_width: media_arr.and_then(|m| get_i64(idx(m, 1))),
                        res_height: media_arr.and_then(|m| get_i64(idx(m, 2))),
                        timestamp: get_i64(idx(item, 2)),
                        dedup_key: get_str(idx(item, 3)),
                        timezone_offset: get_i64(idx(item, 4)),
                        creation_timestamp: get_i64(idx(item, 5)),
                        duration,
                        takes_up_space,
                        space_taken,
                        is_original_quality,
                        ..Default::default()
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    LockedFolderPage {
        items,
        next_page_id,
    }
}

pub fn parse_bulk_media_info(data: &Value) -> Vec<BulkMediaInfo> {
    let Some(arr) = data.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .map(|item| {
            let inner = idx(item, 1);
            let quota_arr = inner
                .and_then(|v| v.as_array())
                .filter(|a| a.len() > 10)
                .and_then(|a| a.last())
                .filter(|q| q.is_array());
            let takes_up_code = quota_arr.and_then(|q| get_i64(idx(q, 0)));
            let quality_code = quota_arr.and_then(|q| get_i64(idx(q, 2)));
            BulkMediaInfo {
                media_key: get_str(idx(item, 0)).unwrap_or_default(),
                description_full: inner.and_then(|v| get_str(idx(v, 2))),
                file_name: inner.and_then(|v| get_str(idx(v, 3))),
                timestamp: inner.and_then(|v| get_i64(idx(v, 6))),
                timezone_offset: inner.and_then(|v| get_i64(idx(v, 7))),
                creation_timestamp: inner.and_then(|v| get_i64(idx(v, 8))),
                size: inner.and_then(|v| get_i64(idx(v, 9))),
                takes_up_space: parse_takes_up_space_code(takes_up_code),
                space_taken: quota_arr.and_then(|q| get_i64(idx(q, 1))),
                is_original_quality: quality_code.map(|c| c == 2),
            }
        })
        .collect()
}

pub fn parse_item_info(data: &Value) -> ItemInfo {
    let known_keys = [
        "15",
        "76647426",
        "146008172",
        "163238866",
        "225032867",
        "318563170",
        "525000000",
    ];
    let item = idx(data, 0);
    let ext_obj = item.and_then(|v| v.as_array()).and_then(|arr| {
        arr.iter().find_map(|elem| {
            elem.as_object()
                .filter(|obj| known_keys.iter().any(|k| obj.contains_key(*k)))
        })
    });

    let q_inner = ext_obj
        .and_then(|o| o.get("318563170"))
        .and_then(|v| idx(v, 0));
    let takes_up = parse_takes_up_space_code(q_inner.and_then(|q| get_i64(idx(q, 0))));
    let space_taken = q_inner.and_then(|q| get_i64(idx(q, 1)));
    let is_orig = q_inner
        .and_then(|q| get_i64(idx(q, 2)))
        .map(|c| c == 2);

    let media_info = item.and_then(|i| idx(i, 1));
    let video_ext = ext_obj.and_then(|o| o.get("76647426"));
    let video_stream_base_url = video_ext
        .and_then(|v| idx(v, 13))
        .and_then(|v| get_str(idx(v, 0)));
    let video_formats: Vec<i64> = video_ext
        .and_then(|v| idx(v, 7))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|entry| get_i64(idx(entry, 0)))
                .collect()
        })
        .unwrap_or_default();

    ItemInfo {
        media_key: item.and_then(|i| get_str(idx(i, 0))).unwrap_or_default(),
        dedup_key: item.and_then(|i| get_str(idx(i, 3))),
        res_width: media_info.and_then(|m| get_i64(idx(m, 1))),
        res_height: media_info.and_then(|m| get_i64(idx(m, 2))),
        timestamp: item.and_then(|i| get_i64(idx(i, 2))),
        timezone_offset: item.and_then(|i| get_i64(idx(i, 4))),
        creation_timestamp: item.and_then(|i| get_i64(idx(i, 5))),
        download_url: get_str(sparse_idx(data, 1)),
        download_original_url: get_str(sparse_idx(data, 7)),
        takes_up_space: takes_up,
        space_taken,
        is_original_quality: is_orig,
        is_archived: item.and_then(|i| get_bool(idx(i, 13))),
        is_favorite: ext_obj
            .and_then(|o| o.get("163238866"))
            .and_then(|v| idx(v, 0))
            .and_then(|v| get_bool(Some(v))),
        duration: video_ext.and_then(|v| get_i64(idx(v, 0))),
        is_live_photo: Some(ext_obj.is_some_and(|o| o.contains_key("146008172"))),
        live_photo_video_download_url: ext_obj
            .and_then(|o| o.get("146008172"))
            .and_then(|v| get_str(idx(v, 3))),
        description_full: get_str(sparse_idx(data, 10)),
        thumb: get_str(sparse_idx(data, 12)),
        video_stream_base_url,
        video_formats,
    }
}

pub fn parse_item_info_ext(data: &Value) -> ItemInfoExt {
    let item = idx(data, 0);
    let albums = item
        .and_then(|i| idx(i, 19))
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(parse_album).collect())
        .unwrap_or_default();
    let quota = item.and_then(|i| idx(i, 30));
    ItemInfoExt {
        media_key: item.and_then(|i| get_str(idx(i, 0))).unwrap_or_default(),
        description_full: item.and_then(|i| get_str(idx(i, 1))),
        file_name: item.and_then(|i| get_str(idx(i, 2))),
        timestamp: item.and_then(|i| get_i64(idx(i, 3))),
        timezone_offset: item.and_then(|i| get_i64(idx(i, 4))),
        size: item.and_then(|i| get_i64(idx(i, 5))),
        res_width: item.and_then(|i| get_i64(idx(i, 6))),
        res_height: item.and_then(|i| get_i64(idx(i, 7))),
        dedup_key: item.and_then(|i| get_str(idx(i, 11))),
        albums,
        takes_up_space: parse_takes_up_space_code(quota.and_then(|q| get_i64(idx(q, 0)))),
        space_taken: quota.and_then(|q| get_i64(idx(q, 1))),
        is_original_quality: quota.and_then(|q| get_i64(idx(q, 2))).map(|c| c == 2),
    }
}

pub fn parse_storage_quota(data: &Value) -> StorageQuota {
    let q = idx(data, 6);
    StorageQuota {
        total_used: q.and_then(|v| get_i64(idx(v, 0))).unwrap_or(0),
        total_available: q.and_then(|v| get_i64(idx(v, 1))).unwrap_or(0),
        used_by_gphotos: q.and_then(|v| get_i64(idx(v, 3))).unwrap_or(0),
    }
}

pub fn parse_remote_matches(data: &Value) -> Vec<RemoteMatch> {
    idx(data, 0)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|m| {
                    let info = idx(m, 1);
                    RemoteMatch {
                        hash: get_str(idx(m, 0)).unwrap_or_default(),
                        media_key: info.and_then(|i| get_str(idx(i, 0))),
                        timestamp: info.and_then(|i| get_i64(idx(i, 2))),
                        dedup_key: info.and_then(|i| get_str(idx(i, 3))),
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Extracts inner JSON payload from a Google `batchexecute` `wrb.fr` response body.
pub fn extract_wrb_payload(body: &str, rpcid: &str) -> Result<Value, (String, Option<i64>, bool)> {
    let line = body
        .lines()
        .find(|l| l.contains("wrb.fr"))
        .ok_or_else(|| (format!("No wrb.fr envelope found for {rpcid}"), None, true))?;
    let outer: Value = serde_json::from_str(line)
        .map_err(|e| (format!("Malformed wrb.fr JSON for {rpcid}: {e}"), None, true))?;
    let env = idx(&outer, 0)
        .ok_or_else(|| (format!("Missing envelope[0] for {rpcid}"), None, true))?;
    let payload_val = idx(env, 2);
    match payload_val {
        Some(Value::String(s)) if !s.is_empty() => serde_json::from_str(s)
            .map_err(|e| (format!("Malformed inner payload JSON for {rpcid}: {e}"), None, true)),
        _ => {
            let status = idx(env, 5);
            let code = status
                .and_then(|v| v.as_array().and_then(|a| a.first()).or(Some(v)))
                .and_then(|v| v.as_i64());
            if let Some(c) = code {
                Err((format!("Google API error {c} for {rpcid}"), Some(c), false))
            } else {
                Err((format!("Missing payload in response for {rpcid}"), None, true))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_extract_wrb_payload_and_quota() {
        let inner = serde_json::to_string(&json!([null, null, null, null, null, null, [1500000000, 15000000000_i64, null, 1200000000]])).unwrap();
        let body = format!(")]}}'\n123\n{}", serde_json::to_string(&json!([["wrb.fr", "EzwWhf", inner, null, null, null, "generic"]])).unwrap());
        let val = extract_wrb_payload(&body, "EzwWhf").unwrap();
        let q = parse_storage_quota(&val);
        assert_eq!(q.total_used, 1_500_000_000);
        assert_eq!(q.total_available, 15_000_000_000);
        assert_eq!(q.used_by_gphotos, 1_200_000_000);
    }

    #[test]
    fn test_extract_wrb_error_non_retryable() {
        let body = r#"[["wrb.fr","w7TP3c",null,null,null,[3],"generic"]]"#;
        let err = extract_wrb_payload(body, "w7TP3c").unwrap_err();
        assert_eq!(err.1, Some(3));
        assert!(!err.2);
    }

    #[test]
    fn test_parse_timeline_and_bulk_info() {
        let page = json!([
            [[
                "AF1QipABC",
                ["https://lh3.googleusercontent.com/abc", 4000, 3000],
                1700000000000_i64,
                "DEDUP123",
                25200000,
                1700000001000_i64,
                null,
                [],
                null,
                null,
                null,
                null,
                null,
                false,
                {"163238866": [true], "76647426": [5000]}
            ]],
            "NEXT_PAGE",
            1699999999000_i64
        ]);
        let parsed = parse_timeline_page(&page);
        assert_eq!(parsed.items.len(), 1);
        assert_eq!(parsed.items[0].media_key, "AF1QipABC");
        assert_eq!(parsed.items[0].dedup_key.as_deref(), Some("DEDUP123"));
        assert_eq!(parsed.items[0].is_favorite, Some(true));
        assert_eq!(parsed.items[0].duration, Some(5000));
        assert_eq!(parsed.next_page_id.as_deref(), Some("NEXT_PAGE"));

        let bulk = json!([[
            "AF1QipABC",
            [null, null, "desc", "IMG_2023.jpg", null, null, 1700000000000_i64, 25200000, 1700000001000_i64, 4200000, [1, 4200000, 2]]
        ]]);
        let b = parse_bulk_media_info(&bulk);
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].file_name.as_deref(), Some("IMG_2023.jpg"));
        assert_eq!(b[0].takes_up_space, Some(true));
        assert_eq!(b[0].space_taken, Some(4200000));
        assert_eq!(b[0].is_original_quality, Some(true));
    }

    #[test]
    fn test_parse_item_info_sparse_tail_video() {
        let data = json!([
            [
                "AF1QipVID",
                ["https://photos.fife.usercontent.google.com/pw/old", 1920, 864],
                1700000000000_i64,
                "DEDUP_VID",
                25200000,
                1700000001000_i64,
                null, null, null, null, null, null, null,
                false,
                null,
                {
                    "76647426": [
                        16149, null, 864, 1920, null, 4, null,
                        [[37, 864, 1920], [22, 576, 1280], [18, 288, 640]],
                        null, false, null, null, null,
                        ["https://lh3.googleusercontent.com/pw/abc"]
                    ],
                    "163238866": [false]
                }
            ],
            null,
            [],
            [],
            {
                "11": "cap",
                "13": "https://photos.fife.usercontent.google.com/pw/xyz"
            }
        ]);
        let info = parse_item_info(&data);
        assert_eq!(info.media_key, "AF1QipVID");
        assert_eq!(info.duration, Some(16149));
        assert_eq!(info.description_full.as_deref(), Some("cap"));
        assert_eq!(
            info.thumb.as_deref(),
            Some("https://photos.fife.usercontent.google.com/pw/xyz")
        );
        assert_eq!(
            info.video_stream_base_url.as_deref(),
            Some("https://lh3.googleusercontent.com/pw/abc")
        );
        assert_eq!(info.video_formats, vec![37, 22, 18]);
        assert!(info.download_url.is_none());
        assert!(info.download_original_url.is_none());
    }

    #[test]
    fn test_parse_bulk_media_info_quota_fields() {
        let bulk = json!([
            [
                "AF1QipORIG",
                [null, null, "desc", "orig.jpg", null, null, 1700000000000_i64, 0, 1700000001000_i64, 5242880, [1, 5242880, 2]]
            ],
            [
                "AF1QipFREE",
                [null, null, null, "free.jpg", null, null, 1700000000000_i64, 0, 1700000001000_i64, 123456, [2, 0, 1]]
            ],
            [
                "AF1QipUNKNOWN",
                [null, null, null, "unk.mp4", null, null, 1700000000000_i64, 0, 1700000001000_i64, 999999, [0, 0, 0]]
            ],
            [
                "AF1QipSHORT",
                [null, null, null, "short.jpg", null, null, 1700000000000_i64, 0, 1700000001000_i64, 5555]
            ]
        ]);
        let parsed = parse_bulk_media_info(&bulk);
        assert_eq!(parsed.len(), 4);

        assert_eq!(parsed[0].media_key, "AF1QipORIG");
        assert_eq!(parsed[0].file_name.as_deref(), Some("orig.jpg"));
        assert_eq!(parsed[0].takes_up_space, Some(true));
        assert_eq!(parsed[0].space_taken, Some(5242880));
        assert_eq!(parsed[0].is_original_quality, Some(true));

        assert_eq!(parsed[1].media_key, "AF1QipFREE");
        assert_eq!(parsed[1].file_name.as_deref(), Some("free.jpg"));
        assert_eq!(parsed[1].takes_up_space, Some(false));
        assert_eq!(parsed[1].space_taken, Some(0));
        assert_eq!(parsed[1].is_original_quality, Some(false));

        // Code 0 (UNSPECIFIED/UNKNOWN) and missing quota slot must stay None, NEVER false!
        assert_eq!(parsed[2].media_key, "AF1QipUNKNOWN");
        assert_eq!(parsed[2].takes_up_space, None);
        assert_eq!(parsed[3].media_key, "AF1QipSHORT");
        assert_eq!(parsed[3].takes_up_space, None);
    }

    #[test]
    fn test_parse_locked_folder_page() {
        let data = json!([
            "next_tok_123",
            [
                [
                    "AF1QipLOCK1",
                    ["https://lh3.googleusercontent.com/lock1", 1080, 1920],
                    1700000000000_i64,
                    "DK_LOCK1",
                    25200000,
                    1700000005000_i64,
                    { "76647426": [12345] }
                ],
                [
                    "AF1QipLOCK2",
                    null,
                    1700000010000_i64,
                    "DK_LOCK2",
                    25200000,
                    1700000015000_i64
                ]
            ]
        ]);
        let page = parse_locked_folder_page(&data);
        assert_eq!(page.next_page_id.as_deref(), Some("next_tok_123"));
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.items[0].media_key, "AF1QipLOCK1");
        assert_eq!(page.items[0].dedup_key.as_deref(), Some("DK_LOCK1"));
        assert_eq!(page.items[0].thumb.as_deref(), Some("https://lh3.googleusercontent.com/lock1"));
        assert_eq!(page.items[0].res_width, Some(1080));
        assert_eq!(page.items[0].res_height, Some(1920));
        assert_eq!(page.items[0].duration, Some(12345));
        assert_eq!(page.items[1].media_key, "AF1QipLOCK2");
        assert_eq!(page.items[1].dedup_key.as_deref(), Some("DK_LOCK2"));
        assert!(page.items[1].thumb.is_none());
        assert!(page.items[1].duration.is_none());

        // Extension object not at last slot should still yield video duration
        let shifted = json!([
            null,
            [[
                "AF1QipLOCK3",
                ["https://lh3.googleusercontent.com/lock3", 720, 1280],
                1700000020000_i64,
                "DK_LOCK3",
                25200000,
                1700000025000_i64,
                { "76647426": [81146] },
                null
            ]]
        ]);
        let shifted_page = parse_locked_folder_page(&shifted);
        assert_eq!(shifted_page.items[0].duration, Some(81146));
    }
}
