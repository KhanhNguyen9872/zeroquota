# ZeroQuota — Design & Roadmap

> Tài liệu lưu trữ đầy đủ ý tưởng, quyết định kiến trúc, nguồn upstream (license & tag đã xác minh), và lộ trình triển khai để không mất context qua các phiên làm việc.

---

## 1. Tầm nhìn & Vấn đề giải quyết

Xây dựng **ZeroQuota** — **một ứng dụng Desktop (kèm tùy chọn WebUI) thật sự** cho Google Photos — cảm giác mượt như app Android / `photos.google.com`, nhưng tích hợp sẵn toàn bộ năng lực quản lý chuyên sâu và backup không giới hạn (Pixel 1 spoof) mà hiện nay người dùng phải chắp vá từ 3–4 công cụ rời rạc.

### Khoảng trống thị trường (`[VERIFIED]`)

| Tính năng | Công cụ hiện có | Hạn chế |
|---|---|---|
| Kéo thả upload unlimited (Pixel 1 spoof) | `xob0t/gotohp`, `shishir0x/photos0x` | Chỉ có hộp drop-zone upload, **không** duyệt được thư viện ảnh/video |
| Auto-sync thư mục nền trên Desktop | `shishir0x/GoogleUnlimited` | Chỉ đẩy ngầm 1 chiều, không có Gallery, không convert quota |
| Lọc `Space-Consuming` & xóa hàng loạt | `xob0t/Google-Photos-Toolkit` (GPTK) | Chỉ là userscript chạy trên trình duyệt, mọi khâu tải/fix EXIF/up lại làm tay |
| Tự động chuyển Quota → Unlimited | `nbarari/gphotos-storage-recovery`, `AleksanderZverev/GooglePhotosQuotaReclaim` | Phụ thuộc browser automation hoặc cắm máy Pixel 1 thật qua ADB |
| **App Desktop/WebUI gom tất cả + Gallery như app Android** | **Chưa có** | ZeroQuota giải quyết trọn vẹn trong 1 ứng dụng duy nhất |

---

## 2. Chiến lược Repo sạch — Không fork full

Repo `zeroquota` chỉ chứa **code Rust + React/TypeScript gốc** của dự án, không copy-paste hay fork nguyên repo upstream.

### Manifest `upstream.lock.json` + `cargo xtask`
- Khai báo URL repo + tag/commit cố định trong `upstream.lock.json` để build luôn tái lập (reproducible).
- Thư mục `.vendor/` nằm trong `.gitignore`:
  1. **`cargo xtask fetch`**: tự `git clone --depth 1` `xob0t/gotohp` tại đúng tag đã pin (`v0.11.1`) và chuẩn bị bản `ExifTool` (`13.69`).
  2. **`cargo xtask build`**: biên dịch `gotohp-cli` thành **Tauri `externalBin` sidecar**, đóng gói kèm ExifTool (hoặc dùng ExifTool hệ thống nếu có), sau đó build app Desktop + WebUI frontend.
- Khi Google đổi Mobile API và `gotohp` có bản vá, chỉ cần bump 1 dòng commit/tag trong `upstream.lock.json` rồi chạy lại `cargo xtask build`.

### Upstream Credits & License (`[VERIFIED]`)

| Repo / Tool | Pinned Version | License | Vai trò trong ZeroQuota |
|---|---|---|---|
| [`xob0t/gotohp`](https://github.com/xob0t/gotohp) | `v0.11.1` | **MIT** | Tự clone lúc build để compile sidecar `gotohp-cli` xử lý Pixel 1 spoof upload, SHA-1 dedup, Live Photos, album |
| [`xob0t/Google-Photos-Toolkit`](https://github.com/xob0t/Google-Photos-Toolkit) | `v3.3.2` | **MIT** | Tham chiếu/port schema Web RPC (`batchexecute`) sang module Rust thuần (`src-tauri/src/rpc/`) cho Gallery, filter `Space-Consuming`, album, trash/empty trash |
| **ExifTool** (Oliver Betz / Phil Harvey) | `13.69` | Artistic / Perl (xác nhận gói trước khi phân phối) | Ghi cứng EXIF / QuickTime date chuẩn (xử lý an toàn cả ảnh ruột JPEG đội lốt `.png`) |

> Bắt buộc giữ mục **Credits & Upstream** trong `README.md` và thông báo bản quyền MIT trong `THIRD_PARTY_NOTICES.md`.

### Khả năng nâng cấp lên 100% Pure Rust
Mọi thao tác upload đi qua trait `UploadEngine` (`src-tauri/src/uploader/`).
- **v1**: dùng `GotohpSidecarEngine` (gọi `gotohp-cli`, ra bản chạy thật nhanh nhất).
- **v2 (tùy chọn)**: thay thế/bổ sung `PureRustEngine` (`prost` Protobuf trực tiếp tới Google Mobile API) mà không đụng vào UI, SQLite hay state-machine Reclaimer.

---

## 3. Kiến trúc hệ thống

```mermaid
flowchart TD
    UI["Frontend: React + TypeScript + Tailwind + TanStack Virtual"]
    Desktop["Tauri v2 Desktop WebView (WebView2 / WKWebView)"]
    WebSrv["Embedded Axum HTTP + WebSocket Server (Tùy chọn)"]
    Core["Rust Core (src-tauri)"]
    Auth["auth/: Mini WebView EmbeddedSetup + CookieManager + Keyring"]
    RPC["rpc/: Google Photos Web RPC (batchexecute)"]
    DB["db/: SQLite Cache + Hash Index + Job State"]
    Uploader["uploader/: Trait UploadEngine"]
    Sidecar["Sidecar: gotohp-cli (clones from xob0t/gotohp at build)"]
    Exif["ExifTool Sidecar / System Binary"]
    Reclaimer["reclaimer/: Quota-to-Unlimited State Machine"]
    Sync["sync/: notify Watcher + File Lock/Stability + SHA-1"]
    Takeout["takeout/: Smart Zip Importer + Selective EXIF"]

    UI --> Desktop
    UI --> WebSrv
    Desktop --> Core
    WebSrv --> Core
    Core --> Auth
    Core --> RPC
    Core --> DB
    Core --> Uploader
    Core --> Reclaimer
    Core --> Sync
    Core --> Takeout
    Uploader --> Sidecar
    Reclaimer --> RPC
    Reclaimer --> Exif
    Reclaimer --> Uploader
    Reclaimer --> DB
    Takeout --> Exif
    Takeout --> DB
    Takeout --> Uploader
    Sync --> DB
    Sync --> Uploader
```

### Cấu trúc thư mục dự kiến

```text
zeroquota/
├── README.md                    # Giới thiệu, tính năng, hướng dẫn build, Credits & Licenses
├── THIRD_PARTY_NOTICES.md       # Bản quyền MIT của xob0t/gotohp & xob0t/Google-Photos-Toolkit
├── LICENSE                      # MIT License
├── upstream.lock.json           # Pin URL + tag/commit cho gotohp (v0.11.1), GPTK (v3.3.2), exiftool (13.69)
├── docs/
│   └── PLAN.md                  # Tài liệu thiết kế này trong repo
├── xtask/                       # Rust build orchestrator: fetch .vendor/, build sidecars, package
├── src-tauri/                   # Rust Core (Tauri v2)
│   ├── src/
│   │   ├── main.rs
│   │   ├── auth/                # Mini WebView login, WebView2 cookie hook, OS Keyring
│   │   ├── rpc/                 # Google Photos Web RPC (timeline, quota flag, albums, download, trash)
│   │   ├── db/                  # SQLite schema, migrations, SHA-1 index, job checkpoints
│   │   ├── uploader/            # Trait UploadEngine + GotohpSidecarEngine
│   │   ├── reclaimer/           # State-machine chuyển Quota -> Unlimited có crash recovery
│   │   ├── sync/                # Folder watcher (notify) + file lock/stability check + SHA-1
│   │   ├── takeout/             # Smart Takeout zip/folder importer
│   │   └── web/                 # Optional Axum WebUI server (phục vụ chung bundle frontend)
│   ├── binaries/                # (.gitignore) sidecar binaries do xtask build đặt vào
│   └── tauri.conf.json
├── src/                         # Frontend (React + TypeScript + Tailwind + TanStack Virtual)
│   ├── pages/
│   │   ├── Photos.tsx           # Virtualized Masonry Grid timeline + lightbox ảnh/video
│   │   ├── Reclaimer.tsx        # Quét Space-Consuming, progress pipeline, pause/resume
│   │   ├── Sync.tsx             # Quản lý thư mục auto-sync, drag & drop queue
│   │   ├── Takeout.tsx          # Kéo thả takeout-*.zip, báo cáo lọc trùng & EXIF
│   │   ├── Accounts.tsx         # Multi-account switcher & migration wizard
│   │   └── Settings.tsx         # Threads, proxy, WebUI server toggle, ExifTool path
│   └── components/
└── .vendor/                     # (.gitignore) tự clone từ upstream.lock.json lúc build
```

---

## 4. Chi tiết các module cốt lõi

### 4.1. `auth/` — Mini WebView Login dạng Mobile (1 lần login, ăn cả 2 API)
1. Mở cửa sổ Tauri WebView con riêng trỏ vào `https://accounts.google.com/EmbeddedSetup`.
2. Người dùng đăng nhập Google + 2FA trực tiếp như trên Android.
3. Rust hook **WebView2 `ICoreWebView2CookieManager`** (`webview2-com` crate trên Windows; `WKHTTPCookieStore` trên macOS) để đọc cookie **`HttpOnly`**:
   - Bắt `oauth_token` ngay khi xuất hiện → truyền vào `gotohp-cli creds add` (lưu `auth_data` Mobile API).
   - Chuyển nhanh qua `photos.google.com` trong cùng WebView trước khi đóng để hốt luôn session cookies web (`SAPISID`, `__Secure-1PSID`...) phục vụ module `rpc/`.
4. Lưu toàn bộ secrets qua **OS Keyring / Windows DPAPI** (`keyring` crate) — tuyệt đối không ghi plaintext ra config.
5. Hỗ trợ nhiều tài khoản và chuyển đổi nhanh 1 click.

### 4.2. `reclaimer/` — Chuyển đổi Quota → Unlimited tự động (an toàn tuyệt đối)
State-machine lưu từng item trong SQLite:
```text
SCAN -> SNAPSHOT_META -> DOWNLOAD -> VERIFY -> FIX_EXIF -> TRASH_AND_EMPTY -> REUPLOAD -> RESTORE_ALBUMS -> DONE
```
- **Lưu metadata trước khi xóa**: ngày giờ gốc (`timestamp` + timezone) và **danh sách tất cả `albumId`** đang chứa item đó.
- **Tự sửa EXIF chuẩn**:
  - Nhận diện `FileType` thật bằng magic bytes (không tin đuôi file) — tự xử lý các ảnh ruột JPEG đội lốt `.png` bằng temp-rename khi ghi EXIF (bài học thực tế từ đợt migrate `379/379` ảnh screenshot).
  - Ghi `DateTimeOriginal`, `CreateDate`, `ModifyDate`, `OffsetTimeOriginal=+07:00` cho ảnh; ghi UTC `QuickTime:*CreateDate` cho `.mp4`/`.mov`.
- **Chỉ xóa bản cloud cũ** khi bản tải về vượt qua kiểm tra `VERIFY` (tồn tại, size > 0, header hợp lệ, hash khớp).
- **Pause / Resume / Crash Recovery**: tắt app/rớt mạng bật lại chạy đúng bước đang dở.

### 4.3. `takeout/` — Smart Takeout Importer
- Kéo thả trực tiếp `takeout-*.zip` (hỗ trợ cả zip 30–50 GB).
- Loại bỏ sidecar `.MP` của Motion Photo **chỉ khi** có cặp `.MP.jpg` đi kèm.
- Tính SHA-1 trước khi đụng byte: lọc trùng trong cùng zip & với toàn bộ SQLite thư viện hiện tại (bắt cả trường hợp khác đuôi `.jpg` vs `.jpeg`).
- **Quy tắc vàng chống phá SHA-1**:
  - File **đã có EXIF/QuickTime date hợp lệ** → **không** chạy ExifTool sửa byte (chỉ set `mtime` từ `.json`), để Google Photos cloud tự dedup SHA-1.
  - File **thiếu ngày gốc** → nhúng EXIF/QuickTime `+07:00` từ `.json` `photoTakenTime.timestamp`, fallback parse tên file (`PXL_`, `Screenshot_`, `IMG_`, `VID_`, `FB_IMG_`, Unix ms, bỏ qua `received_*`).

### 4.4. `sync/` — Auto-Sync & Kéo thả
- Theo dõi nhiều thư mục bằng `notify` crate + System Tray chạy nền.
- **Active download & lock detection**: kiểm tra độ ổn định dung lượng nhiều nhịp + exclusive lock check để tránh đẩy nhầm `.part`, `.mdm.part`, `.crdownload`, video OBS/render đang ghi.
- Dedup SHA-1 đa nhân (`rayon`), tự gắn album theo tên thư mục (tùy chọn).

### 4.5. Bộ tính năng nâng cao
- **Deep Filters**: `Space-Consuming` / `Free`, ảnh thiếu EXIF, file > X MB, video 4K, đồ Google tự tạo (Collage/Animation/Cinematic), lọc theo khoảng ngày & loại MIME.
- **Duplicate Finder**: trùng tuyệt đối (SHA-1) và trùng thị giác (Perceptual Hash / dHash).
- **Account Migration Wizard**: chuyển toàn bộ thư viện từ Acc A sang Acc Unlimited B có kiểm chứng từng lô rồi mới hỗ trợ dọn Acc A.
- **WebUI Mode (`axum`)**: bật công tắc để truy cập Gallery & quản lý upload queue từ điện thoại/máy khác qua LAN (có bảo vệ mật khẩu/token).
- **Tích hợp Windows**: menu chuột phải *"Upload Unlimited..."*, tự khởi động cùng Windows (tùy chọn).

---

## 5. Lộ trình triển khai (6 Phase)

| Phase | Mục tiêu | Definition of Done |
|---|---|---|
| **Phase 0 — Bootstrap & xtask** | Khung repo Tauri v2 + React/TS + `upstream.lock.json` + `cargo xtask` | `cargo xtask fetch && cargo xtask build` tự clone `xob0t/gotohp`, compile `gotohp-cli` sidecar và mở được cửa sổ app trống |
| **Phase 1 — Mini-WebView Auth** | Login `EmbeddedSetup` tự bắt `oauth_token` + cookies web, lưu Keyring | Đăng nhập 1 lần trong app, `gotohp-cli creds list` thấy acc, module `rpc/` gọi được thông tin quota tài khoản |
| **Phase 2 — Upload, Drag&Drop & Smart Takeout** | Drop-zone upload đa luồng + Smart Takeout Importer + ExifTool wrapper | Kéo thả file/thư mục hoặc `takeout-*.zip` tự dedup SHA-1, sửa EXIF có chọn lọc, upload unlimited không lỗi |
| **Phase 3 — Gallery & Deep Filters** | Port RPC từ GPTK sang `rpc/` + SQLite cache + Virtualized Masonry Grid | Cuộn mượt 10k+ ảnh/video, xem full-res, lọc chuẩn `Space-Consuming` / thiếu EXIF / dung lượng lớn |
| **Phase 4 — 1-Click Quota Reclaimer** | State-machine SQLite đầy đủ + Pause/Resume + khôi phục album | Chạy thử lô nhỏ `Space-Consuming` → tự tải, fix EXIF, verify, trash/empty trash, reupload unlimited, gắn lại album cũ; quota tụt đúng về 0 |
| **Phase 5 — Auto-Sync, WebUI & Polish** | `notify` watcher nền + `axum` WebUI + Duplicate Finder + Multi-account Migration + đóng gói `.msi`/`.exe` | App chạy tray auto-sync ổn định, WebUI truy cập được qua LAN, đóng gói bản release hoàn chỉnh |

---

## 6. Môi trường phát triển đã xác nhận (`[VERIFIED]`)

- **GitHub CLI (`gh`)**: đã đăng nhập `KhanhNguyen9872` (https, scopes: `repo`, `workflow`, `gist`, `read:org`).
- **Toolchain local**: `rustc`, `cargo`, `node`, `npm`, `pnpm`, `go`, `git`, `ExifTool 13.69` (`C:\Users\Khanh9872\AppData\Local\Programs\ExifTool\ExifTool.exe`).
- **Upstream tags đã pin**: `xob0t/gotohp` `v0.11.1` (MIT), `xob0t/Google-Photos-Toolkit` `v3.3.2` (MIT).
- **Rủi ro chính cần quản lý**: Toàn bộ thao tác private API và Pixel 1 spoof phụ thuộc vào backend không chính thức của Google → luôn tách tầng `rpc/` và `uploader/` dễ vá; **nguyên tắc sắt của `reclaimer/`**: không bao giờ xóa cloud khi bản local chưa tải xong và vượt qua `VERIFY`.
