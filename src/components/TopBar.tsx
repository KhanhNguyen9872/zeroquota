import { useEffect, useState } from "react";
import { ChevronRight, Globe, HelpCircle, KeyRound, Loader2, Maximize2, Menu, Minimize2, Monitor, Moon, RefreshCw, Router, Sun, Trash2, Upload } from "lucide-react";
import { getPwaHubUrl, isTauri } from "../lib/bridge";
import { formatBytes, resolveQuotaBar } from "../lib/format";
import { useI18n, type Language, type ThemeMode } from "../lib/i18n";
import type {
  AccountRecord,
  AppSettings,
  LiveActivity,
  PageId,
  QuotaDetails,
  StorageQuota,
} from "../lib/types";

interface TopBarProps {
  activeAccount: AccountRecord | null;
  quota: StorageQuota;
  quotaDetails: QuotaDetails | null;
  settings: AppSettings | null;
  syncing: boolean;
  syncLabel?: string;
  online: boolean;
  activePage?: PageId;
  liveActivity?: LiveActivity;
  onNavigate?: (p: PageId) => void;
  onSyncLibrary: () => void;
  onQuickUpload: () => void;
  onOpenQuotaDetails: () => void;
  onOpenWebToken?: () => void;
  onOpenHub?: () => void;
  hasWebToken?: boolean;
  onStartTour?: () => void;
  onOpenMenu: () => void;
  onChangeTheme?: (next: ThemeMode) => void;
  onChangeLang?: (next: Language) => void;
}

export function TopBar({
  activeAccount,
  quota,
  quotaDetails,
  settings,
  syncing,
  syncLabel,
  online,
  activePage,
  liveActivity,
  onNavigate,
  onSyncLibrary,
  onQuickUpload,
  onOpenQuotaDetails,
  onOpenWebToken,
  onOpenHub,
  hasWebToken = false,
  onStartTour,
  onOpenMenu,
  onChangeTheme,
  onChangeLang,
}: TopBarProps) {
  const { lang, theme, toggleLang, toggleTheme, t } = useI18n();
  const [isFullscreen, setIsFullscreen] = useState(false);
  const canFullscreen =
    !isTauri() &&
    typeof document !== "undefined" &&
    Boolean(document.fullscreenEnabled || document.documentElement?.requestFullscreen) &&
    !(typeof window !== "undefined" && window.matchMedia?.("(display-mode: standalone)").matches);

  useEffect(() => {
    if (isTauri() || typeof document === "undefined") return;
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const handleToggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (document.documentElement?.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // Browser may reject fullscreen outside user gesture or on iOS Safari
    }
  };
  const quotaBar = resolveQuotaBar(quota, quotaDetails);
  const hasBreakdown = quotaBar.totalBytes > 0 && quotaBar.segments.length > 0;
  const pct =
    quota.totalAvailable > 0
      ? Math.min(100, (quota.totalUsed / quota.totalAvailable) * 100)
      : 0;
  const breakdownTooltip = hasBreakdown
    ? quotaBar.segments.map((s) => `${s.name}: ${s.label}`).join(" · ")
    : t("topbar.quotaTooltip");

  const handleToggleTheme = () => {
    const next: ThemeMode =
      theme === "auto" ? "dark" : theme === "dark" ? "light" : "auto";
    if (onChangeTheme) onChangeTheme(next);
    else toggleTheme();
  };

  const themeTooltip =
    theme === "auto"
      ? t("topbar.themeAuto")
      : theme === "dark"
      ? t("topbar.toLight")
      : t("topbar.toDark");

  const handleToggleLang = () => {
    const next: Language = lang === "en" ? "vi" : "en";
    if (onChangeLang) onChangeLang(next);
    else toggleLang();
  };

  return (
    <header className="flex min-h-14 sm:min-h-16 max-w-full shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 overflow-x-hidden border-b border-zinc-800/80 bg-zinc-950/90 px-3 sm:px-5 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 backdrop-blur">
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <button
          onClick={onOpenMenu}
          className="md:hidden rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-zinc-300 hover:bg-zinc-800 cursor-pointer"
          aria-label={t("topbar.openMenu")}
        >
          <Menu className="h-4 w-4" />
        </button>

        <button
          data-tour="topbar-account"
          onClick={onOpenQuotaDetails}
          disabled={!activeAccount}
          title={breakdownTooltip}
          className="group flex flex-col items-start rounded-xl border border-transparent px-2 py-1 -ml-2 transition hover:border-zinc-700/80 hover:bg-zinc-900/70 disabled:hover:border-transparent disabled:hover:bg-transparent cursor-pointer disabled:cursor-default min-w-0 max-w-full"
        >
          <span className="flex items-center gap-1 text-xs font-medium text-zinc-200 truncate max-w-[130px] sm:max-w-[210px] lg:max-w-[300px]">
            <span className="truncate">
              {activeAccount ? activeAccount.email : t("topbar.noAccount")}
            </span>
            {activeAccount && (
              <ChevronRight className="h-3 w-3 text-zinc-500 transition-transform group-hover:translate-x-0.5 group-hover:text-emerald-400 shrink-0" />
            )}
          </span>
          <div className="mt-1 flex items-center gap-2">
            {hasBreakdown ? (
              <div className="flex h-2 w-20 sm:w-28 lg:w-44 overflow-hidden rounded-full bg-zinc-800/90">
                {quotaBar.segments.map((s) => {
                  const w = (s.bytes / quotaBar.totalBytes) * 100;
                  if (w <= 0) return null;
                  return (
                    <div
                      key={s.code}
                      className="h-full transition-all duration-500 ease-out"
                      style={{
                        width: `${Math.max(w, 1.2)}%`,
                        backgroundColor: s.colorHex,
                      }}
                    />
                  );
                })}
              </div>
            ) : activeAccount && quota.totalAvailable === 0 ? (
              <div className="h-2 w-20 sm:w-28 lg:w-44 overflow-hidden rounded-full zq-skeleton" />
            ) : (
              <div className="h-2 w-20 sm:w-28 lg:w-44 overflow-hidden rounded-full bg-zinc-800/90">
                <div
                  className={`h-full rounded-full transition-all duration-500 ease-out ${
                    pct > 85 ? "bg-rose-500" : pct > 60 ? "bg-amber-400" : "bg-emerald-400"
                  }`}
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}
            <span className="text-[10px] sm:text-[11px] text-zinc-400 whitespace-nowrap">
              {formatBytes(quota.totalUsed)} / {formatBytes(quota.totalAvailable || 0)}
            </span>
          </div>
        </button>
      </div>

      <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
        {liveActivity &&
          activePage !== "sync" &&
          ["running", "paused", "waiting_network"].includes(
            liveActivity.uploadQueue.status
          ) && (
            <button
              type="button"
              onClick={() => onNavigate?.("sync")}
              className={`hidden lg:flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium cursor-pointer transition zq-press ${
                liveActivity.uploadQueue.status === "running"
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20"
                  : "border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20"
              }`}
            >
              {liveActivity.uploadQueue.status === "running" && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              <span>
                {t("topbar.uploadingPill", {
                  done:
                    liveActivity.uploadQueue.completed +
                    liveActivity.uploadQueue.skipped +
                    liveActivity.uploadQueue.failed,
                  total: liveActivity.uploadQueue.total,
                })}
              </span>
            </button>
          )}
        {liveActivity?.activeReclaim &&
          activePage !== "reclaimer" &&
          ["running", "reuploading", "await_trash_purge"].includes(
            liveActivity.activeReclaim.status
          ) && (
            <button
              type="button"
              onClick={() => onNavigate?.("reclaimer")}
              className={`hidden lg:flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium cursor-pointer transition zq-press ${
                liveActivity.activeReclaim.status === "await_trash_purge"
                  ? "border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20"
                  : "border-sky-500/40 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20"
              }`}
            >
              {liveActivity.activeReclaim.status === "await_trash_purge" ? (
                <Trash2 className="h-3 w-3" />
              ) : (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              <span>
                {liveActivity.activeReclaim.status === "await_trash_purge"
                  ? t("topbar.trashNeededPill")
                  : t("topbar.reclaimingPill", {
                      done: liveActivity.activeReclaim.completed,
                      total: liveActivity.activeReclaim.total,
                    })}
              </span>
            </button>
          )}
        {settings?.webEnabled && (
          <div className="hidden lg:flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-300">
            <Globe className="h-3.5 w-3.5" />
            <span>
              http://{settings.webHost}:{settings.webPort}
            </span>
          </div>
        )}
        {!isTauri() && onOpenWebToken && (
          <button
            type="button"
            onClick={onOpenWebToken}
            title={t("webAuth.openTooltip")}
            aria-label={t("webAuth.openTooltip")}
            className={`flex h-8 w-8 items-center justify-center rounded-lg border cursor-pointer ${
              hasWebToken
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-400 hover:bg-emerald-500/25"
                : "border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800"
            }`}
          >
            <KeyRound className="h-3.5 w-3.5" />
          </button>
        )}
        {!isTauri() &&
          (onOpenHub ? (
            <button
              type="button"
              onClick={onOpenHub}
              title={t("topbar.openHub")}
              aria-label={t("topbar.openHub")}
              className="hidden sm:flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
            >
              <Router className="h-3.5 w-3.5 text-emerald-400" />
            </button>
          ) : (
            <a
              href={getPwaHubUrl()}
              title={t("topbar.openHub")}
              aria-label={t("topbar.openHub")}
              className="hidden sm:flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
            >
              <Router className="h-3.5 w-3.5 text-emerald-400" />
            </a>
          ))}
        {canFullscreen && (
          <button
            type="button"
            onClick={() => void handleToggleFullscreen()}
            title={isFullscreen ? t("topbar.exitFullscreen") : t("topbar.fullscreen")}
            aria-label={isFullscreen ? t("topbar.exitFullscreen") : t("topbar.fullscreen")}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
          >
            {isFullscreen ? (
              <Minimize2 className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>
        )}
        <button
          type="button"
          onClick={handleToggleLang}
          title={t("topbar.switchLang")}
          aria-label={t("topbar.switchLang")}
          className="hidden md:flex h-8 items-center justify-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 text-[11px] font-semibold uppercase tracking-wide text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
        >
          <Globe className="h-3.5 w-3.5" />
          {lang === "en" ? "EN" : "VI"}
        </button>
        <button
          type="button"
          onClick={handleToggleTheme}
          title={themeTooltip}
          aria-label={themeTooltip}
          className="hidden md:flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
        >
          {theme === "auto" ? (
            <Monitor className="h-3.5 w-3.5 text-emerald-400" />
          ) : theme === "light" ? (
            <Sun className="h-3.5 w-3.5 text-amber-400" />
          ) : (
            <Moon className="h-3.5 w-3.5 text-sky-400" />
          )}
        </button>
        {onStartTour && (
          <button
            type="button"
            data-tour="topbar-help"
            onClick={onStartTour}
            title={t("topbar.helpTour")}
            aria-label={t("topbar.helpTour")}
            className="hidden md:flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 hover:text-emerald-400 cursor-pointer zq-press"
          >
            <HelpCircle className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          data-tour="topbar-sync"
          onClick={onSyncLibrary}
          disabled={syncing || !activeAccount || !online}
          title={!online ? t("topbar.offlineTooltip") : t("topbar.syncTooltip")}
          className="flex h-8 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 sm:px-3 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer zq-press"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
          <span className={syncing ? "hidden md:inline" : "hidden lg:inline"}>
            {syncing ? syncLabel || t("topbar.syncing") : t("topbar.syncLibrary")}
          </span>
        </button>
        <button
          data-tour="topbar-upload"
          onClick={onQuickUpload}
          title={t("topbar.upload")}
          className="flex h-8 items-center gap-1.5 rounded-lg bg-emerald-500 px-2.5 sm:px-3 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer zq-press"
        >
          <Upload className="h-3.5 w-3.5" />
          <span className="hidden md:inline">{t("topbar.upload")}</span>
        </button>
      </div>
    </header>
  );
}
