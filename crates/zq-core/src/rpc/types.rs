use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WizSession {
    pub at: String,
    pub f_sid: String,
    pub bl: String,
    pub path: String,
    pub account: String,
    pub rapt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StorageQuota {
    pub total_used: i64,
    pub total_available: i64,
    pub used_by_gphotos: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MediaItem {
    pub media_key: String,
    pub dedup_key: Option<String>,
    pub thumb: Option<String>,
    pub res_width: Option<i64>,
    pub res_height: Option<i64>,
    pub timestamp: Option<i64>,
    pub timezone_offset: Option<i64>,
    pub creation_timestamp: Option<i64>,
    pub is_archived: Option<bool>,
    pub is_favorite: Option<bool>,
    pub duration: Option<i64>,
    pub is_live_photo: Option<bool>,
    pub is_owned: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Album {
    pub media_key: String,
    pub title: Option<String>,
    pub thumb: Option<String>,
    pub item_count: Option<i64>,
    pub is_shared: Option<bool>,
    pub auth_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BulkMediaInfo {
    pub media_key: String,
    pub description_full: Option<String>,
    pub file_name: Option<String>,
    pub timestamp: Option<i64>,
    pub timezone_offset: Option<i64>,
    pub creation_timestamp: Option<i64>,
    pub size: Option<i64>,
    pub takes_up_space: Option<bool>,
    pub space_taken: Option<i64>,
    pub is_original_quality: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ItemInfo {
    pub media_key: String,
    pub dedup_key: Option<String>,
    pub res_width: Option<i64>,
    pub res_height: Option<i64>,
    pub timestamp: Option<i64>,
    pub timezone_offset: Option<i64>,
    pub creation_timestamp: Option<i64>,
    pub download_url: Option<String>,
    pub download_original_url: Option<String>,
    pub takes_up_space: Option<bool>,
    pub space_taken: Option<i64>,
    pub is_original_quality: Option<bool>,
    pub is_archived: Option<bool>,
    pub is_favorite: Option<bool>,
    pub duration: Option<i64>,
    pub is_live_photo: Option<bool>,
    pub live_photo_video_download_url: Option<String>,
    pub description_full: Option<String>,
    pub thumb: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ItemInfoExt {
    pub media_key: String,
    pub dedup_key: Option<String>,
    pub description_full: Option<String>,
    pub file_name: Option<String>,
    pub timestamp: Option<i64>,
    pub timezone_offset: Option<i64>,
    pub size: Option<i64>,
    pub res_width: Option<i64>,
    pub res_height: Option<i64>,
    pub albums: Vec<Album>,
    pub takes_up_space: Option<bool>,
    pub space_taken: Option<i64>,
    pub is_original_quality: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTimelinePage {
    pub items: Vec<MediaItem>,
    pub next_page_id: Option<String>,
    pub last_item_timestamp: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibraryGenericPage {
    pub items: Vec<MediaItem>,
    pub next_page_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AlbumsPage {
    pub items: Vec<Album>,
    pub next_page_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AlbumItemsPage {
    pub items: Vec<MediaItem>,
    pub next_page_id: Option<String>,
    pub media_key: Option<String>,
    pub title: Option<String>,
    pub item_count: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TrashPage {
    pub items: Vec<MediaItem>,
    pub next_page_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RemoteMatch {
    pub hash: String,
    pub media_key: Option<String>,
    pub dedup_key: Option<String>,
    pub timestamp: Option<i64>,
}
