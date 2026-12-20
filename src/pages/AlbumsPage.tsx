import { useEffect, useRef, useState, type MouseEvent } from "react";
import {
  Copy,
  ExternalLink,
  Folder,
  FolderOpen,
  MoreVertical,
  Plus,
  Search,
  Trash2,
  Users,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { useI18n } from "../lib/i18n";
import type { AlbumRecord } from "../lib/types";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";

interface AlbumsPageProps {
  activeAccountEmail?: string;
  refreshSignal: number;
  onOpenAlbum: (albumKey: string) => void;
  onToast?: (msg: string) => void;
}

function AlbumCard({
  album,
  onClick,
  onContextMenu,
}: {
  album: AlbumRecord;
  onClick: () => void;
  onContextMenu: (e: MouseEvent, album: AlbumRecord) => void;
}) {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      onContextMenu={(e) => onContextMenu(e, album)}
      className="group relative flex flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 text-left transition hover:border-zinc-600 cursor-pointer"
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
          <span className="absolute left-2 top-2 flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-[10px] font-medium text-white backdrop-blur">
            <Users className="h-2.5 w-2.5" /> {t("albums.shared")}
          </span>
        )}
        <button
          type="button"
          title={t("albums.options")}
          onClick={(e) => {
            e.stopPropagation();
            onContextMenu(e, album);
          }}
          className="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-black/65 text-white opacity-0 backdrop-blur transition hover:bg-black/85 group-hover:opacity-100 cursor-pointer"
        >
          <MoreVertical className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="p-3">
        <div className="truncate text-sm font-medium text-zinc-100">{album.title}</div>
        <div className="mt-0.5 text-[11px] text-zinc-500">
          {album.itemCount === 1
            ? t("albums.itemOne", { count: album.itemCount })
            : t("albums.itemMany", { count: album.itemCount })}
        </div>
      </div>
    </div>
  );
}

export function AlbumsPage({ activeAccountEmail = "", refreshSignal, onOpenAlbum, onToast }: AlbumsPageProps) {
  const { t } = useI18n();
  const [albums, setAlbums] = useState<AlbumRecord[]>([]);
  const [search, setSearch] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AlbumRecord | null>(null);
  const prevAccountRef = useRef(activeAccountEmail);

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
    if (prevAccountRef.current !== activeAccountEmail) {
      prevAccountRef.current = activeAccountEmail;
      setSearch("");
      setAlbums([]);
    }
    void load();
  }, [refreshSignal, activeAccountEmail]);

  const handleCreate = async () => {
    const trimmed = newTitle.trim();
    if (!trimmed) return;
    setCreating(true);
    try {
      await bridge.createAlbum(trimmed);
      setNewTitle("");
      onToast?.(t("albums.createdToast", { title: trimmed }));
      await load();
    } catch (e) {
      onToast?.(t("albums.createFailed", { error: String(e) }));
    } finally {
      setCreating(false);
    }
  };

  const openAlbumMenu = (e: MouseEvent, album: AlbumRecord) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = e.clientX || rect.right;
    const y = e.clientY || rect.bottom;
    setMenu({
      x,
      y,
      header: album.title,
      items: [
        {
          id: "open",
          label: t("albums.openAlbum"),
          icon: <FolderOpen className="h-3.5 w-3.5" />,
          onSelect: () => onOpenAlbum(album.albumKey),
        },
        {
          id: "copy-name",
          label: t("albums.copyName"),
          icon: <Copy className="h-3.5 w-3.5" />,
          onSelect: () => {
            void navigator.clipboard.writeText(album.title).catch(() => {});
            onToast?.(t("albums.copiedName"));
          },
        },
        {
          id: "open-web",
          label: t("albums.openWeb"),
          icon: <ExternalLink className="h-3.5 w-3.5" />,
          onSelect: () => {
            void bridge.openExternalUrl(
              `https://photos.google.com/album/${encodeURIComponent(album.albumKey)}`
            );
          },
        },
        { id: "sep-1", separator: true },
        {
          id: "delete",
          label: t("albums.deleteAlbum"),
          icon: <Trash2 className="h-3.5 w-3.5" />,
          danger: true,
          onSelect: () => setPendingDelete(album),
        },
      ],
    });
  };

  const filtered = albums.filter((a) =>
    a.title.toLowerCase().includes(search.trim().toLowerCase())
  );

  return (
    <div className="h-full overflow-auto p-4 sm:p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-zinc-100">{t("albums.title")}</h2>
          <p className="text-xs text-zinc-500">
            {t("albums.subtitle", { count: albums.length })}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("albums.searchPlaceholder")}
              className="w-44 rounded-lg border border-zinc-800 bg-zinc-900 py-1.5 pl-8 pr-2.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
            />
          </div>
          <input
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleCreate()}
            placeholder={t("albums.newNamePlaceholder")}
            className="w-40 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
          />
          <button
            onClick={handleCreate}
            disabled={creating || !newTitle.trim()}
            className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" /> {t("common.create")}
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
          <p className="text-sm text-zinc-400">{t("albums.emptyTitle")}</p>
          <p className="text-xs text-zinc-600">{t("albums.emptyDesc")}</p>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
          {filtered.map((alb) => (
            <AlbumCard
              key={alb.albumKey}
              album={alb}
              onClick={() => onOpenAlbum(alb.albumKey)}
              onContextMenu={openAlbumMenu}
            />
          ))}
        </div>
      )}

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("albums.confirmDeleteTitle", { title: pendingDelete?.title || "" })}
        description={t("albums.confirmDeleteDesc")}
        confirmLabel={t("albums.confirmDeleteBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setPendingDelete(null)}
        onConfirm={async () => {
          const alb = pendingDelete;
          setPendingDelete(null);
          if (!alb) return;
          try {
            await bridge.deleteAlbum(alb.albumKey);
            onToast?.(t("albums.deletedToast", { title: alb.title }));
            await load();
          } catch (e) {
            onToast?.(t("albums.deleteFailed", { error: String(e) }));
          }
        }}
      />
    </div>
  );
}
