import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Archive,
  ArrowLeft,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Folder,
  FolderMinus,
  FolderOpen,
  Heart,
  Image as ImageIcon,
  Loader2,
  Lock,
  Maximize2,
  MoreVertical,
  Plus,
  Search,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  Users,
  X,
} from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { formatBytes, formatDate } from "../lib/format";
import { useI18n } from "../lib/i18n";
import {
  HEADER_HEIGHT,
  packJustifiedRows,
  ROW_GAP,
  targetRowHeightFor,
} from "../lib/justifiedLayout";
import { useCloudDrag } from "../lib/useCloudDrag";
import type { AlbumRecord, PhotoFilter, PhotoRecord } from "../lib/types";
import { isDesktopViewport } from "../lib/viewport";
import { CloudActionDock, type CloudDockAction } from "../components/CloudActionDock";
import { Collapsible } from "../components/Collapsible";
import { ShareMediaModal, type ShareMediaTarget } from "../components/ShareMediaModal";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from "../components/ContextMenu";
import { JustifiedMediaTile } from "../components/JustifiedMediaTile";
import { Lightbox, type LightboxOriginRect } from "../components/Lightbox";

interface AlbumsPageProps {
  isActive?: boolean;
  activeAccountEmail?: string;
  refreshSignal: number;
  onOpenAlbum?: (albumKey: string) => void;
  onUploadFilesToAlbum?: (files: File[], albumTitle: string) => void;
  onOpenReclaimer?: () => void;
  onChanged?: () => void;
  onToast?: (msg: string) => void;
}

const ALBUM_PAGE_SIZE = 300;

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
  isActive = true,
  activeAccountEmail = "",
  refreshSignal,
  onUploadFilesToAlbum,
  onOpenReclaimer,
  onChanged,
  onToast,
}: AlbumsPageProps) {
  const { lang, t } = useI18n();
  const [albums, setAlbums] = useState<AlbumRecord[]>([]);
  const [search, setSearch] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [shareTarget, setShareTarget] = useState<ShareMediaTarget | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AlbumRecord | null>(null);
  const [controlsExpanded, setControlsExpanded] = useState(() => isDesktopViewport());
  const prevAccountRef = useRef(activeAccountEmail);

  // In-place Album Detail View state
  const [selectedAlbum, setSelectedAlbum] = useState<AlbumRecord | null>(null);
  const [albumPhotos, setAlbumPhotos] = useState<PhotoRecord[]>([]);
  const [albumTotal, setAlbumTotal] = useState(0);
  const [albumLoading, setAlbumLoading] = useState(false);
  const [albumLoadingMore, setAlbumLoadingMore] = useState(false);
  const [albumSearch, setAlbumSearch] = useState("");
  const [debouncedAlbumSearch, setDebouncedAlbumSearch] = useState("");
  const [albumSort, setAlbumSort] = useState<NonNullable<PhotoFilter["sortBy"]>>("newest");
  const [albumSelected, setAlbumSelected] = useState<Set<string>>(new Set());
  const [albumSelectMode, setAlbumSelectMode] = useState(false);
  const [albumLastKey, setAlbumLastKey] = useState<string | null>(null);
  const [albumBusyAction, setAlbumBusyAction] = useState<
    null | "fav" | "arch" | "remove" | "reclaim" | "lock" | "trash"
  >(null);
  const albumBusy = albumBusyAction !== null;
  const [albumDropOver, setAlbumDropOver] = useState(false);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [lightboxOrigin, setLightboxOrigin] = useState<LightboxOriginRect | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    kind: "trash" | "reclaim" | "remove_from_album" | "lock";
    targets: PhotoRecord[];
  } | null>(null);
  const albumScrollRef = useRef<HTMLDivElement>(null);
  const albumFileInputRef = useRef<HTMLInputElement>(null);
  const albumDropDepthRef = useRef(0);
  const albumLoadingMoreRef = useRef(false);
  const [containerWidth, setContainerWidth] = useState(960);

  const load = async () => {
    setLoading(true);
    try {
      const list = await bridge.listAlbums();
      setAlbums(list);
      setSelectedAlbum((prev) =>
        prev ? list.find((a) => a.albumKey === prev.albumKey) || prev : null
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (prevAccountRef.current !== activeAccountEmail) {
      prevAccountRef.current = activeAccountEmail;
      setSearch("");
      setAlbums([]);
      setSelectedAlbum(null);
      setAlbumPhotos([]);
      setAlbumSelected(new Set());
    }
    void load();
  }, [refreshSignal, activeAccountEmail]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedAlbumSearch(albumSearch.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [albumSearch]);

  const loadAlbumPhotos = useCallback(
    async (albumKey: string, offset = 0, append = false) => {
      if (append) {
        if (albumLoadingMoreRef.current) return;
        albumLoadingMoreRef.current = true;
        setAlbumLoadingMore(true);
      } else {
        setAlbumLoading(true);
      }
      try {
        const res = await bridge.queryPhotos({
          albumKey,
          search: debouncedAlbumSearch || undefined,
          sortBy: albumSort,
          offset,
          limit: ALBUM_PAGE_SIZE,
        });
        setAlbumTotal(res.total);
        if (append) {
          setAlbumPhotos((prev) => {
            const seen = new Set(prev.map((x) => x.mediaKey));
            const next = [...prev];
            for (const it of res.items) {
              if (!seen.has(it.mediaKey)) next.push(it);
            }
            return next;
          });
        } else {
          setAlbumPhotos(res.items);
          setAlbumSelected(new Set());
        }
      } finally {
        setAlbumLoading(false);
        setAlbumLoadingMore(false);
        albumLoadingMoreRef.current = false;
      }
    },
    [debouncedAlbumSearch, albumSort]
  );

  useEffect(() => {
    if (!selectedAlbum) return;
    void loadAlbumPhotos(selectedAlbum.albumKey, 0, false);
  }, [selectedAlbum?.albumKey, debouncedAlbumSearch, albumSort, refreshSignal, loadAlbumPhotos]);

  useEffect(() => {
    const el = albumScrollRef.current;
    if (!el || !selectedAlbum) return;
    const update = () => {
      if (el.clientWidth <= 0) return;
      const pad = window.innerWidth >= 640 ? 40 : 24;
      setContainerWidth(Math.max(260, el.clientWidth - pad));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [selectedAlbum]);

  const albumRows = useMemo(
    () =>
      packJustifiedRows(
        albumPhotos,
        containerWidth,
        lang,
        albumSort === "newest" || albumSort === "oldest"
          ? undefined
          : t("photos.sortedHeader", {
              label: t(`photos.sort.${albumSort}` as Parameters<typeof t>[0]),
              count: albumTotal.toLocaleString(),
            })
      ),
    [albumPhotos, containerWidth, lang, albumSort, albumTotal, t]
  );

  const virtualizer = useVirtualizer({
    count: albumRows.length,
    getScrollElement: () => albumScrollRef.current,
    estimateSize: (idx) => {
      const r = albumRows[idx];
      if (!r) return 180;
      return r.type === "header" ? HEADER_HEIGHT : r.height + ROW_GAP;
    },
    overscan: 1,
  });

  useEffect(() => {
    if (isActive && selectedAlbum && containerWidth > 0) {
      virtualizer.measure();
    }
  }, [albumRows, containerWidth, isActive, selectedAlbum, virtualizer]);

  const handleAlbumScroll = () => {
    const el = albumScrollRef.current;
    if (!el || !selectedAlbum || albumLoading || albumLoadingMore) return;
    if (albumPhotos.length >= albumTotal) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 600) {
      void loadAlbumPhotos(selectedAlbum.albumKey, albumPhotos.length, true);
    }
  };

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

  const openAlbumDetail = (album: AlbumRecord) => {
    setSelectedAlbum(album);
    setAlbumSearch("");
    setDebouncedAlbumSearch("");
    setAlbumSort("newest");
    setAlbumSelected(new Set());
    setAlbumSelectMode(false);
    setLightboxIdx(null);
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
          onSelect: () => openAlbumDetail(album),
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

  const toggleAlbumPhotoSelect = useCallback(
    (mk: string, shiftKey: boolean) => {
      setAlbumSelected((prev) => {
        const next = new Set(prev);
        if (shiftKey && albumLastKey) {
          const a = albumPhotos.findIndex((x) => x.mediaKey === albumLastKey);
          const b = albumPhotos.findIndex((x) => x.mediaKey === mk);
          if (a !== -1 && b !== -1) {
            const [lo, hi] = a <= b ? [a, b] : [b, a];
            for (let i = lo; i <= hi; i++) next.add(albumPhotos[i].mediaKey);
            return next;
          }
        }
        if (next.has(mk)) next.delete(mk);
        else next.add(mk);
        return next;
      });
      setAlbumLastKey(mk);
    },
    [albumPhotos, albumLastKey]
  );

  const toggleDaySelect = useCallback((dayKeys: string[]) => {
    setAlbumSelected((prev) => {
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

  const selectedItems = useMemo(
    () => albumPhotos.filter((i) => albumSelected.has(i.mediaKey)),
    [albumPhotos, albumSelected]
  );
  const selectedSpace = useMemo(
    () => selectedItems.filter((i) => i.takesUpSpace),
    [selectedItems]
  );
  const allFav = selectedItems.length > 0 && selectedItems.every((i) => i.isFavorite);
  const allArch = selectedItems.length > 0 && selectedItems.every((i) => i.isArchived);

  const refreshAlbumAfterAction = async () => {
    if (!selectedAlbum) return;
    setAlbumSelected(new Set());
    await loadAlbumPhotos(selectedAlbum.albumKey, 0, false);
    onChanged?.();
  };

  const applyFavorite = async (targets: PhotoRecord[], fav: boolean) => {
    const dks = targets.map((x) => x.dedupKey).filter(Boolean);
    const mks = targets.map((x) => x.mediaKey);
    if (dks.length === 0) return;
    setAlbumBusyAction("fav");
    try {
      await bridge.setPhotoFavorite(dks, mks, fav);
      onToast?.(t(fav ? "photos.favoritedToast" : "photos.unfavoritedToast", { count: mks.length }));
      await refreshAlbumAfterAction();
    } catch (e) {
      onToast?.(t("photos.favoriteFailed", { error: String(e) }));
    } finally {
      setAlbumBusyAction(null);
    }
  };

  const applyArchive = async (targets: PhotoRecord[], arch: boolean) => {
    const dks = targets.map((x) => x.dedupKey).filter(Boolean);
    const mks = targets.map((x) => x.mediaKey);
    if (dks.length === 0) return;
    setAlbumBusyAction("arch");
    try {
      await bridge.setPhotoArchive(dks, mks, arch);
      onToast?.(t(arch ? "photos.archivedToast" : "photos.unarchivedToast", { count: mks.length }));
      await refreshAlbumAfterAction();
    } catch (e) {
      onToast?.(t("photos.archiveFailed", { error: String(e) }));
    } finally {
      setAlbumBusyAction(null);
    }
  };

  const handleRemoveTargetsFromAlbum = async (targets: PhotoRecord[]) => {
    if (!selectedAlbum || targets.length === 0) return;
    setAlbumBusyAction("remove");
    try {
      await bridge.removeFromAlbum(
        selectedAlbum.albumKey,
        targets.map((x) => x.mediaKey)
      );
      onToast?.(t("photos.removedFromAlbumToast", { count: targets.length }));
      await refreshAlbumAfterAction();
      await load();
    } catch (e) {
      onToast?.(t("photos.removeFromAlbumFailed", { error: String(e) }));
    } finally {
      setAlbumBusyAction(null);
    }
  };

  const handleTrashTargets = async (targets: PhotoRecord[]) => {
    const dks = targets.map((x) => x.dedupKey).filter(Boolean);
    const mks = targets.map((x) => x.mediaKey);
    if (dks.length === 0) return;
    setAlbumBusyAction("trash");
    try {
      await bridge.trashPhotos(dks, mks);
      onToast?.(t("photos.trashedToast", { count: dks.length }));
      await refreshAlbumAfterAction();
      await load();
    } catch (e) {
      onToast?.(String(e));
    } finally {
      setAlbumBusyAction(null);
    }
  };

  const handleLockTargets = async (targets: PhotoRecord[]) => {
    const dks = targets.map((x) => x.dedupKey).filter(Boolean);
    const mks = targets.map((x) => x.mediaKey);
    if (dks.length === 0) return;
    setAlbumBusyAction("lock");
    try {
      await bridge.moveToLockedFolder(dks, mks);
      onToast?.(t("photos.lockedToast", { count: dks.length }));
      await refreshAlbumAfterAction();
      await load();
    } catch (e) {
      onToast?.(String(e));
    } finally {
      setAlbumBusyAction(null);
    }
  };

  const handleReclaimTargets = async (targets: PhotoRecord[]) => {
    const mks = targets.map((x) => x.mediaKey);
    if (mks.length === 0) return;
    setAlbumBusyAction("reclaim");
    try {
      await bridge.startReclaim(mks);
      onToast?.(t("photos.reclaimQueuedToast", { count: mks.length }));
      setAlbumSelected(new Set());
      onChanged?.();
      onOpenReclaimer?.();
    } catch (e) {
      onToast?.(String(e));
    } finally {
      setAlbumBusyAction(null);
    }
  };

  const handleUploadIntoSelectedAlbum = async () => {
    if (!selectedAlbum) return;
    if (isTauri()) {
      const paths = await bridge.pickFiles(true);
      if (paths.length > 0) {
        try {
          await bridge.enqueueUploads(paths, selectedAlbum.title);
          onToast?.(t("app.queuedItems", { count: paths.length }));
        } catch (e) {
          onToast?.(t("app.queueFailed", { error: String(e) }));
        }
      }
    } else {
      albumFileInputRef.current?.click();
    }
  };

  const { activeDrag, getCardDragProps, shouldSuppressClick } = useCloudDrag({
    enabled: Boolean(selectedAlbum && albumPhotos.length > 0 && !albumBusy),
    selectedKeys: albumSelected,
    onSelectKey: (mk) => setAlbumSelected(new Set([mk])),
    onAddSelectedKey: (mk) =>
      setAlbumSelected((prev) => {
        if (prev.has(mk)) return prev;
        const next = new Set(prev);
        next.add(mk);
        return next;
      }),
    onDropAction: (actionId, keys) => {
      const targets = albumPhotos.filter((p) => keys.includes(p.mediaKey));
      if (targets.length === 0) return;
      if (actionId === "favorite") void applyFavorite(targets, !targets.every((x) => x.isFavorite));
      else if (actionId === "archive") void applyArchive(targets, !targets.every((x) => x.isArchived));
      else if (actionId === "remove") setConfirmAction({ kind: "remove_from_album", targets });
      else if (actionId === "reclaim") {
        const sc = targets.filter((x) => x.takesUpSpace);
        if (sc.length > 0) setConfirmAction({ kind: "reclaim", targets: sc });
      } else if (actionId === "locked") setConfirmAction({ kind: "lock", targets });
      else if (actionId === "trash") setConfirmAction({ kind: "trash", targets });
    },
  });

  const handleOpenPhoto = useCallback(
    (p: PhotoRecord, origin?: LightboxOriginRect) => {
      const idx = albumPhotos.findIndex((x) => x.mediaKey === p.mediaKey);
      if (idx !== -1) {
        setLightboxOrigin(origin ?? null);
        setLightboxIdx(idx);
      }
    },
    [albumPhotos]
  );

  const openPhotoContextMenu = useCallback(
    (
      e: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void },
      p: PhotoRecord
    ) => {
      e.preventDefault?.();
      e.stopPropagation?.();
      const ctxItems: ContextMenuItem[] = [
        {
          id: "open",
          label: t("lightbox.openItem"),
          icon: <Maximize2 className="h-3.5 w-3.5" />,
          onSelect: () => handleOpenPhoto(p),
        },
        {
          id: "fav",
          label: p.isFavorite ? t("photos.unfavorite") : t("photos.favorite"),
          icon: <Heart className={`h-3.5 w-3.5 ${p.isFavorite ? "fill-rose-400 text-rose-400" : ""}`} />,
          onSelect: () => void applyFavorite([p], !p.isFavorite),
        },
        {
          id: "arch",
          label: p.isArchived ? t("photos.unarchive") : t("photos.archive"),
          icon: <Archive className="h-3.5 w-3.5" />,
          onSelect: () => void applyArchive([p], !p.isArchived),
        },
      ];
      if (!p.isVideo) {
        ctxItems.push({
          id: "copy-img",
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
      ctxItems.push(
        {
          id: "share",
          label: t("share.menuLabel"),
          icon: <Share2 className="h-3.5 w-3.5 text-emerald-400" />,
          onSelect: () =>
            setShareTarget({
              mediaKey: p.mediaKey,
              filename: p.filename || p.mediaKey,
              isVideo: p.isVideo,
              sizeBytes: p.sizeBytes,
            }),
        },
        {
          id: "dl",
          label: t("photos.downloadOriginal"),
          icon: <Download className="h-3.5 w-3.5" />,
          onSelect: async () => {
            if (!isTauri()) {
              window.open(bridge.originalDownloadUrl(p.mediaKey), "_blank", "noopener,noreferrer");
              return;
            }
            const dest = await bridge.saveFile(p.filename || p.mediaKey);
            if (!dest) return;
            try {
              const bytes = await bridge.downloadPhotoOriginal(p.mediaKey, dest);
              onToast?.(t("lightbox.downloadedTo", { size: formatBytes(bytes), dest }));
            } catch (err) {
              onToast?.(t("photos.downloadFailed", { error: String(err) }));
            }
          },
        }
      );
      if (p.takesUpSpace) {
        ctxItems.push({
          id: "reclaim",
          label: t("photos.reclaimStorage"),
          icon: <Sparkles className="h-3.5 w-3.5 text-emerald-400" />,
          onSelect: () => setConfirmAction({ kind: "reclaim", targets: [p] }),
        });
      }
      ctxItems.push(
        { id: "sep", separator: true },
        {
          id: "remove-alb",
          label: t("photos.remove"),
          icon: <FolderMinus className="h-3.5 w-3.5" />,
          onSelect: () => setConfirmAction({ kind: "remove_from_album", targets: [p] }),
        },
        {
          id: "lock",
          label: t("photos.moveToLocked"),
          icon: <Lock className="h-3.5 w-3.5" />,
          onSelect: () => setConfirmAction({ kind: "lock", targets: [p] }),
        },
        {
          id: "trash",
          label: t("photos.moveToTrash"),
          icon: <Trash2 className="h-3.5 w-3.5" />,
          danger: true,
          onSelect: () => setConfirmAction({ kind: "trash", targets: [p] }),
        }
      );
      setMenu({
        x: e.clientX,
        y: e.clientY,
        header: p.filename || (p.timestampMs ? formatDate(p.timestampMs, lang) : selectedAlbum?.title || ""),
        items: ctxItems,
      });
    },
    [handleOpenPhoto, lang, onToast, selectedAlbum?.title, t]
  );

  const getPreviewUrl = useCallback(
    (p: PhotoRecord) =>
      p.thumbUrl ? bridge.thumbProxyUrl(p.mediaKey, 384, 320, false, false) : "",
    []
  );

  const dockActions: CloudDockAction[] = [
    { id: "favorite", label: t("drag.favorite"), icon: <Heart className="h-4 w-4" />, tone: "rose" },
    { id: "archive", label: t("drag.archive"), icon: <Archive className="h-4 w-4" />, tone: "sky" },
    { id: "remove", label: t("photos.remove"), icon: <FolderMinus className="h-4 w-4" />, tone: "amber" },
    { id: "reclaim", label: t("drag.reclaim"), icon: <Sparkles className="h-4 w-4" />, tone: "emerald" },
    { id: "locked", label: t("drag.locked"), icon: <Lock className="h-4 w-4" />, tone: "amber" },
    { id: "trash", label: t("drag.trash"), icon: <Trash2 className="h-4 w-4" />, tone: "rose" },
  ];

  // In-place Album Detail View
  if (selectedAlbum) {
    return (
      <div
        className="relative flex h-full min-h-0 flex-col overflow-hidden"
        onDragEnter={(e) => {
          if (!onUploadFilesToAlbum || !isFileDragEvent(e)) return;
          e.preventDefault();
          albumDropDepthRef.current += 1;
          setAlbumDropOver(true);
        }}
        onDragOver={(e) => {
          if (!onUploadFilesToAlbum || !isFileDragEvent(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(e) => {
          if (!onUploadFilesToAlbum || !isFileDragEvent(e)) return;
          e.preventDefault();
          albumDropDepthRef.current = Math.max(0, albumDropDepthRef.current - 1);
          if (albumDropDepthRef.current === 0) setAlbumDropOver(false);
        }}
        onDrop={(e) => {
          if (!onUploadFilesToAlbum || !isFileDragEvent(e)) return;
          e.preventDefault();
          albumDropDepthRef.current = 0;
          setAlbumDropOver(false);
          const files = Array.from(e.dataTransfer.files || []);
          if (files.length > 0) onUploadFilesToAlbum(files, selectedAlbum.title);
        }}
      >
        <input
          ref={albumFileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            const picked = e.target.files ? Array.from(e.target.files) : [];
            e.target.value = "";
            if (picked.length > 0 && onUploadFilesToAlbum) {
              onUploadFilesToAlbum(picked, selectedAlbum.title);
            }
          }}
        />

        <div className="shrink-0 space-y-2.5 border-b border-zinc-800/80 bg-zinc-950/80 px-3 sm:px-5 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                type="button"
                onClick={() => {
                  setSelectedAlbum(null);
                  setAlbumSelected(new Set());
                  setLightboxIdx(null);
                }}
                title={t("albums.backToAlbums")}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
                    {selectedAlbum.title}
                  </h2>
                  {selectedAlbum.isShared && (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-300">
                      <Users className="h-2.5 w-2.5" /> {t("albums.shared")}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-zinc-500">
                  {t("photos.loadedOf", { loaded: albumPhotos.length, total: albumTotal })}
                </div>
              </div>
            </div>

            <div className="flex w-full sm:w-auto min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={() => void handleUploadIntoSelectedAlbum()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-2.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer zq-press"
              >
                <Upload className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{t("albums.uploadToAlbum")}</span>
              </button>
              <button
                type="button"
                onClick={() => setPendingDelete(selectedAlbum)}
                title={t("albums.deleteAlbum")}
                className="inline-flex items-center justify-center rounded-lg border border-rose-500/30 bg-rose-500/10 p-1.5 text-rose-300 hover:bg-rose-500/20 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 flex-1 sm:flex-initial">
              <div className="relative min-w-0 flex-1 sm:w-48">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                <input
                  value={albumSearch}
                  onChange={(e) => setAlbumSearch(e.target.value)}
                  placeholder={t("albums.searchPhotosPlaceholder")}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-900 py-1 pl-8 pr-2.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                />
              </div>
              <select
                value={albumSort}
                onChange={(e) => setAlbumSort(e.target.value as NonNullable<PhotoFilter["sortBy"]>)}
                className="rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 outline-none"
              >
                <option value="newest">{t("photos.sort.newest")}</option>
                <option value="oldest">{t("photos.sort.oldest")}</option>
                <option value="largest">{t("photos.sort.largest")}</option>
                <option value="smallest">{t("photos.sort.smallest")}</option>
                <option value="name_asc">{t("photos.sort.name_asc")}</option>
              </select>
            </div>
            <button
              type="button"
              onClick={() => {
                if (albumSelectMode) {
                  setAlbumSelectMode(false);
                  setAlbumSelected(new Set());
                } else {
                  setAlbumSelectMode(true);
                }
              }}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition cursor-pointer ${
                albumSelectMode || albumSelected.size > 0
                  ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                  : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
              }`}
            >
              <CheckSquare className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {albumSelectMode ? t("photos.exitSelectMode") : t("photos.selectMode")}
              </span>
            </button>
          </div>
        </div>

        {albumSelected.size > 0 && (
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-500/10 px-4 sm:px-5 py-2 text-xs zq-animate-toast">
            <span className="font-medium text-emerald-200">
              {t("photos.selectedCount", { count: albumSelected.size })}
            </span>
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              <button
                disabled={albumBusy}
                onClick={() => void applyFavorite(selectedItems, !allFav)}
                className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                {albumBusyAction === "fav" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Heart className={`h-3.5 w-3.5 ${allFav ? "fill-rose-400 text-rose-400" : ""}`} />
                )}
                {allFav ? t("photos.unfavorite") : t("photos.favorite")}
              </button>
              <button
                disabled={albumBusy}
                onClick={() => void applyArchive(selectedItems, !allArch)}
                className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                {albumBusyAction === "arch" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Archive className="h-3.5 w-3.5" />
                )}
                {allArch ? t("photos.unarchive") : t("photos.archive")}
              </button>
              <button
                disabled={albumBusy}
                onClick={() => setConfirmAction({ kind: "remove_from_album", targets: selectedItems })}
                className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                {albumBusyAction === "remove" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <FolderMinus className="h-3.5 w-3.5" />
                )}{" "}
                {t("photos.remove")}
              </button>
              {selectedSpace.length > 0 && (
                <button
                  disabled={albumBusy}
                  onClick={() => setConfirmAction({ kind: "reclaim", targets: selectedSpace })}
                  className="flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                >
                  {albumBusyAction === "reclaim" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  {t("photos.reclaimStorage")} ({selectedSpace.length})
                </button>
              )}
              <button
                disabled={albumBusy}
                onClick={() => setConfirmAction({ kind: "lock", targets: selectedItems })}
                className="flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-amber-200 hover:bg-amber-500/25 disabled:opacity-50 cursor-pointer"
              >
                {albumBusyAction === "lock" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Lock className="h-3.5 w-3.5" />
                )}{" "}
                {t("photos.moveToLocked")}
              </button>
              <button
                disabled={albumBusy}
                onClick={() => setConfirmAction({ kind: "trash", targets: selectedItems })}
                className="flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer"
              >
                {albumBusyAction === "trash" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}{" "}
                {t("photos.moveToTrash")}
              </button>
              <button
                onClick={() => {
                  setAlbumSelected(new Set());
                  setAlbumSelectMode(false);
                }}
                className="px-1.5 py-1 text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        <div
          ref={albumScrollRef}
          onScroll={handleAlbumScroll}
          className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain px-3 sm:px-5 pt-3 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:pb-6"
        >
          {albumLoading && albumPhotos.length === 0 ? (
            <div className="space-y-3">
              <div className="h-4 w-28 rounded zq-skeleton" />
              {[
                [1.6, 0.75, 1.33, 1.2],
                [0.75, 1.77, 1.0, 1.4],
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
          ) : albumPhotos.length === 0 ? (
            <div className="flex h-64 flex-col items-center justify-center gap-2 text-center">
              <Folder className="h-8 w-8 text-zinc-600" />
              <div className="text-sm font-medium text-zinc-300">{t("albums.emptyAlbumTitle")}</div>
              <p className="text-xs text-zinc-500">{t("albums.emptyAlbumDesc")}</p>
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
                const row = albumRows[vItem.index];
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
                          row.dayKeys.length > 0 && row.dayKeys.every((k) => albumSelected.has(k));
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
                        {row.tiles.map((tile) => (
                          <JustifiedMediaTile
                            key={tile.photo.mediaKey}
                            photo={tile.photo}
                            tileWidth={tile.width}
                            tileHeight={tile.height}
                            isSelected={albumSelected.has(tile.photo.mediaKey)}
                            selectMode={albumSelectMode || albumSelected.size > 0}
                            getCardDragProps={getCardDragProps}
                            shouldSuppressClick={shouldSuppressClick}
                            onOpen={handleOpenPhoto}
                            onToggleSelect={toggleAlbumPhotoSelect}
                            onContextMenu={openPhotoContextMenu}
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

        <div className="shrink-0 flex items-center justify-between border-t border-zinc-800/80 px-4 sm:px-5 py-1.5 text-[11px] text-zinc-500">
          <span>{t("photos.loadedOf", { loaded: albumPhotos.length, total: albumTotal })}</span>
          {albumLoadingMore && (
            <span className="flex items-center gap-1.5 text-zinc-400">
              <Loader2 className="h-3 w-3 animate-spin" /> {t("albums.loadingMore")}
            </span>
          )}
        </div>

        {albumDropOver && (
          <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-emerald-950/75 backdrop-blur-sm">
            <div className="flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-emerald-400 bg-zinc-950/80 px-8 py-6">
              <Upload className="h-8 w-8 text-emerald-300" />
              <div className="text-sm font-semibold text-emerald-100">
                {t("drag.dropIntoAlbum", { title: selectedAlbum.title })}
              </div>
            </div>
          </div>
        )}

        {lightboxIdx !== null && albumPhotos[lightboxIdx] && (
          <Lightbox
            photos={albumPhotos}
            currentIndex={lightboxIdx}
            originRect={lightboxOrigin}
            getPreviewUrl={getPreviewUrl}
            onNavigate={setLightboxIdx}
            onClose={() => setLightboxIdx(null)}
            onTrash={async (p) => {
              if (!p.dedupKey) return;
              await bridge.trashPhotos([p.dedupKey], [p.mediaKey]);
              onToast?.(t("photos.trashedOneToast"));
              setLightboxIdx(null);
              await refreshAlbumAfterAction();
            }}
            onReclaim={async (p) => {
              await bridge.startReclaim([p.mediaKey]);
              onToast?.(t("photos.reclaimQueuedOneToast"));
              setLightboxIdx(null);
              onChanged?.();
              onOpenReclaimer?.();
            }}
            onChanged={() => void refreshAlbumAfterAction()}
            onToast={onToast}
          />
        )}

        <ContextMenu menu={menu} onClose={() => setMenu(null)} />
        <ShareMediaModal
          target={shareTarget}
          onClose={() => setShareTarget(null)}
          onToast={onToast}
        />
        <CloudActionDock drag={activeDrag} actions={dockActions} />

        <ConfirmDialog
          open={confirmAction?.kind === "remove_from_album"}
          title={t("photos.confirmRemoveAlbumTitle", { count: confirmAction?.targets.length || 0 })}
          description={t("photos.confirmRemoveAlbumDesc")}
          confirmLabel={t("photos.confirmRemoveAlbumBtn")}
          cancelLabel={t("common.no")}
          onCancel={() => setConfirmAction(null)}
          onConfirm={() => {
            const targets = confirmAction?.targets || [];
            setConfirmAction(null);
            void handleRemoveTargetsFromAlbum(targets);
          }}
        />
        <ConfirmDialog
          open={confirmAction?.kind === "trash"}
          title={t("photos.confirmTrashTitle", { count: confirmAction?.targets.length || 0 })}
          description={t("photos.confirmTrashDesc")}
          confirmLabel={t("photos.confirmTrashBtn")}
          cancelLabel={t("common.no")}
          danger
          onCancel={() => setConfirmAction(null)}
          onConfirm={() => {
            const targets = confirmAction?.targets || [];
            setConfirmAction(null);
            void handleTrashTargets(targets);
          }}
        />
        <ConfirmDialog
          open={confirmAction?.kind === "lock"}
          title={t("photos.confirmLockTitle", { count: confirmAction?.targets.length || 0 })}
          description={t("photos.confirmLockDesc")}
          confirmLabel={t("photos.confirmLockBtn")}
          cancelLabel={t("common.no")}
          onCancel={() => setConfirmAction(null)}
          onConfirm={() => {
            const targets = confirmAction?.targets || [];
            setConfirmAction(null);
            void handleLockTargets(targets);
          }}
        />
        <ConfirmDialog
          open={confirmAction?.kind === "reclaim"}
          title={t("photos.confirmReclaimTitle", { count: confirmAction?.targets.length || 0 })}
          description={t("photos.confirmReclaimDesc")}
          confirmLabel={t("photos.confirmReclaimBtn")}
          cancelLabel={t("common.no")}
          onCancel={() => setConfirmAction(null)}
          onConfirm={() => {
            const targets = confirmAction?.targets || [];
            setConfirmAction(null);
            void handleReclaimTargets(targets);
          }}
        />
        <ConfirmDialog
          open={pendingDelete !== null}
          title={t("albums.confirmDeleteTitle", { title: pendingDelete?.title || "" })}
          description={t("albums.confirmDeleteDesc")}
          confirmLabel={t("albums.confirmDeleteBtn")}
          cancelLabel={t("common.no")}
          danger
          onCancel={() => setPendingDelete(null)}
          onConfirm={async () => {
            if (!pendingDelete) return;
            const target = pendingDelete;
            setPendingDelete(null);
            try {
              await bridge.deleteAlbum(target.albumKey);
              onToast?.(t("albums.deletedToast", { title: target.title }));
              setSelectedAlbum(null);
              await load();
              onChanged?.();
            } catch (e) {
              onToast?.(t("albums.deleteFailed", { error: String(e) }));
            }
          }}
        />
      </div>
    );
  }

  const filtered = albums.filter((a) =>
    a.title.toLowerCase().includes(search.trim().toLowerCase())
  );

  return (
    <div className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 sm:pb-8 space-y-4 sm:space-y-5">
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
              <Folder className="h-4 w-4 sm:h-5 sm:w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
                  {t("albums.title")}
                </h2>
                <span className="rounded-md border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300 tabular-nums shrink-0">
                  {albums.length}
                </span>
              </div>
              <p className="mt-0.5 text-xs text-zinc-400 truncate">
                {t("albums.subtitle", { count: albums.length })}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setControlsExpanded((v) => !v)}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition cursor-pointer zq-press ${
              controlsExpanded || search.trim()
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800"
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
          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-zinc-800/70">
            <div className="relative min-w-0 w-full sm:w-auto sm:flex-initial">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("albums.searchPlaceholder")}
                className="w-full sm:w-48 rounded-xl border border-zinc-700 bg-zinc-950 py-2 pl-8 pr-3 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
              />
            </div>
            <input
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleCreate()}
              placeholder={t("albums.newNamePlaceholder")}
              className="min-w-0 w-full sm:w-48 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
            />
            <button
              onClick={handleCreate}
              disabled={creating || !newTitle.trim()}
              className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
            >
              {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}{" "}
              {t("common.create")}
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
              onClick={() => openAlbumDetail(alb)}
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
          if (!pendingDelete) return;
          const target = pendingDelete;
          setPendingDelete(null);
          try {
            await bridge.deleteAlbum(target.albumKey);
            onToast?.(t("albums.deletedToast", { title: target.title }));
            await load();
            onChanged?.();
          } catch (e) {
            onToast?.(t("albums.deleteFailed", { error: String(e) }));
          }
        }}
      />
    </div>
  );
}
