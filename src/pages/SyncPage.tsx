import { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  FolderPlus,
  FolderSync,
  History,
  Image as ImageIcon,
  ListOrdered,
  Loader2,
  Lock,
  Maximize2,
  MinusCircle,
  Pause,
  Play,
  RotateCw,
  Square,
  Trash2,
  UploadCloud,
  XCircle,
} from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { formatBytes, formatDate } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { isDesktopViewport } from "../lib/viewport";
import type {
  ActiveReclaimSummary,
  PhotoRecord,
  SyncFolderRecord,
  SyncHistoryRecord,
  UploadQueueItem,
  UploadQueueSnapshot,
} from "../lib/types";
import { Collapsible } from "../components/Collapsible";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { InlineErrorAlert } from "../components/ErrorBanner";
import { ListRowsSkeleton } from "../components/PageSkeletons";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { Lightbox, type LightboxOriginRect } from "../components/Lightbox";
import { LocalMediaModal, type LocalMediaPreviewItem } from "../components/LocalMediaModal";
import { MediaThumb } from "../components/MediaThumb";

const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv|m4v|avi)$/i;

function basenameOf(p: string): string {
  return p.split(/[/\\]/).filter(Boolean).pop() || p;
}

function historyToPhotoRecord(h: SyncHistoryRecord): PhotoRecord {
  const filename = basenameOf(h.filePath);
  const isVideo = VIDEO_EXT_RE.test(filename);
  return {
    accountEmail: h.accountEmail,
    mediaKey: h.mediaKey || "",
    dedupKey: "",
    filename,
    thumbUrl: "",
    resWidth: 0,
    resHeight: 0,
    timestampMs: h.uploadedAt,
    timezoneOffsetMs: 0,
    creationTimestampMs: h.uploadedAt,
    sizeBytes: 0,
    takesUpSpace: null,
    spaceTaken: 0,
    isOriginalQuality: null,
    isArchived: false,
    isFavorite: false,
    isVideo,
    durationMs: 0,
    isLivePhoto: false,
    isOwned: true,
    sha1Hex: h.sha1Hex || null,
    dhashHex: null,
    albums: [],
  };
}

interface SyncPageProps {
  refreshSignal: number;
  activeAccountEmail?: string;
  autoSyncEnabled?: boolean;
  onToggleAutoSync?: (enabled: boolean) => void;
  sharedQueue?: UploadQueueSnapshot;
  onQueueChange?: (snap: UploadQueueSnapshot) => void;
  onUploadTargetChange?: (target: "photos" | "locked") => void;
  activeReclaim?: ActiveReclaimSummary | null;
  onOpenReclaimer?: () => void;
  onToast?: (msg: string) => void;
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

export function SyncPage({
  refreshSignal,
  activeAccountEmail,
  autoSyncEnabled = false,
  onToggleAutoSync,
  sharedQueue,
  onQueueChange,
  onUploadTargetChange,
  activeReclaim,
  onOpenReclaimer,
  onToast,
}: SyncPageProps) {
  const { lang, t, tStatus } = useI18n();
  const [folders, setFolders] = useState<SyncFolderRecord[]>([]);
  const [history, setHistory] = useState<SyncHistoryRecord[]>([]);
  const [queue, setQueue] = useState<UploadQueueSnapshot>(sharedQueue || EMPTY_QUEUE);
  const [manualPath, setManualPath] = useState("");
  const [albumName, setAlbumName] = useState("");
  const [uploadTarget, setUploadTarget] = useState<"photos" | "locked">("photos");
  const webUploadInputRef = useRef<HTMLInputElement>(null);

  const changeUploadTarget = (next: "photos" | "locked") => {
    setUploadTarget(next);
    onUploadTargetChange?.(next);
  };
  const [busy, setBusy] = useState(false);
  const [addingFolder, setAddingFolder] = useState(false);
  const [scanningAll, setScanningAll] = useState(false);
  const [scanningFolderId, setScanningFolderId] = useState<string | null>(null);
  const [loadingSyncData, setLoadingSyncData] = useState(true);
  const [queueAction, setQueueAction] = useState<
    null | "pausing" | "resuming" | "stopping" | "clearing" | "retrying"
  >(null);
  const [retryingQueueItemId, setRetryingQueueItemId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [confirmStopQueue, setConfirmStopQueue] = useState(false);
  const [pendingRemoveFolder, setPendingRemoveFolder] = useState<SyncFolderRecord | null>(null);
  const [pendingDeleteHistory, setPendingDeleteHistory] = useState<SyncHistoryRecord | null>(null);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [localPreview, setLocalPreview] = useState<{
    item: LocalMediaPreviewItem;
    originRect: LightboxOriginRect | null;
    retryQueueItem?: UploadQueueItem;
  } | null>(null);
  const [lightboxPhotos, setLightboxPhotos] = useState<PhotoRecord[]>([]);
  const [lightboxIdx, setLightboxIdx] = useState(-1);
  const [lightboxOrigin, setLightboxOrigin] = useState<LightboxOriginRect | null>(null);

  // Smooth collapsible sections (like PhotosPage's Search & Filter toggle)
  const [quickOpen, setQuickOpen] = useState(true);
  const [queueOpen, setQueueOpen] = useState(() =>
    Boolean(
      sharedQueue &&
        (sharedQueue.items.length > 0 ||
          ["running", "paused", "waiting_network"].includes(sharedQueue.status))
    )
  );
  const [foldersOpen, setFoldersOpen] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(() => isDesktopViewport());

  const applyQueue = (snap: UploadQueueSnapshot) => {
    setQueue(snap);
    onQueueChange?.(snap);
    if (
      snap.status === "running" ||
      snap.status === "waiting_network" ||
      snap.items.some((i) => i.status === "uploading")
    ) {
      setQueueOpen(true);
    }
  };

  useEffect(() => {
    if (sharedQueue) {
      setQueue(sharedQueue);
      if (
        sharedQueue.status === "running" ||
        sharedQueue.status === "waiting_network"
      ) {
        setQueueOpen(true);
      }
    }
  }, [sharedQueue]);

  const load = async () => {
    try {
      const [f, h, q] = await Promise.all([
        bridge.listSyncFolders(),
        bridge.listSyncHistory(),
        bridge.getUploadQueue(),
      ]);
      setFolders(f);
      setHistory(h);
      applyQueue(q);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingSyncData(false);
    }
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "queue:updated") {
          void payload;
          bridge.getUploadQueue().then(applyQueue).catch(() => {});
        } else if (kind === "upload:done" || kind === "account:switched") {
          load();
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
  }, []);

  const handleAddFolder = async () => {
    setAddingFolder(true);
    try {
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
      setError("");
      setFoldersOpen(true);
      load();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      onToast?.(msg);
    } finally {
      setAddingFolder(false);
    }
  };

  const handleManualUpload = async () => {
    if (!isTauri()) {
      webUploadInputRef.current?.click();
      return;
    }
    try {
      const files = await bridge.pickFiles(true);
      const paths =
        files.length > 0 ? files : manualPath.trim() ? [manualPath.trim()] : [];
      if (paths.length === 0) return;
      setBusy(true);
      setError("");
      const toLocked = uploadTarget === "locked";
      const snap = await bridge.enqueueUploads(
        paths,
        toLocked ? undefined : albumName || undefined,
        toLocked
      );
      applyQueue(snap);
      setQueueOpen(true);
      if (snap.total === 0) {
        onToast?.(t("sync.noSupportedFiles"));
      } else {
        onToast?.(
          t(toLocked ? "sync.queuedAddedLocked" : "sync.queuedAdded", {
            count: paths.length,
          })
        );
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      onToast?.(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleBrowserUploadChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (picked.length === 0) return;
    setBusy(true);
    setError("");
    onToast?.(t("photos.uploadingBrowserFiles", { count: picked.length }));
    try {
      const toLocked = uploadTarget === "locked";
      const snap = await bridge.uploadBrowserFiles(
        picked,
        toLocked ? undefined : albumName || undefined,
        toLocked
      );
      applyQueue(snap);
      setQueueOpen(true);
      onToast?.(
        t(toLocked ? "sync.queuedAddedLocked" : "sync.queuedAdded", {
          count: picked.length,
        })
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onToast?.(msg);
    } finally {
      setBusy(false);
    }
  };

  const doneCount = queue.completed + queue.skipped + queue.failed;
  const overallPct = queue.total > 0 ? Math.round((doneCount / queue.total) * 100) : 0;
  const activeItem = queue.items.find((i) => i.id === queue.currentId) || null;
  const enabledFoldersCount = folders.filter((f) => f.enabled).length;
  const failedItemsCount = queue.items.filter(
    (it) => it.status === "failed" || it.status === "cancelled"
  ).length;

  return (
    <div className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 sm:pb-8 space-y-3.5 sm:space-y-4">
      {activeReclaim &&
        ["running", "reuploading", "await_trash_purge"].includes(
          activeReclaim.status
        ) && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-2.5 text-xs text-sky-200">
            <span className="flex items-center gap-2 min-w-0">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
              <span className="truncate">
                {t("sync.reclaimActiveBanner", {
                  done: activeReclaim.completed,
                  total: activeReclaim.total,
                })}
              </span>
            </span>
            {onOpenReclaimer && (
              <button
                type="button"
                onClick={onOpenReclaimer}
                className="rounded-lg border border-sky-400/40 bg-sky-500/20 px-2.5 py-1 text-[11px] font-medium text-sky-100 hover:bg-sky-500/30 cursor-pointer shrink-0 zq-press"
              >
                {t("sync.openReclaimer")}
              </button>
            )}
          </div>
        )}

      {error && (
        <InlineErrorAlert
          message={error}
          source="page:sync"
          onDismiss={() => setError("")}
        />
      )}

      {/* Compact Master Sync Header */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
              <FolderSync className="h-4 w-4 sm:h-5 sm:w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
                  {t("sync.controlsTitle")}
                </h2>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase shrink-0 ${
                    autoSyncEnabled
                      ? "bg-emerald-500/20 text-emerald-400"
                      : "bg-zinc-800 text-zinc-400"
                  }`}
                >
                  {autoSyncEnabled ? t("common.on") : t("common.off")}
                </span>
                {activeAccountEmail && (
                  <span className="hidden sm:inline-block truncate max-w-[220px] rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                    {activeAccountEmail}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-xs text-zinc-400 truncate">
                {autoSyncEnabled ? t("sync.autoSyncDesc") : t("sync.masterOffHint")}
              </p>
            </div>
          </div>
          <div className="flex w-full sm:w-auto min-w-0 flex-wrap items-center gap-2">
            {onToggleAutoSync && (
              <button
                type="button"
                role="switch"
                aria-checked={autoSyncEnabled}
                aria-label={t("sync.controlsTitle")}
                onClick={() => onToggleAutoSync(!autoSyncEnabled)}
                className={`relative h-6 w-11 shrink-0 rounded-full transition-colors cursor-pointer ${
                  autoSyncEnabled ? "bg-emerald-500" : "bg-zinc-700"
                }`}
              >
                <span
                  className={`block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                    autoSyncEnabled ? "translate-x-[22px]" : "translate-x-[2px]"
                  }`}
                />
              </button>
            )}
            <button
              type="button"
              disabled={scanningAll}
              onClick={() => {
                setScanningAll(true);
                void bridge
                  .scanAllSyncFolders()
                  .then((snap) => {
                    applyQueue(snap);
                    if (snap.items.length > 0) setQueueOpen(true);
                  })
                  .catch((e) => setError(String(e)))
                  .finally(() => setScanningAll(false));
              }}
              className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer zq-press"
            >
              <RotateCw
                className={`h-3.5 w-3.5 text-sky-400 ${scanningAll ? "animate-spin" : ""}`}
              />
              {t("sync.scanAllNow")}
            </button>
          </div>
        </div>
      </div>

      {/* Collapsible 1: Quick Upload */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 overflow-hidden">
        <div
          role="button"
          tabIndex={0}
          onClick={() => setQuickOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setQuickOpen((v) => !v);
            }
          }}
          className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-5 py-3.5 hover:bg-zinc-900/50 transition cursor-pointer select-none"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
              <UploadCloud className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-zinc-100 truncate">
                {t("sync.quickUploadTitle")}
              </h3>
            </div>
          </div>
          <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
            {!quickOpen && (
              <button
                type="button"
                onClick={handleManualUpload}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
              >
                {busy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <UploadCloud className="h-3.5 w-3.5" />
                )}
                {busy ? t("sync.adding") : t("sync.chooseFiles")}
              </button>
            )}
            <button
              type="button"
              onClick={() => setQuickOpen((v) => !v)}
              aria-label={quickOpen ? t("ui.collapse") : t("ui.expand")}
              className="rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              {quickOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        <Collapsible open={quickOpen}>
          <div className="border-t border-zinc-800/80 p-4 sm:p-5">
            <div className="rounded-xl border border-dashed border-emerald-500/40 bg-emerald-500/5 p-4 sm:p-5 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3 sm:gap-4">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-zinc-100">
                    {t("sync.dropTitle")}
                  </div>
                  <p className="mt-0.5 text-xs text-zinc-400">
                    {uploadTarget === "locked"
                      ? t("sync.dropDescLocked")
                      : t("sync.dropDesc")}
                  </p>
                </div>
                <div
                  role="radiogroup"
                  aria-label={t("sync.destLabel")}
                  className="inline-flex shrink-0 items-center rounded-xl border border-zinc-800 bg-zinc-900/90 p-1 text-xs"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={uploadTarget === "photos"}
                    onClick={() => changeUploadTarget("photos")}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium transition cursor-pointer ${
                      uploadTarget === "photos"
                        ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                        : "text-zinc-400 hover:text-zinc-200 border border-transparent"
                    }`}
                  >
                    <ImageIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("sync.destPhotos")}</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={uploadTarget === "locked"}
                    onClick={() => changeUploadTarget("locked")}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium transition cursor-pointer ${
                      uploadTarget === "locked"
                        ? "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                        : "text-zinc-400 hover:text-zinc-200 border border-transparent"
                    }`}
                  >
                    <Lock className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("sync.destLocked")}</span>
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 w-full">
                {uploadTarget === "photos" && (
                  <input
                    value={albumName}
                    onChange={(e) => setAlbumName(e.target.value)}
                    placeholder={t("sync.albumOptional")}
                    className="min-w-0 flex-1 sm:flex-initial sm:w-52 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                  />
                )}
                <button
                  type="button"
                  onClick={handleManualUpload}
                  disabled={busy}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold disabled:opacity-50 cursor-pointer zq-press ${
                    uploadTarget === "locked"
                      ? "bg-amber-400 text-zinc-950 hover:bg-amber-300"
                      : "bg-emerald-500 text-zinc-950 hover:bg-emerald-400"
                  }`}
                >
                  {busy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : uploadTarget === "locked" ? (
                    <Lock className="h-3.5 w-3.5" />
                  ) : (
                    <UploadCloud className="h-3.5 w-3.5" />
                  )}
                  {busy ? t("sync.adding") : t("sync.chooseFiles")}
                </button>
                <input
                  ref={webUploadInputRef}
                  type="file"
                  multiple
                  accept="image/*,video/*,.heic,.heif,.dng,.raw,.zip"
                  className="hidden"
                  onChange={(e) => void handleBrowserUploadChange(e)}
                />
              </div>
            </div>
          </div>
        </Collapsible>
      </div>

      {/* Collapsible 2: Live Transfer Queue */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 overflow-hidden">
        <div
          role="button"
          tabIndex={0}
          onClick={() => setQueueOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setQueueOpen((v) => !v);
            }
          }}
          className="flex flex-wrap items-center justify-between gap-2.5 px-4 sm:px-5 py-3.5 hover:bg-zinc-900/50 transition cursor-pointer select-none"
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <ListOrdered className="h-4 w-4 text-emerald-400 shrink-0" />
            <h3 className="text-sm font-semibold text-zinc-100">
              {t("sync.queueTitle")}
            </h3>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase shrink-0 ${
                queue.status === "running"
                  ? "bg-emerald-500/20 text-emerald-300"
                  : queue.status === "paused" || queue.status === "waiting_network"
                  ? "bg-amber-500/20 text-amber-300"
                  : queue.status === "stopped"
                  ? "bg-rose-500/20 text-rose-300"
                  : "bg-zinc-800 text-zinc-400"
              }`}
            >
              {tStatus(queue.status)}
            </span>
            {queue.total > 0 && (
              <span className="text-[11px] text-zinc-400 tabular-nums">
                {doneCount}/{queue.total} ({overallPct}%)
              </span>
            )}
          </div>

          <div
            className="flex flex-wrap items-center gap-1.5"
            onClick={(e) => e.stopPropagation()}
          >
            {failedItemsCount > 0 && (
              <button
                type="button"
                disabled={queueAction !== null}
                onClick={async () => {
                  const failed = queue.items.filter(
                    (it) => it.status === "failed" || it.status === "cancelled"
                  );
                  if (failed.length === 0) return;
                  setQueueAction("retrying");
                  try {
                    const grouped = new Map<
                      string,
                      { album?: string; lock: boolean; paths: string[] }
                    >();
                    for (const it of failed) {
                      const lock = Boolean(it.lockAfterUpload);
                      const alb = lock ? undefined : it.album || undefined;
                      const key = `${lock ? "1" : "0"}::${alb || ""}`;
                      const entry = grouped.get(key) || { album: alb, lock, paths: [] };
                      entry.paths.push(it.path);
                      grouped.set(key, entry);
                    }
                    let latest = queue;
                    for (const entry of grouped.values()) {
                      latest = await bridge.enqueueUploads(
                        entry.paths,
                        entry.album,
                        entry.lock
                      );
                    }
                    applyQueue(latest);
                  } catch (e) {
                    setError(String(e));
                  } finally {
                    setQueueAction(null);
                  }
                }}
                className="flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50 cursor-pointer zq-press"
              >
                {queueAction === "retrying" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <RotateCw className="h-3 w-3" />
                )}
                {t("reclaim.retryFailed")} ({failedItemsCount})
              </button>
            )}
            {queue.status === "running" && (
              <button
                type="button"
                disabled={queueAction !== null}
                onClick={() => {
                  setQueueAction("pausing");
                  void bridge
                    .pauseUploadQueue()
                    .then(applyQueue)
                    .catch((e) => setError(String(e)))
                    .finally(() => setQueueAction(null));
                }}
                className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                {queueAction === "pausing" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Pause className="h-3 w-3" />
                )}
                {t("reclaim.pause")}
              </button>
            )}
            {queue.status === "paused" && (
              <button
                type="button"
                disabled={queueAction !== null}
                onClick={() => {
                  setQueueAction("resuming");
                  void bridge
                    .resumeUploadQueue()
                    .then(applyQueue)
                    .catch((e) => setError(String(e)))
                    .finally(() => setQueueAction(null));
                }}
                className="flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
              >
                {queueAction === "resuming" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Play className="h-3 w-3" />
                )}
                {t("reclaim.resume")}
              </button>
            )}
            {(queue.status === "running" ||
              queue.status === "paused" ||
              queue.status === "waiting_network") && (
              <button
                type="button"
                disabled={queueAction !== null}
                onClick={() => setConfirmStopQueue(true)}
                className="flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
              >
                {queueAction === "stopping" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Square className="h-3 w-3" />
                )}
                {t("reclaim.stop")}
              </button>
            )}
            {queue.items.length > 0 && (
              <button
                type="button"
                disabled={queueAction !== null}
                onClick={() => {
                  setQueueAction("clearing");
                  void bridge
                    .clearUploadQueue()
                    .then(applyQueue)
                    .catch((e) => setError(String(e)))
                    .finally(() => setQueueAction(null));
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-400 hover:text-zinc-100 disabled:opacity-50 cursor-pointer"
              >
                {queueAction === "clearing" && (
                  <Loader2 className="h-3 w-3 animate-spin" />
                )}
                {t("sync.clearDone")}
              </button>
            )}
            <button
              type="button"
              onClick={() => setQueueOpen((v) => !v)}
              aria-label={queueOpen ? t("ui.collapse") : t("ui.expand")}
              className="rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              {queueOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        {/* Always-visible slim progress bar when queue has items */}
        {queue.total > 0 && (
          <div className="px-4 sm:px-5 pb-2">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className="h-full rounded-full bg-emerald-400 transition-all duration-200"
                style={{ width: `${overallPct}%` }}
              />
            </div>
          </div>
        )}

        <Collapsible open={queueOpen}>
          <div className="border-t border-zinc-800/80 p-4 sm:p-5 space-y-3">
            {queue.total > 0 && (
              <div className="text-xs text-zinc-400">
                {t("sync.queueSummary", {
                  done: doneCount,
                  total: queue.total,
                  pct: overallPct,
                  completed: queue.completed,
                  skipped: queue.skipped,
                  failed: queue.failed,
                })}
              </div>
            )}

            {activeItem && (
              <div
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setLocalPreview({
                    item: {
                      filename: activeItem.filename,
                      localPath: activeItem.path,
                      sizeBytes: activeItem.sizeBytes,
                      isVideo: activeItem.isVideo,
                      status: activeItem.status,
                      error: activeItem.error,
                      timestampMs: activeItem.updatedAt,
                    },
                    originRect: {
                      left: r.left,
                      top: r.top,
                      width: r.width,
                      height: r.height,
                    },
                  });
                }}
                className="flex items-center justify-between rounded-xl border border-sky-500/30 bg-sky-500/10 px-3.5 py-2.5 text-xs cursor-pointer hover:bg-sky-500/15 transition"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400 shrink-0" />
                  <MediaThumb
                    localPath={activeItem.path}
                    isVideo={activeItem.isVideo}
                    size="sm"
                    alt={activeItem.filename}
                  />
                  <span className="truncate font-medium text-zinc-100">
                    {t("sync.syncingFile", { filename: activeItem.filename })}
                  </span>
                  {activeItem.lockAfterUpload && (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                      <Lock className="h-2.5 w-2.5" />
                      {t("sync.destLocked")}
                    </span>
                  )}
                </div>
                <span className="text-[11px] text-zinc-400 shrink-0 ml-2">
                  {formatBytes(activeItem.sizeBytes)}
                </span>
              </div>
            )}

            {queue.items.length === 0 ? (
              <p className="text-xs text-zinc-500">{t("sync.queueEmpty")}</p>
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
                          label: t("sync.retryUpload"),
                          icon: <RotateCw className="h-3.5 w-3.5 text-emerald-400" />,
                          onSelect: () => {
                            void bridge
                              .enqueueUploads(
                                [it.path],
                                it.lockAfterUpload ? undefined : it.album || undefined,
                                Boolean(it.lockAfterUpload)
                              )
                              .then(applyQueue);
                          },
                        });
                      }
                      items.push(
                        {
                          id: "copy-path",
                          label: t("sync.copyPath"),
                          icon: <Copy className="h-3.5 w-3.5" />,
                          onSelect: () => void copyTextToClipboard(it.path),
                        },
                        { id: "sep-q", separator: true },
                        {
                          id: "clear-finished",
                          label: t("sync.clearFinished"),
                          icon: <Trash2 className="h-3.5 w-3.5" />,
                          onSelect: () =>
                            void bridge.clearUploadQueue().then(applyQueue),
                        }
                      );
                      setMenu({
                        x: e.clientX,
                        y: e.clientY,
                        header: it.filename,
                        items,
                      });
                    }}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setLocalPreview({
                        item: {
                          filename: it.filename,
                          localPath: it.path,
                          sizeBytes: it.sizeBytes,
                          isVideo: it.isVideo,
                          status: it.status,
                          error: it.error,
                          timestampMs: it.updatedAt,
                        },
                        originRect: {
                          left: r.left,
                          top: r.top,
                          width: r.width,
                          height: r.height,
                        },
                        retryQueueItem:
                          it.status === "failed" || it.status === "cancelled"
                            ? it
                            : undefined,
                      });
                    }}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-zinc-900/60 cursor-pointer transition"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {it.status === "done" ? (
                        <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                      ) : it.status === "uploading" ? (
                        <Loader2 className="h-4 w-4 animate-spin text-sky-400 shrink-0" />
                      ) : it.status === "skipped" ? (
                        <MinusCircle className="h-4 w-4 text-amber-400 shrink-0" />
                      ) : it.status === "failed" ? (
                        <XCircle className="h-4 w-4 text-rose-400 shrink-0" />
                      ) : (
                        <span className="h-2 w-2 rounded-full bg-zinc-600 shrink-0 mx-1" />
                      )}
                      <MediaThumb
                        localPath={it.path}
                        isVideo={it.isVideo}
                        size="md"
                        alt={it.filename}
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="truncate font-medium text-zinc-200">
                            {it.filename}
                          </span>
                          {it.lockAfterUpload && (
                            <span
                              title={t("sync.destLocked")}
                              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-300"
                            >
                              <Lock className="h-2.5 w-2.5" />
                              <span className="hidden sm:inline">{t("sync.destLocked")}</span>
                            </span>
                          )}
                        </div>
                        {it.error && (
                          <div className="text-[10px] text-rose-400 truncate">
                            {it.error}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 sm:gap-3 shrink-0">
                      <span className="hidden sm:inline text-[11px] text-zinc-500">
                        {formatBytes(it.sizeBytes)}
                      </span>
                      {(it.status === "failed" || it.status === "cancelled") && (
                        <button
                          type="button"
                          disabled={
                            retryingQueueItemId === it.id || queueAction !== null
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            setRetryingQueueItemId(it.id);
                            void bridge
                              .enqueueUploads(
                                [it.path],
                                it.lockAfterUpload ? undefined : it.album || undefined,
                                Boolean(it.lockAfterUpload)
                              )
                              .then(applyQueue)
                              .catch((err) => setError(String(err)))
                              .finally(() => setRetryingQueueItemId(null));
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50 cursor-pointer zq-press"
                        >
                          {retryingQueueItemId === it.id ? (
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                          ) : (
                            <RotateCw className="h-2.5 w-2.5" />
                          )}
                          {t("common.retry")}
                        </button>
                      )}
                      <span
                        className={`rounded-md px-2 py-0.5 text-[10px] font-medium ${
                          it.status === "done"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : it.status === "uploading"
                            ? "bg-sky-500/20 text-sky-300"
                            : it.status === "skipped"
                            ? "bg-amber-500/20 text-amber-300"
                            : it.status === "failed"
                            ? "bg-rose-500/20 text-rose-300"
                            : "bg-zinc-800 text-zinc-300"
                        }`}
                      >
                        {tStatus(it.status)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Collapsible>
      </div>

      {/* Collapsible 3: Watched Folders */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 overflow-hidden">
        <div
          role="button"
          tabIndex={0}
          onClick={() => setFoldersOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setFoldersOpen((v) => !v);
            }
          }}
          className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-5 py-3.5 hover:bg-zinc-900/50 transition cursor-pointer select-none"
        >
          <div className="flex items-center gap-2 min-w-0">
            <FolderPlus className="h-4 w-4 text-emerald-400 shrink-0" />
            <h3 className="text-sm font-semibold text-zinc-100 truncate">
              {t("sync.watchedTitle")}
            </h3>
            <span className="rounded-md border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300 tabular-nums shrink-0">
              {t("sync.foldersActiveBadge", {
                enabled: enabledFoldersCount,
                total: folders.length,
              })}
            </span>
          </div>
          <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
            {!foldersOpen && (
              <button
                type="button"
                disabled={addingFolder}
                onClick={() => void handleAddFolder()}
                className="flex items-center gap-1 rounded-lg bg-zinc-100 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:opacity-90 disabled:opacity-50 cursor-pointer zq-press"
              >
                {addingFolder ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <FolderPlus className="h-3 w-3" />
                )}
                {t("sync.addFolder")}
              </button>
            )}
            <button
              type="button"
              onClick={() => setFoldersOpen((v) => !v)}
              aria-label={foldersOpen ? t("ui.collapse") : t("ui.expand")}
              className="rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              {foldersOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        <Collapsible open={foldersOpen}>
          <div className="border-t border-zinc-800/80 p-4 sm:p-5 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <p className="text-xs text-zinc-500">
                {autoSyncEnabled ? t("sync.watchedDesc") : t("sync.masterOffHint")}
              </p>
              <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
                <input
                  value={manualPath}
                  onChange={(e) => setManualPath(e.target.value)}
                  placeholder={t("sync.folderPlaceholder")}
                  className="min-w-0 flex-1 sm:flex-initial sm:w-56 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                />
                <button
                  type="button"
                  disabled={addingFolder}
                  onClick={() => void handleAddFolder()}
                  className="flex items-center gap-1.5 rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:opacity-90 disabled:opacity-50 cursor-pointer zq-press shrink-0"
                >
                  {addingFolder ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FolderPlus className="h-3.5 w-3.5" />
                  )}
                  {t("sync.addFolder")}
                </button>
              </div>
            </div>

            {loadingSyncData && folders.length === 0 ? (
              <ListRowsSkeleton rows={3} />
            ) : folders.length === 0 ? (
              <p className="text-xs text-zinc-500">{t("sync.noFolders")}</p>
            ) : (
              <div className="space-y-2">
                {folders.map((f) => (
                  <div
                    key={f.id}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const base =
                        f.folderPath.split(/[/\\]/).filter(Boolean).pop() ||
                        f.folderPath;
                      setMenu({
                        x: e.clientX,
                        y: e.clientY,
                        header: base,
                        items: [
                          {
                            id: "scan",
                            label: t("sync.scanNow"),
                            icon: <Play className="h-3.5 w-3.5 text-emerald-400" />,
                            onSelect: () => {
                              void bridge.scanSyncFolder(f.id).then(applyQueue);
                            },
                          },
                          {
                            id: "toggle",
                            label: f.enabled
                              ? t("sync.pauseWatching")
                              : t("sync.resumeWatching"),
                            icon: f.enabled ? (
                              <Pause className="h-3.5 w-3.5" />
                            ) : (
                              <Play className="h-3.5 w-3.5" />
                            ),
                            onSelect: () => {
                              void bridge
                                .toggleSyncFolder(f.id, !f.enabled)
                                .then(() => load());
                            },
                          },
                          {
                            id: "copy-folder",
                            label: t("sync.copyFolderPath"),
                            icon: <Copy className="h-3.5 w-3.5" />,
                            onSelect: () =>
                              void copyTextToClipboard(f.folderPath),
                          },
                          { id: "sep-f", separator: true },
                          {
                            id: "remove",
                            label: t("sync.removeFolder"),
                            icon: <Trash2 className="h-3.5 w-3.5" />,
                            danger: true,
                            onSelect: () => setPendingRemoveFolder(f),
                          },
                        ],
                      });
                    }}
                    className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-zinc-800 bg-zinc-900/50 px-3.5 py-3 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-zinc-100 break-all sm:truncate" title={f.folderPath}>
                        {f.folderPath}
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-500 truncate">
                        {f.accountEmail} ·{" "}
                        {f.lastScanAt
                          ? formatDate(f.lastScanAt, lang)
                          : t("sync.notScanned")}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={scanningFolderId === f.id}
                        onClick={async () => {
                          setScanningFolderId(f.id);
                          try {
                            const snap = await bridge.scanSyncFolder(f.id);
                            applyQueue(snap);
                            if (snap.items.length > 0) setQueueOpen(true);
                          } catch (e) {
                            setError(e instanceof Error ? e.message : String(e));
                          } finally {
                            setScanningFolderId(null);
                          }
                        }}
                        className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer zq-press"
                      >
                        {scanningFolderId === f.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Play className="h-3 w-3" />
                        )}
                        {t("sync.syncBtn")}
                      </button>
                      <button
                        type="button"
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
                        {f.enabled ? t("common.on") : t("common.off")}
                      </button>
                      <button
                        type="button"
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
        </Collapsible>
      </div>

      {/* Collapsible 4: Recent Activity */}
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
              {t("sync.activityTitle")}
            </h3>
            <span className="rounded-md border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 tabular-nums shrink-0">
              {t("sync.historyCountBadge", { count: history.length })}
            </span>
          </div>
          <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
            {history.length > 0 && (
              <button
                type="button"
                onClick={() => setConfirmClearHistory(true)}
                className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-300 hover:bg-zinc-800 hover:text-rose-300 cursor-pointer zq-press"
              >
                <Trash2 className="h-3 w-3" />
                {t("sync.clearHistory")}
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
            {loadingSyncData && history.length === 0 ? (
              <ListRowsSkeleton rows={4} />
            ) : history.length === 0 ? (
              <p className="text-xs text-zinc-500">{t("sync.noActivity")}</p>
            ) : (
              <>
                <div className="sm:hidden max-h-80 overflow-y-auto space-y-2">
                  {history.map((h) => {
                    const filename = basenameOf(h.filePath);
                    const isVideo = VIDEO_EXT_RE.test(filename);
                    return (
                      <div
                        key={h.id}
                        onClick={(e) => {
                          const r = e.currentTarget.getBoundingClientRect();
                          const origin = {
                            left: r.left,
                            top: r.top,
                            width: r.width,
                            height: r.height,
                          };
                          if (h.mediaKey) {
                            const withKeys = history.filter((row) =>
                              Boolean(row.mediaKey)
                            );
                            const idx = withKeys.findIndex((row) => row.id === h.id);
                            setLightboxPhotos(withKeys.map(historyToPhotoRecord));
                            setLightboxOrigin(origin);
                            setLightboxIdx(idx >= 0 ? idx : 0);
                          } else {
                            setLocalPreview({
                              item: {
                                filename,
                                localPath: h.filePath,
                                isVideo,
                                status: h.status,
                                error: h.error,
                                timestampMs: h.uploadedAt,
                              },
                              originRect: origin,
                            });
                          }
                        }}
                        className="flex items-center gap-2.5 rounded-xl border border-zinc-800 bg-zinc-900/40 p-2.5 text-xs cursor-pointer"
                      >
                        <MediaThumb
                          mediaKey={h.mediaKey}
                          localPath={h.filePath}
                          isVideo={isVideo}
                          size="sm"
                          alt={filename}
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="truncate font-medium text-zinc-100">
                            {filename}
                          </div>
                          <div className="flex items-center gap-2 text-[10px] text-zinc-400">
                            <span
                              className={
                                h.status === "uploaded"
                                  ? "text-emerald-400"
                                  : h.status === "skipped"
                                  ? "text-amber-300"
                                  : h.status === "failed"
                                  ? "text-rose-400"
                                  : "text-zinc-300"
                              }
                            >
                              {tStatus(h.status)}
                            </span>
                            <span className="truncate">
                              {formatDate(h.uploadedAt, lang)}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPendingDeleteHistory(h);
                          }}
                          className="shrink-0 rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div className="hidden sm:block max-h-72 overflow-auto rounded-xl border border-zinc-800">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 bg-zinc-900 text-[11px] uppercase text-zinc-500">
                      <tr>
                        <th className="px-3 py-2">{t("sync.colFile")}</th>
                        <th className="px-3 py-2">{t("sync.colStatus")}</th>
                        <th className="px-3 py-2">{t("sync.colTime")}</th>
                        <th className="w-10 px-2 py-2" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/80">
                      {history.map((h) => {
                        const filename = basenameOf(h.filePath);
                        const isVideo = VIDEO_EXT_RE.test(filename);
                        const openHistoryDetail = (el: HTMLElement) => {
                          const r = el.getBoundingClientRect();
                          const origin = {
                            left: r.left,
                            top: r.top,
                            width: r.width,
                            height: r.height,
                          };
                          if (h.mediaKey) {
                            const withKeys = history.filter((row) =>
                              Boolean(row.mediaKey)
                            );
                            const idx = withKeys.findIndex((row) => row.id === h.id);
                            setLightboxPhotos(withKeys.map(historyToPhotoRecord));
                            setLightboxOrigin(origin);
                            setLightboxIdx(idx >= 0 ? idx : 0);
                          } else {
                            setLocalPreview({
                              item: {
                                filename,
                                localPath: h.filePath,
                                isVideo,
                                status: h.status,
                                error: h.error,
                                timestampMs: h.uploadedAt,
                              },
                              originRect: origin,
                            });
                          }
                        };
                        return (
                          <tr
                            key={h.id}
                            onClick={(e) => openHistoryDetail(e.currentTarget)}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              const rowEl = e.currentTarget;
                              setMenu({
                                x: e.clientX,
                                y: e.clientY,
                                header: filename,
                                items: [
                                  {
                                    id: "open-h",
                                    label: t("lightbox.openItem"),
                                    icon: <Maximize2 className="h-3.5 w-3.5" />,
                                    onSelect: () => openHistoryDetail(rowEl),
                                  },
                                  {
                                    id: "copy-h-path",
                                    label: t("sync.copyPath"),
                                    icon: <Copy className="h-3.5 w-3.5" />,
                                    onSelect: () =>
                                      void copyTextToClipboard(h.filePath),
                                  },
                                  { id: "sep-h", separator: true },
                                  {
                                    id: "del-h",
                                    label: t("sync.deleteHistoryEntry"),
                                    icon: <Trash2 className="h-3.5 w-3.5" />,
                                    danger: true,
                                    onSelect: () => setPendingDeleteHistory(h),
                                  },
                                ],
                              });
                            }}
                            className="hover:bg-zinc-900/60 cursor-pointer transition"
                          >
                            <td className="px-3 py-2 max-w-[420px]">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <MediaThumb
                                  mediaKey={h.mediaKey}
                                  localPath={h.filePath}
                                  isVideo={isVideo}
                                  size="sm"
                                  alt={filename}
                                />
                                <div className="min-w-0">
                                  <div className="truncate font-medium text-zinc-200">
                                    {filename}
                                  </div>
                                  <div className="truncate text-[10.5px] text-zinc-500">
                                    {h.filePath}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={`rounded-md px-2 py-0.5 text-[10px] font-medium ${
                                  h.status === "uploaded"
                                    ? "bg-emerald-500/20 text-emerald-300"
                                    : h.status === "skipped"
                                    ? "bg-amber-500/20 text-amber-300"
                                    : h.status === "failed"
                                    ? "bg-rose-500/20 text-rose-300"
                                    : "bg-zinc-800 text-zinc-300"
                                }`}
                              >
                                {tStatus(h.status)}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-zinc-500 whitespace-nowrap">
                              {formatDate(h.uploadedAt, lang)}
                            </td>
                            <td
                              className="px-2 py-2 text-right"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                title={t("sync.deleteHistoryEntry")}
                                onClick={() => setPendingDeleteHistory(h)}
                                className="rounded-lg p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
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
        </Collapsible>
      </div>

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />

      <LocalMediaModal
        item={localPreview?.item || null}
        originRect={localPreview?.originRect || null}
        onClose={() => setLocalPreview(null)}
        onRetry={
          localPreview?.retryQueueItem
            ? () => {
                const retryIt = localPreview.retryQueueItem!;
                void bridge
                  .enqueueUploads(
                    [retryIt.path],
                    retryIt.lockAfterUpload ? undefined : retryIt.album || undefined,
                    Boolean(retryIt.lockAfterUpload)
                  )
                  .then(applyQueue);
              }
            : undefined
        }
      />

      {lightboxIdx >= 0 && lightboxIdx < lightboxPhotos.length && (
        <Lightbox
          photos={lightboxPhotos}
          currentIndex={lightboxIdx}
          originRect={lightboxOrigin}
          onNavigate={setLightboxIdx}
          onClose={() => setLightboxIdx(-1)}
          onChanged={() => load()}
          onToast={onToast}
        />
      )}

      <ConfirmDialog
        open={confirmStopQueue}
        title={t("sync.confirmStopTitle")}
        description={t("sync.confirmStopDesc")}
        confirmLabel={t("sync.confirmStopBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmStopQueue(false)}
        onConfirm={() => {
          setConfirmStopQueue(false);
          setQueueAction("stopping");
          void bridge
            .stopUploadQueue()
            .then(applyQueue)
            .catch((e) => setError(String(e)))
            .finally(() => setQueueAction(null));
        }}
      />

      <ConfirmDialog
        open={pendingDeleteHistory !== null}
        title={t("sync.confirmDeleteHistoryTitle")}
        description={t("sync.confirmDeleteHistoryDesc", {
          name: pendingDeleteHistory ? basenameOf(pendingDeleteHistory.filePath) : "",
        })}
        confirmLabel={t("sync.deleteHistoryEntry")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setPendingDeleteHistory(null)}
        onConfirm={async () => {
          const target = pendingDeleteHistory;
          setPendingDeleteHistory(null);
          if (!target) return;
          try {
            await bridge.deleteSyncHistoryEntry(target.id);
            await load();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          }
        }}
      />

      <ConfirmDialog
        open={confirmClearHistory}
        title={t("sync.confirmClearHistoryTitle")}
        description={t("sync.confirmClearHistoryDesc", { count: history.length })}
        confirmLabel={t("sync.clearHistory")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmClearHistory(false)}
        onConfirm={async () => {
          setConfirmClearHistory(false);
          try {
            const count = await bridge.clearSyncHistory();
            onToast?.(t("sync.historyClearedToast", { count }));
            await load();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          }
        }}
      />

      <ConfirmDialog
        open={pendingRemoveFolder !== null}
        title={t("sync.confirmRemoveTitle")}
        description={t("sync.confirmRemoveDesc", {
          path: pendingRemoveFolder?.folderPath || "",
        })}
        confirmLabel={t("sync.confirmRemoveBtn")}
        cancelLabel={t("common.no")}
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
