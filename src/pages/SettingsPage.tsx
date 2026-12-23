import { useEffect, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bell,
  Bug,
  Check,
  Clock,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  Gauge,
  Globe,
  HardDrive,
  HelpCircle,
  Languages,
  Loader2,
  Lock,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  RotateCcw,
  Save,
  Settings,
  Shield,
  Smartphone,
  Sparkles,
  Sun,
  Tablet,
  Trash2,
  UploadCloud,
  Wrench,
} from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { buildBlankBugReportUrl } from "../lib/errorReporter";
import { formatBytes } from "../lib/format";
import { useI18n, type Language, type ThemeMode } from "../lib/i18n";
import { resolveTimezoneOptions } from "../lib/timezones";
import type {
  AppSettings,
  CacheStats,
  ToolsStatus,
  TunnelStatus,
  UpdateCheckState,
  UpdateInfo,
  VaultStatus,
  WebClientsSnapshot,
} from "../lib/types";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { InlineErrorAlert } from "../components/ErrorBanner";
import { SettingsPageSkeleton } from "../components/PageSkeletons";
import { QrCodeSvg } from "../components/QrCodeSvg";

type SettingsTabId = "general" | "transfers" | "web" | "storage" | "security" | "about";

const MIN_VAULT_PASSWORD_LEN = 8;

interface SettingsPageProps {
  isActive?: boolean;
  settings: AppSettings | null;
  onSaved: (s: AppSettings) => void;
  updateInfo?: UpdateInfo | null;
  updateCheckState?: UpdateCheckState;
  onOpenUpdate?: () => void;
  onCheckUpdates?: () => Promise<UpdateInfo | null>;
  onReinstall?: () => Promise<void>;
  onStartTour?: () => void;
  onOpenWizard?: () => void;
  vaultStatus?: VaultStatus | null;
  onVaultStatusChange?: (status: VaultStatus) => void;
  onRequestLockVault?: () => void;
}

function ToggleRow({
  label,
  hint,
  icon,
  checked,
  disabled,
  indent,
  action,
  onChange,
}: {
  label: string;
  hint?: string;
  icon?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  indent?: boolean;
  action?: ReactNode;
  onChange: (val: boolean) => void;
}) {
  return (
    <div
      className={`flex items-center justify-between gap-3 py-2.5 ${
        indent ? "pl-5 sm:pl-6" : ""
      } ${disabled ? "opacity-45" : ""}`}
    >
      <div className="min-w-0">
        <div className="flex items-center gap-1.5 text-sm font-medium text-zinc-100">
          {icon}
          <span className="truncate sm:whitespace-normal">{label}</span>
        </div>
        {hint && <div className="mt-0.5 text-[11px] leading-relaxed text-zinc-500">{hint}</div>}
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {action}
        <button
          type="button"
          disabled={disabled}
          onClick={() => onChange(!checked)}
          className={`relative h-6 w-11 shrink-0 rounded-full transition-colors cursor-pointer disabled:cursor-not-allowed ${
            checked ? "bg-emerald-500" : "bg-zinc-700"
          }`}
          aria-pressed={checked}
        >
          <span
            className={`block h-5 w-5 rounded-full bg-white shadow transition-transform ${
              checked ? "translate-x-[22px]" : "translate-x-[2px]"
            }`}
          />
        </button>
      </div>
    </div>
  );
}

function SectionCard({
  id,
  icon,
  title,
  description,
  right,
  highlight,
  danger,
  children,
}: {
  id?: string;
  icon?: ReactNode;
  title: string;
  description?: string;
  right?: ReactNode;
  highlight?: boolean;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      className={`rounded-2xl border p-4 sm:p-5 space-y-4 transition-all duration-300 ${
        highlight
          ? "border-amber-400/70 bg-amber-500/5 ring-2 ring-amber-400/50"
          : danger
            ? "border-rose-500/25 bg-zinc-950"
            : "border-zinc-800 bg-zinc-950"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-zinc-800/75">
        <div className="flex items-start gap-2.5 min-w-0">
          {icon && <div className="mt-0.5 shrink-0">{icon}</div>}
          <div className="min-w-0">
            <h3 className="text-sm sm:text-[15px] font-semibold text-zinc-100">{title}</h3>
            {description && (
              <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{description}</p>
            )}
          </div>
        </div>
        {right && <div className="shrink-0">{right}</div>}
      </div>
      {children}
    </section>
  );
}

export function SettingsPage({
  isActive = true,
  settings,
  onSaved,
  updateInfo,
  updateCheckState,
  onOpenUpdate,
  onCheckUpdates,
  onReinstall,
  onStartTour,
  onOpenWizard,
  vaultStatus: vaultStatusProp,
  onVaultStatusChange,
  onRequestLockVault,
}: SettingsPageProps) {
  const { lang, setLang, theme, setTheme, t } = useI18n();
  const isDesktop = isTauri();
  const [activeTab, setActiveTab] = useState<SettingsTabId>("general");
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [reinstalling, setReinstalling] = useState(false);
  const [selectedLanIp, setSelectedLanIp] = useState("");
  const [qrViaHub, setQrViaHub] = useState(true);
  const [qrPreferHttps, setQrPreferHttps] = useState(true);
  const [qrUrlCopied, setQrUrlCopied] = useState(false);
  const [tunnelStatus, setTunnelStatus] = useState<TunnelStatus | null>(null);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [tunnelErr, setTunnelErr] = useState("");
  const [tunnelCopied, setTunnelCopied] = useState(false);
  const [webClients, setWebClients] = useState<WebClientsSnapshot | null>(null);
  const [webClientsBusy, setWebClientsBusy] = useState(false);
  const [clientsNowMs, setClientsNowMs] = useState(() => Date.now());
  const [updateMsg, setUpdateMsg] = useState("");
  const [tokenCopied, setTokenCopied] = useState(false);
  const [form, setForm] = useState<AppSettings | null>(settings);
  const [dirty, setDirty] = useState(false);
  const [tools, setTools] = useState<ToolsStatus | null>(null);
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const [cacheMsg, setCacheMsg] = useState("");
  const [cacheError, setCacheError] = useState("");
  const [cachePathInput, setCachePathInput] = useState("");
  const [migrateCache, setMigrateCache] = useState(true);
  const [changingCacheDir, setChangingCacheDir] = useState(false);
  const [clearingTarget, setClearingTarget] = useState<string | null>(null);
  const clearingCache = clearingTarget !== null;
  const [bandwidthHighlighted, setBandwidthHighlighted] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [clearScopeConfirm, setClearScopeConfirm] = useState<{
    scope: "all" | "thumbs" | "media" | "metadata";
    accountEmail?: string;
    accountLabel?: string;
  } | null>(null);
  const [savedMsg, setSavedMsg] = useState("");
  const [saveErr, setSaveErr] = useState("");
  const [dlUnit, setDlUnit] = useState<"mb" | "kb">("mb");
  const [ulUnit, setUlUnit] = useState<"mb" | "kb">("mb");
  const [dlDraft, setDlDraft] = useState<string | null>(null);
  const [ulDraft, setUlDraft] = useState<string | null>(null);
  const [confirmDeleteHost, setConfirmDeleteHost] = useState(false);
  const [confirmAutoEmptyTrash, setConfirmAutoEmptyTrash] = useState(false);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(vaultStatusProp ?? null);
  const [vaultPw1, setVaultPw1] = useState("");
  const [vaultPw2, setVaultPw2] = useState("");
  const [vaultCurPw, setVaultCurPw] = useState("");
  const [showVaultPw, setShowVaultPw] = useState(false);
  const [vaultAction, setVaultAction] = useState<
    null | "enable" | "change" | "disable" | "lock" | "reset" | "enc_on" | "enc_off" | "policy"
  >(null);
  const vaultBusy = vaultAction !== null;
  const [vaultMsg, setVaultMsg] = useState("");
  const [vaultErr, setVaultErr] = useState("");
  const [confirmVaultReset, setConfirmVaultReset] = useState(false);
  const [confirmDisableEncryption, setConfirmDisableEncryption] = useState(false);
  const [policyMaxAttempts, setPolicyMaxAttempts] = useState<number>(10);
  const [policyCooldownEvery, setPolicyCooldownEvery] = useState<number>(3);
  const [policyCooldownSecs, setPolicyCooldownSecs] = useState<number>(60);
  const [policyWebUnlockDisabled, setPolicyWebUnlockDisabled] = useState<boolean>(false);

  useEffect(() => {
    if (!isDesktop && (activeTab === "web" || activeTab === "storage" || activeTab === "security")) {
      setActiveTab("general");
    }
  }, [isDesktop, activeTab]);

  useEffect(() => {
    if (!isDesktop) return;
    let active = true;
    bridge
      .getTunnelStatus()
      .then((st) => {
        if (active) setTunnelStatus(st);
      })
      .catch(() => {});
    let unsub: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "tunnel:status" && active) {
          const st = payload as TunnelStatus;
          if (st && typeof st.status === "string") {
            setTunnelStatus(st);
            if (st.error) setTunnelErr(st.error);
            else if (st.status === "running" || st.status === "stopped") {
              setTunnelErr("");
              bridge
                .getSettings()
                .then((refreshed) => {
                  if (!active) return;
                  onSaved(refreshed);
                  setForm((prev) =>
                    prev
                      ? {
                          ...prev,
                          webEnabled: refreshed.webEnabled,
                          webTunnelEnabled: refreshed.webTunnelEnabled,
                          webToken: prev.webToken || refreshed.webToken,
                        }
                      : refreshed
                  );
                })
                .catch(() => {});
            }
          }
        }
      })
      .then((fn) => {
        if (!active) fn();
        else unsub = fn;
      });
    return () => {
      active = false;
      if (unsub) unsub();
    };
  }, []);

  // Support deep-link focus (e.g. clicking Speed Limit pill in Sidebar jumps to Transfers -> Bandwidth)
  useEffect(() => {
    let timer: number | undefined;
    const focusBandwidth = () => {
      if (!isDesktop) {
        setActiveTab("transfers");
        return;
      }
      setActiveTab("transfers");
      window.requestAnimationFrame(() => {
        window.setTimeout(() => {
          const el = document.getElementById("settings-bandwidth");
          if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
          setBandwidthHighlighted(true);
          if (timer !== undefined) window.clearTimeout(timer);
          timer = window.setTimeout(() => setBandwidthHighlighted(false), 1800);
        }, 80);
      });
    };

    const consumePending = () => {
      if (!isActive) return;
      try {
        if (sessionStorage.getItem("zq_settings_focus") === "bandwidth") {
          sessionStorage.removeItem("zq_settings_focus");
          focusBandwidth();
        }
      } catch {
        // ignore
      }
    };

    consumePending();
    const onFocusEvent = (e: Event) => {
      if (!isActive) return;
      const detail = (e as CustomEvent<string>).detail;
      if (detail === "bandwidth") {
        try {
          sessionStorage.removeItem("zq_settings_focus");
        } catch {
          // ignore
        }
        focusBandwidth();
      }
    };
    window.addEventListener("zq:focus-settings-section", onFocusEvent);
    return () => {
      window.removeEventListener("zq:focus-settings-section", onFocusEvent);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [isActive]);

  useEffect(() => {
    if (vaultStatusProp) setVaultStatus(vaultStatusProp);
  }, [vaultStatusProp]);

  useEffect(() => {
    if (!isDesktop || !isActive || activeTab !== "web") return;
    let cancelled = false;
    const loadClients = async () => {
      try {
        const snap = await bridge.getWebClients();
        if (!cancelled) {
          setWebClients(snap);
          setClientsNowMs(Date.now());
        }
      } catch {
        // ignore transient errors while locked or offline
      }
    };
    void loadClients();
    let unsub: (() => void) | null = null;
    void bridge
      .subscribeEvents((kind) => {
        if (kind === "web:clients_updated") {
          void loadClients();
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unsub = fn;
      })
      .catch(() => {});
    const timer = window.setInterval(() => {
      setClientsNowMs(Date.now());
      void loadClients();
    }, 15_000);
    return () => {
      cancelled = true;
      if (unsub) unsub();
      window.clearInterval(timer);
    };
  }, [isActive, activeTab]);

  useEffect(() => {
    if (!isActive) return;
    bridge
      .getVaultStatus()
      .then((s) => {
        setVaultStatus(s);
        onVaultStatusChange?.(s);
      })
      .catch(() => {});
  }, [isActive]);

  const applyVaultUpdate = (s: VaultStatus, msg?: string) => {
    setVaultStatus(s);
    onVaultStatusChange?.(s);
    if (msg) setVaultMsg(msg);
  };

  const handleEnableVaultPw = async () => {
    setVaultMsg("");
    setVaultErr("");
    if (vaultPw1.length < MIN_VAULT_PASSWORD_LEN) {
      setVaultErr(t("vault.minLenError"));
      return;
    }
    if (vaultPw1 !== vaultPw2) {
      setVaultErr(t("vault.mismatchError"));
      return;
    }
    setVaultAction("enable");
    try {
      const next = await bridge.enableVaultPassword(vaultPw1);
      setVaultPw1("");
      setVaultPw2("");
      applyVaultUpdate(next, t("vault.enabledToast"));
    } catch (e) {
      setVaultErr(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultAction(null);
    }
  };

  const handleChangeVaultPw = async () => {
    setVaultMsg("");
    setVaultErr("");
    if (vaultPw1.length < MIN_VAULT_PASSWORD_LEN) {
      setVaultErr(t("vault.minLenError"));
      return;
    }
    if (vaultPw1 !== vaultPw2) {
      setVaultErr(t("vault.mismatchError"));
      return;
    }
    setVaultAction("change");
    try {
      const next = await bridge.changeVaultPassword(vaultCurPw, vaultPw1);
      setVaultCurPw("");
      setVaultPw1("");
      setVaultPw2("");
      applyVaultUpdate(next, t("vault.changedToast"));
    } catch (e) {
      setVaultErr(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultAction(null);
    }
  };

  const handleDisableVaultPw = async () => {
    setVaultMsg("");
    setVaultErr("");
    setVaultAction("disable");
    try {
      const next = await bridge.disableVaultPassword(vaultCurPw);
      setVaultCurPw("");
      setVaultPw1("");
      setVaultPw2("");
      applyVaultUpdate(next, t("vault.disabledToast"));
    } catch (e) {
      setVaultErr(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultAction(null);
    }
  };

  const handleLockVaultNow = async () => {
    if (onRequestLockVault) {
      onRequestLockVault();
      return;
    }
    setVaultErr("");
    setVaultAction("lock");
    try {
      const next = await bridge.lockVault();
      applyVaultUpdate(next);
    } catch (e) {
      setVaultErr(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultAction(null);
    }
  };

  const handleResetVault = async () => {
    setConfirmVaultReset(false);
    setVaultMsg("");
    setVaultErr("");
    setVaultAction("reset");
    try {
      const next = await bridge.resetVault();
      setVaultCurPw("");
      setVaultPw1("");
      setVaultPw2("");
      applyVaultUpdate(next, t("vault.resetToast"));
    } catch (e) {
      setVaultErr(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultAction(null);
    }
  };

  const handleEnableEncryption = async () => {
    setVaultMsg("");
    setVaultErr("");
    setVaultAction("enc_on");
    try {
      const next = await bridge.enableVaultEncryption();
      applyVaultUpdate(next, t("vault.encryptionEnabledToast"));
    } catch (e) {
      setVaultErr(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultAction(null);
    }
  };

  const handleDisableEncryption = async (password?: string) => {
    setConfirmDisableEncryption(false);
    setVaultMsg("");
    setVaultErr("");
    setVaultAction("enc_off");
    try {
      const next = await bridge.disableVaultEncryption(password);
      setVaultCurPw("");
      setVaultPw1("");
      setVaultPw2("");
      applyVaultUpdate(next, t("vault.encryptionDisabledToast"));
    } catch (e) {
      setVaultErr(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultAction(null);
    }
  };

  useEffect(() => {
    if (!vaultStatus) return;
    if (typeof vaultStatus.maxFailedAttempts === "number") {
      setPolicyMaxAttempts(vaultStatus.maxFailedAttempts);
    }
    if (typeof vaultStatus.cooldownAfterAttempts === "number") {
      setPolicyCooldownEvery(vaultStatus.cooldownAfterAttempts);
    }
    if (typeof vaultStatus.cooldownSeconds === "number") {
      setPolicyCooldownSecs(vaultStatus.cooldownSeconds);
    }
    if (typeof vaultStatus.webUnlockDisabled === "boolean") {
      setPolicyWebUnlockDisabled(vaultStatus.webUnlockDisabled);
    }
  }, [
    vaultStatus?.maxFailedAttempts,
    vaultStatus?.cooldownAfterAttempts,
    vaultStatus?.cooldownSeconds,
    vaultStatus?.webUnlockDisabled,
  ]);

  const handleSaveVaultPolicy = async () => {
    setVaultMsg("");
    setVaultErr("");
    setVaultAction("policy");
    try {
      const next = await bridge.updateVaultPolicy(
        policyMaxAttempts,
        policyCooldownEvery,
        policyCooldownSecs,
        policyWebUnlockDisabled
      );
      applyVaultUpdate(next, t("vault.policySaved"));
    } catch (e) {
      setVaultErr(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultAction(null);
    }
  };

  const patchForm = (next: AppSettings) => {
    setDirty(true);
    setForm(next);
  };

  useEffect(() => {
    if (!settings) return;
    if (!dirty) {
      setForm(settings);
    } else {
      setForm((prev) =>
        prev
          ? {
              ...prev,
              theme: settings.theme,
              language: settings.language,
              autoSyncEnabled: settings.autoSyncEnabled,
              autoCheckUpdates: settings.autoCheckUpdates,
              cacheDir: settings.cacheDir,
              webTunnelEnabled: settings.webTunnelEnabled,
            }
          : settings
      );
    }
  }, [settings]);

  useEffect(() => {
    if (!isActive) return;
    bridge.toolsStatus().then(setTools).catch(() => {});
    if (isDesktop) {
      bridge
        .getCacheStats()
        .then((cs) => {
          setCacheStats(cs);
          setCachePathInput(cs.path);
        })
        .catch(() => {});
    }
  }, [isActive, isDesktop]);

  if (!form) return <SettingsPageSkeleton />;

  const save = async (override?: AppSettings) => {
    const next = override ?? form;
    const clamped: AppSettings = {
      ...next,
      cacheMaxSizeMb: Math.max(500, Math.min(20480, Number(next.cacheMaxSizeMb) || 5120)),
      downloadLimitKbps: Math.max(0, Math.round(Number(next.downloadLimitKbps) || 0)),
      uploadLimitKbps: Math.max(0, Math.round(Number(next.uploadLimitKbps) || 0)),
    };
    setSavingSettings(true);
    setSaveErr("");
    try {
      const res = await bridge.saveSettings(clamped);
      setDirty(false);
      setForm(res);
      onSaved(res);
      setSavedMsg(t("common.saved"));
      setTimeout(() => setSavedMsg(""), 2000);
      bridge.toolsStatus().then(setTools).catch(() => {});
      bridge
        .getCacheStats()
        .then((cs) => {
          setCacheStats(cs);
          setCachePathInput(cs.path);
        })
        .catch(() => {});
    } catch (e) {
      setSaveErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSettings(false);
    }
  };

  const applyCacheDir = async (nextDir: string) => {
    setCacheError("");
    setCacheMsg("");
    setChangingCacheDir(true);
    try {
      const updated = await bridge.setCacheDir(nextDir, migrateCache);
      setCacheStats(updated);
      setCachePathInput(updated.path);
      const nextSettings = await bridge.getSettings();
      setForm((prev) => (prev ? { ...prev, cacheDir: nextSettings.cacheDir } : nextSettings));
      onSaved(nextSettings);
      setCacheMsg(t("settings.cacheMoved"));
      setTimeout(() => setCacheMsg(""), 3000);
    } catch (e) {
      setCacheError(
        t("settings.cacheMoveFailed", { error: e instanceof Error ? e.message : String(e) })
      );
    } finally {
      setChangingCacheDir(false);
    }
  };

  const handleClearCacheConfirm = async () => {
    if (!clearScopeConfirm) return;
    const { scope, accountEmail } = clearScopeConfirm;
    setClearScopeConfirm(null);
    setCacheError("");
    setClearingTarget(accountEmail ? `account:${accountEmail}` : scope);
    try {
      const res = await bridge.clearCache(scope, accountEmail);
      setCacheStats(res.stats);
      setCacheMsg(
        t("settings.cacheCleared", {
          files: res.files,
          size: formatBytes(res.bytes),
        })
      );
      setTimeout(() => setCacheMsg(""), 3000);
    } catch (e) {
      setCacheError(e instanceof Error ? e.message : String(e));
    } finally {
      setClearingTarget(null);
    }
  };

  const applyTheme = (nextTheme: ThemeMode) => {
    setTheme(nextTheme);
    const updated: AppSettings = { ...form, theme: nextTheme };
    setForm(updated);
    void save(updated);
  };

  const applyLanguage = (nextLang: Language) => {
    setLang(nextLang);
    const updated: AppSettings = { ...form, language: nextLang };
    setForm(updated);
    void save(updated);
  };

  const hasSpeedCap =
    (Number(form.downloadLimitKbps) || 0) > 0 || (Number(form.uploadLimitKbps) || 0) > 0;
  const hasUpdateBadge = Boolean(updateInfo?.hasUpdate);

  const allTabs: {
    id: SettingsTabId;
    label: string;
    icon: typeof Settings;
    badge?: string;
    dotColor?: string;
    desktopOnly?: boolean;
  }[] = [
    { id: "general", label: t("settings.tabGeneral"), icon: Palette },
    {
      id: "transfers",
      label: t("settings.tabTransfers"),
      icon: UploadCloud,
      dotColor: isDesktop && hasSpeedCap ? "bg-amber-400" : undefined,
    },
    {
      id: "web",
      label: t("settings.tabWebAccess"),
      icon: Globe,
      dotColor: form.webEnabled ? "bg-emerald-400" : undefined,
      desktopOnly: true,
    },
    {
      id: "storage",
      label: t("settings.tabStorage"),
      icon: HardDrive,
      badge: cacheStats && cacheStats.totalBytes > 0 ? formatBytes(cacheStats.totalBytes) : undefined,
      desktopOnly: true,
    },
    {
      id: "security",
      label: t("settings.tabSecurity"),
      icon: Shield,
      dotColor:
        vaultStatus?.enabled === false
          ? "bg-rose-400"
          : vaultStatus?.hasPassword
            ? "bg-amber-400"
            : "bg-emerald-400",
      desktopOnly: true,
    },
    {
      id: "about",
      label: t("settings.tabAbout"),
      icon: Wrench,
      badge: tools?.appVersion ? `v${tools.appVersion}` : undefined,
      dotColor: isDesktop && hasUpdateBadge ? "bg-emerald-400" : undefined,
    },
  ];
  const tabs = allTabs.filter((tab) => isDesktop || !tab.desktopOnly);

  const pwTooShort = vaultPw1.length > 0 && vaultPw1.length < MIN_VAULT_PASSWORD_LEN;
  const pwMismatch = vaultPw2.length > 0 && vaultPw1 !== vaultPw2;

  return (
    <div className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain p-4 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:p-6 sm:pb-8 space-y-4 sm:space-y-5">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-5">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
            <Settings className="h-4 w-4 sm:h-5 sm:w-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
              {t("nav.settings")}
            </h2>
            <p className="mt-0.5 text-xs text-zinc-400">{t("settings.pageSubtitle")}</p>
          </div>
        </div>
        {dirty && (
          <button
            type="button"
            disabled={savingSettings}
            onClick={() => void save()}
            className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press shrink-0"
          >
            {savingSettings ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            {t("common.save")}
          </button>
        )}
      </div>

      {!isDesktop && (
        <div className="flex items-start gap-2.5 rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-2.5 text-xs text-sky-200 leading-relaxed">
          <Shield className="h-4 w-4 shrink-0 text-sky-400 mt-0.5" />
          <span>{t("settings.webRestrictedBanner")}</span>
        </div>
      )}

      {saveErr && (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-300 break-words"
        >
          {saveErr}
        </div>
      )}

      {/* Mobile / Tablet horizontal category pills */}
      <div className="lg:hidden -mx-4 px-4 overflow-x-auto no-scrollbar">
        <div className="inline-flex items-center gap-1.5 pb-1">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border px-3 py-2 text-xs font-medium transition-colors cursor-pointer zq-press ${
                  active
                    ? "border-emerald-500/45 bg-emerald-500/15 text-emerald-300"
                    : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{tab.label}</span>
                {tab.dotColor && <span className={`h-1.5 w-1.5 rounded-full ${tab.dotColor}`} />}
              </button>
            );
          })}
        </div>
      </div>

      {/* Main Responsive Settings Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-[248px_minmax(0,1fr)] gap-5 items-start">
        {/* Desktop left category rail */}
        <nav
          aria-label={t("settings.categoriesAria")}
          className="hidden lg:flex flex-col gap-1 sticky top-0 rounded-2xl border border-zinc-800 bg-zinc-950 p-2"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-left text-xs font-medium transition-colors cursor-pointer ${
                  active
                    ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                    : "border border-transparent text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100"
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      active ? "text-emerald-400" : "text-zinc-500"
                    }`}
                  />
                  <span className="truncate">{tab.label}</span>
                </span>
                <span className="flex items-center gap-1.5 shrink-0">
                  {tab.badge && (
                    <span className="rounded-md bg-zinc-900 px-1.5 py-0.5 text-[10px] font-mono text-zinc-400 tabular-nums">
                      {tab.badge}
                    </span>
                  )}
                  {tab.dotColor && <span className={`h-2 w-2 rounded-full ${tab.dotColor}`} />}
                </span>
              </button>
            );
          })}
        </nav>

        {/* Focused Right Content Pane */}
        <div className="w-full min-w-0 space-y-4">
          {/* TAB 1: GENERAL */}
          {activeTab === "general" && (
            <>
              <SectionCard
                icon={<Palette className="h-4 w-4 text-emerald-400" />}
                title={t("settings.appearanceTitle")}
                description={t("settings.appearanceDesc")}
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800/90 bg-zinc-900/45 px-3.5 py-3">
                    <span className="text-sm font-medium text-zinc-100">
                      {t("settings.themeLabel")}
                    </span>
                    <div className="inline-flex rounded-lg border border-zinc-700 bg-zinc-950 p-0.5 text-xs">
                      <button
                        type="button"
                        onClick={() => applyTheme("auto")}
                        className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 font-medium cursor-pointer ${
                          theme === "auto"
                            ? "bg-emerald-500 text-zinc-950"
                            : "text-zinc-400 hover:text-zinc-100"
                        }`}
                      >
                        <Monitor className="h-3.5 w-3.5" /> {t("settings.themeAuto")}
                      </button>
                      <button
                        type="button"
                        onClick={() => applyTheme("light")}
                        className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 font-medium cursor-pointer ${
                          theme === "light"
                            ? "bg-emerald-500 text-zinc-950"
                            : "text-zinc-400 hover:text-zinc-100"
                        }`}
                      >
                        <Sun className="h-3.5 w-3.5" /> {t("settings.themeLight")}
                      </button>
                      <button
                        type="button"
                        onClick={() => applyTheme("dark")}
                        className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 font-medium cursor-pointer ${
                          theme === "dark"
                            ? "bg-emerald-500 text-zinc-950"
                            : "text-zinc-400 hover:text-zinc-100"
                        }`}
                      >
                        <Moon className="h-3.5 w-3.5" /> {t("settings.themeDark")}
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800/90 bg-zinc-900/45 px-3.5 py-3">
                    <span className="flex items-center gap-1.5 text-sm font-medium text-zinc-100">
                      <Languages className="h-4 w-4 text-zinc-400" />
                      {t("settings.languageLabel")}
                    </span>
                    <div className="inline-flex rounded-lg border border-zinc-700 bg-zinc-950 p-0.5 text-xs">
                      <button
                        type="button"
                        onClick={() => applyLanguage("en")}
                        className={`rounded-md px-3 py-1.5 font-medium cursor-pointer ${
                          lang === "en"
                            ? "bg-emerald-500 text-zinc-950"
                            : "text-zinc-400 hover:text-zinc-100"
                        }`}
                      >
                        {t("settings.langEn")}
                      </button>
                      <button
                        type="button"
                        onClick={() => applyLanguage("vi")}
                        className={`rounded-md px-3 py-1.5 font-medium cursor-pointer ${
                          lang === "vi"
                            ? "bg-emerald-500 text-zinc-950"
                            : "text-zinc-400 hover:text-zinc-100"
                        }`}
                      >
                        {t("settings.langVi")}
                      </button>
                    </div>
                  </div>
                </div>
              </SectionCard>

              <SectionCard
                icon={<Bell className="h-4 w-4 text-emerald-400" />}
                title={t("settings.systemTitle")}
                description={t("settings.systemDesc")}
              >
                {isDesktop && (
                  <div className="divide-y divide-zinc-800/60">
                    <ToggleRow
                      label={t("settings.autoStart")}
                      hint={t("settings.autoStartHint")}
                      checked={form.autoStartEnabled}
                      onChange={(v) => patchForm({ ...form, autoStartEnabled: v })}
                    />
                    <ToggleRow
                      label={t("settings.osNotifications")}
                      hint={t("settings.osNotificationsHint")}
                      checked={form.osNotificationsEnabled !== false}
                      onChange={(v) => patchForm({ ...form, osNotificationsEnabled: v })}
                      action={
                        <button
                          type="button"
                          disabled={form.osNotificationsEnabled === false}
                          onClick={() => {
                            void bridge
                              .sendTestNotification()
                              .then(() => {
                                setSavedMsg(t("settings.testNotificationSent"));
                                setTimeout(() => setSavedMsg(""), 2500);
                              })
                              .catch(() => {});
                          }}
                          className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 cursor-pointer zq-press"
                        >
                          {t("settings.testNotification")}
                        </button>
                      }
                    />
                  </div>
                )}
                <div className={isDesktop ? "pt-2 border-t border-zinc-800/70" : ""}>
                  {(() => {
                    const { options, selectedIana, osTz } = resolveTimezoneOptions(
                      form.defaultTimezoneName,
                      form.defaultTimezoneOffsetHours
                    );
                    const isOsMatch =
                      selectedIana === osTz.iana &&
                      form.defaultTimezoneOffsetHours === osTz.offsetHours;
                    return (
                      <div className="space-y-1.5 max-w-md text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-zinc-300 font-medium">
                            {t("settings.timezone")}
                          </span>
                          {!isOsMatch && (
                            <button
                              type="button"
                              onClick={() =>
                                patchForm({
                                  ...form,
                                  defaultTimezoneName: osTz.iana,
                                  defaultTimezoneOffsetHours: osTz.offsetHours,
                                })
                              }
                              className="text-[11px] font-medium text-emerald-400 hover:underline cursor-pointer"
                            >
                              {t("settings.timezoneUseOs")}
                            </button>
                          )}
                        </div>
                        <select
                          value={selectedIana}
                          onChange={(e) => {
                            const picked = options.find((o) => o.iana === e.target.value);
                            if (!picked) return;
                            patchForm({
                              ...form,
                              defaultTimezoneName: picked.iana,
                              defaultTimezoneOffsetHours: picked.offsetHours,
                            });
                          }}
                          className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-emerald-500/50 cursor-pointer"
                        >
                          {options.map((opt) => (
                            <option key={opt.iana} value={opt.iana}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <p className="text-[11px] text-zinc-500">
                          {t("settings.timezoneHint", { os: osTz.label })}
                        </p>
                      </div>
                    );
                  })()}
                </div>
              </SectionCard>
            </>
          )}

          {/* TAB 2: TRANSFERS & NETWORK */}
          {activeTab === "transfers" && (
            <>
              {isDesktop && (
                <SectionCard
                  id="settings-bandwidth"
                  icon={<Gauge className="h-4 w-4 text-emerald-400" />}
                  title={t("settings.bandwidthTitle")}
                  description={t("settings.bandwidthDesc")}
                  highlight={bandwidthHighlighted}
                >
                <div className="grid gap-3 sm:grid-cols-2 text-xs">
                  {(
                    [
                      {
                        key: "dl" as const,
                        label: t("settings.downloadLimit"),
                        icon: ArrowDown,
                        accentText: "text-sky-400",
                        accentBadge: "border-sky-500/35 bg-sky-500/15 text-sky-300",
                        accentPreset: "border-sky-500/60 bg-sky-500/15 text-sky-300",
                        kbps: Math.max(0, Math.round(Number(form.downloadLimitKbps) || 0)),
                        unit: dlUnit,
                        setUnit: (u: "mb" | "kb") => {
                          setDlUnit(u);
                          setDlDraft(null);
                        },
                        draft: dlDraft,
                        setDraft: setDlDraft,
                        onChangeKbps: (v: number) =>
                          patchForm({ ...form, downloadLimitKbps: v }),
                      },
                      {
                        key: "ul" as const,
                        label: t("settings.uploadLimit"),
                        icon: ArrowUp,
                        accentText: "text-amber-400",
                        accentBadge: "border-amber-500/35 bg-amber-500/15 text-amber-300",
                        accentPreset: "border-amber-500/60 bg-amber-500/15 text-amber-300",
                        kbps: Math.max(0, Math.round(Number(form.uploadLimitKbps) || 0)),
                        unit: ulUnit,
                        setUnit: (u: "mb" | "kb") => {
                          setUlUnit(u);
                          setUlDraft(null);
                        },
                        draft: ulDraft,
                        setDraft: setUlDraft,
                        onChangeKbps: (v: number) => patchForm({ ...form, uploadLimitKbps: v }),
                      },
                    ] as const
                  ).map((box) => {
                    const Icon = box.icon;
                    const formattedValue =
                      box.kbps === 0
                        ? ""
                        : box.unit === "mb"
                          ? String(Number((box.kbps / 1024).toFixed(2)))
                          : String(box.kbps);
                    const displayValue = box.draft !== null ? box.draft : formattedValue;
                    const badgeLabel =
                      box.kbps === 0
                        ? t("settings.bandwidthNoLimit")
                        : box.kbps >= 1024 && box.kbps % 1024 === 0
                          ? `${box.kbps / 1024} MB/s`
                          : box.kbps >= 1024
                            ? `${(box.kbps / 1024).toFixed(1)} MB/s`
                            : `${box.kbps} KB/s`;
                    const presets = [
                      { kbps: 0, label: t("settings.bandwidthNoLimit") },
                      { kbps: 1024, label: "1 MB/s" },
                      { kbps: 2048, label: "2 MB/s" },
                      { kbps: 5120, label: "5 MB/s" },
                      { kbps: 10240, label: "10 MB/s" },
                      { kbps: 25600, label: "25 MB/s" },
                    ];
                    return (
                      <div
                        key={box.key}
                        className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 space-y-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 font-medium text-zinc-200">
                            <Icon className={`h-3.5 w-3.5 ${box.accentText}`} />
                            {box.label}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold tabular-nums ${
                              box.kbps === 0
                                ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-300"
                                : box.accentBadge
                            }`}
                          >
                            {badgeLabel}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min={0}
                            step={box.unit === "mb" ? 0.5 : 128}
                            value={displayValue}
                            placeholder={t("settings.bandwidthNoLimit")}
                            onChange={(e) => {
                              const raw = e.target.value;
                              box.setDraft(raw);
                              const trimmed = raw.trim();
                              if (!trimmed) {
                                box.onChangeKbps(0);
                                return;
                              }
                              const num = Number(trimmed);
                              if (!Number.isFinite(num) || num <= 0) {
                                box.onChangeKbps(0);
                                return;
                              }
                              const nextKbps =
                                box.unit === "mb" ? Math.round(num * 1024) : Math.round(num);
                              box.onChangeKbps(Math.min(nextKbps, 10_485_760));
                            }}
                            onBlur={() => box.setDraft(null)}
                            className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100 placeholder-zinc-500 outline-none focus:border-emerald-500/50 tabular-nums"
                          />
                          <select
                            value={box.unit}
                            onChange={(e) => box.setUnit(e.target.value as "mb" | "kb")}
                            className="shrink-0 rounded-lg border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-emerald-500/50 cursor-pointer"
                          >
                            <option value="mb">MB/s</option>
                            <option value="kb">KB/s</option>
                          </select>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {presets.map((p) => {
                            const active = box.kbps === p.kbps;
                            return (
                              <button
                                key={p.kbps}
                                type="button"
                                onClick={() => {
                                  box.setDraft(null);
                                  box.onChangeKbps(p.kbps);
                                }}
                                className={`rounded-md border px-2 py-1 text-[10px] font-medium transition-colors cursor-pointer ${
                                  active
                                    ? p.kbps === 0
                                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                                      : box.accentPreset
                                    : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                                }`}
                              >
                                {p.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
                <p className="text-[11px] text-zinc-500">{t("settings.bandwidthHint")}</p>
                </SectionCard>
              )}

              {isDesktop && (
                <SectionCard
                  icon={<Globe className="h-4 w-4 text-emerald-400" />}
                  title={t("settings.networkGroup")}
                >
                  <label className="block space-y-1.5 text-xs">
                    <span className="text-zinc-400">{t("settings.proxyUrl")}</span>
                    <input
                      value={form.proxyUrl}
                      onChange={(e) => patchForm({ ...form, proxyUrl: e.target.value })}
                      placeholder="http://127.0.0.1:7890"
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-emerald-500/50"
                    />
                  </label>
                </SectionCard>
              )}

              <SectionCard
                icon={<UploadCloud className="h-4 w-4 text-emerald-400" />}
                title={t("settings.uploadQualityGroup")}
              >
                <div className="divide-y divide-zinc-800/60">
                  <ToggleRow
                    label={t("settings.useQuota")}
                    hint={t("settings.useQuotaHint")}
                    checked={form.useQuota}
                    onChange={(v) => patchForm({ ...form, useQuota: v })}
                  />
                  <ToggleRow
                    label={t("settings.storageSaver")}
                    checked={form.storageSaver}
                    onChange={(v) => patchForm({ ...form, storageSaver: v })}
                  />
                  <ToggleRow
                    label={t("settings.dateFromFilename")}
                    checked={form.dateFromFilename}
                    onChange={(v) => patchForm({ ...form, dateFromFilename: v })}
                  />
                  <ToggleRow
                    label={t("settings.disableFilter")}
                    checked={form.disableUnsupportedFilter}
                    onChange={(v) => patchForm({ ...form, disableUnsupportedFilter: v })}
                  />
                  <div className="py-1">
                    <ToggleRow
                      label={t("settings.pairLivePhotos")}
                      checked={form.pairLivePhotos}
                      onChange={(v) => patchForm({ ...form, pairLivePhotos: v })}
                    />
                    <ToggleRow
                      label={t("settings.skipIncompleteLive")}
                      indent
                      disabled={!form.pairLivePhotos}
                      checked={form.skipIncompleteLivePhotos}
                      onChange={(v) => patchForm({ ...form, skipIncompleteLivePhotos: v })}
                    />
                    <ToggleRow
                      label={t("settings.updateExistingLive")}
                      indent
                      disabled={!form.pairLivePhotos}
                      checked={form.updateExistingToLivePhotos}
                      onChange={(v) => patchForm({ ...form, updateExistingToLivePhotos: v })}
                    />
                  </div>
                </div>
              </SectionCard>

              <SectionCard
                icon={<RefreshCw className="h-4 w-4 text-emerald-400" />}
                title={t("settings.uploadBehaviorGroup")}
              >
                <div className="divide-y divide-zinc-800/60">
                  <ToggleRow
                    label={t("settings.recursiveUpload")}
                    checked={form.recursiveUpload}
                    onChange={(v) => patchForm({ ...form, recursiveUpload: v })}
                  />
                  <ToggleRow
                    label={t("settings.forceUpload")}
                    hint={t("settings.forceUploadHint")}
                    checked={form.forceUpload}
                    onChange={(v) => patchForm({ ...form, forceUpload: v })}
                  />
                  <ToggleRow
                    label={t("settings.autoSyncFolders")}
                    hint={t("settings.autoSyncFoldersHint")}
                    checked={form.autoSyncEnabled}
                    onChange={(v) => patchForm({ ...form, autoSyncEnabled: v })}
                  />
                </div>
              </SectionCard>

              <SectionCard
                icon={<AlertTriangle className="h-4 w-4 text-rose-400" />}
                title={t("settings.uploadDangerGroup")}
                danger
              >
                <div className="divide-y divide-zinc-800/60">
                  {isDesktop && (
                    <ToggleRow
                      label={t("settings.deleteFromHost")}
                      hint={t("settings.deleteFromHostHint")}
                      checked={form.deleteFromHost}
                      onChange={(v) => {
                        if (v) setConfirmDeleteHost(true);
                        else patchForm({ ...form, deleteFromHost: false });
                      }}
                    />
                  )}
                  <ToggleRow
                    label={t("settings.reclaimAutoEmptyTrash")}
                    hint={t("settings.reclaimAutoEmptyTrashHint")}
                    checked={Boolean(form.reclaimAutoEmptyTrash)}
                    onChange={(v) => {
                      if (v) setConfirmAutoEmptyTrash(true);
                      else patchForm({ ...form, reclaimAutoEmptyTrash: false });
                    }}
                  />
                </div>
              </SectionCard>
            </>
          )}

          {/* TAB 3: WEB ACCESS */}
          {isDesktop && activeTab === "web" && (
            <SectionCard
              icon={<Globe className="h-4 w-4 text-emerald-400" />}
              title={t("settings.webAccess")}
              description={t("settings.webAccessDesc")}
              right={
                <button
                  type="button"
                  onClick={() => patchForm({ ...form, webEnabled: !form.webEnabled })}
                  className={`relative h-6 w-11 shrink-0 rounded-full transition-colors cursor-pointer ${
                    form.webEnabled ? "bg-emerald-500" : "bg-zinc-700"
                  }`}
                  aria-pressed={form.webEnabled}
                >
                  <span
                    className={`block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                      form.webEnabled ? "translate-x-[22px]" : "translate-x-[2px]"
                    }`}
                  />
                </button>
              }
            >
              <div className="grid gap-3 sm:grid-cols-3 text-xs">
                <label className="space-y-1.5">
                  <span className="text-zinc-400">{t("settings.host")}</span>
                  <input
                    value={form.webHost}
                    onChange={(e) => patchForm({ ...form, webHost: e.target.value })}
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-emerald-500/50"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-zinc-400">{t("settings.port")}</span>
                  <input
                    type="number"
                    value={form.webPort}
                    onChange={(e) =>
                      patchForm({ ...form, webPort: Number(e.target.value) || 47821 })
                    }
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-emerald-500/50 tabular-nums"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-zinc-400">{t("settings.accessToken")}</span>
                  <div className="flex gap-1.5">
                    <input
                      value={form.webToken}
                      onChange={(e) => patchForm({ ...form, webToken: e.target.value })}
                      placeholder={t("settings.tokenPlaceholder")}
                      className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-emerald-500/50"
                    />
                    <button
                      type="button"
                      disabled={!form.webToken.trim()}
                      onClick={async () => {
                        const ok = await copyTextToClipboard(form.webToken.trim());
                        if (ok) {
                          setTokenCopied(true);
                          window.setTimeout(() => setTokenCopied(false), 1800);
                        }
                      }}
                      title={t("common.copy")}
                      aria-label={t("common.copy")}
                      className="shrink-0 flex items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-2 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                    >
                      {tokenCopied ? (
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const bytes = new Uint8Array(16);
                        crypto.getRandomValues(bytes);
                        const tok = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
                          ""
                        );
                        patchForm({ ...form, webToken: tok });
                      }}
                      className="shrink-0 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                    >
                      {t("settings.generate")}
                    </button>
                  </div>
                </label>
              </div>

              {/* HTTPS Quick Tunnel & Custom HTTPS URL for Fullscreen Standalone PWA */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-3.5 sm:p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 font-semibold text-zinc-100">
                      <Globe className="h-4 w-4 text-emerald-400 shrink-0" />
                      <span>{t("settings.tunnelTitle")}</span>
                      {tunnelStatus?.status === "running" ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                          {t("settings.tunnelRunning")}
                          {tunnelStatus.provider
                            ? ` · ${
                                tunnelStatus.provider === "localhost_run"
                                  ? "localhost.run"
                                  : tunnelStatus.provider === "pinggy"
                                    ? "Pinggy"
                                    : tunnelStatus.provider === "serveo"
                                      ? "Serveo"
                                      : "Cloudflare"
                              }`
                            : ""}
                        </span>
                      ) : tunnelStatus?.status === "installing" ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-300">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {t("settings.tunnelInstalling")}
                        </span>
                      ) : tunnelStatus?.status === "starting" ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {t("settings.tunnelStarting")}
                        </span>
                      ) : tunnelStatus?.status === "verifying" ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-300">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {t("settings.tunnelVerifying")}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-[11px] text-zinc-400 leading-relaxed">
                      {t("settings.tunnelDesc")}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={tunnelBusy}
                    onClick={async () => {
                      setTunnelErr("");
                      setTunnelBusy(true);
                      try {
                        if (
                          tunnelStatus?.status === "running" ||
                          tunnelStatus?.status === "starting" ||
                          tunnelStatus?.status === "verifying"
                        ) {
                          const st = await bridge.stopTunnel();
                          setTunnelStatus(st);
                          const refreshed = await bridge.getSettings().catch(() => null);
                          if (refreshed) {
                            setForm(refreshed);
                            onSaved(refreshed);
                          } else {
                            patchForm({ ...form, webTunnelEnabled: false });
                          }
                        } else {
                          if (dirty) {
                            const saved = await bridge.saveSettings(form);
                            setForm(saved);
                            onSaved(saved);
                            setDirty(false);
                          }
                          const st = await bridge.startTunnel();
                          setTunnelStatus(st);
                          const refreshed = await bridge.getSettings().catch(() => null);
                          if (refreshed) {
                            setForm(refreshed);
                            onSaved(refreshed);
                          } else {
                            patchForm({ ...form, webEnabled: true, webTunnelEnabled: true });
                          }
                        }
                      } catch (e) {
                        setTunnelErr(e instanceof Error ? e.message : String(e));
                      } finally {
                        setTunnelBusy(false);
                      }
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer disabled:opacity-50 shrink-0 ${
                      tunnelStatus?.status === "running" ||
                      tunnelStatus?.status === "starting" ||
                      tunnelStatus?.status === "verifying"
                        ? "border border-rose-500/40 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25"
                        : "bg-emerald-500 text-zinc-950 hover:bg-emerald-400"
                    }`}
                  >
                    {tunnelBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Globe className="h-3.5 w-3.5" />
                    )}
                    {tunnelStatus?.status === "running" ||
                    tunnelStatus?.status === "starting" ||
                    tunnelStatus?.status === "verifying"
                      ? t("settings.tunnelStop")
                      : t("settings.tunnelStart")}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] text-zinc-400">{t("settings.tunnelProvider")}:</span>
                  <div className="inline-flex flex-wrap rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-[11px] gap-0.5">
                    {(
                      [
                        { id: "auto", label: t("settings.tunnelProviderAuto") },
                        { id: "localhost_run", label: "localhost.run" },
                        { id: "pinggy", label: "Pinggy" },
                        { id: "serveo", label: "Serveo" },
                        { id: "cloudflare", label: "Cloudflare" },
                      ] as const
                    ).map((opt) => {
                      const active = (form.webTunnelProvider || "auto") === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={tunnelBusy}
                          onClick={() => patchForm({ ...form, webTunnelProvider: opt.id })}
                          className={`rounded-md px-2 py-1 font-medium cursor-pointer transition ${
                            active
                              ? "bg-emerald-500/20 text-emerald-300"
                              : "text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {tunnelStatus?.publicUrl && (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2">
                    <code className="min-w-0 flex-1 font-mono text-[11px] text-emerald-300 break-all">
                      {tunnelStatus.publicUrl}
                    </code>
                    <button
                      type="button"
                      onClick={async () => {
                        const ok = await copyTextToClipboard(tunnelStatus.publicUrl || "");
                        if (ok) {
                          setTunnelCopied(true);
                          window.setTimeout(() => setTunnelCopied(false), 1800);
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-zinc-950/70 px-2 py-1 text-[11px] font-medium text-emerald-200 hover:bg-zinc-900 cursor-pointer shrink-0"
                    >
                      {tunnelCopied ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-400" />
                          {t("settings.qrCopied")}
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          {t("common.copy")}
                        </>
                      )}
                    </button>
                  </div>
                )}

                {tunnelErr && (
                  <InlineErrorAlert
                    source="tunnel"
                    message={tunnelErr}
                    onDismiss={() => setTunnelErr("")}
                  />
                )}

                <label className="block space-y-1.5 pt-1 border-t border-zinc-800/80">
                  <span className="text-zinc-400">{t("settings.publicUrlLabel")}</span>
                  <input
                    value={form.webPublicUrl || ""}
                    onChange={(e) => patchForm({ ...form, webPublicUrl: e.target.value })}
                    placeholder="https://my-pc.tailnet.ts.net or https://photos.mydomain.com"
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/50"
                  />
                  <span className="block text-[11px] text-zinc-500">
                    {t("settings.publicUrlHint")}
                  </span>
                </label>
              </div>

              {form.webEnabled &&
                (() => {
                  const lanIps = tools?.lanIps || [];
                  const isBindAll =
                    form.webHost.trim() === "0.0.0.0" ||
                    form.webHost.trim() === "::" ||
                    !form.webHost.trim();
                  const isLoopback =
                    form.webHost.trim() === "127.0.0.1" || form.webHost.trim() === "localhost";
                  const activeHost = isBindAll
                    ? selectedLanIp && lanIps.includes(selectedLanIp)
                      ? selectedLanIp
                      : lanIps[0] || "127.0.0.1"
                    : form.webHost.trim();
                  const tok = form.webToken.trim();
                  const lanBaseUrl = `http://${activeHost}:${form.webPort || 47821}`;
                  const customHttps = (form.webPublicUrl || "").trim().replace(/\/+$/, "");
                  const httpsBaseUrl =
                    tunnelStatus?.status === "running" && tunnelStatus.publicUrl
                      ? tunnelStatus.publicUrl.replace(/\/+$/, "")
                      : /^https:\/\//i.test(customHttps)
                        ? customHttps
                        : "";
                  const usingHttps = Boolean(httpsBaseUrl) && qrPreferHttps;
                  const activeBaseUrl = usingHttps ? httpsBaseUrl : lanBaseUrl;
                  const directUrl = `${activeBaseUrl}${tok ? `/?token=${encodeURIComponent(tok)}` : ""}`;
                  const hostLabel = (tools?.hostname || "").trim();
                  const hubParams = new URLSearchParams();
                  hubParams.set("url", activeBaseUrl);
                  if (tok) hubParams.set("token", tok);
                  if (hostLabel) hubParams.set("name", hostLabel);
                  const hubUrl = `https://khanhnguyen9872.github.io/zeroquota/#connect&${hubParams.toString()}`;
                  const connectUrl = qrViaHub ? hubUrl : directUrl;

                  return (
                    <div className="flex flex-col sm:flex-row items-start sm:items-center gap-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 overflow-hidden">
                      <QrCodeSvg value={connectUrl} size={132} />
                      <div className="w-full min-w-0 flex-1 space-y-2 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 font-semibold text-zinc-100">
                            <Smartphone className="h-4 w-4 text-emerald-400 shrink-0" />
                            <span>{t("settings.qrTitle")}</span>
                            {usingHttps ? (
                              <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                                HTTPS · Fullscreen PWA
                              </span>
                            ) : (
                              <span className="rounded-full border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-300">
                                LAN HTTP
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {httpsBaseUrl && (
                              <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-[11px]">
                                <button
                                  type="button"
                                  onClick={() => setQrPreferHttps(true)}
                                  className={`rounded-md px-2 py-1 font-medium cursor-pointer transition ${
                                    qrPreferHttps
                                      ? "bg-emerald-500/20 text-emerald-300"
                                      : "text-zinc-400 hover:text-zinc-200"
                                  }`}
                                >
                                  HTTPS
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setQrPreferHttps(false)}
                                  className={`rounded-md px-2 py-1 font-medium cursor-pointer transition ${
                                    !qrPreferHttps
                                      ? "bg-sky-500/20 text-sky-300"
                                      : "text-zinc-400 hover:text-zinc-200"
                                  }`}
                                >
                                  LAN
                                </button>
                              </div>
                            )}
                            <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-[11px]">
                              <button
                                type="button"
                                onClick={() => setQrViaHub(true)}
                                className={`rounded-md px-2 py-1 font-medium cursor-pointer transition ${
                                  qrViaHub
                                    ? "bg-emerald-500/20 text-emerald-300"
                                    : "text-zinc-400 hover:text-zinc-200"
                                }`}
                              >
                                {t("settings.qrModeHub")}
                              </button>
                              <button
                                type="button"
                                onClick={() => setQrViaHub(false)}
                                className={`rounded-md px-2 py-1 font-medium cursor-pointer transition ${
                                  !qrViaHub
                                    ? "bg-emerald-500/20 text-emerald-300"
                                    : "text-zinc-400 hover:text-zinc-200"
                                }`}
                              >
                                {t("settings.qrModeDirect")}
                              </button>
                            </div>
                          </div>
                        </div>
                        <p className="text-zinc-400">
                          {qrViaHub ? t("settings.qrHubDesc") : t("settings.qrDesc")}
                        </p>
                        {!usingHttps && isBindAll && lanIps.length > 1 && (
                          <div className="flex flex-wrap gap-1.5">
                            {lanIps.map((ip) => (
                              <button
                                key={ip}
                                type="button"
                                onClick={() => setSelectedLanIp(ip)}
                                className={`rounded-md border px-2 py-0.5 font-mono text-[11px] cursor-pointer ${
                                  activeHost === ip
                                    ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                                    : "border-zinc-700 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                                }`}
                              >
                                {ip}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-2 w-full min-w-0">
                          <code className="block w-full sm:w-auto sm:max-w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono text-[11px] text-emerald-300 break-all sm:truncate">
                            {connectUrl}
                          </code>
                          <button
                            type="button"
                            onClick={async () => {
                              const ok = await copyTextToClipboard(connectUrl);
                              if (ok) {
                                setQrUrlCopied(true);
                                window.setTimeout(() => setQrUrlCopied(false), 1800);
                              }
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                          >
                            {qrUrlCopied ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-400" />
                                {t("settings.qrCopied")}
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                {t("settings.qrCopyUrl")}
                              </>
                            )}
                          </button>
                        </div>
                        {isLoopback && (
                          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-300">
                            <span>{t("settings.qrBindAllHint")}</span>
                            <button
                              type="button"
                              onClick={() => patchForm({ ...form, webHost: "0.0.0.0" })}
                              className="rounded-md bg-amber-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950 hover:bg-amber-300 cursor-pointer"
                            >
                              {t("settings.qrSwitchToAll")}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}

              {/* Connected WebUI Devices */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-3.5 sm:p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 font-semibold text-zinc-100">
                      <Smartphone className="h-4 w-4 text-sky-400 shrink-0" />
                      <span>{t("webClients.title")}</span>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold tabular-nums ${
                          (webClients?.activeCount ?? 0) > 0
                            ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                            : "border-zinc-700 bg-zinc-900 text-zinc-400"
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            (webClients?.activeCount ?? 0) > 0
                              ? "bg-emerald-400 animate-pulse"
                              : "bg-zinc-500"
                          }`}
                        />
                        {t("webClients.onlineCount", {
                          count: webClients?.activeCount ?? 0,
                        })}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-zinc-400 leading-relaxed">
                      {t("webClients.desc")}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {webClients &&
                      webClients.clients.some((c) => c.activeSockets === 0 && !c.blocked) && (
                        <button
                          type="button"
                          disabled={webClientsBusy}
                          onClick={async () => {
                            setWebClientsBusy(true);
                            try {
                              const next = await bridge.clearWebClients();
                              setWebClients(next);
                              setClientsNowMs(Date.now());
                            } finally {
                              setWebClientsBusy(false);
                            }
                          }}
                          className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                        >
                          {t("webClients.clearInactive")}
                        </button>
                      )}
                    <button
                      type="button"
                      disabled={webClientsBusy}
                      onClick={async () => {
                        setWebClientsBusy(true);
                        try {
                          const next = await bridge.getWebClients();
                          setWebClients(next);
                          setClientsNowMs(Date.now());
                        } finally {
                          setWebClientsBusy(false);
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${webClientsBusy ? "animate-spin" : ""}`}
                      />
                      <span>{t("common.refresh")}</span>
                    </button>
                  </div>
                </div>

                {!webClients || webClients.clients.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-zinc-800 bg-zinc-950/60 px-3 py-3 text-center text-[11px] text-zinc-500">
                    {t("webClients.empty")}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {webClients.clients.map((c) => {
                      const fmtRel = (ts: number) => {
                        const diff = Math.max(0, Math.floor((clientsNowMs - ts) / 1000));
                        if (diff < 60) return t("hub.justNow");
                        if (diff < 3600) return `${Math.floor(diff / 60)}${t("hub.minsAgo")}`;
                        if (diff < 86400) return `${Math.floor(diff / 3600)}${t("hub.hoursAgo")}`;
                        return `${Math.floor(diff / 86400)}${t("hub.daysAgo")}`;
                      };
                      const Icon =
                        c.deviceType === "mobile"
                          ? Smartphone
                          : c.deviceType === "tablet"
                            ? Tablet
                            : Monitor;
                      return (
                        <div
                          key={c.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-3 py-2.5"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300">
                              <Icon className="h-4 w-4" />
                              <span
                                className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-zinc-950 ${
                                  c.blocked
                                    ? "bg-rose-500"
                                    : c.connected
                                      ? "bg-emerald-400"
                                      : "bg-zinc-500"
                                }`}
                              />
                            </div>
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-semibold text-zinc-100 truncate">
                                  {c.deviceName}
                                </span>
                                {c.clientMode === "pwa" && (
                                  <span className="rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                                    PWA
                                  </span>
                                )}
                                <span
                                  className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${
                                    c.viaTunnel
                                      ? "border-sky-500/35 bg-sky-500/10 text-sky-300"
                                      : "border-zinc-700 bg-zinc-900 text-zinc-400"
                                  }`}
                                >
                                  {c.viaTunnel
                                    ? t("webClients.tunnelBadge")
                                    : t("webClients.lanBadge")}
                                </span>
                                {c.blocked && (
                                  <span className="rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-[9px] font-bold text-rose-300">
                                    {t("webClients.blocked")}
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500">
                                <span className="font-mono">
                                  {c.viaTunnel &&
                                  (c.ip === "127.0.0.1" || c.ip === "::1" || c.ip === "unknown")
                                    ? t("webClients.remoteViaTunnel")
                                    : c.ip}
                                </span>
                                <span>·</span>
                                <span>
                                  {t("webClients.connectedSince", {
                                    time: fmtRel(c.firstConnectedAt),
                                  })}
                                </span>
                              </div>
                            </div>
                          </div>
                          <div className="flex items-center gap-2.5 shrink-0">
                            <div className="text-right text-[11px]">
                              <div
                                className={`font-semibold ${
                                  c.blocked
                                    ? "text-rose-400"
                                    : c.connected
                                      ? "text-emerald-400"
                                      : "text-zinc-400"
                                }`}
                              >
                                {c.blocked
                                  ? t("webClients.blocked")
                                  : c.connected
                                    ? t("webClients.online")
                                    : t("webClients.offline")}
                              </div>
                              <div className="text-zinc-500 tabular-nums">
                                {t("webClients.lastSeen", {
                                  time: fmtRel(c.lastSeenAt),
                                })}
                              </div>
                            </div>
                            {c.blocked ? (
                              <button
                                type="button"
                                disabled={webClientsBusy}
                                onClick={async () => {
                                  setWebClientsBusy(true);
                                  try {
                                    const next = await bridge.unblockWebClient(c.id);
                                    setWebClients(next);
                                    setClientsNowMs(Date.now());
                                  } finally {
                                    setWebClientsBusy(false);
                                  }
                                }}
                                className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50 cursor-pointer"
                              >
                                {t("webClients.unblock")}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={webClientsBusy}
                                onClick={async () => {
                                  setWebClientsBusy(true);
                                  try {
                                    const next = await bridge.disconnectWebClient(c.id);
                                    setWebClients(next);
                                    setClientsNowMs(Date.now());
                                  } finally {
                                    setWebClientsBusy(false);
                                  }
                                }}
                                className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
                              >
                                {t("webClients.disconnect")}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </SectionCard>
          )}

          {/* TAB 4: STORAGE & CACHE */}
          {isDesktop && activeTab === "storage" && (
            <SectionCard
              icon={<HardDrive className="h-4 w-4 text-emerald-400" />}
              title={t("settings.cacheTitle")}
              description={t("settings.cacheDesc")}
              right={
                cacheStats ? (
                  <span className="text-xs font-medium text-zinc-300 tabular-nums">
                    {t("settings.cacheUsage", {
                      used: formatBytes(cacheStats.totalBytes),
                      max: formatBytes(
                        (Number(form.cacheMaxSizeMb) || cacheStats.maxSizeMb) * 1024 * 1024
                      ),
                      files: cacheStats.totalFiles.toLocaleString(),
                    })}
                  </span>
                ) : undefined
              }
            >
              {cacheStats &&
                (() => {
                  const maxBytes = Math.max(
                    1,
                    (Number(form.cacheMaxSizeMb) || cacheStats.maxSizeMb) * 1024 * 1024
                  );
                  const accountColors = [
                    "bg-emerald-500",
                    "bg-sky-500",
                    "bg-violet-500",
                    "bg-amber-400",
                    "bg-rose-500",
                    "bg-teal-400",
                    "bg-indigo-400",
                    "bg-orange-400",
                  ];
                  const accountList = cacheStats.accounts ?? [];
                  let usedAccountPct = 0;
                  const accountSegments = accountList.map((acc, idx) => {
                    const rawPct = (acc.totalBytes / maxBytes) * 100;
                    const pct = Math.min(Math.max(0, 100 - usedAccountPct), rawPct);
                    usedAccountPct += pct;
                    const color = acc.isLegacy
                      ? "bg-zinc-500"
                      : accountColors[idx % accountColors.length];
                    return { acc, pct, rawPct, color };
                  });
                  return (
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
                        <span>{t("settings.cacheByAccount")}</span>
                        <span className="tabular-nums text-zinc-500">
                          {Math.min(100, (cacheStats.totalBytes / maxBytes) * 100).toFixed(1)}%
                        </span>
                      </div>
                      <div className="h-2.5 w-full overflow-hidden rounded-full bg-zinc-800 flex gap-px">
                        {accountSegments.map(({ acc, pct, rawPct, color }) =>
                          acc.totalBytes > 0 ? (
                            <div
                              key={acc.email}
                              style={{ width: `${Math.max(pct, 0.8)}%` }}
                              title={`${acc.isLegacy ? t("settings.cacheLegacyBucket") : acc.email}: ${formatBytes(acc.totalBytes)} (${rawPct.toFixed(1)}%)`}
                              className={`${color} transition-all`}
                            />
                          ) : null
                        )}
                      </div>
                      {accountSegments.length > 0 && (
                        <div className="space-y-2 pt-0.5">
                          {accountSegments.map(({ acc, color }) => {
                            const displayName = acc.isLegacy
                              ? t("settings.cacheLegacyBucket")
                              : acc.email;
                            const accTotal = Math.max(1, acc.totalBytes);
                            const accThumbsPct =
                              acc.totalBytes > 0 ? (acc.thumbsBytes / accTotal) * 100 : 0;
                            const accMediaPct =
                              acc.totalBytes > 0 ? (acc.mediaBytes / accTotal) * 100 : 0;
                            const accMetaPct =
                              acc.totalBytes > 0 ? (acc.metadataBytes / accTotal) * 100 : 0;
                            return (
                              <div
                                key={acc.email}
                                className="rounded-xl border border-zinc-800 bg-zinc-900/50 px-3 py-2.5 text-xs space-y-2"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${color}`} />
                                    <span
                                      className="truncate font-medium text-zinc-100"
                                      title={displayName}
                                    >
                                      {displayName}
                                    </span>
                                    {acc.isActive && (
                                      <span className="shrink-0 rounded-full border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                                        {t("settings.cacheActiveBadge")}
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-2 shrink-0">
                                    <span className="font-medium text-zinc-200 tabular-nums">
                                      {formatBytes(acc.totalBytes)} ·{" "}
                                      {acc.totalFiles.toLocaleString()}
                                    </span>
                                    <button
                                      type="button"
                                      disabled={clearingCache || acc.totalFiles === 0}
                                      onClick={() =>
                                        setClearScopeConfirm({
                                          scope: "all",
                                          accountEmail: acc.email,
                                          accountLabel: displayName,
                                        })
                                      }
                                      className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10px] font-medium text-rose-300 hover:bg-rose-500/20 cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                                    >
                                      {clearingTarget === `account:${acc.email}` ? (
                                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                      ) : (
                                        <Trash2 className="h-2.5 w-2.5" />
                                      )}
                                      {t("settings.clearAccountCache")}
                                    </button>
                                  </div>
                                </div>
                                <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800 flex">
                                  {accThumbsPct > 0 && (
                                    <div
                                      style={{ width: `${Math.max(accThumbsPct, 1)}%` }}
                                      title={`${t("settings.cacheThumbs")}: ${formatBytes(acc.thumbsBytes)}`}
                                      className="bg-emerald-500 transition-all"
                                    />
                                  )}
                                  {accMediaPct > 0 && (
                                    <div
                                      style={{ width: `${Math.max(accMediaPct, 1)}%` }}
                                      title={`${t("settings.cacheMedia")}: ${formatBytes(acc.mediaBytes)}`}
                                      className="bg-sky-500 transition-all"
                                    />
                                  )}
                                  {accMetaPct > 0 && (
                                    <div
                                      style={{ width: `${Math.max(accMetaPct, 1)}%` }}
                                      title={`${t("settings.cacheMetadata")}: ${formatBytes(acc.metadataBytes)}`}
                                      className="bg-amber-400 transition-all"
                                    />
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-zinc-400 tabular-nums">
                                  <span className="inline-flex items-center gap-1">
                                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                                    {t("settings.cacheThumbs")}:{" "}
                                    <span className="text-zinc-300">
                                      {formatBytes(acc.thumbsBytes)}
                                    </span>
                                    <span className="text-zinc-500">
                                      ({acc.thumbsFiles.toLocaleString()})
                                    </span>
                                  </span>
                                  <span className="inline-flex items-center gap-1">
                                    <span className="h-1.5 w-1.5 rounded-full bg-sky-500" />
                                    {t("settings.cacheMedia")}:{" "}
                                    <span className="text-zinc-300">
                                      {formatBytes(acc.mediaBytes)}
                                    </span>
                                    <span className="text-zinc-500">
                                      ({acc.mediaFiles.toLocaleString()})
                                    </span>
                                  </span>
                                  <span className="inline-flex items-center gap-1">
                                    <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                                    {t("settings.cacheMetadata")}:{" "}
                                    <span className="text-zinc-300">
                                      {formatBytes(acc.metadataBytes)}
                                    </span>
                                    <span className="text-zinc-500">
                                      ({acc.metadataFiles.toLocaleString()})
                                    </span>
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })()}

              <div className="space-y-2 text-xs pt-2 border-t border-zinc-800/80">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-zinc-400">{t("settings.cacheFolder")}</span>
                  {cacheStats && cacheStats.path === cacheStats.defaultPath && (
                    <span className="text-[11px] text-zinc-500">
                      {t("settings.cacheDefaultHint")}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <input
                    value={cachePathInput}
                    readOnly={isTauri()}
                    onChange={(e) => setCachePathInput(e.target.value)}
                    className="min-w-0 w-full sm:w-auto sm:flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-mono text-[11px] text-zinc-200 outline-none focus:border-emerald-500/50"
                  />
                  {isTauri() ? (
                    <button
                      type="button"
                      disabled={changingCacheDir}
                      onClick={async () => {
                        const picked = await bridge.pickFolder();
                        if (picked) void applyCacheDir(picked);
                      }}
                      className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
                    >
                      {changingCacheDir ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                      ) : (
                        <FolderOpen className="h-3.5 w-3.5 text-emerald-400" />
                      )}{" "}
                      {t("settings.changeFolder")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={changingCacheDir || !cachePathInput.trim()}
                      onClick={() => void applyCacheDir(cachePathInput.trim())}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
                    >
                      {changingCacheDir && (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                      )}
                      {t("settings.applyFolder")}
                    </button>
                  )}
                  {isTauri() && (
                    <button
                      type="button"
                      onClick={() => void bridge.openCacheDir()}
                      className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-zinc-400" />{" "}
                      {t("settings.openFolder")}
                    </button>
                  )}
                  {cacheStats && cacheStats.path !== cacheStats.defaultPath && (
                    <button
                      type="button"
                      disabled={changingCacheDir}
                      onClick={() => void applyCacheDir("")}
                      className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
                    >
                      {changingCacheDir ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-400" />
                      ) : (
                        <RotateCcw className="h-3.5 w-3.5 text-zinc-400" />
                      )}{" "}
                      {t("settings.resetFolder")}
                    </button>
                  )}
                </div>
                <label className="inline-flex items-center gap-2 text-[11px] text-zinc-400 cursor-pointer pt-0.5">
                  <input
                    type="checkbox"
                    checked={migrateCache}
                    onChange={(e) => setMigrateCache(e.target.checked)}
                  />
                  {t("settings.migrateCacheLabel")}
                </label>
              </div>

              <div className="space-y-2 pt-2 border-t border-zinc-800/80 text-xs">
                <div className="flex flex-wrap items-end gap-3">
                  <label className="space-y-1.5 w-full sm:w-44">
                    <span className="text-zinc-400">{t("settings.cacheMaxSize")}</span>
                    <input
                      type="number"
                      min={500}
                      max={20480}
                      step={100}
                      value={form.cacheMaxSizeMb}
                      onChange={(e) =>
                        patchForm({ ...form, cacheMaxSizeMb: Number(e.target.value) || 500 })
                      }
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-emerald-500/50 tabular-nums"
                    />
                  </label>
                  <div className="flex flex-wrap gap-1.5 pb-0.5">
                    {[500, 1024, 2048, 5120, 10240, 20480].map((mb) => {
                      const label = mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`;
                      const active = Number(form.cacheMaxSizeMb) === mb;
                      return (
                        <button
                          key={mb}
                          type="button"
                          onClick={() => patchForm({ ...form, cacheMaxSizeMb: mb })}
                          className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium cursor-pointer transition-colors ${
                            active
                              ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-400"
                              : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <p className="text-[11px] text-zinc-500">{t("settings.cacheMaxSizeHint")}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-zinc-800/80">
                <button
                  type="button"
                  disabled={clearingCache || !cacheStats || cacheStats.totalFiles === 0}
                  onClick={() => setClearScopeConfirm({ scope: "all" })}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-400 hover:bg-rose-500/20 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {clearingTarget === "all" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}{" "}
                  {t("settings.clearAllCache")}
                </button>
                {cacheStats && cacheStats.thumbsFiles > 0 && (
                  <button
                    type="button"
                    disabled={clearingCache}
                    onClick={() => setClearScopeConfirm({ scope: "thumbs" })}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 hover:bg-zinc-800 cursor-pointer disabled:opacity-40"
                  >
                    {clearingTarget === "thumbs" ? (
                      <Loader2 className="h-3 w-3 animate-spin text-zinc-400" />
                    ) : (
                      <Trash2 className="h-3 w-3 text-zinc-400" />
                    )}
                    {t("settings.clearThumbs")}
                  </button>
                )}
                {cacheStats && cacheStats.mediaFiles > 0 && (
                  <button
                    type="button"
                    disabled={clearingCache}
                    onClick={() => setClearScopeConfirm({ scope: "media" })}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 hover:bg-zinc-800 cursor-pointer disabled:opacity-40"
                  >
                    {clearingTarget === "media" ? (
                      <Loader2 className="h-3 w-3 animate-spin text-zinc-400" />
                    ) : (
                      <Trash2 className="h-3 w-3 text-zinc-400" />
                    )}
                    {t("settings.clearMedia")}
                  </button>
                )}
                {cacheStats && cacheStats.metadataFiles > 0 && (
                  <button
                    type="button"
                    disabled={clearingCache}
                    onClick={() => setClearScopeConfirm({ scope: "metadata" })}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 hover:bg-zinc-800 cursor-pointer disabled:opacity-40"
                  >
                    {clearingTarget === "metadata" ? (
                      <Loader2 className="h-3 w-3 animate-spin text-zinc-400" />
                    ) : (
                      <Trash2 className="h-3 w-3 text-zinc-400" />
                    )}
                    {t("settings.clearMetadata")}
                  </button>
                )}
                {cacheMsg && <span className="text-xs text-emerald-400">{cacheMsg}</span>}
              </div>
              {cacheError && (
                <InlineErrorAlert
                  message={cacheError}
                  source="page:settings:cache"
                  onDismiss={() => setCacheError("")}
                />
              )}
            </SectionCard>
          )}

          {/* TAB 5: SECURITY / DATA VAULT */}
          {isDesktop && activeTab === "security" && (
            <SectionCard
              icon={<Shield className="h-4 w-4 text-emerald-400" />}
              title={t("vault.sectionTitle")}
              description={t("vault.sectionDesc")}
              right={
                vaultStatus ? (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                      vaultStatus.enabled === false
                        ? "border-rose-500/35 bg-rose-500/15 text-rose-300"
                        : vaultStatus.hasPassword
                          ? "border-amber-500/35 bg-amber-500/15 text-amber-300"
                          : "border-emerald-500/35 bg-emerald-500/15 text-emerald-300"
                    }`}
                  >
                    <Lock className="h-2.5 w-2.5" />
                    {vaultStatus.enabled === false
                      ? t("vault.modeDisabled")
                      : vaultStatus.hasPassword
                        ? t("vault.modePassword")
                        : t("vault.modeBasic")}
                  </span>
                ) : undefined
              }
            >
              {vaultStatus && (
                <div className="space-y-4 text-xs">
                  {/* Master Encryption Toggle (ON by default via OS Keyring) */}
                  <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/45 px-3.5 py-1">
                    <ToggleRow
                      label={t("vault.encryptionToggleLabel")}
                      hint={t("vault.encryptionToggleHint")}
                      checked={vaultStatus.enabled !== false}
                      disabled={vaultBusy}
                      onChange={(nextEnabled) => {
                        if (nextEnabled) {
                          void handleEnableEncryption();
                        } else {
                          setVaultErr("");
                          setVaultMsg("");
                          setConfirmDisableEncryption(true);
                        }
                      }}
                    />
                  </div>

                  {vaultStatus.enabled === false ? (
                    <div className="space-y-3">
                      <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-xs leading-relaxed text-rose-200">
                        <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400 mt-0.5" />
                        <span>{t("vault.disabledWarning")}</span>
                      </div>
                      <button
                        type="button"
                        disabled={vaultBusy}
                        onClick={() => void handleEnableEncryption()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                      >
                        {vaultAction === "enc_on" ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Shield className="h-3.5 w-3.5" />
                        )}
                        {t("vault.enableEncryptionBtn")}
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3.5 text-xs leading-relaxed text-zinc-300">
                        {vaultStatus.hasPassword ? t("vault.passwordHint") : t("vault.basicHint")}
                      </div>

                      {!vaultStatus.hasPassword ? (
                        <div className="space-y-3">
                          <div className="grid gap-2.5 sm:grid-cols-2">
                            <div className="relative">
                              <input
                                type={showVaultPw ? "text" : "password"}
                                value={vaultPw1}
                                onChange={(e) => {
                                  setVaultPw1(e.target.value);
                                  if (vaultErr) setVaultErr("");
                                }}
                                placeholder={t("vault.newPasswordPlaceholder")}
                                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 pr-9 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                              />
                              <button
                                type="button"
                                onClick={() => setShowVaultPw((v) => !v)}
                                tabIndex={-1}
                                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-zinc-500 hover:text-zinc-200 cursor-pointer"
                              >
                                {showVaultPw ? (
                                  <EyeOff className="h-3.5 w-3.5" />
                                ) : (
                                  <Eye className="h-3.5 w-3.5" />
                                )}
                              </button>
                            </div>
                            <input
                              type={showVaultPw ? "text" : "password"}
                              value={vaultPw2}
                              onChange={(e) => {
                                setVaultPw2(e.target.value);
                                if (vaultErr) setVaultErr("");
                              }}
                              placeholder={t("vault.confirmPasswordPlaceholder")}
                              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                            />
                          </div>
                          {(pwTooShort || pwMismatch) && (
                            <p className="text-[11px] text-amber-400">
                              {pwTooShort ? t("vault.minLenError") : t("vault.mismatchError")}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={
                                vaultBusy ||
                                vaultPw1.length < MIN_VAULT_PASSWORD_LEN ||
                                vaultPw1 !== vaultPw2
                              }
                              onClick={() => void handleEnableVaultPw()}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                            >
                              {vaultAction === "enable" ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Lock className="h-3.5 w-3.5" />
                              )}
                              {t("vault.enablePasswordBtn")}
                            </button>
                            {isTauri() && (
                              <button
                                type="button"
                                disabled={vaultBusy}
                                onClick={() => setConfirmVaultReset(true)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
                              >
                                {vaultAction === "reset" ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Trash2 className="h-3.5 w-3.5" />
                                )}
                                {t("vault.resetBtn")}
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-3">
                          <div className="grid gap-2.5 sm:grid-cols-3">
                            <div className="relative">
                              <input
                                type={showVaultPw ? "text" : "password"}
                                value={vaultCurPw}
                                onChange={(e) => {
                                  setVaultCurPw(e.target.value);
                                  if (vaultErr) setVaultErr("");
                                }}
                                placeholder={t("vault.currentPasswordPlaceholder")}
                                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 pr-9 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                              />
                              <button
                                type="button"
                                onClick={() => setShowVaultPw((v) => !v)}
                                tabIndex={-1}
                                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-zinc-500 hover:text-zinc-200 cursor-pointer"
                              >
                                {showVaultPw ? (
                                  <EyeOff className="h-3.5 w-3.5" />
                                ) : (
                                  <Eye className="h-3.5 w-3.5" />
                                )}
                              </button>
                            </div>
                            <input
                              type={showVaultPw ? "text" : "password"}
                              value={vaultPw1}
                              onChange={(e) => {
                                setVaultPw1(e.target.value);
                                if (vaultErr) setVaultErr("");
                              }}
                              placeholder={t("vault.newPasswordPlaceholder")}
                              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                            />
                            <input
                              type={showVaultPw ? "text" : "password"}
                              value={vaultPw2}
                              onChange={(e) => {
                                setVaultPw2(e.target.value);
                                if (vaultErr) setVaultErr("");
                              }}
                              placeholder={t("vault.confirmPasswordPlaceholder")}
                              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                            />
                          </div>
                          {(pwTooShort || pwMismatch) && (
                            <p className="text-[11px] text-amber-400">
                              {pwTooShort ? t("vault.minLenError") : t("vault.mismatchError")}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={vaultBusy}
                              onClick={() => void handleLockVaultNow()}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-400 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-50 cursor-pointer zq-press"
                            >
                              {vaultAction === "lock" ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Lock className="h-3.5 w-3.5" />
                              )}
                              {t("vault.lockNowBtn")}
                            </button>
                            <button
                              type="button"
                              disabled={
                                vaultBusy ||
                                !vaultCurPw ||
                                vaultPw1.length < MIN_VAULT_PASSWORD_LEN ||
                                vaultPw1 !== vaultPw2
                              }
                              onClick={() => void handleChangeVaultPw()}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                            >
                              {vaultAction === "change" && (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              )}
                              {t("vault.changePasswordBtn")}
                            </button>
                            <button
                              type="button"
                              disabled={vaultBusy || !vaultCurPw}
                              onClick={() => void handleDisableVaultPw()}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                            >
                              {vaultAction === "disable" && (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              )}
                              {t("vault.disablePasswordBtn")}
                            </button>
                            {isTauri() && (
                              <button
                                type="button"
                                disabled={vaultBusy}
                                onClick={() => setConfirmVaultReset(true)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
                              >
                                {vaultAction === "reset" ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Trash2 className="h-3.5 w-3.5" />
                                )}
                                {t("vault.resetBtn")}
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Failed Attempt Limits & Cooldown Policy */}
                      <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/45 p-4 space-y-4">
                        <div className="flex items-start gap-2.5">
                          <Clock className="h-4 w-4 shrink-0 text-emerald-400 mt-0.5" />
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-zinc-100">
                              {t("vault.policyTitle")}
                            </div>
                            <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-400">
                              {t("vault.policyDesc")}
                            </p>
                          </div>
                        </div>

                        <div className="grid gap-4 lg:grid-cols-3">
                          {/* Max failed attempts */}
                          <div className="space-y-2">
                            <label className="block text-[11px] font-medium text-zinc-300">
                              {t("vault.maxAttemptsLabel")}
                            </label>
                            <input
                              type="number"
                              min={0}
                              max={50}
                              value={policyMaxAttempts}
                              disabled={vaultBusy}
                              onChange={(e) => {
                                const n = Math.max(0, Math.min(50, Number(e.target.value) || 0));
                                setPolicyMaxAttempts(n);
                              }}
                              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 outline-none focus:border-emerald-500/50 tabular-nums"
                            />
                            <div className="flex flex-wrap gap-1.5">
                              {[0, 5, 10, 15, 20].map((v) => (
                                <button
                                  key={v}
                                  type="button"
                                  disabled={vaultBusy}
                                  onClick={() => setPolicyMaxAttempts(v)}
                                  className={`rounded-md border px-2 py-0.5 text-[10px] font-medium cursor-pointer transition-colors ${
                                    policyMaxAttempts === v
                                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                                      : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                                  }`}
                                >
                                  {v === 0 ? t("vault.offOption") : `${v}`}
                                </button>
                              ))}
                            </div>
                            <p className="text-[10.5px] text-zinc-500">
                              {t("vault.maxAttemptsHint")}
                            </p>
                          </div>

                          {/* Cooldown trigger every N attempts */}
                          <div className="space-y-2">
                            <label className="block text-[11px] font-medium text-zinc-300">
                              {t("vault.cooldownEveryLabel")}
                            </label>
                            <input
                              type="number"
                              min={0}
                              max={20}
                              value={policyCooldownEvery}
                              disabled={vaultBusy}
                              onChange={(e) => {
                                const n = Math.max(0, Math.min(20, Number(e.target.value) || 0));
                                setPolicyCooldownEvery(n);
                              }}
                              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 outline-none focus:border-emerald-500/50 tabular-nums"
                            />
                            <div className="flex flex-wrap gap-1.5">
                              {[0, 1, 3, 5].map((v) => (
                                <button
                                  key={v}
                                  type="button"
                                  disabled={vaultBusy}
                                  onClick={() => setPolicyCooldownEvery(v)}
                                  className={`rounded-md border px-2 py-0.5 text-[10px] font-medium cursor-pointer transition-colors ${
                                    policyCooldownEvery === v
                                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                                      : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                                  }`}
                                >
                                  {v === 0
                                    ? t("vault.offOption")
                                    : t("vault.everyNAttempts", { count: v })}
                                </button>
                              ))}
                            </div>
                            <p className="text-[10.5px] text-zinc-500">
                              {t("vault.cooldownEveryHint")}
                            </p>
                          </div>

                          {/* Cooldown duration in seconds */}
                          <div className="space-y-2">
                            <label className="block text-[11px] font-medium text-zinc-300">
                              {t("vault.cooldownDurationLabel")}
                            </label>
                            <input
                              type="number"
                              min={10}
                              max={3600}
                              value={policyCooldownSecs}
                              disabled={vaultBusy || policyCooldownEvery === 0}
                              onChange={(e) => {
                                const n = Math.max(
                                  10,
                                  Math.min(3600, Number(e.target.value) || 60)
                                );
                                setPolicyCooldownSecs(n);
                              }}
                              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 outline-none focus:border-emerald-500/50 tabular-nums disabled:opacity-50"
                            />
                            <div className="flex flex-wrap gap-1.5">
                              {[
                                { s: 30, label: "30s" },
                                { s: 60, label: "1m" },
                                { s: 120, label: "2m" },
                                { s: 300, label: "5m" },
                              ].map((opt) => (
                                <button
                                  key={opt.s}
                                  type="button"
                                  disabled={vaultBusy || policyCooldownEvery === 0}
                                  onClick={() => setPolicyCooldownSecs(opt.s)}
                                  className={`rounded-md border px-2 py-0.5 text-[10px] font-medium cursor-pointer transition-colors disabled:opacity-50 ${
                                    policyCooldownSecs === opt.s
                                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                                      : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                                  }`}
                                >
                                  {opt.label}
                                </button>
                              ))}
                            </div>
                            <p className="text-[10.5px] text-zinc-500">
                              {t("vault.cooldownDurationHint")}
                            </p>
                          </div>
                        </div>

                        <div className="border-t border-zinc-800/70 pt-2">
                          <ToggleRow
                            label={t("vault.webUnlockDisabledLabel")}
                            hint={t("vault.webUnlockDisabledHint")}
                            checked={policyWebUnlockDisabled}
                            disabled={vaultBusy}
                            onChange={(v) => setPolicyWebUnlockDisabled(v)}
                          />
                        </div>

                        <div className="flex justify-end pt-1">
                          <button
                            type="button"
                            disabled={vaultBusy}
                            onClick={() => void handleSaveVaultPolicy()}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                          >
                            {vaultAction === "policy" ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Save className="h-3.5 w-3.5" />
                            )}
                            {t("vault.savePolicyBtn")}
                          </button>
                        </div>
                      </div>
                    </>
                  )}

                  {/* Protect Locked Folder Toggle & Auto-Lock Timeout */}
                  {(() => {
                    const hasPw = Boolean(vaultStatus?.hasPassword);
                    const protectOn = hasPw && form.lockedFolderProtectEnabled !== false;
                    return (
                      <div
                        className={`rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3.5 space-y-3 ${
                          !hasPw ? "opacity-75" : ""
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-zinc-100">
                              <Lock className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                              <span>{t("settings.lockedProtectTitle")}</span>
                            </div>
                            <p className="mt-0.5 text-[11px] text-zinc-400 leading-relaxed">
                              {t("settings.lockedProtectDesc")}
                            </p>
                            {!hasPw && (
                              <p className="mt-1 text-[11px] text-amber-300/90">
                                {t("settings.lockedProtectRequiresPw")}
                              </p>
                            )}
                          </div>
                          <button
                            type="button"
                            disabled={!hasPw || savingSettings}
                            onClick={() => {
                              const nextEnabled = form.lockedFolderProtectEnabled === false;
                              void save({ ...form, lockedFolderProtectEnabled: nextEnabled });
                            }}
                            aria-pressed={protectOn}
                            aria-label={t("settings.lockedProtectTitle")}
                            className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
                              !hasPw || savingSettings
                                ? "cursor-not-allowed opacity-50"
                                : "cursor-pointer"
                            } ${protectOn ? "bg-emerald-500" : "bg-zinc-700"}`}
                          >
                            <span
                              className={`block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                                protectOn ? "translate-x-[22px]" : "translate-x-[2px]"
                              }`}
                            />
                          </button>
                        </div>

                        {protectOn && (
                          <div className="border-t border-zinc-800/75 pt-3 space-y-2.5">
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-zinc-100">
                                {t("settings.lockedAutoLockTitle")}
                              </div>
                              <p className="mt-0.5 text-[11px] text-zinc-400">
                                {t("settings.lockedAutoLockDesc")}
                              </p>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <input
                                type="number"
                                min={0}
                                max={3600}
                                value={form.lockedFolderAutoLockSecs ?? 60}
                                onChange={(e) => {
                                  const raw = Number(e.target.value);
                                  const n = Number.isFinite(raw)
                                    ? Math.max(0, Math.min(3600, Math.floor(raw)))
                                    : 60;
                                  patchForm({ ...form, lockedFolderAutoLockSecs: n });
                                }}
                                className="w-28 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 outline-none focus:border-emerald-500/50 tabular-nums"
                              />
                              <div className="flex flex-wrap gap-1.5">
                                {[
                                  { s: 0, label: t("settings.lockedAutoLockInstant") },
                                  { s: 30, label: "30s" },
                                  { s: 60, label: "60s" },
                                  { s: 300, label: "5m" },
                                ].map((opt) => (
                                  <button
                                    key={opt.s}
                                    type="button"
                                    onClick={() =>
                                      patchForm({ ...form, lockedFolderAutoLockSecs: opt.s })
                                    }
                                    className={`rounded-md border px-2 py-1 text-[10.5px] font-medium cursor-pointer transition-colors ${
                                      (form.lockedFolderAutoLockSecs ?? 60) === opt.s
                                        ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                                        : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                                    }`}
                                  >
                                    {opt.label}
                                  </button>
                                ))}
                              </div>
                              {dirty && (
                                <button
                                  type="button"
                                  onClick={() => void save()}
                                  className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer zq-press"
                                >
                                  <Save className="h-3.5 w-3.5" />
                                  {t("settings.lockedAutoLockSave")}
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {vaultMsg && (
                    <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                      {vaultMsg}
                    </div>
                  )}
                  {vaultErr && (
                    <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                      {vaultErr}
                    </div>
                  )}
                </div>
              )}
            </SectionCard>
          )}

          {/* TAB 6: UPDATES & SYSTEM */}
          {activeTab === "about" && (
            <>
              <SectionCard
                icon={<RefreshCw className="h-4 w-4 text-emerald-400" />}
                title={t("settings.updatesTitle")}
                description={t("settings.updatesDesc")}
                right={
                  tools?.appVersion ? (
                    <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-zinc-200">
                      v{tools.appVersion}
                    </span>
                  ) : undefined
                }
              >
                <div className="space-y-3 text-xs">
                  {isDesktop && (
                    <ToggleRow
                      label={t("settings.autoCheckUpdates")}
                      hint={t("settings.autoCheckUpdatesHint")}
                      checked={form.autoCheckUpdates !== false}
                      onChange={(v) => {
                        const updated: AppSettings = { ...form, autoCheckUpdates: v };
                        setForm(updated);
                        void save(updated);
                      }}
                    />
                  )}

                  <div className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-800/80 bg-zinc-900/45 px-3.5 py-2.5 text-zinc-400">
                    <span>
                      {t("update.versionLabel")}{" "}
                      <span className="font-mono text-zinc-100">
                        v{tools?.appVersion || "—"}
                      </span>
                    </span>
                    {isDesktop && (updateCheckState?.status === "checking" || checkingUpdate ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-sky-400">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        {t("update.checking")}
                      </span>
                    ) : updateCheckState?.status === "available" && updateInfo?.hasUpdate ? (
                      <>
                        <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                          {t("update.badgeNew", { version: `v${updateInfo.latestVersion}` })}
                        </span>
                        {onOpenUpdate && (
                          <button
                            type="button"
                            onClick={onOpenUpdate}
                            className="text-[11px] font-medium text-emerald-400 hover:underline cursor-pointer"
                          >
                            {t("update.viewUpdate")}
                          </button>
                        )}
                      </>
                    ) : updateCheckState?.status === "up_to_date" ? (
                      <span className="text-[11px] text-emerald-400">
                        {t("update.statusUpToDate", {
                          version: `v${tools?.appVersion || ""}`,
                        })}
                      </span>
                    ) : updateCheckState?.status === "error" ? (
                      <span className="text-[11px] text-rose-400">
                        {t("update.statusError", { error: updateCheckState.error || "Unknown" })}
                      </span>
                    ) : updateInfo?.hasUpdate ? (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                        {t("update.badgeNew", { version: `v${updateInfo.latestVersion}` })}
                      </span>
                    ) : updateMsg ? (
                      <span className="text-[11px] text-emerald-400">{updateMsg}</span>
                    ) : null)}
                    {isDesktop && updateCheckState?.checkedAtMs && (
                      <span className="ml-auto text-[11px] text-zinc-500">
                        {t("update.lastChecked", {
                          time: new Date(updateCheckState.checkedAtMs).toLocaleTimeString(),
                        })}
                      </span>
                    )}
                  </div>

                  {isDesktop && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                    {onCheckUpdates && (
                      <button
                        type="button"
                        disabled={
                          checkingUpdate ||
                          reinstalling ||
                          updateCheckState?.status === "checking"
                        }
                        onClick={async () => {
                          setCheckingUpdate(true);
                          setUpdateMsg("");
                          try {
                            const info = await onCheckUpdates();
                            if (info && !info.hasUpdate) {
                              setUpdateMsg(
                                t("update.upToDate", { version: `v${info.currentVersion}` })
                              );
                            }
                          } finally {
                            setCheckingUpdate(false);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer disabled:opacity-50 zq-press"
                      >
                        {checkingUpdate || updateCheckState?.status === "checking" ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3.5 w-3.5" />
                        )}
                        {checkingUpdate || updateCheckState?.status === "checking"
                          ? t("update.checking")
                          : t("update.checkButton")}
                      </button>
                    )}

                    {onReinstall && (
                      <button
                        type="button"
                        disabled={reinstalling || checkingUpdate}
                        onClick={async () => {
                          setReinstalling(true);
                          try {
                            await onReinstall();
                          } finally {
                            setReinstalling(false);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800 cursor-pointer disabled:opacity-50 zq-press"
                      >
                        {reinstalling ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                        ) : (
                          <Download className="h-3.5 w-3.5 text-emerald-400" />
                        )}
                        {reinstalling
                          ? t("update.reinstallFetching")
                          : t("update.reinstallButton")}
                      </button>
                    )}
                    </div>
                  )}
                </div>
              </SectionCard>

              {tools && (
                <SectionCard
                  icon={<Wrench className="h-4 w-4 text-emerald-400" />}
                  title={t("settings.statusTitle")}
                >
                  <div className="grid gap-3 sm:grid-cols-2 text-xs">
                    <div className="flex items-center justify-between rounded-xl border border-zinc-800/80 bg-zinc-900/45 px-3.5 py-2.5">
                      <span className="text-zinc-400">{t("settings.uploadEngine")}</span>
                      <span
                        className={`font-medium ${
                          tools.gotohpPath ? "text-emerald-400" : "text-rose-400"
                        }`}
                      >
                        {tools.gotohpPath ? t("settings.ready") : t("settings.missing")}
                      </span>
                    </div>
                    <div className="flex items-center justify-between rounded-xl border border-zinc-800/80 bg-zinc-900/45 px-3.5 py-2.5">
                      <span className="text-zinc-400">{t("settings.metadataTool")}</span>
                      <span
                        className={`font-medium ${
                          tools.exiftoolVersion ? "text-emerald-400" : "text-amber-400"
                        }`}
                      >
                        {tools.exiftoolVersion
                          ? `ExifTool ${tools.exiftoolVersion}`
                          : t("settings.notInstalled")}
                      </span>
                    </div>
                  </div>
                </SectionCard>
              )}

              <SectionCard
                icon={<HelpCircle className="h-4 w-4 text-emerald-400" />}
                title={t("settings.helpToolsTitle")}
              >
                <div className="flex flex-wrap items-center gap-2">
                  {onStartTour && (
                    <button
                      type="button"
                      onClick={onStartTour}
                      className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                    >
                      <HelpCircle className="h-3.5 w-3.5 text-emerald-400" />{" "}
                      {t("settings.replayTour")}
                    </button>
                  )}
                  {onOpenWizard && (
                    <button
                      type="button"
                      onClick={onOpenWizard}
                      className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                    >
                      <Sparkles className="h-3.5 w-3.5 text-emerald-400" />{" "}
                      {t("settings.openWizard")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void bridge.openExternalUrl(buildBlankBugReportUrl())}
                    className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                  >
                    <Bug className="h-3.5 w-3.5 text-emerald-400" /> {t("settings.reportBug")}
                  </button>
                  {isTauri() && (
                    <button
                      type="button"
                      onClick={() => void bridge.revealLogFile()}
                      className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-zinc-400" />{" "}
                      {t("settings.openLogs")}
                    </button>
                  )}
                </div>
              </SectionCard>
            </>
          )}
        </div>
      </div>

      {/* Sticky Unsaved Changes Bar across all tabs */}
      {(dirty || savedMsg) && (
        <div className="sticky bottom-3 z-20 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-700/80 bg-zinc-950/92 px-4 py-3 shadow-2xl backdrop-blur-xl zq-animate-toast">
          <span className={`text-xs font-medium ${dirty ? "text-amber-300" : "text-emerald-400"}`}>
            {dirty ? t("settings.unsavedChanges") : savedMsg}
          </span>
          {dirty && (
            <button
              type="button"
              disabled={savingSettings}
              onClick={() => void save()}
              className="flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
            >
              {savingSettings ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}{" "}
              {t("common.save")}
            </button>
          )}
        </div>
      )}

      {/* Confirmation Dialogs */}
      <ConfirmDialog
        open={confirmDeleteHost}
        title={t("settings.confirmDeleteHostTitle")}
        description={t("settings.confirmDeleteHostDesc")}
        confirmLabel={t("settings.confirmDeleteHostBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmDeleteHost(false)}
        onConfirm={() => {
          setConfirmDeleteHost(false);
          patchForm({ ...form, deleteFromHost: true });
        }}
      />

      <ConfirmDialog
        open={confirmAutoEmptyTrash}
        title={t("settings.confirmAutoEmptyTrashTitle")}
        description={t("settings.confirmAutoEmptyTrashDesc")}
        confirmLabel={t("settings.confirmAutoEmptyTrashBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmAutoEmptyTrash(false)}
        onConfirm={() => {
          setConfirmAutoEmptyTrash(false);
          patchForm({ ...form, reclaimAutoEmptyTrash: true });
        }}
      />

      <ConfirmDialog
        open={clearScopeConfirm !== null}
        title={t("settings.confirmClearCacheTitle")}
        description={
          clearScopeConfirm?.accountEmail
            ? t("settings.confirmClearAccountCacheDesc", {
                account: clearScopeConfirm.accountLabel || clearScopeConfirm.accountEmail,
              })
            : t("settings.confirmClearCacheDesc", {
                target:
                  clearScopeConfirm?.scope === "thumbs"
                    ? t("settings.cacheThumbs").toLowerCase()
                    : clearScopeConfirm?.scope === "media"
                      ? t("settings.cacheMedia").toLowerCase()
                      : clearScopeConfirm?.scope === "metadata"
                        ? t("settings.cacheMetadata").toLowerCase()
                        : t("settings.cacheAllTarget"),
              })
        }
        confirmLabel={t("settings.confirmClearCacheBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setClearScopeConfirm(null)}
        onConfirm={() => void handleClearCacheConfirm()}
      />

      <ConfirmDialog
        open={confirmVaultReset}
        title={t("vault.confirmResetTitle")}
        description={t("vault.confirmResetDesc")}
        confirmLabel={t("vault.confirmResetBtn")}
        cancelLabel={t("common.no")}
        danger
        requireConfirmText={t("vault.confirmPhrase")}
        confirmPrompt={t("vault.confirmPhrasePrompt", { phrase: t("vault.confirmPhrase") })}
        onCancel={() => setConfirmVaultReset(false)}
        onConfirm={() => void handleResetVault()}
      />

      <ConfirmDialog
        open={confirmDisableEncryption}
        title={t("vault.confirmDisableTitle")}
        description={t("vault.confirmDisableDesc")}
        confirmLabel={t("vault.confirmDisableBtn")}
        cancelLabel={t("common.no")}
        danger
        requirePassword={Boolean(vaultStatus?.hasPassword)}
        requireConfirmText={t("vault.confirmPhrase")}
        confirmPrompt={t("vault.disableConfirmPrompt", { phrase: t("vault.confirmPhrase") })}
        onCancel={() => setConfirmDisableEncryption(false)}
        onConfirm={(pw) => void handleDisableEncryption(pw)}
      />
    </div>
  );
}
