import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, ChevronDown, ChevronUp, Loader2, Square } from "lucide-react";
import { activityStore, useActivityTasks, type ActivityTask } from "../lib/activityStore";
import { bridge } from "../lib/bridge";
import { formatBytes } from "../lib/format";
import { useI18n, type TranslationKey } from "../lib/i18n";
import type {
  LockedQuotaProbeProgress,
  LockedSyncProgress,
  PageId,
} from "../lib/types";
import { Collapsible } from "./Collapsible";

interface ActivityTrayProps {
  currentPage: PageId;
  onNavigate?: (page: PageId) => void;
}

function formatElapsed(startedAt: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

export function formatActivityTaskTitle(
  task: ActivityTask,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string
): string {
  const count = task.count ?? 0;
  switch (task.kind) {
    case "move_to_locked":
      return t("activity.kind.move_to_locked", { count });
    case "unlock_from_locked":
      return t("activity.kind.unlock_from_locked", { count });
    case "trash":
      return t("activity.kind.trash", { count });
    case "restore_trash":
      return t("activity.kind.restore_trash", { count });
    case "restore_all_trash":
      return t("activity.kind.restore_all_trash");
    case "delete_permanent":
      return t("activity.kind.delete_permanent", { count });
    case "empty_trash":
      return t("activity.kind.empty_trash");
    case "favorite":
      return t("activity.kind.favorite", { count });
    case "archive":
      return t("activity.kind.archive", { count });
    case "album_add":
      return t("activity.kind.album_add", { count });
    case "album_remove":
      return t("activity.kind.album_remove", { count });
    case "download":
      return task.labelExtra
        ? t("activity.kind.downloadNamed", { name: task.labelExtra })
        : t("activity.kind.download");
    case "copy_image":
      return t("activity.kind.copy_image");
    case "sync_library":
      return t("activity.kind.sync_library");
    case "sync_locked":
      return t("activity.kind.sync_locked");
    case "probe_locked":
      return t("activity.kind.probe_locked");
    case "smart_reclaim_locked":
      return t("activity.kind.smart_reclaim_locked");
    case "recover_relock":
      return t("activity.kind.recover_relock");
    case "clear_cache":
      return t("activity.kind.clear_cache");
    case "move_cache":
      return t("activity.kind.move_cache");
    case "duplicates":
      return t("activity.kind.duplicates");
    case "takeout":
      return t("activity.kind.takeout");
    case "reclaim_job":
      return t("activity.kind.reclaim_job");
    case "upload_queue":
      return t("activity.kind.upload_queue");
  }
}

export function ActivityTray({ currentPage, onNavigate }: ActivityTrayProps) {
  const { t } = useI18n();
  const storeTasks = useActivityTasks();
  const [collapsed, setCollapsed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [stoppingId, setStoppingId] = useState<string | null>(null);

  // Subscribe once to real-time backend progress events to drive exact % progress bars
  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "batch:progress") {
          const p = payload as { kind?: string; done?: number; total?: number };
          if (!p?.kind || !p.total) return;
          const pct = Math.min(100, Math.round(((p.done ?? 0) / p.total) * 100));
          const detail = `${(p.done ?? 0).toLocaleString()} / ${p.total.toLocaleString()} (${pct}%)`;
          const snap = activityStore.getSnapshot();
          const match = snap.find((x) => x.kind === p.kind && x.status === "running");
          if (match) {
            activityStore.update(match.id, { percent: pct, detail });
          }
        } else if (kind === "library:sync_progress") {
          const p = payload as {
            phase?: string;
            pages?: number;
            items?: number;
            enriched?: number;
          };
          if (!p) return;
          const total = p.items ?? 0;
          const enriched = p.enriched ?? 0;
          const pct =
            p.phase === "enriching" && total > 0
              ? Math.min(99, Math.round((enriched / total) * 100))
              : null;
          const detail =
            p.phase === "enriching"
              ? `${enriched.toLocaleString()} / ${total.toLocaleString()}`
              : t("activity.detailSyncPages", {
                  pages: p.pages ?? 0,
                  items: total.toLocaleString(),
                });
          const exists = activityStore.getSnapshot().some((x) => x.id === "live:sync_library");
          if (exists) {
            activityStore.update("live:sync_library", { percent: pct, detail, status: "running" });
          } else {
            activityStore.start({
              id: "live:sync_library",
              kind: "sync_library",
              percent: pct,
              detail,
              targetPage: "photos",
            });
          }
        } else if (kind === "library:synced") {
          if (activityStore.getSnapshot().some((x) => x.id === "live:sync_library")) {
            activityStore.finish("live:sync_library");
          }
        } else if (kind === "locked:sync_progress") {
          const p = payload as LockedSyncProgress;
          if (!p) return;
          const pct =
            p.phase === "enriching" && p.total > 0
              ? Math.min(99, Math.round((p.enriched / p.total) * 100))
              : null;
          const detail =
            p.phase === "enriching"
              ? `${p.enriched.toLocaleString()} / ${p.total.toLocaleString()}`
              : t("activity.detailSyncPages", {
                  pages: p.pages,
                  items: p.items.toLocaleString(),
                });
          const exists = activityStore.getSnapshot().some((x) => x.id === "live:sync_locked");
          if (exists) {
            activityStore.update("live:sync_locked", { percent: pct, detail, status: "running" });
          } else {
            activityStore.start({
              id: "live:sync_locked",
              kind: "sync_locked",
              percent: pct,
              detail,
              targetPage: "locked",
            });
          }
        } else if (kind === "locked:synced") {
          if (activityStore.getSnapshot().some((x) => x.id === "live:sync_locked")) {
            activityStore.finish("live:sync_locked");
          }
        } else if (kind === "locked:probe_progress") {
          const p = payload as LockedQuotaProbeProgress;
          if (!p) return;
          const pct =
            p.total > 0 ? Math.min(99, Math.round((p.checked / p.total) * 100)) : null;
          const found = p.spaceConsumingCount ?? 0;
          const size = formatBytes(p.spaceConsumingBytes ?? 0);
          const detail = `${p.checked}/${p.total} · ${found} (${size})`;
          const snap = activityStore.getSnapshot();
          const targetId = snap.some(
            (x) => x.id === "live:smart_reclaim_locked" && x.status === "running"
          )
            ? "live:smart_reclaim_locked"
            : "live:probe_locked";
          if (snap.some((x) => x.id === targetId)) {
            activityStore.update(targetId, { percent: pct, detail, stoppable: true });
          }
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else cleanup = fn;
      });
    return () => {
      disposed = true;
      if (cleanup) cleanup();
    };
  }, [t]);

  // Show only actively running tasks inline; skip duplicating Locked Folder's own dedicated
  // quota probe banner when the user is already viewing the Locked Folder page.
  const visibleRunning = useMemo(
    () =>
      storeTasks.filter((task) => {
        if (task.status !== "running") return false;
        if (
          currentPage === "locked" &&
          (task.kind === "probe_locked" || task.kind === "smart_reclaim_locked")
        ) {
          return false;
        }
        return true;
      }),
    [storeTasks, currentPage]
  );

  useEffect(() => {
    if (visibleRunning.length === 0) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [visibleRunning.length]);

  if (visibleRunning.length === 0) return null;

  const taskTitle = (task: ActivityTask): string => formatActivityTaskTitle(task, t);

  const handleStopTask = async (task: ActivityTask) => {
    if (task.kind === "probe_locked" || task.kind === "smart_reclaim_locked") {
      setStoppingId(task.id);
      try {
        await bridge.stopLockedFolderQuotaProbe();
      } finally {
        setStoppingId(null);
      }
    }
  };

  const primary = visibleRunning[0];

  return (
    <div className="shrink-0 mx-3 sm:mx-5 mt-2.5 mb-1 rounded-xl border border-sky-500/35 bg-sky-500/10 p-3 text-xs space-y-2 zq-animate-toast">
      {/* Primary / Summary Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0 text-sky-200 font-medium">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400 shrink-0" />
          <span className="truncate">
            {visibleRunning.length === 1 || !collapsed
              ? taskTitle(primary)
              : `${taskTitle(primary)} (+${visibleRunning.length - 1})`}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-[11px] text-sky-200/75 tabular-nums">
            {formatElapsed(primary.startedAt, now)}
          </span>
          {primary.stoppable && (
            <button
              type="button"
              disabled={stoppingId === primary.id}
              onClick={() => void handleStopTask(primary)}
              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer"
            >
              {stoppingId === primary.id ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Square className="h-2.5 w-2.5" />
              )}
              {t("reclaim.stop")}
            </button>
          )}
          {primary.targetPage && primary.targetPage !== currentPage && onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate(primary.targetPage!)}
              title={t("activity.openPage")}
              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 cursor-pointer"
            >
              <ArrowUpRight className="h-3 w-3" />
            </button>
          )}
          {visibleRunning.length > 1 && (
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              title={collapsed ? t("activity.expand") : t("activity.collapse")}
              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 cursor-pointer"
            >
              <span>{visibleRunning.length}</span>
              {collapsed ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
            </button>
          )}
        </div>
      </div>

      {/* Primary progress bar (matches Locked Folder sky-blue progress bar style) */}
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
        {typeof primary.percent === "number" ? (
          <div
            className="h-full bg-sky-400 transition-all duration-300"
            style={{ width: `${Math.max(4, Math.min(100, primary.percent))}%` }}
          />
        ) : (
          <div className="h-full w-1/3 rounded-full bg-sky-400 zq-indeterminate" />
        )}
      </div>

      {primary.detail && (
        <div className="text-[11px] text-sky-200/80 tabular-nums truncate">{primary.detail}</div>
      )}

      {/* Additional concurrent tasks if more than 1 running */}
      {visibleRunning.length > 1 && (
        <Collapsible open={!collapsed}>
          <div className="pt-2 border-t border-sky-500/20 space-y-2.5">
            {visibleRunning.slice(1).map((task) => (
              <div key={task.id} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="flex items-center gap-1.5 min-w-0 text-sky-200/90 truncate">
                    <Loader2 className="h-3 w-3 animate-spin text-sky-400 shrink-0" />
                    <span className="truncate">{taskTitle(task)}</span>
                  </span>
                  <span className="text-sky-200/70 tabular-nums shrink-0">
                    {task.detail ? `${task.detail} · ` : ""}
                    {formatElapsed(task.startedAt, now)}
                  </span>
                </div>
                <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-800">
                  {typeof task.percent === "number" ? (
                    <div
                      className="h-full bg-sky-400 transition-all duration-300"
                      style={{ width: `${Math.max(4, Math.min(100, task.percent))}%` }}
                    />
                  ) : (
                    <div className="h-full w-1/3 rounded-full bg-sky-400 zq-indeterminate" />
                  )}
                </div>
              </div>
            ))}
          </div>
        </Collapsible>
      )}
    </div>
  );
}
