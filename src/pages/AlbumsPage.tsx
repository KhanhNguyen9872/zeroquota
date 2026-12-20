import { useEffect, useState } from "react";
import { Folder, Plus, Search, Users } from "lucide-react";
import { bridge } from "../lib/bridge";
import type { AlbumRecord } from "../lib/types";

interface AlbumsPageProps {
  refreshSignal: number;
  onOpenAlbum: (albumKey: string) => void;
  onToast?: (msg: string) => void;
}

function AlbumCard({
  album,
  onClick,
}: {
  album: AlbumRecord;
  onClick: () => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);

  return (
    <button
      onClick={onClick}
      className="group flex flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 text-left transition hover:border-zinc-600 cursor-pointer"
    >
      <div className="relative aspect-square w-full overflow-hidden bg-zinc-900">
        {album.thumbUrl && !errored ? (
          <>
            {!loaded && <div className="absolute inset-0 zq-skeleton" />}
            <img
              src={bridge.thumbProxyUrl(album.albumKey, 360, 360, true, false)}
              alt={album.title}
              loading="lazy"
              decoding="async"
              onLoad={() => setLoaded(true)}
              onError={() => setErrored(true)}
              className={`h-full w-full object-cover transition duration-300 group-hover:scale-[1.04] ${
                loaded ? "opacity-100" : "opacity-0"
              }`}
            />
          </>
        ) : (
          <div className="flex h-full items-center justify-center text-zinc-700">
            <Folder className="h-10 w-10" />
          </div>
        )}
        {album.isShared && (
          <span className="absolute right-2 top-2 flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-[10px] font-medium text-sky-300 backdrop-blur">
            <Users className="h-2.5 w-2.5" /> Shared
          </span>
        )}
      </div>
      <div className="p-3">
        <div className="truncate text-sm font-medium text-zinc-100">{album.title}</div>
        <div className="mt-0.5 text-[11px] text-zinc-500">
          {album.itemCount} {album.itemCount === 1 ? "item" : "items"}
        </div>
      </div>
    </button>
  );
}

export function AlbumsPage({ refreshSignal, onOpenAlbum, onToast }: AlbumsPageProps) {
  const [albums, setAlbums] = useState<AlbumRecord[]>([]);
  const [search, setSearch] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const list = await bridge.listAlbums();
      setAlbums(list);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const handleCreate = async () => {
    const trimmed = newTitle.trim();
    if (!trimmed) return;
    setCreating(true);
    try {
      await bridge.createAlbum(trimmed);
      setNewTitle("");
      onToast?.(`Created album "${trimmed}"`);
      await load();
    } catch (e) {
      onToast?.(`Failed creating album: ${String(e)}`);
    } finally {
      setCreating(false);
    }
  };

  const filtered = albums.filter((a) =>
    a.title.toLowerCase().includes(search.trim().toLowerCase())
  );

  return (
    <div className="h-full overflow-auto p-4 sm:p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-zinc-100">Albums</h2>
          <p className="text-xs text-zinc-500">{albums.length} cached albums</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search albums..."
              className="w-44 rounded-lg border border-zinc-800 bg-zinc-900 py-1.5 pl-8 pr-2.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
            />
          </div>
          <input
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleCreate()}
            placeholder="New album name"
            className="w-40 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
          />
          <button
            onClick={handleCreate}
            disabled={creating || !newTitle.trim()}
            className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" /> Create
          </button>
        </div>
      </div>

      {loading && albums.length === 0 ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="space-y-2">
              <div className="aspect-square rounded-2xl border border-zinc-800/70 zq-skeleton" />
              <div className="h-3.5 w-2/3 rounded zq-skeleton" />
            </div>
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex h-64 flex-col items-center justify-center gap-2 text-center">
          <Folder className="h-8 w-8 text-zinc-700" />
          <p className="text-sm text-zinc-400">No albums found</p>
          <p className="text-xs text-zinc-600">Sync your library or create a new album above.</p>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
          {filtered.map((alb) => (
            <AlbumCard
              key={alb.albumKey}
              album={alb}
              onClick={() => onOpenAlbum(alb.albumKey)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
