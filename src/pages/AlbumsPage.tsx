import { useEffect, useRef, useState, type DragEvent, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Folder,
  FolderOpen,
  MoreVertical,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
  Upload,
  Users,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { useI18n } from "../lib/i18n";
import type { AlbumRecord } from "../lib/types";
import { isDesktopViewport } from "../lib/viewport";
import { Collapsible } from "../components/Collapsible";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";

interface AlbumsPageProps {
  activeAccountEmail?: string;
  refreshSignal: number;
  onOpenAlbum: (albumKey: string) => void;
  onUploadFilesToAlbum?: (files: File[], albumTitle: string) => void;
  onToast?: (msg: string) => void;
}

function isFileDragEvent(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types || []).includes("Files");
}

function AlbumCard({
  album,
  onClick,
  onContextMenu,
  onHoldMenu,
  onDropFiles,
}: {
  album: AlbumRecord;
  onClick: () => void;
  onContextMenu: (e: MouseEvent, album: AlbumRecord) => void;
  onHoldMenu: (x: number, y: number, album: AlbumRecord) => void;
  onDropFiles?: (files: File[], album: AlbumRecord) => void;
}) {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);
  const [fileOver, setFileOver] = useState(false);
  const dragDepthRef = useRef(0);
  const holdTimerRef = useRef<number | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickRef = useRef(0);

  const clearHold = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    startPosRef.current = null;
  };

  useEffect(() => clearHold, []);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse") return;
    if ((e.target as HTMLElement | null)?.closest("button")) return;
    clearHold();
    const x = e.clientX;
    const y = e.clientY;
    startPosRef.current = { x, y };
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      startPosRef.current = null;
      suppressClickRef.current = Date.now() + 500;
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        try {
          navigator.vibrate(14);
        } catch {
          // ignore
        }
      }
      onHoldMenu(x, y, album);
    }, 380);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = startPosRef.current;
    if (!start) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) {
      clearHold();
    }
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !isFileDragEvent(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setFileOver(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !isFileDragEvent(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    if (!fileOver) setFileOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !isFileDragEvent(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setFileOver(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !isFileDragEvent(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setFileOver(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length > 0) {
      onDropFiles(files, album);
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => {
        if (Date.now() < suppressClickRef.current) return;
        onClick();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={clearHold}
      onPointerCancel={clearHold}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onContextMenu={(e) => onContextMenu(e, album)}
      className={`group zq-card-lift relative flex flex-col overflow-hidden rounded-2xl border bg-zinc-950 text-left transition cursor-pointer ${
        fileOver
          ? "border-emerald-400 ring-2 ring-emerald-400/60 shadow-[0_0_24px_rgba(16,185,129,0.35)] zq-drop-pulse"
          : "border-zinc-800 hover:border-zinc-600"
      }`}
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
        {fileOver && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-emerald-950/75 p-3 text-center backdrop-blur-[2px] zq-animate-fade">
            <Upload className="h-6 w-6 text-emerald-300" />
            <span className="text-[11px] font-semibold text-emerald-100 leading-tight">
              {t("drag.dropIntoAlbum", { title: album.title })}
            </span>
          </div>
        )}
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

export function AlbumsPage({
  activeAccountEmail = "",
  refreshSignal,
  onOpenAlbum,
  onUploadFilesToAlbum,
  onToast,
}: AlbumsPageProps) {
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

  const openAlbumMenuAt = (x: number, y: number, album: AlbumRecord) => {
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
            void copyTextToClipboard(album.title);
            onToast?.(t("albums.copiedName"));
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

  const openAlbumMenu = (e: MouseEvent, album: AlbumRecord) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = e.clientX || rect.right;
    const y = e.clientY || rect.bottom;
    openAlbumMenuAt(x, y, album);
  };

  const filtered = albums.filter((a) =>
    a.title.toLowerCase().includes(search.trim().toLowerCase())
  );
  const [controlsExpanded, setControlsExpanded] = useState(() => isDesktopViewport());

  return (
    <div className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 sm:pb-8 space-y-4 sm:space-y-5">
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-base font-semibold text-zinc-100">
              <Folder className="h-4 w-4 text-emerald-400 shrink-0" />
              <span className="truncate">{t("albums.title")}</span>
            </h2>
            <p className="text-xs text-zinc-500">
              {t("albums.subtitle", { count: albums.length })}
            </p>
          </div>

          <button
            type="button"
            onClick={() => setControlsExpanded((v) => !v)}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition cursor-pointer ${
              controlsExpanded || search.trim()
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
            <span>{t("ui.searchAndCreate")}</span>
            {controlsExpanded ? (
              <ChevronUp className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            )}
          </button>
        </div>

        <Collapsible open={controlsExpanded}>
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <div className="relative min-w-0 w-full sm:w-auto sm:flex-initial">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("albums.searchPlaceholder")}
                className="w-full sm:w-44 rounded-lg border border-zinc-800 bg-zinc-900 py-1.5 pl-8 pr-2.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
              />
            </div>
            <input
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleCreate()}
              placeholder={t("albums.newNamePlaceholder")}
              className="min-w-0 w-full sm:w-40 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
            />
            <button
              onClick={handleCreate}
              disabled={creating || !newTitle.trim()}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" /> {t("common.create")}
            </button>
          </div>
        </Collapsible>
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
              onHoldMenu={openAlbumMenuAt}
              onDropFiles={
                onUploadFilesToAlbum
                  ? (files, targetAlbum) => onUploadFilesToAlbum(files, targetAlbum.title)
                  : undefined
              }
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
