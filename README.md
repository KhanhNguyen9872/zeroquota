# ZeroQuota

An all-in-one **Desktop + optional WebUI** Google Photos client built with **Rust (Tauri v2)** and **React/TypeScript** — combining a native gallery experience, automatic mobile OAuth token capture, drag-and-drop unlimited uploads, background folder auto-sync, Smart Takeout importing, and a safe 1-click **Quota → Unlimited** reclaimer.

> **Status:** Planning / Bootstrap (see [docs/PLAN.md](docs/PLAN.md) for the full architecture and 6-phase roadmap).

---

## Key Features (Planned)

- **Mini-WebView Mobile Login**: Sign in via Google Android `EmbeddedSetup` in a compact embedded window; automatically captures `HttpOnly` `oauth_token` (for mobile API) and `photos.google.com` session cookies (for web RPC) in a single login. Stored securely in OS Keyring / Windows DPAPI.
- **Desktop + WebUI Gallery**: Virtualized Masonry Grid (100k+ items) backed by local SQLite cache, full-res photo/video viewer, and an optional embedded `axum` WebUI server for LAN access.
- **Deep Filters**: Isolate `Space-Consuming` vs free items, missing EXIF dates, files over X MB, 4K videos, auto-creations, and SHA-1 / perceptual duplicates.
- **1-Click Quota → Unlimited Reclaimer**: Crash-recoverable SQLite state machine (`SCAN → SNAPSHOT_META → DOWNLOAD → VERIFY → FIX_EXIF → TRASH_AND_EMPTY → REUPLOAD → RESTORE_ALBUMS`) that preserves timestamps and album memberships and never deletes cloud items until local downloads pass verification.
- **Auto-Sync & Drag-and-Drop**: Multi-folder background watcher (`notify`) with active-download/file-lock stability detection and parallel SHA-1 deduplication (`rayon`).
- **Smart Takeout Importer**: Drop `takeout-*.zip` archives directly — skips paired `.MP` Motion Photo sidecars, deduplicates by SHA-1 against your library DB, and injects EXIF/QuickTime dates **only** into files lacking internal dates (preserving untouched bytes on already-dated files so cloud SHA-1 dedup still works).
- **Multi-Account & Migration**: Switch between accounts in one click and migrate media from account A to unlimited account B with verification.

---

## Tech Stack

- **Desktop Shell & Backend Core**: Rust, Tauri v2 (`WebView2` / `WKWebView`), SQLite, `reqwest`, `axum`, `notify`, `rayon`, `keyring`
- **Frontend**: React, TypeScript, Tailwind CSS, TanStack Virtual
- **Build Orchestrator**: `cargo xtask` + `upstream.lock.json`
- **Upload Engine (v1)**: Sidecar `gotohp-cli` built automatically from pinned upstream `xob0t/gotohp` (behind a clean `UploadEngine` trait so a future pure-Rust `prost` Protobuf backend can swap in cleanly)
- **Metadata Engine**: ExifTool (handles EXIF/QuickTime dates and JPEG-in-`.png` mismatches safely)

---

## Non-Fork Build Strategy

ZeroQuota keeps this repository **clean** — it does **not** vendor or full-fork upstream repositories.

- [`upstream.lock.json`](upstream.lock.json) pins exact upstream Git URLs, release tags, and licenses.
- `cargo xtask fetch` (planned in Phase 0) shallow-clones upstream sources into `.vendor/` (gitignored).
- `cargo xtask build` compiles `gotohp-cli` into a Tauri `externalBin` sidecar and bundles the app.

When upstream updates for Google API changes, bumping the pinned ref in `upstream.lock.json` and rebuilding picks up the fix cleanly.

---

## Credits & Upstream

ZeroQuota builds on the work of these open-source projects:

| Project | Version / Tag | License | Role |
|---|---|---|---|
| [`xob0t/gotohp`](https://github.com/xob0t/gotohp) | `v0.11.1` | MIT | Cloned at build time via `upstream.lock.json` to compile the `gotohp-cli` sidecar (Pixel 1 spoof uploads, SHA-1 dedup, Live Photos, albums) |
| [`xob0t/Google-Photos-Toolkit`](https://github.com/xob0t/Google-Photos-Toolkit) | `v3.3.2` | MIT | Reference for Google Photos Web RPC (`batchexecute`) endpoints ported into pure Rust (`src-tauri/src/rpc/`) |
| [ExifTool](https://exiftool.org/) (Phil Harvey / Oliver Betz Windows build) | `13.69` | Artistic / Perl | Reliable EXIF & QuickTime timestamp embedding (including extension/content mismatch handling) |

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full license attributions.

---

## Documentation

- Architecture, module specs, and 6-phase roadmap: [docs/PLAN.md](docs/PLAN.md)

## Disclaimer

ZeroQuota interacts with unofficial Google Photos endpoints and device-profile upload behavior. Use at your own risk and always keep independent local backups of important media.

## License

MIT — see [LICENSE](LICENSE).
