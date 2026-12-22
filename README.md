<div align="center">

<img src="docs/logo.png" alt="ZeroQuota Logo" width="96" height="96" />

# ZeroQuota

**A fast, modern desktop client for Google Photos — with automatic sync, Takeout import, and smart storage reclamation.**

[![Latest Release](https://img.shields.io/github/v/release/KhanhNguyen9872/zeroquota?style=flat-square&color=059669)](https://github.com/KhanhNguyen9872/zeroquota/releases)
[![PWA Connect Hub](https://img.shields.io/badge/PWA_Hub-ZeroQuota_Connect-10b981?style=flat-square)](https://khanhnguyen9872.github.io/zeroquota/)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-334155?style=flat-square)](#download--install)
[![Languages](https://img.shields.io/badge/languages-English%20%7C%20Ti%E1%BA%BFng%20Vi%E1%BB%87t-0284c7?style=flat-square)](#features)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](LICENSE)

</div>

---

ZeroQuota brings a responsive, desktop-native experience to Google Photos across **Windows, macOS, and Linux** — with an optional browser-based WebUI for access on your local network. Browse your library offline, monitor real-time storage usage, keep local folders automatically backed up, and reclaim Drive quota safely without losing your dates, albums, favorites, or descriptions.

<p align="center">
  <img src="docs/screenshots/reclaimer-light.png" alt="ZeroQuota Quota Reclaimer (Light Mode)" width="100%" />
</p>

## Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/quota-modal-light.png" alt="Storage and Google One Plan Overview" />
      <br />
      <sub><b>Storage &amp; Google One Details</b> — per-service breakdown and plan info</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/sync-dark.png" alt="Auto-Sync and Transfer Queue in Dark Mode" />
      <br />
      <sub><b>Auto-Sync &amp; Transfer Queue</b> — live uploads &amp; watched folders (Dark Mode)</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/screenshots/settings-light.png" alt="Appearance, Language and Upload Settings" width="88%" />
      <br />
      <sub><b>Appearance, Language &amp; Upload Settings</b> — Light/Dark theme, English/Tiếng Việt, Live Photos &amp; WebUI</sub>
    </td>
  </tr>
</table>

---

## Features

- **Modern Desktop Experience** — Light & Dark themes (Light by default), full **English & Tiếng Việt** interface (including tray menu and dialogs), Google Photos-style justified aspect-ratio grid, zoom/pan media viewer with instant thumbnail previews and smooth video playback, right-click context menus, and background system tray support.
- **Quota Reclaimer** — Automatically detects photos and videos consuming Google Drive storage and safely re-uploads them in zero-quota mode while restoring capture dates, albums, favorites, and descriptions. Includes a 5-step progress view, pause/resume, and automatic recovery if interrupted.
- **Auto-Sync & Drag-and-Drop** — Watch local folders for automatic background backups, drag and drop files, folders, or ZIP archives anywhere in the window, and manage a live transfer queue with pause, resume, retry, and history.
- **Smart Takeout Import** — Import Google Takeout ZIP archives or extracted folders with automatic duplicate skipping and accurate date/timestamp preservation.
- **Multi-Account & Easy Portability** — Manage multiple Google accounts with isolated libraries, watched folders, queues, and history. Sign in via the built-in window, or import/export accounts via JSON file or clipboard.
- **Fast, Encrypted & Offline-Ready** — Unified configurable cache folder with local encryption & optional password lock, smart background/foreground resync, plus an optional LAN WebUI paired with the [**ZeroQuota Connect PWA Hub**](https://khanhnguyen9872.github.io/zeroquota/) for mobile/browser access.
- **Built-in Updater & Safety** — Automatic GitHub Release update checks with changelog overlay and one-click installer, Yes/No confirmations before destructive actions, error capture, and pre-filled GitHub issue reporting.

---

## ZeroQuota Connect (PWA Hub)

Access your desktop ZeroQuota WebUI from your phone or tablet via the hosted HTTPS PWA launcher:

**[https://khanhnguyen9872.github.io/zeroquota/](https://khanhnguyen9872.github.io/zeroquota/)**

- **Installable Offline PWA** — Install directly on Android/Desktop or via **Add to Home Screen** on iOS Safari; works offline even when your PC changes LAN IP.
- **QR Code Scan & Auto-Connect** — Scan the QR code in **Desktop Settings → Web Access** to save the device automatically and connect (server URLs and access tokens stay strictly in the client-side `#` fragment and local browser storage — never sent to GitHub).
- **Saved Devices & Live Ping** — Store multiple ZeroQuota instances, monitor **Live / Offline** status and latency (`ms`) for HTTPS/`localhost` servers, and switch devices in one tap.

---

## Download & Install

Grab the latest installer from [GitHub Releases](https://github.com/KhanhNguyen9872/zeroquota/releases):

| Platform | Architectures | Available Downloads |
|---|---|---|
| **Windows** | `x64`, `x86` (32-bit), `ARM64` | Nullsoft setup installer (`.exe`), `.msi` (`x64`/`x86`), or portable `.zip` |
| **macOS** | Apple Silicon (`arm64`), Intel (`x64`) | Disk image (`_aarch64.dmg` / `_x64.dmg`) |
| **Linux** | `x64` (`amd64`), `ARM64` (`aarch64`) | `.AppImage`, Debian/Ubuntu `.deb`, or Fedora/RHEL `.rpm` |

Or install in one line:

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/KhanhNguyen9872/zeroquota/main/scripts/install.ps1 | iex
```

**macOS / Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/KhanhNguyen9872/zeroquota/main/scripts/install.sh | bash
```

> **Tip:** Installing [ExifTool](https://exiftool.org/) is recommended for reliable date/timestamp preservation on imported and reclaimed media.

---

## Build from Source

Prerequisites: **Rust**, **Go (1.22+)**, **Node.js + pnpm**, and **Git**.

```bash
pnpm install
cargo xtask build
```

Then launch the compiled app (for example, `target/release/zeroquota.exe` on Windows). To create platform installers, pass `--bundle` to `cargo xtask build`. For architectural details, see [docs/PLAN.md](docs/PLAN.md).

---

## Credits & Upstream

ZeroQuota stays lightweight and does **not** fork or vendor full upstream repositories — pinned tools are fetched automatically at build time.

| Project | Version | License | Role |
|---|---|---|---|
| [`xob0t/gotohp`](https://github.com/xob0t/gotohp) | `v0.11.1` | MIT | Built at compile time as the upload engine (deduplication, Live Photos, albums) |
| [`xob0t/Google-Photos-Toolkit`](https://github.com/xob0t/Google-Photos-Toolkit) | `v3.3.2` | MIT | Reference for Google Photos web library operations |
| [ExifTool](https://exiftool.org/) | `13.69` | Artistic / Perl | Reliable photo & video timestamp preservation |

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full license attributions.

---

## Disclaimer

ZeroQuota interacts with unofficial Google Photos endpoints. Use it at your own risk and always keep independent backups of important photos and videos.

## License

Released under the [MIT License](LICENSE).
