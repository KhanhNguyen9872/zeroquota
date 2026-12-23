import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Camera,
  Check,
  Download,
  Eye,
  EyeOff,
  Globe,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  Moon,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  Router,
  ShieldCheck,
  Smartphone,
  Star,
  Sun,
  Tablet,
  Trash2,
  WifiOff,
  X,
} from "lucide-react";
import logoImg from "../assets/logo.png";
import { useI18n, type ThemeMode } from "../lib/i18n";
import type { WebClientsSnapshot } from "../lib/types";

export interface SavedHubDevice {
  id: string;
  name: string;
  url: string;
  token: string;
  version?: string;
  isDefault?: boolean;
  createdAt: number;
  updatedAt: number;
  lastConnectedAt: number;
}

type PingState =
  | { state: "idle"; ms: null }
  | { state: "checking"; ms: null }
  | { state: "live"; ms: number; version?: string; hostname?: string }
  | { state: "offline"; ms: null }
  | { state: "lan-http"; ms: null };

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

interface ConnectHubProps {
  activeServerUrl?: string;
  initialNotice?: string;
  skipAutoConnect?: boolean;
  onConnectInPlace: (device: SavedHubDevice) => void;
  onCancel?: () => void;
}

const STORAGE_DEVICES = "zq_hub_devices_v1";
const STORAGE_AUTOCONNECT = "zq_hub_autoconnect_v1";
const PING_TIMEOUT_MS = 4000;

function isLoopbackHost(host: string): boolean {
  const h = (host || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

export function isLanHttpBlockedFromHttps(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return (
      typeof window !== "undefined" &&
      window.location.protocol === "https:" &&
      u.protocol === "http:" &&
      !isLoopbackHost(u.hostname)
    );
  } catch {
    return false;
  }
}

function normalizeBaseUrl(raw: string): string | null {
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

function parseScannedOrInput(
  raw: string
): { url: string; token: string; name: string } | null {
  const text = (raw || "").trim();
  if (!text) return null;
  try {
    const asUrl = new URL(/^https?:\/\//i.test(text) ? text : "http://" + text);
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
    const base = normalizeBaseUrl(`${asUrl.protocol}//${asUrl.host}${asUrl.pathname}`);
    if (!base) return null;
    return {
      url: base,
      token: (asUrl.searchParams.get("token") || "").trim(),
      name: (asUrl.searchParams.get("name") || "").trim(),
    };
  } catch {
    return null;
  }
}

function defaultDeviceName(urlStr: string): string {
  try {
    return new URL(urlStr).hostname || urlStr;
  } catch {
    return urlStr;
  }
}

function loadSavedDevices(): SavedHubDevice[] {
  try {
    const raw = localStorage.getItem(STORAGE_DEVICES);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed)
      ? parsed.filter(
          (d): d is SavedHubDevice =>
            Boolean(d) && typeof (d as SavedHubDevice).url === "string"
        )
      : [];
  } catch {
    return [];
  }
}

function persistSavedDevices(list: SavedHubDevice[]): void {
  try {
    localStorage.setItem(STORAGE_DEVICES, JSON.stringify(list));
  } catch {
    // ignore storage errors
  }
}

async function pingServerUrl(urlStr: string): Promise<PingState> {
  if (isLanHttpBlockedFromHttps(urlStr)) {
    return { state: "lan-http", ms: null };
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  const t0 = performance.now();
  try {
    const res = await fetch(`${urlStr}/api/health`, {
      method: "GET",
      mode: "cors",
      cache: "no-store",
      signal: controller.signal,
    });
    const ms = Math.max(1, Math.round(performance.now() - t0));
    if (!res.ok) return { state: "offline", ms: null };
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      version?: string;
      hostname?: string;
    };
    if (data.ok === false) return { state: "offline", ms: null };
    return {
      state: "live",
      ms,
      version: typeof data.version === "string" ? data.version : undefined,
      hostname: typeof data.hostname === "string" ? data.hostname : undefined,
    };
  } catch {
    return { state: "offline", ms: null };
  } finally {
    window.clearTimeout(timer);
  }
}

async function fetchServerWebClients(
  urlStr: string,
  token: string
): Promise<WebClientsSnapshot | null> {
  if (!token.trim() || isLanHttpBlockedFromHttps(urlStr)) return null;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetch(`${urlStr}/api/web/clients`, {
      method: "GET",
      mode: "cors",
      cache: "no-store",
      headers: { Authorization: `Bearer ${token.trim()}` },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as WebClientsSnapshot | null;
    return data && Array.isArray(data.clients) ? data : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

function isStandaloneMode(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function isIosSafari(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /iphone|ipad|ipod/i.test(ua) && /safari/i.test(ua) && !/crios|fxios|edgios/i.test(ua);
}

function isAndroidDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  return /android/i.test(navigator.userAgent || "");
}

export function ConnectHub({
  activeServerUrl,
  initialNotice,
  skipAutoConnect = false,
  onConnectInPlace,
  onCancel,
}: ConnectHubProps) {
  const { lang, theme, toggleLang, setTheme, t } = useI18n();
  const [devices, setDevices] = useState<SavedHubDevice[]>(() => loadSavedDevices());
  const devicesRef = useRef(devices);
  devicesRef.current = devices;

  const [pingMap, setPingMap] = useState<Record<string, PingState>>({});
  const [clientsMap, setClientsMap] = useState<Record<string, WebClientsSnapshot>>({});
  const [clockTick, setClockTick] = useState(() => Date.now());
  const [autoConnect, setAutoConnect] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_AUTOCONNECT) === "1";
    } catch {
      return false;
    }
  });
  const [notice, setNotice] = useState(initialNotice || "");
  const [online, setOnline] = useState(
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [toast, setToast] = useState("");
  const toastTimerRef = useRef<number | null>(null);

  // Redirect / auto-connect countdown banner
  const [pendingConnect, setPendingConnect] = useState<{
    device: SavedHubDevice;
    title: string;
    progress: number;
  } | null>(null);
  const redirectTimerRef = useRef<number | null>(null);
  const redirectIntervalRef = useRef<number | null>(null);

  // Install PWA & Fullscreen
  const [deferredInstall, setDeferredInstall] = useState<BeforeInstallPromptEvent | null>(() => {
    if (typeof window === "undefined") return null;
    const saved = (window as Window & { __zqDeferredInstallPrompt?: BeforeInstallPromptEvent | null })
      .__zqDeferredInstallPrompt;
    return saved ?? null;
  });
  const [installGuideKind, setInstallGuideKind] = useState<null | "ios" | "android">(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Add / Edit modal
  const [modalOpen, setModalOpen] = useState(false);
  const [modalTab, setModalTab] = useState<"scan" | "manual">("scan");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [fieldName, setFieldName] = useState("");
  const [fieldUrl, setFieldUrl] = useState("");
  const [fieldToken, setFieldToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [testPing, setTestPing] = useState<{
    kind: "idle" | "checking" | "ok" | "info" | "err";
    text: string;
  }>({ kind: "idle", text: "" });

  // QR Scanner refs
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<number | null>(null);
  const [camFacing, setCamFacing] = useState<"environment" | "user">("environment");
  const [camStatus, setCamStatus] = useState("");

  const showToastMsg = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(""), 2800);
  }, []);

  const cancelPendingConnect = useCallback(() => {
    if (redirectTimerRef.current) {
      window.clearTimeout(redirectTimerRef.current);
      redirectTimerRef.current = null;
    }
    if (redirectIntervalRef.current) {
      window.clearInterval(redirectIntervalRef.current);
      redirectIntervalRef.current = null;
    }
    setPendingConnect(null);
  }, []);

  const stopCamera = useCallback(() => {
    if (scanTimerRef.current) {
      window.clearTimeout(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((tr) => tr.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const upsertDevice = useCallback(
    (input: {
      id?: string;
      name?: string;
      url: string;
      token?: string;
      version?: string;
    }): SavedHubDevice | null => {
      const cleanUrl = normalizeBaseUrl(input.url);
      if (!cleanUrl) return null;
      const cleanToken = (input.token || "").trim();
      const cleanName = (input.name || "").trim();
      const prev = [...devicesRef.current];
      let target = input.id ? prev.find((d) => d.id === input.id) : undefined;
      if (!target) {
        target = prev.find((d) => d.url.toLowerCase() === cleanUrl.toLowerCase());
      }
      if (target) {
        target.url = cleanUrl;
        if (cleanName) target.name = cleanName;
        if (input.id || cleanToken) target.token = cleanToken;
        if (input.version) target.version = input.version;
        target.updatedAt = Date.now();
      } else {
        target = {
          id: `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
          name: cleanName || defaultDeviceName(cleanUrl),
          url: cleanUrl,
          token: cleanToken,
          version: input.version || "",
          isDefault: prev.length === 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          lastConnectedAt: 0,
        };
        prev.unshift(target);
      }
      persistSavedDevices(prev);
      setDevices(prev);
      devicesRef.current = prev;
      return target;
    },
    []
  );

  const connectDeviceNow = useCallback(
    (dev: SavedHubDevice) => {
      cancelPendingConnect();
      const next = devicesRef.current.map((d) =>
        d.id === dev.id ? { ...d, lastConnectedAt: Date.now() } : d
      );
      persistSavedDevices(next);
      setDevices(next);
      devicesRef.current = next;

      if (isLanHttpBlockedFromHttps(dev.url)) {
        const u = new URL(dev.url);
        if (dev.token) u.searchParams.set("token", dev.token);
        u.searchParams.set("hub", `${window.location.origin}${window.location.pathname}#hub`);
        window.location.href = u.toString();
        return;
      }
      // HTTPS or localhost: stay 100% in-place on github.io (fullscreen standalone PWA, zero URL bar!)
      onConnectInPlace({ ...dev, lastConnectedAt: Date.now() });
    },
    [cancelPendingConnect, onConnectInPlace]
  );

  const startConnectCountdown = useCallback(
    (dev: SavedHubDevice, title: string, durationMs = 1300) => {
      cancelPendingConnect();
      const started = performance.now();
      setPendingConnect({ device: dev, title, progress: 0 });
      redirectIntervalRef.current = window.setInterval(() => {
        const pct = Math.min(100, ((performance.now() - started) / durationMs) * 100);
        setPendingConnect((cur) => (cur ? { ...cur, progress: pct } : null));
      }, 40);
      redirectTimerRef.current = window.setTimeout(() => {
        connectDeviceNow(dev);
      }, durationMs);
    },
    [cancelPendingConnect, connectDeviceNow]
  );

  const pingOne = useCallback(async (dev: SavedHubDevice): Promise<PingState> => {
    setPingMap((m) => ({ ...m, [dev.id]: { state: "checking", ms: null } }));
    const res = await pingServerUrl(dev.url);
    setPingMap((m) => ({ ...m, [dev.id]: res }));
    if (res.state === "live" && (res.version || res.hostname)) {
      let dirty = false;
      const updated = devicesRef.current.map((d) => {
        if (d.id !== dev.id) return d;
        const next = { ...d };
        if (res.version && res.version !== d.version) {
          next.version = res.version;
          dirty = true;
        }
        if (res.hostname && d.name === defaultDeviceName(d.url)) {
          next.name = res.hostname;
          dirty = true;
        }
        return next;
      });
      if (dirty) {
        persistSavedDevices(updated);
        setDevices(updated);
        devicesRef.current = updated;
      }
    }
    if (res.state === "live" && dev.token) {
      void fetchServerWebClients(dev.url, dev.token).then((snap) => {
        if (snap) {
          setClientsMap((prev) => ({ ...prev, [dev.id]: snap }));
          setClockTick(Date.now());
        }
      });
    } else if (res.state !== "live") {
      setClientsMap((prev) => {
        if (!(dev.id in prev)) return prev;
        const next = { ...prev };
        delete next[dev.id];
        return next;
      });
    }
    return res;
  }, []);

  const pingAll = useCallback(async (): Promise<Record<string, PingState>> => {
    const list = devicesRef.current;
    if (!list.length) return {};
    const pairs = await Promise.all(
      list.map(async (d) => [d.id, await pingOne(d)] as const)
    );
    return Object.fromEntries(pairs);
  }, [pingOne]);

  // Boot flow: parse incoming #connect QR handoff, or ping + optional auto-connect failover
  const bootRanRef = useRef(false);
  useEffect(() => {
    if (bootRanRef.current) return;
    bootRanRef.current = true;

    const run = async () => {
      const rawHash = window.location.hash || "";
      const stayRequested = /^#hub\b/i.test(rawHash);
      const hasConnectPayload =
        /url=/i.test(rawHash) || new URLSearchParams(window.location.search).has("url");

      if (hasConnectPayload) {
        const parsed = parseScannedOrInput(window.location.href);
        try {
          window.history.replaceState(null, "", window.location.pathname);
        } catch {
          // ignore
        }
        if (parsed) {
          const dev = upsertDevice(parsed);
          if (dev) {
            void pingOne(dev);
            startConnectCountdown(dev, t("hub.savedConnecting"), 1300);
            return;
          }
        }
      }

      if (stayRequested) {
        try {
          window.history.replaceState(null, "", window.location.pathname);
        } catch {
          // ignore
        }
      }

      if (!devicesRef.current.length) return;
      const results = await pingAll();
      if (stayRequested || onCancel || skipAutoConnect || !autoConnect) return;

      const sorted = [...devicesRef.current].sort((a, b) => {
        if (Boolean(b.isDefault) !== Boolean(a.isDefault)) return b.isDefault ? 1 : -1;
        return (b.lastConnectedAt || b.updatedAt || 0) - (a.lastConnectedAt || a.updatedAt || 0);
      });
      const primary = sorted[0];
      const primaryRes = results[primary.id];
      if (primaryRes?.state === "live") {
        startConnectCountdown(primary, t("hub.connectingTo"), 1200);
        return;
      }
      if (primaryRes?.state === "offline") {
        const liveAlt = sorted.find(
          (d) => d.id !== primary.id && results[d.id]?.state === "live"
        );
        if (liveAlt) {
          startConnectCountdown(liveAlt, t("hub.switchedToLive"), 1600);
        } else {
          setNotice(t("hub.allOfflineNotice"));
        }
        return;
      }
      if (primaryRes?.state === "lan-http") {
        startConnectCountdown(primary, t("hub.connectingTo"), 1600);
      }
    };
    void run();
    return () => {
      cancelPendingConnect();
      stopCamera();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // PWA install & fullscreen listeners
  useEffect(() => {
    const win = window as Window & {
      __zqDeferredInstallPrompt?: BeforeInstallPromptEvent | null;
    };
    const syncSavedPrompt = () => {
      if (win.__zqDeferredInstallPrompt) {
        setDeferredInstall(win.__zqDeferredInstallPrompt);
      }
    };
    syncSavedPrompt();
    const onPrompt = (e: Event) => {
      e.preventDefault();
      win.__zqDeferredInstallPrompt = e as BeforeInstallPromptEvent;
      setDeferredInstall(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      win.__zqDeferredInstallPrompt = null;
      setDeferredInstall(null);
      setInstallGuideKind(null);
      showToastMsg(t("hub.installDone"));
    };
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    const onNet = () => setOnline(navigator.onLine);
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("zq:pwa-install-available", syncSavedPrompt);
    window.addEventListener("appinstalled", onInstalled);
    document.addEventListener("fullscreenchange", onFs);
    window.addEventListener("online", onNet);
    window.addEventListener("offline", onNet);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("zq:pwa-install-available", syncSavedPrompt);
      window.removeEventListener("appinstalled", onInstalled);
      document.removeEventListener("fullscreenchange", onFs);
      window.removeEventListener("online", onNet);
      window.removeEventListener("offline", onNet);
    };
  }, [showToastMsg, t]);

  const handleQrDecoded = useCallback(
    (rawText: string) => {
      const parsed = parseScannedOrInput(rawText);
      if (!parsed) {
        showToastMsg(t("hub.qrNotFound"));
        return;
      }
      stopCamera();
      const dev = upsertDevice(parsed);
      if (!dev) {
        showToastMsg(t("hub.invalidUrl"));
        return;
      }
      setModalOpen(false);
      showToastMsg(t("hub.qrScanned"));
      void pingOne(dev);
      startConnectCountdown(dev, t("hub.savedConnecting"), 1100);
    },
    [pingOne, showToastMsg, startConnectCountdown, stopCamera, t, upsertDevice]
  );

  // Camera QR scanner lifecycle
  useEffect(() => {
    if (!modalOpen || modalTab !== "scan") {
      stopCamera();
      return;
    }
    let cancelled = false;
    const startCam = async () => {
      setCamStatus(t("hub.cameraStarting"));
      if (!navigator.mediaDevices?.getUserMedia) {
        setCamStatus(t("hub.cameraDenied"));
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: camFacing } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((tr) => tr.stop());
          return;
        }
        streamRef.current = stream;
        const vid = videoRef.current;
        if (vid) {
          vid.srcObject = stream;
          await vid.play();
        }
        setCamStatus(t("hub.cameraActive"));

        let jsqrFn: ((data: Uint8ClampedArray, w: number, h: number, opts?: { inversionAttempts?: "dontInvert" | "onlyInvert" | "attemptBoth" | "invertFirst" }) => { data: string } | null) | null = null;
        const BarcodeDetectorCtor = (
          window as unknown as {
            BarcodeDetector?: new (opts: { formats: string[] }) => {
              detect: (src: CanvasImageSource) => Promise<Array<{ rawValue?: string }>>;
            };
          }
        ).BarcodeDetector;
        const detector = BarcodeDetectorCtor
          ? new BarcodeDetectorCtor({ formats: ["qr_code"] })
          : null;
        if (!detector) {
          const mod = await import("jsqr");
          jsqrFn = mod.default;
        }

        const tick = async () => {
          if (cancelled || !streamRef.current) return;
          const v = videoRef.current;
          if (v && v.readyState >= 2 && v.videoWidth > 0) {
            try {
              if (detector) {
                const codes = await detector.detect(v);
                if (codes[0]?.rawValue) {
                  handleQrDecoded(codes[0].rawValue);
                  return;
                }
              } else if (jsqrFn && canvasRef.current) {
                const c = canvasRef.current;
                const w = Math.min(v.videoWidth, 640);
                const h = Math.round((v.videoHeight / v.videoWidth) * w);
                c.width = w;
                c.height = h;
                const ctx = c.getContext("2d", { willReadFrequently: true });
                if (ctx) {
                  ctx.drawImage(v, 0, 0, w, h);
                  const imgData = ctx.getImageData(0, 0, w, h);
                  const code = jsqrFn(imgData.data, w, h, { inversionAttempts: "dontInvert" });
                  if (code?.data) {
                    handleQrDecoded(code.data);
                    return;
                  }
                }
              }
            } catch {
              // ignore transient frame errors
            }
          }
          scanTimerRef.current = window.setTimeout(() => void tick(), 180);
        };
        void tick();
      } catch {
        setCamStatus(t("hub.cameraDenied"));
      }
    };
    void startCam();
    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [camFacing, handleQrDecoded, modalOpen, modalTab, stopCamera, t]);

  const handleScanImageFile = async (file: File) => {
    const objUrl = URL.createObjectURL(file);
    try {
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("image load failed"));
        img.src = objUrl;
      });
      const c = canvasRef.current;
      if (!c) return;
      const scale = Math.min(1, 1200 / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, w, h);
      const mod = await import("jsqr");
      const imgData = ctx.getImageData(0, 0, w, h);
      const code = mod.default(imgData.data, w, h, { inversionAttempts: "attemptBoth" });
      if (code?.data) {
        handleQrDecoded(code.data);
      } else {
        showToastMsg(t("hub.qrNotFound"));
      }
    } catch {
      showToastMsg(t("hub.qrNotFound"));
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  };

  const openAddModal = (tab: "scan" | "manual", dev?: SavedHubDevice) => {
    cancelPendingConnect();
    setTestPing({ kind: "idle", text: "" });
    setShowToken(false);
    if (dev) {
      setEditingId(dev.id);
      setFieldName(dev.name);
      setFieldUrl(dev.url);
      setFieldToken(dev.token);
      setModalTab("manual");
    } else {
      setEditingId(null);
      setFieldName("");
      setFieldUrl("");
      setFieldToken("");
      setModalTab(tab);
    }
    setModalOpen(true);
  };

  const handleManualSave = (connectAfter: boolean) => {
    const parsed = parseScannedOrInput(fieldUrl);
    if (!parsed) {
      showToastMsg(t("hub.invalidUrl"));
      return;
    }
    const dev = upsertDevice({
      id: editingId || undefined,
      name: fieldName.trim() || parsed.name,
      url: parsed.url,
      token: fieldToken.trim() || parsed.token,
    });
    if (!dev) {
      showToastMsg(t("hub.invalidUrl"));
      return;
    }
    setModalOpen(false);
    showToastMsg(t("hub.deviceSaved"));
    if (connectAfter) {
      connectDeviceNow(dev);
    } else {
      void pingOne(dev);
    }
  };

  const handleTestManualPing = async () => {
    const parsed = parseScannedOrInput(fieldUrl);
    if (!parsed) {
      setTestPing({ kind: "err", text: t("hub.invalidUrl") });
      return;
    }
    setTestPing({ kind: "checking", text: t("hub.testChecking") });
    const res = await pingServerUrl(parsed.url);
    if (res.state === "live") {
      setTestPing({
        kind: "ok",
        text: `${t("hub.testLive")}${res.version ? ` v${res.version}` : ""}${res.hostname ? ` (${res.hostname})` : ""} · ${res.ms} ms`,
      });
      if (res.hostname && !fieldName.trim()) {
        setFieldName(res.hostname);
      }
    } else if (res.state === "lan-http") {
      setTestPing({ kind: "info", text: t("hub.testLanHttp") });
    } else {
      setTestPing({ kind: "err", text: t("hub.testOffline") });
    }
  };

  const handleToggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (document.documentElement?.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      } else if (isIosSafari()) {
        setInstallGuideKind("ios");
      }
    } catch {
      if (isIosSafari()) setInstallGuideKind("ios");
      else if (isAndroidDevice()) setInstallGuideKind("android");
    }
  };

  const handleInstallClick = async () => {
    const win = window as Window & {
      __zqDeferredInstallPrompt?: BeforeInstallPromptEvent | null;
    };
    const promptEv = deferredInstall || win.__zqDeferredInstallPrompt || null;
    if (promptEv) {
      await promptEv.prompt();
      const choice = await promptEv.userChoice;
      if (choice.outcome === "accepted") {
        showToastMsg(t("hub.installDone"));
      }
      win.__zqDeferredInstallPrompt = null;
      setDeferredInstall(null);
    } else if (isIosSafari()) {
      setInstallGuideKind("ios");
    } else if (isAndroidDevice()) {
      setInstallGuideKind("android");
    }
  };

  const sortedDevices = useMemo(() => {
    return [...devices].sort((a, b) => {
      if (Boolean(b.isDefault) !== Boolean(a.isDefault)) return b.isDefault ? 1 : -1;
      return (b.lastConnectedAt || b.updatedAt || 0) - (a.lastConnectedAt || a.updatedAt || 0);
    });
  }, [devices]);

  const showInstallBtn =
    !isStandaloneMode() && (Boolean(deferredInstall) || isIosSafari() || isAndroidDevice());
  const canFullscreen =
    !isStandaloneMode() &&
    typeof document !== "undefined" &&
    (Boolean(document.documentElement?.requestFullscreen) || isIosSafari());

  const handleCycleTheme = () => {
    const next: ThemeMode = theme === "auto" ? "dark" : theme === "dark" ? "light" : "auto";
    setTheme(next);
  };

  useEffect(() => {
    const id = window.setInterval(() => setClockTick(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const formatRelTime = (ts: number) => {
    if (!ts) return t("hub.neverConnected");
    const diff = Math.max(0, Math.floor((clockTick - ts) / 1000));
    if (diff < 60) return t("hub.justNow");
    if (diff < 3600) return `${Math.floor(diff / 60)}${t("hub.minsAgo")}`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}${t("hub.hoursAgo")}`;
    return `${Math.floor(diff / 86400)}${t("hub.daysAgo")}`;
  };

  return (
    <div className="min-h-full w-full bg-zinc-950 text-zinc-100 flex flex-col">
      {/* Sticky TopBar */}
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur px-3 sm:px-5 pt-[max(0.65rem,env(safe-area-inset-top))] pb-2.5">
        <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            {onCancel && (
              <button
                type="button"
                onClick={onCancel}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                aria-label={t("common.close")}
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
            )}
            <img
              src={logoImg}
              alt="ZeroQuota"
              className="h-8 w-8 sm:h-9 sm:w-9 shrink-0 rounded-xl object-cover"
            />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <h1 className="truncate text-sm sm:text-base font-bold tracking-tight text-zinc-100">
                  ZeroQuota Connect
                </h1>
                <span className="hidden xs:inline-flex rounded-full border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-400 shrink-0">
                  PWA
                </span>
              </div>
              <p className="hidden sm:block truncate text-xs text-zinc-400">
                {t("hub.subtitle")}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {showInstallBtn && (
              <button
                type="button"
                onClick={() => void handleInstallClick()}
                className="flex h-9 items-center gap-1.5 rounded-xl bg-emerald-500 px-2.5 sm:px-3 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">{t("hub.installApp")}</span>
              </button>
            )}
            {canFullscreen && (
              <button
                type="button"
                onClick={() => void handleToggleFullscreen()}
                title={isFullscreen ? t("topbar.exitFullscreen") : t("topbar.fullscreen")}
                aria-label={isFullscreen ? t("topbar.exitFullscreen") : t("topbar.fullscreen")}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                {isFullscreen ? (
                  <Minimize2 className="h-4 w-4 text-emerald-400" />
                ) : (
                  <Maximize2 className="h-4 w-4" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={toggleLang}
              className="flex h-9 items-center justify-center gap-1 rounded-xl border border-zinc-800 bg-zinc-900 px-2.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              <Globe className="h-3.5 w-3.5 hidden sm:inline" />
              {lang.toUpperCase()}
            </button>
            <button
              type="button"
              onClick={handleCycleTheme}
              aria-label={t("hub.themeToggle")}
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              {theme === "auto" ? (
                <Monitor className="h-4 w-4 text-emerald-400" />
              ) : theme === "light" ? (
                <Sun className="h-4 w-4 text-amber-400" />
              ) : (
                <Moon className="h-4 w-4 text-sky-400" />
              )}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-3.5 sm:gap-4 px-3 sm:px-5 py-4 sm:py-5 pb-[max(2rem,env(safe-area-inset-bottom))]">
        {/* Auto-connect countdown banner */}
        {pendingConnect && (
          <section className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 sm:p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-emerald-400" />
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-zinc-100 truncate">
                    {pendingConnect.title} {pendingConnect.device.name}...
                  </div>
                  <div className="font-mono text-xs text-zinc-400 truncate">
                    {pendingConnect.device.url}
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-2 sm:flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={cancelPendingConnect}
                  className="rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                >
                  {t("hub.stayOnHub")}
                </button>
                <button
                  type="button"
                  onClick={() => connectDeviceNow(pendingConnect.device)}
                  className="rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                >
                  {t("hub.connectNow")}
                </button>
              </div>
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full bg-emerald-500/20">
              <div
                className="h-full bg-emerald-400 transition-all duration-75"
                style={{ width: `${pendingConnect.progress}%` }}
              />
            </div>
          </section>
        )}

        {/* Notice banner */}
        {notice && (
          <section className="flex items-start justify-between gap-3 rounded-2xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs sm:text-sm text-amber-200">
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice("")}
              className="rounded-lg p-1 text-amber-300 hover:bg-amber-500/20 cursor-pointer shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          </section>
        )}

        {/* Quick Actions Card */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 w-full sm:w-auto">
            <button
              type="button"
              onClick={() => openAddModal("scan")}
              className="col-span-2 sm:col-span-1 flex h-10 sm:h-9 items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 text-xs sm:text-sm font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
            >
              <QrCode className="h-4 w-4 shrink-0" />
              {t("hub.scanQr")}
            </button>
            <button
              type="button"
              onClick={() => openAddModal("manual")}
              className="flex h-10 sm:h-9 items-center justify-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 text-xs sm:text-sm font-medium text-zinc-100 hover:bg-zinc-800 cursor-pointer"
            >
              <Plus className="h-4 w-4 shrink-0" />
              {t("hub.addUrl")}
            </button>
            <button
              type="button"
              onClick={() => void pingAll()}
              className="flex h-10 sm:h-9 items-center justify-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-950/60 px-3.5 text-xs sm:text-sm font-medium text-zinc-300 hover:bg-zinc-800 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5 shrink-0" />
              {t("hub.pingAll")}
            </button>
          </div>

          <label className="flex items-center justify-between sm:justify-end gap-2.5 border-t border-zinc-800/80 pt-2.5 sm:border-t-0 sm:pt-0 cursor-pointer select-none">
            <span className="text-xs font-medium text-zinc-300">{t("hub.autoConnect")}</span>
            <button
              type="button"
              role="switch"
              aria-checked={autoConnect}
              onClick={() => {
                const next = !autoConnect;
                setAutoConnect(next);
                try {
                  localStorage.setItem(STORAGE_AUTOCONNECT, next ? "1" : "0");
                } catch {
                  // ignore
                }
              }}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                autoConnect ? "bg-emerald-500" : "bg-zinc-700"
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  autoConnect ? "translate-x-6" : "translate-x-1"
                }`}
              />
            </button>
          </label>
        </section>

        {/* Saved Devices Header */}
        <div className="flex items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-bold text-zinc-100">{t("hub.savedDevices")}</h2>
            <span className="rounded-full border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] font-semibold text-zinc-400">
              {devices.length}
            </span>
          </div>
          {!online && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-amber-300">
              <WifiOff className="h-3 w-3" />
              {t("hub.browserOffline")}
            </span>
          )}
        </div>

        {/* Device Grid */}
        {sortedDevices.length === 0 ? (
          <section className="flex flex-col items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900/40 px-5 py-10 text-center gap-3">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-500/35 bg-emerald-500/10 text-emerald-400">
              <Router className="h-6 w-6" />
            </div>
            <h3 className="text-base font-bold text-zinc-100">{t("hub.emptyTitle")}</h3>
            <p className="max-w-md text-xs sm:text-sm text-zinc-400 leading-relaxed">
              {t("hub.emptyDesc")}
            </p>
            <div className="mt-2 flex flex-col sm:flex-row w-full sm:w-auto gap-2">
              <button
                type="button"
                onClick={() => openAddModal("scan")}
                className="flex h-10 items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
              >
                <QrCode className="h-4 w-4" />
                {t("hub.scanQr")}
              </button>
              <button
                type="button"
                onClick={() => openAddModal("manual")}
                className="flex h-10 items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-5 text-sm font-medium text-zinc-100 hover:bg-zinc-800 cursor-pointer"
              >
                <Plus className="h-4 w-4" />
                {t("hub.addUrl")}
              </button>
            </div>
          </section>
        ) : (
          <section className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {sortedDevices.map((dev) => {
              const ps: PingState = pingMap[dev.id] || {
                state: isLanHttpBlockedFromHttps(dev.url) ? "lan-http" : "idle",
                ms: null,
              };
              const isCurrent =
                Boolean(activeServerUrl) &&
                activeServerUrl?.toLowerCase() === dev.url.toLowerCase();
              const isHttpsStandalone = !isLanHttpBlockedFromHttps(dev.url);

              return (
                <article
                  key={dev.id}
                  className={`flex flex-col gap-3 rounded-2xl border p-4 min-w-0 ${
                    isCurrent || dev.isDefault
                      ? "border-emerald-500/40 bg-zinc-900/70"
                      : "border-zinc-800 bg-zinc-900/40"
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-bold text-zinc-100 break-words">
                          {dev.name}
                        </span>
                        {dev.version && (
                          <span className="rounded-full border border-zinc-700 bg-zinc-950 px-2 py-0.5 text-[10px] font-medium text-zinc-400">
                            v{dev.version}
                          </span>
                        )}
                        {isCurrent && (
                          <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                            {t("hub.connected")}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 font-mono text-xs text-zinc-400 break-all">
                        {dev.url}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
                        <span
                          className={`inline-flex items-center gap-1 ${
                            dev.token ? "text-emerald-400" : "text-zinc-500"
                          }`}
                        >
                          <ShieldCheck className="h-3 w-3" />
                          {dev.token ? t("hub.tokenSaved") : t("hub.noToken")}
                        </span>
                        <span>·</span>
                        <span>
                          {t("hub.lastConnected")}: {formatRelTime(dev.lastConnectedAt)}
                        </span>
                      </div>
                    </div>

                    {ps.state === "checking" ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-[11px] font-semibold text-zinc-300 shrink-0">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        {t("hub.statusChecking")}
                      </span>
                    ) : ps.state === "live" ? (
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-bold shrink-0 ${
                          ps.ms > 250
                            ? "border-amber-500/35 bg-amber-500/15 text-amber-300"
                            : "border-emerald-500/35 bg-emerald-500/15 text-emerald-300"
                        }`}
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-current" />
                        {t("hub.statusLive")} · {ps.ms} ms
                      </span>
                    ) : ps.state === "offline" ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-[11px] font-bold text-rose-300 shrink-0">
                        <span className="h-1.5 w-1.5 rounded-full bg-current" />
                        {t("hub.statusOffline")}
                      </span>
                    ) : ps.state === "lan-http" ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/35 bg-sky-500/15 px-2.5 py-1 text-[11px] font-bold text-sky-300 shrink-0">
                        <span className="h-1.5 w-1.5 rounded-full bg-current" />
                        LAN HTTP
                      </span>
                    ) : null}
                  </div>

                  {!isHttpsStandalone && (
                    <p className="text-[11px] leading-relaxed text-zinc-500">
                      {t("hub.lanHttpNote")}
                    </p>
                  )}

                  {ps.state === "live" &&
                    clientsMap[dev.id] &&
                    clientsMap[dev.id].clients.length > 0 && (() => {
                      const snap = clientsMap[dev.id];
                      const preview = snap.clients.slice(0, 4);
                      return (
                        <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-3 py-2.5 space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-zinc-300">
                            <span>
                              {snap.activeCount > 0
                                ? t("webClients.hubHeader", { count: snap.activeCount })
                                : t("webClients.hubRecentHeader", {
                                    count: snap.clients.length,
                                  })}
                            </span>
                            <span
                              className={`h-2 w-2 rounded-full ${
                                snap.activeCount > 0 ? "bg-emerald-400" : "bg-zinc-500"
                              }`}
                            />
                          </div>
                          <div className="space-y-1">
                            {preview.map((c) => {
                              const DevIcon =
                                c.deviceType === "mobile"
                                  ? Smartphone
                                  : c.deviceType === "tablet"
                                    ? Tablet
                                    : Monitor;
                              return (
                                <div
                                  key={c.id}
                                  className="flex items-center justify-between gap-2 text-[11px] text-zinc-400"
                                >
                                  <span className="flex items-center gap-1.5 min-w-0">
                                    <DevIcon className="h-3 w-3 shrink-0 text-zinc-500" />
                                    <span
                                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                        c.connected ? "bg-emerald-400" : "bg-zinc-600"
                                      }`}
                                    />
                                    <span className="truncate text-zinc-200">
                                      {c.deviceName}
                                    </span>
                                  </span>
                                  <span className="shrink-0 tabular-nums text-[10px] text-zinc-500">
                                    {formatRelTime(c.lastSeenAt)}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}

                  <div className="mt-auto flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-t border-zinc-800/80 pt-3">
                    <div className="grid grid-cols-3 sm:flex items-center gap-1.5 w-full sm:w-auto">
                      <button
                        type="button"
                        onClick={() => connectDeviceNow(dev)}
                        className="col-span-2 sm:col-span-1 flex h-9 items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                      >
                        <Check className="h-3.5 w-3.5" />
                        {t("hub.connect")}
                      </button>
                      <button
                        type="button"
                        onClick={() => void pingOne(dev)}
                        className="flex h-9 items-center justify-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-950 px-3 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>{t("hub.ping")}</span>
                      </button>
                    </div>

                    <div className="grid grid-cols-3 sm:flex items-center gap-1.5 w-full sm:w-auto">
                      <button
                        type="button"
                        onClick={() => {
                          const next = devicesRef.current.map((d) => ({
                            ...d,
                            isDefault: d.id === dev.id,
                          }));
                          persistSavedDevices(next);
                          setDevices(next);
                        }}
                        className={`flex h-8 items-center justify-center gap-1 rounded-xl border px-2 text-[11px] font-medium cursor-pointer ${
                          dev.isDefault
                            ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                            : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        <Star className="h-3 w-3 shrink-0" />
                        <span className="truncate">
                          {dev.isDefault ? t("hub.defaultBadge") : t("hub.setDefault")}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openAddModal("manual", dev)}
                        className="flex h-8 items-center justify-center gap-1 rounded-xl border border-zinc-800 bg-zinc-950/60 px-2 text-[11px] font-medium text-zinc-300 hover:bg-zinc-800 cursor-pointer"
                      >
                        <Pencil className="h-3 w-3 shrink-0" />
                        <span>{t("hub.edit")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (!window.confirm(t("hub.confirmRemove"))) return;
                          const next = devicesRef.current.filter((d) => d.id !== dev.id);
                          if (next.length && !next.some((d) => d.isDefault)) {
                            next[0].isDefault = true;
                          }
                          persistSavedDevices(next);
                          setDevices(next);
                          showToastMsg(t("hub.deviceRemoved"));
                        }}
                        className="flex h-8 items-center justify-center gap-1 rounded-xl border border-rose-500/30 bg-rose-500/10 px-2 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                      >
                        <Trash2 className="h-3 w-3 shrink-0" />
                        <span>{t("hub.remove")}</span>
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </section>
        )}

        <footer className="mt-auto flex flex-col sm:flex-row items-center justify-between gap-2 border-t border-zinc-800/80 pt-4 text-center sm:text-left text-xs text-zinc-500">
          <p>{t("hub.privacyNote")}</p>
          <a
            href="https://github.com/KhanhNguyen9872/zeroquota"
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold text-emerald-400 hover:text-emerald-300 shrink-0"
          >
            GitHub · ZeroQuota
          </a>
        </footer>
      </main>

      {/* Add / Edit / QR Scan Modal (Bottom Sheet on mobile, centered card on sm+) */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm sm:p-4"
          onClick={() => setModalOpen(false)}
        >
          <div
            className="w-full sm:max-w-lg max-h-[92dvh] overflow-y-auto rounded-t-3xl sm:rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl pb-[env(safe-area-inset-bottom)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-zinc-800 bg-zinc-950 px-4 py-3.5">
              <h2 className="text-sm font-bold text-zinc-100">
                {editingId ? t("hub.editDevice") : t("hub.addDevice")}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {!editingId && (
              <div className="grid grid-cols-2 gap-2 px-4 pt-3">
                <button
                  type="button"
                  onClick={() => setModalTab("scan")}
                  className={`flex h-9 items-center justify-center gap-1.5 rounded-xl border text-xs font-semibold cursor-pointer ${
                    modalTab === "scan"
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400"
                  }`}
                >
                  <Camera className="h-3.5 w-3.5" />
                  {t("hub.tabScan")}
                </button>
                <button
                  type="button"
                  onClick={() => setModalTab("manual")}
                  className={`flex h-9 items-center justify-center gap-1.5 rounded-xl border text-xs font-semibold cursor-pointer ${
                    modalTab === "manual"
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400"
                  }`}
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t("hub.tabManual")}
                </button>
              </div>
            )}

            {modalTab === "scan" ? (
              <div className="p-4 space-y-3">
                <div className="relative aspect-square sm:aspect-[4/3] max-h-[42dvh] w-full overflow-hidden rounded-2xl border border-zinc-800 bg-black">
                  <video ref={videoRef} playsInline muted className="h-full w-full object-cover" />
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <span className="w-[56%] max-w-[210px] aspect-square rounded-2xl border-2 border-emerald-400 shadow-[0_0_0_9999px_rgba(0,0,0,0.38)]" />
                  </div>
                  <div className="absolute inset-x-3 bottom-3 rounded-xl bg-zinc-950/85 px-3 py-1.5 text-center text-xs text-zinc-200">
                    {camStatus || t("hub.cameraStarting")}
                  </div>
                </div>
                <canvas ref={canvasRef} className="hidden" />
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setCamFacing((f) => (f === "environment" ? "user" : "environment"))
                    }
                    className="flex h-10 items-center justify-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                  >
                    <Camera className="h-3.5 w-3.5" />
                    {t("hub.flipCamera")}
                  </button>
                  <label className="flex h-10 items-center justify-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 text-xs font-medium text-zinc-100 hover:bg-zinc-800 cursor-pointer">
                    <ImageIcon className="h-3.5 w-3.5 text-emerald-400" />
                    <span>{t("hub.scanFromImage")}</span>
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = "";
                        if (f) void handleScanImageFile(f);
                      }}
                    />
                  </label>
                </div>
                <p className="text-[11px] text-zinc-500">{t("hub.scanHint")}</p>
              </div>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleManualSave(false);
                }}
                className="p-4 space-y-3.5"
              >
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-zinc-300">{t("hub.deviceName")}</label>
                  <input
                    type="text"
                    value={fieldName}
                    onChange={(e) => setFieldName(e.target.value)}
                    placeholder={t("hub.deviceNamePlaceholder")}
                    className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2.5 text-base sm:text-sm text-zinc-100 outline-none focus:border-emerald-500/60"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-zinc-300">{t("hub.serverUrl")}</label>
                  <input
                    type="text"
                    required
                    spellCheck={false}
                    value={fieldUrl}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (/[?#&](token|url)=/i.test(val)) {
                        const parsed = parseScannedOrInput(val);
                        if (parsed) {
                          setFieldUrl(parsed.url);
                          if (parsed.token) setFieldToken(parsed.token);
                          if (parsed.name && !fieldName.trim()) setFieldName(parsed.name);
                          return;
                        }
                      }
                      setFieldUrl(val);
                    }}
                    placeholder={t("hub.serverUrlPlaceholder")}
                    className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2.5 font-mono text-base sm:text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                  />
                  <p className="text-[11px] text-zinc-500">{t("hub.urlHint")}</p>
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-zinc-300">
                    {t("hub.accessToken")}
                  </label>
                  <div className="relative">
                    <input
                      type={showToken ? "text" : "password"}
                      spellCheck={false}
                      value={fieldToken}
                      onChange={(e) => setFieldToken(e.target.value)}
                      placeholder={t("hub.tokenPlaceholder")}
                      className="w-full rounded-xl border border-zinc-800 bg-zinc-900 py-2.5 pl-3 pr-10 font-mono text-base sm:text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                    />
                    <button
                      type="button"
                      onClick={() => setShowToken((v) => !v)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                    >
                      {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>

                {testPing.kind !== "idle" && (
                  <div
                    className={`rounded-xl border px-3 py-2 text-xs ${
                      testPing.kind === "ok"
                        ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                        : testPing.kind === "info"
                          ? "border-sky-500/35 bg-sky-500/10 text-sky-300"
                          : testPing.kind === "err"
                            ? "border-rose-500/35 bg-rose-500/10 text-rose-300"
                            : "border-zinc-700 bg-zinc-900 text-zinc-300"
                    }`}
                  >
                    {testPing.text}
                  </div>
                )}

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleTestManualPing()}
                    className="h-10 sm:h-9 rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                  >
                    {t("hub.testPing")}
                  </button>
                  <div className="grid grid-cols-2 sm:flex gap-2">
                    <button
                      type="submit"
                      className="h-10 sm:h-9 rounded-xl border border-zinc-700 bg-zinc-900 px-4 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                    >
                      {t("hub.save")}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleManualSave(true)}
                      className="h-10 sm:h-9 rounded-xl bg-emerald-500 px-4 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                    >
                      {t("hub.saveConnect")}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* iOS / Android Manual Install Guide Modal */}
      {installGuideKind && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm sm:p-4"
          onClick={() => setInstallGuideKind(null)}
        >
          <div
            className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-3 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-zinc-100">
                {installGuideKind === "android" ? t("hub.androidTitle") : t("hub.iosTitle")}
              </h2>
              <button
                type="button"
                onClick={() => setInstallGuideKind(null)}
                className="rounded-lg p-1 text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <ol className="list-decimal pl-5 space-y-2 text-xs sm:text-sm text-zinc-300 leading-relaxed">
              {installGuideKind === "android" ? (
                <>
                  <li>{t("hub.androidStep1")}</li>
                  <li>{t("hub.androidStep2")}</li>
                  <li>{t("hub.androidStep3")}</li>
                </>
              ) : (
                <>
                  <li>{t("hub.iosStep1")}</li>
                  <li>{t("hub.iosStep2")}</li>
                  <li>{t("hub.iosStep3")}</li>
                </>
              )}
            </ol>
            <p className="text-xs text-zinc-500">
              {installGuideKind === "android" ? t("hub.androidHint") : t("hub.iosHint")}
            </p>
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed bottom-[max(1.25rem,env(safe-area-inset-bottom))] left-1/2 z-50 -translate-x-1/2 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-semibold text-zinc-100 shadow-2xl">
          {toast}
        </div>
      )}
    </div>
  );
}
