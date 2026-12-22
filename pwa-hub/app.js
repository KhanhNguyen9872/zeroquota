(function () {
  "use strict";

  const STORAGE_DEVICES = "zq_hub_devices_v1";
  const STORAGE_AUTOCONNECT = "zq_hub_autoconnect_v1";
  const STORAGE_LANG = "zq_hub_lang";
  const STORAGE_THEME = "zq_hub_theme";
  const PING_TIMEOUT_MS = 4000;

  const I18N = {
    en: {
      subtitle: "Quick connect, QR scan & server health",
      installApp: "Install",
      stayOnHub: "Stay on Hub",
      connectNow: "Connect Now",
      scanQr: "Scan QR Code",
      addUrl: "Add URL",
      pingAll: "Ping All",
      autoConnect: "Auto-connect",
      savedDevices: "Saved Devices",
      browserOffline: "Offline Mode",
      emptyTitle: "No ZeroQuota devices saved yet",
      emptyDesc:
        "Open ZeroQuota Desktop → Settings → Web Access, then scan the QR code or enter your server URL.",
      privacyNote:
        "All server addresses and access tokens are stored locally on this device only and are never sent to GitHub.",
      addDevice: "Add Device",
      editDevice: "Edit Device",
      tabScan: "Scan QR",
      tabManual: "Manual URL",
      cameraStarting: "Starting camera...",
      cameraActive: "Point camera at the ZeroQuota QR code",
      cameraDenied: "Camera unavailable — use Scan from Image or Manual URL.",
      flipCamera: "Flip Camera",
      scanFromImage: "Scan from Image",
      scanHint: "Supports both ZeroQuota Hub QR codes and direct WebUI URLs.",
      deviceName: "Device Name",
      serverUrl: "Server URL",
      urlHint:
        "Pasting a full QR link or URL with ?token= automatically fills the token below.",
      accessToken: "Access Token (optional for localhost)",
      testPing: "Test Ping",
      save: "Save",
      saveConnect: "Save & Connect",
      iosTitle: "Install on iPhone / iPad",
      iosStep1: "Open this page in Safari on your iPhone or iPad.",
      iosStep2: "Tap the Share button at the bottom of Safari.",
      iosStep3: 'Scroll down and tap "Add to Home Screen", then tap "Add".',
      iosHint:
        "Once added, ZeroQuota Connect opens fullscreen and stays available even when your PC IP changes.",
      connect: "Connect",
      ping: "Ping",
      edit: "Edit",
      remove: "Delete",
      pinDefault: "Default",
      setDefault: "Set Default",
      tokenSaved: "Token saved",
      noToken: "No token",
      statusChecking: "Pinging...",
      statusLive: "Live",
      statusOffline: "Offline",
      statusLanHttp: "LAN HTTP",
      lanHttpNote:
        "Browsers block HTTPS → HTTP LAN ping (Mixed Content). Tap Connect directly, or use an HTTPS tunnel/reverse proxy for live ms ping.",
      lastConnected: "Last connected",
      neverConnected: "Never connected",
      connectingTo: "Connecting to",
      savedAndConnecting: "Saved & connecting to",
      switchedToLive: "Original server offline — switching to live server",
      allOfflineNotice:
        "Saved server is currently unreachable. Scan a new QR code or add a new URL below.",
      invalidUrl: "Please enter a valid http:// or https:// server URL.",
      qrNotFound: "No valid ZeroQuota QR code found in that image.",
      qrScanned: "QR code scanned!",
      deviceSaved: "Device saved.",
      deviceRemoved: "Device removed.",
      confirmRemove: "Remove this saved device?",
      fullscreenIosHint: "On iOS, use Share → Add to Home Screen for fullscreen.",
      testChecking: "Testing connection...",
      testLive: "Reachable — ZeroQuota",
      testOffline: "Unreachable (timeout or blocked by CORS / firewall).",
      testLanHttp:
        "LAN HTTP address detected — browsers block direct ping from HTTPS, but Save & Connect will open it directly.",
      installDone: "ZeroQuota Connect installed!",
      justNow: "just now",
      minsAgo: "m ago",
      hoursAgo: "h ago",
      daysAgo: "d ago",
    },
    vi: {
      subtitle: "Kết nối nhanh, quét QR & kiểm tra ping máy chủ",
      installApp: "Cài PWA",
      stayOnHub: "Ở lại Hub",
      connectNow: "Kết nối ngay",
      scanQr: "Quét mã QR",
      addUrl: "Nhập URL",
      pingAll: "Ping tất cả",
      autoConnect: "Tự kết nối",
      savedDevices: "Thiết bị đã lưu",
      browserOffline: "Đang ngoại tuyến",
      emptyTitle: "Chưa có thiết bị ZeroQuota nào được lưu",
      emptyDesc:
        "Mở ZeroQuota trên máy tính → Cài đặt → Truy cập Web, sau đó quét mã QR hoặc nhập URL máy chủ.",
      privacyNote:
        "Mọi địa chỉ máy chủ và mã truy cập chỉ lưu cục bộ trên thiết bị này, không bao giờ gửi về GitHub.",
      addDevice: "Thêm thiết bị",
      editDevice: "Sửa thiết bị",
      tabScan: "Quét QR",
      tabManual: "Nhập URL",
      cameraStarting: "Đang mở camera...",
      cameraActive: "Đưa camera vào mã QR của ZeroQuota",
      cameraDenied: "Không mở được camera — hãy dùng Quét từ ảnh hoặc Nhập URL.",
      flipCamera: "Đổi camera",
      scanFromImage: "Quét từ ảnh",
      scanHint: "Hỗ trợ cả mã QR ZeroQuota Hub lẫn đường dẫn WebUI trực tiếp.",
      deviceName: "Tên thiết bị",
      serverUrl: "URL máy chủ",
      urlHint:
        "Dán nguyên link QR hoặc URL có ?token= sẽ tự tách token xuống ô bên dưới.",
      accessToken: "Mã truy cập (tùy chọn với localhost)",
      testPing: "Kiểm tra Ping",
      save: "Lưu",
      saveConnect: "Lưu & Kết nối",
      iosTitle: "Cài đặt trên iPhone / iPad",
      iosStep1: "Mở trang này bằng trình duyệt Safari trên iPhone hoặc iPad.",
      iosStep2: "Chạm vào nút Chia sẻ (Share) ở thanh dưới cùng của Safari.",
      iosStep3: 'Cuộn xuống chọn "Thêm vào MH chính" (Add to Home Screen) rồi bấm "Thêm".',
      iosHint:
        "Sau khi thêm, ZeroQuota Connect mở toàn màn hình và luôn chạy kể cả khi máy tính đổi IP.",
      connect: "Kết nối",
      ping: "Ping",
      edit: "Sửa",
      remove: "Xóa",
      pinDefault: "Mặc định",
      setDefault: "Đặt mặc định",
      tokenSaved: "Đã lưu token",
      noToken: "Không có token",
      statusChecking: "Đang ping...",
      statusLive: "Sống",
      statusOffline: "Mất kết nối",
      statusLanHttp: "LAN HTTP",
      lanHttpNote:
        "Trình duyệt chặn ping từ HTTPS sang HTTP LAN (Mixed Content). Bấm Kết nối trực tiếp, hoặc dùng HTTPS (Tunnel/Tailscale) để đo ms.",
      lastConnected: "Kết nối gần nhất",
      neverConnected: "Chưa kết nối",
      connectingTo: "Đang kết nối tới",
      savedAndConnecting: "Đã lưu & đang kết nối tới",
      switchedToLive: "Máy chủ cũ ngoại tuyến — chuyển sang máy chủ đang sống",
      allOfflineNotice:
        "Không kết nối được máy chủ đã lưu. Hãy quét mã QR mới hoặc nhập URL mới bên dưới.",
      invalidUrl: "Vui lòng nhập URL hợp lệ bắt đầu bằng http:// hoặc https://.",
      qrNotFound: "Không tìm thấy mã QR ZeroQuota hợp lệ trong ảnh này.",
      qrScanned: "Đã quét mã QR!",
      deviceSaved: "Đã lưu thiết bị.",
      deviceRemoved: "Đã xóa thiết bị.",
      confirmRemove: "Xóa thiết bị này khỏi danh sách?",
      fullscreenIosHint: "Trên iOS, dùng Chia sẻ → Thêm vào MH chính để mở toàn màn hình.",
      testChecking: "Đang kiểm tra kết nối...",
      testLive: "Đang hoạt động — ZeroQuota",
      testOffline: "Không phản hồi (quá thời gian hoặc bị chặn CORS / tường lửa).",
      testLanHttp:
        "Đây là địa chỉ LAN HTTP — trình duyệt chặn ping từ HTTPS, nhưng bấm Lưu & Kết nối sẽ mở thẳng bình thường.",
      installDone: "Đã cài đặt ZeroQuota Connect!",
      justNow: "vừa xong",
      minsAgo: " phút trước",
      hoursAgo: " giờ trước",
      daysAgo: " ngày trước",
    },
  };

  let lang = detectLang();
  let theme = loadTheme();
  let devices = loadDevices();
  let autoConnectEnabled = loadAutoConnect();
  let deferredInstallPrompt = null;
  let redirectTimer = null;
  let redirectInterval = null;
  let camStream = null;
  let camScanTimer = null;
  let camFacingMode = "environment";
  let toastTimer = null;
  const pingState = new Map();

  const $ = (id) => document.getElementById(id);

  function detectLang() {
    try {
      const saved = localStorage.getItem(STORAGE_LANG);
      if (saved === "vi" || saved === "en") return saved;
    } catch {}
    const nav = (navigator.language || "en").toLowerCase();
    return nav.startsWith("vi") ? "vi" : "en";
  }

  function t(key) {
    return (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key;
  }

  function loadTheme() {
    try {
      const saved = localStorage.getItem(STORAGE_THEME);
      if (saved === "auto" || saved === "dark" || saved === "light") return saved;
    } catch {}
    return "auto";
  }

  function applyTheme() {
    const resolved =
      theme === "dark"
        ? "dark"
        : theme === "light"
          ? "light"
          : window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light";
    document.documentElement.dataset.theme = resolved;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", resolved === "light" ? "#f8fafc" : "#09090b");
    const slot = $("theme-icon-slot");
    if (slot) {
      if (theme === "auto") {
        slot.innerHTML =
          '<svg viewBox="0 0 24 24" class="ico" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
      } else if (theme === "light") {
        slot.innerHTML =
          '<svg viewBox="0 0 24 24" class="ico" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';
      } else {
        slot.innerHTML =
          '<svg viewBox="0 0 24 24" class="ico" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
      }
    }
  }

  function applyI18n() {
    document.documentElement.lang = lang;
    $("btn-lang").textContent = lang.toUpperCase();
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const k = el.getAttribute("data-i18n");
      if (k) el.textContent = t(k);
    });
    renderDevices();
  }

  function loadDevices() {
    try {
      const raw = localStorage.getItem(STORAGE_DEVICES);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((d) => d && typeof d.url === "string") : [];
    } catch {
      return [];
    }
  }

  function saveDevices() {
    try {
      localStorage.setItem(STORAGE_DEVICES, JSON.stringify(devices));
    } catch {}
  }

  function loadAutoConnect() {
    try {
      const v = localStorage.getItem(STORAGE_AUTOCONNECT);
      return v === "1";
    } catch {
      return false;
    }
  }

  function saveAutoConnect(val) {
    autoConnectEnabled = Boolean(val);
    try {
      localStorage.setItem(STORAGE_AUTOCONNECT, autoConnectEnabled ? "1" : "0");
    } catch {}
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2800);
  }

  function isLoopbackHost(host) {
    const h = (host || "").toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
  }

  function isMixedContentBlocked(urlStr) {
    try {
      const u = new URL(urlStr);
      return (
        window.location.protocol === "https:" &&
        u.protocol === "http:" &&
        !isLoopbackHost(u.hostname)
      );
    } catch {
      return false;
    }
  }

  function normalizeBaseUrl(raw) {
    let s = (raw || "").trim();
    if (!s) return null;
    if (!/^https?:\/\//i.test(s)) {
      s = "http://" + s;
    }
    try {
      const u = new URL(s);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      const cleanPath = u.pathname.replace(/\/+$/, "");
      return `${u.protocol}//${u.host}${cleanPath === "/" ? "" : cleanPath}`;
    } catch {
      return null;
    }
  }

  /**
   * Parses either:
   * - Hub connect link: https://.../zeroquota/#connect&url=...&token=...&name=...
   * - Query link:       https://.../zeroquota/?url=...&token=...
   * - Direct WebUI URL: http://192.168.1.5:47821/?token=abc
   * - Bare host:port:   192.168.1.5:47821
   */
  function parseScannedOrInput(raw) {
    const text = (raw || "").trim();
    if (!text) return null;

    try {
      const asUrl = new URL(/^https?:\/\//i.test(text) ? text : "http://" + text);
      // 1. Check fragment #connect&url=...
      if (asUrl.hash && /url=/i.test(asUrl.hash)) {
        const frag = asUrl.hash.replace(/^#/, "").replace(/^connect&?/i, "");
        const params = new URLSearchParams(frag);
        const nestedUrl = params.get("url");
        if (nestedUrl) {
          const nested = parseScannedOrInput(nestedUrl);
          if (nested) {
            return {
              url: nested.url,
              token: (params.get("token") || nested.token || "").trim(),
              name: (params.get("name") || nested.name || "").trim(),
            };
          }
        }
      }
      // 2. Check query ?url=... (for Hub links)
      const qUrl = asUrl.searchParams.get("url");
      if (qUrl) {
        const nested = parseScannedOrInput(qUrl);
        if (nested) {
          return {
            url: nested.url,
            token: (asUrl.searchParams.get("token") || nested.token || "").trim(),
            name: (asUrl.searchParams.get("name") || nested.name || "").trim(),
          };
        }
      }
      // 3. Direct WebUI URL
      const base = normalizeBaseUrl(`${asUrl.protocol}//${asUrl.host}${asUrl.pathname}`);
      if (!base) return null;
      const token = (asUrl.searchParams.get("token") || "").trim();
      const name = (asUrl.searchParams.get("name") || "").trim();
      return { url: base, token, name };
    } catch {
      return null;
    }
  }

  function defaultDeviceName(urlStr) {
    try {
      const u = new URL(urlStr);
      return u.hostname || urlStr;
    } catch {
      return urlStr;
    }
  }

  function upsertDevice({ id, name, url, token, version }) {
    const cleanUrl = normalizeBaseUrl(url);
    if (!cleanUrl) return null;
    const cleanToken = (token || "").trim();
    const cleanName = (name || "").trim();

    let existing = id ? devices.find((d) => d.id === id) : null;
    if (!existing) {
      existing = devices.find((d) => d.url.toLowerCase() === cleanUrl.toLowerCase());
    }
    if (existing) {
      existing.url = cleanUrl;
      if (cleanName) existing.name = cleanName;
      if (id || cleanToken) existing.token = cleanToken;
      if (version) existing.version = version;
      existing.updatedAt = Date.now();
    } else {
      existing = {
        id: "dev_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7),
        name: cleanName || defaultDeviceName(cleanUrl),
        url: cleanUrl,
        token: cleanToken,
        version: version || "",
        isDefault: devices.length === 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastConnectedAt: 0,
      };
      devices.unshift(existing);
    }
    saveDevices();
    renderDevices();
    return existing;
  }

  function buildTargetHref(dev) {
    const u = new URL(dev.url);
    if (dev.token) {
      u.searchParams.set("token", dev.token);
    }
    const hubUrl = `${window.location.origin}${window.location.pathname}#hub`;
    u.searchParams.set("hub", hubUrl);
    return u.toString();
  }

  function connectToDevice(dev) {
    cancelRedirect();
    dev.lastConnectedAt = Date.now();
    saveDevices();
    window.location.href = buildTargetHref(dev);
  }

  async function pingUrl(urlStr) {
    if (isMixedContentBlocked(urlStr)) {
      return { state: "lan-http", ms: null, version: "", hostname: "" };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
    const t0 = performance.now();
    try {
      const res = await fetch(`${urlStr}/api/health`, {
        method: "GET",
        mode: "cors",
        cache: "no-store",
        signal: controller.signal,
      });
      const ms = Math.max(1, Math.round(performance.now() - t0));
      if (!res.ok) {
        return { state: "offline", ms: null, version: "", hostname: "" };
      }
      let data = {};
      try {
        data = await res.json();
      } catch {}
      if (data && data.ok === false) {
        return { state: "offline", ms: null, version: "", hostname: "" };
      }
      return {
        state: "live",
        ms,
        version: typeof data.version === "string" ? data.version : "",
        hostname: typeof data.hostname === "string" ? data.hostname : "",
      };
    } catch {
      return { state: "offline", ms: null, version: "", hostname: "" };
    } finally {
      clearTimeout(timer);
    }
  }

  async function pingDevice(dev) {
    pingState.set(dev.id, { state: "checking", ms: null });
    renderDevices();
    const res = await pingUrl(dev.url);
    pingState.set(dev.id, res);
    let dirty = false;
    if (res.version && res.version !== dev.version) {
      dev.version = res.version;
      dirty = true;
    }
    if (res.hostname && dev.name === defaultDeviceName(dev.url)) {
      dev.name = res.hostname;
      dirty = true;
    }
    if (dirty) saveDevices();
    renderDevices();
    return res;
  }

  async function pingAllDevices() {
    if (!devices.length) return [];
    return Promise.all(devices.map((d) => pingDevice(d)));
  }

  function formatRelativeTime(ts) {
    if (!ts) return t("neverConnected");
    const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diff < 60) return t("justNow");
    if (diff < 3600) return `${Math.floor(diff / 60)}${t("minsAgo")}`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}${t("hoursAgo")}`;
    return `${Math.floor(diff / 86400)}${t("daysAgo")}`;
  }

  function escHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderDevices() {
    const list = $("device-list");
    const empty = $("empty-state");
    $("device-count").textContent = String(devices.length);

    if (!devices.length) {
      list.innerHTML = "";
      empty.classList.remove("hidden");
      return;
    }
    empty.classList.add("hidden");

    const sorted = [...devices].sort((a, b) => {
      if (Boolean(b.isDefault) !== Boolean(a.isDefault)) return b.isDefault ? 1 : -1;
      return (b.lastConnectedAt || b.updatedAt || 0) - (a.lastConnectedAt || a.updatedAt || 0);
    });

    list.innerHTML = sorted
      .map((dev) => {
        const ps = pingState.get(dev.id) || {
          state: isMixedContentBlocked(dev.url) ? "lan-http" : "idle",
          ms: null,
        };
        let statusHtml = "";
        if (ps.state === "checking") {
          statusHtml = `<span class="status-pill status-checking"><span class="spinner" style="width:11px;height:11px;border-width:1.8px"></span>${escHtml(t("statusChecking"))}</span>`;
        } else if (ps.state === "live") {
          const slow = ps.ms !== null && ps.ms > 250;
          statusHtml = `<span class="status-pill ${slow ? "status-slow" : "status-live"}"><span class="status-dot"></span>${escHtml(t("statusLive"))}${ps.ms !== null ? ` · ${ps.ms} ms` : ""}</span>`;
        } else if (ps.state === "offline") {
          statusHtml = `<span class="status-pill status-offline"><span class="status-dot"></span>${escHtml(t("statusOffline"))}</span>`;
        } else if (ps.state === "lan-http") {
          statusHtml = `<span class="status-pill status-lan"><span class="status-dot"></span>${escHtml(t("statusLanHttp"))}</span>`;
        }

        const lanNote =
          ps.state === "lan-http"
            ? `<div class="device-note">${escHtml(t("lanHttpNote"))}</div>`
            : "";

        return `
          <article class="device-card ${dev.isDefault ? "is-default" : ""}" data-id="${escHtml(dev.id)}">
            <div class="device-top">
              <div class="device-main">
                <div class="device-name-row">
                  <span class="device-name">${escHtml(dev.name)}</span>
                  ${dev.version ? `<span class="ver-pill">v${escHtml(dev.version)}</span>` : ""}
                  <span class="token-pill ${dev.token ? "has-token" : ""}">${escHtml(dev.token ? t("tokenSaved") : t("noToken"))}</span>
                </div>
                <div class="device-url">${escHtml(dev.url)}</div>
                <div class="device-meta">
                  <span>${escHtml(t("lastConnected"))}: ${escHtml(formatRelativeTime(dev.lastConnectedAt))}</span>
                </div>
              </div>
              ${statusHtml}
            </div>
            ${lanNote}
            <div class="device-actions">
              <div class="device-actions-left">
                <button class="btn btn-emerald btn-sm" data-act="connect" data-id="${escHtml(dev.id)}" type="button">${escHtml(t("connect"))}</button>
                <button class="btn btn-secondary btn-sm" data-act="ping" data-id="${escHtml(dev.id)}" type="button">${escHtml(t("ping"))}</button>
              </div>
              <div class="device-actions-right">
                <button class="btn btn-ghost btn-sm" data-act="default" data-id="${escHtml(dev.id)}" type="button">${escHtml(dev.isDefault ? "★ " + t("pinDefault") : t("setDefault"))}</button>
                <button class="btn btn-ghost btn-sm" data-act="edit" data-id="${escHtml(dev.id)}" type="button">${escHtml(t("edit"))}</button>
                <button class="btn btn-danger btn-sm" data-act="delete" data-id="${escHtml(dev.id)}" type="button">${escHtml(t("remove"))}</button>
              </div>
            </div>
          </article>
        `;
      })
      .join("");
  }

  function startRedirectCountdown(dev, titlePrefix, durationMs) {
    cancelRedirect();
    const banner = $("connect-banner");
    const fill = $("banner-progress-fill");
    $("banner-title").textContent = `${titlePrefix} ${dev.name}...`;
    $("banner-url").textContent = dev.url;
    banner.classList.remove("hidden");
    fill.style.width = "0%";

    $("btn-banner-now").onclick = () => connectToDevice(dev);
    $("btn-banner-stay").onclick = () => cancelRedirect();

    const started = performance.now();
    redirectInterval = setInterval(() => {
      const pct = Math.min(100, ((performance.now() - started) / durationMs) * 100);
      fill.style.width = pct + "%";
    }, 40);
    redirectTimer = setTimeout(() => {
      connectToDevice(dev);
    }, durationMs);
  }

  function cancelRedirect() {
    if (redirectTimer) {
      clearTimeout(redirectTimer);
      redirectTimer = null;
    }
    if (redirectInterval) {
      clearInterval(redirectInterval);
      redirectInterval = null;
    }
    $("connect-banner").classList.add("hidden");
  }

  function showNotice(text) {
    const el = $("notice-banner");
    if (!text) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.textContent = text;
    el.classList.remove("hidden");
  }

  // Modal & QR Scanner
  function openModal(mode, editDev) {
    cancelRedirect();
    $("modal-backdrop").classList.remove("hidden");
    $("test-ping-result").classList.add("hidden");

    if (editDev) {
      $("modal-title").textContent = t("editDevice");
      $("modal-tabs").classList.add("hidden");
      $("field-id").value = editDev.id;
      $("field-name").value = editDev.name || "";
      $("field-url").value = editDev.url || "";
      $("field-token").value = editDev.token || "";
      switchModalTab("manual");
    } else {
      $("modal-title").textContent = t("addDevice");
      $("modal-tabs").classList.remove("hidden");
      $("field-id").value = "";
      $("field-name").value = "";
      $("field-url").value = "";
      $("field-token").value = "";
      switchModalTab(mode === "scan" ? "scan" : "manual");
    }
  }

  function closeModal() {
    stopCamera();
    $("modal-backdrop").classList.add("hidden");
  }

  function switchModalTab(tab) {
    const isScan = tab === "scan";
    $("tab-scan").classList.toggle("active", isScan);
    $("tab-manual").classList.toggle("active", !isScan);
    $("pane-scan").classList.toggle("hidden", !isScan);
    $("pane-manual").classList.toggle("hidden", isScan);
    if (isScan) {
      startCamera();
    } else {
      stopCamera();
      setTimeout(() => $("field-url").focus(), 40);
    }
  }

  function stopCamera() {
    if (camScanTimer) {
      clearTimeout(camScanTimer);
      camScanTimer = null;
    }
    if (camStream) {
      camStream.getTracks().forEach((tr) => tr.stop());
      camStream = null;
    }
    const video = $("qr-video");
    if (video) video.srcObject = null;
  }

  async function startCamera() {
    stopCamera();
    const status = $("scanner-status");
    status.textContent = t("cameraStarting");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      status.textContent = t("cameraDenied");
      return;
    }
    try {
      camStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: camFacingMode } },
        audio: false,
      });
      const video = $("qr-video");
      video.srcObject = camStream;
      await video.play();
      status.textContent = t("cameraActive");
      scheduleCameraScan();
    } catch {
      status.textContent = t("cameraDenied");
    }
  }

  function scheduleCameraScan() {
    camScanTimer = setTimeout(async () => {
      if (!camStream) return;
      const video = $("qr-video");
      if (video.readyState >= 2 && video.videoWidth > 0) {
        const decoded = await decodeVideoFrame(video);
        if (decoded) {
          handleQrPayload(decoded);
          return;
        }
      }
      scheduleCameraScan();
    }, 180);
  }

  async function decodeVideoFrame(video) {
    if (typeof window.BarcodeDetector === "function") {
      try {
        const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
        const codes = await detector.detect(video);
        if (codes && codes.length > 0 && codes[0].rawValue) {
          return codes[0].rawValue;
        }
      } catch {}
    }
    if (typeof window.jsQR === "function") {
      const canvas = $("qr-canvas");
      const w = Math.min(video.videoWidth, 640);
      const h = Math.round((video.videoHeight / video.videoWidth) * w);
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(video, 0, 0, w, h);
        const imgData = ctx.getImageData(0, 0, w, h);
        const code = window.jsQR(imgData.data, w, h, { inversionAttempts: "dontInvert" });
        if (code && code.data) return code.data;
      }
    }
    return null;
  }

  async function decodeImageFile(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = url;
      });
      const canvas = $("qr-canvas");
      const maxDim = 1200;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);

      if (typeof window.BarcodeDetector === "function") {
        try {
          const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
          const codes = await detector.detect(canvas);
          if (codes && codes.length > 0 && codes[0].rawValue) {
            return codes[0].rawValue;
          }
        } catch {}
      }
      if (typeof window.jsQR === "function") {
        const imgData = ctx.getImageData(0, 0, w, h);
        const code = window.jsQR(imgData.data, w, h, { inversionAttempts: "attemptBoth" });
        if (code && code.data) return code.data;
      }
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function handleQrPayload(rawText) {
    const parsed = parseScannedOrInput(rawText);
    if (!parsed) {
      showToast(t("qrNotFound"));
      return;
    }
    stopCamera();
    const dev = upsertDevice(parsed);
    if (!dev) {
      showToast(t("invalidUrl"));
      return;
    }
    closeModal();
    showToast(t("qrScanned"));
    void pingDevice(dev);
    startRedirectCountdown(dev, t("savedAndConnecting"), 1500);
  }

  function handleManualSubmit(connectAfter) {
    const rawUrl = $("field-url").value.trim();
    const parsed = parseScannedOrInput(rawUrl);
    if (!parsed) {
      showToast(t("invalidUrl"));
      return;
    }
    const token = $("field-token").value.trim() || parsed.token;
    const name = $("field-name").value.trim() || parsed.name;
    const id = $("field-id").value.trim() || undefined;
    const dev = upsertDevice({ id, name, url: parsed.url, token });
    if (!dev) {
      showToast(t("invalidUrl"));
      return;
    }
    closeModal();
    showToast(t("deviceSaved"));
    if (connectAfter) {
      connectToDevice(dev);
    } else {
      void pingDevice(dev);
    }
  }

  // PWA install & fullscreen
  function isStandaloneMode() {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true
    );
  }

  function isIosSafari() {
    const ua = navigator.userAgent || "";
    return /iphone|ipad|ipod/i.test(ua) && /safari/i.test(ua) && !/crios|fxios|edgios/i.test(ua);
  }

  function updateInstallButton() {
    const btn = $("btn-install");
    if (isStandaloneMode()) {
      btn.classList.add("hidden");
      return;
    }
    if (deferredInstallPrompt || isIosSafari()) {
      btn.classList.remove("hidden");
    } else {
      btn.classList.add("hidden");
    }
  }

  function updateFullscreenIcon() {
    const active = Boolean(document.fullscreenElement);
    $("ico-fs-enter").classList.toggle("hidden", active);
    $("ico-fs-exit").classList.toggle("hidden", !active);
    if (isStandaloneMode()) {
      $("btn-fullscreen").classList.add("hidden");
    }
  }

  async function toggleFullscreen() {
    const docEl = document.documentElement;
    if (!docEl.requestFullscreen && !docEl.webkitRequestFullscreen) {
      if (isIosSafari()) {
        $("ios-modal-backdrop").classList.remove("hidden");
      } else {
        showToast(t("fullscreenIosHint"));
      }
      return;
    }
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (docEl.requestFullscreen) {
        await docEl.requestFullscreen();
      } else if (docEl.webkitRequestFullscreen) {
        docEl.webkitRequestFullscreen();
      }
    } catch {
      showToast(t("fullscreenIosHint"));
    }
  }

  // Incoming URL / Auto-connect boot flow
  async function handleBootFlow() {
    const rawHash = window.location.hash || "";
    const stayRequested = /^#hub\b/i.test(rawHash);
    const hasConnectPayload =
      /url=/i.test(rawHash) || new URLSearchParams(window.location.search).has("url");

    if (hasConnectPayload) {
      const parsed = parseScannedOrInput(window.location.href);
      // Clean URL immediately so token never remains in history/address bar
      try {
        window.history.replaceState(null, "", window.location.pathname);
      } catch {}
      if (parsed) {
        const dev = upsertDevice(parsed);
        if (dev) {
          void pingDevice(dev);
          startRedirectCountdown(dev, t("savedAndConnecting"), 1500);
          return;
        }
      }
    }

    if (stayRequested) {
      try {
        window.history.replaceState(null, "", window.location.pathname);
      } catch {}
    }

    if (!devices.length) return;

    const results = await pingAllDevices();
    if (stayRequested || !autoConnectEnabled) return;

    const sorted = [...devices].sort((a, b) => {
      if (Boolean(b.isDefault) !== Boolean(a.isDefault)) return b.isDefault ? 1 : -1;
      return (b.lastConnectedAt || b.updatedAt || 0) - (a.lastConnectedAt || a.updatedAt || 0);
    });
    const primary = sorted[0];
    const primaryPing = pingState.get(primary.id);

    if (primaryPing && primaryPing.state === "live") {
      startRedirectCountdown(primary, t("connectingTo"), 1400);
      return;
    }

    // If primary is offline, check whether another saved device is live and switch to it
    if (primaryPing && primaryPing.state === "offline") {
      const fallbackLive = sorted.find((d) => {
        const ps = pingState.get(d.id);
        return d.id !== primary.id && ps && ps.state === "live";
      });
      if (fallbackLive) {
        startRedirectCountdown(fallbackLive, t("switchedToLive"), 1800);
      } else {
        showNotice(t("allOfflineNotice"));
      }
      return;
    }

    // Primary is LAN HTTP (cannot ping from HTTPS): offer quick auto-connect with Stay button
    if (primaryPing && primaryPing.state === "lan-http" && results.length) {
      startRedirectCountdown(primary, t("connectingTo"), 1800);
    }
  }

  function wireEvents() {
    $("btn-lang").addEventListener("click", () => {
      lang = lang === "en" ? "vi" : "en";
      try {
        localStorage.setItem(STORAGE_LANG, lang);
      } catch {}
      applyI18n();
    });

    $("btn-theme").addEventListener("click", () => {
      theme = theme === "auto" ? "dark" : theme === "dark" ? "light" : "auto";
      try {
        localStorage.setItem(STORAGE_THEME, theme);
      } catch {}
      applyTheme();
    });

    $("btn-fullscreen").addEventListener("click", () => void toggleFullscreen());
    document.addEventListener("fullscreenchange", updateFullscreenIcon);

    $("btn-install").addEventListener("click", async () => {
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === "accepted") {
          showToast(t("installDone"));
        }
        deferredInstallPrompt = null;
        updateInstallButton();
      } else if (isIosSafari()) {
        $("ios-modal-backdrop").classList.remove("hidden");
      }
    });

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      updateInstallButton();
    });

    window.addEventListener("appinstalled", () => {
      deferredInstallPrompt = null;
      updateInstallButton();
      showToast(t("installDone"));
    });

    const chk = $("chk-autoconnect");
    chk.checked = autoConnectEnabled;
    chk.addEventListener("change", () => saveAutoConnect(chk.checked));

    $("btn-open-scan").addEventListener("click", () => openModal("scan"));
    $("btn-empty-scan").addEventListener("click", () => openModal("scan"));
    $("btn-open-manual").addEventListener("click", () => openModal("manual"));
    $("btn-empty-manual").addEventListener("click", () => openModal("manual"));
    $("btn-ping-all").addEventListener("click", () => void pingAllDevices());

    $("btn-modal-close").addEventListener("click", closeModal);
    $("modal-backdrop").addEventListener("click", (e) => {
      if (e.target === $("modal-backdrop")) closeModal();
    });
    $("btn-ios-close").addEventListener("click", () =>
      $("ios-modal-backdrop").classList.add("hidden")
    );
    $("ios-modal-backdrop").addEventListener("click", (e) => {
      if (e.target === $("ios-modal-backdrop")) $("ios-modal-backdrop").classList.add("hidden");
    });

    $("tab-scan").addEventListener("click", () => switchModalTab("scan"));
    $("tab-manual").addEventListener("click", () => switchModalTab("manual"));

    $("btn-flip-cam").addEventListener("click", () => {
      camFacingMode = camFacingMode === "environment" ? "user" : "environment";
      startCamera();
    });

    $("input-qr-image").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!file) return;
      const decoded = await decodeImageFile(file);
      if (!decoded) {
        showToast(t("qrNotFound"));
        return;
      }
      handleQrPayload(decoded);
    });

    $("field-url").addEventListener("input", () => {
      const val = $("field-url").value.trim();
      if (/[?#&](token|url)=/i.test(val)) {
        const parsed = parseScannedOrInput(val);
        if (parsed) {
          $("field-url").value = parsed.url;
          if (parsed.token) $("field-token").value = parsed.token;
          if (parsed.name && !$("field-name").value.trim()) {
            $("field-name").value = parsed.name;
          }
        }
      }
    });

    $("btn-toggle-token").addEventListener("click", () => {
      const inp = $("field-token");
      inp.type = inp.type === "password" ? "text" : "password";
    });

    $("btn-test-ping").addEventListener("click", async () => {
      const box = $("test-ping-result");
      const parsed = parseScannedOrInput($("field-url").value);
      if (!parsed) {
        box.className = "test-result err";
        box.textContent = t("invalidUrl");
        return;
      }
      box.className = "test-result";
      box.textContent = t("testChecking");
      const res = await pingUrl(parsed.url);
      if (res.state === "live") {
        box.className = "test-result ok";
        box.textContent = `${t("testLive")}${res.version ? ` v${res.version}` : ""}${res.hostname ? ` (${res.hostname})` : ""} · ${res.ms} ms`;
        if (res.hostname && !$("field-name").value.trim()) {
          $("field-name").value = res.hostname;
        }
      } else if (res.state === "lan-http") {
        box.className = "test-result info";
        box.textContent = t("testLanHttp");
      } else {
        box.className = "test-result err";
        box.textContent = t("testOffline");
      }
    });

    $("pane-manual").addEventListener("submit", (e) => {
      e.preventDefault();
      handleManualSubmit(false);
    });
    $("btn-save-connect").addEventListener("click", () => handleManualSubmit(true));

    $("device-list").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-act]");
      if (!btn) return;
      const id = btn.getAttribute("data-id");
      const act = btn.getAttribute("data-act");
      const dev = devices.find((d) => d.id === id);
      if (!dev) return;

      if (act === "connect") {
        connectToDevice(dev);
      } else if (act === "ping") {
        void pingDevice(dev);
      } else if (act === "default") {
        devices.forEach((d) => {
          d.isDefault = d.id === dev.id;
        });
        saveDevices();
        renderDevices();
      } else if (act === "edit") {
        openModal("manual", dev);
      } else if (act === "delete") {
        if (window.confirm(t("confirmRemove"))) {
          devices = devices.filter((d) => d.id !== dev.id);
          if (devices.length && !devices.some((d) => d.isDefault)) {
            devices[0].isDefault = true;
          }
          pingState.delete(dev.id);
          saveDevices();
          renderDevices();
          showToast(t("deviceRemoved"));
        }
      }
    });

    const syncOnline = () => {
      $("offline-pill").classList.toggle("hidden", navigator.onLine);
    };
    window.addEventListener("online", syncOnline);
    window.addEventListener("offline", syncOnline);
    syncOnline();

    if (window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      mq.addEventListener("change", () => {
        if (theme === "auto") applyTheme();
      });
    }
  }

  function registerServiceWorker() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  applyTheme();
  applyI18n();
  wireEvents();
  updateInstallButton();
  updateFullscreenIcon();
  registerServiceWorker();
  void handleBootFlow();
})();
