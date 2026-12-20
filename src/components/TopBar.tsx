import { ChevronRight, Globe, Menu, RefreshCw, Upload } from "lucide-react";
import { formatBytes } from "../lib/format";
import type { AccountRecord, AppSettings, StorageQuota } from "../lib/types";

interface TopBarProps {
  activeAccount: AccountRecord | null;
  quota: StorageQuota;
  settings: AppSettings | null;
  syncing: boolean;
  online: boolean;
  onSyncLibrary: () => void;
  onQuickUpload: () => void;
  onOpenQuotaDetails: () => void;
  onOpenMenu: () => void;
}

export function TopBar({
  activeAccount,
  quota,
  settings,
  syncing,
  online,
  onSyncLibrary,
  onQuickUpload,
  onOpenQuotaDetails,
  onOpenMenu,
}: TopBarProps) {
  const pct =
    quota.totalAvailable > 0
      ? Math.min(100, (quota.totalUsed / quota.totalAvailable) * 100)
      : 0;

  return (
    <header className="flex min-h-14 sm:h-16 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-950/90 px-3 sm:px-5 py-2 backdrop-blur">
      <div className="flex items-center gap-2.5 min-w-0">
        <button
          onClick={onOpenMenu}
          className="md:hidden rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-zinc-300 hover:bg-zinc-800 cursor-pointer"
          aria-label="Open menu"
        >
          <Menu className="h-4 w-4" />
        </button>

        <button
          onClick={onOpenQuotaDetails}
          disabled={!activeAccount}
          title="Click to view storage breakdown & Google One plan"
          className="group flex flex-col items-start rounded-xl border border-transparent px-2 py-1 -ml-2 transition hover:border-zinc-700 hover:bg-zinc-900/70 disabled:hover:border-transparent disabled:hover:bg-transparent cursor-pointer disabled:cursor-default min-w-0"
        >
          <span className="flex items-center gap-1 text-xs font-medium text-zinc-200 truncate max-w-[200px] sm:max-w-[300px]">
            <span className="truncate">
              {activeAccount ? activeAccount.email : "No account connected"}
            </span>
            {activeAccount && (
              <ChevronRight className="h-3 w-3 text-zinc-500 group-hover:text-emerald-400 shrink-0" />
            )}
          </span>
          <div className="mt-1 flex items-center gap-2">
            <div className="h-1.5 w-24 sm:w-44 overflow-hidden rounded-full bg-zinc-800">
              <div
                className={`h-full rounded-full transition-all ${
                  pct > 85 ? "bg-rose-500" : pct > 60 ? "bg-amber-400" : "bg-emerald-400"
                }`}
                style={{ width: `${pct}%` }}
              />
            </div>
            <span className="text-[10px] sm:text-[11px] text-zinc-400 whitespace-nowrap">
              {formatBytes(quota.totalUsed)} / {formatBytes(quota.totalAvailable || 0)}
            </span>
          </div>
        </button>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {settings?.webEnabled && (
          <div className="hidden lg:flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-300">
            <Globe className="h-3.5 w-3.5" />
            <span>
              http://{settings.webHost}:{settings.webPort}
            </span>
          </div>
        )}
        <button
          onClick={onSyncLibrary}
          disabled={syncing || !activeAccount || !online}
          title={!online ? "Unavailable while offline" : "Sync library metadata"}
          className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
          <span className="hidden sm:inline">{syncing ? "Syncing..." : "Sync Library"}</span>
        </button>
        <button
          onClick={onQuickUpload}
          className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
        >
          <Upload className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Upload</span>
        </button>
      </div>
    </header>
  );
}
