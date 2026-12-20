import {
  Folder,
  FolderSync,
  Images,
  Loader2,
  Lock,
  PackageOpen,
  Settings,
  Sparkles,
  Trash2,
  Users,
  X,
} from "lucide-react";
import logoImg from "../assets/logo.png";
import { useI18n, type TranslationKey } from "../lib/i18n";
import type { LiveActivity, PageId, UpdateInfo } from "../lib/types";

interface SidebarProps {
  active: PageId;
  onSelect: (p: PageId) => void;
  spaceConsumingCount: number;
  liveActivity?: LiveActivity;
  webEnabled: boolean;
  autoSyncEnabled: boolean;
  syncRunning: boolean;
  onToggleAutoSync: (enabled: boolean) => void;
  updateInfo?: UpdateInfo | null;
  onOpenUpdate?: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: Array<{ id: PageId; labelKey: TranslationKey; icon: typeof Images }> = [
  { id: "photos", labelKey: "nav.photos", icon: Images },
  { id: "albums", labelKey: "nav.albums", icon: Folder },
  { id: "trash", labelKey: "nav.trash", icon: Trash2 },
  { id: "locked", labelKey: "nav.locked", icon: Lock },
  { id: "reclaimer", labelKey: "nav.reclaimer", icon: Sparkles },
  { id: "sync", labelKey: "nav.sync", icon: FolderSync },
  { id: "takeout", labelKey: "nav.takeout", icon: PackageOpen },
  { id: "accounts", labelKey: "nav.accounts", icon: Users },
  { id: "settings", labelKey: "nav.settings", icon: Settings },
];

export function Sidebar({
  active,
  onSelect,
  spaceConsumingCount,
  liveActivity,
  webEnabled,
  autoSyncEnabled,
  syncRunning,
  onToggleAutoSync,
  updateInfo,
  onOpenUpdate,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const { t } = useI18n();

  const handleSelect = (p: PageId) => {
    onSelect(p);
    onCloseMobile();
  };

  return (
    <>
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 md:hidden"
          onClick={onCloseMobile}
        />
      )}
      <aside
        className={`fixed inset-y-0 left-0 z-50 flex h-full w-60 md:static md:w-52 lg:w-60 shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950 px-3 py-4 transition-transform duration-200 md:translate-x-0 ${
          mobileOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="mb-6 flex items-center justify-between gap-3 px-2">
          <div className="flex items-center gap-3">
            <img
              src={logoImg}
              alt="ZeroQuota"
              className="h-9 w-9 shrink-0 rounded-xl shadow-sm object-cover"
            />
            <div>
              <div className="text-sm font-semibold tracking-tight text-zinc-100">ZeroQuota</div>
              <div className="text-[11px] text-zinc-500">{t("sidebar.subtitle")}</div>
            </div>
          </div>
          <button
            onClick={onCloseMobile}
            className="md:hidden rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <nav className="flex-1 space-y-1">
          {NAV_ITEMS.map(({ id, labelKey, icon: Icon }) => {
            const isActive = active === id;
            return (
              <button
                key={id}
                onClick={() => handleSelect(id)}
                className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                  isActive
                    ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                    : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200 border border-transparent"
                }`}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="truncate">{t(labelKey)}</span>
                </span>
                {id === "photos" && liveActivity?.librarySyncing && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400 shrink-0" />
                )}
                {id === "sync" &&
                  liveActivity &&
                  ["running", "paused", "waiting_network"].includes(
                    liveActivity.uploadQueue.status
                  ) && (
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
                  )}
                {id === "reclaimer" &&
                  (liveActivity?.activeReclaim ? (
                    liveActivity.activeReclaim.status === "await_trash_purge" ? (
                      <span className="h-2.5 w-2.5 rounded-full bg-amber-400 animate-pulse shrink-0" />
                    ) : ["running", "reuploading"].includes(
                        liveActivity.activeReclaim.status
                      ) ? (
                      <span className="flex items-center gap-1 rounded-full bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300 tabular-nums shrink-0">
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        {liveActivity.activeReclaim.completed}/
                        {liveActivity.activeReclaim.total}
                      </span>
                    ) : spaceConsumingCount > 0 ? (
                      <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300 shrink-0">
                        {spaceConsumingCount}
                      </span>
                    ) : null
                  ) : spaceConsumingCount > 0 ? (
                    <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300 shrink-0">
                      {spaceConsumingCount}
                    </span>
                  ) : null)}
              </button>
            );
          })}
        </nav>

        <div className="mt-4 space-y-2 rounded-xl border border-zinc-800/80 bg-zinc-900/60 p-3 text-xs">
          <button
            type="button"
            onClick={() => onToggleAutoSync(!autoSyncEnabled)}
            title={t("sidebar.toggleSyncTooltip")}
            className="flex w-full items-center justify-between rounded-lg -mx-1 px-1 py-0.5 hover:bg-zinc-800/70 transition cursor-pointer"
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
          {updateInfo?.hasUpdate && onOpenUpdate && (
            <button
              type="button"
              onClick={onOpenUpdate}
              className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2 py-1.5 text-[11px] font-semibold text-emerald-400 hover:bg-emerald-500/25 transition cursor-pointer"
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
