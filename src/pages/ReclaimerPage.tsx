import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Sparkles,
  Square,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, formatDate } from "../lib/format";
import { useI18n, type TranslationKey } from "../lib/i18n";
import type {
  ReclaimItemRecord,
  ReclaimJobRecord,
  ReclaimProgressEvent,
} from "../lib/types";
import { ConfirmDialog } from "../components/ConfirmDialog";

interface ReclaimerPageProps {
  spaceConsumingCount: number;
  spaceConsumingBytes: number;
  usedByGphotos: number;
  syncing: boolean;
  onSyncLibrary: () => void;
  refreshSignal: number;
  onChanged: () => void;
}

const STEPS: Array<{ id: string; labelKey: TranslationKey }> = [
  { id: "downloading", labelKey: "reclaim.step.downloading" },
  { id: "exif", labelKey: "reclaim.step.exif" },
  { id: "trashing", labelKey: "reclaim.step.trashing" },
  { id: "await_trash_purge", labelKey: "reclaim.step.await_trash_purge" },
  { id: "reuploading", labelKey: "reclaim.step.reuploading" },
];

function stepIndex(status: string, progressStep?: string): number {
  const s = progressStep || status;
  if (s === "downloading" || s === "running") return 0;
  if (s === "exif" || s === "verified" || s === "exif_fixed") return 1;
  if (s === "trashing") return 2;
  if (s === "await_trash_purge") return 3;
  if (s === "reuploading" || s === "restoring" || s === "restoring_albums") return 4;
  if (s === "done" || s === "completed_with_errors") return 5;
  return -1;
}

function itemStepFlags(state: string) {
  const dl = !["pending", "downloading", "failed"].includes(state);
  const exif = ["exif_fixed", "trashing", "await_trash_purge", "reuploading", "restoring", "done"].includes(state);
  const trash = ["await_trash_purge", "reuploading", "restoring", "done"].includes(state);
  const up = state === "done";
  return { dl, exif, trash, up };
}

export function ReclaimerPage({
  spaceConsumingCount,
  spaceConsumingBytes,
  usedByGphotos,
  syncing,
  onSyncLibrary,
  refreshSignal,
  onChanged,
}: ReclaimerPageProps) {
  const { lang, t, tStatus } = useI18n();
  const [jobs, setJobs] = useState<ReclaimJobRecord[]>([]);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [items, setItems] = useState<ReclaimItemRecord[]>([]);
  const [liveProgress, setLiveProgress] = useState<ReclaimProgressEvent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmKind, setConfirmKind] = useState<null | "start" | "stop" | "force">(null);

  const loadJobs = async () => {
    const list = await bridge.listReclaimJobs();
    setJobs(list);
    if (list.length === 0) {
      setActiveJobId(null);
      setItems([]);
    } else if (!activeJobId || !list.some((j) => j.id === activeJobId)) {
      setActiveJobId(list[0].id);
    }
  };

  useEffect(() => {
    loadJobs();
  }, [refreshSignal]);

  useEffect(() => {
    if (!activeJobId) return;
    bridge.listReclaimItems(activeJobId).then(setItems).catch(() => {});
  }, [activeJobId, refreshSignal]);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "reclaim:progress") {
          const ev = payload as ReclaimProgressEvent;
          setLiveProgress(ev);
          if (ev.jobId === activeJobId) {
            bridge.listReclaimItems(ev.jobId).then(setItems).catch(() => {});
          }
          if (ev.status === "failed" && ev.message) {
            setError(ev.message);
          }
          if (["done", "paused", "stopped", "await_trash_purge", "failed"].includes(ev.status)) {
            loadJobs();
          }
        } else if (kind === "reclaim:updated") {
          loadJobs();
          if (activeJobId) {
            bridge.listReclaimItems(activeJobId).then(setItems).catch(() => {});
          }
        }
      })
      .then((fn) => {
        cleanup = fn;
      });
    return () => {
      if (cleanup) cleanup();
    };
  }, [activeJobId]);

  const activeJob = jobs.find((j) => j.id === activeJobId) || null;

  // Auto-poll Trash every 5s when waiting for user to empty Trash
  useEffect(() => {
    if (!activeJob || activeJob.status !== "await_trash_purge") return;
    const timer = setInterval(async () => {
      try {
        const updated = await bridge.finalizeReclaim(activeJob.id, false);
        if (updated.status !== "await_trash_purge") {
          await loadJobs();
          setItems(await bridge.listReclaimItems(activeJob.id));
          onChanged();
        }
      } catch {
        // Ignore transient poll error
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [activeJob?.id, activeJob?.status]);

  const start = async () => {
    setBusy(true);
    setError("");
    setLiveProgress(null);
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

  const currentProgress =
    liveProgress && activeJob && liveProgress.jobId === activeJob.id ? liveProgress : null;
  const activeIdx = activeJob ? stepIndex(activeJob.status, currentProgress?.step) : -1;
  const overallPct =
    activeJob && activeJob.totalItems > 0
      ? Math.round((activeJob.completedItems / activeJob.totalItems) * 100)
      : 0;

  const formatProgressMessage = (ev: ReclaimProgressEvent): string => {
    const name = ev.filename || "";
    switch (ev.step) {
      case "downloading":
        return name ? t("reclaim.prog.downloading", { name }) : ev.message;
      case "exif":
        return name ? t("reclaim.prog.exif", { name }) : ev.message;
      case "trashing":
        return t("reclaim.prog.trashing");
      case "reuploading":
        return name ? t("reclaim.prog.reuploading", { name }) : ev.message;
      case "restoring":
        return name ? t("reclaim.prog.restoring", { name }) : ev.message;
      case "done":
        return name ? t("reclaim.prog.done", { name }) : ev.message;
      case "paused":
        return t("reclaim.prog.paused");
      case "paused_offline":
        return t("reclaim.prog.paused_offline");
      case "stopped":
        return t("reclaim.prog.stopped");
      default:
        return ev.message;
    }
  };

  return (
    <div className="h-full overflow-auto p-4 sm:p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5">
        <div>
          <h2 className="text-lg font-semibold text-zinc-100">{t("reclaim.title")}</h2>
          <p className="mt-0.5 text-xs text-zinc-400">
            {t("reclaim.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 sm:gap-4">
          <div className="text-right">
            <div className="text-xl font-bold text-amber-300">{formatBytes(spaceConsumingBytes)}</div>
            <div className="text-[11px] text-zinc-400">
              {t("reclaim.itemsCount", { count: spaceConsumingCount })}
            </div>
          </div>
          <button
            onClick={onSyncLibrary}
            disabled={busy || syncing}
            className="flex items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2.5 text-sm font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`h-4 w-4 ${syncing ? "animate-spin" : ""}`} />
            {syncing ? t("reclaim.scanning") : t("reclaim.scanLibrary")}
          </button>
          <button
            onClick={() => setConfirmKind("start")}
            disabled={busy || spaceConsumingCount === 0}
            className="flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
          >
            <Sparkles className="h-4 w-4" />
            {t("reclaim.start")}
          </button>
        </div>
      </div>

      {spaceConsumingCount === 0 && usedByGphotos > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <div className="font-semibold text-amber-100">
                {t("reclaim.detectedMismatchTitle", { size: formatBytes(usedByGphotos) })}
              </div>
              <div className="mt-0.5 text-amber-200/80">
                {t("reclaim.detectedMismatchDesc")}
              </div>
            </div>
          </div>
          <button
            onClick={onSyncLibrary}
            disabled={busy || syncing}
            className="flex shrink-0 items-center gap-1.5 rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
            {syncing ? t("reclaim.scanning") : t("reclaim.scanNow")}
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-4 space-y-2">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-500">
            {t("reclaim.jobs")}
          </h3>
          {jobs.length === 0 ? (
            <p className="text-xs text-zinc-500">{t("reclaim.noJobs")}</p>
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
                  <span className="font-semibold text-zinc-200">{tStatus(j.status)}</span>
                  <span className="text-zinc-500">
                    {j.completedItems}/{j.totalItems}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-zinc-400">
                  <span>{t("reclaim.freed", { size: formatBytes(j.bytesReclaimed) })}</span>
                  <span>{formatDate(j.createdAt, lang)}</span>
                </div>
              </button>
            ))
          )}
        </div>

        <div className="lg:col-span-2 rounded-2xl border border-zinc-800 bg-zinc-950 p-4 space-y-4">
          {!activeJob ? (
            <p className="text-xs text-zinc-500">{t("reclaim.selectJob")}</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold text-zinc-100">{tStatus(activeJob.status)}</div>
                  <div className="text-xs text-zinc-400">
                    {t("reclaim.summary", {
                      done: activeJob.completedItems,
                      failed: activeJob.failedItems,
                      total: activeJob.totalItems,
                      pct: overallPct,
                    })}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {(activeJob.status === "running" || activeJob.status === "reuploading") && (
                    <>
                      <button
                        onClick={() => bridge.pauseReclaim()}
                        className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                      >
                        <Pause className="h-3.5 w-3.5" /> {t("reclaim.pause")}
                      </button>
                      <button
                        onClick={() => setConfirmKind("stop")}
                        className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200 hover:bg-rose-500/20 cursor-pointer"
                      >
                        <Square className="h-3.5 w-3.5" /> {t("reclaim.stop")}
                      </button>
                    </>
                  )}
                  {(activeJob.status === "paused" || activeJob.status === "paused_offline" || activeJob.status === "stopped" || activeJob.status === "failed") && (
                    <button
                      onClick={() => bridge.resumeReclaim(activeJob.id)}
                      className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                    >
                      <Play className="h-3.5 w-3.5" /> {t("reclaim.resume")}
                    </button>
                  )}
                  {activeJob.status === "await_trash_purge" && (
                    <>
                      <button
                        onClick={() => bridge.openTrashWindow()}
                        className="flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25 cursor-pointer"
                      >
                        <ExternalLink className="h-3.5 w-3.5" /> {t("reclaim.emptyTrash")}
                      </button>
                      <button
                        onClick={() => finalize(activeJob.id, false)}
                        disabled={busy}
                        className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" /> {t("reclaim.continue")}
                      </button>
                      <button
                        onClick={() => setConfirmKind("force")}
                        disabled={busy}
                        className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 cursor-pointer"
                      >
                        {t("reclaim.forceReupload")}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* 5-step pipeline bar */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
                {STEPS.map((st, idx) => {
                  const done = activeIdx > idx || activeJob.status === "done";
                  const current = activeIdx === idx && activeJob.status !== "done";
                  return (
                    <div
                      key={st.id}
                      className={`rounded-xl border px-2.5 py-2 text-[11px] ${
                        done
                          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                          : current
                          ? "border-sky-500/40 bg-sky-500/10 text-sky-200"
                          : "border-zinc-800 bg-zinc-900/40 text-zinc-500"
                      }`}
                    >
                      <div className="flex items-center gap-1.5 font-medium">
                        {done ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                        ) : current ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
                        ) : (
                          <span className="h-2 w-2 rounded-full bg-zinc-600 shrink-0" />
                        )}
                        <span className="truncate">{t(st.labelKey)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>

              {currentProgress && currentProgress.filename && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-2 font-medium text-zinc-100 truncate">
                      {currentProgress.isVideo ? (
                        <Film className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                      ) : (
                        <ImageIcon className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                      )}
                      <span className="truncate">{formatProgressMessage(currentProgress)}</span>
                    </span>
                    <span className="text-[11px] text-zinc-400 shrink-0 ml-2">
                      {currentProgress.totalBytes
                        ? `${formatBytes(currentProgress.downloadedBytes)} / ${formatBytes(currentProgress.totalBytes)}`
                        : `${currentProgress.itemPercent}%`}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className="h-full rounded-full bg-emerald-400 transition-all duration-200"
                      style={{ width: `${currentProgress.itemPercent}%` }}
                    />
                  </div>
                </div>
              )}

              {activeJob.status === "paused_offline" && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                  {t("reclaim.offlineBannerBefore")} <strong>{t("reclaim.resume")}</strong>{" "}
                  {t("reclaim.offlineBannerAfter")}
                </div>
              )}

              {activeJob.status === "await_trash_purge" && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                  {t("reclaim.trashBannerBefore")} <strong>{t("reclaim.emptyTrash")}</strong>{" "}
                  {t("reclaim.trashBannerAfter")}
                </div>
              )}

              <div className="max-h-96 overflow-auto rounded-xl border border-zinc-800">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-zinc-900 text-[11px] uppercase text-zinc-500">
                    <tr>
                      <th className="px-3 py-2">{t("reclaim.colFile")}</th>
                      <th className="px-3 py-2">{t("reclaim.colSize")}</th>
                      <th className="px-3 py-2">{t("reclaim.colSteps")}</th>
                      <th className="px-3 py-2">{t("reclaim.colStatus")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/80">
                    {items.map((it) => {
                      const f = itemStepFlags(it.state);
                      return (
                        <tr key={it.id} className="hover:bg-zinc-900/40">
                          <td className="px-3 py-2 text-zinc-200 max-w-[230px]">
                            <div className="flex items-center gap-1.5 truncate">
                              {it.isVideo ? (
                                <Film className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                              ) : (
                                <ImageIcon className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                              )}
                              <span className="truncate">{it.filename || it.mediaKey}</span>
                            </div>
                          </td>
                          <td className="px-3 py-2 text-zinc-400">{formatBytes(it.sizeBytes)}</td>
                          <td className="px-3 py-2 text-[10px] whitespace-nowrap space-x-1.5">
                            <span className={f.dl ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillDl")}{f.dl ? " ✓" : ""}</span>
                            <span className={f.exif ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillExif")}{f.exif ? " ✓" : ""}</span>
                            <span className={f.trash ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillTrash")}{f.trash ? " ✓" : ""}</span>
                            <span className={f.up ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillUp")}{f.up ? " ✓" : ""}</span>
                          </td>
                          <td className="px-3 py-2">
                            <span
                              className={`rounded-md px-2 py-0.5 text-[10px] font-medium ${
                                it.state === "done"
                                  ? "bg-emerald-500/20 text-emerald-300"
                                  : it.state === "failed"
                                  ? "bg-rose-500/20 text-rose-300"
                                  : "bg-zinc-800 text-zinc-200"
                              }`}
                            >
                              {tStatus(it.state)}
                            </span>
                            {it.error && <div className="mt-1 text-[10px] text-rose-400">{it.error}</div>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmKind === "start"}
        title={t("reclaim.confirmStartTitle")}
        description={t("reclaim.confirmStartDesc", {
          count: spaceConsumingCount,
          size: formatBytes(spaceConsumingBytes),
        })}
        confirmLabel={t("reclaim.confirmStartBtn")}
        cancelLabel={t("common.no")}
        danger={false}
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          await start();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "stop"}
        title={t("reclaim.confirmStopTitle")}
        description={t("reclaim.confirmStopDesc")}
        confirmLabel={t("reclaim.confirmStopBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          setConfirmKind(null);
          bridge.stopReclaim();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "force"}
        title={t("reclaim.confirmForceTitle")}
        description={t("reclaim.confirmForceDesc")}
        confirmLabel={t("reclaim.confirmForceBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          if (activeJob) await finalize(activeJob.id, true);
        }}
      />
    </div>
  );
}
