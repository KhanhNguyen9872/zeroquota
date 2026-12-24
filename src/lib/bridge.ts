import { trackActivity } from "./activityStore";
import { formatBytes } from "./format";
import type {
  AccountHealthStatus,
  AccountImportReport,
  AccountRecord,
  AlbumRecord,
  AppResourceMetrics,
  AppSettings,
  CacheStats,
  DiscardRecoveryResult,
  DuplicateScanResult,
  ErrorReportResult,
  LockedFolderAccessStatus,
  LockedFolderCacheSnapshot,
  LockedFolderPageResult,
  LockedQuotaProbeResult,
  PendingRelockResult,
  PhotoFilter,
  PhotoQueryResult,
  QuotaDetails,
  ReclaimItemRecord,
  ReclaimJobRecord,
  ReclaimPowerConfig,
  ReclaimStagingStats,
  RichMediaDetails,
  SaveEditedPhotoResult,
  ShareExpiry,
  ShareProvider,
  ShareUploadResult,
  SidebarBadgeCounts,
  StorageQuota,
  SyncFolderRecord,
  SyncHistoryRecord,
  TakeoutReport,
  TakeoutRunRecord,
  ToolsStatus,
  TrashCacheSnapshot,
  TrashPageResult,
  TunnelStatus,
  UpdateInfo,
  UploadQueueSnapshot,
  UploadSummary,
  VaultMigrationStatus,
  VaultStatus,
  WebClientsSnapshot,
} from "./types";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export const isTauri = (): boolean =>
  typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export class WebUnauthorizedError extends Error {
  constructor(message = "unauthorized") {
    super(message);
    this.name = "WebUnauthorizedError";
  }
}

const unauthorizedListeners = new Set<(reason: string) => void>();
const tokenChangedListeners = new Set<() => void>();

const BRIDGE_EVENT_NAMES = [
  "auth:complete",
  "auth:progress",
  "auth:reverified",
  "auth:required",
  "account:switched",
  "library:synced",
  "library:sync_progress",
  "upload:done",
  "queue:updated",
  "reclaim:updated",
  "reclaim:progress",
  "reclaim:power_countdown",
  "reclaim:power_updated",
  "network:status",
  "sync:state",
  "settings:updated",
  "takeout:done",
  "update:progress",
  "locked:sync_progress",
  "locked:synced",
  "trash:synced",
  "locked:probe_progress",
  "locked:probe_done",
  "locked:relock_recovered",
  "locked:access_locked",
  "batch:progress",
  "vault:recovery_required",
  "vault:status_changed",
  "vault:migration_progress",
  "takeout:progress",
  "tunnel:status",
  "web:clients_updated",
  "share:progress",
  "app:second_instance",
] as const;

type EventSubscriber = (kind: string, payload: unknown) => void;
const eventSubscribers = new Set<EventSubscriber>();
let tauriBusPromise: Promise<void> | null = null;
let sharedWs: WebSocket | null = null;
let wsTokenSubscribed = false;
let wsReconnectTimer: number | null = null;
let wsReconnectDelayMs = 1000;
let wsBlocked = false;

function dispatchAppEvent(kind: string, payload: unknown): void {
  eventSubscribers.forEach((fn) => {
    try {
      fn(kind, payload);
    } catch {
      // Keep one subscriber failure from breaking others
    }
  });
}

function ensureTauriEventBus(): Promise<void> {
  if (!tauriBusPromise) {
    tauriBusPromise = (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      await Promise.all(
        BRIDGE_EVENT_NAMES.map((name) =>
          listen(name, (e) => dispatchAppEvent(name, e.payload))
        )
      );
    })().catch((err) => {
      tauriBusPromise = null;
      throw err;
    });
  }
  return tauriBusPromise;
}

function connectSharedWs(): void {
  if (wsReconnectTimer !== null) {
    window.clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (sharedWs) {
    const prev = sharedWs;
    sharedWs = null;
    prev.onclose = null;
    prev.onerror = null;
    try {
      prev.close();
    } catch {
      // ignore
    }
  }
  if (wsBlocked) return;
  const wsUrl = buildWsUrl(getWebToken());
  if (!wsUrl) return;
  const socket = new WebSocket(wsUrl);
  socket.onopen = () => {
    wsReconnectDelayMs = 1000;
  };
  socket.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data) as { kind: string; payload: unknown };
      if (msg.kind === "web:session_disconnected") {
        wsBlocked = true;
        if (wsReconnectTimer !== null) {
          window.clearTimeout(wsReconnectTimer);
          wsReconnectTimer = null;
        }
        sharedWs = null;
        socket.onclose = null;
        try {
          socket.close();
        } catch {
          // ignore
        }
        notifyWebUnauthorized("session_disconnected");
        return;
      }
      dispatchAppEvent(msg.kind, msg.payload);
    } catch {
      // ignore malformed frames
    }
  };
  socket.onclose = () => {
    if (sharedWs !== socket) return;
    sharedWs = null;
    if (wsBlocked || eventSubscribers.size === 0) return;
    const delay = wsReconnectDelayMs;
    wsReconnectDelayMs = Math.min(15_000, wsReconnectDelayMs * 2);
    wsReconnectTimer = window.setTimeout(() => {
      wsReconnectTimer = null;
      if (eventSubscribers.size > 0) connectSharedWs();
    }, delay);
  };
  socket.onerror = () => {
    try {
      socket.close();
    } catch {
      // ignore
    }
  };
  sharedWs = socket;
}

function ensureWebSocketBus(): void {
  if (!wsTokenSubscribed) {
    wsTokenSubscribed = true;
    subscribeWebTokenChanged(() => {
      if (eventSubscribers.size > 0) connectSharedWs();
    });
  }
  if (
    !sharedWs ||
    sharedWs.readyState === WebSocket.CLOSING ||
    sharedWs.readyState === WebSocket.CLOSED
  ) {
    connectSharedWs();
  }
}

export function getWebToken(): string {
  try {
    return localStorage.getItem("zq_web_token") || "";
  } catch {
    return "";
  }
}

export function setWebToken(token: string): void {
  const cleaned = token.trim();
  wsBlocked = false;
  try {
    if (cleaned) {
      localStorage.setItem("zq_web_token", cleaned);
    } else {
      localStorage.removeItem("zq_web_token");
    }
  } catch {
    // ignore storage errors
  }
  tokenChangedListeners.forEach((fn) => fn());
}

export const DEFAULT_PWA_HUB_URL = "https://khanhnguyen9872.github.io/zeroquota/";
const PWA_HUB_STORAGE_KEY = "zq_pwa_hub_url";
const ACTIVE_SERVER_URL_KEY = "zq_active_server_url";

export function isHostedPwa(): boolean {
  if (isTauri() || typeof window === "undefined") return false;
  return (
    import.meta.env.VITE_PWA_HUB === "1" ||
    window.location.hostname.toLowerCase().endsWith(".github.io")
  );
}

export function getApiBaseUrl(): string {
  if (isTauri() || !isHostedPwa()) return "";
  try {
    return (localStorage.getItem(ACTIVE_SERVER_URL_KEY) || "").trim().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function setApiBaseUrl(url: string): void {
  const cleaned = url.trim().replace(/\/+$/, "");
  wsBlocked = false;
  try {
    if (cleaned) {
      localStorage.setItem(ACTIVE_SERVER_URL_KEY, cleaned);
    } else {
      localStorage.removeItem(ACTIVE_SERVER_URL_KEY);
    }
  } catch {
    // ignore storage errors
  }
  if (sharedWs) {
    try {
      sharedWs.close();
    } catch {
      // ignore
    }
    sharedWs = null;
  }
  tokenChangedListeners.forEach((fn) => fn());
}

export function resolveApiUrl(path: string): string {
  const base = getApiBaseUrl();
  return base ? `${base}${path}` : path;
}

const WEB_CLIENT_ID_KEY = "zq_web_client_id";

function getWebClientId(): string {
  try {
    const existing = localStorage.getItem(WEB_CLIENT_ID_KEY);
    if (existing && /^[a-zA-Z0-9_-]{4,64}$/.test(existing)) return existing;
    const bytes = new Uint8Array(8);
    if (typeof crypto !== "undefined" && crypto.getRandomValues) {
      crypto.getRandomValues(bytes);
    }
    const id = `c_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    localStorage.setItem(WEB_CLIENT_ID_KEY, id);
    return id;
  } catch {
    return "";
  }
}

function getWebClientMode(): "pwa" | "web" {
  if (typeof window === "undefined") return "web";
  const standalone =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
  return standalone ? "pwa" : "web";
}

function buildWsUrl(token: string): string {
  const base = getApiBaseUrl();
  if (isHostedPwa() && !base) return "";
  const params = new URLSearchParams();
  if (token) params.set("token", token);
  const cid = getWebClientId();
  if (cid) params.set("cid", cid);
  params.set("mode", getWebClientMode());
  const qs = params.toString();
  const suffix = `/api/ws${qs ? `?${qs}` : ""}`;
  if (base) {
    return `${base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:")}${suffix}`;
  }
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${window.location.host}${suffix}`;
}

export function getPwaHubUrl(): string {
  try {
    const saved = localStorage.getItem(PWA_HUB_STORAGE_KEY);
    if (saved && /^https?:\/\//i.test(saved)) return saved;
  } catch {
    // ignore storage errors
  }
  return `${DEFAULT_PWA_HUB_URL}#hub`;
}

export function hydrateWebTokenFromUrl(): boolean {
  if (isTauri() || typeof window === "undefined") return false;
  try {
    const url = new URL(window.location.href);
    let mutated = false;
    let foundToken = false;
    const hub = url.searchParams.get("hub");
    if (hub && /^https?:\/\//i.test(hub.trim())) {
      try {
        localStorage.setItem(PWA_HUB_STORAGE_KEY, hub.trim());
      } catch {
        // ignore storage errors
      }
      url.searchParams.delete("hub");
      mutated = true;
    }
    const tok = url.searchParams.get("token");
    if (tok && tok.trim()) {
      setWebToken(tok);
      url.searchParams.delete("token");
      mutated = true;
      foundToken = true;
    }
    if (mutated) {
      window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
    }
    return foundToken;
  } catch {
    // ignore invalid URL
  }
  return false;
}

export function subscribeWebUnauthorized(fn: (reason: string) => void): () => void {
  unauthorizedListeners.add(fn);
  return () => {
    unauthorizedListeners.delete(fn);
  };
}

export function subscribeWebTokenChanged(fn: () => void): () => void {
  tokenChangedListeners.add(fn);
  return () => {
    tokenChangedListeners.delete(fn);
  };
}

function notifyWebUnauthorized(reason: string): void {
  unauthorizedListeners.forEach((fn) => fn(reason));
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error("Failed reading blob"));
    reader.readAsDataURL(blob);
  });
}

export async function verifyWebToken(
  candidateToken: string
): Promise<{ ok: boolean; error?: string }> {
  const cleaned = candidateToken.trim();
  const headers: Record<string, string> = {};
  if (cleaned) {
    headers.Authorization = `Bearer ${cleaned}`;
  }
  try {
    const res = await fetch(resolveApiUrl("/api/vault/status"), { headers });
    if (res.ok) {
      return { ok: true };
    }
    const err = await res.json().catch(() => ({ error: res.statusText }));
    return { ok: false, error: err.error || `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getWebToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (!isTauri()) {
    const cid = getWebClientId();
    if (cid) headers["X-ZQ-Client-Id"] = cid;
    headers["X-ZQ-Client-Mode"] = getWebClientMode();
  }
  const res = await fetch(resolveApiUrl(path), { ...init, headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    const msg = err.error || `HTTP ${res.status}`;
    if (res.status === 423) {
      dispatchAppEvent("vault:locked_http", {});
    }
    const isPasswordEndpoint =
      path.startsWith("/api/vault/unlock") ||
      path.startsWith("/api/locked/unlock") ||
      path.startsWith("/api/vault/password/") ||
      path.startsWith("/api/vault/encryption/disable");
    const isTokenAuthError =
      msg === "unauthorized" ||
      msg === "session_disconnected" ||
      msg.toLowerCase().includes("webtoken");
    if (msg === "session_disconnected" && !isTauri()) {
      wsBlocked = true;
      if (wsReconnectTimer !== null) {
        window.clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
      }
      if (sharedWs) {
        const prev = sharedWs;
        sharedWs = null;
        prev.onclose = null;
        try {
          prev.close();
        } catch {
          // ignore
        }
      }
    }
    if (res.status === 401 && !isTauri() && (!isPasswordEndpoint || isTokenAuthError)) {
      notifyWebUnauthorized(msg);
      throw new WebUnauthorizedError(msg);
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export const bridge = {
  openMobileLogin: async (webOnly = false, emailHint?: string): Promise<void> => {
    if (isTauri()) {
      return tauriInvoke("open_mobile_login", { webOnly, emailHint: emailHint || null });
    }
    throw new Error("Mini-window sign-in is only available in the Desktop app.");
  },

  checkAccountHealth: (email?: string): Promise<AccountHealthStatus> =>
    isTauri()
      ? tauriInvoke("check_account_health", { email: email || null })
      : apiFetch(`/api/accounts/health${email ? `?email=${encodeURIComponent(email)}` : ""}`),

  openTrashWindow: async (): Promise<void> => {
    if (isTauri()) return tauriInvoke("open_trash_window");
    window.open("https://photos.google.com/trash", "_blank", "noopener,noreferrer");
  },

  pickFolder: async (): Promise<string | null> => {
    if (!isTauri()) return null;
    const { open } = await import("@tauri-apps/plugin-dialog");
    const res = await open({ directory: true, multiple: false });
    return typeof res === "string" ? res : null;
  },

  pickFiles: async (multiple = true, filters?: Array<{ name: string; extensions: string[] }>): Promise<string[]> => {
    if (!isTauri()) return [];
    const { open } = await import("@tauri-apps/plugin-dialog");
    const res = await open({ directory: false, multiple, filters });
    if (Array.isArray(res)) return res;
    if (typeof res === "string") return [res];
    return [];
  },

  saveFile: async (
    defaultPath: string,
    filters?: Array<{ name: string; extensions: string[] }>
  ): Promise<string | null> => {
    if (!isTauri()) return null;
    const { save } = await import("@tauri-apps/plugin-dialog");
    const res = await save({ defaultPath, filters });
    return typeof res === "string" ? res : null;
  },

  listAccounts: (): Promise<AccountRecord[]> =>
    isTauri() ? tauriInvoke("list_accounts") : apiFetch("/api/accounts"),

  addAccountManual: (oauthToken?: string, webCookies?: string): Promise<{ email: string }> =>
    isTauri()
      ? tauriInvoke("add_account_manual", { oauthToken, webCookies })
      : apiFetch("/api/accounts", {
          method: "POST",
          body: JSON.stringify({ oauthToken, webCookies }),
        }),

  setActiveAccount: (email: string): Promise<void> =>
    isTauri()
      ? tauriInvoke("set_active_account", { email })
      : apiFetch("/api/accounts/active", { method: "POST", body: JSON.stringify({ email }) }),

  removeAccount: (email: string): Promise<void> =>
    isTauri()
      ? tauriInvoke("remove_account", { email })
      : apiFetch(`/api/accounts/remove?email=${encodeURIComponent(email)}`, { method: "DELETE" }),

  exportAccountsJson: async (email?: string): Promise<string> => {
    if (isTauri()) return tauriInvoke("export_accounts_json", { email });
    const q = email ? `?email=${encodeURIComponent(email)}` : "";
    const bundle = await apiFetch<unknown>(`/api/accounts/export${q}`);
    return JSON.stringify(bundle, null, 2);
  },

  exportAccountsToFile: (path: string, email?: string): Promise<number> =>
    tauriInvoke("export_accounts_to_file", { path, email }),

  importAccountsJson: (jsonText: string): Promise<AccountImportReport> =>
    isTauri()
      ? tauriInvoke("import_accounts_json", { jsonText })
      : apiFetch("/api/accounts/import", {
          method: "POST",
          body: JSON.stringify({ json: jsonText }),
        }),

  importAccountsFromFile: (path: string): Promise<AccountImportReport> =>
    tauriInvoke("import_accounts_from_file", { path }),

  getNetworkStatus: (): Promise<boolean> =>
    isTauri()
      ? tauriInvoke("get_network_status")
      : apiFetch<{ online: boolean }>("/api/network/status").then((r) => r.online),

  getQuota: (): Promise<StorageQuota> =>
    isTauri() ? tauriInvoke("get_quota") : apiFetch("/api/quota"),

  getQuotaDetails: (refresh = false, email?: string): Promise<QuotaDetails> => {
    if (isTauri()) {
      return tauriInvoke("get_quota_details", { refresh, email: email || null });
    }
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (email) qs.set("email", email);
    const q = qs.toString();
    return apiFetch(`/api/quota/details${q ? `?${q}` : ""}`);
  },

  getPhotoDetails: (mediaKey: string): Promise<RichMediaDetails> =>
    isTauri()
      ? tauriInvoke("get_photo_details", { mediaKey })
      : apiFetch(`/api/photos/details?mediaKey=${encodeURIComponent(mediaKey)}`),

  queryPhotos: (filter: PhotoFilter): Promise<PhotoQueryResult> => {
    if (isTauri()) return tauriInvoke("query_photos", { filter });
    const qs = new URLSearchParams();
    Object.entries(filter).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    });
    return apiFetch(`/api/photos?${qs.toString()}`);
  },

  findDuplicatePhotos: (): Promise<DuplicateScanResult> =>
    isTauri()
      ? tauriInvoke("find_duplicate_photos")
      : apiFetch("/api/photos/duplicates"),

  getDuplicateSummary: (): Promise<{ totalDuplicateItems: number; totalWastedBytes: number }> =>
    isTauri()
      ? tauriInvoke("get_duplicate_summary")
      : apiFetch("/api/photos/duplicates/summary"),

  uploadBrowserFiles: async (
    files: File[],
    album?: string,
    lockAfterUpload = false
  ): Promise<UploadQueueSnapshot> => {
    const form = new FormData();
    if (lockAfterUpload) {
      form.append("lockAfterUpload", "1");
    } else if (album && album.trim()) {
      form.append("album", album.trim());
    }
    for (const file of files) {
      form.append("files", file, file.name);
    }
    const token = getWebToken();
    const res = await fetch(resolveApiUrl("/api/upload/multipart"), {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      body: form,
    });
    if (res.status === 401) {
      const text = await res.text();
      let msg = "unauthorized";
      try {
        msg = (JSON.parse(text) as { error?: string }).error || msg;
      } catch {
        // ignore
      }
      unauthorizedListeners.forEach((fn) => fn(msg));
      throw new WebUnauthorizedError(msg);
    }
    if (!res.ok) {
      const text = await res.text();
      let msg = `HTTP ${res.status}`;
      try {
        msg = (JSON.parse(text) as { error?: string }).error || text || msg;
      } catch {
        msg = text || msg;
      }
      throw new Error(msg);
    }
    return res.json() as Promise<UploadQueueSnapshot>;
  },

  saveEditedPhoto: async (params: {
    sourceMediaKey: string;
    filename: string;
    blob: Blob;
    mode: "copy" | "replace";
    preserveMetadata: boolean;
  }): Promise<SaveEditedPhotoResult> => {
    if (isTauri()) {
      const dataBase64 = await blobToBase64(params.blob);
      return tauriInvoke("save_edited_photo", {
        sourceMediaKey: params.sourceMediaKey,
        filename: params.filename,
        dataBase64,
        mode: params.mode,
        preserveMetadata: params.preserveMetadata,
      });
    }
    const form = new FormData();
    form.append("sourceMediaKey", params.sourceMediaKey);
    form.append("mode", params.mode);
    form.append("preserveMetadata", params.preserveMetadata ? "true" : "false");
    form.append("file", params.blob, params.filename);
    const token = getWebToken();
    const res = await fetch(resolveApiUrl("/api/photos/edit/save"), {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      body: form,
    });
    if (res.status === 401) {
      const text = await res.text();
      let msg = "unauthorized";
      try {
        msg = (JSON.parse(text) as { error?: string }).error || msg;
      } catch {
        // ignore
      }
      unauthorizedListeners.forEach((fn) => fn(msg));
      throw new WebUnauthorizedError(msg);
    }
    if (!res.ok) {
      const text = await res.text();
      let msg = `HTTP ${res.status}`;
      try {
        msg = (JSON.parse(text) as { error?: string }).error || text || msg;
      } catch {
        msg = text || msg;
      }
      throw new Error(msg);
    }
    return res.json() as Promise<SaveEditedPhotoResult>;
  },

  saveBlobLocally: async (defaultFilename: string, blob: Blob): Promise<string | null> => {
    if (isTauri()) {
      const dest = await bridge.saveFile(defaultFilename);
      if (!dest) return null;
      const dataBase64 = await blobToBase64(blob);
      await tauriInvoke("write_binary_file", { path: dest, dataBase64 });
      return dest;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = defaultFilename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return defaultFilename;
  },

  thumbProxyUrl: (
    mediaKey: string,
    width = 280,
    height = 280,
    crop = true,
    full = false
  ): string => {
    const encoded = encodeURIComponent(mediaKey);
    const cropFlag = crop ? 1 : 0;
    const fullParam = full ? "&full=1" : "";
    if (isTauri()) {
      const isWin = typeof navigator !== "undefined" && navigator.userAgent.includes("Windows");
      if (isWin) {
        return `http://zqthumb.localhost/${encoded}?w=${width}&h=${height}&crop=${cropFlag}${fullParam}`;
      }
      return `zqthumb://localhost/${encoded}?w=${width}&h=${height}&crop=${cropFlag}${fullParam}`;
    }
    const token = getWebToken();
    return resolveApiUrl(
      `/api/thumb/${encoded}?w=${width}&h=${height}&crop=${cropFlag}${fullParam}${token ? `&token=${encodeURIComponent(token)}` : ""}`
    );
  },

  localMediaUrl: (filePath: string, thumb = true): string => {
    const encoded = encodeURIComponent(filePath);
    const thumbFlag = thumb ? 1 : 0;
    if (isTauri()) {
      const isWin = typeof navigator !== "undefined" && navigator.userAgent.includes("Windows");
      return isWin
        ? `http://zqthumb.localhost/__local__?path=${encoded}&thumb=${thumbFlag}`
        : `zqthumb://localhost/__local__?path=${encoded}&thumb=${thumbFlag}`;
    }
    const token = getWebToken();
    return resolveApiUrl(
      `/api/local-media?path=${encoded}&thumb=${thumbFlag}${token ? `&token=${encodeURIComponent(token)}` : ""}`
    );
  },

  mediaStreamUrl: (mediaKey: string): string => {
    const encoded = encodeURIComponent(mediaKey);
    if (isTauri()) {
      const isWin = typeof navigator !== "undefined" && navigator.userAgent.includes("Windows");
      return isWin
        ? `http://zqmedia.localhost/${encoded}`
        : `zqmedia://localhost/${encoded}`;
    }
    const token = getWebToken();
    return resolveApiUrl(
      `/api/media/${encoded}${token ? `?token=${encodeURIComponent(token)}` : ""}`
    );
  },

  originalDownloadUrl: (mediaKey: string): string => {
    const encoded = encodeURIComponent(mediaKey);
    const token = getWebToken();
    return resolveApiUrl(
      `/api/photos/download/${encoded}${token ? `?token=${encodeURIComponent(token)}` : ""}`
    );
  },

  syncLibrary: (): Promise<{
    items: number;
    albums: number;
    quota: StorageQuota;
    spaceConsumingCount: number;
    spaceConsumingBytes: number;
    trashSynced?: boolean;
    trashCount?: number;
    trashHasMore?: boolean;
    trashError?: string;
    lockedSynced?: boolean;
    lockedCount?: number;
    lockedSpaceCount?: number;
    lockedSpaceBytes?: number;
    lockedError?: string;
  }> =>
    trackActivity(
      { id: "live:sync_library", kind: "sync_library", targetPage: "photos" },
      () =>
        isTauri()
          ? tauriInvoke("sync_library")
          : apiFetch("/api/photos/sync", { method: "POST" }),
      (res) => res.items.toLocaleString()
    ),

  trashPhotos: (dedupKeys: string[], mediaKeys: string[]): Promise<unknown> =>
    trackActivity(
      { kind: "trash", count: dedupKeys.length, targetPage: "trash" },
      () =>
        isTauri()
          ? tauriInvoke("trash_photos", { dedupKeys, mediaKeys })
          : apiFetch("/api/photos/trash", {
              method: "POST",
              body: JSON.stringify({ dedupKeys, mediaKeys }),
            })
    ),

  setPhotoTimestamp: (
    dedupKey: string,
    timestampSec: number,
    timezoneSec: number,
    mediaKey?: string
  ): Promise<void> =>
    isTauri()
      ? tauriInvoke("set_photo_timestamp", { dedupKey, mediaKey, timestampSec, timezoneSec })
      : apiFetch("/api/photos/timestamp", {
          method: "POST",
          body: JSON.stringify({ dedupKey, mediaKey, timestampSec, timezoneSec }),
        }),

  setPhotoFavorite: (dedupKeys: string[], mediaKeys: string[], favorite: boolean): Promise<void> =>
    trackActivity(
      { kind: "favorite", count: dedupKeys.length },
      () =>
        isTauri()
          ? tauriInvoke("set_photo_favorite", { dedupKeys, mediaKeys, favorite })
          : apiFetch("/api/photos/favorite", {
              method: "POST",
              body: JSON.stringify({ dedupKeys, mediaKeys, favorite }),
            })
    ),

  setPhotoArchive: (dedupKeys: string[], mediaKeys: string[], archived: boolean): Promise<void> =>
    trackActivity(
      { kind: "archive", count: dedupKeys.length },
      () =>
        isTauri()
          ? tauriInvoke("set_photo_archive", { dedupKeys, mediaKeys, archived })
          : apiFetch("/api/photos/archive", {
              method: "POST",
              body: JSON.stringify({ dedupKeys, mediaKeys, archived }),
            })
    ),

  setPhotoDescription: (dedupKey: string, description: string): Promise<void> =>
    isTauri()
      ? tauriInvoke("set_photo_description", { dedupKey, description })
      : apiFetch("/api/photos/description", {
          method: "POST",
          body: JSON.stringify({ dedupKey, description }),
        }),

  createAlbum: (name: string): Promise<string> =>
    isTauri()
      ? tauriInvoke("create_album", { name })
      : apiFetch<{ albumKey: string }>("/api/albums/create", {
          method: "POST",
          body: JSON.stringify({ name }),
        }).then((r) => r.albumKey),

  shareMedia: (params: {
    mediaKey?: string | null;
    localPath?: string | null;
    filename?: string | null;
    provider: ShareProvider;
    expiry: ShareExpiry;
    jobId?: string;
  }): Promise<ShareUploadResult> =>
    isTauri()
      ? tauriInvoke("share_media", {
          mediaKey: params.mediaKey || null,
          localPath: params.localPath || null,
          filename: params.filename || null,
          provider: params.provider,
          expiry: params.expiry,
          jobId: params.jobId || null,
        })
      : apiFetch("/api/media/share", {
          method: "POST",
          body: JSON.stringify({
            mediaKey: params.mediaKey || null,
            localPath: params.localPath || null,
            filename: params.filename || null,
            provider: params.provider,
            expiry: params.expiry,
            jobId: params.jobId || null,
          }),
        }),

  downloadPhotoOriginal: (mediaKey: string, destPath: string): Promise<number> => {
    const fileName = destPath.split(/[/\\]/).filter(Boolean).pop();
    return trackActivity(
      { kind: "download", labelExtra: fileName },
      () => tauriInvoke<number>("download_photo_original", { mediaKey, destPath }),
      (bytes) => formatBytes(bytes)
    );
  },

  copyImageToClipboard: async (mediaKey: string): Promise<void> =>
    trackActivity({ kind: "copy_image" }, async () => {
      if (isTauri()) {
        await tauriInvoke("copy_image_to_clipboard", { mediaKey });
        return;
      }
      const url = bridge.thumbProxyUrl(mediaKey, 2048, 2048, false, true);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const img = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas unavailable");
      ctx.drawImage(img, 0, 0);
      const pngBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encode failed"))), "image/png");
      });
      if (
        typeof navigator === "undefined" ||
        !navigator.clipboard ||
        typeof navigator.clipboard.write !== "function" ||
        typeof ClipboardItem === "undefined"
      ) {
        throw new Error("Copying images requires HTTPS or the Desktop app.");
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
    }),

  addToAlbum: (mediaKeys: string[], albumKey?: string, albumName?: string): Promise<unknown> =>
    trackActivity(
      { kind: "album_add", count: mediaKeys.length, targetPage: "albums" },
      () =>
        isTauri()
          ? tauriInvoke("add_to_album", { mediaKeys, albumKey, albumName })
          : apiFetch("/api/photos/album", {
              method: "POST",
              body: JSON.stringify({ mediaKeys, albumKey, albumName }),
            })
    ),

  listAlbums: (): Promise<AlbumRecord[]> =>
    isTauri() ? tauriInvoke("list_albums") : apiFetch("/api/albums"),

  deleteAlbum: (albumKey: string): Promise<void> =>
    isTauri()
      ? tauriInvoke("delete_album", { albumKey })
      : apiFetch("/api/albums/delete", {
          method: "POST",
          body: JSON.stringify({ albumKey }),
        }),

  removeFromAlbum: (albumKey: string, mediaKeys: string[]): Promise<void> =>
    trackActivity(
      { kind: "album_remove", count: mediaKeys.length, targetPage: "albums" },
      () =>
        isTauri()
          ? tauriInvoke("remove_from_album", { albumKey, mediaKeys })
          : apiFetch("/api/photos/album/remove", {
              method: "POST",
              body: JSON.stringify({ albumKey, mediaKeys }),
            })
    ),

  reportClientError: (
    source: string,
    message: string,
    stack?: string,
    context?: string,
    clientMeta?: string
  ): Promise<ErrorReportResult> =>
    isTauri()
      ? tauriInvoke("report_client_error", { source, message, stack, context, clientMeta })
      : apiFetch("/api/diagnostics/error", {
          method: "POST",
          body: JSON.stringify({ source, message, stack, context, clientMeta }),
        }),

  openExternalUrl: async (url: string): Promise<void> => {
    if (isTauri()) {
      return tauriInvoke("open_external_url", { url });
    }
    window.open(url, "_blank", "noopener,noreferrer");
  },

  revealLogFile: async (path?: string): Promise<void> => {
    if (isTauri()) {
      return tauriInvoke("reveal_log_file", { path });
    }
  },

  uploadPaths: (paths: string[], album?: string, dateFromFilename = true): Promise<UploadSummary> =>
    isTauri()
      ? tauriInvoke("upload_paths", { paths, album, dateFromFilename })
      : apiFetch("/api/upload", {
          method: "POST",
          body: JSON.stringify({ paths, album, dateFromFilename }),
        }),

  enqueueUploads: (
    paths: string[],
    album?: string,
    lockAfterUpload = false
  ): Promise<UploadQueueSnapshot> =>
    isTauri()
      ? tauriInvoke("enqueue_uploads", {
          paths,
          album: lockAfterUpload ? null : album,
          lockAfterUpload,
        })
      : apiFetch("/api/queue/enqueue", {
          method: "POST",
          body: JSON.stringify({
            paths,
            album: lockAfterUpload ? null : album,
            lockAfterUpload,
          }),
        }),

  getUploadQueue: (): Promise<UploadQueueSnapshot> =>
    isTauri() ? tauriInvoke("get_upload_queue") : apiFetch("/api/queue"),

  pauseUploadQueue: (): Promise<UploadQueueSnapshot> =>
    isTauri()
      ? tauriInvoke("pause_upload_queue")
      : apiFetch("/api/queue/pause", { method: "POST" }),

  resumeUploadQueue: (): Promise<UploadQueueSnapshot> =>
    isTauri()
      ? tauriInvoke("resume_upload_queue")
      : apiFetch("/api/queue/resume", { method: "POST" }),

  stopUploadQueue: (): Promise<UploadQueueSnapshot> =>
    isTauri()
      ? tauriInvoke("stop_upload_queue")
      : apiFetch("/api/queue/stop", { method: "POST" }),

  clearUploadQueue: (): Promise<UploadQueueSnapshot> =>
    isTauri()
      ? tauriInvoke("clear_upload_queue")
      : apiFetch("/api/queue/clear", { method: "POST" }),

  listReclaimJobs: (): Promise<ReclaimJobRecord[]> =>
    isTauri() ? tauriInvoke("list_reclaim_jobs") : apiFetch("/api/reclaimer/jobs"),

  renameReclaimJob: (jobId: string, name: string): Promise<ReclaimJobRecord> =>
    isTauri()
      ? tauriInvoke("rename_reclaim_job", { jobId, name })
      : apiFetch<ReclaimJobRecord>(`/api/reclaimer/jobs/${encodeURIComponent(jobId)}/rename`, {
          method: "POST",
          body: JSON.stringify({ name }),
        }),

  deleteReclaimJob: (jobId: string): Promise<boolean> =>
    isTauri()
      ? tauriInvoke("delete_reclaim_job", { jobId })
      : apiFetch<{ deleted: boolean }>(`/api/reclaimer/jobs/${encodeURIComponent(jobId)}`, {
          method: "DELETE",
        }).then((r) => r.deleted),

  clearReclaimJobs: (): Promise<number> =>
    isTauri()
      ? tauriInvoke("clear_reclaim_jobs")
      : apiFetch<{ deleted: number }>("/api/reclaimer/jobs", {
          method: "DELETE",
        }).then((r) => r.deleted),

  listReclaimItems: (jobId: string): Promise<ReclaimItemRecord[]> =>
    isTauri()
      ? tauriInvoke("list_reclaim_items", { jobId })
      : apiFetch(`/api/reclaimer/items?jobId=${encodeURIComponent(jobId)}`),

  getReclaimStagingStats: (jobId: string): Promise<ReclaimStagingStats> =>
    isTauri()
      ? tauriInvoke("get_reclaim_staging_stats", { jobId })
      : apiFetch(`/api/reclaimer/jobs/${encodeURIComponent(jobId)}/staging`),

  cleanupReclaimStaging: (
    jobId: string
  ): Promise<{ deletedFiles: number; freedBytes: number }> =>
    isTauri()
      ? tauriInvoke("cleanup_reclaim_staging", { jobId })
      : apiFetch(`/api/reclaimer/jobs/${encodeURIComponent(jobId)}/staging`, {
          method: "DELETE",
        }),

  startReclaim: (mediaKeys?: string[]): Promise<ReclaimJobRecord> =>
    isTauri()
      ? tauriInvoke("start_reclaim", { mediaKeys })
      : apiFetch("/api/reclaimer/start", {
          method: "POST",
          body: JSON.stringify({ mediaKeys }),
        }),

  pauseReclaim: (): Promise<void> =>
    isTauri()
      ? tauriInvoke("pause_reclaim")
      : apiFetch("/api/reclaimer/pause", { method: "POST" }),

  stopReclaim: (): Promise<void> =>
    isTauri()
      ? tauriInvoke("stop_reclaim")
      : apiFetch("/api/reclaimer/stop", { method: "POST" }),

  resumeReclaim: (jobId: string): Promise<void> =>
    isTauri()
      ? tauriInvoke("resume_reclaim", { jobId })
      : apiFetch("/api/reclaimer/resume", { method: "POST", body: JSON.stringify({ jobId }) }),

  finalizeReclaim: (jobId: string, skipTrashCheck = false): Promise<ReclaimJobRecord> =>
    isTauri()
      ? tauriInvoke("finalize_reclaim", { jobId, skipTrashCheck })
      : apiFetch("/api/reclaimer/finalize", {
          method: "POST",
          body: JSON.stringify({ jobId, skipTrashCheck }),
        }),
  getReclaimPowerAction: (): Promise<ReclaimPowerConfig> =>
    isTauri()
      ? tauriInvoke("get_reclaim_power_action")
      : apiFetch("/api/reclaimer/power-action"),
  setReclaimPowerAction: (
    action: string,
    scope: string
  ): Promise<ReclaimPowerConfig> =>
    isTauri()
      ? tauriInvoke("set_reclaim_power_action", { action, scope })
      : apiFetch("/api/reclaimer/power-action", {
          method: "POST",
          body: JSON.stringify({ action, scope }),
        }),
  cancelReclaimPowerAction: (): Promise<ReclaimPowerConfig> =>
    isTauri()
      ? tauriInvoke("cancel_reclaim_power_action")
      : apiFetch("/api/reclaimer/power-action", { method: "DELETE" }),

  listSyncFolders: (): Promise<SyncFolderRecord[]> =>
    isTauri() ? tauriInvoke("list_sync_folders") : apiFetch("/api/sync/folders"),

  addSyncFolder: (record: SyncFolderRecord): Promise<SyncFolderRecord> =>
    isTauri()
      ? tauriInvoke("add_sync_folder", { record })
      : apiFetch("/api/sync/folders", { method: "POST", body: JSON.stringify(record) }),

  toggleSyncFolder: (id: string, enabled: boolean): Promise<void> =>
    isTauri()
      ? tauriInvoke("toggle_sync_folder", { id, enabled })
      : apiFetch("/api/sync/folders/toggle", {
          method: "POST",
          body: JSON.stringify({ id, enabled }),
        }),

  removeSyncFolder: (id: string): Promise<void> =>
    isTauri()
      ? tauriInvoke("remove_sync_folder", { id })
      : apiFetch(`/api/sync/folders/remove?id=${encodeURIComponent(id)}`, { method: "DELETE" }),

  scanSyncFolder: (id: string): Promise<UploadQueueSnapshot> =>
    isTauri()
      ? tauriInvoke("scan_sync_folder", { id })
      : apiFetch("/api/sync/scan", { method: "POST", body: JSON.stringify({ id }) }),

  scanAllSyncFolders: (): Promise<UploadQueueSnapshot> =>
    isTauri()
      ? tauriInvoke("scan_all_sync_folders")
      : apiFetch("/api/sync/scan-all", { method: "POST" }),

  listSyncHistory: (): Promise<SyncHistoryRecord[]> =>
    isTauri() ? tauriInvoke("list_sync_history") : apiFetch("/api/sync/history"),

  deleteSyncHistoryEntry: (id: number): Promise<boolean> =>
    isTauri()
      ? tauriInvoke("delete_sync_history_entry", { id })
      : apiFetch<{ deleted: boolean }>(`/api/sync/history/${id}`, {
          method: "DELETE",
        }).then((r) => r.deleted),

  clearSyncHistory: (): Promise<number> =>
    isTauri()
      ? tauriInvoke("clear_sync_history")
      : apiFetch<{ deleted: number }>("/api/sync/history", {
          method: "DELETE",
        }).then((r) => r.deleted),

  listTakeoutRuns: (): Promise<TakeoutRunRecord[]> =>
    isTauri() ? tauriInvoke("list_takeout_runs") : apiFetch("/api/takeout/runs"),

  deleteTakeoutRun: (id: string): Promise<boolean> =>
    isTauri()
      ? tauriInvoke("delete_takeout_run", { id })
      : apiFetch<{ deleted: boolean }>(`/api/takeout/runs/${encodeURIComponent(id)}`, {
          method: "DELETE",
        }).then((r) => r.deleted),

  clearTakeoutRuns: (): Promise<number> =>
    isTauri()
      ? tauriInvoke("clear_takeout_runs")
      : apiFetch<{ deleted: number }>("/api/takeout/runs", {
          method: "DELETE",
        }).then((r) => r.deleted),

  importTakeout: (sourcePath: string, dryRun = false): Promise<TakeoutReport> =>
    trackActivity(
      { kind: "takeout", targetPage: "takeout" },
      () =>
        isTauri()
          ? tauriInvoke("import_takeout", { sourcePath, dryRun })
          : apiFetch("/api/takeout/import", {
              method: "POST",
              body: JSON.stringify({ sourcePath, dryRun }),
            })
    ),

  getSettings: (): Promise<AppSettings> =>
    isTauri() ? tauriInvoke("get_settings") : apiFetch("/api/settings"),

  saveSettings: (settings: AppSettings): Promise<AppSettings> =>
    isTauri()
      ? tauriInvoke("save_settings", { settings })
      : apiFetch("/api/settings", { method: "POST", body: JSON.stringify(settings) }),

  toolsStatus: (): Promise<ToolsStatus> =>
    isTauri() ? tauriInvoke("tools_status") : apiFetch("/api/tools/status"),

  getTunnelStatus: (): Promise<TunnelStatus> =>
    isTauri() ? tauriInvoke("get_tunnel_status") : apiFetch("/api/tunnel/status"),

  startTunnel: (): Promise<TunnelStatus> =>
    isTauri()
      ? tauriInvoke("start_tunnel")
      : apiFetch("/api/tunnel/start", { method: "POST" }),

  stopTunnel: (): Promise<TunnelStatus> =>
    isTauri()
      ? tauriInvoke("stop_tunnel")
      : apiFetch("/api/tunnel/stop", { method: "POST" }),

  getWebClients: (): Promise<WebClientsSnapshot> =>
    isTauri() ? tauriInvoke("get_web_clients") : apiFetch("/api/web/clients"),

  clearWebClients: (): Promise<WebClientsSnapshot> =>
    isTauri()
      ? tauriInvoke("clear_web_clients")
      : apiFetch("/api/web/clients", { method: "DELETE" }),

  disconnectWebClient: (id: string): Promise<WebClientsSnapshot> =>
    isTauri()
      ? tauriInvoke("disconnect_web_client", { id })
      : apiFetch("/api/web/clients/disconnect", {
          method: "POST",
          body: JSON.stringify({ id }),
        }),

  unblockWebClient: (id: string): Promise<WebClientsSnapshot> =>
    isTauri()
      ? tauriInvoke("unblock_web_client", { id })
      : apiFetch("/api/web/clients/unblock", {
          method: "POST",
          body: JSON.stringify({ id }),
        }),

  setAutoSync: (enabled: boolean): Promise<AppSettings> =>
    isTauri()
      ? tauriInvoke("set_auto_sync", { enabled })
      : apiFetch("/api/sync/toggle", {
          method: "POST",
          body: JSON.stringify({ enabled }),
        }),

  getAppMetrics: (): Promise<AppResourceMetrics> =>
    isTauri() ? tauriInvoke("get_app_metrics") : apiFetch("/api/metrics"),

  getVaultStatus: (): Promise<VaultStatus> =>
    isTauri() ? tauriInvoke("get_vault_status") : apiFetch("/api/vault/status"),

  getVaultMigrationStatus: (): Promise<VaultMigrationStatus> =>
    isTauri()
      ? tauriInvoke("get_vault_migration_status")
      : apiFetch("/api/vault/migration-status"),

  unlockVault: (password: string): Promise<VaultStatus> =>
    isTauri()
      ? tauriInvoke("unlock_vault", { password })
      : apiFetch("/api/vault/unlock", {
          method: "POST",
          body: JSON.stringify({ password }),
        }),

  lockVault: (): Promise<VaultStatus> =>
    isTauri()
      ? tauriInvoke("lock_vault")
      : apiFetch("/api/vault/lock", { method: "POST" }),

  enableVaultPassword: (password: string): Promise<VaultStatus> =>
    isTauri()
      ? tauriInvoke("enable_vault_password", { password })
      : apiFetch("/api/vault/password/enable", {
          method: "POST",
          body: JSON.stringify({ password }),
        }),

  changeVaultPassword: (currentPassword: string, newPassword: string): Promise<VaultStatus> =>
    isTauri()
      ? tauriInvoke("change_vault_password", { currentPassword, newPassword })
      : apiFetch("/api/vault/password/change", {
          method: "POST",
          body: JSON.stringify({ currentPassword, newPassword }),
        }),

  disableVaultPassword: (password: string): Promise<VaultStatus> =>
    isTauri()
      ? tauriInvoke("disable_vault_password", { password })
      : apiFetch("/api/vault/password/disable", {
          method: "POST",
          body: JSON.stringify({ password }),
        }),

  enableVaultEncryption: (): Promise<VaultStatus> =>
    isTauri()
      ? tauriInvoke("enable_vault_encryption")
      : apiFetch("/api/vault/encryption/enable", { method: "POST" }),

  disableVaultEncryption: (password?: string): Promise<VaultStatus> =>
    isTauri()
      ? tauriInvoke("disable_vault_encryption", { password: password || null })
      : apiFetch("/api/vault/encryption/disable", {
          method: "POST",
          body: JSON.stringify({ password: password || null }),
        }),

  updateVaultPolicy: (
    maxFailedAttempts: number,
    cooldownAfterAttempts: number,
    cooldownSeconds: number,
    webUnlockDisabled?: boolean
  ): Promise<VaultStatus> =>
    isTauri()
      ? tauriInvoke("update_vault_policy", {
          maxFailedAttempts,
          cooldownAfterAttempts,
          cooldownSeconds,
          webUnlockDisabled: webUnlockDisabled ?? null,
        })
      : apiFetch("/api/vault/policy", {
          method: "POST",
          body: JSON.stringify({
            maxFailedAttempts,
            cooldownAfterAttempts,
            cooldownSeconds,
            webUnlockDisabled,
          }),
        }),

  resetVault: (): Promise<VaultStatus> =>
    isTauri()
      ? tauriInvoke("reset_vault")
      : apiFetch("/api/vault/reset", { method: "POST" }),

  discardUndecryptableData: (): Promise<DiscardRecoveryResult> =>
    isTauri()
      ? tauriInvoke("discard_undecryptable_data")
      : apiFetch("/api/vault/recovery/discard", { method: "POST" }),

  openDataDir: async (): Promise<void> => {
    if (isTauri()) return tauriInvoke("open_data_dir");
  },

  startLockedReclaim: (mediaKeys?: string[], forceAll = false): Promise<ReclaimJobRecord> =>
    isTauri()
      ? tauriInvoke("start_locked_reclaim", {
          mediaKeys: mediaKeys || null,
          forceAll,
        })
      : apiFetch("/api/reclaimer/start-locked", {
          method: "POST",
          body: JSON.stringify({ mediaKeys, forceAll }),
        }),

  getCacheStats: (): Promise<CacheStats> =>
    isTauri() ? tauriInvoke("get_cache_stats") : apiFetch("/api/cache/stats"),

  getThumbCacheStats: (): Promise<CacheStats> =>
    isTauri() ? tauriInvoke("get_cache_stats") : apiFetch("/api/cache/stats"),

  clearCache: (
    scope: "all" | "thumbs" | "media" | "metadata" = "all",
    accountEmail?: string
  ): Promise<{ files: number; bytes: number; stats: CacheStats }> =>
    trackActivity(
      { kind: "clear_cache", targetPage: "settings" },
      () =>
        isTauri()
          ? tauriInvoke("clear_cache", { scope, accountEmail: accountEmail || null })
          : apiFetch("/api/cache/clear", {
              method: "POST",
              body: JSON.stringify({ scope, accountEmail: accountEmail || undefined }),
            }),
      (res) => `${res.files.toLocaleString()} · ${formatBytes(res.bytes)}`
    ),

  clearThumbCache: (): Promise<{ files: number; bytes: number; stats: CacheStats }> =>
    isTauri()
      ? tauriInvoke("clear_cache", { scope: "all" })
      : apiFetch("/api/cache/clear", {
          method: "POST",
          body: JSON.stringify({ scope: "all" }),
        }),

  setCacheDir: (path: string, migrate = true): Promise<CacheStats> =>
    trackActivity(
      { kind: "move_cache", targetPage: "settings" },
      () =>
        isTauri()
          ? tauriInvoke("set_cache_dir", { path, migrate })
          : apiFetch("/api/cache/dir", {
              method: "POST",
              body: JSON.stringify({ path, migrate }),
            })
    ),

  openCacheDir: async (): Promise<void> => {
    if (isTauri()) return tauriInvoke("open_cache_dir");
  },

  checkForUpdates: (): Promise<UpdateInfo> =>
    isTauri() ? tauriInvoke("check_for_updates") : apiFetch("/api/updates/check"),

  getReinstallInfo: (): Promise<UpdateInfo> =>
    isTauri() ? tauriInvoke("get_reinstall_info") : apiFetch("/api/updates/reinstall-info"),

  downloadAndInstallUpdate: (
    assetUrl: string,
    assetName: string
  ): Promise<{ filePath: string; exiting: boolean }> =>
    isTauri()
      ? tauriInvoke("download_and_install_update", { assetUrl, assetName })
      : Promise.reject(new Error("In-app installer is only available in the Desktop app.")),

  openLockedFolderWindow: async (): Promise<void> => {
    if (isTauri()) {
      return tauriInvoke("open_locked_folder_window");
    }
    window.open("https://photos.google.com/lockedfolder", "_blank", "noopener,noreferrer");
  },

  openReauthWindow: async (targetUrl?: string): Promise<void> => {
    if (isTauri()) {
      return tauriInvoke("open_reauth_window", { targetUrl: targetUrl || null });
    }
    throw new Error("In-app verification window is only available in the Desktop app.");
  },

  listTrashItems: (pageId?: string | null): Promise<TrashPageResult> =>
    isTauri()
      ? tauriInvoke("list_trash_items", { pageId: pageId || null })
      : apiFetch(`/api/trash${pageId ? `?pageId=${encodeURIComponent(pageId)}` : ""}`),

  getTrashCache: (): Promise<TrashCacheSnapshot> =>
    isTauri() ? tauriInvoke("get_trash_cache") : apiFetch("/api/trash/cache"),

  restoreTrashItems: (dedupKeys: string[]): Promise<number> =>
    trackActivity(
      { kind: "restore_trash", count: dedupKeys.length, targetPage: "trash" },
      () =>
        isTauri()
          ? tauriInvoke("restore_trash_items", { dedupKeys })
          : apiFetch<{ count: number }>("/api/trash/restore", {
              method: "POST",
              body: JSON.stringify({ dedupKeys }),
            }).then((r) => r.count)
    ),

  deleteTrashPermanently: (dedupKeys: string[]): Promise<number> =>
    trackActivity(
      { kind: "delete_permanent", count: dedupKeys.length, targetPage: "trash" },
      () =>
        isTauri()
          ? tauriInvoke("delete_trash_permanently", { dedupKeys })
          : apiFetch<{ count: number }>("/api/trash/delete", {
              method: "POST",
              body: JSON.stringify({ dedupKeys }),
            }).then((r) => r.count)
    ),

  restoreAllTrash: (): Promise<number> =>
    trackActivity(
      { kind: "restore_all_trash", targetPage: "trash" },
      () =>
        isTauri()
          ? tauriInvoke("restore_all_trash")
          : apiFetch<{ count: number }>("/api/trash/restore-all", { method: "POST" }).then(
              (r) => r.count
            )
    ),

  emptyTrash: (): Promise<number> =>
    trackActivity(
      { kind: "empty_trash", targetPage: "trash" },
      () =>
        isTauri()
          ? tauriInvoke("empty_trash")
          : apiFetch<{ count: number }>("/api/trash/empty", { method: "POST" }).then((r) => r.count)
    ),

  listLockedFolderItems: (pageId?: string | null): Promise<LockedFolderPageResult> =>
    isTauri()
      ? tauriInvoke("list_locked_folder_items", { pageId: pageId || null })
      : apiFetch(`/api/locked${pageId ? `?pageId=${encodeURIComponent(pageId)}` : ""}`),

  getLockedFolderAccessStatus: (): Promise<LockedFolderAccessStatus> =>
    isTauri()
      ? tauriInvoke("get_locked_folder_access_status")
      : apiFetch("/api/locked/access"),
  unlockLockedFolder: (password: string): Promise<LockedFolderAccessStatus> =>
    isTauri()
      ? tauriInvoke("unlock_locked_folder", { password })
      : apiFetch("/api/locked/unlock", {
          method: "POST",
          body: JSON.stringify({ password }),
        }),
  lockLockedFolder: (): Promise<LockedFolderAccessStatus> =>
    isTauri()
      ? tauriInvoke("lock_locked_folder")
      : apiFetch("/api/locked/lock", { method: "POST" }),
  setLockedFolderPresence: (away: boolean): Promise<LockedFolderAccessStatus> =>
    isTauri()
      ? tauriInvoke("set_locked_folder_presence", { away })
      : apiFetch("/api/locked/presence", {
          method: "POST",
          body: JSON.stringify({ away }),
        }),
  getLockedFolderCache: (): Promise<LockedFolderCacheSnapshot> =>
    isTauri()
      ? tauriInvoke("get_locked_folder_cache")
      : apiFetch("/api/locked/cache"),

  getSidebarBadges: (probeRemote = false): Promise<SidebarBadgeCounts> =>
    isTauri()
      ? tauriInvoke("get_sidebar_badges", { probeRemote })
      : apiFetch(`/api/sidebar/badges${probeRemote ? "?probe=true" : ""}`),

  syncLockedFolder: (): Promise<LockedFolderCacheSnapshot> =>
    trackActivity(
      { id: "live:sync_locked", kind: "sync_locked", targetPage: "locked" },
      () =>
        isTauri()
          ? tauriInvoke("sync_locked_folder")
          : apiFetch("/api/locked/sync", { method: "POST" }),
      (snap) => snap.totalCount.toLocaleString()
    ),

  probeLockedFolderQuota: (
    rescanAll = false,
    mediaKeys?: string[]
  ): Promise<LockedQuotaProbeResult> =>
    trackActivity(
      {
        id: "live:probe_locked",
        kind: "probe_locked",
        targetPage: "locked",
        stoppable: true,
      },
      () =>
        isTauri()
          ? tauriInvoke("probe_locked_folder_quota", {
              rescanAll,
              mediaKeys: mediaKeys && mediaKeys.length > 0 ? mediaKeys : null,
            })
          : apiFetch("/api/locked/probe-quota", {
              method: "POST",
              body: JSON.stringify({
                rescanAll,
                mediaKeys: mediaKeys && mediaKeys.length > 0 ? mediaKeys : undefined,
              }),
            }),
      (res) =>
        `${res.snapshot.spaceConsumingCount} (${formatBytes(res.snapshot.spaceConsumingBytes)})`
    ),

  sendTestNotification: (): Promise<void> =>
    isTauri() ? tauriInvoke("send_test_notification") : Promise.resolve(),

  stopLockedFolderQuotaProbe: (): Promise<void> =>
    isTauri()
      ? tauriInvoke("stop_locked_folder_quota_probe")
      : apiFetch("/api/locked/probe-quota/stop", { method: "POST" }).then(() => undefined),

  smartReclaimLockedFolder: (): Promise<ReclaimJobRecord> =>
    trackActivity(
      {
        id: "live:smart_reclaim_locked",
        kind: "smart_reclaim_locked",
        targetPage: "locked",
        stoppable: true,
      },
      () =>
        isTauri()
          ? tauriInvoke("smart_reclaim_locked_folder")
          : apiFetch("/api/locked/smart-reclaim", { method: "POST" }),
      (job) => job.totalItems.toLocaleString()
    ),

  getPendingRelockCount: (): Promise<number> =>
    isTauri()
      ? tauriInvoke("get_pending_relock_count")
      : apiFetch<{ count: number }>("/api/locked/pending-relock").then((r) => r.count),

  recoverPendingRelock: (): Promise<PendingRelockResult> =>
    trackActivity(
      { kind: "recover_relock", targetPage: "locked" },
      () =>
        isTauri()
          ? tauriInvoke("recover_pending_relock")
          : apiFetch("/api/locked/recover-relock", { method: "POST" }),
      (res) => `${res.relocked} re-locked`
    ),

  moveToLockedFolder: (dedupKeys: string[], mediaKeys?: string[]): Promise<number> =>
    trackActivity(
      { kind: "move_to_locked", count: dedupKeys.length, targetPage: "locked" },
      () =>
        isTauri()
          ? tauriInvoke("move_to_locked_folder", { dedupKeys, mediaKeys })
          : apiFetch<{ count: number }>("/api/locked/move", {
              method: "POST",
              body: JSON.stringify({ dedupKeys, mediaKeys }),
            }).then((r) => r.count)
    ),

  removeFromLockedFolder: (dedupKeys: string[]): Promise<number> =>
    trackActivity(
      { kind: "unlock_from_locked", count: dedupKeys.length, targetPage: "locked" },
      () =>
        isTauri()
          ? tauriInvoke("remove_from_locked_folder", { dedupKeys })
          : apiFetch<{ count: number }>("/api/locked/remove", {
              method: "POST",
              body: JSON.stringify({ dedupKeys }),
            }).then((r) => r.count)
    ),

  subscribeEvents: async (onEvent: (kind: string, payload: unknown) => void): Promise<() => void> => {
    eventSubscribers.add(onEvent);
    try {
      if (isTauri()) {
        await ensureTauriEventBus();
      } else {
        ensureWebSocketBus();
      }
    } catch (e) {
      eventSubscribers.delete(onEvent);
      throw e;
    }
    return () => {
      eventSubscribers.delete(onEvent);
    };
  },
};
