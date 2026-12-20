import {
  Folder,
  FolderSync,
  Images,
  PackageOpen,
  Settings,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import type { PageId } from "../lib/types";

interface SidebarProps {
  active: PageId;
  onSelect: (p: PageId) => void;
  spaceConsumingCount: number;
  webEnabled: boolean;
  syncRunning: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: Array<{ id: PageId; label: string; icon: typeof Images }> = [
  { id: "photos", label: "Photos", icon: Images },
  { id: "albums", label: "Albums", icon: Folder },
  { id: "reclaimer", label: "Quota Reclaimer", icon: Sparkles },
  { id: "sync", label: "Auto-Sync & Upload", icon: FolderSync },
  { id: "takeout", label: "Smart Takeout", icon: PackageOpen },
  { id: "accounts", label: "Accounts", icon: Users },
  { id: "settings", label: "Settings", icon: Settings },
];

export function Sidebar({
  active,
  onSelect,
  spaceConsumingCount,
  webEnabled,
  syncRunning,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const handleSelect = (p: PageId) => {
    onSelect(p);
    onCloseMobile();
  };

  return (
    <>
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/70 md:hidden"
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
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-500/40 bg-emerald-500/10 text-emerald-400 font-bold text-lg">
              0
            </div>
            <div>
              <div className="text-sm font-semibold tracking-tight text-zinc-100">ZeroQuota</div>
              <div className="text-[11px] text-zinc-500">Google Photos Client</div>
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
          {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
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
                  <span className="truncate">{label}</span>
                </span>
                {id === "reclaimer" && spaceConsumingCount > 0 && (
                  <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300 shrink-0">
                    {spaceConsumingCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="mt-4 space-y-2 rounded-xl border border-zinc-800/80 bg-zinc-900/60 p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-zinc-500">Auto-Sync</span>
            <span className={`font-medium ${syncRunning ? "text-emerald-400" : "text-zinc-500"}`}>
              {syncRunning ? "Watching" : "Idle"}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-zinc-500">WebUI</span>
            <span className={`font-medium ${webEnabled ? "text-sky-400" : "text-zinc-500"}`}>
              {webEnabled ? "Online" : "Off"}
            </span>
          </div>
        </div>
      </aside>
    </>
  );
}
