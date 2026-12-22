import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Bell, Bug, Check, Copy, FolderOpen, Gauge, Globe, HardDrive, HelpCircle, Languages, Loader2, Lock, Minus, Moon, Palette, Plus, RefreshCw, RotateCcw, Save, Settings, Shield, Smartphone, Sparkles, Sun, Trash2, UploadCloud, Wrench } from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { buildBlankBugReportUrl } from "../lib/errorReporter";
import { formatBytes } from "../lib/format";
import { useI18n, type Language, type ThemeMode } from "../lib/i18n";
import type { AppSettings, CacheStats, ToolsStatus, UpdateCheckState, UpdateInfo, VaultStatus } from "../lib/types";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { InlineErrorAlert } from "../components/ErrorBanner";
import { SettingsPageSkeleton } from "../components/PageSkeletons";
import { QrCodeSvg } from "../components/QrCodeSvg";

interface SettingsPageProps {
  isActive?: boolean;
  settings: AppSettings | null;
  onSaved: (s: AppSettings) => void;
  updateInfo?: UpdateInfo | null;
  updateCheckState?: UpdateCheckState;
  onOpenUpdate?: () => void;
  onCheckUpdates?: () => Promise<UpdateInfo | null>;
  onStartTour?: () => void;
  onOpenWizard?: () => void;
  vaultStatus?: VaultStatus | null;
  onVaultStatusChange?: (status: VaultStatus) => void;
}

function ToggleRow({
  label,
  hint,
  checked,
  disabled,
  indent,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  indent?: boolean;
  onChange: (val: boolean) => void;
}) {
  return (
    <div
      className={`flex items-center justify-between gap-4 py-2 ${
        indent ? "pl-6" : ""
      } ${disabled ? "opacity-45" : ""}`}
    >
      <div>
        <div className="text-sm font-medium text-zinc-100">{label}</div>
        {hint && <div className="text-[11px] text-zinc-500">{hint}</div>}
      </div>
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
  onStartTour,
  onOpenWizard,
  vaultStatus: vaultStatusProp,
  onVaultStatusChange,
}: SettingsPageProps) {
  const { lang, setLang, theme, setTheme, t } = useI18n();
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [selectedLanIp, setSelectedLanIp] = useState("");
  const [qrUrlCopied, setQrUrlCopied] = useState(false);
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

  useEffect(() => {
    let timer: number | undefined;
    const focusBandwidth = () => {
      const el = document.getElementById("settings-bandwidth");
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      setBandwidthHighlighted(true);
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => setBandwidthHighlighted(false), 1800);
    };

    const consumePending = () => {
      if (!isActive) return;
      try {
        if (sessionStorage.getItem("zq_settings_focus") === "bandwidth") {
          sessionStorage.removeItem("zq_settings_focus");
          window.requestAnimationFrame(() => window.setTimeout(focusBandwidth, 60));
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
        window.requestAnimationFrame(() => window.setTimeout(focusBandwidth, 60));
      }
    };
    window.addEventListener("zq:focus-settings-section", onFocusEvent);
    return () => {
      window.removeEventListener("zq:focus-settings-section", onFocusEvent);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [isActive]);
  const [savingSettings, setSavingSettings] = useState(false);
  const [clearScopeConfirm, setClearScopeConfirm] = useState<{
    scope: "all" | "thumbs" | "media" | "metadata";
    accountEmail?: string;
    accountLabel?: string;
  } | null>(null);
  const [savedMsg, setSavedMsg] = useState("");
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
  const [vaultAction, setVaultAction] = useState<
    null | "enable" | "change" | "disable" | "lock" | "reset"
  >(null);
  const vaultBusy = vaultAction !== null;
  const [vaultMsg, setVaultMsg] = useState("");
  const [vaultErr, setVaultErr] = useState("");
  const [confirmVaultReset, setConfirmVaultReset] = useState(false);

  useEffect(() => {
    if (vaultStatusProp) setVaultStatus(vaultStatusProp);
  }, [vaultStatusProp]);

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
    if (vaultPw1.length < 4) {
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
    if (vaultPw1.length < 4) {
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
            }
          : settings
      );
    }
  }, [settings]);

  useEffect(() => {
    if (!isActive) return;
    bridge.toolsStatus().then(setTools).catch(() => {});
    bridge
      .getCacheStats()
      .then((cs) => {
        setCacheStats(cs);
        setCachePathInput(cs.path);
      })
      .catch(() => {});
  }, [isActive]);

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
      setCacheError(t("settings.cacheMoveFailed", { error: e instanceof Error ? e.message : String(e) }));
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

  return (
    <div className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 sm:pb-8 space-y-4 sm:space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-5">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
            <Settings className="h-4 w-4 sm:h-5 sm:w-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
              {t("nav.settings")}
            </h2>
            <p className="mt-0.5 text-xs text-zinc-400">
              {t("settings.pageSubtitle")}
            </p>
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

      {/* Appearance & Language */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4">
        <div className="flex items-center gap-2 pb-2 border-b border-zinc-800/80">
          <Palette className="h-4 w-4 text-emerald-400" />
          <div>
            <h2 className="text-base font-semibold text-zinc-100">{t("settings.appearanceTitle")}</h2>
            <p className="text-xs text-zinc-500">{t("settings.appearanceDesc")}</p>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-3">
            <span className="text-sm font-medium text-zinc-100">{t("settings.themeLabel")}</span>
            <div className="inline-flex rounded-lg border border-zinc-700 bg-zinc-950 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => applyTheme("light")}
                className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium cursor-pointer ${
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
                className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium cursor-pointer ${
                  theme === "dark"
                    ? "bg-emerald-500 text-zinc-950"
                    : "text-zinc-400 hover:text-zinc-100"
                }`}
              >
                <Moon className="h-3.5 w-3.5" /> {t("settings.themeDark")}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-3">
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
      </div>

      {/* gotohp-style Upload Options */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-2 border-b border-zinc-800/80">
          <h2 className="flex items-center gap-2 text-base font-semibold text-zinc-100">
            <UploadCloud className="h-4 w-4 text-emerald-400" />
            {t("settings.uploadOptions")}
          </h2>
          <div className="flex items-center gap-3">
            <span className="text-xs text-zinc-400">{t("settings.uploadThreads")}</span>
            <div className="flex items-center rounded-xl border border-emerald-500/40 bg-zinc-900">
              <button
                type="button"
                onClick={() =>
                  patchForm({ ...form, uploadThreads: Math.max(1, form.uploadThreads - 1) })
                }
                className="px-2.5 py-1.5 text-zinc-300 hover:text-zinc-100 cursor-pointer"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <span className="w-8 text-center text-xs font-semibold text-zinc-100">
                {form.uploadThreads}
              </span>
              <button
                type="button"
                onClick={() =>
                  patchForm({ ...form, uploadThreads: Math.min(16, form.uploadThreads + 1) })
                }
                className="px-2.5 py-1.5 text-zinc-300 hover:text-zinc-100 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>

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
          <ToggleRow
            label={t("settings.disableFilter")}
            checked={form.disableUnsupportedFilter}
            onChange={(v) => patchForm({ ...form, disableUnsupportedFilter: v })}
          />
          <ToggleRow
            label={t("settings.dateFromFilename")}
            checked={form.dateFromFilename}
            onChange={(v) => patchForm({ ...form, dateFromFilename: v })}
          />
          <ToggleRow
            label={t("settings.deleteFromHost")}
            hint={t("settings.deleteFromHostHint")}
            checked={form.deleteFromHost}
            onChange={(v) => {
              if (v) setConfirmDeleteHost(true);
              else patchForm({ ...form, deleteFromHost: false });
            }}
          />
          <ToggleRow
            label={t("settings.autoSyncFolders")}
            hint={t("settings.autoSyncFoldersHint")}
            checked={form.autoSyncEnabled}
            onChange={(v) => patchForm({ ...form, autoSyncEnabled: v })}
          />
          <ToggleRow
            label={t("settings.autoStart")}
            hint={t("settings.autoStartHint")}
            checked={form.autoStartEnabled}
            onChange={(v) => patchForm({ ...form, autoStartEnabled: v })}
          />
          <div className="flex items-center justify-between gap-4 py-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-sm font-medium text-zinc-100">
                <Bell className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                <span>{t("settings.osNotifications")}</span>
              </div>
              <div className="text-[11px] text-zinc-500">{t("settings.osNotificationsHint")}</div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {isTauri() && (
                <button
                  type="button"
                  disabled={form.osNotificationsEnabled === false}
                  onClick={() => {
                    void bridge
                      .sendTestNotification()
                      .then(() => setSavedMsg(t("settings.testNotificationSent")))
                      .catch(() => {});
                  }}
                  className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 cursor-pointer zq-press"
                >
                  {t("settings.testNotification")}
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  patchForm({
                    ...form,
                    osNotificationsEnabled: form.osNotificationsEnabled === false,
                  })
                }
                className={`relative h-6 w-11 shrink-0 rounded-full transition-colors cursor-pointer ${
                  form.osNotificationsEnabled !== false ? "bg-emerald-500" : "bg-zinc-700"
                }`}
              >
                <span
                  className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white transition-transform ${
                    form.osNotificationsEnabled !== false ? "translate-x-5" : ""
                  }`}
                />
              </button>
            </div>
          </div>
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

        <div className="grid gap-4 pt-3 sm:grid-cols-3 text-xs border-t border-zinc-800/80">
          <label className="space-y-1.5 sm:col-span-2">
            <span className="text-zinc-400">{t("settings.proxyUrl")}</span>
            <input
              value={form.proxyUrl}
              onChange={(e) => patchForm({ ...form, proxyUrl: e.target.value })}
              placeholder="http://127.0.0.1:7890"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-emerald-500/50"
            />
          </label>
          <label className="space-y-1.5">
            <span className="text-zinc-400">{t("settings.timezone")}</span>
            <input
              type="number"
              value={form.defaultTimezoneOffsetHours}
              onChange={(e) =>
                patchForm({ ...form, defaultTimezoneOffsetHours: Number(e.target.value) || 0 })
              }
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-emerald-500/50"
            />
          </label>
        </div>

        {/* Download / Upload Bandwidth Limits */}
        <div
          id="settings-bandwidth"
          className={`pt-4 border-t border-zinc-800/80 space-y-3 rounded-xl transition-all duration-300 ${
            bandwidthHighlighted ? "ring-2 ring-amber-400/70 bg-amber-500/5 p-3 -mx-3" : ""
          }`}
        >
          <div className="flex items-start gap-2">
            <Gauge className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-zinc-100">
                {t("settings.bandwidthTitle")}
              </div>
              <p className="text-[11px] text-zinc-500">{t("settings.bandwidthDesc")}</p>
            </div>
          </div>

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
                  onChangeKbps: (v: number) => patchForm({ ...form, downloadLimitKbps: v }),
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
        </div>
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Globe className="h-4 w-4 text-emerald-400 shrink-0" />
            <div>
              <h2 className="text-base font-semibold text-zinc-100">{t("settings.webAccess")}</h2>
              <p className="text-xs text-zinc-400">{t("settings.webAccessDesc")}</p>
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs font-medium text-zinc-200 cursor-pointer">
            <input
              type="checkbox"
              checked={form.webEnabled}
              onChange={(e) => patchForm({ ...form, webEnabled: e.target.checked })}
            />
            {t("common.on")}
          </label>
        </div>

        <div className="grid gap-4 sm:grid-cols-3 text-xs">
          <label className="space-y-1.5">
            <span className="text-zinc-400">{t("settings.host")}</span>
            <input
              value={form.webHost}
              onChange={(e) => patchForm({ ...form, webHost: e.target.value })}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none"
            />
          </label>
          <label className="space-y-1.5">
            <span className="text-zinc-400">{t("settings.port")}</span>
            <input
              type="number"
              value={form.webPort}
              onChange={(e) => patchForm({ ...form, webPort: Number(e.target.value) || 47821 })}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none"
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
                  const tok = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
                  patchForm({ ...form, webToken: tok });
                }}
                className="shrink-0 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                {t("settings.generate")}
              </button>
            </div>
          </label>
        </div>

        {form.webEnabled && (() => {
          const lanIps = tools?.lanIps || [];
          const isBindAll = form.webHost.trim() === "0.0.0.0" || form.webHost.trim() === "::" || !form.webHost.trim();
          const isLoopback = form.webHost.trim() === "127.0.0.1" || form.webHost.trim() === "localhost";
          const activeHost = isBindAll
            ? (selectedLanIp && lanIps.includes(selectedLanIp) ? selectedLanIp : lanIps[0] || "127.0.0.1")
            : form.webHost.trim();
          const tok = form.webToken.trim();
          const connectUrl = `http://${activeHost}:${form.webPort || 47821}${tok ? `/?token=${encodeURIComponent(tok)}` : ""}`;

          return (
            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 overflow-hidden">
              <QrCodeSvg value={connectUrl} size={132} />
              <div className="w-full min-w-0 flex-1 space-y-2 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-zinc-100">
                  <Smartphone className="h-4 w-4 text-emerald-400 shrink-0" />
                  {t("settings.qrTitle")}
                </div>
                <p className="text-zinc-400">{t("settings.qrDesc")}</p>
                {isBindAll && lanIps.length > 1 && (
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
      </div>

      {/* Storage & Unified Cache */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-zinc-800/80">
          <div className="flex items-center gap-2">
            <HardDrive className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="text-base font-semibold text-zinc-100">{t("settings.cacheTitle")}</h2>
              <p className="text-xs text-zinc-500">{t("settings.cacheDesc")}</p>
            </div>
          </div>
          {cacheStats && (
            <span className="text-xs font-medium text-zinc-300 tabular-nums">
              {t("settings.cacheUsage", {
                used: formatBytes(cacheStats.totalBytes),
                max: formatBytes((Number(form.cacheMaxSizeMb) || cacheStats.maxSizeMb) * 1024 * 1024),
                files: cacheStats.totalFiles.toLocaleString(),
              })}
            </span>
          )}
        </div>

        {cacheStats && (() => {
          const maxBytes = Math.max(1, (Number(form.cacheMaxSizeMb) || cacheStats.maxSizeMb) * 1024 * 1024);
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
            const color = acc.isLegacy ? "bg-zinc-500" : accountColors[idx % accountColors.length];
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
                    const displayName = acc.isLegacy ? t("settings.cacheLegacyBucket") : acc.email;
                    const accTotal = Math.max(1, acc.totalBytes);
                    const accThumbsPct = acc.totalBytes > 0 ? (acc.thumbsBytes / accTotal) * 100 : 0;
                    const accMediaPct = acc.totalBytes > 0 ? (acc.mediaBytes / accTotal) * 100 : 0;
                    const accMetaPct = acc.totalBytes > 0 ? (acc.metadataBytes / accTotal) * 100 : 0;
                    return (
                      <div
                        key={acc.email}
                        className="rounded-xl border border-zinc-800 bg-zinc-900/50 px-3 py-2.5 text-xs space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${color}`} />
                            <span className="truncate font-medium text-zinc-100" title={displayName}>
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
                              {formatBytes(acc.totalBytes)} · {acc.totalFiles.toLocaleString()}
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
                            {t("settings.cacheThumbs")}: <span className="text-zinc-300">{formatBytes(acc.thumbsBytes)}</span>
                            <span className="text-zinc-500">({acc.thumbsFiles.toLocaleString()})</span>
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <span className="h-1.5 w-1.5 rounded-full bg-sky-500" />
                            {t("settings.cacheMedia")}: <span className="text-zinc-300">{formatBytes(acc.mediaBytes)}</span>
                            <span className="text-zinc-500">({acc.mediaFiles.toLocaleString()})</span>
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                            {t("settings.cacheMetadata")}: <span className="text-zinc-300">{formatBytes(acc.metadataBytes)}</span>
                            <span className="text-zinc-500">({acc.metadataFiles.toLocaleString()})</span>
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

        <div className="space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-zinc-400">{t("settings.cacheFolder")}</span>
            {cacheStats && cacheStats.path === cacheStats.defaultPath && (
              <span className="text-[11px] text-zinc-500">{t("settings.cacheDefaultHint")}</span>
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
                {changingCacheDir && <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />}
                {t("settings.applyFolder")}
              </button>
            )}
            {isTauri() && (
              <button
                type="button"
                onClick={() => void bridge.openCacheDir()}
                className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                <FolderOpen className="h-3.5 w-3.5 text-zinc-400" /> {t("settings.openFolder")}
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
            <label className="space-y-1.5 w-full sm:w-48">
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
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-emerald-400" />
            <div>
              <h3 className="text-sm font-semibold text-zinc-100">{t("vault.sectionTitle")}</h3>
              <p className="text-[11px] text-zinc-500">{t("vault.sectionDesc")}</p>
            </div>
          </div>
          {vaultStatus && (
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                vaultStatus.hasPassword
                  ? "border-amber-500/35 bg-amber-500/15 text-amber-300"
                  : "border-emerald-500/35 bg-emerald-500/15 text-emerald-300"
              }`}
            >
              <Lock className="h-2.5 w-2.5" />
              {vaultStatus.hasPassword ? t("vault.modePassword") : t("vault.modeBasic")}
            </span>
          )}
        </div>

        {vaultStatus && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3 text-[11px] text-zinc-400 space-y-1">
              <div className="font-mono text-zinc-300">
                {vaultStatus.cipher} · {vaultStatus.kdf}
              </div>
              <p>{vaultStatus.hasPassword ? t("vault.passwordHint") : t("vault.basicHint")}</p>
            </div>

            {!vaultStatus.hasPassword ? (
              <div className="grid gap-2 sm:grid-cols-2">
                <input
                  type="password"
                  value={vaultPw1}
                  onChange={(e) => setVaultPw1(e.target.value)}
                  placeholder={t("vault.newPasswordPlaceholder")}
                  className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                />
                <input
                  type="password"
                  value={vaultPw2}
                  onChange={(e) => setVaultPw2(e.target.value)}
                  placeholder={t("vault.confirmPasswordPlaceholder")}
                  className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                />
                <div className="sm:col-span-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={vaultBusy || !vaultPw1 || !vaultPw2}
                    onClick={() => void handleEnableVaultPw()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                  >
                    {vaultAction === "enable" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Lock className="h-3.5 w-3.5" />
                    )}
                    {t("vault.enablePasswordBtn")}
                  </button>
                  <button
                    type="button"
                    disabled={vaultBusy}
                    onClick={() => setConfirmVaultReset(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
                  >
                    {vaultAction === "reset" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" />
                    )}
                    {t("vault.resetBtn")}
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="grid gap-2 sm:grid-cols-3">
                  <input
                    type="password"
                    value={vaultCurPw}
                    onChange={(e) => setVaultCurPw(e.target.value)}
                    placeholder={t("vault.currentPasswordPlaceholder")}
                    className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                  />
                  <input
                    type="password"
                    value={vaultPw1}
                    onChange={(e) => setVaultPw1(e.target.value)}
                    placeholder={t("vault.newPasswordPlaceholder")}
                    className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                  />
                  <input
                    type="password"
                    value={vaultPw2}
                    onChange={(e) => setVaultPw2(e.target.value)}
                    placeholder={t("vault.confirmPasswordPlaceholder")}
                    className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={vaultBusy}
                    onClick={() => void handleLockVaultNow()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-50 cursor-pointer"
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
                    disabled={vaultBusy || !vaultCurPw || !vaultPw1 || !vaultPw2}
                    onClick={() => void handleChangeVaultPw()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                  >
                    {vaultAction === "change" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {t("vault.changePasswordBtn")}
                  </button>
                  <button
                    type="button"
                    disabled={vaultBusy || !vaultCurPw}
                    onClick={() => void handleDisableVaultPw()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                  >
                    {vaultAction === "disable" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {t("vault.disablePasswordBtn")}
                  </button>
                  <button
                    type="button"
                    disabled={vaultBusy}
                    onClick={() => setConfirmVaultReset(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
                  >
                    {vaultAction === "reset" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" />
                    )}
                    {t("vault.resetBtn")}
                  </button>
                </div>
              </div>
            )}

            {vaultMsg && <div className="text-xs text-emerald-400">{vaultMsg}</div>}
            {vaultErr && <div className="text-xs text-rose-400">{vaultErr}</div>}
          </div>
        )}
      </div>

      {tools && (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 text-xs space-y-2 text-zinc-400">
          <div className="flex items-center gap-2 font-semibold text-zinc-200 mb-2">
            <Wrench className="h-4 w-4 text-emerald-400" /> {t("settings.statusTitle")}
          </div>
          <div>
            {t("settings.uploadEngine")}{" "}
            <span className="text-zinc-200">
              {tools.gotohpPath ? t("settings.ready") : t("settings.missing")}
            </span>
          </div>
          <div>
            {t("settings.metadataTool")}{" "}
            <span className="text-zinc-200">
              {tools.exiftoolVersion ? `ExifTool ${tools.exiftoolVersion}` : t("settings.notInstalled")}
            </span>
          </div>
          <div className="pt-1 border-t border-zinc-800/70">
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
          </div>
          {tools.appVersion && (
            <div className="flex flex-wrap items-center gap-2">
              <span>
                {t("update.versionLabel")}{" "}
                <span className="font-mono text-zinc-200">v{tools.appVersion}</span>
              </span>
              {updateCheckState?.status === "checking" || checkingUpdate ? (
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
                  {t("update.statusUpToDate", { version: `v${tools.appVersion}` })}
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
              ) : null}
              {updateCheckState?.checkedAtMs && (
                <span className="text-[11px] text-zinc-500">
                  {t("update.lastChecked", {
                    time: new Date(updateCheckState.checkedAtMs).toLocaleTimeString(),
                  })}
                </span>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-2">
            {onCheckUpdates && (
              <button
                type="button"
                disabled={checkingUpdate || updateCheckState?.status === "checking"}
                onClick={async () => {
                  setCheckingUpdate(true);
                  setUpdateMsg("");
                  try {
                    const info = await onCheckUpdates();
                    if (info && !info.hasUpdate) {
                      setUpdateMsg(t("update.upToDate", { version: `v${info.currentVersion}` }));
                    }
                  } finally {
                    setCheckingUpdate(false);
                  }
                }}
                className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
              >
                {checkingUpdate || updateCheckState?.status === "checking" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5 text-emerald-400" />
                )}
                {checkingUpdate || updateCheckState?.status === "checking"
                  ? t("update.checking")
                  : t("update.checkButton")}
              </button>
            )}
            {onStartTour && (
              <button
                type="button"
                onClick={onStartTour}
                className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                <HelpCircle className="h-3.5 w-3.5 text-emerald-400" /> {t("settings.replayTour")}
              </button>
            )}
            {onOpenWizard && (
              <button
                type="button"
                onClick={onOpenWizard}
                className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5 text-emerald-400" /> {t("settings.openWizard")}
              </button>
            )}
            <button
              type="button"
              onClick={() => void bridge.openExternalUrl(buildBlankBugReportUrl())}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              <Bug className="h-3.5 w-3.5 text-emerald-400" /> {t("settings.reportBug")}
            </button>
            {isTauri() && (
              <button
                type="button"
                onClick={() => void bridge.revealLogFile()}
                className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                <FolderOpen className="h-3.5 w-3.5 text-zinc-400" /> {t("settings.openLogs")}
              </button>
            )}
          </div>
        </div>
      )}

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
                        : lang === "vi"
                          ? "toàn bộ"
                          : "all cached",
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
        onCancel={() => setConfirmVaultReset(false)}
        onConfirm={() => void handleResetVault()}
      />
    </div>
  );
}
