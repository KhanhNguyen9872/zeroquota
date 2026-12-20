import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Copy,
  Film,
  FolderPlus,
  Image as ImageIcon,
  Loader2,
  Pause,
  Play,
  RotateCw,
  Square,
  Trash2,
  UploadCloud,
  XCircle,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, formatDate } from "../lib/format";
import type { SyncFolderRecord, SyncHistoryRecord, UploadQueueSnapshot } from "../lib/types";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";

interface SyncPageProps {
  refreshSignal: number;
  activeAccountEmail?: string;
}

const EMPTY_QUEUE: UploadQueueSnapshot = {
  status: "idle",
  total: 0,
  completed: 0,
  skipped: 0,
  failed: 0,
  currentId: null,
  items: [],
};

export function SyncPage({ refreshSignal, activeAccountEmail }: SyncPageProps) {
  const [folders, setFolders] = useState<SyncFolderRecord[]>([]);
  const [history, setHistory] = useState<SyncHistoryRecord[]>([]);
  const [queue, setQueue] = useState<UploadQueueSnapshot>(EMPTY_QUEUE);
  const [manualPath, setManualPath] = useState("");
  const [albumName, setAlbumName] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmStopQueue, setConfirmStopQueue] = useState(false);
  const [pendingRemoveFolder, setPendingRemoveFolder] = useState<SyncFolderRecord | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);

  const load = async () => {
    const [f, h, q] = await Promise.all([
      bridge.listSyncFolders(),
      bridge.listSyncHistory(),
      bridge.getUploadQueue(),
    ]);
    setFolders(f);
    setHistory(h);
    setQueue(q);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "queue:updated") {
          void payload;
          bridge.getUploadQueue().then(setQueue).catch(() => {});
        } else if (kind === "upload:done" || kind === "account:switched") {
          load();
        }
      })
      .then((fn) => {
        cleanup = fn;
      });
    return () => {
      if (cleanup) cleanup();
    };
  }, []);

  const handleAddFolder = async () => {
    const picked = (await bridge.pickFolder()) || manualPath.trim();
    if (!picked) return;
    await bridge.addSyncFolder({
      id: "",
      accountEmail: "",
      folderPath: picked,
      enabled: true,
      recursive: true,
      createAlbum: false,
      deleteAfterUpload: false,
      excludeGlobs: ".part,.mdm.part,.crdownload,.tmp,~$",
      lastScanAt: null,
    });
    setManualPath("");
    load();
  };

  const handleManualUpload = async () => {
    const files = await bridge.pickFiles(true);
    const paths = files.length > 0 ? files : manualPath.trim() ? [manualPath.trim()] : [];
    if (paths.length === 0) return;
    setBusy(true);
    try {
      const snap = await bridge.enqueueUploads(paths, albumName || undefined);
      setQueue(snap);
    } finally {
      setBusy(false);
    }
  };

  const doneCount = queue.completed + queue.skipped + queue.failed;
  const overallPct = queue.total > 0 ? Math.round((doneCount / queue.total) * 100) : 0;
  const activeItem = queue.items.find((i) => i.id === queue.currentId) || null;

  return (
    <div className="h-full overflow-auto p-4 sm:p-6 space-y-6">
      <div className="rounded-2xl border border-dashed border-emerald-500/40 bg-emerald-500/5 p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
              <UploadCloud className="h-6 w-6" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-zinc-100">Drag &amp; Drop Upload</h2>
                {activeAccountEmail && (
                  <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                    {activeAccountEmail}
                  </span>
                )}
              </div>
              <p className="text-xs text-zinc-400">
                Drop photos, videos, or folders anywhere to queue zero-quota backup for this account.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <input
              value={albumName}
              onChange={(e) => setAlbumName(e.target.value)}
              placeholder="Album (optional)"
              className="w-40 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none"
            />
            <button
              onClick={handleManualUpload}
              disabled={busy}
              className="rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
            >
              {busy ? "Adding..." : "Choose Files"}
            </button>
          </div>
        </div>
      </div>

      {/* Live Transfer Queue */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h3 className="text-sm font-semibold text-zinc-100">Transfer Queue</h3>
            <span
              className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold uppercase ${
                queue.status === "running"
                  ? "bg-emerald-500/20 text-emerald-300"
                  : queue.status === "paused" || queue.status === "waiting_network"
                  ? "bg-amber-500/20 text-amber-300"
                  : queue.status === "stopped"
                  ? "bg-rose-500/20 text-rose-300"
                  : "bg-zinc-800 text-zinc-400"
              }`}
            >
              {queue.status === "waiting_network" ? "Waiting for network" : queue.status}
            </span>
            {queue.total > 0 && (
              <span className="text-xs text-zinc-400">
                {doneCount}/{queue.total} ({overallPct}%) · {queue.completed} done · {queue.skipped} skipped · {queue.failed} failed
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {queue.status === "running" && (
              <button
                onClick={() => bridge.pauseUploadQueue().then(setQueue)}
                className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                <Pause className="h-3.5 w-3.5" /> Pause
              </button>
            )}
            {queue.status === "paused" && (
              <button
                onClick={() => bridge.resumeUploadQueue().then(setQueue)}
                className="flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
              >
                <Play className="h-3.5 w-3.5" /> Resume
              </button>
            )}
            {(queue.status === "running" || queue.status === "paused" || queue.status === "waiting_network") && (
              <button
                onClick={() => setConfirmStopQueue(true)}
                className="flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-200 hover:bg-rose-500/20 cursor-pointer"
              >
                <Square className="h-3.5 w-3.5" /> Stop
              </button>
            )}
            {queue.items.length > 0 && (
              <button
                onClick={() => bridge.clearUploadQueue().then(setQueue)}
                className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                Clear Done
              </button>
            )}
          </div>
        </div>

        {queue.total > 0 && (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full rounded-full bg-emerald-400 transition-all duration-200"
              style={{ width: `${overallPct}%` }}
            />
          </div>
        )}

        {activeItem && (
          <div className="flex items-center justify-between rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-2.5 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400 shrink-0" />
              {activeItem.isVideo ? (
                <Film className="h-3.5 w-3.5 text-sky-300 shrink-0" />
              ) : (
                <ImageIcon className="h-3.5 w-3.5 text-emerald-300 shrink-0" />
              )}
              <span className="truncate font-medium text-zinc-100">
                Syncing {activeItem.filename}
              </span>
            </div>
            <span className="text-[11px] text-zinc-400 shrink-0 ml-2">
              {formatBytes(activeItem.sizeBytes)}
            </span>
          </div>
        )}

        {queue.items.length === 0 ? (
          <p className="text-xs text-zinc-500">Queue is empty. Drop files or click Sync on a watched folder.</p>
        ) : (
          <div className="max-h-64 overflow-auto rounded-xl border border-zinc-800 divide-y divide-zinc-800/80">
            {queue.items.map((it) => (
              <div
                key={it.id}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const items = [];
                  if (it.status === "failed" || it.status === "cancelled") {
                    items.push({
                      id: "retry",
                      label: "Retry Upload",
                      icon: <RotateCw className="h-3.5 w-3.5 text-emerald-400" />,
                      onSelect: () => {
                        void bridge
                          .enqueueUploads([it.path], it.album || undefined)
                          .then(setQueue);
                      },
                    });
                  }
                  items.push(
                    {
                      id: "copy-path",
                      label: "Copy File Path",
                      icon: <Copy className="h-3.5 w-3.5" />,
                      onSelect: () => void navigator.clipboard.writeText(it.path).catch(() => {}),
                    },
                    { id: "sep-q", separator: true },
                    {
                      id: "clear-finished",
                      label: "Clear Finished",
                      icon: <Trash2 className="h-3.5 w-3.5" />,
                      onSelect: () => void bridge.clearUploadQueue().then(setQueue),
                    }
                  );
                  setMenu({ x: e.clientX, y: e.clientY, header: it.filename, items });
                }}
                className="flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-zinc-900/40"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {it.status === "done" ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                  ) : it.status === "uploading" ? (
                    <Loader2 className="h-4 w-4 animate-spin text-sky-400 shrink-0" />
                  ) : it.status === "failed" ? (
                    <XCircle className="h-4 w-4 text-rose-400 shrink-0" />
                  ) : (
                    <span className="h-2 w-2 rounded-full bg-zinc-600 shrink-0 mx-1" />
                  )}
                  {it.isVideo ? (
                    <Film className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                  ) : (
                    <ImageIcon className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <div className="truncate text-zinc-200">{it.filename}</div>
                    {it.error && <div className="text-[10px] text-rose-400 truncate">{it.error}</div>}
                  </div>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className="text-[11px] text-zinc-500">{formatBytes(it.sizeBytes)}</span>
                  <span
                    className={`rounded-md px-2 py-0.5 text-[10px] font-medium ${
                      it.status === "done"
                        ? "bg-emerald-500/20 text-emerald-300"
                        : it.status === "uploading"
                        ? "bg-sky-500/20 text-sky-300"
                        : it.status === "failed"
                        ? "bg-rose-500/20 text-rose-300"
                        : "bg-zinc-800 text-zinc-300"
                    }`}
                  >
                    {it.status}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-zinc-100">Watched Folders</h3>
            <p className="text-xs text-zinc-500">New media in these folders backs up automatically.</p>
          </div>
          <div className="flex items-center gap-2">
            <input
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              placeholder="Folder path"
              className="w-56 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none"
            />
            <button
              onClick={handleAddFolder}
              className="flex items-center gap-1.5 rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-white cursor-pointer"
            >
              <FolderPlus className="h-3.5 w-3.5" /> Add Folder
            </button>
          </div>
        </div>

        {folders.length === 0 ? (
          <p className="text-xs text-zinc-500">No folders added yet.</p>
        ) : (
          <div className="space-y-2">
            {folders.map((f) => (
              <div
                key={f.id}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const base = f.folderPath.split(/[/\\]/).filter(Boolean).pop() || f.folderPath;
                  setMenu({
                    x: e.clientX,
                    y: e.clientY,
                    header: base,
                    items: [
                      {
                        id: "scan",
                        label: "Scan Now",
                        icon: <Play className="h-3.5 w-3.5 text-emerald-400" />,
                        onSelect: () => {
                          void bridge.scanSyncFolder(f.id).then(setQueue);
                        },
                      },
                      {
                        id: "toggle",
                        label: f.enabled ? "Pause Watching" : "Resume Watching",
                        icon: f.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />,
                        onSelect: () => {
                          void bridge.toggleSyncFolder(f.id, !f.enabled).then(() => load());
                        },
                      },
                      {
                        id: "copy-folder",
                        label: "Copy Folder Path",
                        icon: <Copy className="h-3.5 w-3.5" />,
                        onSelect: () => void navigator.clipboard.writeText(f.folderPath).catch(() => {}),
                      },
                      { id: "sep-f", separator: true },
                      {
                        id: "remove",
                        label: "Remove Folder",
                        icon: <Trash2 className="h-3.5 w-3.5" />,
                        danger: true,
                        onSelect: () => setPendingRemoveFolder(f),
                      },
                    ],
                  });
                }}
                className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-3 text-xs"
              >
                <div>
                  <div className="font-medium text-zinc-100">{f.folderPath}</div>
                  <div className="text-[11px] text-zinc-500">
                    {f.accountEmail} · {f.lastScanAt ? formatDate(f.lastScanAt) : "Not scanned"}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={async () => {
                      const snap = await bridge.scanSyncFolder(f.id);
                      setQueue(snap);
                    }}
                    className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                  >
                    <Play className="h-3 w-3" /> Sync
                  </button>
                  <button
                    onClick={async () => {
                      await bridge.toggleSyncFolder(f.id, !f.enabled);
                      load();
                    }}
                    className={`rounded-lg px-2.5 py-1 font-medium cursor-pointer ${
                      f.enabled ? "bg-emerald-500/20 text-emerald-300" : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    {f.enabled ? "On" : "Off"}
                  </button>
                  <button
                    onClick={() => setPendingRemoveFolder(f)}
                    className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5">
        <h3 className="mb-3 text-sm font-semibold text-zinc-100">Recent Activity</h3>
        {history.length === 0 ? (
          <p className="text-xs text-zinc-500">Nothing uploaded yet.</p>
        ) : (
          <div className="max-h-72 overflow-auto rounded-xl border border-zinc-800">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-zinc-900 text-[11px] uppercase text-zinc-500">
                <tr>
                  <th className="px-3 py-2">File</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/80">
                {history.map((h) => (
                  <tr key={h.id}>
                    <td className="px-3 py-2 text-zinc-300 truncate max-w-[380px]">{h.filePath}</td>
                    <td className="px-3 py-2">
                      <span
                        className={`rounded-md px-2 py-0.5 text-[10px] font-medium ${
                          h.status === "uploaded"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : h.status === "failed"
                            ? "bg-rose-500/20 text-rose-300"
                            : "bg-zinc-800 text-zinc-300"
                        }`}
                      >
                        {h.status}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-zinc-500">{formatDate(h.uploadedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />

      <ConfirmDialog
        open={confirmStopQueue}
        title="Stop Transfer Queue?"
        description="Remaining queued items will be cancelled. Already uploaded files remain safely in Google Photos."
        confirmLabel="Yes, Stop Queue"
        cancelLabel="No"
        danger
        onCancel={() => setConfirmStopQueue(false)}
        onConfirm={() => {
          setConfirmStopQueue(false);
          bridge.stopUploadQueue().then(setQueue);
        }}
      />

      <ConfirmDialog
        open={pendingRemoveFolder !== null}
        title="Remove Watched Folder?"
        description={`Stop auto-syncing "${pendingRemoveFolder?.folderPath || ""}"? Local files will NOT be deleted.`}
        confirmLabel="Yes, Remove"
        cancelLabel="No"
        danger
        onCancel={() => setPendingRemoveFolder(null)}
        onConfirm={async () => {
          const target = pendingRemoveFolder;
          setPendingRemoveFolder(null);
          if (!target) return;
          await bridge.removeSyncFolder(target.id);
          load();
        }}
      />
    </div>
  );
}
