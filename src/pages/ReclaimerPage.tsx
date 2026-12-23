import { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  Bug,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Copy,
  HardDrive,
  ListChecks,
  Loader2,
  Lock,
  Maximize2,
  Pause,
  Pencil,
  Play,
  Power,
  RefreshCw,
  RotateCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { reportAndOpenGitHubIssue } from "../lib/errorReporter";
import { formatBytes, formatDate } from "../lib/format";
import { useI18n, type TranslationKey } from "../lib/i18n";
import { useCloudDrag } from "../lib/useCloudDrag";
import { isDesktopViewport } from "../lib/viewport";
import type {
  LiveActivity,
  PhotoFilter,
  PhotoRecord,
  ReclaimItemRecord,
  ReclaimJobRecord,
  ReclaimPowerAction,
  ReclaimPowerConfig,
  ReclaimPowerScope,
  ReclaimProgressEvent,
  ReclaimStagingStats,
} from "../lib/types";
import { CloudActionDock } from "../components/CloudActionDock";
import { Collapsible } from "../components/Collapsible";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { InlineErrorAlert } from "../components/ErrorBanner";
import { ReclaimerJobsListSkeleton, ReclaimerRowsSkeleton } from "../components/PageSkeletons";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { Lightbox, type LightboxOriginRect } from "../components/Lightbox";
import { LocalMediaModal, type LocalMediaPreviewItem } from "../components/LocalMediaModal";
import { MediaThumb } from "../components/MediaThumb";

function reclaimItemToPhotoRecord(it: ReclaimItemRecord): PhotoRecord {
  return {
    accountEmail: "",
    mediaKey: it.newMediaKey || it.mediaKey,
    dedupKey: it.dedupKey || "",
    filename: it.filename || it.newMediaKey || it.mediaKey,
    thumbUrl: "",
    resWidth: 0,
    resHeight: 0,
    timestampMs: it.timestampMs,
    timezoneOffsetMs: it.timezoneOffsetMs,
    creationTimestampMs: it.timestampMs,
    sizeBytes: it.sizeBytes,
    takesUpSpace: it.newMediaKey ? false : true,
    spaceTaken: it.newMediaKey ? 0 : it.sizeBytes,
    isOriginalQuality: null,
    isArchived: it.isArchived,
    isFavorite: it.isFavorite,
    isVideo: it.isVideo,
    durationMs: 0,
    isLivePhoto: false,
    isOwned: true,
    sha1Hex: it.localSha1,
    dhashHex: null,
    albums: it.albumKeys || [],
  };
}

interface ReclaimerPageProps {
  isActive?: boolean;
  spaceConsumingCount: number;
  spaceConsumingBytes: number;
  usedByGphotos: number;
  syncing: boolean;
  liveActivity?: LiveActivity;
  onSyncLibrary: () => void;
  onOpenTrash: () => void;
  onOpenLockedFolder?: () => void;
  onOpenSync?: () => void;
  onToast?: (msg: string) => void;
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

function deriveStageFromItems(items?: ReclaimItemRecord[]): number {
  if (!items || items.length === 0) return 0;
  const hasDownloadPending = items.some(
    (i) =>
      i.state === "pending" ||
      i.state === "downloading" ||
      (i.state === "failed" && (!i.localSha1 || !i.localPath))
  );
  if (hasDownloadPending) return 0;
  if (items.some((i) => i.state === "verified")) return 1;
  if (items.some((i) => i.state === "exif_fixed" || i.state === "trashing")) return 2;
  if (items.some((i) => i.state === "await_trash_purge")) return 3;
  if (
    items.some((i) =>
      ["reuploading", "restoring", "restoring_albums", "failed"].includes(i.state)
    )
  ) {
    return 4;
  }
  return 5;
}

function stepIndex(status: string, progressStep?: string, items?: ReclaimItemRecord[]): number {
  if (status === "done") return 5;
  if (
    ["paused", "paused_offline", "stopped", "cancelled", "failed", "completed_with_errors"].includes(status)
  ) {
    return items && items.length > 0 ? deriveStageFromItems(items) : 0;
  }
  if (status === "await_trash_purge") return 3;
  const s = progressStep || status;
  if (s === "downloading" || s === "running") return 0;
  if (s === "exif" || s === "verified" || s === "exif_fixed") return 1;
  if (s === "trashing") return 2;
  if (s === "await_trash_purge" || s === "emptying_trash") return 3;
  if (s === "reuploading" || s === "restoring" || s === "restoring_albums") return 4;
  return items && items.length > 0 ? deriveStageFromItems(items) : -1;
}

function itemStepFlags(state: string) {
  if (state === "skipped") {
    return { dl: false, exif: false, trash: false, up: false };
  }
  const dl = !["pending", "downloading", "failed"].includes(state);
  const exif = ["exif_fixed", "trashing", "await_trash_purge", "reuploading", "restoring", "done"].includes(state);
  const trash = ["await_trash_purge", "reuploading", "restoring", "done"].includes(state);
  const up = state === "done";
  return { dl, exif, trash, up };
}

export function ReclaimerPage({
  isActive = true,
  spaceConsumingCount,
  spaceConsumingBytes,
  usedByGphotos,
  syncing,
  liveActivity,
  onSyncLibrary,
  onOpenTrash,
  onOpenLockedFolder,
  onOpenSync,
  onToast,
  refreshSignal,
  onChanged,
}: ReclaimerPageProps) {
  const { lang, t, tStatus } = useI18n();
  const [jobs, setJobs] = useState<ReclaimJobRecord[]>([]);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [items, setItems] = useState<ReclaimItemRecord[]>([]);
  const [liveProgress, setLiveProgress] = useState<ReclaimProgressEvent | null>(null);
  const [activeTransfers, setActiveTransfers] = useState<
    Record<
      number,
      {
        filename: string;
        pct: number;
        downloadedBytes: number;
        totalBytes: number;
        step: string;
      }
    >
  >({});
  const lastItemsFetchRef = useRef(0);
  const pendingItemsTimerRef = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [controlAction, setControlAction] = useState<null | "pausing" | "stopping">(null);
  const [error, setError] = useState("");
  const [confirmKind, setConfirmKind] = useState<
    null | "start" | "stop" | "force" | "cleanup" | "delete_job" | "clear_jobs" | "trash_detected"
  >(null);
  const [pendingDeleteJobId, setPendingDeleteJobId] = useState<string | null>(null);
  const [editingJobId, setEditingJobId] = useState<string | null>(null);
  const [editingJobName, setEditingJobName] = useState("");
  const [savingJobName, setSavingJobName] = useState(false);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [stagingStats, setStagingStats] = useState<ReclaimStagingStats | null>(null);
  const [cleanupTarget, setCleanupTarget] = useState<{
    jobId: string;
    completed: number;
    files: number;
    bytes: number;
  } | null>(null);
  const promptedCleanupJobsRef = useRef<Set<string>>(new Set());
  const prevJobStatusRef = useRef<Record<string, string>>({});

  const [tab, setTab] = useState<"detected" | "jobs">("detected");
  const [powerCfg, setPowerCfg] = useState<ReclaimPowerConfig>({
    action: "none",
    scope: "this_job",
    countdownSecs: null,
    triggerJobId: null,
  });
  const isActiveRef = useRef(isActive);

  useEffect(() => {
    bridge
      .getReclaimPowerAction()
      .then(setPowerCfg)
      .catch(() => {});
    let cleanup: (() => void) | null = null;
    let disposed = false;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "reclaim:power_updated") {
          setPowerCfg(payload as ReclaimPowerConfig);
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else cleanup = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (cleanup) cleanup();
    };
  }, []);

  const updatePowerCfg = async (action: ReclaimPowerAction, scope: ReclaimPowerScope) => {
    try {
      const next = await bridge.setReclaimPowerAction(action, scope);
      setPowerCfg(next);
    } catch (e) {
      setError(String(e));
    }
  };
  isActiveRef.current = isActive;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const hasAutoSelectedTab = useRef(false);
  const [detectedItems, setDetectedItems] = useState<PhotoRecord[]>([]);
  const [detectedTotal, setDetectedTotal] = useState(0);
  const [loadingDetected, setLoadingDetected] = useState(true);
  const [loadingJobs, setLoadingJobs] = useState(true);
  const [loadingJobItems, setLoadingJobItems] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [sortBy, setSortBy] = useState<NonNullable<PhotoFilter["sortBy"]>>("largest");
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [lightboxPhotos, setLightboxPhotos] = useState<PhotoRecord[]>([]);
  const [lightboxIdx, setLightboxIdx] = useState(-1);
  const [lightboxOrigin, setLightboxOrigin] = useState<LightboxOriginRect | null>(null);
  const [localPreview, setLocalPreview] = useState<{
    item: LocalMediaPreviewItem;
    originRect: LightboxOriginRect | null;
  } | null>(null);

  const DETECTED_PAGE_SIZE = 200;

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchInput.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const loadDetected = async (offset = 0, append = false) => {
    setLoadingDetected(true);
    try {
      const res = await bridge.queryPhotos({
        mode: "space_consuming",
        sortBy,
        search: debouncedSearch || undefined,
        limit: DETECTED_PAGE_SIZE,
        offset,
      });
      if (!append) {
        setSelectedKeys(new Set());
      }
      setDetectedTotal(res.total);
      setDetectedItems((prev) => (append ? [...prev, ...res.items] : res.items));
    } catch (e) {
      setError(String(e));
    } finally {
      setLoadingDetected(false);
    }
  };

  useEffect(() => {
    void loadDetected(0, false);
  }, [refreshSignal, spaceConsumingCount, sortBy, debouncedSearch]);

  const loadJobs = async () => {
    try {
      const list = await bridge.listReclaimJobs();
      setJobs(list);
      if (!hasAutoSelectedTab.current) {
        hasAutoSelectedTab.current = true;
        if (list.some((j) => ["running", "reuploading", "await_trash_purge"].includes(j.status))) {
          setTab("jobs");
        }
      }
      if (list.length === 0) {
        setActiveJobId(null);
        setItems([]);
      } else if (!activeJobId || !list.some((j) => j.id === activeJobId)) {
        setActiveJobId(list[0].id);
      }
    } finally {
      setLoadingJobs(false);
    }
  };

  useEffect(() => {
    loadJobs();
  }, [refreshSignal]);

  useEffect(() => {
    if (!activeJobId || !isActive || tab !== "jobs") return;
    setLoadingJobItems(true);
    bridge
      .listReclaimItems(activeJobId)
      .then(setItems)
      .catch(() => {})
      .finally(() => setLoadingJobItems(false));
  }, [activeJobId, refreshSignal, isActive, tab]);

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    const scheduleItemsRefresh = (jobId: string, immediate = false) => {
      if (!isActiveRef.current || tabRef.current !== "jobs") return;
      const now = Date.now();
      const elapsed = now - lastItemsFetchRef.current;
      const minInterval = itemsCountRef.current > 500 ? 4000 : 600;
      if (immediate || elapsed >= minInterval) {
        if (pendingItemsTimerRef.current !== null) {
          window.clearTimeout(pendingItemsTimerRef.current);
          pendingItemsTimerRef.current = null;
        }
        lastItemsFetchRef.current = now;
        bridge.listReclaimItems(jobId).then(setItems).catch(() => {});
      } else if (pendingItemsTimerRef.current === null) {
        pendingItemsTimerRef.current = window.setTimeout(() => {
          pendingItemsTimerRef.current = null;
          if (!isActiveRef.current || tabRef.current !== "jobs") return;
          lastItemsFetchRef.current = Date.now();
          bridge.listReclaimItems(jobId).then(setItems).catch(() => {});
        }, Math.max(150, minInterval - elapsed));
      }
    };
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "reclaim:progress") {
          const ev = payload as ReclaimProgressEvent;
          setLiveProgress(ev);
          // Immediately patch job status/counters so UI never stays stuck on "Paused" while running.
          setJobs((prev) =>
            prev.map((j) =>
              j.id === ev.jobId
                ? {
                    ...j,
                    status: ev.status || j.status,
                    completedItems:
                      typeof ev.completed === "number" ? ev.completed : j.completedItems,
                    failedItems: typeof ev.failed === "number" ? ev.failed : j.failedItems,
                  }
                : j
            )
          );
          if (ev.jobId === activeJobId) {
            if (
              ["done", "paused", "paused_offline", "stopped", "cancelled", "await_trash_purge", "failed", "completed_with_errors"].includes(
                ev.status
              ) &&
              ev.itemId === null
            ) {
              setActiveTransfers({});
            } else if (ev.itemId !== null) {
              const evItemId = ev.itemId;
              const evStep = ev.step;
              if (evStep === "done" || evStep === "failed" || evStep === "skipped") {
                setItems((prev) =>
                  prev.length === 0
                    ? prev
                    : prev.map((row) =>
                        row.id === evItemId ? { ...row, state: evStep } : row
                      )
                );
              }
              setActiveTransfers((prev) => {
                if (evStep === "done" || evStep === "failed" || evStep === "skipped") {
                  if (!(evItemId in prev)) return prev;
                  const next = { ...prev };
                  delete next[evItemId];
                  return next;
                }
                return {
                  ...prev,
                  [evItemId]: {
                    filename: ev.filename || String(evItemId),
                    pct: ev.itemPercent || 0,
                    downloadedBytes: ev.downloadedBytes || 0,
                    totalBytes: ev.totalBytes || 0,
                    step: evStep,
                  },
                };
              });
            }
            const isTerminal =
              ev.itemId === null &&
              ["done", "paused", "paused_offline", "stopped", "cancelled", "await_trash_purge", "failed", "completed_with_errors"].includes(
                ev.status
              );
            scheduleItemsRefresh(ev.jobId, isTerminal);
          }
          if (ev.status === "failed" && ev.message) {
            setError(ev.message);
          }
          if (
            ["done", "paused", "paused_offline", "stopped", "cancelled", "await_trash_purge", "failed", "completed_with_errors"].includes(
              ev.status
            )
          ) {
            loadJobs();
          }
        } else if (kind === "reclaim:updated") {
          loadJobs();
          if (activeJobId) {
            scheduleItemsRefresh(activeJobId, true);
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
      if (pendingItemsTimerRef.current !== null) {
        window.clearTimeout(pendingItemsTimerRef.current);
        pendingItemsTimerRef.current = null;
      }
    };
  }, [activeJobId]);

  const activeJob = jobs.find((j) => j.id === activeJobId) || null;

  useEffect(() => {
    if (!activeJob) {
      setStagingStats(null);
      return;
    }
    bridge
      .getReclaimStagingStats(activeJob.id)
      .then((stats) => setStagingStats(stats))
      .catch(() => setStagingStats(null));
  }, [activeJob?.id, activeJob?.status, refreshSignal]);

  // Notify with a non-blocking toast when a reclaim job finishes instead of auto-opening a danger modal.
  useEffect(() => {
    for (const j of jobs) {
      const prev = prevJobStatusRef.current[j.id];
      prevJobStatusRef.current[j.id] = j.status;
      const justFinished =
        prev &&
        ["running", "reuploading", "await_trash_purge"].includes(prev) &&
        (j.status === "done" || (j.status === "completed_with_errors" && j.completedItems > 0));
      if (justFinished && !promptedCleanupJobsRef.current.has(j.id)) {
        promptedCleanupJobsRef.current.add(j.id);
        if (j.status === "done") {
          onToast?.(
            t("reclaim.jobCompletedToast", {
              done: j.completedItems,
              total: j.totalItems,
              size: formatBytes(j.bytesReclaimed),
            })
          );
        }
        bridge
          .getReclaimStagingStats(j.id)
          .then((stats) => {
            if (j.id === activeJobId) setStagingStats(stats);
          })
          .catch(() => {});
      }
    }
  }, [jobs, activeJobId, onToast, t]);

  const handleCleanupStaging = async (jobId: string) => {
    setBusy(true);
    try {
      const res = await bridge.cleanupReclaimStaging(jobId);
      const updated = await bridge.getReclaimStagingStats(jobId).catch(() => null);
      if (activeJobId === jobId) setStagingStats(updated);
      onToast?.(
        t("reclaim.cleanupDoneToast", {
          files: res.deletedFiles,
          size: formatBytes(res.freedBytes),
        })
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // Auto-poll Trash every 5s when waiting for user to empty Trash
  useEffect(() => {
    if (!activeJob || (activeJob.status !== "running" && activeJob.status !== "reuploading")) {
      setControlAction(null);
    }
  }, [activeJob?.id, activeJob?.status]);

  useEffect(() => {
    if (!activeJob || activeJob.status !== "await_trash_purge") return;
    let inFlight = false;
    const timer = setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const updated = await bridge.finalizeReclaim(activeJob.id, false);
        if (updated.status !== "await_trash_purge") {
          await loadJobs();
          setItems(await bridge.listReclaimItems(activeJob.id));
          onChanged();
        }
      } catch {
        // Ignore transient poll error
      } finally {
        inFlight = false;
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [activeJob?.id, activeJob?.status]);

  const selectedStats = useMemo(() => {
    let bytes = 0;
    for (const it of detectedItems) {
      if (selectedKeys.has(it.mediaKey)) {
        bytes += it.spaceTaken > 0 ? it.spaceTaken : it.sizeBytes;
      }
    }
    return { count: selectedKeys.size, bytes };
  }, [detectedItems, selectedKeys]);

  const toggleSelect = (mediaKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(mediaKey)) next.delete(mediaKey);
      else next.add(mediaKey);
      return next;
    });
  };

  const selectAllLoaded = () => {
    setSelectedKeys(new Set(detectedItems.map((it) => it.mediaKey)));
  };

  const clearSelection = () => {
    setSelectedKeys(new Set());
  };

  const { activeDrag, getCardDragProps, shouldSuppressClick } = useCloudDrag({
    enabled: tab === "detected" && detectedItems.length > 0 && !busy,
    selectedKeys,
    onSelectKey: (mk) => setSelectedKeys(new Set([mk])),
    onAddSelectedKey: (mk) =>
      setSelectedKeys((prev) => {
        if (prev.has(mk)) return prev;
        const next = new Set(prev);
        next.add(mk);
        return next;
      }),
    onDropAction: (actionId, keys) => {
      if (keys.length === 0) return;
      setSelectedKeys(new Set(keys));
      if (actionId === "reclaim") {
        setConfirmKind("start");
      } else if (actionId === "trash") {
        setConfirmKind("trash_detected");
      }
    },
  });

  const start = async () => {
    setBusy(true);
    setError("");
    setLiveProgress(null);
    try {
      const keys = selectedKeys.size > 0 ? Array.from(selectedKeys) : undefined;
      const job = await bridge.startReclaim(keys);
      setActiveJobId(job.id);
      setSelectedKeys(new Set());
      setTab("jobs");
      await loadJobs();
      onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const resume = async (jobId: string) => {
    setBusy(true);
    setError("");
    const hasPhase1 = items.some(
      (i) =>
        ["pending", "downloading", "verified", "exif_fixed", "trashing"].includes(i.state) ||
        (i.state === "failed" && (!i.localSha1 || !i.localPath))
    );
    const hasPhase2 = items.some(
      (i) =>
        ["await_trash_purge", "reuploading", "restoring", "restoring_albums"].includes(i.state) ||
        (i.state === "failed" && Boolean(i.localSha1) && Boolean(i.localPath))
    );
    const optimisticStatus = !hasPhase1 && hasPhase2 ? "await_trash_purge" : "running";
    setJobs((prev) => prev.map((j) => (j.id === jobId ? { ...j, status: optimisticStatus } : j)));
    try {
      await bridge.resumeReclaim(jobId);
      await loadJobs();
    } catch (e) {
      setError(String(e));
      await loadJobs();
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
    liveProgress &&
    activeJob &&
    liveProgress.jobId === activeJob.id &&
    (!["paused", "paused_offline", "stopped", "cancelled", "failed", "await_trash_purge", "done"].includes(
      activeJob.status
    ) ||
      (activeJob.status === "await_trash_purge" && liveProgress.step === "checking_locked"))
      ? liveProgress
      : null;
  const activeIdx = activeJob
    ? stepIndex(
        activeJob.status,
        currentProgress && currentProgress.itemId == null ? currentProgress.step : undefined,
        items
      )
    : -1;
  const overallPct =
    activeJob && activeJob.totalItems > 0
      ? Math.round((activeJob.completedItems / activeJob.totalItems) * 100)
      : 0;

  const overallStage = useMemo(() => {
    if (!activeJob || items.length === 0) return null;
    const total = items.length;
    const step = currentProgress?.step || activeJob.status;
    const isPhase2 =
      activeJob.status === "reuploading" ||
      step === "reuploading" ||
      step === "restoring" ||
      step === "restoring_albums";
    const isEmptyTrash = step === "emptying_trash";
    const isTrash = step === "trashing";
    const isExif = step === "exif";

    if (isPhase2) {
      const doneCount = items.filter((i) => i.state === "done" || i.state === "skipped").length;
      const pct = Math.min(100, Math.round((doneCount / total) * 100));
      return {
        label: t("reclaim.overallReupload"),
        doneCount,
        total,
        pct,
        showBytes: false,
        doneBytes: 0,
        totalBytes: 0,
      };
    }
    if (isEmptyTrash) {
      const doneCount = items.filter((i) =>
        ["await_trash_purge", "reuploading", "restoring", "done", "skipped"].includes(i.state)
      ).length;
      return {
        label: t("reclaim.overallEmptyTrash"),
        doneCount,
        total,
        pct: Math.min(100, Math.round((doneCount / total) * 100)),
        showBytes: false,
        doneBytes: 0,
        totalBytes: 0,
      };
    }
    if (isTrash) {
      const doneCount = items.filter((i) =>
        ["await_trash_purge", "reuploading", "restoring", "done", "skipped"].includes(i.state)
      ).length;
      return {
        label: t("reclaim.overallTrash"),
        doneCount,
        total,
        pct: Math.min(100, Math.round((doneCount / total) * 100)),
        showBytes: false,
        doneBytes: 0,
        totalBytes: 0,
      };
    }
    if (isExif) {
      const doneCount = items.filter((i) =>
        ["exif_fixed", "trashing", "await_trash_purge", "reuploading", "restoring", "done", "skipped"].includes(
          i.state
        )
      ).length;
      return {
        label: t("reclaim.overallExif"),
        doneCount,
        total,
        pct: Math.min(100, Math.round((doneCount / total) * 100)),
        showBytes: false,
        doneBytes: 0,
        totalBytes: 0,
      };
    }
    const verifiedStates = new Set([
      "verified",
      "exif_fixed",
      "trashing",
      "await_trash_purge",
      "reuploading",
      "restoring",
      "done",
      "skipped",
    ]);
    let doneCount = 0;
    let totalBytes = 0;
    let doneBytes = 0;
    for (const it of items) {
      const sz = Math.max(0, it.sizeBytes || 0);
      totalBytes += sz;
      if (verifiedStates.has(it.state)) {
        doneCount += 1;
        doneBytes += sz;
      } else {
        const tr = activeTransfers[it.id];
        if (tr && tr.step === "downloading") {
          doneBytes += sz > 0 ? Math.min(tr.downloadedBytes, sz) : tr.downloadedBytes;
        }
      }
    }
    const pct =
      totalBytes > 0
        ? Math.min(100, Math.round((doneBytes / totalBytes) * 100))
        : Math.min(100, Math.round((doneCount / total) * 100));
    return {
      label: t("reclaim.overallDownload"),
      doneCount,
      total,
      pct,
      showBytes: totalBytes > 0,
      doneBytes,
      totalBytes,
    };
  }, [activeJob, items, currentProgress?.step, activeTransfers, t]);

  const activeWorkerEntries = Object.values(activeTransfers);

  const isRunning =
    activeJob?.status === "running" || activeJob?.status === "reuploading";
  const [detectedFilterOpen, setDetectedFilterOpen] = useState(() => isDesktopViewport());
  const [jobItemFilter, setJobItemFilter] = useState<"all" | "active" | "done" | "failed" | "skipped">("all");
  const [jobItemSearch, setJobItemSearch] = useState("");
  const itemsCountRef = useRef(0);
  itemsCountRef.current = items.length;
  const detectedScrollRef = useRef<HTMLDivElement>(null);
  const detectedVirtualizer = useVirtualizer({
    count: detectedItems.length,
    getScrollElement: () => detectedScrollRef.current,
    estimateSize: () => 68,
    overscan: 8,
  });

  const jobItemCounts = useMemo(() => {
    let active = 0;
    let done = 0;
    let failed = 0;
    let skipped = 0;
    for (const it of items) {
      if (it.state === "done") done++;
      else if (it.state === "failed") failed++;
      else if (it.state === "skipped") skipped++;
      else active++;
    }
    return { all: items.length, active, done, failed, skipped };
  }, [items]);

  const errorSummary = useMemo(() => {
    const counts = new Map<string, number>();
    const failedItems: ReclaimItemRecord[] = [];
    for (const it of items) {
      if (it.state === "failed") {
        failedItems.push(it);
        const key = (it.error || "Unknown error").trim();
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    const topErrors = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3);
    return { failedItems, topErrors };
  }, [items]);

  const filteredJobItems = useMemo(() => {
    const q = jobItemSearch.trim().toLowerCase();
    return items.filter((it) => {
      if (jobItemFilter === "done" && it.state !== "done") return false;
      if (jobItemFilter === "failed" && it.state !== "failed") return false;
      if (jobItemFilter === "skipped" && it.state !== "skipped") return false;
      if (jobItemFilter === "active" && ["done", "failed", "skipped"].includes(it.state)) return false;
      if (q) {
        const hay = `${it.filename || ""} ${it.mediaKey} ${it.error || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, jobItemFilter, jobItemSearch]);

  const jobItemsScrollRef = useRef<HTMLDivElement>(null);
  const jobItemsVirtualizer = useVirtualizer({
    count: filteredJobItems.length,
    getScrollElement: () => jobItemsScrollRef.current,
    estimateSize: () => 56,
    overscan: 10,
  });

  const buildJobErrorReport = () => {
    if (!activeJob || errorSummary.failedItems.length === 0) return "";
    const lines = [
      `ZeroQuota Reclaim Error Report`,
      `Job: ${activeJob.id} (${activeJob.status})`,
      `Summary: ${activeJob.completedItems} done / ${activeJob.failedItems} failed / ${activeJob.totalItems} total`,
      `Generated: ${new Date().toISOString()}`,
      `---`,
      ...errorSummary.failedItems.map(
        (it) => `${it.filename || it.mediaKey} | ${it.state} | ${it.error || "Unknown error"}`
      ),
    ];
    return lines.join("\n");
  };

  const copyErrorReport = async () => {
    const reportText = buildJobErrorReport();
    if (!reportText) return;
    await copyTextToClipboard(reportText);
    onToast?.(t("reclaim.errorReportCopied", { count: errorSummary.failedItems.length }));
  };

  const reportJobErrorsToGitHub = async () => {
    const reportText = buildJobErrorReport();
    if (!reportText || !activeJob) return;
    const firstErr =
      errorSummary.topErrors[0]?.[0] ||
      errorSummary.failedItems[0]?.error ||
      "Reclaim job failed items";
    await reportAndOpenGitHubIssue(firstErr, reportText, "reclaim:job");
  };

  const startEditingJobName = (job: ReclaimJobRecord) => {
    setEditingJobId(job.id);
    setEditingJobName(job.name || "");
  };

  const commitJobRename = async (jobId: string) => {
    const trimmed = editingJobName.trim();
    const current = jobs.find((j) => j.id === jobId);
    if (!trimmed || (current && trimmed === current.name)) {
      setEditingJobId(null);
      return;
    }
    setSavingJobName(true);
    try {
      const updated = await bridge.renameReclaimJob(jobId, trimmed);
      setJobs((prev) => prev.map((j) => (j.id === jobId ? updated : j)));
      setEditingJobId(null);
      onToast?.(t("reclaim.jobRenamedToast"));
    } catch (e) {
      setError(String(e));
    } finally {
      setSavingJobName(false);
    }
  };

  const openJobItemDetail = (it: ReclaimItemRecord, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const origin = { left: r.left, top: r.top, width: r.width, height: r.height };
    if (
      it.newMediaKey ||
      (it.mediaKey && it.state !== "skipped" && !(it.state === "failed" && it.error))
    ) {
      const viewable = filteredJobItems.filter(
        (row) =>
          Boolean(row.newMediaKey) ||
          (Boolean(row.mediaKey) &&
            row.state !== "skipped" &&
            !(row.state === "failed" && row.error))
      );
      const idx = viewable.findIndex((row) => row.id === it.id);
      setLightboxPhotos(viewable.map(reclaimItemToPhotoRecord));
      setLightboxOrigin(origin);
      setLightboxIdx(idx >= 0 ? idx : 0);
    } else {
      setLocalPreview({
        item: {
          filename: it.filename || it.mediaKey,
          localPath: it.localPath,
          sizeBytes: it.sizeBytes,
          isVideo: it.isVideo,
          status: it.state,
          error: it.error,
          timestampMs: it.timestampMs,
        },
        originRect: origin,
      });
    }
  };

  return (
    <div className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 sm:pb-8 space-y-4 sm:space-y-5">
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
              <Sparkles className="h-4 w-4 sm:h-5 sm:w-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
                {t("reclaim.title")}
              </h2>
              <p className="hidden sm:block mt-0.5 text-xs text-zinc-400">
                {t("reclaim.subtitle")}
              </p>
            </div>
          </div>

          <div className="flex w-full sm:w-auto min-w-0 flex-wrap items-center gap-2 sm:gap-3 sm:ml-auto">
            <div className="flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900/80 px-2.5 py-1.5 text-[11px] min-w-0">
              <Power
                className={`h-3.5 w-3.5 shrink-0 ${
                  powerCfg.action !== "none" ? "text-amber-400" : "text-zinc-500"
                }`}
              />
              <span className="hidden xl:inline text-zinc-400 whitespace-nowrap">
                {t("reclaim.power.label")}
              </span>
              <select
                aria-label={t("reclaim.power.label")}
                value={powerCfg.action}
                onChange={(e) =>
                  void updatePowerCfg(e.target.value as ReclaimPowerAction, powerCfg.scope)
                }
                className="bg-transparent text-zinc-200 font-medium outline-none cursor-pointer"
              >
                <option value="none" className="bg-zinc-900">
                  {t("reclaim.power.none")}
                </option>
                <option value="sleep" className="bg-zinc-900">
                  {t("reclaim.power.sleep")}
                </option>
                <option value="shutdown" className="bg-zinc-900">
                  {t("reclaim.power.shutdown")}
                </option>
                <option value="restart" className="bg-zinc-900">
                  {t("reclaim.power.restart")}
                </option>
              </select>
              {powerCfg.action !== "none" && (
                <select
                  aria-label={t("reclaim.power.label")}
                  value={powerCfg.scope}
                  onChange={(e) =>
                    void updatePowerCfg(powerCfg.action, e.target.value as ReclaimPowerScope)
                  }
                  className="border-l border-zinc-700 bg-transparent pl-1.5 text-amber-300 font-medium outline-none cursor-pointer"
                >
                  <option value="this_job" className="bg-zinc-900">
                    {t("reclaim.power.thisJob")}
                  </option>
                  <option value="all_jobs" className="bg-zinc-900">
                    {t("reclaim.power.allJobs")}
                  </option>
                </select>
              )}
            </div>
            <div className="text-right">
              <div className="text-base sm:text-xl font-bold text-amber-300 leading-tight tabular-nums">{formatBytes(spaceConsumingBytes)}</div>
              <div className="text-[10px] sm:text-[11px] text-zinc-400">
                {t("reclaim.itemsCount", { count: spaceConsumingCount })}
              </div>
            </div>
            <button
              onClick={() => setConfirmKind("start")}
              disabled={busy || spaceConsumingCount === 0}
              className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              {selectedStats.count > 0
                ? t("reclaim.startSelected", { count: selectedStats.count })
                : t("reclaim.start")}
            </button>
          </div>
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
          <div className="flex w-full sm:w-auto min-w-0 flex-wrap items-center gap-2">
            {onOpenLockedFolder && (
              <button
                type="button"
                onClick={onOpenLockedFolder}
                className="flex shrink-0 items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25 cursor-pointer zq-press"
              >
                <Lock className="h-3.5 w-3.5" />
                {t("reclaim.openLockedBtn")}
              </button>
            )}
            <button
              onClick={onSyncLibrary}
              disabled={busy || syncing}
              className="flex shrink-0 items-center gap-1.5 rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
              {syncing ? t("reclaim.scanning") : t("reclaim.scanNow")}
            </button>
          </div>
        </div>
      )}

      {error && (
        <InlineErrorAlert
          message={error}
          source="page:reclaimer"
          onDismiss={() => setError("")}
        />
      )}

      <div className="flex items-center gap-2 overflow-x-auto whitespace-nowrap border-b border-zinc-800">
        <button
          onClick={() => setTab("detected")}
          className={`flex items-center gap-2 border-b-2 px-3.5 py-2 text-xs font-semibold transition cursor-pointer ${
            tab === "detected"
              ? "border-emerald-400 text-emerald-300"
              : "border-transparent text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <HardDrive className="h-3.5 w-3.5" />
          <span>{t("reclaim.tabDetected")}</span>
          <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-300">
            {spaceConsumingCount}
          </span>
        </button>
        <button
          onClick={() => setTab("jobs")}
          className={`flex items-center gap-2 border-b-2 px-3.5 py-2 text-xs font-semibold transition cursor-pointer ${
            tab === "jobs"
              ? "border-emerald-400 text-emerald-300"
              : "border-transparent text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <ListChecks className="h-3.5 w-3.5" />
          <span>{t("reclaim.tabJobs")}</span>
          <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[10px] font-bold text-zinc-300">
            {jobs.length}
          </span>
        </button>
      </div>

      {tab === "detected" ? (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-4 space-y-3">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setDetectedFilterOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                  detectedFilterOpen || searchInput.trim() || sortBy !== "largest"
                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                    : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span>{t("ui.searchAndSort")}</span>
                {(searchInput.trim() || sortBy !== "largest") && (
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                )}
                {detectedFilterOpen ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                {selectedStats.count > 0 && (
                  <span className="rounded-lg bg-emerald-500/15 px-2.5 py-1 font-medium text-emerald-300">
                    {t("reclaim.selectedSummary", {
                      count: selectedStats.count,
                      size: formatBytes(selectedStats.bytes),
                    })}
                  </span>
                )}
                <button
                  onClick={selectAllLoaded}
                  disabled={detectedItems.length === 0}
                  className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                >
                  <CheckSquare className="h-3.5 w-3.5" />
                  {t("reclaim.selectAll")}
                </button>
                {selectedStats.count > 0 && (
                  <button
                    onClick={clearSelection}
                    className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                    {t("reclaim.clearSelection")}
                  </button>
                )}
              </div>
            </div>

            <Collapsible open={detectedFilterOpen}>
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <div className="relative min-w-0 w-full sm:min-w-[180px] sm:flex-1 sm:max-w-xs">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                  <input
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder={t("reclaim.searchPlaceholder")}
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900 py-1.5 pl-8 pr-3 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500/50 focus:outline-none"
                  />
                </div>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as NonNullable<PhotoFilter["sortBy"]>)}
                  className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 focus:border-emerald-500/50 focus:outline-none cursor-pointer"
                >
                  <option value="largest">{t("reclaim.sortLargest")}</option>
                  <option value="newest">{t("reclaim.sortNewest")}</option>
                  <option value="oldest">{t("reclaim.sortOldest")}</option>
                  <option value="name_asc">{t("reclaim.sortName")}</option>
                </select>
              </div>
            </Collapsible>
          </div>

          {loadingDetected && detectedItems.length === 0 ? (
            <ReclaimerRowsSkeleton rows={8} />
          ) : detectedItems.length === 0 ? (
            <div className="py-12 text-center text-xs text-zinc-500">
              {t("reclaim.noDetected")}
            </div>
          ) : (
            <>
              <div
                ref={detectedScrollRef}
                onScroll={() => {
                  const el = detectedScrollRef.current;
                  if (!el || loadingDetected) return;
                  if (detectedItems.length >= detectedTotal) return;
                  if (el.scrollHeight - el.scrollTop - el.clientHeight < 400) {
                    void loadDetected(detectedItems.length, true);
                  }
                }}
                className="h-[52vh] min-h-[320px] max-h-[600px] overflow-auto rounded-xl border border-zinc-800"
              >
                <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900 px-3 py-2 text-[11px] font-medium uppercase text-zinc-500">
                  <div className="flex items-center gap-3 min-w-0">
                    <input
                      type="checkbox"
                      checked={detectedItems.length > 0 && detectedItems.every((it) => selectedKeys.has(it.mediaKey))}
                      onChange={(e) => (e.target.checked ? selectAllLoaded() : clearSelection())}
                      className="h-3.5 w-3.5 rounded border-zinc-600 accent-emerald-500 cursor-pointer shrink-0"
                    />
                    <span>{t("reclaim.colFile")}</span>
                  </div>
                  <div className="flex items-center gap-6 shrink-0">
                    <span className="hidden md:inline w-32">{t("reclaim.colDate")}</span>
                    <span className="hidden sm:inline w-24">{t("reclaim.colQuality")}</span>
                    <span className="w-20 text-right">{t("reclaim.colSize")}</span>
                  </div>
                </div>
                <div
                  style={{
                    height: `${detectedVirtualizer.getTotalSize()}px`,
                    width: "100%",
                    position: "relative",
                  }}
                >
                  {detectedVirtualizer.getVirtualItems().map((vRow) => {
                    const it = detectedItems[vRow.index];
                    if (!it) return null;
                    const idx = vRow.index;
                    const checked = selectedKeys.has(it.mediaKey);
                    const bytes = it.spaceTaken > 0 ? it.spaceTaken : it.sizeBytes;
                    const openDetectedDetail = (el: HTMLElement) => {
                      const r = el.getBoundingClientRect();
                      setLightboxPhotos(detectedItems);
                      setLightboxOrigin({
                        left: r.left,
                        top: r.top,
                        width: r.width,
                        height: r.height,
                      });
                      setLightboxIdx(idx);
                    };
                    return (
                      <div
                        key={it.mediaKey}
                        data-index={idx}
                        ref={detectedVirtualizer.measureElement}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          transform: `translateY(${vRow.start}px)`,
                        }}
                        onClick={() => {
                          if (shouldSuppressClick()) return;
                          toggleSelect(it.mediaKey);
                        }}
                        {...getCardDragProps({
                          key: it.mediaKey,
                          label: it.filename || it.mediaKey,
                          thumbKey: it.mediaKey,
                          isVideo: it.isVideo,
                          takesUpSpace: true,
                        })}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          const rowEl = e.currentTarget;
                          setMenu({
                            x: e.clientX,
                            y: e.clientY,
                            header: it.filename || it.mediaKey,
                            items: [
                              {
                                id: "det-open",
                                label: t("lightbox.openItem"),
                                icon: <Maximize2 className="h-3.5 w-3.5" />,
                                onSelect: () => openDetectedDetail(rowEl),
                              },
                              {
                                id: "det-toggle",
                                label: checked ? t("common.deselect") : t("common.select"),
                                icon: <CheckSquare className="h-3.5 w-3.5" />,
                                onSelect: () => toggleSelect(it.mediaKey),
                              },
                              { id: "sep-det", separator: true },
                              {
                                id: "det-copy-key",
                                label: t("common.copy") + " mediaKey",
                                icon: <Copy className="h-3.5 w-3.5" />,
                                onSelect: () =>
                                  void copyTextToClipboard(it.mediaKey),
                              },
                            ],
                          });
                        }}
                        className={`flex items-center justify-between gap-2 sm:gap-4 border-b border-zinc-800/80 px-3 py-2.5 text-xs cursor-pointer transition ${
                          checked ? "bg-emerald-500/10" : "hover:bg-zinc-900/50"
                        }`}
                      >
                        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1">
                          <div onClick={(e) => e.stopPropagation()} className="shrink-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleSelect(it.mediaKey)}
                              className="h-3.5 w-3.5 rounded border-zinc-600 accent-emerald-500 cursor-pointer"
                            />
                          </div>
                          <MediaThumb
                            mediaKey={it.mediaKey}
                            isVideo={it.isVideo}
                            size="md"
                            alt={it.filename || it.mediaKey}
                            onClick={(e) => {
                              e.stopPropagation();
                              openDetectedDetail(e.currentTarget);
                            }}
                          />
                          <div className="min-w-0 flex-1">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openDetectedDetail(e.currentTarget);
                              }}
                              className="block max-w-full truncate text-left font-medium text-zinc-100 hover:text-emerald-400 hover:underline cursor-pointer"
                            >
                              {it.filename || it.mediaKey}
                            </button>
                            <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-zinc-500">
                              <span>
                                {it.resWidth > 0 && it.resHeight > 0
                                  ? `${it.resWidth}×${it.resHeight}`
                                  : it.isVideo
                                  ? "Video"
                                  : "Photo"}
                              </span>
                              <span className="md:hidden">
                                {it.timestampMs > 0 ? formatDate(it.timestampMs, lang) : ""}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-3 sm:gap-6 shrink-0">
                          <span className="hidden md:inline w-32 truncate text-zinc-400">
                            {it.timestampMs > 0 ? formatDate(it.timestampMs, lang) : "—"}
                          </span>
                          <span className="hidden sm:inline w-24">
                            <span
                              className={`rounded-md px-2 py-0.5 text-[10px] font-medium ${
                                it.isOriginalQuality
                                  ? "bg-amber-500/15 text-amber-300"
                                  : "bg-zinc-800 text-zinc-300"
                              }`}
                            >
                              {it.isOriginalQuality
                                ? t("reclaim.qualityOriginal")
                                : t("reclaim.qualitySaver")}
                            </span>
                          </span>
                          <span className="w-20 text-right font-semibold text-amber-300 whitespace-nowrap tabular-nums">
                            {formatBytes(bytes)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
              <div className="flex items-center justify-between text-xs text-zinc-400">
                <span>
                  {t("reclaim.showingOf", { shown: detectedItems.length, total: detectedTotal })}
                </span>
                {loadingDetected && detectedItems.length < detectedTotal && (
                  <span className="flex items-center gap-1.5 text-zinc-400">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    {t("locked.autoLoadingMore")}
                  </span>
                )}
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[240px_minmax(0,1fr)] xl:grid-cols-[260px_minmax(0,1fr)] items-start">
        <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-3 space-y-2 min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-500">
              <ListChecks className="h-3.5 w-3.5 text-emerald-400" />
              {t("reclaim.jobs")}
            </h3>
            {jobs.some((j) => !["running", "reuploading"].includes(j.status)) && (
              <button
                type="button"
                onClick={() => setConfirmKind("clear_jobs")}
                className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[10.5px] font-medium text-zinc-300 hover:bg-zinc-800 hover:text-rose-300 cursor-pointer zq-press"
              >
                <Trash2 className="h-3 w-3" />
                {t("reclaim.clearJobs")}
              </button>
            )}
          </div>
          {loadingJobs && jobs.length === 0 ? (
            <ReclaimerJobsListSkeleton count={3} />
          ) : jobs.length === 0 ? (
            <p className="text-xs text-zinc-500">{t("reclaim.noJobs")}</p>
          ) : (
            jobs.map((j) => {
              const isJobActive = ["running", "reuploading"].includes(j.status);
              const isEditingThis = editingJobId === j.id;
              const jobLabel = j.name?.trim() || `${tStatus(j.status)} (${j.totalItems})`;
              const statusDotCls =
                j.status === "done"
                  ? "bg-emerald-500/20 text-emerald-300"
                  : isJobActive
                  ? "bg-sky-500/20 text-sky-300"
                  : j.status === "failed" || j.status === "completed_with_errors"
                  ? "bg-rose-500/20 text-rose-300"
                  : "bg-amber-500/20 text-amber-300";
              return (
                <div
                  key={j.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setActiveJobId(j.id)}
                  onKeyDown={(e) => {
                    if (isEditingThis) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setActiveJobId(j.id);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setMenu({
                      x: e.clientX,
                      y: e.clientY,
                      header: jobLabel,
                      items: [
                        {
                          id: "job-rename",
                          label: t("reclaim.renameJob"),
                          icon: <Pencil className="h-3.5 w-3.5" />,
                          onSelect: () => startEditingJobName(j),
                        },
                        {
                          id: "job-del",
                          label: t("reclaim.deleteJob"),
                          icon: <Trash2 className="h-3.5 w-3.5" />,
                          danger: true,
                          disabled: isJobActive,
                          onSelect: () => {
                            setPendingDeleteJobId(j.id);
                            setConfirmKind("delete_job");
                          },
                        },
                        {
                          id: "job-clear",
                          label: t("reclaim.clearJobs"),
                          icon: <Trash2 className="h-3.5 w-3.5" />,
                          danger: true,
                          disabled: !jobs.some((x) => !["running", "reuploading"].includes(x.status)),
                          onSelect: () => setConfirmKind("clear_jobs"),
                        },
                      ],
                    });
                  }}
                  className={`group w-full rounded-xl border p-2.5 text-left transition cursor-pointer ${
                    j.id === activeJobId
                      ? "border-emerald-500/40 bg-emerald-500/10"
                      : "border-zinc-800 bg-zinc-900/50 hover:border-zinc-700"
                  }`}
                >
                  {isEditingThis ? (
                    <div
                      className="flex items-center gap-1"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        autoFocus
                        value={editingJobName}
                        maxLength={80}
                        placeholder={t("reclaim.renamePlaceholder")}
                        onChange={(e) => setEditingJobName(e.target.value)}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Enter") void commitJobRename(j.id);
                          if (e.key === "Escape") setEditingJobId(null);
                        }}
                        className="min-w-0 flex-1 rounded-md border border-emerald-500/50 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 outline-none"
                      />
                      <button
                        type="button"
                        disabled={savingJobName}
                        onClick={() => void commitJobRename(j.id)}
                        className="rounded-md bg-emerald-500 p-1 text-zinc-950 hover:bg-emerald-400 cursor-pointer shrink-0"
                        title={t("common.save")}
                      >
                        {savingJobName ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Check className="h-3 w-3" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingJobId(null)}
                        className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer shrink-0"
                        title={t("common.cancel")}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-1.5 text-xs">
                      <span
                        title={jobLabel}
                        className="min-w-0 flex-1 truncate font-semibold text-zinc-100 leading-snug"
                      >
                        {jobLabel}
                      </span>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          title={t("reclaim.renameJob")}
                          onClick={(e) => {
                            e.stopPropagation();
                            startEditingJobName(j);
                          }}
                          className="rounded-md p-1 text-zinc-500 opacity-70 group-hover:opacity-100 hover:bg-zinc-800 hover:text-emerald-400 cursor-pointer"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        {!isJobActive && (
                          <button
                            type="button"
                            title={t("reclaim.deleteJob")}
                            onClick={(e) => {
                              e.stopPropagation();
                              setPendingDeleteJobId(j.id);
                              setConfirmKind("delete_job");
                            }}
                            className="rounded-md p-1 text-zinc-500 opacity-70 group-hover:opacity-100 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  <div className="mt-1.5 flex items-center justify-between gap-1.5 text-[10.5px]">
                    <span className={`rounded px-1.5 py-0.5 font-medium truncate ${statusDotCls}`}>
                      {tStatus(j.status)}
                    </span>
                    <span className="text-zinc-400 tabular-nums shrink-0">
                      {j.completedItems}/{j.totalItems}
                    </span>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-1 text-[10px] text-zinc-500">
                    <span className="truncate">{t("reclaim.freed", { size: formatBytes(j.bytesReclaimed) })}</span>
                    <span className="shrink-0">{formatDate(j.createdAt, lang)}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="min-w-0 rounded-2xl border border-zinc-800 bg-zinc-950 p-4 space-y-4">
          {!activeJob ? (
            <p className="text-xs text-zinc-500">{t("reclaim.selectJob")}</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  {editingJobId === activeJob.id ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        autoFocus
                        value={editingJobName}
                        maxLength={80}
                        placeholder={t("reclaim.renamePlaceholder")}
                        onChange={(e) => setEditingJobName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void commitJobRename(activeJob.id);
                          if (e.key === "Escape") setEditingJobId(null);
                        }}
                        className="w-56 sm:w-72 max-w-full rounded-lg border border-emerald-500/50 bg-zinc-900 px-2.5 py-1 text-sm font-semibold text-zinc-100 outline-none"
                      />
                      <button
                        type="button"
                        disabled={savingJobName}
                        onClick={() => void commitJobRename(activeJob.id)}
                        className="rounded-lg bg-emerald-500 p-1.5 text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                        title={t("common.save")}
                      >
                        {savingJobName ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Check className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingJobId(null)}
                        className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer"
                        title={t("common.cancel")}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-sm font-semibold text-zinc-100 truncate">
                        {activeJob.name?.trim() || tStatus(activeJob.status)}
                      </span>
                      <button
                        type="button"
                        onClick={() => startEditingJobName(activeJob)}
                        title={t("reclaim.renameJob")}
                        className="rounded-md p-1 text-zinc-500 hover:bg-zinc-800 hover:text-emerald-400 cursor-pointer shrink-0"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <span
                        className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium shrink-0 ${
                          activeJob.status === "done"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : activeJob.status === "await_trash_purge"
                            ? "bg-amber-500/20 text-amber-300"
                            : activeJob.status === "running" ||
                              activeJob.status === "reuploading" ||
                              activeJob.status === "paused"
                            ? "bg-sky-500/20 text-sky-300"
                            : activeJob.status === "failed" ||
                              activeJob.status === "cancelled" ||
                              activeJob.status === "completed_with_errors" ||
                              activeJob.status === "paused_offline"
                            ? "bg-rose-500/20 text-rose-300"
                            : "bg-zinc-800/90 text-zinc-300"
                        }`}
                      >
                        {tStatus(activeJob.status)}
                      </span>
                    </div>
                  )}
                  <div className="mt-0.5 text-xs text-zinc-400">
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
                        disabled={controlAction !== null}
                        onClick={() => {
                          setControlAction("pausing");
                          void bridge.pauseReclaim().catch((e) => {
                            setError(String(e));
                            setControlAction(null);
                          });
                        }}
                        className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                      >
                        {controlAction === "pausing" ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Pause className="h-3.5 w-3.5" />
                        )}{" "}
                        {t("reclaim.pause")}
                      </button>
                      <button
                        disabled={controlAction !== null}
                        onClick={() => setConfirmKind("stop")}
                        className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
                      >
                        {controlAction === "stopping" ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Square className="h-3.5 w-3.5" />
                        )}{" "}
                        {t("reclaim.stop")}
                      </button>
                    </>
                  )}
                  {["paused", "paused_offline", "stopped", "failed", "completed_with_errors"].includes(
                    activeJob.status
                  ) && (
                    <button
                      onClick={() => void resume(activeJob.id)}
                      disabled={busy}
                      className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                    >
                      {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}{" "}
                      {t("reclaim.resume")}
                    </button>
                  )}
                  {activeJob.status === "await_trash_purge" && (
                    <>
                      {errorSummary.failedItems.length > 0 && (
                        <button
                          type="button"
                          onClick={() => void resume(activeJob.id)}
                          disabled={busy}
                          className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer zq-press"
                        >
                          {busy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RotateCw className="h-3.5 w-3.5" />
                          )}
                          {t("reclaim.retryFailed")} ({errorSummary.failedItems.length})
                        </button>
                      )}
                      <button
                        onClick={onOpenTrash}
                        className="flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" /> {t("reclaim.emptyTrash")}
                      </button>
                      <button
                        onClick={() => finalize(activeJob.id, false)}
                        disabled={busy}
                        className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                      >
                        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}{" "}
                        {t("reclaim.continue")}
                      </button>
                      <button
                        onClick={() => setConfirmKind("force")}
                        disabled={busy}
                        className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                      >
                        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        {t("reclaim.forceReupload")}
                      </button>
                    </>
                  )}
                  {stagingStats &&
                    stagingStats.jobId === activeJob.id &&
                    stagingStats.files > 0 &&
                    ["completed_with_errors", "stopped", "cancelled", "paused"].includes(
                      activeJob.status
                    ) && (
                      <button
                        onClick={() => {
                          setCleanupTarget({
                            jobId: activeJob.id,
                            completed: activeJob.completedItems,
                            files: stagingStats.files,
                            bytes: stagingStats.bytes,
                          });
                          setConfirmKind("cleanup");
                        }}
                        disabled={busy}
                        className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                      >
                        {busy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5 text-amber-400" />
                        )}
                        {t("reclaim.cleanupBtn", { size: formatBytes(stagingStats.bytes) })}
                      </button>
                    )}
                </div>
              </div>

              {liveActivity &&
                liveActivity.uploadQueue.status === "running" && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
                    <span className="flex items-center gap-2">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                      {t("reclaim.uploadActiveBanner", {
                        done:
                          liveActivity.uploadQueue.completed +
                          liveActivity.uploadQueue.skipped +
                          liveActivity.uploadQueue.failed,
                        total: liveActivity.uploadQueue.total,
                      })}
                    </span>
                    {onOpenSync && (
                      <button
                        type="button"
                        onClick={onOpenSync}
                        className="rounded-lg border border-emerald-400/40 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-100 hover:bg-emerald-500/30 cursor-pointer"
                      >
                        {t("reclaim.openSync")}
                      </button>
                    )}
                  </div>
                )}

              {/* 5-step pipeline bar */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
                {STEPS.map((st, idx) => {
                  const isJobError =
                    activeJob.status === "failed" || activeJob.status === "completed_with_errors";
                  const done = activeJob.status === "done" || activeIdx > idx;
                  const errored = isJobError && activeIdx === idx;
                  const current = !isJobError && activeIdx === idx && activeJob.status !== "done";
                  return (
                    <div
                      key={st.id}
                      className={`rounded-xl border px-2.5 py-2 text-[11px] ${
                        done
                          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                          : errored
                          ? "border-rose-500/40 bg-rose-500/10 text-rose-300"
                          : current
                          ? "border-sky-500/40 bg-sky-500/10 text-sky-200"
                          : "border-zinc-800 bg-zinc-900/40 text-zinc-500"
                      }`}
                    >
                      <div className="flex items-center gap-1.5 font-medium">
                        {done ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                        ) : errored ? (
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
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

              {overallStage &&
                ["running", "reuploading", "paused", "paused_offline", "stopped"].includes(
                  activeJob.status
                ) && (
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="flex items-center gap-2 font-medium text-zinc-100">
                        {isRunning ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400 shrink-0" />
                        ) : (
                          <Pause className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
                        )}
                        <span>
                          {overallStage.label} · {overallStage.doneCount}/{overallStage.total} ({overallStage.pct}%)
                        </span>
                      </span>
                      <span className="text-[11px] text-zinc-400 shrink-0">
                        {overallStage.showBytes
                          ? `${formatBytes(overallStage.doneBytes)} / ${formatBytes(overallStage.totalBytes)}`
                          : isRunning && activeWorkerEntries.length > 0
                          ? t("reclaim.activeWorkers", { count: activeWorkerEntries.length })
                          : `${overallStage.pct}%`}
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800">
                      <div
                        className="h-full rounded-full bg-emerald-400 transition-all duration-200"
                        style={{ width: `${overallStage.pct}%` }}
                      />
                    </div>
                    {isRunning && activeWorkerEntries.length > 0 && (
                      <div className="truncate text-[11px] text-zinc-400">
                        {activeWorkerEntries
                          .slice(0, 3)
                          .map((w) => `${w.filename} (${w.pct}%)`)
                          .join(" · ")}
                        {activeWorkerEntries.length > 3
                          ? ` · ${t("reclaim.moreActive", {
                              count: activeWorkerEntries.length - 3,
                            })}`
                          : ""}
                      </div>
                    )}
                  </div>
                )}

              {activeJob.status === "done" && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3 text-xs text-emerald-200">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-semibold text-emerald-100">
                        {t("reclaim.completedBannerTitle", {
                          done: activeJob.completedItems,
                          total: activeJob.totalItems,
                          size: formatBytes(activeJob.bytesReclaimed),
                        })}
                      </div>
                      <div className="text-[11px] text-emerald-200/85">
                        {stagingStats &&
                        stagingStats.jobId === activeJob.id &&
                        stagingStats.files > 0
                          ? t("reclaim.completedBannerStagingNote", {
                              files: stagingStats.files,
                              size: formatBytes(stagingStats.bytes),
                            })
                          : t("reclaim.completedBannerCleaned")}
                      </div>
                    </div>
                  </div>
                  {stagingStats &&
                    stagingStats.jobId === activeJob.id &&
                    stagingStats.files > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setCleanupTarget({
                            jobId: activeJob.id,
                            completed: activeJob.completedItems,
                            files: stagingStats.files,
                            bytes: stagingStats.bytes,
                          });
                          setConfirmKind("cleanup");
                        }}
                        disabled={busy}
                        className="flex shrink-0 items-center gap-1.5 rounded-lg border border-emerald-400/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-100 hover:bg-emerald-500/25 disabled:opacity-50 cursor-pointer"
                      >
                        {busy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                        {t("reclaim.cleanupBtn", { size: formatBytes(stagingStats.bytes) })}
                      </button>
                    )}
                </div>
              )}

              {activeJob.status === "paused" && (
                <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-200">
                  {t("reclaim.pausedBannerBefore")} <strong>{t("reclaim.resume")}</strong>{" "}
                  {t("reclaim.pausedBannerAfter")}
                </div>
              )}

              {activeJob.status === "cancelled" && (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-200">
                  {t("reclaim.cancelledBanner")}
                </div>
              )}

              {activeJob.status === "paused_offline" && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                  {t("reclaim.offlineBannerBefore")} <strong>{t("reclaim.resume")}</strong>{" "}
                  {t("reclaim.offlineBannerAfter")}
                </div>
              )}

              {activeJob.status === "await_trash_purge" &&
                (currentProgress?.step === "checking_locked" ? (
                  <div className="flex items-center gap-2 rounded-xl border border-sky-500/35 bg-sky-500/10 p-3 text-xs text-sky-200">
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
                    <span>{currentProgress.message || t("reclaim.checkingLockedBanner")}</span>
                  </div>
                ) : (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                    {t("reclaim.trashBannerBefore")} <strong>{t("reclaim.emptyTrash")}</strong>{" "}
                    {t("reclaim.trashBannerAfter")}
                  </div>
                ))}

              {(() => {
                const failedItemCount = Math.max(
                  activeJob.failedItems,
                  errorSummary.failedItems.length
                );
                if (
                  failedItemCount === 0 &&
                  activeJob.status !== "failed" &&
                  activeJob.status !== "completed_with_errors"
                ) {
                  return null;
                }
                return (
                  <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 space-y-2 text-xs text-rose-200">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-medium">
                        <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                        <span>
                          {failedItemCount > 0
                            ? t("reclaim.errorBannerTitle", { count: failedItemCount })
                            : t("reclaim.jobFailedNoItems")}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {errorSummary.failedItems.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setJobItemFilter("failed")}
                            className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-medium hover:bg-rose-500/25 cursor-pointer"
                          >
                            {t("reclaim.filterFailedOnly")}
                          </button>
                        )}
                        {errorSummary.failedItems.length > 0 && (
                          <>
                            <button
                              type="button"
                              onClick={() => void copyErrorReport()}
                              className="flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-medium hover:bg-rose-500/25 cursor-pointer zq-press"
                            >
                              <Copy className="h-3 w-3" /> {t("reclaim.copyErrorReport")}
                            </button>
                            <button
                              type="button"
                              onClick={() => void reportJobErrorsToGitHub()}
                              className="flex items-center gap-1 rounded-lg bg-rose-500/85 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-500 cursor-pointer zq-press"
                            >
                              <Bug className="h-3 w-3" /> {t("error.reportShort")}
                            </button>
                          </>
                        )}
                        {!isRunning && activeJob.status !== "cancelled" && (
                          <button
                            type="button"
                            onClick={() => void resume(activeJob.id)}
                            disabled={busy}
                            className="flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                          >
                            <Play className="h-3 w-3" />{" "}
                            {failedItemCount > 0 ? t("reclaim.retryFailed") : t("reclaim.resume")}
                          </button>
                        )}
                      </div>
                    </div>
                    {errorSummary.topErrors.length > 0 && (
                      <ul className="space-y-1 text-[11px] text-rose-200/90 pl-6 list-disc">
                        {errorSummary.topErrors.map(([msg, count]) => (
                          <li key={msg} className="break-words">
                            <span className="font-semibold">{count}×</span> — {msg}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })()}

              {/* Job Items Filter & Search Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ["all", t("reclaim.filterAll", { count: jobItemCounts.all })],
                      ["active", t("reclaim.filterActive", { count: jobItemCounts.active })],
                      ["done", t("reclaim.filterDone", { count: jobItemCounts.done })],
                      ["failed", t("reclaim.filterFailed", { count: jobItemCounts.failed })],
                      ["skipped", t("reclaim.filterSkipped", { count: jobItemCounts.skipped })],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setJobItemFilter(id)}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                        jobItemFilter === id
                          ? id === "failed"
                            ? "border-rose-500/50 bg-rose-500/20 text-rose-300"
                            : "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                          : "border-zinc-800 bg-zinc-900/50 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="relative min-w-[160px] flex-1 sm:flex-none sm:w-56">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                  <input
                    type="text"
                    value={jobItemSearch}
                    onChange={(e) => setJobItemSearch(e.target.value)}
                    placeholder={t("reclaim.searchPlaceholder")}
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-950/70 pl-8 pr-7 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
                  />
                  {jobItemSearch && (
                    <button
                      type="button"
                      onClick={() => setJobItemSearch("")}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200 cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>

              {/* Virtualized Responsive Job Items Container (handles 15,000+ rows smoothly) */}
              <div
                ref={jobItemsScrollRef}
                className="max-h-[440px] overflow-auto rounded-xl border border-zinc-800"
              >
                <div className="hidden sm:grid grid-cols-[minmax(180px,2.2fr)_90px_170px_minmax(140px,1.5fr)] sticky top-0 z-10 bg-zinc-900 px-3 py-2 text-[11px] font-medium uppercase text-zinc-500 border-b border-zinc-800">
                  <div>{t("reclaim.colFile")}</div>
                  <div>{t("reclaim.colSize")}</div>
                  <div>{t("reclaim.colSteps")}</div>
                  <div>{t("reclaim.colStatus")}</div>
                </div>
                {loadingJobItems && items.length === 0 ? (
                  <ReclaimerRowsSkeleton rows={7} />
                ) : filteredJobItems.length === 0 ? (
                  <div className="py-10 text-center text-xs text-zinc-500">
                    {t("reclaim.noMatchingItems")}
                  </div>
                ) : (
                  <div
                    className="relative w-full"
                    style={{ height: `${jobItemsVirtualizer.getTotalSize()}px` }}
                  >
                    {jobItemsVirtualizer.getVirtualItems().map((vRow) => {
                      const it = filteredJobItems[vRow.index];
                      if (!it) return null;
                      const f = itemStepFlags(it.state);
                      const preferredKey = it.newMediaKey || it.mediaKey;
                      const badgeCls =
                        it.state === "done"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : it.state === "skipped"
                          ? "bg-amber-500/20 text-amber-300"
                          : it.state === "failed"
                          ? "bg-rose-500/20 text-rose-300"
                          : "bg-zinc-800 text-zinc-200";
                      return (
                        <div
                          key={it.id}
                          data-index={vRow.index}
                          ref={jobItemsVirtualizer.measureElement}
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            width: "100%",
                            transform: `translateY(${vRow.start}px)`,
                          }}
                          onClick={(e) => openJobItemDetail(it, e.currentTarget)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const rowEl = e.currentTarget;
                            const menuItems = [
                              {
                                id: "item-open",
                                label: t("lightbox.openItem"),
                                icon: <Maximize2 className="h-3.5 w-3.5" />,
                                onSelect: () => openJobItemDetail(it, rowEl),
                              },
                            ];
                            if (
                              it.state === "failed" &&
                              !isRunning &&
                              activeJob &&
                              activeJob.status !== "cancelled"
                            ) {
                              menuItems.push({
                                id: "item-retry-failed",
                                label: t("reclaim.retryFailed"),
                                icon: <RotateCw className="h-3.5 w-3.5 text-emerald-400" />,
                                onSelect: () => void resume(activeJob.id),
                              });
                            }
                            if (it.error) {
                              menuItems.push({
                                id: "item-copy-error",
                                label: t("reclaim.copyErrorReport"),
                                icon: <Copy className="h-3.5 w-3.5" />,
                                onSelect: () => {
                                  void copyTextToClipboard(`${it.filename || it.mediaKey}: ${it.error}`);
                                  onToast?.(t("common.copied"));
                                },
                              });
                            }
                            if (it.localPath) {
                              menuItems.push({
                                id: "item-copy-path",
                                label: t("sync.copyPath"),
                                icon: <Copy className="h-3.5 w-3.5" />,
                                onSelect: () => void copyTextToClipboard(it.localPath!),
                              });
                            }
                            if (preferredKey) {
                              menuItems.push({
                                id: "item-copy-key",
                                label: t("common.copy") + " mediaKey",
                                icon: <Copy className="h-3.5 w-3.5" />,
                                onSelect: () => void copyTextToClipboard(preferredKey),
                              });
                            }
                            setMenu({
                              x: e.clientX,
                              y: e.clientY,
                              header: it.filename || it.mediaKey,
                              items: menuItems,
                            });
                          }}
                          className="border-b border-zinc-800/80 px-3 py-2 text-xs hover:bg-zinc-900/60 cursor-pointer transition"
                        >
                          {/* Mobile card layout */}
                          <div className="flex sm:hidden items-start gap-2.5">
                            <MediaThumb
                              mediaKey={preferredKey}
                              localPath={it.localPath}
                              isVideo={it.isVideo}
                              size="sm"
                              alt={it.filename || it.mediaKey}
                            />
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex items-center gap-1.5 truncate font-medium text-zinc-100">
                                {it.isLocked && (
                                  <Lock className="h-3 w-3 shrink-0 text-amber-400" />
                                )}
                                <span className="truncate">{it.filename || it.mediaKey}</span>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 text-[10px]">
                                <span className="text-zinc-400">{formatBytes(it.sizeBytes)}</span>
                                {it.state !== "skipped" && (
                                  <span className="space-x-1">
                                    <span className={f.dl ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillDl")}</span>
                                    <span className={f.exif ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillExif")}</span>
                                    <span className={f.trash ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillTrash")}</span>
                                    <span className={f.up ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillUp")}</span>
                                  </span>
                                )}
                              </div>
                              {it.error && (
                                <div className="whitespace-normal break-words text-[10px] text-rose-400">
                                  {it.error}
                                </div>
                              )}
                            </div>
                            <div className="flex shrink-0 flex-col items-end gap-1.5">
                              <span className={`rounded-md px-2 py-0.5 text-[10px] font-medium ${badgeCls}`}>
                                {tStatus(it.state)}
                              </span>
                              {it.state === "failed" && !isRunning && activeJob && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void resume(activeJob.id);
                                  }}
                                  className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50 cursor-pointer zq-press"
                                >
                                  {busy ? (
                                    <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                  ) : (
                                    <RotateCw className="h-2.5 w-2.5" />
                                  )}
                                  {t("common.retry")}
                                </button>
                              )}
                            </div>
                          </div>
                          {/* Desktop row layout */}
                          <div className="hidden sm:grid grid-cols-[minmax(180px,2.2fr)_90px_170px_minmax(140px,1.5fr)] items-center gap-2">
                            <div className="flex items-center gap-2.5 min-w-0 text-zinc-200">
                              <MediaThumb
                                mediaKey={preferredKey}
                                localPath={it.localPath}
                                isVideo={it.isVideo}
                                size="sm"
                                alt={it.filename || it.mediaKey}
                              />
                              <span className="flex items-center gap-1.5 truncate font-medium">
                                {it.isLocked && (
                                  <Lock className="h-3 w-3 shrink-0 text-amber-400" />
                                )}
                                <span className="truncate">{it.filename || it.mediaKey}</span>
                              </span>
                            </div>
                            <div className="text-zinc-400">{formatBytes(it.sizeBytes)}</div>
                            <div className="text-[10px] whitespace-nowrap space-x-1.5">
                              {it.state === "skipped" ? (
                                <span className="text-zinc-500">—</span>
                              ) : (
                                <>
                                  <span className={f.dl ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillDl")}{f.dl ? " ✓" : ""}</span>
                                  <span className={f.exif ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillExif")}{f.exif ? " ✓" : ""}</span>
                                  <span className={f.trash ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillTrash")}{f.trash ? " ✓" : ""}</span>
                                  <span className={f.up ? "text-emerald-400" : "text-zinc-600"}>{t("reclaim.pillUp")}{f.up ? " ✓" : ""}</span>
                                </>
                              )}
                            </div>
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className={`inline-block rounded-md px-2 py-0.5 text-[10px] font-medium ${badgeCls}`}>
                                  {tStatus(it.state)}
                                </span>
                                {it.state === "failed" && !isRunning && activeJob && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void resume(activeJob.id);
                                    }}
                                    className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50 cursor-pointer zq-press"
                                  >
                                    {busy ? (
                                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                    ) : (
                                      <RotateCw className="h-2.5 w-2.5" />
                                    )}
                                    {t("common.retry")}
                                  </button>
                                )}
                              </div>
                              {it.error && (
                                <div className="mt-1 whitespace-normal break-words text-[10px] text-rose-400">
                                  {it.error}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      )}

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />

      <ConfirmDialog
        open={confirmKind === "delete_job" && pendingDeleteJobId !== null}
        title={t("reclaim.confirmDeleteJobTitle")}
        description={t("reclaim.confirmDeleteJobDesc")}
        confirmLabel={t("reclaim.deleteJob")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => {
          setConfirmKind(null);
          setPendingDeleteJobId(null);
        }}
        onConfirm={async () => {
          const jid = pendingDeleteJobId;
          setConfirmKind(null);
          setPendingDeleteJobId(null);
          if (!jid) return;
          try {
            await bridge.deleteReclaimJob(jid);
            onToast?.(t("reclaim.jobDeletedToast"));
            if (activeJobId === jid) {
              setActiveJobId(null);
              setItems([]);
            }
            await loadJobs();
            onChanged();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          }
        }}
      />

      <ConfirmDialog
        open={confirmKind === "clear_jobs"}
        title={t("reclaim.confirmClearJobsTitle")}
        description={t("reclaim.confirmClearJobsDesc")}
        confirmLabel={t("reclaim.clearJobs")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          try {
            const count = await bridge.clearReclaimJobs();
            onToast?.(t("reclaim.jobsClearedToast", { count }));
            await loadJobs();
            onChanged();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          }
        }}
      />

      <ConfirmDialog
        open={confirmKind === "start"}
        title={t("reclaim.confirmStartTitle")}
        description={t("reclaim.confirmStartDesc", {
          count: selectedStats.count > 0 ? selectedStats.count : spaceConsumingCount,
          size: formatBytes(selectedStats.count > 0 ? selectedStats.bytes : spaceConsumingBytes),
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
          setControlAction("stopping");
          void bridge.stopReclaim().catch((e) => {
            setError(String(e));
            setControlAction(null);
          });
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

      <ConfirmDialog
        open={confirmKind === "cleanup" && cleanupTarget !== null}
        title={t("reclaim.cleanupTitle")}
        description={t("reclaim.cleanupMessage", {
          completed: cleanupTarget?.completed ?? 0,
          files: cleanupTarget?.files ?? 0,
          size: formatBytes(cleanupTarget?.bytes ?? 0),
        })}
        confirmLabel={t("reclaim.cleanupConfirm")}
        cancelLabel={t("reclaim.cleanupKeep")}
        danger
        onCancel={() => {
          setConfirmKind(null);
          setCleanupTarget(null);
        }}
        onConfirm={async () => {
          const target = cleanupTarget;
          setConfirmKind(null);
          setCleanupTarget(null);
          if (target) await handleCleanupStaging(target.jobId);
        }}
      />

      {lightboxIdx >= 0 && lightboxIdx < lightboxPhotos.length && (
        <Lightbox
          photos={lightboxPhotos}
          currentIndex={lightboxIdx}
          originRect={lightboxOrigin}
          onNavigate={setLightboxIdx}
          onClose={() => setLightboxIdx(-1)}
          onChanged={() => {
            onChanged();
            void loadDetected(0, false);
          }}
          onToast={onToast}
        />
      )}

      <LocalMediaModal
        item={localPreview?.item || null}
        originRect={localPreview?.originRect || null}
        onClose={() => setLocalPreview(null)}
      />

      <ConfirmDialog
        open={confirmKind === "trash_detected"}
        title={t("photos.confirmTrashTitle", { count: selectedKeys.size })}
        description={t("photos.confirmTrashDesc")}
        confirmLabel={t("photos.confirmTrashBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          const targets = detectedItems.filter((it) => selectedKeys.has(it.mediaKey) && it.dedupKey);
          if (targets.length === 0) return;
          setBusy(true);
          try {
            await bridge.trashPhotos(
              targets.map((x) => x.dedupKey),
              targets.map((x) => x.mediaKey)
            );
            onToast?.(t("photos.trashedToast", { count: targets.length }));
            setSelectedKeys(new Set());
            await loadDetected(0, false);
            onChanged();
          } catch (e) {
            setError(String(e));
          } finally {
            setBusy(false);
          }
        }}
      />

      <CloudActionDock
        drag={activeDrag}
        actions={[
          {
            id: "reclaim",
            label: t("drag.reclaim"),
            icon: <Sparkles className="h-4 w-4" />,
            tone: "emerald",
          },
          {
            id: "trash",
            label: t("drag.trash"),
            icon: <Trash2 className="h-4 w-4" />,
            tone: "rose",
          },
        ]}
      />
    </div>
  );
}
