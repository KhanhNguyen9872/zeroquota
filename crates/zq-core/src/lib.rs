pub mod account_io;
pub mod autostart;
pub mod bandwidth;
pub mod config;
pub mod db;
pub mod dedup;
pub mod diagnostics;
pub mod exif;
pub mod keyring_store;
pub mod metrics;
pub mod quota_details;
pub mod reclaimer;
pub mod rpc;
pub mod share;
pub mod state;
pub mod sync_engine;
pub mod takeout;
pub mod tunnel;
pub mod updater;
pub mod uploader;
pub mod vault;
pub mod web;
pub mod weblogin;

pub use config::{AppPaths, AppSettings};
pub use db::Database;
pub use state::AppState;

pub fn urlencoding_decode(input: &str) -> String {
    urlencoding::decode(input)
        .map(|s| s.into_owned())
        .unwrap_or_else(|_| input.to_string())
}
