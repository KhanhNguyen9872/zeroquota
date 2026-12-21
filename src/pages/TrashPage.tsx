import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Check,
  CheckSquare,
  Download,
  Film,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { formatBytes, formatDate, formatDuration } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { CloudMediaItem, PhotoRecord } from "../lib/types";
import { useCloudDrag } from "../lib/useCloudDrag";
import { CloudActionDock } from "../components/CloudActionDock";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from "../components/ContextMenu";
import { Lightbox, type LightboxOriginRect } from "../components/Lightbox";

function cloudItemToPhotoRecord(item: CloudMediaItem, accountEmail: string): PhotoRecord {
  const ts = item.timestamp ?? item.creationTimestamp ?? 0;
  return {
    accountEmail,
    mediaKey: item.mediaKey,
    dedupKey: item.dedupKey || "",
    filename: item.mediaKey,
    thumbUrl: item.thumb || "",
    resWidth: item.resWidth ?? 0,
    resHeight: item.resHeight ?? 0,
    timestampMs: ts,
    timezoneOffsetMs: item.timezoneOffset ?? 0,
    creationTimestampMs: item.creationTimestamp ?? ts,
    sizeBytes: 0,
    takesUpSpace: null,
    spaceTaken: 0,
    isOriginalQuality: null,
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
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(new Set());
  const [confirmKind, setConfirmKind] = useState<null | "empty" | "delete" | "restore">(null);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [lightboxOrigin, setLightboxOrigin] = useState<LightboxOriginRect | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const loadedKeyRef = useRef("");

  const photoRecords = useMemo(
    () => items.map((it) => cloudItemToPhotoRecord(it, activeAccountEmail)),
    [items, activeAccountEmail]
  );

  const handleDownloadSingle = async (item: CloudMediaItem) => {
    if (!isTauri()) {
      window.open(bridge.originalDownloadUrl(item.mediaKey), "_blank", "noopener,noreferrer");
      return;
    }
    const dest = await bridge.saveFile(item.mediaKey);
    if (!dest) return;
    try {
      const bytes = await bridge.downloadPhotoOriginal(item.mediaKey, dest);
      onToast?.(t("lightbox.downloadedTo", { size: formatBytes(bytes), dest }));
    } catch (e) {
      onToast?.(t("photos.downloadFailed", { error: String(e) }));
    }
  };

  const loadPage = useCallback(
    async (pageId?: string | null, append = false) => {
      if (!activeAccountEmail) return;
      setLoading(true);
      setError("");
      try {
        const res = await bridge.listTrashItems(pageId);
        setItems((prev) => (append ? [...prev, ...res.items] : res.items));
        setNextPageId(res.nextPageId || null);
        if (!append) {
          setSelected(new Set());
          setBrokenThumbs(new Set());
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [activeAccountEmail]
  );

  useEffect(() => {
    if (!isActive || !activeAccountEmail) return;
    const key = `${activeAccountEmail}::${refreshSignal}`;
    if (loadedKeyRef.current === key) return;
    loadedKeyRef.current = key;
    void loadPage(null, false);
  }, [isActive, activeAccountEmail, refreshSignal, loadPage]);

  const toggleSelect = (dedupKey: string | null) => {
    if (!dedupKey) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(dedupKey)) next.delete(dedupKey);
      else next.add(dedupKey);
      return next;
    });
  };

  const selectAll = () => {
    setSelected(new Set(items.map((i) => i.dedupKey).filter((k): k is string => Boolean(k))));
  };

  const handleRestore = async () => {
    const keys = Array.from(selected);
    if (keys.length === 0) return;
    setBusy(true);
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
      setBusy(false);
    }
  };

  const handleDeleteSelected = async () => {
    const keys = Array.from(selected);
    if (keys.length === 0) return;
    setBusy(true);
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
      setBusy(false);
    }
  };

  const handleEmptyTrash = async () => {
    setBusy(true);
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
      setBusy(false);
    }
  };

  useEffect(() => {
    onTrashCountChange?.(items.length, Boolean(nextPageId));
  }, [items.length, nextPageId, onTrashCountChange]);

  const { activeDrag, getCardDragProps, shouldSuppressClick } = useCloudDrag({
    enabled: items.length > 0 && !busy,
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
  const gridScrollRef = useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = useState(960);

  useEffect(() => {
    const el = gridScrollRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0) setGridWidth(el.clientWidth);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [items.length > 0]);

  const colCount =
    gridWidth >= 1280 ? 7 : gridWidth >= 1024 ? 6 : gridWidth >= 768 ? 4 : gridWidth >= 640 ? 3 : 2;
  const gapPx = 12;
  const tilePx = Math.max(96, Math.floor((gridWidth - gapPx * (colCount - 1)) / colCount));
  const rowCount = Math.ceil(items.length / colCount);
  const gridVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => gridScrollRef.current,
    estimateSize: () => tilePx + gapPx,
    overscan: 3,
  });

  useEffect(() => {
    gridVirtualizer.measure();
  }, [tilePx, colCount, gridVirtualizer]);

  return (
    <div
      ref={gridScrollRef}
      className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 sm:pb-8 space-y-4 sm:space-y-5"
    >
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-3.5 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-400">
              <Trash2 className="h-4 w-4 sm:h-5 sm:w-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-semibold text-zinc-100 truncate">{t("trash.title")}</h2>
              <p className="hidden sm:block mt-0.5 text-xs text-zinc-400">{t("trash.subtitle")}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <span className="rounded-lg bg-zinc-900 px-2 py-1 text-[11px] sm:text-xs font-medium text-zinc-300 border border-zinc-800 tabular-nums">
              {t("trash.itemsCount", { count: items.length })}
            </span>
            <button
              onClick={() => void loadPage(null, false)}
              disabled={loading || busy}
              title={t("common.refresh")}
              className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-2.5 sm:px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer zq-press"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">{t("common.refresh")}</span>
            </button>
            <button
              onClick={() => setConfirmKind("empty")}
              disabled={busy || loading || items.length === 0}
              className="flex items-center gap-1.5 rounded-xl bg-rose-500 px-3 sm:px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-400 disabled:opacity-50 cursor-pointer zq-press"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t("trash.emptyTrash")}
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {items.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950 px-3.5 py-2.5 text-xs">
          <div className="flex items-center gap-2">
            <button
              onClick={selectAll}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              <CheckSquare className="h-3.5 w-3.5" />
              {t("reclaim.selectAll")}
            </button>
            {selected.size > 0 && (
              <>
                <button
                  onClick={() => setSelected(new Set())}
                  className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                  {t("reclaim.clearSelection")}
                </button>
                <span className="font-medium text-emerald-300">
                  {t("photos.selectedCount", { count: selected.size })}
                </span>
              </>
            )}
          </div>
          {selected.size > 0 && (
            <div className="flex items-center gap-2">
              <button
                onClick={() => setConfirmKind("restore")}
                disabled={busy}
                className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t("trash.restoreSelected")}
              </button>
              <button
                onClick={() => setConfirmKind("delete")}
                disabled={busy}
                className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {t("trash.deleteSelected")}
              </button>
            </div>
          )}
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="flex items-center justify-center py-20">
          <Loader2 className="h-6 w-6 animate-spin text-emerald-400" />
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-950 py-20 text-center space-y-2">
          <Trash2 className="mx-auto h-8 w-8 text-zinc-600" />
          <div className="text-sm font-medium text-zinc-300">{t("trash.emptyTitle")}</div>
          <p className="text-xs text-zinc-500">{t("trash.emptyDesc")}</p>
        </div>
      ) : (
        <>
          <div
            style={{
              height: `${gridVirtualizer.getTotalSize()}px`,
              width: "100%",
              position: "relative",
            }}
          >
            {gridVirtualizer.getVirtualItems().map((vRow) => {
              const startIdx = vRow.index * colCount;
              const slice = items.slice(startIdx, startIdx + colCount);
              return (
                <div
                  key={vRow.index}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vRow.start}px)`,
                    display: "grid",
                    gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))`,
                    gap: `${gapPx}px`,
                  }}
                >
                  {slice.map((it, offset) => {
                    const idx = startIdx + offset;
                    const dk = it.dedupKey || "";
                    const checked = dk !== "" && selected.has(dk);
                    const isVideo = (it.duration ?? 0) > 0;
                    const thumbBroken = !it.thumb || brokenThumbs.has(it.mediaKey);
                    return (
                      <div
                        key={it.mediaKey}
                        role="button"
                        tabIndex={0}
                        {...(dk
                          ? getCardDragProps({
                              key: dk,
                              label: it.timestamp ? formatDate(it.timestamp, lang) : it.mediaKey,
                              thumbKey: it.mediaKey,
                              isVideo,
                            })
                          : {})}
                        onClick={(e) => {
                          if (shouldSuppressClick()) return;
                          if (e.shiftKey || e.ctrlKey || e.metaKey || selected.size > 0) {
                            toggleSelect(it.dedupKey);
                          } else {
                            const r = e.currentTarget.getBoundingClientRect();
                            setLightboxOrigin({ left: r.left, top: r.top, width: r.width, height: r.height });
                            setLightboxIdx(idx);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setLightboxIdx(idx);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          const ctxItems: ContextMenuItem[] = [
                            {
                              id: "open",
                              label: t("lightbox.openItem"),
                              icon: <Maximize2 className="h-3.5 w-3.5" />,
                              onSelect: () => setLightboxIdx(idx),
                            },
                          ];
                          if (!isVideo) {
                            ctxItems.push({
                              id: "copy-image",
                              label: t("photos.copyImage"),
                              icon: <ImageIcon className="h-3.5 w-3.5" />,
                              onSelect: () => {
                                onToast?.(t("photos.copyingImage"));
                                bridge
                                  .copyImageToClipboard(it.mediaKey)
                                  .then(() => onToast?.(t("photos.copiedImage")))
                                  .catch((err) => onToast?.(t("photos.copyImageFailed", { error: String(err) })));
                              },
                            });
                          }
                          ctxItems.push({
                            id: "dl",
                            label: t("photos.downloadOriginal"),
                            icon: <Download className="h-3.5 w-3.5" />,
                            onSelect: () => void handleDownloadSingle(it),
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
                            header: it.timestamp ? formatDate(it.timestamp, lang) : t("trash.title"),
                            items: ctxItems,
                          });
                        }}
                        className={`group relative aspect-square overflow-hidden rounded-xl border text-left transition cursor-pointer ${
                          checked
                            ? "border-emerald-400 ring-2 ring-emerald-400/40"
                            : "border-zinc-800 bg-zinc-900 hover:border-zinc-600"
                        }`}
                      >
                        {!thumbBroken ? (
                          <img
                            src={bridge.thumbProxyUrl(it.mediaKey, 280, 280, true)}
                            alt=""
                            loading="lazy"
                            onError={() =>
                              setBrokenThumbs((prev) => {
                                if (prev.has(it.mediaKey)) return prev;
                                const next = new Set(prev);
                                next.add(it.mediaKey);
                                return next;
                              })
                            }
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-zinc-900 text-zinc-500">
                            {isVideo ? <Film className="h-6 w-6 text-sky-400" /> : <ImageIcon className="h-6 w-6" />}
                          </div>
                        )}
                        <button
                          type="button"
                          aria-label={t("reclaim.selectAll")}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleSelect(it.dedupKey);
                          }}
                          className={`absolute left-2 top-2 flex h-5 w-5 items-center justify-center rounded-full border transition cursor-pointer ${
                            checked
                              ? "border-emerald-400 bg-emerald-500 text-zinc-950"
                              : "border-white/60 bg-black/40 text-transparent group-hover:text-white/60"
                          }`}
                        >
                          <Check className="h-3 w-3" />
                        </button>
                        {isVideo && (
                          <span className="absolute right-2 top-2 flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
                            <Film className="h-2.5 w-2.5" />
                            {formatDuration(it.duration ?? 0)}
                          </span>
                        )}
                        {it.timestamp && (
                          <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-2 pb-1.5 pt-4 text-[10px] text-zinc-200 truncate">
                            {formatDate(it.timestamp, lang)}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>

          {nextPageId && (
            <div className="flex justify-center pt-2">
              <button
                onClick={() => void loadPage(nextPageId, true)}
                disabled={loading}
                className="flex items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {t("reclaim.loadMore")}
              </button>
            </div>
          )}
        </>
      )}

      {lightboxIdx !== null && photoRecords[lightboxIdx] && (
        <Lightbox
          photos={photoRecords}
          currentIndex={lightboxIdx}
          mode="trash"
          originRect={lightboxOrigin}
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
        danger={false}
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          await handleRestore();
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
        onConfirm={async () => {
          setConfirmKind(null);
          await handleDeleteSelected();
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
        onConfirm={async () => {
          setConfirmKind(null);
          await handleEmptyTrash();
        }}
      />
    </div>
  );
}
