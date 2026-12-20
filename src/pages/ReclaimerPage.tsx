import { useEffect, useState } from "react";
import { CheckCircle2, ExternalLink, Pause, Play, Sparkles, ShieldCheck } from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, formatDate } from "../lib/format";
import type { ReclaimItemRecord, ReclaimJobRecord } from "../lib/types";

interface ReclaimerPageProps {
  spaceConsumingCount: number;
  spaceConsumingBytes: number;
  refreshSignal: number;
  onChanged: () => void;
}

export function ReclaimerPage({
  spaceConsumingCount,
  spaceConsumingBytes,
  refreshSignal,
  onChanged,
}: ReclaimerPageProps) {
  const [jobs, setJobs] = useState<ReclaimJobRecord[]>([]);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [items, setItems] = useState<ReclaimItemRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const loadJobs = async () => {
    const list = await bridge.listReclaimJobs();
    setJobs(list);
    if (!activeJobId && list.length > 0) setActiveJobId(list[0].id);
  };

  useEffect(() => {
    loadJobs();
  }, [refreshSignal]);

  useEffect(() => {
    if (!activeJobId) return;
    bridge.listReclaimItems(activeJobId).then(setItems).catch(() => {});
  }, [activeJobId, refreshSignal]);

  const activeJob = jobs.find((j) => j.id === activeJobId) || null;

  const start = async () => {
    setBusy(true);
    setError("");
    try {
      const job = await bridge.startReclaim();
      setActiveJobId(job.id);
      await loadJobs();
      onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const finalize = async (jobId: string, skipTrashCheck = false) => {
    setBusy(true);
    setError("");
    try {
      await bridge.finalizeReclaim(jobId, skipTrashCheck);
      await loadJobs();
      setItems(await bridge.listReclaimItems(jobId));
      onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-auto p-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5">
        <div>
          <h2 className="text-lg font-semibold text-zinc-100">Quota → Unlimited Reclaimer</h2>
          <p className="mt-1 text-xs text-zinc-400">
            Safe state machine: Snapshot Albums → Download Original → Verify Magic Header & SHA-1 → Fix EXIF (+07:00) → Trash → Reupload Unlimited → Restore Albums.
          </p>
        </div>

        <div className="flex items-center gap-4">
          <div className="text-right">
            <div className="text-xl font-bold text-amber-300">{formatBytes(spaceConsumingBytes)}</div>
            <div className="text-[11px] text-zinc-400">{spaceConsumingCount} space-consuming items</div>
          </div>
          <button
            onClick={start}
            disabled={busy || spaceConsumingCount === 0}
            className="flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
          >
            <Sparkles className="h-4 w-4" />
            Start Reclaim
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2 rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-4 py-2.5 text-xs text-emerald-300">
        <ShieldCheck className="h-4 w-4 shrink-0" />
        <span>
          Hard Safety Gate active: cloud originals are <strong>never</strong> moved to Trash until the local download passes integrity validation and SHA-1 hashing.
        </span>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-4 space-y-2">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-500">
            Reclaim Jobs
          </h3>
          {jobs.length === 0 ? (
            <p className="text-xs text-zinc-500">No jobs yet.</p>
          ) : (
            jobs.map((j) => (
              <button
                key={j.id}
                onClick={() => setActiveJobId(j.id)}
                className={`w-full rounded-xl border p-3 text-left transition cursor-pointer ${
                  j.id === activeJobId
                    ? "border-emerald-500/40 bg-emerald-500/10"
                    : "border-zinc-800 bg-zinc-900/50 hover:border-zinc-700"
                }`}
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-zinc-200">{j.status}</span>
                  <span className="text-zinc-500">
                    {j.completedItems}/{j.totalItems}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-zinc-400">
                  <span>{formatBytes(j.bytesReclaimed)} reclaimed</span>
                  <span>{formatDate(j.createdAt)}</span>
                </div>
              </button>
            ))
          )}
        </div>

        <div className="lg:col-span-2 rounded-2xl border border-zinc-800 bg-zinc-950 p-4 space-y-4">
          {!activeJob ? (
            <p className="text-xs text-zinc-500">Select or start a reclaim job to inspect pipeline state.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold text-zinc-100">Job Status: {activeJob.status}</div>
                  <div className="text-xs text-zinc-400">
                    Completed {activeJob.completedItems} · Failed {activeJob.failedItems} · Total {activeJob.totalItems}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {activeJob.status === "running" && (
                    <button
                      onClick={() => bridge.pauseReclaim()}
                      className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                    >
                      <Pause className="h-3.5 w-3.5" /> Pause
                    </button>
                  )}
                  {activeJob.status === "paused" && (
                    <button
                      onClick={() => bridge.resumeReclaim(activeJob.id)}
                      className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 cursor-pointer"
                    >
                      <Play className="h-3.5 w-3.5" /> Resume
                    </button>
                  )}
                  {activeJob.status === "await_trash_purge" && (
                    <>
                      <button
                        onClick={() => bridge.openTrashWindow()}
                        className="flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25 cursor-pointer"
                      >
                        <ExternalLink className="h-3.5 w-3.5" /> Open Trash
                      </button>
                      <button
                        onClick={() => finalize(activeJob.id, false)}
                        disabled={busy}
                        className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" /> Verify Empty & Reupload
                      </button>
                    </>
                  )}
                </div>
              </div>

              <div className="max-h-96 overflow-auto rounded-xl border border-zinc-800">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-zinc-900 text-[11px] uppercase text-zinc-500">
                    <tr>
                      <th className="px-3 py-2">File</th>
                      <th className="px-3 py-2">Size</th>
                      <th className="px-3 py-2">Albums</th>
                      <th className="px-3 py-2">State</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/80">
                    {items.map((it) => (
                      <tr key={it.id} className="hover:bg-zinc-900/40">
                        <td className="px-3 py-2 text-zinc-200 truncate max-w-[220px]">
                          {it.filename || it.mediaKey}
                        </td>
                        <td className="px-3 py-2 text-zinc-400">{formatBytes(it.sizeBytes)}</td>
                        <td className="px-3 py-2 text-zinc-400">{it.albumKeys.length}</td>
                        <td className="px-3 py-2">
                          <span className="rounded-md bg-zinc-800 px-2 py-0.5 text-[10px] font-medium text-zinc-200">
                            {it.state}
                          </span>
                          {it.error && <div className="mt-1 text-[10px] text-rose-400">{it.error}</div>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
