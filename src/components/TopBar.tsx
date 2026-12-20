import { RefreshCw, Upload, Globe } from "lucide-react";
import { formatBytes } from "../lib/format";
import type { AccountRecord, AppSettings, StorageQuota } from "../lib/types";

interface TopBarProps {
  activeAccount: AccountRecord | null;
  quota: StorageQuota;
  settings: AppSettings | null;
  syncing: boolean;
  onSyncLibrary: () => void;
  onQuickUpload: () => void;
}

export function TopBar({
  activeAccount,
  quota,
  settings,
  syncing,
  onSyncLibrary,
  onQuickUpload,
}: TopBarProps) {
  const pct =
    quota.totalAvailable > 0
      ? Math.min(100, (quota.totalUsed / quota.totalAvailable) * 100)
      : 0;

  return (
    <header className="flex h-16 shrink-0 items-center justify-between border-b border-zinc-800/80 bg-zinc-950/90 px-5 backdrop-blur">
      <div className="flex items-center gap-4">
        <div className="flex flex-col">
          <span className="text-xs font-medium text-zinc-200">
            {activeAccount ? activeAccount.email : "No account connected"}
          </span>
          <div className="mt-1 flex items-center gap-2">
            <div className="h-1.5 w-44 overflow-hidden rounded-full bg-zinc-800">
              <div
                className={`h-full rounded-full transition-all ${
                  pct > 85 ? "bg-rose-500" : pct > 60 ? "bg-amber-400" : "bg-emerald-400"
                }`}
                style={{ width: `${pct}%` }}
              />
            </div>
            <span className="text-[11px] text-zinc-400">
              {formatBytes(quota.totalUsed)} / {formatBytes(quota.totalAvailable || 0)}
              {quota.usedByGphotos > 0 && ` (Photos: ${formatBytes(quota.usedByGphotos)})`}
            </span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2">
        {settings?.webEnabled && (
          <div className="flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-300">
            <Globe className="h-3.5 w-3.5" />
            <span>
              http://{settings.webHost}:{settings.webPort}
            </span>
          </div>
        )}
        <button
          onClick={onSyncLibrary}
          disabled={syncing || !activeAccount}
          className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
          {syncing ? "Syncing..." : "Sync Library"}
        </button>
        <button
          onClick={onQuickUpload}
          className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
        >
          <Upload className="h-3.5 w-3.5" />
          Upload Unlimited
        </button>
      </div>
    </header>
  );
}
