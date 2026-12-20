import { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Check,
  Film,
  HardDrive,
  Heart,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, formatDayHeading, formatDuration, sizedThumbUrl } from "../lib/format";
import type { AlbumRecord, PhotoFilter, PhotoRecord } from "../lib/types";
import { Lightbox } from "../components/Lightbox";

interface PhotosPageProps {
  refreshSignal: number;
  onChanged: () => void;
}

const MODES: Array<{ id: NonNullable<PhotoFilter["mode"]>; label: string }> = [
  { id: "all", label: "All" },
  { id: "space_consuming", label: "Space-Consuming" },
  { id: "free", label: "Free / Unlimited" },
  { id: "videos", label: "Videos" },
  { id: "favorites", label: "Favorites" },
  { id: "archived", label: "Archived" },
  { id: "missing_exif", label: "Missing EXIF" },
];

export function PhotosPage({ refreshSignal, onChanged }: PhotosPageProps) {
  const [mode, setMode] = useState<NonNullable<PhotoFilter["mode"]>>("all");
  const [search, setSearch] = useState("");
  const [minMb, setMinMb] = useState("");
  const [albumKey, setAlbumKey] = useState("");
  const [albums, setAlbums] = useState<AlbumRecord[]>([]);
  const [items, setItems] = useState<PhotoRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [lightbox, setLightbox] = useState<PhotoRecord | null>(null);
  const [loading, setLoading] = useState(false);

  const parentRef = useRef<HTMLDivElement>(null);
  const cols = 5;

  const load = async () => {
    setLoading(true);
    try {
      const [res, albs] = await Promise.all([
        bridge.queryPhotos({
          mode,
          search: search || undefined,
          albumKey: albumKey || undefined,
          minSizeBytes: minMb ? Math.floor(Number(minMb) * 1024 * 1024) : undefined,
          limit: 1000,
        }),
        bridge.listAlbums(),
      ]);
      setItems(res.items);
      setTotal(res.total);
      setAlbums(albs);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [mode, albumKey, refreshSignal]);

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
  }, [items]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (idx) => (rows[idx]?.type === "header" ? 38 : 208),
    overscan: 6,
  });

  const toggleSelect = (mk: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(mk)) next.delete(mk);
      else next.add(mk);
      return next;
    });
  };

  const handleTrashSelected = async () => {
    const targets = items.filter((i) => selected.has(i.mediaKey));
    const dks = targets.map((t) => t.dedupKey).filter(Boolean);
    const mks = targets.map((t) => t.mediaKey);
    if (dks.length === 0) return;
    await bridge.trashPhotos(dks, mks);
    setSelected(new Set());
    load();
    onChanged();
  };

  const handleReclaimSelected = async () => {
    const mks = Array.from(selected);
    await bridge.startReclaim(mks.length > 0 ? mks : undefined);
    setSelected(new Set());
    onChanged();
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 bg-zinc-950/60 px-5 py-3">
        {MODES.map((m) => (
          <button
            key={m.id}
            onClick={() => setMode(m.id)}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
              mode === m.id
                ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                : "bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-zinc-200"
            }`}
          >
            {m.label}
          </button>
        ))}

        <div className="ml-auto flex items-center gap-2">
          <select
            value={albumKey}
            onChange={(e) => setAlbumKey(e.target.value)}
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 outline-none"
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
            onKeyDown={(e) => e.key === "Enter" && load()}
            placeholder="Min MB"
            className="w-20 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
          />

          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && load()}
              placeholder="Search filename..."
              className="w-44 rounded-lg border border-zinc-800 bg-zinc-900 py-1.5 pl-8 pr-2.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
            />
          </div>
        </div>
      </div>

      {selected.size > 0 && (
        <div className="flex items-center justify-between border-b border-emerald-500/30 bg-emerald-500/10 px-5 py-2 text-xs">
          <span className="font-medium text-emerald-200">{selected.size} items selected</span>
          <div className="flex items-center gap-2">
            <button
              onClick={handleReclaimSelected}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-2.5 py-1 font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" /> Reclaim to Unlimited
            </button>
            <button
              onClick={handleTrashSelected}
              className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 font-medium text-rose-200 hover:bg-rose-500/25 cursor-pointer"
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

      <div ref={parentRef} className="flex-1 overflow-auto px-5 py-3">
        {loading && items.length === 0 ? (
          <div className="flex h-64 items-center justify-center text-sm text-zinc-500">
            Loading library cache...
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
                    <div className="grid h-[196px] grid-cols-5 gap-2.5">
                      {row.items.map((p) => {
                        const isSel = selected.has(p.mediaKey);
                        return (
                          <div
                            key={p.mediaKey}
                            onClick={() => setLightbox(p)}
                            className={`group relative overflow-hidden rounded-xl border bg-zinc-900 cursor-pointer transition ${
                              isSel ? "border-emerald-400 ring-2 ring-emerald-500/40" : "border-zinc-800 hover:border-zinc-600"
                            }`}
                          >
                            {p.thumbUrl ? (
                              <img
                                src={sizedThumbUrl(p.thumbUrl, 360, 360)}
                                alt={p.filename}
                                loading="lazy"
                                className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                              />
                            ) : (
                              <div className="flex h-full items-center justify-center text-[11px] text-zinc-600">
                                {p.filename || "No preview"}
                              </div>
                            )}

                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleSelect(p.mediaKey);
                              }}
                              className={`absolute left-2 top-2 flex h-5 w-5 items-center justify-center rounded-full border transition cursor-pointer ${
                                isSel
                                  ? "border-emerald-400 bg-emerald-400 text-zinc-950"
                                  : "border-white/60 bg-black/40 text-transparent opacity-0 group-hover:opacity-100"
                              }`}
                            >
                              <Check className="h-3 w-3" />
                            </button>

                            <div className="absolute right-2 top-2 flex items-center gap-1">
                              {p.takesUpSpace && (
                                <span
                                  title={`Consumes ${formatBytes(p.spaceTaken || p.sizeBytes)}`}
                                  className="flex items-center gap-1 rounded-md bg-amber-500/90 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-950"
                                >
                                  <HardDrive className="h-2.5 w-2.5" />
                                  {formatBytes(p.spaceTaken || p.sizeBytes)}
                                </span>
                              )}
                              {p.isFavorite && (
                                <span className="rounded-md bg-black/60 p-1 text-rose-400">
                                  <Heart className="h-3 w-3 fill-current" />
                                </span>
                              )}
                            </div>

                            {p.isVideo && (
                              <div className="absolute bottom-2 right-2 flex items-center gap-1 rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
                                <Film className="h-2.5 w-2.5" />
                                {formatDuration(p.durationMs)}
                              </div>
                            )}
                          </div>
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

      <div className="border-t border-zinc-800/80 px-5 py-1.5 text-[11px] text-zinc-500">
        Showing {items.length} of {total} cached items
      </div>

      {lightbox && (
        <Lightbox
          photo={lightbox}
          onClose={() => setLightbox(null)}
          onTrash={async (p) => {
            if (!p.dedupKey) return;
            await bridge.trashPhotos([p.dedupKey], [p.mediaKey]);
            setLightbox(null);
            load();
            onChanged();
          }}
          onReclaim={async (p) => {
            await bridge.startReclaim([p.mediaKey]);
            setLightbox(null);
            onChanged();
          }}
        />
      )}
    </div>
  );
}
