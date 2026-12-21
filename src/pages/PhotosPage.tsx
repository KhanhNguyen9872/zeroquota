import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  Archive,
  Calendar,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileSpreadsheet,
  Film,
  FolderMinus,
  FolderPlus,
  HardDrive,
  Heart,
  Image as ImageIcon,
  Loader2,
  Lock,
  Maximize2,
  MoreHorizontal,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { formatBytes, formatDayHeading, formatDuration } from "../lib/format";
import { useI18n, type Language, type TranslationKey } from "../lib/i18n";
import { useCloudDrag, type CloudDragItemMeta } from "../lib/useCloudDrag";
import type { AlbumRecord, PhotoFilter, PhotoRecord } from "../lib/types";
import { isDesktopViewport } from "../lib/viewport";
import { Lightbox, type LightboxOriginRect } from "../components/Lightbox";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { AddToAlbumModal } from "../components/AddToAlbumModal";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { CloudActionDock, type CloudDockAction } from "../components/CloudActionDock";
import { Collapsible } from "../components/Collapsible";

function snapThumbDim(px: number, max = 768): number {
  const scaled = px * 1.5;
  if (scaled <= 256) return 256;
  if (scaled <= 384) return 384;
  if (scaled <= 512) return 512;
  return max;
}

const PhotoTile = memo(function PhotoTile({
  photo,
  tileWidth,
  tileHeight,
  isSelected,
  selectMode,
  getCardDragProps,
  shouldSuppressClick,
  onOpen,
  onToggleSelect,
  onContextMenu,
}: {
  photo: PhotoRecord;
  tileWidth: number;
  tileHeight: number;
  isSelected: boolean;
  selectMode: boolean;
  getCardDragProps: (item: CloudDragItemMeta) => {
    "data-zq-drag-key": string;
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  };
  shouldSuppressClick: () => boolean;
  onOpen: (p: PhotoRecord, origin?: LightboxOriginRect) => void;
  onToggleSelect: (mk: string, shiftKey: boolean) => void;
  onContextMenu: (e: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void }, p: PhotoRecord) => void;
}) {
  const { t } = useI18n();
  const imgRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);
  const dragProps = getCardDragProps({
    key: photo.mediaKey,
    label: photo.filename || photo.mediaKey,
    thumbKey: photo.mediaKey,
    isVideo: photo.isVideo,
    takesUpSpace: Boolean(photo.takesUpSpace),
  });

  const reqW = snapThumbDim(tileWidth, 768);
  const reqH = snapThumbDim(tileHeight, 512);
  const thumbSrc = photo.thumbUrl
    ? bridge.thumbProxyUrl(photo.mediaKey, reqW, reqH, false, false)
    : "";

  useLayoutEffect(() => {
    setErrored(false);
    if (imgRef.current?.complete && imgRef.current.naturalWidth > 0) {
      setLoaded(true);
    } else {
      setLoaded(false);
    }
  }, [photo.mediaKey, thumbSrc]);

  return (
    <div
      style={{ width: `${tileWidth}px`, height: `${tileHeight}px` }}
      onClick={(e) => {
        if (shouldSuppressClick()) return;
        if (e.shiftKey || selectMode) {
          onToggleSelect(photo.mediaKey, e.shiftKey);
          return;
        }
        const r = e.currentTarget.getBoundingClientRect();
        onOpen(photo, { left: r.left, top: r.top, width: r.width, height: r.height });
      }}
      onContextMenu={(e) => onContextMenu(e, photo)}
      {...dragProps}
      className={`group select-none relative shrink-0 overflow-hidden bg-zinc-900 cursor-pointer transition-all duration-150 ${
        isSelected
          ? "rounded-lg ring-2 ring-emerald-400 scale-[0.94]"
          : photo.takesUpSpace
          ? "rounded-[4px] ring-1 ring-inset ring-amber-400/70 hover:brightness-105"
          : "rounded-[4px] hover:brightness-105"
      }`}
    >
      {thumbSrc && !errored ? (
        <>
          {!loaded && <div className="absolute inset-0 zq-skeleton" />}
          <img
            ref={imgRef}
            src={thumbSrc}
            alt={photo.filename}
            loading="lazy"
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={() => setErrored(true)}
            className={`h-full w-full object-cover transition-opacity duration-200 ${
              loaded ? "opacity-100" : "opacity-0"
            }`}
          />
        </>
      ) : (
        <div className="flex h-full flex-col items-center justify-center gap-1.5 text-zinc-600 p-2 text-center">
          <ImageIcon className="h-5 w-5 opacity-60" />
          <span className="max-w-full truncate text-[10px]">
            {photo.filename || t("photos.noPreview")}
          </span>
        </div>
      )}

      <button
        onClick={(e) => {
          e.stopPropagation();
          onToggleSelect(photo.mediaKey, e.shiftKey);
        }}
        title={t("photos.selectTooltip")}
        className={`absolute left-2 top-2 flex h-5 w-5 items-center justify-center rounded-full border transition cursor-pointer ${
          isSelected
            ? "border-emerald-400 bg-emerald-400 text-zinc-950"
            : selectMode
            ? "border-white/80 bg-black/45 text-transparent opacity-95"
            : "border-white/70 bg-black/45 text-transparent opacity-0 group-hover:opacity-100"
        }`}
      >
        <Check className="h-3 w-3" />
      </button>

      <div className="absolute right-2 top-2 flex items-center gap-1">
        {photo.takesUpSpace && (
          <span
            title={t("photos.consumesTooltip", { size: formatBytes(photo.spaceTaken || photo.sizeBytes) })}
            className="flex items-center gap-1 rounded-full bg-amber-500/95 px-2 py-0.5 text-[10px] font-bold text-zinc-950 shadow-md ring-1 ring-black/25 backdrop-blur-sm"
          >
            <HardDrive className="h-2.5 w-2.5 shrink-0" />
            {photo.spaceTaken || photo.sizeBytes
              ? formatBytes(photo.spaceTaken || photo.sizeBytes)
              : t("photos.usesQuotaShort")}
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
  isActive?: boolean;
  activeAccountEmail?: string;
  refreshSignal: number;
  initialAlbumKey?: string;
  onChanged: () => void;
  onToast?: (msg: string) => void;
}

const PAGE_SIZE = 300;

const MODES: Array<{
  id: NonNullable<PhotoFilter["mode"]>;
  labelKey: TranslationKey;
  icon: typeof ImageIcon;
}> = [
  { id: "all", labelKey: "photos.mode.all", icon: ImageIcon },
  { id: "space_consuming", labelKey: "photos.mode.space_consuming", icon: HardDrive },
  { id: "free", labelKey: "photos.mode.free", icon: Sparkles },
  { id: "videos", labelKey: "photos.mode.videos", icon: Film },
  { id: "favorites", labelKey: "photos.mode.favorites", icon: Heart },
  { id: "archived", labelKey: "photos.mode.archived", icon: Archive },
  { id: "missing_exif", labelKey: "photos.mode.missing_exif", icon: AlertTriangle },
];

const ROW_GAP = 4;
const HEADER_HEIGHT = 44;

function photoAspect(p: PhotoRecord): number {
  if (p.resWidth > 0 && p.resHeight > 0) {
    return Math.min(3.2, Math.max(0.35, p.resWidth / p.resHeight));
  }
  return 1.0;
}

function targetRowHeightFor(width: number): number {
  if (width >= 1200) return 205;
  if (width >= 760) return 175;
  return 135;
}

type JustifiedTile = {
  photo: PhotoRecord;
  width: number;
  height: number;
};

type GridRow =
  | { type: "header"; label: string; dayKeys: string[] }
  | { type: "row"; height: number; tiles: JustifiedTile[] };

function packJustifiedRows(
  items: PhotoRecord[],
  containerWidth: number,
  lang: Language,
  singleGroupLabel?: string
): GridRow[] {
  const grouped: GridRow[] = [];
  if (items.length === 0 || containerWidth <= 0) return grouped;

  const targetH = targetRowHeightFor(containerWidth);
  const days: Array<{ label: string; photos: PhotoRecord[] }> = [];
  if (singleGroupLabel) {
    days.push({ label: singleGroupLabel, photos: items });
  } else {
    let currentLabel = "";
    let currentPhotos: PhotoRecord[] = [];
    for (const p of items) {
      const label = formatDayHeading(p.timestampMs, lang);
      if (label !== currentLabel) {
        if (currentPhotos.length > 0) {
          days.push({ label: currentLabel, photos: currentPhotos });
        }
        currentLabel = label;
        currentPhotos = [p];
      } else {
        currentPhotos.push(p);
      }
    }
    if (currentPhotos.length > 0) {
      days.push({ label: currentLabel, photos: currentPhotos });
    }
  }

  for (const day of days) {
    grouped.push({
      type: "header",
      label: day.label,
      dayKeys: day.photos.map((p) => p.mediaKey),
    });

    let buf: Array<{ photo: PhotoRecord; aspect: number }> = [];
    let sumAspect = 0;

    const flush = (justify: boolean) => {
      if (buf.length === 0) return;
      const gapsTotal = ROW_GAP * (buf.length - 1);
      const avail = Math.max(120, containerWidth - gapsTotal);
      let rowH = targetH;
      if (justify) {
        rowH = Math.round(
          Math.min(targetH * 1.38, Math.max(targetH * 0.68, avail / Math.max(0.1, sumAspect)))
        );
      } else if (sumAspect * rowH > avail) {
        rowH = Math.max(48, Math.floor(avail / Math.max(0.1, sumAspect)));
      }
      const tiles: JustifiedTile[] = buf.map(({ photo, aspect }) => ({
        photo,
        width: Math.max(40, Math.round(aspect * rowH)),
        height: rowH,
      }));
      let used = tiles.reduce((acc, t) => acc + t.width, 0) + gapsTotal;
      if (used > containerWidth && tiles.length > 0) {
        const innerUsed = Math.max(1, used - gapsTotal);
        const scale = Math.max(0.1, avail / innerUsed);
        rowH = Math.max(44, Math.floor(rowH * scale));
        for (const t of tiles) {
          t.width = Math.max(36, Math.floor(t.width * scale));
          t.height = rowH;
        }
        used = tiles.reduce((acc, t) => acc + t.width, 0) + gapsTotal;
        let overflow = used - containerWidth;
        if (overflow > 0) {
          let widest = tiles[0];
          for (const t of tiles) {
            if (t.width > widest.width) widest = t;
          }
          widest.width = Math.max(24, widest.width - overflow);
        }
      } else if (justify && tiles.length > 0) {
        const diff = containerWidth - used;
        if (Math.abs(diff) <= tiles.length * 4 + 8) {
          tiles[tiles.length - 1].width = Math.max(40, tiles[tiles.length - 1].width + diff);
        }
      }
      grouped.push({ type: "row", height: rowH, tiles });
      buf = [];
      sumAspect = 0;
    };

    for (const p of day.photos) {
      const aspect = photoAspect(p);
      buf.push({ photo: p, aspect });
      sumAspect += aspect;
      const estWidth = sumAspect * targetH + ROW_GAP * (buf.length - 1);
      if (estWidth >= containerWidth || buf.length >= 10) {
        flush(true);
      }
    }
    if (buf.length > 0) {
      const estWidth = sumAspect * targetH + ROW_GAP * (buf.length - 1);
      flush(estWidth >= containerWidth * 0.82);
    }
  }
  return grouped;
}

export function PhotosPage({
  isActive = true,
  activeAccountEmail = "",
  refreshSignal,
  initialAlbumKey,
  onChanged,
  onToast,
}: PhotosPageProps) {
  const { lang, t } = useI18n();
  const [mode, setMode] = useState<NonNullable<PhotoFilter["mode"]>>("all");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [minMb, setMinMb] = useState("");
  const [debouncedMinMb, setDebouncedMinMb] = useState("");
  const [maxMb, setMaxMb] = useState("");
  const [debouncedMaxMb, setDebouncedMaxMb] = useState("");
  const [minDurSec, setMinDurSec] = useState("");
  const [debouncedMinDurSec, setDebouncedMinDurSec] = useState("");
  const [maxDurSec, setMaxDurSec] = useState("");
  const [debouncedMaxDurSec, setDebouncedMaxDurSec] = useState("");
  const [minW, setMinW] = useState("");
  const [debouncedMinW, setDebouncedMinW] = useState("");
  const [minH, setMinH] = useState("");
  const [debouncedMinH, setDebouncedMinH] = useState("");
  const [toolbarExpanded, setToolbarExpanded] = useState(() => isDesktopViewport());
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [batchDateOpen, setBatchDateOpen] = useState(false);
  const [batchDateDraft, setBatchDateDraft] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [mediaType, setMediaType] = useState<NonNullable<PhotoFilter["mediaType"]>>("");
  const [quality, setQuality] = useState<NonNullable<PhotoFilter["quality"]>>("");
  const [owned, setOwned] = useState<NonNullable<PhotoFilter["owned"]>>("");
  const [orientation, setOrientation] = useState<NonNullable<PhotoFilter["orientation"]>>("");
  const [fileExt, setFileExt] = useState("");
  const [dateField, setDateField] = useState<"taken" | "uploaded">("taken");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [excludeArchived, setExcludeArchived] = useState(false);
  const [noAlbumOnly, setNoAlbumOnly] = useState(false);
  const [sortBy, setSortBy] = useState<NonNullable<PhotoFilter["sortBy"]>>("newest");
  const [albumKey, setAlbumKey] = useState(initialAlbumKey || "");
  const [albums, setAlbums] = useState<AlbumRecord[]>([]);
  const [items, setItems] = useState<PhotoRecord[]>([]);
  const itemsCountRef = useRef(0);
  itemsCountRef.current = items.length;
  const prevAccountRef = useRef(activeAccountEmail);
  const lastRefreshRef = useRef(refreshSignal);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [lastSelectedKey, setLastSelectedKey] = useState<string | null>(null);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [lightboxOrigin, setLightboxOrigin] = useState<LightboxOriginRect | null>(null);
  const [albumModalKeys, setAlbumModalKeys] = useState<string[] | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [containerWidth, setContainerWidth] = useState(960);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    kind: "trash" | "reclaim" | "remove_from_album" | "lock";
    targets: PhotoRecord[];
  } | null>(null);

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
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && lightboxIndex === null && !albumModalKeys && !confirmAction && selected.size > 0) {
        setSelected(new Set());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActive, lightboxIndex, albumModalKeys, confirmAction, selected.size]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedMinMb(minMb);
      setDebouncedMaxMb(maxMb);
      setDebouncedMinDurSec(minDurSec);
      setDebouncedMaxDurSec(maxDurSec);
      setDebouncedMinW(minW);
      setDebouncedMinH(minH);
    }, 300);
    return () => clearTimeout(t);
  }, [minMb, maxMb, minDurSec, maxDurSec, minW, minH]);

  const activeAdvancedCount = useMemo(() => {
    let n = 0;
    if (mediaType) n++;
    if (quality) n++;
    if (owned) n++;
    if (orientation) n++;
    if (fileExt) n++;
    if (dateFrom) n++;
    if (dateTo) n++;
    if (minMb.trim()) n++;
    if (maxMb.trim()) n++;
    if (minDurSec.trim()) n++;
    if (maxDurSec.trim()) n++;
    if (minW.trim()) n++;
    if (minH.trim()) n++;
    if (favoritesOnly) n++;
    if (excludeArchived) n++;
    if (noAlbumOnly) n++;
    return n;
  }, [
    mediaType,
    quality,
    owned,
    orientation,
    fileExt,
    dateFrom,
    dateTo,
    minMb,
    maxMb,
    minDurSec,
    maxDurSec,
    minW,
    minH,
    favoritesOnly,
    excludeArchived,
    noAlbumOnly,
  ]);

  const activeToolbarFilterCount =
    (mode !== "all" ? 1 : 0) +
    (sortBy !== "newest" ? 1 : 0) +
    (albumKey ? 1 : 0) +
    (search.trim() ? 1 : 0) +
    activeAdvancedCount;

  const hasAnyFilter =
    mode !== "all" ||
    Boolean(albumKey) ||
    Boolean(search.trim()) ||
    sortBy !== "newest" ||
    activeAdvancedCount > 0;

  const resetAllFilters = () => {
    setMode("all");
    setAlbumKey("");
    setSearch("");
    setDebouncedSearch("");
    setMinMb("");
    setMaxMb("");
    setMinDurSec("");
    setMaxDurSec("");
    setMinW("");
    setMinH("");
    setDebouncedMinMb("");
    setDebouncedMaxMb("");
    setDebouncedMinDurSec("");
    setDebouncedMaxDurSec("");
    setDebouncedMinW("");
    setDebouncedMinH("");
    setMediaType("");
    setQuality("");
    setOwned("");
    setOrientation("");
    setFileExt("");
    setDateField("taken");
    setDateFrom("");
    setDateTo("");
    setFavoritesOnly(false);
    setExcludeArchived(false);
    setNoAlbumOnly(false);
    setSortBy("newest");
  };

  const parentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = parentRef.current;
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

  const loadPage = useCallback(
    async (offset: number, append: boolean, preserveLoadedWindow = false) => {
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        const limit =
          !append && preserveLoadedWindow
            ? Math.max(PAGE_SIZE, Math.min(itemsCountRef.current, 1500))
            : PAGE_SIZE;
        const parsedMinMb = Number(debouncedMinMb);
        const parsedMaxMb = Number(debouncedMaxMb);
        const parsedMinDur = Number(debouncedMinDurSec);
        const parsedMaxDur = Number(debouncedMaxDurSec);
        const parsedMinW = Number(debouncedMinW);
        const parsedMinH = Number(debouncedMinH);
        const fromMs = dateFrom ? new Date(`${dateFrom}T00:00:00`).getTime() : NaN;
        const toMs = dateTo ? new Date(`${dateTo}T23:59:59.999`).getTime() : NaN;
        const res = await bridge.queryPhotos({
          mode,
          search: debouncedSearch || undefined,
          albumKey: noAlbumOnly ? "__none__" : albumKey || undefined,
          minSizeBytes:
            debouncedMinMb.trim() && Number.isFinite(parsedMinMb) && parsedMinMb > 0
              ? Math.floor(parsedMinMb * 1024 * 1024)
              : undefined,
          maxSizeBytes:
            debouncedMaxMb.trim() && Number.isFinite(parsedMaxMb) && parsedMaxMb > 0
              ? Math.floor(parsedMaxMb * 1024 * 1024)
              : undefined,
          mediaType: mediaType || undefined,
          quality: quality || undefined,
          owned: owned || undefined,
          orientation: orientation || undefined,
          fileExt: fileExt || undefined,
          dateField: dateFrom || dateTo ? dateField : undefined,
          dateFromMs: Number.isFinite(fromMs) ? fromMs : undefined,
          dateToMs: Number.isFinite(toMs) ? toMs : undefined,
          minDurationMs:
            debouncedMinDurSec.trim() && Number.isFinite(parsedMinDur) && parsedMinDur > 0
              ? Math.floor(parsedMinDur * 1000)
              : undefined,
          maxDurationMs:
            debouncedMaxDurSec.trim() && Number.isFinite(parsedMaxDur) && parsedMaxDur > 0
              ? Math.floor(parsedMaxDur * 1000)
              : undefined,
          minWidth:
            debouncedMinW.trim() && Number.isFinite(parsedMinW) && parsedMinW > 0
              ? Math.floor(parsedMinW)
              : undefined,
          minHeight:
            debouncedMinH.trim() && Number.isFinite(parsedMinH) && parsedMinH > 0
              ? Math.floor(parsedMinH)
              : undefined,
          favoritesOnly: favoritesOnly || undefined,
          excludeArchived: excludeArchived || undefined,
          noAlbumOnly: noAlbumOnly || undefined,
          sortBy,
          offset,
          limit,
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
    [
      mode,
      debouncedSearch,
      albumKey,
      debouncedMinMb,
      debouncedMaxMb,
      debouncedMinDurSec,
      debouncedMaxDurSec,
      debouncedMinW,
      debouncedMinH,
      mediaType,
      quality,
      owned,
      orientation,
      fileExt,
      dateField,
      dateFrom,
      dateTo,
      favoritesOnly,
      excludeArchived,
      noAlbumOnly,
      sortBy,
    ]
  );

  const loadInitial = useCallback(
    async (preserveLoadedWindow = false) => {
      const [, albs] = await Promise.all([
        loadPage(0, false, preserveLoadedWindow),
        bridge.listAlbums().catch(() => [] as AlbumRecord[]),
      ]);
      setAlbums(albs);
    },
    [loadPage]
  );

  useEffect(() => {
    const accountChanged = prevAccountRef.current !== activeAccountEmail;
    const isSignalRefresh = lastRefreshRef.current !== refreshSignal;
    prevAccountRef.current = activeAccountEmail;
    lastRefreshRef.current = refreshSignal;

    if (accountChanged) {
      setSelected(new Set());
      setLastSelectedKey(null);
      if (parentRef.current) parentRef.current.scrollTop = 0;
      if (!initialAlbumKey) setAlbumKey("");
      void loadInitial(false);
      return;
    }

    void loadInitial(isSignalRefresh);
  }, [
    mode,
    albumKey,
    debouncedSearch,
    debouncedMinMb,
    debouncedMaxMb,
    debouncedMinDurSec,
    debouncedMaxDurSec,
    debouncedMinW,
    debouncedMinH,
    mediaType,
    quality,
    owned,
    orientation,
    fileExt,
    dateField,
    dateFrom,
    dateTo,
    favoritesOnly,
    excludeArchived,
    noAlbumOnly,
    sortBy,
    refreshSignal,
    activeAccountEmail,
  ]);

  const singleGroupHeader =
    sortBy === "newest" || sortBy === "oldest"
      ? undefined
      : t("photos.sortedHeader", {
          label: t(`photos.sort.${sortBy}` as TranslationKey),
          count: total.toLocaleString(),
        });

  const rows = useMemo(
    () => packJustifiedRows(items, containerWidth, lang, singleGroupHeader),
    [items, containerWidth, lang, singleGroupHeader]
  );

  const previewUrlByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of rows) {
      if (r.type !== "row") continue;
      for (const tile of r.tiles) {
        if (!tile.photo.thumbUrl) continue;
        const reqW = snapThumbDim(tile.width, 768);
        const reqH = snapThumbDim(tile.height, 512);
        map.set(
          tile.photo.mediaKey,
          bridge.thumbProxyUrl(tile.photo.mediaKey, reqW, reqH, false, false)
        );
      }
    }
    return map;
  }, [rows]);

  const getPreviewUrl = useCallback(
    (p: PhotoRecord) =>
      previewUrlByKey.get(p.mediaKey) ||
      (p.thumbUrl ? bridge.thumbProxyUrl(p.mediaKey, 512, 512, false, false) : ""),
    [previewUrlByKey]
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (idx) => {
      const r = rows[idx];
      if (!r) return 180;
      return r.type === "header" ? HEADER_HEIGHT : r.height + ROW_GAP;
    },
    overscan: 3,
  });

  useEffect(() => {
    if (isActive && containerWidth > 0) {
      virtualizer.measure();
    }
  }, [rows, containerWidth, isActive]);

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
    (p: PhotoRecord, origin?: LightboxOriginRect) => {
      const idx = items.findIndex((x) => x.mediaKey === p.mediaKey);
      if (idx !== -1) {
        setLightboxOrigin(origin ?? null);
        setLightboxIndex(idx);
      }
    },
    [items]
  );

  const selectedItems = useMemo(
    () => items.filter((i) => selected.has(i.mediaKey)),
    [items, selected]
  );
  const selectedSpaceConsuming = useMemo(
    () => selectedItems.filter((i) => i.takesUpSpace),
    [selectedItems]
  );
  const allSelectedFav = selectedItems.length > 0 && selectedItems.every((i) => i.isFavorite);
  const allSelectedArchived = selectedItems.length > 0 && selectedItems.every((i) => i.isArchived);

  const applyFavorite = async (targets: PhotoRecord[], targetFav: boolean) => {
    const dks = targets.map((t) => t.dedupKey).filter(Boolean);
    const mks = targets.map((t) => t.mediaKey);
    if (dks.length === 0) return;
    setBatchBusy(true);
    try {
      await bridge.setPhotoFavorite(dks, mks, targetFav);
      onToast?.(
        t(targetFav ? "photos.favoritedToast" : "photos.unfavoritedToast", {
          count: mks.length,
        })
      );
      setSelected(new Set());
      loadPage(0, false);
      onChanged();
    } catch (e) {
      onToast?.(t("photos.favoriteFailed", { error: String(e) }));
    } finally {
      setBatchBusy(false);
    }
  };

  const applyArchive = async (targets: PhotoRecord[], targetArchived: boolean) => {
    const dks = targets.map((t) => t.dedupKey).filter(Boolean);
    const mks = targets.map((t) => t.mediaKey);
    if (dks.length === 0) return;
    setBatchBusy(true);
    try {
      await bridge.setPhotoArchive(dks, mks, targetArchived);
      onToast?.(
        t(targetArchived ? "photos.archivedToast" : "photos.unarchivedToast", {
          count: mks.length,
        })
      );
      setSelected(new Set());
      loadPage(0, false);
      onChanged();
    } catch (e) {
      onToast?.(t("photos.archiveFailed", { error: String(e) }));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchFavorite = () => applyFavorite(selectedItems, !allSelectedFav);
  const handleBatchArchive = () => applyArchive(selectedItems, !allSelectedArchived);

  const handleExportCsv = () => {
    if (selectedItems.length === 0) return;
    const esc = (v: unknown) => {
      const s = String(v ?? "");
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = [
      "mediaKey",
      "dedupKey",
      "filename",
      "capturedIso",
      "uploadedIso",
      "width",
      "height",
      "sizeBytes",
      "spaceTaken",
      "takesUpSpace",
      "isOriginalQuality",
      "isVideo",
      "durationMs",
      "isFavorite",
      "isArchived",
      "albums",
    ];
    const rows = selectedItems.map((p) =>
      [
        p.mediaKey,
        p.dedupKey,
        p.filename,
        p.timestampMs > 0 ? new Date(p.timestampMs).toISOString() : "",
        p.creationTimestampMs > 0 ? new Date(p.creationTimestampMs).toISOString() : "",
        p.resWidth,
        p.resHeight,
        p.sizeBytes,
        p.spaceTaken,
        p.takesUpSpace ?? "",
        p.isOriginalQuality ?? "",
        p.isVideo,
        p.durationMs,
        p.isFavorite,
        p.isArchived,
        (p.albums || []).join(";"),
      ]
        .map(esc)
        .join(",")
    );
    const csv = `\uFEFF${header.join(",")}\r\n${rows.join("\r\n")}`;
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    a.href = url;
    a.download = `zeroquota-metadata-${stamp}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    onToast?.(t("photos.exportedCsv", { count: selectedItems.length }));
  };

  const handleBatchDateSave = async () => {
    if (!batchDateDraft) return;
    const ms = new Date(batchDateDraft).getTime();
    if (Number.isNaN(ms)) return;
    const targets = selectedItems.filter((p) => Boolean(p.dedupKey));
    if (targets.length === 0) return;
    const tzSec = -new Date().getTimezoneOffset() * 60;
    const tsSec = Math.floor(ms / 1000);
    setBatchBusy(true);
    let updated = 0;
    try {
      for (const p of targets) {
        await bridge.setPhotoTimestamp(p.dedupKey, tsSec, tzSec, p.mediaKey);
        updated += 1;
      }
      setBatchDateOpen(false);
      setBatchDateDraft("");
      onToast?.(t("photos.batchDateUpdated", { count: updated }));
      setSelected(new Set());
      setSelectMode(false);
      loadPage(0, false);
      onChanged();
    } catch (e) {
      onToast?.(t("photos.batchDateFailed", { error: String(e) }));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleTrashTargets = async (targets: PhotoRecord[]) => {
    const dks = targets.map((t) => t.dedupKey).filter(Boolean);
    const mks = targets.map((t) => t.mediaKey);
    if (dks.length === 0) return;
    await bridge.trashPhotos(dks, mks);
    onToast?.(t("photos.trashedToast", { count: mks.length }));
    setSelected(new Set());
    loadPage(0, false);
    onChanged();
  };

  const handleLockTargets = async (targets: PhotoRecord[]) => {
    const dks = targets.map((t) => t.dedupKey).filter(Boolean);
    const mks = targets.map((t) => t.mediaKey);
    if (dks.length === 0) return;
    try {
      await bridge.moveToLockedFolder(dks, mks);
      onToast?.(t("photos.lockedToast", { count: mks.length }));
      setSelected(new Set());
      loadPage(0, false);
      onChanged();
    } catch (e) {
      onToast?.(String(e));
    }
  };

  const handleReclaimTargets = async (targets: PhotoRecord[]) => {
    const mks = targets.map((t) => t.mediaKey);
    await bridge.startReclaim(mks.length > 0 ? mks : undefined);
    onToast?.(t("photos.reclaimQueuedToast", { count: mks.length }));
    setSelected(new Set());
    onChanged();
  };

  const handleRemoveFromAlbum = async (targets: PhotoRecord[]) => {
    if (!albumKey || targets.length === 0) return;
    const mks = targets.map((t) => t.mediaKey);
    try {
      await bridge.removeFromAlbum(albumKey, mks);
      onToast?.(t("photos.removedFromAlbumToast", { count: mks.length }));
      setSelected(new Set());
      loadInitial();
      onChanged();
    } catch (e) {
      onToast?.(t("photos.removeFromAlbumFailed", { error: String(e) }));
    }
  };

  const handleDownloadSingle = async (photo: PhotoRecord) => {
    if (!isTauri()) {
      window.open(bridge.originalDownloadUrl(photo.mediaKey), "_blank", "noopener,noreferrer");
      return;
    }
    const dest = await bridge.saveFile(photo.filename || `${photo.mediaKey}.jpg`);
    if (!dest) return;
    try {
      const bytes = await bridge.downloadPhotoOriginal(photo.mediaKey, dest);
      onToast?.(t("photos.downloadedToast", { size: formatBytes(bytes) }));
    } catch (e) {
      onToast?.(t("photos.downloadFailed", { error: String(e) }));
    }
  };

  const openPhotoContextMenu = useCallback(
    (
      e: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void },
      photo: PhotoRecord
    ) => {
      e.preventDefault?.();
      e.stopPropagation?.();
      const useSelection = selected.has(photo.mediaKey) && selected.size > 1;
      const targets = useSelection ? selectedItems : [photo];
      const allFav = targets.every((t) => t.isFavorite);
      const allArch = targets.every((t) => t.isArchived);
      const itemsList = [];

      if (!useSelection) {
        itemsList.push(
          {
            id: "open",
            label: t("common.open"),
            icon: <Maximize2 className="h-3.5 w-3.5" />,
            onSelect: () => handleOpenPhoto(photo),
          },
          {
            id: "select",
            label: selected.has(photo.mediaKey) ? t("common.deselect") : t("common.select"),
            icon: <CheckSquare className="h-3.5 w-3.5" />,
            onSelect: () => toggleSelect(photo.mediaKey, false),
          },
          { id: "sep-open", separator: true }
        );
      }

      itemsList.push(
        {
          id: "favorite",
          label: allFav ? t("photos.unfavorite") : t("photos.favorite"),
          icon: <Heart className={`h-3.5 w-3.5 ${allFav ? "fill-rose-400 text-rose-400" : ""}`} />,
          onSelect: () => void applyFavorite(targets, !allFav),
        },
        {
          id: "archive",
          label: allArch ? t("photos.unarchive") : t("photos.archive"),
          icon: <Archive className="h-3.5 w-3.5" />,
          onSelect: () => void applyArchive(targets, !allArch),
        },
        {
          id: "add-album",
          label: t("photos.addToAlbum"),
          icon: <FolderPlus className="h-3.5 w-3.5" />,
          onSelect: () => setAlbumModalKeys(targets.map((x) => x.mediaKey)),
        }
      );

      if (albumKey) {
        itemsList.push({
          id: "remove-album",
          label: t("photos.removeFromAlbum"),
          icon: <FolderMinus className="h-3.5 w-3.5" />,
          onSelect: () => setConfirmAction({ kind: "remove_from_album", targets }),
        });
      }

      if (!useSelection) {
        if (!photo.isVideo) {
          itemsList.push({
            id: "copy-image",
            label: t("photos.copyImage"),
            shortcut: "Ctrl+C",
            icon: <ImageIcon className="h-3.5 w-3.5" />,
            onSelect: () => {
              onToast?.(t("photos.copyingImage"));
              bridge
                .copyImageToClipboard(photo.mediaKey)
                .then(() => onToast?.(t("photos.copiedImage")))
                .catch((err) => onToast?.(t("photos.copyImageFailed", { error: String(err) })));
            },
          });
        }
        itemsList.push(
          {
            id: "download",
            label: t("photos.downloadOriginal"),
            icon: <Download className="h-3.5 w-3.5" />,
            onSelect: () => void handleDownloadSingle(photo),
          },
          {
            id: "copy-name",
            label: t("photos.copyFilename"),
            icon: <Copy className="h-3.5 w-3.5" />,
            onSelect: () => {
              void copyTextToClipboard(photo.filename || photo.mediaKey);
              onToast?.(t("photos.copiedFilename"));
            },
          }
        );
      }

      const spaceConsumingTargets = targets.filter((x) => x.takesUpSpace);
      if (spaceConsumingTargets.length > 0) {
        itemsList.push({
          id: "reclaim",
          label:
            spaceConsumingTargets.length < targets.length
              ? `${t("photos.reclaimStorage")} (${spaceConsumingTargets.length})`
              : t("photos.reclaimStorage"),
          icon: <Sparkles className="h-3.5 w-3.5 text-emerald-400" />,
          onSelect: () => setConfirmAction({ kind: "reclaim", targets: spaceConsumingTargets }),
        });
      }
      itemsList.push(
        {
          id: "lock",
          label: t("photos.moveToLocked"),
          icon: <Lock className="h-3.5 w-3.5 text-amber-400" />,
          onSelect: () => setConfirmAction({ kind: "lock", targets }),
        },
        { id: "sep-danger", separator: true },
        {
          id: "trash",
          label: t("photos.moveToTrash"),
          icon: <Trash2 className="h-3.5 w-3.5" />,
          danger: true,
          onSelect: () => setConfirmAction({ kind: "trash", targets }),
        }
      );

      setMenu({
        x: e.clientX,
        y: e.clientY,
        header: useSelection
          ? t("photos.selectedCount", { count: targets.length })
          : photo.filename || t("photos.photoFallback"),
        items: itemsList,
      });
    },
    [selected, selectedItems, albumKey, handleOpenPhoto, toggleSelect, onToast, t]
  );

  const { activeDrag, getCardDragProps, shouldSuppressClick } = useCloudDrag({
    enabled: items.length > 0 && !batchBusy,
    selectedKeys: selected,
    onSelectKey: (mk) => {
      setSelected(new Set([mk]));
      setLastSelectedKey(mk);
    },
    onAddSelectedKey: (mk) =>
      setSelected((prev) => {
        if (prev.has(mk)) return prev;
        const next = new Set(prev);
        next.add(mk);
        return next;
      }),
    onDropAction: (actionId, keys) => {
      const targets = items.filter((it) => keys.includes(it.mediaKey));
      if (targets.length === 0) return;
      if (actionId === "album") {
        setAlbumModalKeys(targets.map((x) => x.mediaKey));
      } else if (actionId === "favorite") {
        const allFav = targets.every((x) => x.isFavorite);
        void applyFavorite(targets, !allFav);
      } else if (actionId === "archive") {
        const allArch = targets.every((x) => x.isArchived);
        void applyArchive(targets, !allArch);
      } else if (actionId === "reclaim") {
        const sc = targets.filter((x) => x.takesUpSpace);
        if (sc.length > 0) setConfirmAction({ kind: "reclaim", targets: sc });
      } else if (actionId === "locked") {
        setConfirmAction({ kind: "lock", targets });
      } else if (actionId === "trash") {
        setConfirmAction({ kind: "trash", targets });
      } else if (actionId === "more") {
        openPhotoContextMenu(
          {
            clientX: Math.round(window.innerWidth / 2),
            clientY: Math.round(window.innerHeight - 120),
          },
          targets[0]
        );
      }
    },
  });

  const dragHasSpaceConsuming = useMemo(() => {
    if (!activeDrag) return false;
    return items.some((it) => activeDrag.keys.includes(it.mediaKey) && Boolean(it.takesUpSpace));
  }, [activeDrag, items]);

  const dockActions = useMemo<CloudDockAction[]>(() => {
    const list: CloudDockAction[] = [
      { id: "album", label: t("drag.album"), icon: <FolderPlus className="h-4 w-4" />, tone: "sky" },
      { id: "favorite", label: t("drag.favorite"), icon: <Heart className="h-4 w-4" />, tone: "rose" },
      { id: "archive", label: t("drag.archive"), icon: <Archive className="h-4 w-4" />, tone: "neutral" },
    ];
    if (dragHasSpaceConsuming) {
      list.push({
        id: "reclaim",
        label: t("drag.reclaim"),
        icon: <Sparkles className="h-4 w-4" />,
        tone: "emerald",
      });
    }
    list.push(
      { id: "locked", label: t("drag.locked"), icon: <Lock className="h-4 w-4" />, tone: "amber" },
      { id: "trash", label: t("drag.trash"), icon: <Trash2 className="h-4 w-4" />, tone: "rose" },
      { id: "more", label: t("drag.more"), icon: <MoreHorizontal className="h-4 w-4" />, tone: "neutral" }
    );
    return list;
  }, [dragHasSpaceConsuming, t]);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-x-hidden">
      {/* Slim Always-Visible Control Strip */}
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-950/75 px-3 sm:px-5 py-1.5">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            data-tour="photos-filters"
            onClick={() => setToolbarExpanded((v) => !v)}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
              toolbarExpanded || activeToolbarFilterCount > 0
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
            <span>{t("ui.searchAndFilters")}</span>
            {activeToolbarFilterCount > 0 && (
              <span className="rounded-full bg-emerald-500 px-1.5 text-[10px] font-bold text-zinc-950">
                {activeToolbarFilterCount}
              </span>
            )}
            {toolbarExpanded ? (
              <ChevronUp className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            )}
          </button>

          {!toolbarExpanded && mode !== "all" && (
            <span className="truncate rounded-md bg-zinc-900 border border-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300">
              {t(MODES.find((m) => m.id === mode)?.labelKey || "photos.mode.all")}
            </span>
          )}
          {!toolbarExpanded && search.trim() && (
            <span className="truncate max-w-[110px] sm:max-w-[180px] rounded-md bg-zinc-900 border border-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300">
              “{search.trim()}”
            </span>
          )}
          {!toolbarExpanded && total > 0 && mode === "all" && !search.trim() && (
            <span className="truncate text-[11px] text-zinc-500 tabular-nums">
              {t("photos.itemsCountBadge", { count: total })}
            </span>
          )}
          {!toolbarExpanded && hasAnyFilter && (
            <button
              type="button"
              onClick={resetAllFilters}
              className="inline-flex shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
              title={t("photos.resetFilters")}
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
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
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition cursor-pointer ${
              selectMode || selected.size > 0
                ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
            }`}
            title={selectMode ? t("photos.exitSelectMode") : t("photos.selectMode")}
          >
            <CheckSquare className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden sm:inline">
              {selectMode ? t("photos.exitSelectMode") : t("photos.selectMode")}
            </span>
          </button>
          {!toolbarExpanded ? (
            <button
              type="button"
              onClick={() => {
                setToolbarExpanded(true);
                window.setTimeout(() => searchInputRef.current?.focus(), 40);
              }}
              className="inline-flex items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-300 hover:bg-zinc-800 cursor-pointer"
              title={t("photos.searchPlaceholder")}
            >
              <Search className="h-3.5 w-3.5" />
            </button>
          ) : total > 0 ? (
            <span className="hidden sm:inline text-[11px] text-zinc-500 tabular-nums">
              {t("photos.itemsCountBadge", { count: total })}
            </span>
          ) : null}
        </div>
      </div>

      <Collapsible open={toolbarExpanded}>
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 bg-zinc-950/60 px-3 sm:px-5 py-2.5 sm:py-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {MODES.map((m) => {
            const Icon = m.icon;
            return (
              <button
                key={m.id}
                onClick={() => setMode(m.id)}
                className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] sm:text-xs font-medium transition cursor-pointer ${
                  mode === m.id
                    ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                    : "bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                {t(m.labelKey)}
              </button>
            );
          })}
        </div>

        <div className="flex w-full sm:w-auto sm:ml-auto flex-wrap items-center gap-2">
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as NonNullable<PhotoFilter["sortBy"]>)}
            className="min-w-0 max-w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none"
          >
            <option value="newest">{t("photos.sort.newest")}</option>
            <option value="oldest">{t("photos.sort.oldest")}</option>
            <option value="largest">{t("photos.sort.largest")}</option>
            <option value="smallest">{t("photos.sort.smallest")}</option>
            <option value="longest">{t("photos.sort.longest")}</option>
            <option value="recently_uploaded">{t("photos.sort.recently_uploaded")}</option>
            <option value="name_asc">{t("photos.sort.name_asc")}</option>
          </select>

          <select
            value={noAlbumOnly ? "__none__" : albumKey}
            onChange={(e) => {
              if (e.target.value === "__none__") {
                setNoAlbumOnly(true);
                setAlbumKey("");
              } else {
                setNoAlbumOnly(false);
                setAlbumKey(e.target.value);
              }
            }}
            className="min-w-0 max-w-[160px] rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none"
          >
            <option value="">{t("photos.allAlbums")}</option>
            <option value="__none__">{t("photos.notInAnyAlbum")}</option>
            {albums.map((a) => (
              <option key={a.albumKey} value={a.albumKey}>
                {a.title} ({a.itemCount})
              </option>
            ))}
          </select>

          <div className="relative min-w-0 flex-1 sm:flex-initial">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              ref={searchInputRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && loadPage(0, false)}
              placeholder={t("photos.searchPlaceholder")}
              className="w-full sm:w-44 rounded-lg border border-zinc-800 bg-zinc-900 py-1.5 pl-8 pr-2.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
            />
          </div>

          <button
            type="button"
            onClick={() => setFiltersOpen((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition cursor-pointer ${
              filtersOpen || activeAdvancedCount > 0
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>{t("photos.filtersBtn")}</span>
            {activeAdvancedCount > 0 && (
              <span className="rounded-full bg-emerald-500 px-1.5 text-[10px] font-bold text-zinc-950">
                {activeAdvancedCount}
              </span>
            )}
          </button>

          {hasAnyFilter && (
            <button
              type="button"
              onClick={resetAllFilters}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
              title={t("photos.resetFilters")}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t("photos.resetFilters")}</span>
            </button>
          )}
        </div>
      </div>
      </Collapsible>

      <Collapsible open={toolbarExpanded && filtersOpen}>
        <div className="border-b border-zinc-800/80 bg-zinc-950/85 px-3 sm:px-5 py-3 text-xs space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-2.5">
            <label className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.mediaType")}</span>
              <select
                value={mediaType}
                onChange={(e) => setMediaType(e.target.value as NonNullable<PhotoFilter["mediaType"]>)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none"
              >
                <option value="">{t("photos.filter.any")}</option>
                <option value="photo">{t("photos.filter.photo")}</option>
                <option value="video">{t("photos.filter.video")}</option>
                <option value="live">{t("photos.filter.live")}</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.quality")}</span>
              <select
                value={quality}
                onChange={(e) => setQuality(e.target.value as NonNullable<PhotoFilter["quality"]>)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none"
              >
                <option value="">{t("photos.filter.any")}</option>
                <option value="original">{t("photos.filter.original")}</option>
                <option value="storage_saver">{t("photos.filter.storage_saver")}</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.ownership")}</span>
              <select
                value={owned}
                onChange={(e) => setOwned(e.target.value as NonNullable<PhotoFilter["owned"]>)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none"
              >
                <option value="">{t("photos.filter.any")}</option>
                <option value="owned">{t("photos.filter.owned")}</option>
                <option value="shared">{t("photos.filter.shared")}</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.orientation")}</span>
              <select
                value={orientation}
                onChange={(e) => setOrientation(e.target.value as NonNullable<PhotoFilter["orientation"]>)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none"
              >
                <option value="">{t("photos.filter.any")}</option>
                <option value="landscape">{t("photos.filter.landscape")}</option>
                <option value="portrait">{t("photos.filter.portrait")}</option>
                <option value="square">{t("photos.filter.square")}</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.format")}</span>
              <select
                value={fileExt}
                onChange={(e) => setFileExt(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none"
              >
                <option value="">{t("photos.filter.any")}</option>
                <option value="jpg">JPG / JPEG</option>
                <option value="png">PNG</option>
                <option value="heic">HEIC</option>
                <option value="webp">WEBP</option>
                <option value="gif">GIF</option>
                <option value="mp4">MP4</option>
                <option value="mov">MOV</option>
                <option value="raw">RAW (DNG/CR2/ARW/NEF)</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.dateField")}</span>
              <select
                value={dateField}
                onChange={(e) => setDateField(e.target.value as "taken" | "uploaded")}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none"
              >
                <option value="taken">{t("photos.filter.taken")}</option>
                <option value="uploaded">{t("photos.filter.uploaded")}</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.dateFrom")}</span>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.dateTo")}</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 outline-none"
              />
            </label>

            <div className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.sizeMb")}</span>
              <div className="flex items-center gap-1.5">
                <input
                  value={minMb}
                  onChange={(e) => setMinMb(e.target.value)}
                  placeholder={t("photos.minMb")}
                  className="w-1/2 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none"
                />
                <input
                  value={maxMb}
                  onChange={(e) => setMaxMb(e.target.value)}
                  placeholder={t("photos.maxMb")}
                  className="w-1/2 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none"
                />
              </div>
            </div>

            <div className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.durationSec")}</span>
              <div className="flex items-center gap-1.5">
                <input
                  value={minDurSec}
                  onChange={(e) => setMinDurSec(e.target.value)}
                  placeholder={t("photos.filter.minSec")}
                  className="w-1/2 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none"
                />
                <input
                  value={maxDurSec}
                  onChange={(e) => setMaxDurSec(e.target.value)}
                  placeholder={t("photos.filter.maxSec")}
                  className="w-1/2 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none"
                />
              </div>
            </div>

            <div className="space-y-1">
              <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t("photos.filter.minRes")}</span>
              <div className="flex items-center gap-1.5">
                <input
                  value={minW}
                  onChange={(e) => setMinW(e.target.value)}
                  placeholder={t("photos.filter.minW")}
                  className="w-1/2 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none"
                />
                <input
                  value={minH}
                  onChange={(e) => setMinH(e.target.value)}
                  placeholder={t("photos.filter.minH")}
                  className="w-1/2 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-1 border-t border-zinc-800/60">
            <label className="inline-flex items-center gap-2 text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={favoritesOnly}
                onChange={(e) => setFavoritesOnly(e.target.checked)}
              />
              {t("photos.filter.favoritesOnly")}
            </label>
            <label className="inline-flex items-center gap-2 text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={excludeArchived}
                onChange={(e) => setExcludeArchived(e.target.checked)}
              />
              {t("photos.filter.excludeArchived")}
            </label>
            <label className="inline-flex items-center gap-2 text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={noAlbumOnly}
                onChange={(e) => {
                  setNoAlbumOnly(e.target.checked);
                  if (e.target.checked) setAlbumKey("");
                }}
              />
              {t("photos.filter.noAlbumOnly")}
            </label>
          </div>
        </div>
      </Collapsible>

      {selected.size > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-500/10 px-4 sm:px-5 py-2 text-xs zq-animate-toast">
          <span className="font-medium text-emerald-200">
            {t("photos.selectedCount", { count: selected.size })}
          </span>
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            <button
              disabled={batchBusy}
              onClick={handleBatchFavorite}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              <Heart className={`h-3.5 w-3.5 ${allSelectedFav ? "fill-rose-400 text-rose-400" : ""}`} />
              {allSelectedFav ? t("photos.unfavorite") : t("photos.favorite")}
            </button>
            <button
              disabled={batchBusy}
              onClick={handleBatchArchive}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              <Archive className="h-3.5 w-3.5" />
              {allSelectedArchived ? t("photos.unarchive") : t("photos.archive")}
            </button>
            <button
              disabled={batchBusy}
              onClick={() => setAlbumModalKeys(Array.from(selected))}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              <FolderPlus className="h-3.5 w-3.5" /> {t("photos.album")}
            </button>
            {albumKey && (
              <button
                disabled={batchBusy}
                onClick={() => setConfirmAction({ kind: "remove_from_album", targets: selectedItems })}
                className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                <FolderMinus className="h-3.5 w-3.5" /> {t("photos.remove")}
              </button>
            )}
            {selectedSpaceConsuming.length > 0 && (
              <button
                disabled={batchBusy}
                onClick={() => setConfirmAction({ kind: "reclaim", targets: selectedSpaceConsuming })}
                className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-2.5 py-1 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5" />{" "}
                {selectedSpaceConsuming.length < selectedItems.length
                  ? `${t("photos.reclaimStorage")} (${selectedSpaceConsuming.length})`
                  : t("photos.reclaimStorage")}
              </button>
            )}
            <button
              disabled={batchBusy}
              onClick={() => {
                setBatchDateDraft(new Date().toISOString().slice(0, 16));
                setBatchDateOpen(true);
              }}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              <Calendar className="h-3.5 w-3.5" /> {t("photos.batchEditDate")}
            </button>
            <button
              disabled={batchBusy}
              onClick={handleExportCsv}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" /> {t("photos.exportCsv")}
            </button>
            <button
              disabled={batchBusy}
              onClick={() => setConfirmAction({ kind: "lock", targets: selectedItems })}
              className="flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-50 cursor-pointer"
            >
              <Lock className="h-3.5 w-3.5" /> {t("photos.moveToLocked")}
            </button>
            <button
              disabled={batchBusy}
              onClick={() => setConfirmAction({ kind: "trash", targets: selectedItems })}
              className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" /> {t("photos.moveToTrash")}
            </button>
            <button
              onClick={() => {
                setSelected(new Set());
                setSelectMode(false);
              }}
              className="px-2 py-1 text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              {t("common.clear")}
            </button>
          </div>
        </div>
      )}

      <div
        ref={parentRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain px-3 sm:px-5 pt-3 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:pb-6"
      >
        {loading && items.length === 0 ? (
          <div className="space-y-3">
            <div className="h-4 w-28 rounded zq-skeleton" />
            {[
              [1.8, 0.52, 1.75, 1.45],
              [0.52, 0.52, 0.52, 2.05],
              [1.33, 1.77, 0.65, 1.5],
            ].map((ratios, rIdx) => {
              const sum = ratios.reduce((a, b) => a + b, 0);
              return (
                <div key={rIdx} className="flex gap-1" style={{ height: `${targetRowHeightFor(containerWidth)}px` }}>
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
        ) : items.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2 text-center">
            <p className="text-sm font-medium text-zinc-300">{t("photos.emptyTitle")}</p>
            <p className="text-xs text-zinc-500">
              {t("photos.emptyDescBefore")} <strong>{t("topbar.syncLibrary")}</strong>{" "}
              {t("photos.emptyDescAfter")}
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
                      {row.tiles.map((t) => (
                        <PhotoTile
                          key={t.photo.mediaKey}
                          photo={t.photo}
                          tileWidth={t.width}
                          tileHeight={t.height}
                          isSelected={selected.has(t.photo.mediaKey)}
                          selectMode={selectMode || selected.size > 0}
                          getCardDragProps={getCardDragProps}
                          shouldSuppressClick={shouldSuppressClick}
                          onOpen={handleOpenPhoto}
                          onToggleSelect={toggleSelect}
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

      <div className="flex items-center justify-between border-t border-zinc-800/80 px-4 sm:px-5 py-1.5 text-[11px] text-zinc-500">
        <span>
          {t("photos.loadedOf", { loaded: items.length, total })}
        </span>
        {loadingMore ? (
          <span className="flex items-center gap-1.5 text-zinc-400">
            <Loader2 className="h-3 w-3 animate-spin" /> {t("photos.loadingMore")}
          </span>
        ) : items.length < total ? (
          <button
            onClick={() => loadPage(items.length, true)}
            className="text-emerald-400 hover:text-emerald-300 cursor-pointer"
          >
            {t("photos.loadNext", { count: Math.min(PAGE_SIZE, total - items.length) })}
          </button>
        ) : null}
      </div>

      {lightboxIndex !== null && items[lightboxIndex] && (
        <Lightbox
          photos={items}
          currentIndex={lightboxIndex}
          originRect={lightboxOrigin}
          getPreviewUrl={getPreviewUrl}
          onNavigate={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onTrash={async (p) => {
            if (!p.dedupKey) return;
            await bridge.trashPhotos([p.dedupKey], [p.mediaKey]);
            onToast?.(t("photos.trashedOneToast"));
            setLightboxIndex(null);
            loadPage(0, false);
            onChanged();
          }}
          onReclaim={async (p) => {
            await bridge.startReclaim([p.mediaKey]);
            onToast?.(t("photos.reclaimQueuedOneToast"));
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
        open={albumModalKeys !== null}
        mediaKeys={albumModalKeys || []}
        onClose={() => setAlbumModalKeys(null)}
        onAdded={(albumName) => {
          onToast?.(
            t("photos.addedToAlbumToast", {
              count: (albumModalKeys || []).length,
              album: albumName,
            })
          );
          setAlbumModalKeys(null);
          setSelected(new Set());
          loadInitial();
          onChanged();
        }}
      />

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
      <CloudActionDock drag={activeDrag} actions={dockActions} />

      <ConfirmDialog
        open={confirmAction?.kind === "trash"}
        title={t("photos.confirmTrashTitle", { count: confirmAction?.targets.length || 0 })}
        description={t("photos.confirmTrashDesc")}
        confirmLabel={t("photos.confirmTrashBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmAction(null)}
        onConfirm={async () => {
          const targets = confirmAction?.targets || [];
          setConfirmAction(null);
          await handleTrashTargets(targets);
        }}
      />

      <ConfirmDialog
        open={confirmAction?.kind === "lock"}
        title={t("photos.confirmLockTitle", { count: confirmAction?.targets.length || 0 })}
        description={t("photos.confirmLockDesc")}
        confirmLabel={t("photos.confirmLockBtn")}
        cancelLabel={t("common.no")}
        danger={false}
        onCancel={() => setConfirmAction(null)}
        onConfirm={async () => {
          const targets = confirmAction?.targets || [];
          setConfirmAction(null);
          await handleLockTargets(targets);
        }}
      />

      <ConfirmDialog
        open={confirmAction?.kind === "remove_from_album"}
        title={t("photos.confirmRemoveAlbumTitle", { count: confirmAction?.targets.length || 0 })}
        description={t("photos.confirmRemoveAlbumDesc")}
        confirmLabel={t("photos.confirmRemoveAlbumBtn")}
        cancelLabel={t("common.no")}
        danger={false}
        onCancel={() => setConfirmAction(null)}
        onConfirm={async () => {
          const targets = confirmAction?.targets || [];
          setConfirmAction(null);
          await handleRemoveFromAlbum(targets);
        }}
      />

      <ConfirmDialog
        open={confirmAction?.kind === "reclaim"}
        title={t("photos.confirmReclaimTitle", { count: confirmAction?.targets.length || 0 })}
        description={t("photos.confirmReclaimDesc")}
        confirmLabel={t("photos.confirmReclaimBtn")}
        cancelLabel={t("common.no")}
        danger={false}
        onCancel={() => setConfirmAction(null)}
        onConfirm={async () => {
          const targets = confirmAction?.targets || [];
          setConfirmAction(null);
          await handleReclaimTargets(targets);
        }}
      />

      {batchDateOpen && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm zq-animate-fade"
          onClick={() => !batchBusy && setBatchDateOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="zq-animate-scale w-full max-w-sm rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4 shadow-2xl"
          >
            <div>
              <h3 className="text-sm font-semibold text-zinc-100">
                {t("photos.batchDateTitle", { count: selectedItems.length })}
              </h3>
              <p className="mt-1 text-xs text-zinc-400">{t("photos.batchDateDesc")}</p>
            </div>
            <input
              type="datetime-local"
              value={batchDateDraft}
              onChange={(e) => setBatchDateDraft(e.target.value)}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => setBatchDateOpen(false)}
                className="rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                disabled={batchBusy || !batchDateDraft}
                onClick={() => void handleBatchDateSave()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
              >
                {batchBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {t("common.save")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
