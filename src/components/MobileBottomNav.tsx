import { Folder, FolderSync, Images, Menu, Sparkles } from "lucide-react";
import { useI18n } from "../lib/i18n";
import type { LiveActivity, PageId } from "../lib/types";

interface MobileBottomNavProps {
  active: PageId;
  spaceConsumingCount: number;
  liveActivity?: LiveActivity;
  onSelect: (page: PageId) => void;
  onOpenMore: () => void;
}

const MORE_PAGES: PageId[] = [
  "trash",
  "locked",
  "duplicates",
  "takeout",
  "accounts",
  "settings",
];

export function MobileBottomNav({
  active,
  spaceConsumingCount,
  liveActivity,
  onSelect,
  onOpenMore,
}: MobileBottomNavProps) {
  const { t } = useI18n();
  const isMoreActive = MORE_PAGES.includes(active);
  const uploadRunning =
    liveActivity?.uploadQueue.status === "running" ||
    liveActivity?.uploadQueue.status === "paused";

  const tabs: Array<{
    id: PageId | "more";
    label: string;
    icon: typeof Images;
    active: boolean;
    onClick: () => void;
  }> = [
    {
      id: "photos",
      label: t("nav.photos"),
      icon: Images,
      active: active === "photos",
      onClick: () => onSelect("photos"),
    },
    {
      id: "albums",
      label: t("nav.albums"),
      icon: Folder,
      active: active === "albums",
      onClick: () => onSelect("albums"),
    },
    {
      id: "reclaimer",
      label: t("nav.reclaimer"),
      icon: Sparkles,
      active: active === "reclaimer",
      onClick: () => onSelect("reclaimer"),
    },
    {
      id: "sync",
      label: t("nav.sync"),
      icon: FolderSync,
      active: active === "sync",
      onClick: () => onSelect("sync"),
    },
    {
      id: "more",
      label: t("nav.more"),
      icon: Menu,
      active: isMoreActive,
      onClick: onOpenMore,
    },
  ];

  return (
    <nav
      aria-label="Mobile navigation"
      className="md:hidden shrink-0 z-30 grid grid-cols-5 border-t border-zinc-800/80 bg-zinc-950/95 px-1 pt-1.5 pb-[calc(0.45rem+env(safe-area-inset-bottom))] backdrop-blur"
    >
      {tabs.map(({ id, label, icon: Icon, active: isActive, onClick }) => (
        <button
          key={id}
          type="button"
          onClick={onClick}
          className={`relative flex flex-col items-center justify-center gap-0.5 rounded-xl py-1 text-[10px] font-medium transition cursor-pointer ${
            isActive
              ? "text-emerald-400"
              : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <span
            className={`relative flex h-7 w-11 items-center justify-center rounded-full transition ${
              isActive ? "bg-emerald-500/15" : ""
            }`}
          >
            <Icon className="h-4 w-4" />
            {id === "reclaimer" && spaceConsumingCount > 0 && (
              <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-amber-500 px-1 text-[9px] font-bold text-zinc-950 tabular-nums">
                {spaceConsumingCount > 99 ? "99+" : spaceConsumingCount}
              </span>
            )}
            {id === "sync" && uploadRunning && (
              <span
                className={`absolute right-2 top-0.5 h-2 w-2 rounded-full ${
                  liveActivity?.uploadQueue.status === "running"
                    ? "bg-emerald-400 animate-pulse"
                    : "bg-amber-400"
                }`}
              />
            )}
          </span>
          <span className="max-w-[64px] truncate">{label}</span>
        </button>
      ))}
    </nav>
  );
}
