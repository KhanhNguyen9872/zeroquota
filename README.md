# ZeroQuota

An all-in-one **Desktop + optional WebUI** Google Photos client built with **Rust (Tauri v2)** and **React/TypeScript** — combining a native gallery experience, automatic mobile OAuth token capture, drag-and-drop unlimited uploads, background folder auto-sync, Smart Takeout importing, and a safe 1-click **Quota → Unlimited** reclaimer.

> All 6 phases (Phase 0 → Phase 5) are implemented and compile cleanly with passing automated tests. See [docs/PLAN.md](docs/PLAN.md) for architecture details.

---

## Implemented Features

- **Mini-WebView Mobile Login (`src-tauri/src/auth_webview.rs`)**: Opens Google Android `EmbeddedSetup` in a compact embedded WebView2 window, automatically captures the `HttpOnly` `oauth_token` cookie (for mobile API) and `photos.google.com` session cookies (for web RPC) in one sign-in, and stores web sessions in OS Keyring / Windows DPAPI (`crates/zq-core/src/keyring_store.rs`). Manual token/cookie fallback is available for WebUI mode.
- **Desktop + Optional Axum WebUI (`crates/zq-core/src/web.rs`)**: Native Tauri v2 desktop app plus a toggleable embedded `axum` HTTP + WebSocket server serving the exact same React/TS bundle for LAN/browser access (optional Bearer token auth).
- **Gallery & Deep Filters (`src/pages/PhotosPage.tsx`, `crates/zq-core/src/rpc/`)**: Virtualized timeline grid (`@tanstack/react-virtual`) backed by local SQLite cache (`crates/zq-core/src/db.rs`). Port of `Google-Photos-Toolkit` Web RPC (`batchexecute`) with filters for `Space-Consuming`, `Free / Unlimited`, `Videos`, `Favorites`, `Archived`, `Missing EXIF`, minimum file size, album, and filename search.
- **1-Click Quota → Unlimited Reclaimer (`crates/zq-core/src/reclaimer.rs`)**: Crash-recoverable SQLite state machine (`pending → verified → await_trash_purge → reuploading → done`) with Pause/Resume, album membership restoration, ExifTool date fixing, and a hard safety gate that refuses to trash cloud items until local downloads pass integrity validation and SHA-1 hashing.
- **Auto-Sync & Drag-and-Drop (`crates/zq-core/src/sync_engine.rs`)**: Multi-folder background watcher (`notify`) with active-download exclusion (`.part`, `.mdm.part`, `.crdownload`, `.tmp`, `~$*`), file-size stability checks, and parallel SHA-1 deduplication (`rayon`).
- **Smart Takeout Importer (`crates/zq-core/src/takeout.rs`)**: Accepts `takeout-*.zip` or extracted folders, skips `.MP` Motion Photo sidecars only when paired `.MP.jpg` exists, deduplicates by SHA-1 against SQLite, keeps already-dated files byte-identical (preserving cloud SHA-1 dedup), and injects `+07:00` EXIF/QuickTime timestamps via ExifTool (including JPEG-in-`.png` temp-rename handling) only when missing.
- **Duplicate Finder (`crates/zq-core/src/dedup.rs`)**: Exact SHA-1 groups and 64-bit perceptual dHash clustering (Hamming distance).
- **Non-Fork Build Orchestrator (`xtask/` + `upstream.lock.json`)**: Automatically shallow-clones `xob0t/gotohp@v0.11.1` into gitignored `.vendor/` and compiles `gotohp-cli` as a Tauri `externalBin` sidecar.

---

## Tech Stack

- **Desktop Shell & Core**: Rust, Tauri v2 (`WebView2`), SQLite (`rusqlite` bundled), `reqwest` (`rustls-tls`), `axum`, `notify`, `rayon`, `zip`, `image`, `keyring`
- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS v4, TanStack Virtual, `lucide-react`
- **Upload Engine (v1)**: Sidecar `gotohp-cli` compiled from pinned `xob0t/gotohp` behind the `UploadEngine` trait (`crates/zq-core/src/uploader.rs`) so a future pure-Rust Protobuf engine can swap in cleanly.
- **Metadata Engine**: ExifTool (`OliverBetz.ExifTool`)

---

## Prerequisites

- Rust (`rustc`, `cargo`)
- Go (`>= 1.22`) — required by `cargo xtask build-sidecar` to compile `gotohp-cli`
- Node.js + `pnpm`
- Git
- Optional (recommended for EXIF writing): ExifTool (`winget install -e --id OliverBetz.ExifTool`)

---

## Build & Run

```powershell
# 1. Verify toolchain & install frontend packages
cargo xtask check-tools
pnpm install

# 2. Fetch pinned upstream (xob0t/gotohp v0.11.1), compile sidecar, build frontend & release executable
cargo xtask build

# 3. Optional: build installer bundle (.msi / .exe NSIS)
cargo xtask build --bundle

# 4. Run ZeroQuota desktop app
.\target\release\zeroquota.exe
```

## Test in Under a Minute

```powershell
cargo test --workspace
pnpm run build
```

---

## Credits & Upstream

ZeroQuota keeps this repository clean — it does **not** fork or vendor full upstream repositories.

| Project | Version / Tag | License | Role |
|---|---|---|---|
| [`xob0t/gotohp`](https://github.com/xob0t/gotohp) | `v0.11.1` | MIT | Cloned at build time via `upstream.lock.json` to compile the `gotohp-cli` sidecar (Pixel 1 spoof uploads, SHA-1 dedup, Live Photos, albums) |
| [`xob0t/Google-Photos-Toolkit`](https://github.com/xob0t/Google-Photos-Toolkit) | `v3.3.2` | MIT | Reference for Google Photos Web RPC (`batchexecute`) endpoints ported into pure Rust (`crates/zq-core/src/rpc/`) |
| [ExifTool](https://exiftool.org/) (Phil Harvey / Oliver Betz Windows build) | `13.69` | Artistic / Perl | Reliable EXIF & QuickTime timestamp embedding (including extension/content mismatch handling) |

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full license attributions.

## Disclaimer

ZeroQuota interacts with unofficial Google Photos endpoints and device-profile upload behavior. Use at your own risk and always keep independent local backups of important media.

## License

MIT — see [LICENSE](LICENSE).
