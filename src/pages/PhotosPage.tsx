import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Archive,
  Check,
  Film,
  FolderPlus,
  HardDrive,
  Heart,
  Image as ImageIcon,
  Loader2,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, formatDayHeading, formatDuration } from "../lib/format";
import type { AlbumRecord, PhotoFilter, PhotoRecord } from "../lib/types";
import { Lightbox } from "../components/Lightbox";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { AddToAlbumModal } from "../components/AddToAlbumModal";

const PhotoTile = memo(function PhotoTile({
  photo,
  isSelected,
  onOpen,
  onToggleSelect,
}: {
  photo: PhotoRecord;
  isSelected: boolean;
  onOpen: (p: PhotoRecord) => void;
  onToggleSelect: (mk: string, shiftKey: boolean) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);

  useEffect(() => {
    setLoaded(false);
    setErrored(false);
  }, [photo.mediaKey]);

  return (
    <div
      onClick={(e) => {
        if (e.shiftKey) {
          onToggleSelect(photo.mediaKey, true);
          return;
        }
        onOpen(photo);
      }}
      className={`group relative overflow-hidden rounded-xl border bg-zinc-900 cursor-pointer transition-all duration-150 ${
        isSelected
          ? "border-emerald-400 ring-2 ring-emerald-500/40"
          : "border-zinc-800 hover:border-zinc-600"
      }`}
    >
      {photo.thumbUrl && !errored ? (
        <>
          {!loaded && <div className="absolute inset-0 zq-skeleton" />}
          <img
            src={bridge.thumbProxyUrl(photo.mediaKey, 280, 280, true, false)}
            alt={photo.filename}
            loading="lazy"
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={() => setErrored(true)}
            className={`h-full w-full object-cover transition-all duration-200 group-hover:scale-[1.03] ${
              loaded ? "opacity-100" : "opacity-0"
            }`}
          />
        </>
      ) : (
        <div className="flex h-full flex-col items-center justify-center gap-1.5 text-zinc-600 p-2 text-center">
          <ImageIcon className="h-5 w-5 opacity-60" />
          <span className="max-w-full truncate text-[10px]">
            {photo.filename || "No preview"}
          </span>
        </div>
      )}

      <button
        onClick={(e) => {
          e.stopPropagation();
          onToggleSelect(photo.mediaKey, e.shiftKey);
        }}
        title="Select (Shift+Click for range)"
        className={`absolute left-2 top-2 flex h-5 w-5 items-center justify-center rounded-full border transition cursor-pointer ${
          isSelected
            ? "border-emerald-400 bg-emerald-400 text-zinc-950"
            : "border-white/60 bg-black/40 text-transparent opacity-0 group-hover:opacity-100"
        }`}
      >
        <Check className="h-3 w-3" />
      </button>

      <div className="absolute right-2 top-2 flex items-center gap-1">
        {photo.takesUpSpace && (
          <span
            title={`Consumes ${formatBytes(photo.spaceTaken || photo.sizeBytes)}`}
            className="flex items-center gap-1 rounded-md bg-amber-500/90 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-950"
          >
            <HardDrive className="h-2.5 w-2.5" />
            {formatBytes(photo.spaceTaken || photo.sizeBytes)}
          </span>
        )}
        {photo.isFavorite && (
          <span className="rounded-md bg-black/60 p-1 text-rose-400">
            <Heart className="h-3 w-3 fill-current" />
          </span>
        )}
      </div>

      {photo.isVideo && (
        <div className="absolute bottom-2 right-2 flex items-center gap-1 rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
          <Film className="h-2.5 w-2.5" />
          {formatDuration(photo.durationMs)}
        </div>
      )}
    </div>
  );
});

interface PhotosPageProps {
  refreshSignal: number;
  initialAlbumKey?: string;
  onChanged: () => void;
  onToast?: (msg: string) => void;
}

const PAGE_SIZE = 300;

const MODES: Array<{ id: NonNullable<PhotoFilter["mode"]>; label: string }> = [
  { id: "all", label: "All" },
  { id: "space_consuming", label: "Space-Consuming" },
  { id: "free", label: "Zero Quota" },
  { id: "videos", label: "Videos" },
  { id: "favorites", label: "Favorites" },
  { id: "archived", label: "Archived" },
  { id: "missing_exif", label: "Missing EXIF" },
];

function computeCols(width: number): number {
  if (width >= 1500) return 7;
  if (width >= 1220) return 6;
  if (width >= 940) return 5;
  if (width >= 680) return 4;
  if (width >= 440) return 3;
  return 2;
}

export function PhotosPage({
  refreshSignal,
  initialAlbumKey,
  onChanged,
  onToast,
}: PhotosPageProps) {
  const [mode, setMode] = useState<NonNullable<PhotoFilter["mode"]>>("all");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [minMb, setMinMb] = useState("");
  const [albumKey, setAlbumKey] = useState(initialAlbumKey || "");
  const [albums, setAlbums] = useState<AlbumRecord[]>([]);
  const [items, setItems] = useState<PhotoRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [lastSelectedKey, setLastSelectedKey] = useState<string | null>(null);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [albumModalOpen, setAlbumModalOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cols, setCols] = useState(5);
  const [tileSize, setTileSize] = useState(192);
  const [confirmAction, setConfirmAction] = useState<null | "trash" | "reclaim">(null);

  useEffect(() => {
    if (initialAlbumKey !== undefined) {
      setAlbumKey(initialAlbumKey);
    }
  }, [initialAlbumKey]);

  useEffect(() => {
    if (lightboxIndex !== null && lightboxIndex >= items.length) {
      setLightboxIndex(items.length > 0 ? items.length - 1 : null);
    }
  }, [items.length, lightboxIndex]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && lightboxIndex === null && !albumModalOpen && !confirmAction && selected.size > 0) {
        setSelected(new Set());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxIndex, albumModalOpen, confirmAction, selected.size]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  const parentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const update = () => {
      const w = Math.max(240, el.clientWidth - 40);
      const c = computeCols(w);
      setCols(c);
      const gap = 10;
      setTileSize(Math.max(120, Math.floor((w - gap * (c - 1)) / c)));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const loadPage = useCallback(
    async (offset: number, append: boolean) => {
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        const res = await bridge.queryPhotos({
          mode,
          search: debouncedSearch || undefined,
          albumKey: albumKey || undefined,
          minSizeBytes: minMb ? Math.floor(Number(minMb) * 1024 * 1024) : undefined,
          offset,
          limit: PAGE_SIZE,
        });
        setTotal(res.total);
        if (append) {
          setItems((prev) => {
            const seen = new Set(prev.map((x) => x.mediaKey));
            const next = [...prev];
            for (const it of res.items) {
              if (!seen.has(it.mediaKey)) next.push(it);
            }
            return next;
          });
        } else {
          setItems(res.items);
        }
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [mode, debouncedSearch, albumKey, minMb]
  );

  const loadInitial = useCallback(async () => {
    const [, albs] = await Promise.all([
      loadPage(0, false),
      bridge.listAlbums().catch(() => [] as AlbumRecord[]),
    ]);
    setAlbums(albs);
  }, [loadPage]);

  useEffect(() => {
    loadInitial();
  }, [mode, albumKey, debouncedSearch, refreshSignal]);

  const rows = useMemo(() => {
    const grouped: Array<{ type: "header"; label: string } | { type: "row"; items: PhotoRecord[] }> = [];
    let currentDay = "";
    let buf: PhotoRecord[] = [];
    const flush = () => {
      if (buf.length > 0) {
        grouped.push({ type: "row", items: buf });
        buf = [];
      }
    };
    for (const p of items) {
      const day = formatDayHeading(p.timestampMs);
      if (day !== currentDay) {
        flush();
        currentDay = day;
        grouped.push({ type: "header", label: day });
      }
      buf.push(p);
      if (buf.length === cols) flush();
    }
    flush();
    return grouped;
  }, [items, cols]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (idx) => (rows[idx]?.type === "header" ? 36 : tileSize + 10),
    overscan: 2,
  });

  useEffect(() => {
    virtualizer.measure();
  }, [tileSize, cols]);

  // Infinite scroll trigger when reaching near bottom
  const handleScroll = () => {
    const el = parentRef.current;
    if (!el || loading || loadingMore) return;
    if (items.length >= total) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 600) {
      loadPage(items.length, true);
    }
  };

  const toggleSelect = useCallback(
    (mk: string, shiftKey: boolean) => {
      setSelected((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastSelectedKey) {
          const a = items.findIndex((x) => x.mediaKey === lastSelectedKey);
          const b = items.findIndex((x) => x.mediaKey === mk);
          if (a !== -1 && b !== -1) {
            const [lo, hi] = a <= b ? [a, b] : [b, a];
            for (let i = lo; i <= hi; i++) {
              next.add(items[i].mediaKey);
            }
            return next;
          }
        }
        if (next.has(mk)) next.delete(mk);
        else next.add(mk);
        return next;
      });
      setLastSelectedKey(mk);
    },
    [items, lastSelectedKey]
  );

  const handleOpenPhoto = useCallback(
    (p: PhotoRecord) => {
      const idx = items.findIndex((x) => x.mediaKey === p.mediaKey);
      if (idx !== -1) setLightboxIndex(idx);
    },
    [items]
  );

  const selectedItems = useMemo(
    () => items.filter((i) => selected.has(i.mediaKey)),
    [items, selected]
  );
  const allSelectedFav = selectedItems.length > 0 && selectedItems.every((i) => i.isFavorite);
  const allSelectedArchived = selectedItems.length > 0 && selectedItems.every((i) => i.isArchived);

  const handleBatchFavorite = async () => {
    const dks = selectedItems.map((t) => t.dedupKey).filter(Boolean);
    const mks = selectedItems.map((t) => t.mediaKey);
    if (dks.length === 0) return;
    setBatchBusy(true);
    try {
      const targetFav = !allSelectedFav;
      await bridge.setPhotoFavorite(dks, mks, targetFav);
      onToast?.(targetFav ? `Favorited ${mks.length} item(s)` : `Unfavorited ${mks.length} item(s)`);
      setSelected(new Set());
      loadPage(0, false);
      onChanged();
    } catch (e) {
      onToast?.(`Favorite failed: ${String(e)}`);
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchArchive = async () => {
    const dks = selectedItems.map((t) => t.dedupKey).filter(Boolean);
    const mks = selectedItems.map((t) => t.mediaKey);
    if (dks.length === 0) return;
    setBatchBusy(true);
    try {
      const targetArchived = !allSelectedArchived;
      await bridge.setPhotoArchive(dks, mks, targetArchived);
      onToast?.(targetArchived ? `Archived ${mks.length} item(s)` : `Unarchived ${mks.length} item(s)`);
      setSelected(new Set());
      loadPage(0, false);
      onChanged();
    } catch (e) {
      onToast?.(`Archive failed: ${String(e)}`);
    } finally {
      setBatchBusy(false);
    }
  };

  const handleTrashSelected = async () => {
    const targets = items.filter((i) => selected.has(i.mediaKey));
    const dks = targets.map((t) => t.dedupKey).filter(Boolean);
    const mks = targets.map((t) => t.mediaKey);
    if (dks.length === 0) return;
    await bridge.trashPhotos(dks, mks);
    onToast?.(`Moved ${mks.length} item(s) to Trash`);
    setSelected(new Set());
    loadPage(0, false);
    onChanged();
  };

  const handleReclaimSelected = async () => {
    const mks = Array.from(selected);
    await bridge.startReclaim(mks.length > 0 ? mks : undefined);
    onToast?.(`Queued ${mks.length} item(s) for reclaim`);
    setSelected(new Set());
    onChanged();
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 bg-zinc-950/60 px-3 sm:px-5 py-2.5 sm:py-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {MODES.map((m) => (
            <button
              key={m.id}
              onClick={() => setMode(m.id)}
              className={`rounded-lg px-2.5 py-1 text-[11px] sm:text-xs font-medium transition cursor-pointer ${
                mode === m.id
                  ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                  : "bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-zinc-200"
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <select
            value={albumKey}
            onChange={(e) => setAlbumKey(e.target.value)}
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none max-w-[160px]"
          >
            <option value="">All Albums</option>
            {albums.map((a) => (
              <option key={a.albumKey} value={a.albumKey}>
                {a.title} ({a.itemCount})
              </option>
            ))}
          </select>

          <input
            value={minMb}
            onChange={(e) => setMinMb(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && loadPage(0, false)}
            placeholder="Min MB"
            className="w-20 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
          />

          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && loadPage(0, false)}
              placeholder="Search filename..."
              className="w-36 sm:w-44 rounded-lg border border-zinc-800 bg-zinc-900 py-1.5 pl-8 pr-2.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
            />
          </div>
        </div>
      </div>

      {selected.size > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-500/10 px-4 sm:px-5 py-2 text-xs">
          <span className="font-medium text-emerald-200">{selected.size} items selected</span>
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            <button
              disabled={batchBusy}
              onClick={handleBatchFavorite}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              <Heart className={`h-3.5 w-3.5 ${allSelectedFav ? "fill-rose-400 text-rose-400" : ""}`} />
              {allSelectedFav ? "Unfavorite" : "Favorite"}
            </button>
            <button
              disabled={batchBusy}
              onClick={handleBatchArchive}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              <Archive className="h-3.5 w-3.5" />
              {allSelectedArchived ? "Unarchive" : "Archive"}
            </button>
            <button
              disabled={batchBusy}
              onClick={() => setAlbumModalOpen(true)}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              <FolderPlus className="h-3.5 w-3.5" /> Album
            </button>
            <button
              disabled={batchBusy}
              onClick={() => setConfirmAction("reclaim")}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-2.5 py-1 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" /> Reclaim Storage
            </button>
            <button
              disabled={batchBusy}
              onClick={() => setConfirmAction("trash")}
              className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" /> Move to Trash
            </button>
            <button
              onClick={() => setSelected(new Set())}
              className="px-2 py-1 text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      <div
        ref={parentRef}
        onScroll={handleScroll}
        className="flex-1 overflow-auto px-3 sm:px-5 py-3"
      >
        {loading && items.length === 0 ? (
          <div className="space-y-3">
            <div className="h-4 w-32 rounded zq-skeleton" />
            <div
              className="grid gap-2.5"
              style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
            >
              {Array.from({ length: cols * 4 }).map((_, i) => (
                <div
                  key={i}
                  className="rounded-xl border border-zinc-800/70 zq-skeleton"
                  style={{ height: `${tileSize}px` }}
                />
              ))}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2 text-center">
            <p className="text-sm font-medium text-zinc-300">No photos cached for this filter</p>
            <p className="text-xs text-zinc-500">
              Connect a Google account and click <strong>Sync Library</strong> in the top bar.
            </p>
          </div>
        ) : (
          <div
            style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative", width: "100%" }}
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
                    <div className="flex h-full items-end pb-1.5 text-xs font-semibold tracking-wide text-zinc-400">
                      {row.label}
                    </div>
                  ) : (
                    <div
                      className="grid gap-2.5"
                      style={{
                        gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                        height: `${tileSize}px`,
                      }}
                    >
                      {row.items.map((p) => (
                        <PhotoTile
                          key={p.mediaKey}
                          photo={p}
                          isSelected={selected.has(p.mediaKey)}
                          onOpen={handleOpenPhoto}
                          onToggleSelect={toggleSelect}
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-zinc-800/80 px-4 sm:px-5 py-1.5 text-[11px] text-zinc-500">
        <span>
          Loaded {items.length} of {total} cached items
        </span>
        {loadingMore ? (
          <span className="flex items-center gap-1.5 text-zinc-400">
            <Loader2 className="h-3 w-3 animate-spin" /> Loading more...
          </span>
        ) : items.length < total ? (
          <button
            onClick={() => loadPage(items.length, true)}
            className="text-emerald-400 hover:text-emerald-300 cursor-pointer"
          >
            Load next {Math.min(PAGE_SIZE, total - items.length)}
          </button>
        ) : null}
      </div>

      {lightboxIndex !== null && items[lightboxIndex] && (
        <Lightbox
          photos={items}
          currentIndex={lightboxIndex}
          onNavigate={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onTrash={async (p) => {
            if (!p.dedupKey) return;
            await bridge.trashPhotos([p.dedupKey], [p.mediaKey]);
            onToast?.("Moved item to Trash");
            setLightboxIndex(null);
            loadPage(0, false);
            onChanged();
          }}
          onReclaim={async (p) => {
            await bridge.startReclaim([p.mediaKey]);
            onToast?.("Queued item for reclaim");
            setLightboxIndex(null);
            onChanged();
          }}
          onChanged={() => {
            loadPage(0, false);
            onChanged();
          }}
          onToast={onToast}
        />
      )}

      <AddToAlbumModal
        open={albumModalOpen}
        mediaKeys={Array.from(selected)}
        onClose={() => setAlbumModalOpen(false)}
        onAdded={(albumName) => {
          onToast?.(`Added ${selected.size} item(s) to "${albumName}"`);
          setSelected(new Set());
          loadInitial();
          onChanged();
        }}
      />

      <ConfirmDialog
        open={confirmAction === "trash"}
        title={`Move ${selected.size} item(s) to Trash?`}
        description="Selected photos/videos will be moved to Google Photos Trash. You can still restore them from Trash within 60 days unless emptied."
        confirmLabel="Yes, Move to Trash"
        cancelLabel="No"
        danger
        onCancel={() => setConfirmAction(null)}
        onConfirm={async () => {
          setConfirmAction(null);
          await handleTrashSelected();
        }}
      />

      <ConfirmDialog
        open={confirmAction === "reclaim"}
        title={`Reclaim ${selected.size} item(s)?`}
        description="ZeroQuota will download originals locally, fix dates, move cloud originals to Trash, and re-upload them as zero-quota while restoring metadata."
        confirmLabel="Yes, Start Reclaim"
        cancelLabel="No"
        danger={false}
        onCancel={() => setConfirmAction(null)}
        onConfirm={async () => {
          setConfirmAction(null);
          await handleReclaimSelected();
        }}
      />
    </div>
  );
}
