import { useEffect, useState } from "react";
import { FolderPlus, Play, Trash2, UploadCloud } from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatDate } from "../lib/format";
import type { SyncFolderRecord, SyncHistoryRecord, UploadSummary } from "../lib/types";

interface SyncPageProps {
  refreshSignal: number;
}

export function SyncPage({ refreshSignal }: SyncPageProps) {
  const [folders, setFolders] = useState<SyncFolderRecord[]>([]);
  const [history, setHistory] = useState<SyncHistoryRecord[]>([]);
  const [manualPath, setManualPath] = useState("");
  const [albumName, setAlbumName] = useState("");
  const [uploadResult, setUploadResult] = useState<UploadSummary | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const [f, h] = await Promise.all([bridge.listSyncFolders(), bridge.listSyncHistory()]);
    setFolders(f);
    setHistory(h);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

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
      const res = await bridge.uploadPaths(paths, albumName || undefined, true);
      setUploadResult(res);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-auto p-6 space-y-6">
      <div className="rounded-2xl border border-dashed border-emerald-500/40 bg-emerald-500/5 p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
              <UploadCloud className="h-6 w-6" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">Unlimited Drag & Drop Upload</h2>
              <p className="text-xs text-zinc-400">
                Drop files/folders anywhere in ZeroQuota or pick below. Automatically uses Pixel 1 profile (--use-quota=false).
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <input
              value={albumName}
              onChange={(e) => setAlbumName(e.target.value)}
              placeholder="Optional album name"
              className="w-44 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none"
            />
            <button
              onClick={handleManualUpload}
              disabled={busy}
              className="rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
            >
              {busy ? "Uploading..." : "Pick & Upload"}
            </button>
          </div>
        </div>
        {uploadResult && (
          <div className="mt-4 rounded-xl border border-zinc-800 bg-zinc-950 p-3 text-xs text-zinc-300">
            Uploaded <strong>{uploadResult.succeeded}</strong> / {uploadResult.total} · Skipped (dedup):{" "}
            <strong>{uploadResult.skipped}</strong> · Failed: <strong>{uploadResult.failed}</strong>
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-zinc-100">Watched Auto-Sync Folders</h3>
          <div className="flex items-center gap-2">
            <input
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              placeholder="Folder path (WebUI mode)"
              className="w-60 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none"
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
          <p className="text-xs text-zinc-500">
            No watch folders configured. Auto-Sync skips active downloads (.part, .mdm.part, .crdownload) and verifies file size stability before hashing.
          </p>
        ) : (
          <div className="space-y-2">
            {folders.map((f) => (
              <div
                key={f.id}
                className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-3 text-xs"
              >
                <div>
                  <div className="font-medium text-zinc-100">{f.folderPath}</div>
                  <div className="text-[11px] text-zinc-500">
                    Account: {f.accountEmail} · Last scan: {f.lastScanAt ? formatDate(f.lastScanAt) : "Never"}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={async () => {
                      await bridge.scanSyncFolder(f.id);
                      load();
                    }}
                    className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                  >
                    <Play className="h-3 w-3" /> Scan Now
                  </button>
                  <button
                    onClick={async () => {
                      await bridge.toggleSyncFolder(f.id, !f.enabled);
                      load();
                    }}
                    className={`rounded-lg px-2.5 py-1 font-medium cursor-pointer ${
                      f.enabled
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    {f.enabled ? "Enabled" : "Paused"}
                  </button>
                  <button
                    onClick={async () => {
                      await bridge.removeSyncFolder(f.id);
                      load();
                    }}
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
        <h3 className="mb-3 text-sm font-semibold text-zinc-100">Recent Sync History</h3>
        {history.length === 0 ? (
          <p className="text-xs text-zinc-500">No uploads logged yet.</p>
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
    </div>
  );
}
