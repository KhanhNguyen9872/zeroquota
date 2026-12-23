import { useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  CopyCheck,
  Cpu,
  Folder,
  FolderSync,
  Gauge,
  Images,
  Loader2,
  Lock,
  MemoryStick,
  PackageOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Settings,
  Sparkles,
  Trash2,
  Unplug,
  Users,
  X,
} from "lucide-react";
import logoImg from "../assets/logo.png";
import { bridge } from "../lib/bridge";
import { formatBytes, formatSpeedLimit } from "../lib/format";
import { useI18n, type TranslationKey } from "../lib/i18n";
import type { AppResourceMetrics, LiveActivity, PageId, UpdateInfo } from "../lib/types";

export interface SidebarBadges {
  photosCount?: number;
  albumsCount?: number;
  trashCount?: number;
  trashHasMore?: boolean;
  lockedCount?: number;
  lockedHasMore?: boolean;
  lockedSpaceCount?: number;
  lockedSpaceBytes?: number;
  duplicateCount?: number;
  duplicateWastedBytes?: number;
  spaceConsumingBytes?: number;
  syncFolderCount?: number;
  syncEnabledFolderCount?: number;
  accountsCount?: number;
  hasAuthAlert?: boolean;
}

interface SidebarProps {
  active: PageId;
  onSelect: (p: PageId) => void;
  spaceConsumingCount: number;
  badges?: SidebarBadges;
  liveActivity?: LiveActivity;
  webEnabled: boolean;
  autoSyncEnabled: boolean;
  downloadLimitKbps?: number;
  uploadLimitKbps?: number;
  syncRunning: boolean;
  onToggleAutoSync: (enabled: boolean) => void;
  updateInfo?: UpdateInfo | null;
  onOpenUpdate?: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  canLockVault?: boolean;
  onLockVault?: () => void;
  onDisconnectServer?: () => void;
}

const NAV_ITEMS: Array<{ id: PageId; labelKey: TranslationKey; icon: typeof Images }> = [
  { id: "photos", labelKey: "nav.photos", icon: Images },
  { id: "albums", labelKey: "nav.albums", icon: Folder },
  { id: "trash", labelKey: "nav.trash", icon: Trash2 },
  { id: "locked", labelKey: "nav.locked", icon: Lock },
  { id: "duplicates", labelKey: "nav.duplicates", icon: CopyCheck },
  { id: "reclaimer", labelKey: "nav.reclaimer", icon: Sparkles },
  { id: "sync", labelKey: "nav.sync", icon: FolderSync },
  { id: "takeout", labelKey: "nav.takeout", icon: PackageOpen },
  { id: "accounts", labelKey: "nav.accounts", icon: Users },
  { id: "settings", labelKey: "nav.settings", icon: Settings },
];

function compactCount(n: number): string {
  if (n >= 10_000) {
    return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(n);
}

export function Sidebar({
  active,
  onSelect,
  spaceConsumingCount,
  badges,
  liveActivity,
  webEnabled,
  autoSyncEnabled,
  downloadLimitKbps = 0,
  uploadLimitKbps = 0,
  syncRunning,
  onToggleAutoSync,
  updateInfo,
  onOpenUpdate,
  mobileOpen,
  onCloseMobile,
  canLockVault,
  onLockVault,
  onDisconnectServer,
}: SidebarProps) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem("zq_sidebar_collapsed");
      if (saved === "1") return true;
      if (saved === "0") return false;
    } catch {
      // ignore
    }
    return typeof window !== "undefined" ? window.innerWidth < 1024 : false;
  });
  const [metrics, setMetrics] = useState<AppResourceMetrics | null>(null);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let timer: number | undefined;

    const poll = async () => {
      if (cancelled || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const sample = await bridge.getAppMetrics();
        if (!cancelled) setMetrics(sample);
      } catch {
        // Ignore transient network / auth errors while polling
      } finally {
        inFlight = false;
      }
    };

    const startPolling = () => {
      if (timer !== undefined) window.clearInterval(timer);
      timer = window.setInterval(() => {
        void poll();
      }, 2000);
    };

    const stopPolling = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopPolling();
      } else {
        void poll();
        startPolling();
      }
    };

    if (!document.hidden) {
      void poll();
      startPolling();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      stopPolling();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const netRx = metrics?.netRxBytesPerSec ?? 0;
  const netTx = metrics?.netTxBytesPerSec ?? 0;

  const metricsTooltip = metrics
    ? t("sidebar.metricsTooltip", {
        cpu: metrics.cpuPercent.toFixed(1),
        total: formatBytes(metrics.memoryBytes),
        backend: formatBytes(metrics.backendMemoryBytes),
        ui: formatBytes(metrics.webviewMemoryBytes),
        procs: metrics.processCount,
        rx: formatBytes(netRx),
        tx: formatBytes(netTx),
      })
    : undefined;

  const cpuColor = !metrics
    ? "text-zinc-400"
    : metrics.cpuPercent >= 80
      ? "text-rose-400 font-medium"
      : metrics.cpuPercent >= 40
        ? "text-amber-400 font-medium"
        : "text-zinc-300 font-medium";

  const ramColor = !metrics
    ? "text-zinc-400"
    : metrics.memoryBytes >= 1024 * 1024 * 1024
      ? "text-rose-400 font-medium"
      : metrics.memoryBytes >= 512 * 1024 * 1024
        ? "text-amber-400 font-medium"
        : "text-zinc-300 font-medium";

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("zq_sidebar_collapsed", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  };

  // On mobile (< md), the slide-over drawer always shows full text labels
  const rail = collapsed && !mobileOpen;

  const handleSelect = (p: PageId) => {
    onSelect(p);
    onCloseMobile();
  };

  const dlLimit = Math.max(0, Math.round(Number(downloadLimitKbps) || 0));
  const ulLimit = Math.max(0, Math.round(Number(uploadLimitKbps) || 0));
  const hasSpeedLimit = dlLimit > 0 || ulLimit > 0;
  const speedLimitTooltip = hasSpeedLimit
    ? t("sidebar.speedLimitTooltip", {
        dl: dlLimit > 0 ? formatSpeedLimit(dlLimit) : t("sidebar.speedNoLimit"),
        ul: ulLimit > 0 ? formatSpeedLimit(ulLimit) : t("sidebar.speedNoLimit"),
      })
    : undefined;
  const openBandwidthSettings = () => {
    try {
      sessionStorage.setItem("zq_settings_focus", "bandwidth");
    } catch {
      // ignore
    }
    window.dispatchEvent(new CustomEvent("zq:focus-settings-section", { detail: "bandwidth" }));
    handleSelect("settings");
  };

  const photosCount = badges?.photosCount ?? 0;
  const albumsCount = badges?.albumsCount ?? 0;
  const trashCount = badges?.trashCount ?? 0;
  const trashHasMore = Boolean(badges?.trashHasMore);
  const lockedCount = badges?.lockedCount ?? 0;
  const lockedHasMore = Boolean(badges?.lockedHasMore);
  const lockedSpaceCount = badges?.lockedSpaceCount ?? 0;
  const lockedSpaceBytes = badges?.lockedSpaceBytes ?? 0;
  const duplicateCount = badges?.duplicateCount ?? 0;
  const duplicateWastedBytes = badges?.duplicateWastedBytes ?? 0;
  const spaceConsumingBytes = badges?.spaceConsumingBytes ?? 0;
  const totalReclaimCount = spaceConsumingCount + lockedSpaceCount;
  const totalReclaimBytes = spaceConsumingBytes + lockedSpaceBytes;
  const syncFolderCount = badges?.syncFolderCount ?? 0;
  const syncEnabledFolderCount = badges?.syncEnabledFolderCount ?? 0;
  const accountsCount = badges?.accountsCount ?? 0;
  const hasAuthAlert = Boolean(badges?.hasAuthAlert);

  const getTooltip = (id: PageId, labelKey: TranslationKey): string | undefined => {
    if (id === "duplicates" && duplicateCount > 0) {
      return t("sidebar.duplicatesTooltip", {
        count: duplicateCount,
        size: formatBytes(duplicateWastedBytes),
      });
    }
    if (id === "trash" && trashCount > 0) {
      return t("sidebar.trashTooltip", {
        count: `${trashCount}${trashHasMore ? "+" : ""}`,
      });
    }
    if (id === "reclaimer" && totalReclaimCount > 0 && totalReclaimBytes > 0) {
      return `${t(labelKey)}: ${totalReclaimCount.toLocaleString()} (${formatBytes(totalReclaimBytes)})`;
    }
    if (id === "sync" && syncFolderCount > 0) {
      return t("sidebar.syncFoldersTooltip", {
        enabled: syncEnabledFolderCount,
        total: syncFolderCount,
      });
    }
    if (id === "accounts" && accountsCount > 0) {
      return t("sidebar.accountsTooltip", { count: accountsCount });
    }
    return rail ? t(labelKey) : undefined;
  };

  return (
    <>
      <div
        onClick={onCloseMobile}
        className={`fixed inset-0 z-40 bg-black/60 backdrop-blur-[1px] transition-opacity duration-[250ms] ease-out md:hidden ${
          mobileOpen ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"
        }`}
      />
      <aside
        className={`fixed inset-y-0 left-0 z-50 flex h-dvh md:h-full w-64 md:static shrink-0 flex-col overflow-hidden border-r border-zinc-800/80 bg-zinc-950 ${
          rail ? "md:w-16 md:px-2" : "md:w-56 lg:w-64 px-3"
        } pt-[max(1rem,env(safe-area-inset-top))] md:pt-4 pb-[calc(1rem+env(safe-area-inset-bottom))] md:pb-4 transition-[transform,width] duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)] md:translate-x-0 ${
          mobileOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div
          className={`mb-5 shrink-0 flex items-center ${
            rail ? "md:flex-col md:gap-2 md:px-0 justify-between px-2" : "justify-between gap-2 px-2"
          }`}
        >
          <div className={`flex items-center gap-3 min-w-0 ${rail ? "md:justify-center" : ""}`}>
            <img
              src={logoImg}
              alt="ZeroQuota"
              className="h-9 w-9 shrink-0 rounded-xl shadow-sm object-cover"
            />
            <div className={rail ? "md:hidden" : ""}>
              <div className="text-sm font-semibold tracking-tight text-zinc-100">ZeroQuota</div>
              <div className="text-[11px] text-zinc-500">{t("sidebar.subtitle")}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={toggleCollapsed}
            title={rail ? t("ui.expandSidebar") : t("ui.collapseSidebar")}
            className="hidden md:inline-flex shrink-0 items-center justify-center rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer zq-press"
          >
            {rail ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
          </button>
          <button
            onClick={onCloseMobile}
            className="md:hidden rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer zq-press"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-y-contain pr-0.5">
          {NAV_ITEMS.map(({ id, labelKey, icon: Icon }) => {
            const isActive = active === id;
            const tooltip = getTooltip(id, labelKey);
            return (
              <button
                key={id}
                data-tour={`nav-${id}`}
                onClick={() => handleSelect(id)}
                title={tooltip}
                className={`relative flex w-full items-center ${
                  rail ? "md:justify-center md:px-0 justify-between px-3" : "justify-between gap-2 px-3"
                } rounded-xl py-2.5 text-sm font-medium transition-colors duration-150 cursor-pointer zq-press ${
                  isActive
                    ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                    : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200 border border-transparent"
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className={`truncate ${rail ? "md:hidden" : ""}`}>{t(labelKey)}</span>
                </span>

                {/* Collapsed Rail Indicator Dots */}
                {rail && (
                  <>
                    {id === "photos" && liveActivity?.librarySyncing && (
                      <span className="hidden md:block absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                    )}
                    {id === "trash" && trashCount > 0 && (
                      <span className="hidden md:block absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-rose-400" />
                    )}
                    {id === "locked" && lockedCount > 0 && (
                      <span className="hidden md:block absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-sky-400" />
                    )}
                    {id === "duplicates" && duplicateCount > 0 && (
                      <span className="hidden md:block absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-amber-400" />
                    )}
                    {id === "accounts" && hasAuthAlert && (
                      <span className="hidden md:block absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-rose-400 animate-pulse" />
                    )}
                    {id === "sync" &&
                      (liveActivity &&
                      ["running", "paused", "waiting_network"].includes(
                        liveActivity.uploadQueue.status
                      ) ? (
                        <span
                          className={`hidden md:block absolute right-1.5 top-1.5 h-2 w-2 rounded-full ${
                            liveActivity.uploadQueue.status === "running"
                              ? "bg-emerald-400 animate-pulse"
                              : "bg-amber-400"
                          }`}
                        />
                      ) : autoSyncEnabled && syncEnabledFolderCount > 0 ? (
                        <span className="hidden md:block absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-emerald-400" />
                      ) : null)}
                    {id === "reclaimer" &&
                      (totalReclaimCount > 0 || liveActivity?.activeReclaim) && (
                        <span className="hidden md:block absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-amber-400" />
                      )}
                  </>
                )}

                {/* Expanded Sidebar Badges */}
                <span className={rail ? "md:hidden flex items-center shrink-0" : "flex items-center shrink-0"}>
                  {id === "photos" &&
                    (liveActivity?.librarySyncing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400 shrink-0" />
                    ) : photosCount > 0 ? (
                      <span className="rounded-full bg-zinc-800/90 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 tabular-nums">
                        {compactCount(photosCount)}
                      </span>
                    ) : null)}

                  {id === "albums" && albumsCount > 0 && (
                    <span className="rounded-full bg-zinc-800/90 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 tabular-nums">
                      {compactCount(albumsCount)}
                    </span>
                  )}

                  {id === "trash" && trashCount > 0 && (
                    <span className="rounded-full bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300 tabular-nums">
                      {compactCount(trashCount)}
                      {trashHasMore ? "+" : ""}
                    </span>
                  )}

                  {id === "locked" && lockedCount > 0 && (
                    <span className="rounded-full bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300 tabular-nums">
                      {compactCount(lockedCount)}
                      {lockedHasMore ? "+" : ""}
                    </span>
                  )}

                  {id === "duplicates" && duplicateCount > 0 && (
                    <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 tabular-nums whitespace-nowrap">
                      {compactCount(duplicateCount)}
                      {duplicateWastedBytes > 0 ? ` · ${formatBytes(duplicateWastedBytes)}` : ""}
                    </span>
                  )}

                  {id === "sync" &&
                    (liveActivity &&
                    ["running", "paused", "waiting_network"].includes(
                      liveActivity.uploadQueue.status
                    ) ? (
                      <span
                        className={`flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums shrink-0 ${
                          liveActivity.uploadQueue.status === "running"
                            ? "bg-emerald-500/20 text-emerald-400"
                            : "bg-amber-500/20 text-amber-300"
                        }`}
                      >
                        {liveActivity.uploadQueue.status === "running" && (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        )}
                        {liveActivity.uploadQueue.completed +
                          liveActivity.uploadQueue.skipped +
                          liveActivity.uploadQueue.failed}
                        /{liveActivity.uploadQueue.total}
                      </span>
                    ) : syncFolderCount > 0 ? (
                      autoSyncEnabled && syncEnabledFolderCount > 0 ? (
                        <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-400 tabular-nums whitespace-nowrap">
                          {syncEnabledFolderCount} {t("common.on").toUpperCase()}
                        </span>
                      ) : (
                        <span className="rounded-full bg-zinc-800/90 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 tabular-nums">
                          {syncFolderCount}
                        </span>
                      )
                    ) : null)}

                  {id === "reclaimer" &&
                    (liveActivity?.activeReclaim ? (
                      liveActivity.activeReclaim.status === "await_trash_purge" ? (
                        <span className="flex items-center gap-1 rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 tabular-nums shrink-0">
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
                          {compactCount(liveActivity.activeReclaim.total)}
                        </span>
                      ) : ["running", "reuploading"].includes(
                          liveActivity.activeReclaim.status
                        ) ? (
                        <span className="flex items-center gap-1 rounded-full bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300 tabular-nums shrink-0">
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                          {liveActivity.activeReclaim.completed}/
                          {liveActivity.activeReclaim.total}
                        </span>
                      ) : ["paused", "paused_offline"].includes(
                          liveActivity.activeReclaim.status
                        ) ? (
                        <span className="flex items-center gap-1 rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 tabular-nums shrink-0">
                          <Pause className="h-2.5 w-2.5" />
                          {liveActivity.activeReclaim.completed}/
                          {liveActivity.activeReclaim.total}
                        </span>
                      ) : totalReclaimCount > 0 ? (
                        <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300 tabular-nums shrink-0">
                          {compactCount(totalReclaimCount)}
                        </span>
                      ) : null
                    ) : totalReclaimCount > 0 ? (
                      <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300 tabular-nums shrink-0">
                        {compactCount(totalReclaimCount)}
                      </span>
                    ) : null)}

                  {id === "accounts" && accountsCount > 0 && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                        hasAuthAlert
                          ? "bg-rose-500/20 text-rose-300"
                          : "bg-zinc-800/90 text-zinc-400"
                      }`}
                    >
                      {hasAuthAlert && (
                        <span className="h-1.5 w-1.5 rounded-full bg-rose-400 animate-pulse" />
                      )}
                      {accountsCount}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </nav>

        {rail && (
          <div className="hidden md:flex shrink-0 mt-4 flex-col items-center gap-2">
            <button
              type="button"
              onClick={() => onToggleAutoSync(!autoSyncEnabled)}
              title={`${t("sidebar.autoSync")}: ${
                autoSyncEnabled
                  ? syncRunning
                    ? t("sidebar.watching")
                    : t("common.on")
                  : t("common.off")
              }`}
              className={`flex h-9 w-9 items-center justify-center rounded-xl border transition cursor-pointer zq-press ${
                autoSyncEnabled
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-400"
                  : "border-zinc-800 bg-zinc-900 text-zinc-500 hover:text-zinc-200"
              }`}
            >
              <FolderSync className={`h-4 w-4 ${syncRunning && autoSyncEnabled ? "animate-pulse" : ""}`} />
            </button>
            {metrics && (
              <div
                title={metricsTooltip}
                className={`flex h-9 w-9 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 ${cpuColor}`}
              >
                <Cpu className="h-4 w-4" />
              </div>
            )}
            {hasSpeedLimit && (
              <button
                type="button"
                onClick={openBandwidthSettings}
                title={speedLimitTooltip}
                aria-label={speedLimitTooltip}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-amber-500/40 bg-amber-500/15 text-amber-400 hover:bg-amber-500/25 cursor-pointer zq-press"
              >
                <Gauge className="h-4 w-4" />
              </button>
            )}
            {canLockVault && onLockVault && (
              <button
                type="button"
                onClick={onLockVault}
                title={t("sidebar.lockApp")}
                aria-label={t("sidebar.lockApp")}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-amber-400 hover:bg-zinc-800 cursor-pointer zq-press"
              >
                <Lock className="h-4 w-4" />
              </button>
            )}
            {onDisconnectServer && (
              <button
                type="button"
                onClick={onDisconnectServer}
                title={t("sidebar.disconnect")}
                aria-label={t("sidebar.disconnect")}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-400 hover:bg-rose-500/20 cursor-pointer zq-press"
              >
                <Unplug className="h-4 w-4" />
              </button>
            )}
            {updateInfo?.hasUpdate && onOpenUpdate && (
              <button
                type="button"
                onClick={onOpenUpdate}
                title={t("update.badgeNew", { version: `v${updateInfo.latestVersion}` })}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-500/40 bg-emerald-500/15 text-emerald-400 hover:bg-emerald-500/25 cursor-pointer zq-press"
              >
                <Sparkles className="h-4 w-4" />
              </button>
            )}
          </div>
        )}

        <div
          className={`${
            rail ? "md:hidden" : ""
          } shrink-0 mt-4 space-y-2 rounded-xl border border-zinc-800/80 bg-zinc-900/60 p-3 text-xs`}
        >
          <button
            type="button"
            onClick={() => onToggleAutoSync(!autoSyncEnabled)}
            title={t("sidebar.toggleSyncTooltip")}
            className="flex w-full items-center justify-between rounded-lg -mx-1 px-1 py-0.5 hover:bg-zinc-800/70 transition cursor-pointer zq-press"
          >
            <span className="text-zinc-500">{t("sidebar.autoSync")}</span>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                autoSyncEnabled
                  ? "bg-emerald-500/20 text-emerald-400"
                  : "bg-zinc-800 text-zinc-400"
              }`}
            >
              {autoSyncEnabled
                ? syncRunning
                  ? t("sidebar.watching")
                  : t("common.on")
                : t("common.off")}
            </span>
          </button>
          <div className="flex items-center justify-between px-0.5">
            <span className="text-zinc-500">{t("sidebar.webUi")}</span>
            <span className={`font-medium ${webEnabled ? "text-sky-400" : "text-zinc-500"}`}>
              {webEnabled ? t("common.online") : t("common.off")}
            </span>
          </div>
          {metrics && (
            <div
              title={metricsTooltip}
              className="space-y-1.5 border-t border-zinc-800/70 px-0.5 pt-2 text-[11px]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 tabular-nums text-zinc-400">
                  <Cpu className="h-3 w-3 shrink-0 text-zinc-500" />
                  <span className={cpuColor}>{metrics.cpuPercent.toFixed(1)}%</span>
                </span>
                <span className="inline-flex items-center gap-1 tabular-nums text-zinc-400">
                  <MemoryStick className="h-3 w-3 shrink-0 text-zinc-500" />
                  <span className={ramColor}>{formatBytes(metrics.memoryBytes)}</span>
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-[10.5px]">
                <span className="inline-flex items-center gap-0.5 tabular-nums min-w-0 truncate">
                  <ArrowDown
                    className={`h-3 w-3 shrink-0 ${netRx > 0 ? "text-sky-400" : "text-zinc-600"}`}
                  />
                  <span className={netRx > 0 ? "text-sky-300 font-medium" : "text-zinc-500"}>
                    {formatBytes(netRx)}/s
                  </span>
                </span>
                <span className="inline-flex items-center gap-0.5 tabular-nums min-w-0 truncate">
                  <ArrowUp
                    className={`h-3 w-3 shrink-0 ${netTx > 0 ? "text-emerald-400" : "text-zinc-600"}`}
                  />
                  <span className={netTx > 0 ? "text-emerald-300 font-medium" : "text-zinc-500"}>
                    {formatBytes(netTx)}/s
                  </span>
                </span>
              </div>
            </div>
          )}
          {hasSpeedLimit && (
            <button
              type="button"
              onClick={openBandwidthSettings}
              title={speedLimitTooltip}
              className="mt-1 flex w-full flex-col gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-left transition hover:bg-amber-500/20 cursor-pointer zq-press"
            >
              <span className="flex items-center gap-1.5 text-[10.5px] font-semibold text-amber-300">
                <Gauge className="h-3 w-3 shrink-0 text-amber-400" />
                <span className="truncate">{t("sidebar.speedLimit")}</span>
              </span>
              <div className="flex items-center justify-between gap-2 text-[10.5px] tabular-nums">
                <span
                  className={`inline-flex items-center gap-0.5 min-w-0 truncate ${
                    dlLimit > 0 ? "text-amber-200 font-medium" : "text-zinc-500"
                  }`}
                >
                  <ArrowDown className="h-2.5 w-2.5 shrink-0" />
                  <span>{dlLimit > 0 ? formatSpeedLimit(dlLimit) : "∞"}</span>
                </span>
                <span
                  className={`inline-flex items-center gap-0.5 min-w-0 truncate ${
                    ulLimit > 0 ? "text-amber-200 font-medium" : "text-zinc-500"
                  }`}
                >
                  <ArrowUp className="h-2.5 w-2.5 shrink-0" />
                  <span>{ulLimit > 0 ? formatSpeedLimit(ulLimit) : "∞"}</span>
                </span>
              </div>
            </button>
          )}
          {((canLockVault && onLockVault) || onDisconnectServer) && (
            <div className="mt-1 flex items-center gap-1.5">
              {canLockVault && onLockVault && (
                <button
                  type="button"
                  onClick={onLockVault}
                  className="flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] font-medium text-amber-300 hover:bg-amber-500/20 transition cursor-pointer zq-press"
                  title={t("sidebar.lockApp")}
                >
                  <Lock className="h-3 w-3 shrink-0" />
                  <span className="truncate">{t("sidebar.lockApp")}</span>
                </button>
              )}
              {onDisconnectServer && (
                <button
                  type="button"
                  onClick={onDisconnectServer}
                  className="flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1.5 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20 transition cursor-pointer zq-press"
                  title={t("sidebar.disconnect")}
                >
                  <Unplug className="h-3 w-3 shrink-0" />
                  <span className="truncate">{t("sidebar.disconnect")}</span>
                </button>
              )}
            </div>
          )}
          {updateInfo?.hasUpdate && onOpenUpdate && (
            <button
              type="button"
              onClick={onOpenUpdate}
              className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2 py-1.5 text-[11px] font-semibold text-emerald-400 hover:bg-emerald-500/25 transition cursor-pointer zq-press"
            >
              <Sparkles className="h-3 w-3" />
              {t("update.badgeNew", { version: `v${updateInfo.latestVersion}` })}
            </button>
          )}
        </div>
      </aside>
    </>
  );
}
