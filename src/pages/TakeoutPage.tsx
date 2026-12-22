import { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Copy,
  FileArchive,
  FolderOpen,
  History,
  Info,
  Loader2,
  PackageOpen,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { formatDate } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type {
  TakeoutProgressEvent,
  TakeoutReport,
  TakeoutRunRecord,
} from "../lib/types";
import { Collapsible } from "../components/Collapsible";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { InlineErrorAlert } from "../components/ErrorBanner";
import { ListRowsSkeleton } from "../components/PageSkeletons";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";

interface TakeoutPageProps {
  initialPath?: string;
  refreshSignal?: number;
}

export function TakeoutPage({ initialPath, refreshSignal = 0 }: TakeoutPageProps) {
  const { lang, t, tStatus } = useI18n();
  const [sourcePath, setSourcePath] = useState(initialPath || "");
  const [report, setReport] = useState<TakeoutReport | null>(null);
  const [runs, setRuns] = useState<TakeoutRunRecord[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(true);
  const [busyMode, setBusyMode] = useState<null | "preview" | "import">(null);
  const [progress, setProgress] = useState<TakeoutProgressEvent | null>(null);
  const busy = busyMode !== null;
  const [error, setError] = useState("");
  const [historyOpen, setHistoryOpen] = useState(true);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [pendingDeleteRun, setPendingDeleteRun] = useState<TakeoutRunRecord | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  useEffect(() => {
    if (initialPath) setSourcePath(initialPath);
  }, [initialPath]);

  const loadRuns = () =>
    bridge
      .listTakeoutRuns()
      .then(setRuns)
      .catch(() => {})
      .finally(() => setLoadingRuns(false));

  useEffect(() => {
    loadRuns();
  }, [refreshSignal]);

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "takeout:progress") {
          const ev = payload as TakeoutProgressEvent;
          if (ev && typeof ev === "object") {
            setProgress(ev);
          }
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else cleanup = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, []);

  const pickZip = async () => {
    const picked = await bridge.pickFiles(false, [
      { name: t("takeout.filterZip"), extensions: ["zip"] },
    ]);
    if (picked[0]) setSourcePath(picked[0]);
  };

  const pickFolder = async () => {
    const picked = await bridge.pickFolder();
    if (picked) setSourcePath(picked);
  };

  const run = async (dryRun: boolean) => {
    if (!sourcePath.trim()) return;
    setBusyMode(dryRun ? "preview" : "import");
    setProgress({
      runId: "",
      phase: "scanning",
      processed: 0,
      total: 0,
      percent: 0,
      message: t("takeout.progressScanning"),
    });
    setError("");
    try {
      const rep = await bridge.importTakeout(sourcePath.trim(), dryRun);
      setReport(rep);
      loadRuns();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyMode(null);
      setProgress(null);
    }
  };

  const progressPct =
    progress && progress.total > 0
      ? Math.min(
          100,
          progress.percent > 0
            ? Math.round(progress.percent)
            : Math.round((progress.processed / progress.total) * 100)
        )
      : null;

  const progressPhaseLabel = (phase: string) => {
    if (phase === "uploading") return t("takeout.progressUploading");
    if (phase === "exif" || phase === "extracting") return t("takeout.progressExif");
    if (phase === "finalizing") return t("takeout.progressFinalizing");
    return t("takeout.progressScanning");
  };

  return (
    <div className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 sm:pb-8 space-y-4 sm:space-y-5">
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-5 space-y-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
            <PackageOpen className="h-4 w-4 sm:h-5 sm:w-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
              {t("takeout.title")}
            </h2>
            <p className="mt-0.5 text-xs text-zinc-400">{t("takeout.subtitle")}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            value={sourcePath}
            onChange={(e) => setSourcePath(e.target.value)}
            placeholder={t("takeout.placeholder")}
            disabled={busy}
            className="min-w-0 w-full lg:min-w-[260px] lg:flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50 disabled:opacity-60"
          />
          {isTauri() && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void pickZip()}
                className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer zq-press"
              >
                <FileArchive className="h-3.5 w-3.5 text-emerald-400" />
                {t("takeout.pickZip")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void pickFolder()}
                className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer zq-press"
              >
                <FolderOpen className="h-3.5 w-3.5 text-sky-400" />
                {t("takeout.pickFolder")}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void run(true)}
            disabled={busy || !sourcePath.trim()}
            className="flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer zq-press"
          >
            {busyMode === "preview" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Search className="h-3.5 w-3.5" />
            )}
            {t("takeout.preview")}
          </button>
          <button
            type="button"
            onClick={() => void run(false)}
            disabled={busy || !sourcePath.trim()}
            className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
          >
            {busyMode === "import" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            {busyMode === "import" ? t("takeout.importing") : t("takeout.import")}
          </button>
        </div>

        <div className="flex items-center gap-2 rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-3 py-2 text-[11px] text-zinc-400">
          <Info className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          <span>{t("takeout.zipStreamHint")}</span>
        </div>

        {busy && progress && (
          <div className="rounded-xl border border-sky-500/35 bg-sky-500/10 p-3.5 space-y-2 zq-animate-toast">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-sky-400" />
                <span className="font-medium text-sky-100 truncate">
                  {progress.message || progressPhaseLabel(progress.phase)}
                </span>
              </div>
              {progress.total > 0 && (
                <span className="shrink-0 text-[11px] font-semibold text-sky-300 tabular-nums">
                  {progress.processed.toLocaleString()} / {progress.total.toLocaleString()}
                  {progressPct !== null ? ` (${progressPct}%)` : ""}
                </span>
              )}
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-900/90">
              {progressPct !== null ? (
                <div
                  className="h-full rounded-full bg-sky-400 transition-all duration-300"
                  style={{ width: `${Math.max(progressPct, 3)}%` }}
                />
              ) : (
                <div className="h-full w-1/3 rounded-full bg-sky-400/80 animate-pulse" />
              )}
            </div>
          </div>
        )}

        {error && (
          <InlineErrorAlert
            message={error}
            source="page:takeout"
            onDismiss={() => setError("")}
          />
        )}
      </div>

      {report && (
        <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
          {[
            {
              label: t("takeout.statTotal"),
              value: report.totalMedia.toLocaleString(),
              accent: "text-zinc-100",
            },
            {
              label: t("takeout.statDupes"),
              value: (report.intraArchiveDupes + report.crossDbDupes).toLocaleString(),
              accent: "text-amber-300",
            },
            {
              label: t("takeout.statDates"),
              value: (
                report.exifInjectedFromJson + report.exifInjectedFromFilename
              ).toLocaleString(),
              accent: "text-sky-300",
            },
            {
              label: t("takeout.statUploaded"),
              value: report.uploaded.toLocaleString(),
              accent: "text-emerald-400",
            },
          ].map((stat) => (
            <div
              key={stat.label}
              className="rounded-xl border border-zinc-800 bg-zinc-950 p-4"
            >
              <div className="text-[11px] text-zinc-500">{stat.label}</div>
              <div className={`mt-1 text-xl font-bold tabular-nums ${stat.accent}`}>
                {stat.value}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 overflow-hidden">
        <div
          role="button"
          tabIndex={0}
          onClick={() => setHistoryOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setHistoryOpen((v) => !v);
            }
          }}
          className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-5 py-3.5 hover:bg-zinc-900/50 transition cursor-pointer select-none"
        >
          <div className="flex items-center gap-2 min-w-0">
            <History className="h-4 w-4 text-emerald-400 shrink-0" />
            <h3 className="text-sm font-semibold text-zinc-100 truncate">
              {t("takeout.history")}
            </h3>
            <span className="rounded-md border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 tabular-nums">
              {runs.length}
            </span>
          </div>
          <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
            {runs.length > 0 && (
              <button
                type="button"
                onClick={() => setConfirmClearAll(true)}
                className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-300 hover:bg-zinc-800 hover:text-rose-300 cursor-pointer zq-press"
              >
                <Trash2 className="h-3 w-3" />
                {t("takeout.clearHistory")}
              </button>
            )}
            <button
              type="button"
              onClick={() => setHistoryOpen((v) => !v)}
              aria-label={historyOpen ? t("ui.collapse") : t("ui.expand")}
              className="rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              {historyOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        <Collapsible open={historyOpen}>
          <div className="border-t border-zinc-800/80 p-4 sm:p-5">
            {loadingRuns && runs.length === 0 ? (
              <ListRowsSkeleton rows={3} />
            ) : runs.length === 0 ? (
              <p className="text-xs text-zinc-500">{t("takeout.noImports")}</p>
            ) : (
              <>
                <div className="sm:hidden space-y-2">
                  {runs.map((r) => (
                    <div
                      key={r.id}
                      className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-3 space-y-1.5 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 font-medium text-zinc-200 break-all">
                          {r.sourcePath.split(/[/\\]/).filter(Boolean).pop() ||
                            r.sourcePath}
                        </div>
                        <button
                          type="button"
                          title={t("takeout.deleteRun")}
                          onClick={() => setPendingDeleteRun(r)}
                          className="shrink-0 rounded-lg p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-400">
                        <span>{tStatus(r.status)}</span>
                        <span>
                          {t("takeout.colMedia")}: {r.totalMedia}
                        </span>
                        <span>
                          {t("takeout.colDuplicates")}: {r.dupesSkipped}
                        </span>
                        <span className="text-emerald-400">
                          {t("takeout.colUploaded")}: {r.uploaded}
                        </span>
                      </div>
                      <div className="text-[10px] text-zinc-500">
                        {formatDate(r.createdAt, lang)}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="hidden sm:block overflow-auto rounded-xl border border-zinc-800">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-zinc-900 text-[11px] uppercase text-zinc-500">
                      <tr>
                        <th className="px-3 py-2">{t("takeout.colSource")}</th>
                        <th className="px-3 py-2">{t("takeout.colStatus")}</th>
                        <th className="px-3 py-2">{t("takeout.colMedia")}</th>
                        <th className="px-3 py-2">{t("takeout.colDuplicates")}</th>
                        <th className="px-3 py-2">{t("takeout.colUploaded")}</th>
                        <th className="px-3 py-2">{t("takeout.colDate")}</th>
                        <th className="w-10 px-2 py-2" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/80">
                      {runs.map((r) => (
                        <tr
                          key={r.id}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setMenu({
                              x: e.clientX,
                              y: e.clientY,
                              header:
                                r.sourcePath.split(/[/\\]/).filter(Boolean).pop() ||
                                r.sourcePath,
                              items: [
                                {
                                  id: "copy-src",
                                  label: t("takeout.copySourcePath"),
                                  icon: <Copy className="h-3.5 w-3.5" />,
                                  onSelect: () =>
                                    void copyTextToClipboard(r.sourcePath),
                                },
                                { id: "sep-t", separator: true },
                                {
                                  id: "del-run",
                                  label: t("takeout.deleteRun"),
                                  icon: <Trash2 className="h-3.5 w-3.5" />,
                                  danger: true,
                                  onSelect: () => setPendingDeleteRun(r),
                                },
                              ],
                            });
                          }}
                          className="hover:bg-zinc-900/40 transition"
                        >
                          <td
                            className="px-3 py-2 text-zinc-300 truncate max-w-[260px]"
                            title={r.sourcePath}
                          >
                            {r.sourcePath}
                          </td>
                          <td className="px-3 py-2 text-zinc-200">
                            {tStatus(r.status)}
                          </td>
                          <td className="px-3 py-2 text-zinc-400 tabular-nums">
                            {r.totalMedia}
                          </td>
                          <td className="px-3 py-2 text-zinc-400 tabular-nums">
                            {r.dupesSkipped}
                          </td>
                          <td className="px-3 py-2 text-emerald-400 tabular-nums">
                            {r.uploaded}
                          </td>
                          <td className="px-3 py-2 text-zinc-500 whitespace-nowrap">
                            {formatDate(r.createdAt, lang)}
                          </td>
                          <td className="px-2 py-2 text-right">
                            <button
                              type="button"
                              title={t("takeout.deleteRun")}
                              onClick={() => setPendingDeleteRun(r)}
                              className="rounded-lg p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </Collapsible>
      </div>

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />

      <ConfirmDialog
        open={pendingDeleteRun !== null}
        title={t("takeout.confirmDeleteRunTitle")}
        description={t("takeout.confirmDeleteRunDesc", {
          path: pendingDeleteRun?.sourcePath || "",
        })}
        confirmLabel={t("takeout.deleteRun")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setPendingDeleteRun(null)}
        onConfirm={async () => {
          const target = pendingDeleteRun;
          setPendingDeleteRun(null);
          if (!target) return;
          try {
            await bridge.deleteTakeoutRun(target.id);
            await loadRuns();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          }
        }}
      />

      <ConfirmDialog
        open={confirmClearAll}
        title={t("takeout.confirmClearHistoryTitle")}
        description={t("takeout.confirmClearHistoryDesc", { count: runs.length })}
        confirmLabel={t("takeout.clearHistory")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmClearAll(false)}
        onConfirm={async () => {
          setConfirmClearAll(false);
          try {
            await bridge.clearTakeoutRuns();
            await loadRuns();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          }
        }}
      />
    </div>
  );
}
