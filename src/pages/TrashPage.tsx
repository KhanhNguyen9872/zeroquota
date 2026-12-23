import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Check,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Download,
  Film,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { formatBytes, formatDate } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { isDesktopViewport } from "../lib/viewport";
import {
  HEADER_HEIGHT,
  packJustifiedRows,
  ROW_GAP,
  targetRowHeightFor,
} from "../lib/justifiedLayout";
import type { CloudMediaItem, PhotoRecord } from "../lib/types";
import { useCloudDrag } from "../lib/useCloudDrag";
import { CloudActionDock } from "../components/CloudActionDock";
import { Collapsible } from "../components/Collapsible";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from "../components/ContextMenu";
import { InlineErrorAlert } from "../components/ErrorBanner";
import { JustifiedMediaTile } from "../components/JustifiedMediaTile";
import { Lightbox, type LightboxOriginRect } from "../components/Lightbox";

function cloudItemToPhotoRecord(item: CloudMediaItem, accountEmail: string): PhotoRecord {
  const ts = item.timestamp ?? item.creationTimestamp ?? 0;
  const sz = item.size ?? 0;
  return {
    accountEmail,
    mediaKey: item.mediaKey,
    dedupKey: item.dedupKey || "",
    filename: item.fileName || item.mediaKey,
    thumbUrl: item.thumb || "",
    resWidth: item.resWidth ?? 0,
    resHeight: item.resHeight ?? 0,
    timestampMs: ts,
    timezoneOffsetMs: item.timezoneOffset ?? 0,
    creationTimestampMs: item.creationTimestamp ?? ts,
    sizeBytes: sz,
    takesUpSpace: item.takesUpSpace ?? null,
    spaceTaken: item.spaceTaken ?? sz,
    isOriginalQuality: item.isOriginalQuality ?? null,
    isArchived: false,
    isFavorite: false,
    isVideo: (item.duration ?? 0) > 0,
    durationMs: item.duration ?? 0,
    isLivePhoto: false,
    isOwned: true,
    sha1Hex: null,
    dhashHex: null,
    albums: [],
  };
}

interface TrashPageProps {
  isActive?: boolean;
  activeAccountEmail: string;
  refreshSignal: number;
  onTrashCountChange?: (count: number, hasMore: boolean) => void;
  onChanged: () => void;
  onToast?: (msg: string) => void;
}

type TrashFilterMode = "all" | "photos" | "videos";

export function TrashPage({
  isActive = true,
  activeAccountEmail,
  refreshSignal,
  onTrashCountChange,
  onChanged,
  onToast,
}: TrashPageProps) {
  const { lang, t } = useI18n();
  const [items, setItems] = useState<CloudMediaItem[]>([]);
  const [nextPageId, setNextPageId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyAction, setBusyAction] = useState<
    null | "empty" | "restore" | "restore_all" | "delete"
  >(null);
  const busy = busyAction !== null;
  const [error, setError] = useState("");
  const [filterMode, setFilterMode] = useState<TrashFilterMode>("all");
  const [search, setSearch] = useState("");
  const [filtersExpanded, setFiltersExpanded] = useState(() => isDesktopViewport());
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmKind, setConfirmKind] = useState<
    null | "empty" | "delete" | "restore" | "restore_all"
  >(null);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [lightboxOrigin, setLightboxOrigin] = useState<LightboxOriginRect | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const loadedKeyRef = useRef("");
  const loadingMoreRef = useRef(false);
  const gridScrollRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(960);

  const allPhotoRecords = useMemo(
    () => items.map((it) => cloudItemToPhotoRecord(it, activeAccountEmail)),
    [items, activeAccountEmail]
  );

  const filteredRecords = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allPhotoRecords.filter((p) => {
      if (filterMode === "photos" && p.isVideo) return false;
      if (filterMode === "videos" && !p.isVideo) return false;
      if (q && !p.filename.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allPhotoRecords, filterMode, search]);

  const handleDownloadSingle = useCallback(
    async (photo: PhotoRecord) => {
      if (!isTauri()) {
        window.open(bridge.originalDownloadUrl(photo.mediaKey), "_blank", "noopener,noreferrer");
        return;
      }
      const dest = await bridge.saveFile(photo.filename || photo.mediaKey);
      if (!dest) return;
      try {
        const bytes = await bridge.downloadPhotoOriginal(photo.mediaKey, dest);
        onToast?.(t("lightbox.downloadedTo", { size: formatBytes(bytes), dest }));
      } catch (e) {
        onToast?.(t("photos.downloadFailed", { error: String(e) }));
      }
    },
    [onToast, t]
  );

  const loadPage = useCallback(
    async (pageId?: string | null, append = false) => {
      if (!activeAccountEmail) return;
      if (append) {
        if (loadingMoreRef.current) return;
        loadingMoreRef.current = true;
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError("");
      try {
        const res = await bridge.listTrashItems(pageId);
        setItems((prev) => {
          if (!append) return res.items;
          const seen = new Set(prev.map((x) => x.mediaKey));
          const merged = [...prev];
          for (const it of res.items) {
            if (!seen.has(it.mediaKey)) merged.push(it);
          }
          return merged;
        });
        setNextPageId(res.nextPageId || null);
        if (!append) {
          setSelected(new Set());
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
        setHasLoaded(true);
        setLoadingMore(false);
        loadingMoreRef.current = false;
      }
    },
    [activeAccountEmail]
  );

  const loadInitialOrCached = useCallback(async () => {
    if (!activeAccountEmail) {
      setLoading(false);
      setHasLoaded(true);
      return;
    }
    setError("");
    setLoading(true);
    try {
      const cached = await bridge.getTrashCache();
      if (cached.syncedAtMs > 0) {
        setItems(cached.items);
        setNextPageId(cached.nextPageId || null);
        setSelected(new Set());
        setLoading(false);
        setHasLoaded(true);
        return;
      }
    } catch {
      // Cache miss — fall back to fresh fetch.
    }
    await loadPage(null, false);
  }, [activeAccountEmail, loadPage]);

  useEffect(() => {
    if (!isActive || !activeAccountEmail) return;
    const key = `${activeAccountEmail}::${refreshSignal}`;
    if (loadedKeyRef.current === key) return;
    loadedKeyRef.current = key;
    void loadInitialOrCached();
  }, [isActive, activeAccountEmail, refreshSignal, loadInitialOrCached]);

  useEffect(() => {
    if (!activeAccountEmail) return;
    let disposed = false;
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind) => {
        if (kind !== "trash:synced") return;
        bridge
          .getTrashCache()
          .then((cached) => {
            if (disposed || cached.syncedAtMs <= 0) return;
            setItems(cached.items);
            setNextPageId(cached.nextPageId || null);
            setSelected(new Set());
            setHasLoaded(true);
          })
          .catch(() => {});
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
  }, [activeAccountEmail]);

  // Auto-load next page if current items don't fill viewport
  useEffect(() => {
    if (!isActive || !nextPageId || loading || loadingMore) return;
    const el = gridScrollRef.current;
    if (!el) return;
    if (el.scrollHeight <= el.clientHeight + 240) {
      void loadPage(nextPageId, true);
    }
  }, [isActive, items.length, nextPageId, loading, loadingMore, loadPage]);

  const toggleSelect = useCallback((key: string) => {
    if (!key) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleDaySelect = useCallback((dayKeys: string[]) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const allSelected = dayKeys.length > 0 && dayKeys.every((k) => next.has(k));
      if (allSelected) {
        for (const k of dayKeys) next.delete(k);
      } else {
        for (const k of dayKeys) next.add(k);
      }
      return next;
    });
  }, []);

  const selectAll = () => {
    setSelected(
      new Set(filteredRecords.map((p) => p.dedupKey).filter((k): k is string => Boolean(k)))
    );
  };

  const handleRestore = async () => {
    const keys = Array.from(selected);
    if (keys.length === 0) return;
    setBusyAction("restore");
    setError("");
    try {
      const n = await bridge.restoreTrashItems(keys);
      onToast?.(t("trash.restoredToast", { count: n }));
      setSelected(new Set());
      await loadPage(null, false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteSelected = async () => {
    const keys = Array.from(selected);
    if (keys.length === 0) return;
    setBusyAction("delete");
    setError("");
    try {
      const n = await bridge.deleteTrashPermanently(keys);
      onToast?.(t("trash.deletedToast", { count: n }));
      setSelected(new Set());
      await loadPage(null, false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestoreAll = async () => {
    setBusyAction("restore_all");
    setError("");
    try {
      const n = await bridge.restoreAllTrash();
      onToast?.(t("trash.restoredToast", { count: n }));
      setSelected(new Set());
      await loadPage(null, false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleEmptyTrash = async () => {
    setBusyAction("empty");
    setError("");
    try {
      const n = await bridge.emptyTrash();
      onToast?.(t("trash.emptiedToast", { count: n }));
      setSelected(new Set());
      await loadPage(null, false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  useEffect(() => {
    onTrashCountChange?.(items.length, Boolean(nextPageId));
  }, [items.length, nextPageId, onTrashCountChange]);

  const { activeDrag, getCardDragProps, shouldSuppressClick } = useCloudDrag({
    enabled: filteredRecords.length > 0 && !busy,
    selectedKeys: selected,
    onSelectKey: (dk) => setSelected(new Set([dk])),
    onAddSelectedKey: (dk) =>
      setSelected((prev) => {
        if (prev.has(dk)) return prev;
        const next = new Set(prev);
        next.add(dk);
        return next;
      }),
    onDropAction: (actionId, keys) => {
      if (keys.length === 0) return;
      setSelected(new Set(keys));
      if (actionId === "restore") setConfirmKind("restore");
      else if (actionId === "delete") setConfirmKind("delete");
    },
  });

  useEffect(() => {
    const el = gridScrollRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth <= 0) return;
      const pad = window.innerWidth >= 640 ? 40 : 24;
      setContainerWidth(Math.max(260, el.clientWidth - pad));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rows = useMemo(
    () =>
      packJustifiedRows(
        filteredRecords,
        containerWidth,
        lang,
        undefined,
        (p) => p.dedupKey || p.mediaKey
      ),
    [filteredRecords, containerWidth, lang]
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => gridScrollRef.current,
    estimateSize: (idx) => {
      const r = rows[idx];
      if (!r) return 180;
      return r.type === "header" ? HEADER_HEIGHT : r.height + ROW_GAP;
    },
    overscan: 1,
  });

  useEffect(() => {
    if (isActive && containerWidth > 0) {
      virtualizer.measure();
    }
  }, [rows, containerWidth, isActive, virtualizer]);

  const handleScroll = () => {
    const el = gridScrollRef.current;
    if (!el || loading || loadingMore || !nextPageId) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 600) {
      void loadPage(nextPageId, true);
    }
  };

  const getPreviewUrl = useCallback(
    (p: PhotoRecord) =>
      p.thumbUrl ? bridge.thumbProxyUrl(p.mediaKey, 384, 320, false, false) : "",
    []
  );

  const handleOpenPhoto = useCallback(
    (p: PhotoRecord, origin?: LightboxOriginRect) => {
      const idx = filteredRecords.findIndex((x) => x.mediaKey === p.mediaKey);
      if (idx !== -1) {
        setLightboxOrigin(origin ?? null);
        setLightboxIdx(idx);
      }
    },
    [filteredRecords]
  );

  const openItemContextMenu = useCallback(
    (
      e: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void },
      p: PhotoRecord
    ) => {
      e.preventDefault?.();
      e.stopPropagation?.();
      const dk = p.dedupKey;
      const ctxItems: ContextMenuItem[] = [
        {
          id: "open",
          label: t("lightbox.openItem"),
          icon: <Maximize2 className="h-3.5 w-3.5" />,
          onSelect: () => handleOpenPhoto(p),
        },
      ];
      if (!p.isVideo) {
        ctxItems.push({
          id: "copy-image",
          label: t("photos.copyImage"),
          icon: <ImageIcon className="h-3.5 w-3.5" />,
          onSelect: () => {
            onToast?.(t("photos.copyingImage"));
            bridge
              .copyImageToClipboard(p.mediaKey)
              .then(() => onToast?.(t("photos.copiedImage")))
              .catch((err) => onToast?.(t("photos.copyImageFailed", { error: String(err) })));
          },
        });
      }
      ctxItems.push({
        id: "dl",
        label: t("photos.downloadOriginal"),
        icon: <Download className="h-3.5 w-3.5" />,
        onSelect: () => void handleDownloadSingle(p),
      });
      if (dk) {
        ctxItems.push(
          { id: "sep", separator: true },
          {
            id: "restore",
            label: t("trash.restoreSelected"),
            icon: <RotateCcw className="h-3.5 w-3.5" />,
            onSelect: () => {
              setSelected(new Set([dk]));
              setConfirmKind("restore");
            },
          },
          {
            id: "delete",
            label: t("trash.deleteSelected"),
            icon: <Trash2 className="h-3.5 w-3.5" />,
            danger: true,
            onSelect: () => {
              setSelected(new Set([dk]));
              setConfirmKind("delete");
            },
          }
        );
      }
      setMenu({
        x: e.clientX,
        y: e.clientY,
        header: p.filename || (p.timestampMs ? formatDate(p.timestampMs, lang) : t("trash.title")),
        items: ctxItems,
      });
    },
    [handleDownloadSingle, handleOpenPhoto, lang, onToast, t]
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="shrink-0 space-y-2.5 border-b border-zinc-800/80 bg-zinc-950/80 px-3 sm:px-5 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 sm:gap-2.5 min-w-0">
            <div className="flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-400">
              <Trash2 className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 sm:gap-2">
                <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
                  {t("trash.title")}
                </h2>
                <span className="rounded-md bg-zinc-900 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300 border border-zinc-800 tabular-nums shrink-0">
                  {items.length}
                  {nextPageId ? "+" : ""}
                </span>
              </div>
              <p className="hidden sm:block text-[11px] text-zinc-500 truncate">
                {t("trash.subtitle")}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={() => void loadPage(null, false)}
              disabled={loading || busy}
              title={t("common.refresh")}
              aria-label={t("common.refresh")}
              className="flex items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2 lg:px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer zq-press"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              <span className="hidden lg:inline">{t("common.refresh")}</span>
            </button>
            <button
              type="button"
              onClick={() => setConfirmKind("restore_all")}
              disabled={busy || loading || items.length === 0}
              title={t("trash.restoreAll")}
              aria-label={t("trash.restoreAll")}
              className="flex items-center justify-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2 md:px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50 cursor-pointer zq-press"
            >
              {busyAction === "restore_all" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" />
              )}
              <span className="hidden md:inline">{t("trash.restoreAll")}</span>
            </button>
            <button
              type="button"
              onClick={() => setConfirmKind("empty")}
              disabled={busy || loading || items.length === 0}
              title={t("trash.emptyTrash")}
              aria-label={t("trash.emptyTrash")}
              className="flex items-center justify-center gap-1.5 rounded-lg bg-rose-500 px-2 md:px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-400 disabled:opacity-50 cursor-pointer zq-press"
            >
              {busyAction === "empty" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              <span className="hidden md:inline">{t("trash.emptyTrash")}</span>
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => setFiltersExpanded((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
              filtersExpanded || filterMode !== "all" || search.trim()
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
            <span>{t("ui.searchAndFilters")}</span>
            {(filterMode !== "all" ? 1 : 0) + (search.trim() ? 1 : 0) > 0 && (
              <span className="rounded-full bg-emerald-500 px-1.5 text-[10px] font-bold text-zinc-950">
                {(filterMode !== "all" ? 1 : 0) + (search.trim() ? 1 : 0)}
              </span>
            )}
            {filtersExpanded ? (
              <ChevronUp className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              if (selectMode) {
                setSelectMode(false);
                setSelected(new Set());
              } else {
                setSelectMode(true);
              }
            }}
            className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition cursor-pointer ${
              selectMode || selected.size > 0
                ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
            }`}
            title={selectMode ? t("photos.exitSelectMode") : t("photos.selectMode")}
          >
            <CheckSquare className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">
              {selectMode ? t("photos.exitSelectMode") : t("photos.selectMode")}
            </span>
          </button>
        </div>

        <Collapsible open={filtersExpanded}>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: "all", label: t("locked.filterAll"), icon: ImageIcon },
                  { id: "photos", label: t("locked.filterPhotos"), icon: ImageIcon },
                  { id: "videos", label: t("locked.filterVideos"), icon: Film },
                ] as const
              ).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setFilterMode(id)}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition cursor-pointer ${
                    filterMode === id
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <Icon className="h-3 w-3 shrink-0" />
                  {label}
                </button>
              ))}
            </div>

            <div className="relative min-w-0 flex-1 sm:flex-initial">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("locked.searchPlaceholder")}
                className="w-full sm:w-52 rounded-lg border border-zinc-800 bg-zinc-900 py-1 pl-8 pr-2.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
              />
            </div>
          </div>
        </Collapsible>
      </div>

      {error && (
        <InlineErrorAlert
          message={error}
          source="page:trash"
          className="shrink-0 mx-3 sm:mx-5 mt-3"
          onDismiss={() => setError("")}
        />
      )}

      {selected.size > 0 && (
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-500/10 px-4 sm:px-5 py-2 text-xs zq-animate-toast">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={selectAll}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              <CheckSquare className="h-3 w-3" /> {t("reclaim.selectAll")}
            </button>
            <span className="font-medium text-emerald-200">
              {t("photos.selectedCount", { count: selected.size })}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={() => setConfirmKind("restore")}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-2.5 py-1 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
            >
              {busyAction === "restore" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" />
              )}
              {t("trash.restoreSelected")}
            </button>
            <button
              type="button"
              onClick={() => setConfirmKind("delete")}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer"
            >
              {busyAction === "delete" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              {t("trash.deleteSelected")}
            </button>
            <button
              type="button"
              onClick={() => {
                setSelected(new Set());
                setSelectMode(false);
              }}
              className="px-2 py-1 text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      <div
        ref={gridScrollRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain px-3 sm:px-5 pt-3 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:pb-6"
      >
        {(loading || !hasLoaded) && items.length === 0 ? (
          <div className="space-y-3">
            <div className="h-4 w-28 rounded zq-skeleton" />
            {[
              [1.5, 0.75, 1.33, 1.2],
              [0.8, 1.77, 1.0, 1.4],
              [1.25, 1.0, 0.75, 1.5],
            ].map((ratios, rIdx) => {
              const sum = ratios.reduce((a, b) => a + b, 0);
              return (
                <div
                  key={rIdx}
                  className="flex gap-1"
                  style={{ height: `${targetRowHeightFor(containerWidth)}px` }}
                >
                  {ratios.map((ratio, cIdx) => (
                    <div
                      key={cIdx}
                      className="h-full rounded-[4px] zq-skeleton"
                      style={{ flexGrow: ratio / sum }}
                    />
                  ))}
                </div>
              );
            })}
          </div>
        ) : filteredRecords.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2 text-center">
            <Trash2 className="h-8 w-8 text-zinc-600" />
            <div className="text-sm font-medium text-zinc-300">{t("trash.emptyTitle")}</div>
            <p className="text-xs text-zinc-500">{t("trash.emptyDesc")}</p>
          </div>
        ) : (
          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              position: "relative",
              width: "100%",
            }}
          >
            {virtualizer.getVirtualItems().map((vItem) => {
              const row = rows[vItem.index];
              if (!row) return null;
              return (
                <div
                  key={vItem.key}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: `${vItem.size}px`,
                    transform: `translateY(${vItem.start}px)`,
                  }}
                >
                  {row.type === "header" ? (
                    (() => {
                      const allDaySelected =
                        row.dayKeys.length > 0 && row.dayKeys.every((k) => selected.has(k));
                      return (
                        <div className="group/day flex h-full items-center gap-2 pt-3 pb-1 text-sm font-medium text-zinc-200">
                          <button
                            type="button"
                            onClick={() => toggleDaySelect(row.dayKeys)}
                            title={allDaySelected ? t("photos.deselectDay") : t("photos.selectDay")}
                            className={`flex h-5 w-5 items-center justify-center rounded-full border transition cursor-pointer ${
                              allDaySelected
                                ? "border-emerald-400 bg-emerald-400 text-zinc-950"
                                : "border-zinc-600 bg-transparent text-zinc-500 hover:border-zinc-300 hover:text-zinc-200"
                            }`}
                          >
                            <Check className="h-3 w-3" />
                          </button>
                          <span>{row.label}</span>
                          <span className="text-[11px] font-normal text-zinc-500">
                            ({row.dayKeys.length})
                          </span>
                        </div>
                      );
                    })()
                  ) : (
                    <div
                      className="flex"
                      style={{ gap: `${ROW_GAP}px`, height: `${row.height}px` }}
                    >
                      {row.tiles.map((tile) => {
                        const actionKey = tile.photo.dedupKey || tile.photo.mediaKey;
                        return (
                          <JustifiedMediaTile
                            key={tile.photo.mediaKey}
                            photo={tile.photo}
                            tileWidth={tile.width}
                            tileHeight={tile.height}
                            isSelected={selected.has(actionKey)}
                            selectMode={selectMode || selected.size > 0}
                            fallbackKind="trash"
                            dragKey={actionKey}
                            getCardDragProps={getCardDragProps}
                            shouldSuppressClick={shouldSuppressClick}
                            onOpen={handleOpenPhoto}
                            onToggleSelect={toggleSelect}
                            onContextMenu={openItemContextMenu}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="shrink-0 flex items-center justify-between border-t border-zinc-800/80 px-4 sm:px-5 py-1.5 text-[11px] text-zinc-500">
        <span>
          {t("trash.itemsCount", { count: filteredRecords.length })}
          {nextPageId ? "+" : ""}
        </span>
        {loadingMore && (
          <span className="flex items-center gap-1.5 text-zinc-400">
            <Loader2 className="h-3 w-3 animate-spin" /> {t("locked.autoLoadingMore")}
          </span>
        )}
      </div>

      {lightboxIdx !== null && filteredRecords[lightboxIdx] && (
        <Lightbox
          photos={filteredRecords}
          currentIndex={lightboxIdx}
          mode="trash"
          originRect={lightboxOrigin}
          getPreviewUrl={getPreviewUrl}
          onNavigate={setLightboxIdx}
          onClose={() => setLightboxIdx(null)}
          onChanged={() => {
            void loadPage(null, false);
            onChanged();
          }}
          onToast={onToast}
          onRestore={async (p) => {
            if (!p.dedupKey) return;
            try {
              const n = await bridge.restoreTrashItems([p.dedupKey]);
              onToast?.(t("trash.restoredToast", { count: n }));
              setLightboxIdx(null);
              await loadPage(null, false);
              onChanged();
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            }
          }}
          onDeletePermanent={async (p) => {
            if (!p.dedupKey) return;
            try {
              const n = await bridge.deleteTrashPermanently([p.dedupKey]);
              onToast?.(t("trash.deletedToast", { count: n }));
              setLightboxIdx(null);
              await loadPage(null, false);
              onChanged();
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            }
          }}
        />
      )}

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
      <CloudActionDock
        drag={activeDrag}
        actions={[
          {
            id: "restore",
            label: t("drag.restore"),
            icon: <RotateCcw className="h-4 w-4" />,
            tone: "emerald",
          },
          {
            id: "delete",
            label: t("drag.deletePerm"),
            icon: <Trash2 className="h-4 w-4" />,
            tone: "rose",
          },
        ]}
      />

      <ConfirmDialog
        open={confirmKind === "restore"}
        title={t("trash.confirmRestoreTitle", { count: selected.size })}
        description={t("trash.confirmRestoreDesc")}
        confirmLabel={t("trash.restoreSelected")}
        cancelLabel={t("common.no")}
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          setConfirmKind(null);
          void handleRestore();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "delete"}
        title={t("trash.confirmDeleteTitle", { count: selected.size })}
        description={t("trash.confirmDeleteDesc")}
        confirmLabel={t("trash.confirmDeleteBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          setConfirmKind(null);
          void handleDeleteSelected();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "restore_all"}
        title={t("trash.confirmRestoreAllTitle")}
        description={t("trash.confirmRestoreAllDesc")}
        confirmLabel={t("trash.restoreAll")}
        cancelLabel={t("common.no")}
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          setConfirmKind(null);
          void handleRestoreAll();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "empty"}
        title={t("trash.confirmEmptyTitle")}
        description={t("trash.confirmEmptyDesc")}
        confirmLabel={t("trash.confirmEmptyBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          setConfirmKind(null);
          void handleEmptyTrash();
        }}
      />
    </div>
  );
}
