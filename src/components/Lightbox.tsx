import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlignLeft,
  Archive,
  Calendar,
  Camera,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileArchive,
  Film,
  Folder,
  FolderPlus,
  HardDrive,
  Heart,
  Image as ImageIcon,
  Info,
  KeyRound,
  Loader2,
  MapPin,
  Maximize2,
  MoreVertical,
  Pencil,
  Play,
  RotateCcw,
  RotateCw,
  ScanSearch,
  Share2,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Trash2,
  Unlock,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { formatBytes, formatDate, formatDuration } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { useMediaGestures } from "../lib/touchGestures";
import type { PhotoRecord, RichMediaDetails } from "../lib/types";
import { isDesktopViewport } from "../lib/viewport";
import { ConfirmDialog } from "./ConfirmDialog";
import { AddToAlbumModal } from "./AddToAlbumModal";
import { ContextMenu, type ContextMenuState } from "./ContextMenu";
import { ShareMediaModal, type ShareMediaTarget } from "./ShareMediaModal";

const PhotoEditorModal = lazy(() =>
  import("./PhotoEditorModal").then((m) => ({ default: m.PhotoEditorModal }))
);

export interface LightboxOriginRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface LightboxProps {
  photos: PhotoRecord[];
  currentIndex: number;
  mode?: "library" | "trash" | "locked";
  originRect?: LightboxOriginRect | null;
  getPreviewUrl?: (p: PhotoRecord) => string;
  onNavigate: (index: number) => void;
  onClose: () => void;
  onTrash?: (p: PhotoRecord) => void;
  onReclaim?: (p: PhotoRecord) => void;
  onScanQuota?: (p: PhotoRecord) => Promise<void> | void;
  onRestore?: (p: PhotoRecord) => void;
  onDeletePermanent?: (p: PhotoRecord) => void;
  onUnlock?: (p: PhotoRecord) => void;
  onChanged: () => void;
  onToast?: (msg: string) => void;
}

function toDatetimeLocalValue(ms: number): string {
  if (!ms || ms <= 0) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function computeRotatedFitScale(
  stageW: number,
  stageH: number,
  natW: number,
  natH: number,
  rotation: number
): number {
  if (Math.abs(rotation % 180) !== 90 || stageW <= 0 || stageH <= 0 || natW <= 0 || natH <= 0) {
    return 1;
  }
  const s0 = Math.min(stageW / natW, stageH / natH);
  const s90 = Math.min(stageW / natH, stageH / natW);
  return s0 > 0 ? s90 / s0 : 1;
}

export function Lightbox({
  photos,
  currentIndex,
  mode = "library",
  originRect,
  getPreviewUrl,
  onNavigate,
  onClose,
  onTrash,
  onReclaim,
  onScanQuota,
  onRestore,
  onDeletePermanent,
  onUnlock,
  onChanged,
  onToast,
}: LightboxProps) {
  const { lang, t } = useI18n();
  const photo = photos[currentIndex];
  const [details, setDetails] = useState<RichMediaDetails | null>(null);
  const [loadingDetails, setLoadingDetails] = useState(true);
  const [previewLoaded, setPreviewLoaded] = useState(false);
  const [previewErrored, setPreviewErrored] = useState(false);
  const [fullLoaded, setFullLoaded] = useState(false);
  const [fullErrored, setFullErrored] = useState(false);
  const [localErrored, setLocalErrored] = useState(false);
  const [fullRetryNonce, setFullRetryNonce] = useState(0);
  const [shareTarget, setShareTarget] = useState<ShareMediaTarget | null>(null);
  const previewImgRef = useRef<HTMLImageElement>(null);
  const fullImgRef = useRef<HTMLImageElement>(null);
  const [playingVideo, setPlayingVideo] = useState(false);
  const [videoLoading, setVideoLoading] = useState(false);
  const [videoError, setVideoError] = useState("");
  const [videoRetryNonce, setVideoRetryNonce] = useState(0);
  const [showInfo, setShowInfo] = useState(() => isDesktopViewport());
  const [confirmKind, setConfirmKind] = useState<null | "trash" | "reclaim" | "restore" | "delete" | "unlock">(null);
  const [copyingImage, setCopyingImage] = useState(false);
  const [scanningQuota, setScanningQuota] = useState(false);
  const [favBusy, setFavBusy] = useState(false);
  const [archBusy, setArchBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState<null | "trash" | "reclaim" | "restore" | "delete" | "unlock">(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [stageReady, setStageReady] = useState(false);
  const [closing, setClosing] = useState(false);
  const [navDir, setNavDir] = useState<"next" | "prev" | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const prevIdxRef = useRef(currentIndex);

  useEffect(() => {
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setStageReady(true));
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (currentIndex > prevIdxRef.current) setNavDir("next");
    else if (currentIndex < prevIdxRef.current) setNavDir("prev");
    prevIdxRef.current = currentIndex;
  }, [currentIndex]);

  const requestClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      onClose();
    }, 170);
  }, [closing, onClose]);

  const heroTransform = (() => {
    if (originRect && originRect.width > 0 && originRect.height > 0 && typeof window !== "undefined") {
      const cx = originRect.left + originRect.width / 2;
      const cy = originRect.top + originRect.height / 2;
      const dx = cx - window.innerWidth / 2;
      const dy = cy - window.innerHeight / 2;
      const s = Math.max(
        0.18,
        Math.min(0.9, Math.min(originRect.width / (window.innerWidth * 0.6), originRect.height / (window.innerHeight * 0.7)))
      );
      return `translate(${dx}px, ${dy}px) scale(${s})`;
    }
    return "translate(0px, 14px) scale(0.92)";
  })();

  const stageOpenStyle = {
    transform: stageReady && !closing ? "translate(0px, 0px) scale(1)" : heroTransform,
    opacity: stageReady && !closing ? 1 : 0,
    transition: closing
      ? "transform 170ms cubic-bezier(0.4, 0, 1, 1), opacity 160ms ease-in"
      : "transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease-out",
  };
  const [albumModalOpen, setAlbumModalOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);

  // Local optimistic state for favorite / archive
  const [isFav, setIsFav] = useState(false);
  const [isArch, setIsArch] = useState(false);

  // Inline description & date editing
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState("");
  const [editingDate, setEditingDate] = useState(false);
  const [dateDraft, setDateDraft] = useState("");
  const [savingMeta, setSavingMeta] = useState(false);

  // Zoom, Pan & Rotation state
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [rotation, setRotation] = useState(0);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [mediaNatSize, setMediaNatSize] = useState({ width: 0, height: 0 });

  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex < photos.length - 1;
  const normRotation = ((rotation % 360) + 360) % 360;

  const resetZoom = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setRotation(0);
  }, []);

  const rotateLeft = useCallback(() => setRotation((r) => r - 90), []);
  const rotateRight = useCallback(() => setRotation((r) => r + 90), []);

  const changeZoom = useCallback((next: number) => {
    const clamped = Math.min(5, Math.max(1, Math.round(next * 100) / 100));
    setZoom(clamped);
    if (clamped <= 1) setPan({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    if (!photo) return;
    setDetails(null);
    setPreviewLoaded(false);
    setPreviewErrored(false);
    setFullLoaded(false);
    setFullErrored(false);
    setLocalErrored(false);
    setFullRetryNonce(0);
    setPlayingVideo(false);
    setVideoLoading(false);
    setVideoError("");
    setVideoRetryNonce(0);
    setLoadingDetails(true);
    setEditingDesc(false);
    setEditingDate(false);
    setIsFav(photo.isFavorite);
    setIsArch(photo.isArchived);
    setMediaNatSize({ width: 0, height: 0 });
    resetView();

    let cancelled = false;
    bridge
      .getPhotoDetails(photo.mediaKey)
      .then((d) => {
        if (cancelled) return;
        setDetails(d);
        setIsFav(d.isFavorite);
        setIsArch(d.isArchived);
        setDescDraft(d.description || "");
        setDateDraft(toDatetimeLocalValue(d.timestampMs || photo.timestampMs));
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingDetails(false);
      });
    return () => {
      cancelled = true;
    };
  }, [photo?.mediaKey, resetView]);

  // Preload next image and warm next photo details for instant navigation.
  useEffect(() => {
    if (!photo) return;
    let preloaded: HTMLImageElement | null = null;
    const timer = window.setTimeout(() => {
      const next = photos[currentIndex + 1];
      if (next && !next.isVideo) {
        preloaded = new Image();
        preloaded.decoding = "async";
        preloaded.src = bridge.thumbProxyUrl(next.mediaKey, 2048, 2048, false, true);
      }
      if (next) {
        void bridge.getPhotoDetails(next.mediaKey).catch(() => {});
      }
    }, 300);
    return () => {
      window.clearTimeout(timer);
      if (preloaded) {
        preloaded.src = "";
        preloaded = null;
      }
    };
  }, [currentIndex, photo?.mediaKey, photos]);

  const toggleFavorite = useCallback(async () => {
    if (!photo || favBusy) return;
    const dk = details?.dedupKey || photo.dedupKey;
    if (!dk) return;
    const next = !isFav;
    setIsFav(next);
    setFavBusy(true);
    try {
      await bridge.setPhotoFavorite([dk], [photo.mediaKey], next);
      onChanged();
    } catch (e) {
      setIsFav(!next);
      onToast?.(t("photos.favoriteFailed", { error: String(e) }));
    } finally {
      setFavBusy(false);
    }
  }, [photo, favBusy, details?.dedupKey, isFav, onChanged, onToast, t]);

  const toggleArchive = useCallback(async () => {
    if (!photo || archBusy) return;
    const dk = details?.dedupKey || photo.dedupKey;
    if (!dk) return;
    const next = !isArch;
    setIsArch(next);
    setArchBusy(true);
    try {
      await bridge.setPhotoArchive([dk], [photo.mediaKey], next);
      onToast?.(t(next ? "photos.archivedToast" : "photos.unarchivedToast", { count: 1 }));
      onChanged();
    } catch (e) {
      setIsArch(!next);
      onToast?.(t("photos.archiveFailed", { error: String(e) }));
    } finally {
      setArchBusy(false);
    }
  }, [photo, archBusy, details?.dedupKey, isArch, onChanged, onToast, t]);

  const handleCopyImage = useCallback(async () => {
    if (!photo || photo.isVideo || copyingImage) return;
    setCopyingImage(true);
    onToast?.(t("photos.copyingImage"));
    try {
      await bridge.copyImageToClipboard(photo.mediaKey);
      onToast?.(t("photos.copiedImage"));
    } catch (e) {
      onToast?.(t("photos.copyImageFailed", { error: String(e) }));
    } finally {
      setCopyingImage(false);
    }
  }, [photo, copyingImage, onToast, t]);

  // Keyboard shortcuts (ignored when typing in inputs)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (confirmKind || albumModalOpen || editorOpen) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
        const sel = window.getSelection()?.toString();
        if (!sel && photo && !(details?.isVideo ?? photo.isVideo)) {
          e.preventDefault();
          void handleCopyImage();
        }
        return;
      }

      if (e.key === "Escape") requestClose();
      else if (e.key === "ArrowLeft" && hasPrev) {
        setNavDir("prev");
        onNavigate(currentIndex - 1);
      } else if (e.key === "ArrowRight" && hasNext) {
        setNavDir("next");
        onNavigate(currentIndex + 1);
      } else if (e.key === "+" || e.key === "=") changeZoom(zoom + 0.5);
      else if (e.key === "-") changeZoom(zoom - 0.5);
      else if (e.key === "0") resetView();
      else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        if (e.shiftKey) rotateLeft();
        else rotateRight();
      }
      else if (e.key.toLowerCase() === "f" && mode === "library") toggleFavorite();
      else if (e.key.toLowerCase() === "e" && mode === "library" && photo && !(details?.isVideo ?? photo.isVideo)) {
        e.preventDefault();
        setEditorOpen(true);
      }
      else if (e.key.toLowerCase() === "i") setShowInfo((s) => !s);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    confirmKind,
    albumModalOpen,
    editorOpen,
    requestClose,
    hasPrev,
    hasNext,
    currentIndex,
    onNavigate,
    zoom,
    changeZoom,
    resetView,
    rotateLeft,
    rotateRight,
    toggleFavorite,
    handleCopyImage,
    photo,
    details?.isVideo,
    mode,
  ]);

  const hasLocalSource = Boolean(photo?.localPath && photo.localPath.trim().length > 0 && !localErrored);
  const localUrl = photo?.localPath ? bridge.localMediaUrl(photo.localPath, false) : "";
  const hasCloudKey = Boolean(photo?.mediaKey && photo.mediaKey.trim().length > 0);
  const previewUrl = photo
    ? getPreviewUrl
      ? getPreviewUrl(photo)
      : photo.thumbUrl
      ? bridge.thumbProxyUrl(photo.mediaKey, 512, 512, false, false)
      : ""
    : "";
  const cloudFullUrl =
    photo && hasCloudKey ? bridge.thumbProxyUrl(photo.mediaKey, 2048, 2048, false, true) : "";
  const photoFullUrl = hasLocalSource ? localUrl : cloudFullUrl;

  useLayoutEffect(() => {
    if (previewUrl && previewImgRef.current?.complete && previewImgRef.current.naturalWidth > 0) {
      setPreviewLoaded(true);
    }
  }, [photo?.mediaKey, previewUrl]);

  useLayoutEffect(() => {
    if (photo && !photo.isVideo && fullImgRef.current?.complete && fullImgRef.current.naturalWidth > 0) {
      setFullLoaded(true);
    }
  }, [photo?.mediaKey, photo?.isVideo, photoFullUrl]);

  useEffect(() => {
    const fullImg = fullImgRef.current;
    const previewImg = previewImgRef.current;
    return () => {
      if (fullImg) {
        fullImg.src = "";
        fullImg.removeAttribute("src");
      }
      if (previewImg) {
        previewImg.src = "";
        previewImg.removeAttribute("src");
      }
    };
  }, []);

  const isVideoNow = photo ? Boolean(photo.isVideo || details?.isVideo) : false;
  const { stageRef, isInteracting, handlers: gestureHandlers } = useMediaGestures({
    enabled: Boolean(photo && !(isVideoNow && playingVideo)),
    allowZoom: !isVideoNow,
    zoom,
    pan,
    minZoom: 1,
    maxZoom: 5,
    setZoom: changeZoom,
    setPan,
    resetZoom,
    onSwipePrev: hasPrev
      ? () => {
          setNavDir("prev");
          onNavigate(currentIndex - 1);
        }
      : undefined,
    onSwipeNext: hasNext
      ? () => {
          setNavDir("next");
          onNavigate(currentIndex + 1);
        }
      : undefined,
    onSwipeDownClose: requestClose,
  });

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const style = window.getComputedStyle(el);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      setStageSize({
        width: Math.max(0, el.clientWidth - padX),
        height: Math.max(0, el.clientHeight - padY),
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [stageRef, showInfo, photo?.mediaKey]);

  if (!photo) return null;

  const fullUrl = photoFullUrl;
  const cloudVideoUrl = hasCloudKey ? bridge.mediaStreamUrl(photo.mediaKey) : "";
  const videoUrl = hasLocalSource ? localUrl : cloudVideoUrl;

  const filename =
    details?.filename && !(photo.isVideo && !details.isVideo && /\.(jpe?g)$/i.test(details.filename))
      ? details.filename
      : photo.filename || photo.mediaKey;
  const width = details?.resWidth || photo.resWidth;
  const height = details?.resHeight || photo.resHeight;
  const sizeBytes = details?.sizeBytes || photo.sizeBytes;
  const takesUpSpace = details?.takesUpSpace ?? photo.takesUpSpace;
  const quotaState: "uses_space" | "zero_quota" | "unknown" =
    takesUpSpace === true ? "uses_space" : takesUpSpace === false ? "zero_quota" : "unknown";
  const spaceTaken = details?.spaceTaken || photo.spaceTaken || sizeBytes;

  const handleScanSingleQuota = async () => {
    if (!onScanQuota || scanningQuota) return;
    setScanningQuota(true);
    try {
      await onScanQuota(photo);
    } finally {
      setScanningQuota(false);
    }
  };
  const isOriginal = details?.isOriginalQuality ?? photo.isOriginalQuality;
  const capturedMs = details?.timestampMs || photo.timestampMs;
  const uploadMs = details?.uploadTimestampMs || photo.creationTimestampMs;
  const isVideo = Boolean(photo.isVideo || details?.isVideo);
  const mp = width > 0 && height > 0 ? ((width * height) / 1_000_000).toFixed(1) : null;
  const hasDims = width > 0 && height > 0;
  const effectiveDedupKey = details?.dedupKey || photo.dedupKey;
  const effNatW = mediaNatSize.width > 0 ? mediaNatSize.width : width;
  const effNatH = mediaNatSize.height > 0 ? mediaNatSize.height : height;
  const rotatedFitScale = computeRotatedFitScale(
    stageSize.width,
    stageSize.height,
    effNatW,
    effNatH,
    rotation
  );
  const photoTransformStyle = {
    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) rotate(${rotation}deg) scale(${rotatedFitScale * zoom})`,
    transition: isInteracting ? "none" : "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)",
  };
  const videoTransformStyle = {
    transform: `rotate(${rotation}deg) scale(${rotatedFitScale})`,
    transition: "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)",
  };

  const handleDownload = async () => {
    if (!isTauri()) {
      window.open(bridge.originalDownloadUrl(photo.mediaKey), "_blank", "noopener,noreferrer");
      return;
    }
    const dest = await bridge.saveFile(filename);
    if (!dest) return;
    setDownloading(true);
    try {
      const bytes = await bridge.downloadPhotoOriginal(photo.mediaKey, dest);
      onToast?.(t("lightbox.downloadedTo", { size: formatBytes(bytes), dest }));
    } catch (e) {
      onToast?.(t("photos.downloadFailed", { error: String(e) }));
    } finally {
      setDownloading(false);
    }
  };

  const handleSaveDescription = async () => {
    if (!effectiveDedupKey) return;
    setSavingMeta(true);
    try {
      await bridge.setPhotoDescription(effectiveDedupKey, descDraft);
      setDetails((prev) => (prev ? { ...prev, description: descDraft } : prev));
      setEditingDesc(false);
      onToast?.(t("lightbox.descSaved"));
    } catch (e) {
      onToast?.(t("lightbox.descFailed", { error: String(e) }));
    } finally {
      setSavingMeta(false);
    }
  };

  const handleSaveDate = async () => {
    if (!effectiveDedupKey || !dateDraft) return;
    const ms = new Date(dateDraft).getTime();
    if (Number.isNaN(ms)) return;
    setSavingMeta(true);
    try {
      const tzSec = -new Date().getTimezoneOffset() * 60;
      await bridge.setPhotoTimestamp(
        effectiveDedupKey,
        Math.floor(ms / 1000),
        tzSec,
        photo.mediaKey
      );
      setDetails((prev) => (prev ? { ...prev, timestampMs: ms } : prev));
      setEditingDate(false);
      onToast?.(t("lightbox.dateUpdated"));
      onChanged();
    } catch (e) {
      onToast?.(t("lightbox.dateFailed", { error: String(e) }));
    } finally {
      setSavingMeta(false);
    }
  };

  const openActionsMenu = (x: number, y: number) => {
    const itemsList = [];
    itemsList.push(
      {
        id: "rotate-left",
        label: t("lightbox.rotateLeft"),
        shortcut: "Shift+R",
        icon: <RotateCcw className="h-3.5 w-3.5" />,
        onSelect: rotateLeft,
      },
      {
        id: "rotate-right",
        label: t("lightbox.rotateRight"),
        shortcut: "R",
        icon: <RotateCw className="h-3.5 w-3.5" />,
        onSelect: rotateRight,
      }
    );
    if (!isVideo) {
      itemsList.push(
        {
          id: "zoom-in",
          label: t("lightbox.zoomIn"),
          shortcut: "+",
          icon: <ZoomIn className="h-3.5 w-3.5" />,
          disabled: zoom >= 5,
          onSelect: () => changeZoom(zoom + 0.5),
        },
        {
          id: "zoom-out",
          label: t("lightbox.zoomOut"),
          shortcut: "-",
          icon: <ZoomOut className="h-3.5 w-3.5" />,
          disabled: zoom <= 1,
          onSelect: () => changeZoom(zoom - 0.5),
        },
        {
          id: "zoom-fit",
          label: t("lightbox.resetZoom"),
          shortcut: "0",
          icon: <Maximize2 className="h-3.5 w-3.5" />,
          disabled: zoom <= 1 && normRotation === 0,
          onSelect: resetView,
        }
      );
    } else if (normRotation !== 0) {
      itemsList.push({
        id: "rotate-reset",
        label: t("lightbox.resetRotation"),
        shortcut: "0",
        icon: <Maximize2 className="h-3.5 w-3.5" />,
        onSelect: resetView,
      });
    }
    itemsList.push({ id: "sep-zoom", separator: true });
    if (mode === "library") {
      itemsList.push(
        {
          id: "fav",
          label: isFav ? t("photos.unfavorite") : t("photos.favorite"),
          shortcut: "F",
          icon: <Heart className={`h-3.5 w-3.5 ${isFav ? "fill-rose-400 text-rose-400" : ""}`} />,
          onSelect: () => void toggleFavorite(),
        },
        {
          id: "arch",
          label: isArch ? t("photos.unarchive") : t("photos.archive"),
          icon: <Archive className="h-3.5 w-3.5" />,
          onSelect: () => void toggleArchive(),
        },
        {
          id: "album",
          label: t("photos.addToAlbum"),
          icon: <FolderPlus className="h-3.5 w-3.5" />,
          onSelect: () => setAlbumModalOpen(true),
        }
      );
    }
    if (!isVideo) {
      if (mode === "library") {
        itemsList.push({
          id: "edit-photo",
          label: t("editor.open"),
          shortcut: "E",
          icon: <SlidersHorizontal className="h-3.5 w-3.5 text-emerald-400" />,
          onSelect: () => setEditorOpen(true),
        });
      }
      itemsList.push({
        id: "copy-image",
        label: t("photos.copyImage"),
        shortcut: "Ctrl+C",
        icon: <ImageIcon className="h-3.5 w-3.5" />,
        onSelect: () => void handleCopyImage(),
      });
    }
    itemsList.push(
      {
        id: "share",
        label: t("share.menuLabel"),
        icon: <Share2 className="h-3.5 w-3.5 text-emerald-400" />,
        onSelect: () =>
          setShareTarget({
            mediaKey: hasCloudKey ? photo.mediaKey : null,
            localPath: photo.localPath || null,
            filename,
            isVideo,
            sizeBytes,
          }),
      },
      {
        id: "dl",
        label: t("photos.downloadOriginal"),
        icon: <Download className="h-3.5 w-3.5" />,
        onSelect: () => void handleDownload(),
      },
      {
        id: "info",
        label: showInfo ? t("lightbox.hideInfo") : t("lightbox.showInfo"),
        shortcut: "I",
        icon: <Info className="h-3.5 w-3.5" />,
        onSelect: () => setShowInfo((s) => !s),
      },
      {
        id: "copy-name",
        label: t("photos.copyFilename"),
        icon: <Copy className="h-3.5 w-3.5" />,
        onSelect: () => {
          void copyTextToClipboard(filename);
          onToast?.(t("photos.copiedFilename"));
        },
      },
      { id: "sep-trash", separator: true }
    );
    if (quotaState === "uses_space" && onReclaim) {
      itemsList.push({
        id: "reclaim",
        label: t("photos.reclaimStorage"),
        icon: <Sparkles className="h-3.5 w-3.5 text-emerald-400" />,
        onSelect: () => setConfirmKind("reclaim"),
      });
    } else if (mode === "locked" && quotaState === "unknown" && onScanQuota) {
      itemsList.push({
        id: "scan-quota",
        label: t("locked.scanQuotaItem"),
        icon: <ScanSearch className="h-3.5 w-3.5 text-sky-400" />,
        onSelect: () => void handleScanSingleQuota(),
      });
    }
    if (mode === "trash") {
      if (onRestore) {
        itemsList.push({
          id: "restore",
          label: t("trash.restoreSelected"),
          icon: <RotateCcw className="h-3.5 w-3.5" />,
          onSelect: () => setConfirmKind("restore"),
        });
      }
      if (onDeletePermanent) {
        itemsList.push({
          id: "delete-perm",
          label: t("trash.deleteSelected"),
          icon: <Trash2 className="h-3.5 w-3.5" />,
          danger: true,
          onSelect: () => setConfirmKind("delete"),
        });
      }
    } else if (mode === "locked") {
      if (onUnlock) {
        itemsList.push({
          id: "unlock",
          label: t("locked.unlockSelected"),
          icon: <Unlock className="h-3.5 w-3.5" />,
          onSelect: () => setConfirmKind("unlock"),
        });
      }
      if (onTrash) {
        itemsList.push({
          id: "trash",
          label: t("photos.moveToTrash"),
          icon: <Trash2 className="h-3.5 w-3.5" />,
          danger: true,
          onSelect: () => setConfirmKind("trash"),
        });
      }
    } else if (onTrash) {
      itemsList.push({
        id: "trash",
        label: t("photos.moveToTrash"),
        icon: <Trash2 className="h-3.5 w-3.5" />,
        danger: true,
        onSelect: () => setConfirmKind("trash"),
      });
    }
    setMenu({ x, y, header: filename, items: itemsList });
  };

  return createPortal(
    <>
    <div
      style={{
        opacity: stageReady && !closing ? 1 : 0,
        transition: closing ? "opacity 170ms ease-in" : "opacity 190ms ease-out",
      }}
      className="fixed inset-0 z-50 flex h-dvh w-full flex-col lg:flex-row overflow-hidden bg-zinc-950/95 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget && !editorOpen) requestClose();
      }}
    >
      {/* Media Stage: 3-row flex layout (Header bar + Media canvas + Bottom control bar) */}
      <div
        className="flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden select-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Row 1: Dedicated Non-Overlapping Top Header Bar */}
        <div className="shrink-0 z-20 flex items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-950/95 px-2.5 sm:px-4 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2">
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            <div className="shrink-0 rounded-lg border border-zinc-800 bg-zinc-900/90 px-2 py-1 text-[11px] font-medium text-zinc-300 tabular-nums">
              {currentIndex + 1} / {photos.length}
            </div>
            {takesUpSpace && (
              <span
                title={t("photos.consumesTooltip", { size: formatBytes(spaceTaken) })}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/20 px-2 py-0.5 text-[11px] font-semibold text-amber-300"
              >
                <HardDrive className="h-3 w-3 shrink-0" />
                <span>{spaceTaken > 0 ? formatBytes(spaceTaken) : t("photos.usesQuotaShort")}</span>
              </span>
            )}
            <span className="hidden md:inline truncate text-xs text-zinc-400" title={filename}>
              {filename}
            </span>
          </div>

          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            {quotaState === "uses_space" && onReclaim && (
              <button
                type="button"
                disabled={actionBusy !== null || scanningQuota}
                onClick={() => setConfirmKind("reclaim")}
                className="hidden sm:inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500 px-2 py-1.5 sm:px-2.5 sm:py-2 text-[11px] sm:text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                title={t("photos.reclaimStorage")}
              >
                {actionBusy === "reclaim" ? (
                  <Loader2 className="h-3.5 w-3.5 sm:h-4 sm:w-4 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                )}
                <span className="hidden sm:inline">{t("photos.reclaimStorage")}</span>
              </button>
            )}
            {mode === "locked" && quotaState === "unknown" && onScanQuota && (
              <button
                type="button"
                disabled={actionBusy !== null || scanningQuota}
                onClick={() => void handleScanSingleQuota()}
                className="hidden sm:inline-flex shrink-0 items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2 py-1.5 sm:px-2.5 sm:py-2 text-[11px] sm:text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer zq-press"
                title={t("locked.scanQuotaItem")}
              >
                {scanningQuota ? (
                  <Loader2 className="h-3.5 w-3.5 sm:h-4 sm:w-4 animate-spin" />
                ) : (
                  <ScanSearch className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                )}
                <span className="hidden sm:inline">{t("locked.scanQuotaItem")}</span>
              </button>
            )}
            {mode === "library" && !isVideo && (
              <button
                onClick={() => setEditorOpen(true)}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900/80 px-2 py-2 sm:px-2.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 cursor-pointer zq-press"
                title={`${t("editor.open")} (E)`}
              >
                <SlidersHorizontal className="h-4 w-4 text-emerald-400" />
                <span className="hidden sm:inline">{t("editor.openShort")}</span>
              </button>
            )}
            {mode === "library" && (
              <>
                <button
                  disabled={favBusy}
                  onClick={toggleFavorite}
                  className={`hidden sm:flex rounded-lg border p-2 transition cursor-pointer shrink-0 disabled:opacity-60 zq-press ${
                    isFav
                      ? "border-rose-500/40 bg-rose-500/20 text-rose-400"
                      : "border-zinc-700 bg-zinc-900/80 text-zinc-200 hover:bg-zinc-800"
                  }`}
                  title={t("lightbox.favoriteKey")}
                >
                  {favBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Heart className={`h-4 w-4 ${isFav ? "fill-current" : ""}`} />
                  )}
                </button>
                <button
                  disabled={archBusy}
                  onClick={toggleArchive}
                  className={`hidden sm:flex rounded-lg border p-2 transition cursor-pointer shrink-0 disabled:opacity-60 zq-press ${
                    isArch
                      ? "border-amber-500/40 bg-amber-500/20 text-amber-300"
                      : "border-zinc-700 bg-zinc-900/80 text-zinc-200 hover:bg-zinc-800"
                  }`}
                  title={isArch ? t("photos.unarchive") : t("photos.archive")}
                >
                  {archBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Archive className="h-4 w-4" />
                  )}
                </button>
                <button
                  onClick={() => setAlbumModalOpen(true)}
                  className="hidden sm:flex rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer shrink-0 zq-press"
                  title={t("photos.addToAlbum")}
                >
                  <FolderPlus className="h-4 w-4" />
                </button>
              </>
            )}
            {mode === "trash" && onRestore && (
              <button
                disabled={actionBusy !== null}
                onClick={() => setConfirmKind("restore")}
                className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 p-2 text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50 cursor-pointer shrink-0 zq-press"
                title={t("trash.restoreSelected")}
              >
                {actionBusy === "restore" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RotateCcw className="h-4 w-4" />
                )}
              </button>
            )}
            {mode === "trash" && onDeletePermanent && (
              <button
                disabled={actionBusy !== null}
                onClick={() => setConfirmKind("delete")}
                className="hidden sm:flex rounded-lg border border-rose-500/40 bg-rose-500/15 p-2 text-rose-300 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer shrink-0 zq-press"
                title={t("trash.deleteSelected")}
              >
                {actionBusy === "delete" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
              </button>
            )}
            {mode === "locked" && onUnlock && (
              <button
                disabled={actionBusy !== null}
                onClick={() => setConfirmKind("unlock")}
                className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 p-2 text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50 cursor-pointer shrink-0 zq-press"
                title={t("locked.unlockSelected")}
              >
                {actionBusy === "unlock" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Unlock className="h-4 w-4" />
                )}
              </button>
            )}
            {!isVideo && (
              <button
                disabled={copyingImage}
                onClick={() => void handleCopyImage()}
                className="hidden sm:flex rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer shrink-0 zq-press"
                title={`${t("photos.copyImage")} (Ctrl+C)`}
              >
                {copyingImage ? (
                  <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
                ) : (
                  <ImageIcon className="h-4 w-4" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                setShareTarget({
                  mediaKey: hasCloudKey ? photo.mediaKey : null,
                  localPath: photo.localPath || null,
                  filename,
                  isVideo,
                  sizeBytes,
                })
              }
              className="hidden sm:flex rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer shrink-0 zq-press"
              title={t("share.menuLabel")}
              aria-label={t("share.menuLabel")}
            >
              <Share2 className="h-4 w-4" />
            </button>
            <button
              onClick={handleDownload}
              disabled={downloading}
              className="hidden sm:flex rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer shrink-0 zq-press"
              title={t("photos.downloadOriginal")}
            >
              {downloading ? (
                <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
              ) : (
                <Download className="h-4 w-4" />
              )}
            </button>
            <button
              onClick={() => setShowInfo((s) => !s)}
              className={`rounded-lg border p-2 text-xs transition cursor-pointer shrink-0 zq-press ${
                showInfo
                  ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                  : "bg-zinc-900/80 text-zinc-300 border-zinc-700 hover:bg-zinc-800"
              }`}
              title={t("lightbox.toggleInfo")}
            >
              <Info className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                openActionsMenu(e.clientX, e.clientY);
              }}
              className="sm:hidden rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer shrink-0 zq-press"
              title={t("lightbox.moreActions")}
              aria-label={t("lightbox.moreActions")}
            >
              <MoreVertical className="h-4 w-4" />
            </button>
            <button
              onClick={requestClose}
              className="rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer shrink-0 zq-press"
              title={t("lightbox.close")}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Row 2: Dedicated Media Canvas */}
        <div
          ref={stageRef}
          {...gestureHandlers}
          className={`relative flex flex-1 min-h-0 min-w-0 w-full items-center justify-center overflow-hidden p-2 sm:p-5 ${
            !isVideo || !playingVideo ? "touch-none" : ""
          } ${!isVideo && zoom > 1 ? "cursor-grab active:cursor-grabbing" : ""}`}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            openActionsMenu(e.clientX, e.clientY);
          }}
        >
          {/* Desktop Prev / Next Navigation (mobile arrows live in dedicated bottom bar) */}
          {hasPrev && (
            <button
              onClick={() => {
                setNavDir("prev");
                onNavigate(currentIndex - 1);
              }}
              className="hidden sm:flex absolute left-3 top-1/2 z-20 -translate-y-1/2 items-center justify-center rounded-full border border-zinc-700/80 bg-zinc-900/75 p-2.5 text-zinc-100 backdrop-blur hover:bg-zinc-800 cursor-pointer"
              title={t("lightbox.prev")}
            >
              <ChevronLeft className="h-5 w-5" />
            </button>
          )}
          {hasNext && (
            <button
              onClick={() => {
                setNavDir("next");
                onNavigate(currentIndex + 1);
              }}
              className="hidden sm:flex absolute right-3 top-1/2 z-20 -translate-y-1/2 items-center justify-center rounded-full border border-zinc-700/80 bg-zinc-900/75 p-2.5 text-zinc-100 backdrop-blur hover:bg-zinc-800 cursor-pointer"
              title={t("lightbox.next")}
            >
              <ChevronRight className="h-5 w-5" />
            </button>
          )}

          {isVideo ? (
            playingVideo ? (
              <div className="relative flex h-full w-full min-h-0 min-w-0 items-center justify-center">
                <video
                  key={`${photo.mediaKey}-${videoRetryNonce}`}
                  src={videoRetryNonce > 0 ? `${videoUrl}${videoUrl.includes("?") ? "&" : "?"}retry=${videoRetryNonce}` : videoUrl}
                  controls
                  autoPlay
                  playsInline
                  preload="metadata"
                  onLoadedMetadata={(e) => {
                    const v = e.currentTarget;
                    if (v.videoWidth > 0 && v.videoHeight > 0) {
                      setMediaNatSize({ width: v.videoWidth, height: v.videoHeight });
                    }
                  }}
                  onLoadedData={() => setVideoLoading(false)}
                  onCanPlay={() => setVideoLoading(false)}
                  onPlaying={() => setVideoLoading(false)}
                  onError={() => {
                    if (hasLocalSource && hasCloudKey) {
                      setLocalErrored(true);
                      setVideoLoading(true);
                      setVideoError("");
                      return;
                    }
                    setVideoLoading(false);
                    setVideoError(
                      !hasCloudKey ? t("lightbox.mediaUnavailable") : t("lightbox.videoError")
                    );
                  }}
                  style={videoTransformStyle}
                  className="max-h-full max-w-full w-auto h-auto rounded-lg shadow-2xl bg-black object-contain"
                />
                {videoLoading && !videoError && (
                  <div className="pointer-events-none absolute bottom-14 left-1/2 -translate-x-1/2 flex items-center gap-1.5 rounded-full border border-white/15 bg-black/80 px-3 py-1.5 text-[11px] text-white backdrop-blur">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                    {t("lightbox.buffering")}
                  </div>
                )}
                {videoError && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 rounded-lg bg-zinc-950/90 p-6 text-center backdrop-blur-sm">
                    <Film className="h-8 w-8 text-rose-400" />
                    <p className="text-sm font-medium text-zinc-100">{videoError}</p>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <button
                        onClick={() => {
                          setVideoError("");
                          setVideoLoading(true);
                          setVideoRetryNonce((n) => n + 1);
                        }}
                        className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                      >
                        {t("common.retry")}
                      </button>
                      <button
                        disabled={downloading}
                        onClick={() => void handleDownload()}
                        className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50 cursor-pointer"
                      >
                        {downloading ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                        ) : (
                          <Download className="h-3.5 w-3.5" />
                        )}{" "}
                        {t("photos.downloadOriginal")}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="relative flex h-full w-full min-h-0 min-w-0 items-center justify-center">
                {previewUrl && !previewErrored ? (
                  <div className="relative flex h-full w-full min-h-0 min-w-0 items-center justify-center">
                    {!previewLoaded && (
                      <div className="absolute flex h-56 w-72 max-h-full max-w-full items-center justify-center rounded-xl border border-zinc-800 zq-skeleton">
                        <Loader2 className="h-6 w-6 animate-spin text-emerald-400 opacity-70" />
                      </div>
                    )}
                    <img
                      ref={previewImgRef}
                      src={previewUrl}
                      alt={filename}
                      draggable={false}
                      onLoad={(e) => {
                        setPreviewLoaded(true);
                        const img = e.currentTarget;
                        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                          setMediaNatSize((prev) =>
                            prev.width > 0 ? prev : { width: img.naturalWidth, height: img.naturalHeight }
                          );
                        }
                      }}
                      onError={() => setPreviewErrored(true)}
                      style={videoTransformStyle}
                      className={`max-h-full max-w-full rounded-xl object-contain shadow-2xl transition-opacity duration-200 ${
                        previewLoaded ? "opacity-100" : "opacity-0"
                      }`}
                    />
                  </div>
                ) : (
                  <div className="flex h-56 w-72 max-h-full max-w-full items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900/90 text-zinc-500 shadow-2xl">
                    <Film className="h-12 w-12 opacity-40" />
                  </div>
                )}
                <button
                  onClick={() => {
                    setVideoError("");
                    setVideoLoading(true);
                    setPlayingVideo(true);
                  }}
                  className="absolute flex h-16 w-16 items-center justify-center rounded-full bg-black/65 text-white border border-white/30 backdrop-blur transition hover:scale-105 hover:bg-emerald-500 hover:text-white cursor-pointer"
                  title={t("lightbox.playVideo")}
                >
                  <Play className="h-7 w-7 fill-current ml-0.5" />
                </button>
              </div>
            )
          ) : (
            <div
              style={stageOpenStyle}
              className="flex h-full w-full min-h-0 min-w-0 items-center justify-center"
            >
              <div
                key={photo.mediaKey}
                className={`flex h-full w-full min-h-0 min-w-0 items-center justify-center ${
                  navDir === "next" ? "zq-slide-next" : navDir === "prev" ? "zq-slide-prev" : ""
                }`}
              >
                <div
                  className={`relative flex h-full w-full min-h-0 min-w-0 items-center justify-center ${
                    zoom > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"
                  }`}
                  onDoubleClick={() => (zoom > 1 ? resetZoom() : changeZoom(2.5))}
                >
                  {!fullLoaded && !fullErrored && (!previewUrl || previewErrored || !previewLoaded) && (
                    <div
                      className={`absolute flex items-center justify-center rounded-lg border border-zinc-800/80 shadow-xl zq-skeleton ${
                        hasDims ? "h-64 w-64" : "h-56 w-64"
                      } max-h-full max-w-full`}
                    >
                      <Loader2 className="h-7 w-7 animate-spin text-emerald-400" />
                    </div>
                  )}
                  {!fullLoaded && previewUrl && !previewErrored && (
                    <img
                      ref={previewImgRef}
                      src={previewUrl}
                      alt={filename}
                      draggable={false}
                      onLoad={(e) => {
                        setPreviewLoaded(true);
                        const img = e.currentTarget;
                        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                          setMediaNatSize((prev) =>
                            prev.width > 0 ? prev : { width: img.naturalWidth, height: img.naturalHeight }
                          );
                        }
                      }}
                      onError={() => setPreviewErrored(true)}
                      style={photoTransformStyle}
                      className={`max-h-full max-w-full rounded-lg object-contain shadow-2xl transition-opacity duration-150 ${
                        previewLoaded ? "opacity-100" : "opacity-0"
                      }`}
                    />
                  )}
                  {fullUrl && !fullErrored && (
                    <img
                      ref={fullImgRef}
                      key={`${photo.mediaKey}-${hasLocalSource ? "local" : "cloud"}-${fullRetryNonce}`}
                      src={
                        fullRetryNonce > 0
                          ? `${fullUrl}${fullUrl.includes("?") ? "&" : "?"}retry=${fullRetryNonce}`
                          : fullUrl
                      }
                      alt={filename}
                      draggable={false}
                      fetchPriority="high"
                      onLoad={(e) => {
                        setFullLoaded(true);
                        setFullErrored(false);
                        const img = e.currentTarget;
                        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                          setMediaNatSize({ width: img.naturalWidth, height: img.naturalHeight });
                        }
                      }}
                      onError={() => {
                        if (hasLocalSource && hasCloudKey) {
                          setLocalErrored(true);
                          setFullLoaded(false);
                          setFullErrored(false);
                          return;
                        }
                        setFullErrored(true);
                      }}
                      style={photoTransformStyle}
                      className={`max-h-full max-w-full rounded-lg object-contain shadow-2xl transition-opacity duration-200 ${
                        fullLoaded ? "opacity-100" : "opacity-0 pointer-events-none absolute inset-0 m-auto"
                      }`}
                    />
                  )}
                  {(!fullUrl || fullErrored) && !fullLoaded && (!previewUrl || previewErrored || !previewLoaded) && (
                    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-zinc-800 bg-zinc-900/90 px-8 py-10 text-center shadow-xl max-w-sm">
                      <ImageIcon className="h-10 w-10 text-zinc-500" />
                      <div className="text-xs font-medium text-zinc-200 break-all">{filename}</div>
                      <p className="text-[11px] text-zinc-400 leading-relaxed">
                        {t("lightbox.mediaUnavailable")}
                      </p>
                      {(photo.localPath || hasCloudKey) && (
                        <button
                          type="button"
                          onClick={() => {
                            setLocalErrored(false);
                            setPreviewErrored(false);
                            setFullErrored(false);
                            setFullLoaded(false);
                            setFullRetryNonce((n) => n + 1);
                          }}
                          className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                        >
                          {t("common.retry")}
                        </button>
                      )}
                    </div>
                  )}
                  {!fullLoaded && !fullErrored && previewLoaded && !previewErrored && (
                    <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 rounded-full border border-zinc-700/80 bg-zinc-900/90 px-3 py-1 text-[11px] text-zinc-100 shadow-lg backdrop-blur">
                      <Loader2 className="h-3 w-3 animate-spin text-emerald-400" />
                      {t("lightbox.loadingFull")}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Row 3: Dedicated Non-Overlapping Bottom Control Bar */}
        <div className="flex shrink-0 z-20 items-center justify-between sm:justify-center gap-2 border-t border-zinc-800/80 bg-zinc-950/95 px-3 py-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))]">
          {photos.length > 1 ? (
            <button
              type="button"
              disabled={!hasPrev}
              onClick={() => {
                setNavDir("prev");
                onNavigate(currentIndex - 1);
              }}
              className="flex sm:hidden items-center justify-center rounded-full border border-zinc-700/80 bg-zinc-900 p-2 text-zinc-100 hover:bg-zinc-800 disabled:opacity-35 cursor-pointer shrink-0"
              title={t("lightbox.prev")}
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
          ) : (
            <span className="sm:hidden w-8" />
          )}

          {!isVideo ? (
            <div className="flex items-center gap-0.5 sm:gap-1 rounded-full border border-zinc-700/80 bg-zinc-900/90 px-2 py-1 text-xs text-zinc-200 shadow-sm">
              <button
                type="button"
                onClick={() => changeZoom(zoom - 0.5)}
                disabled={zoom <= 1}
                className="rounded-full p-1.5 hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                title={`${t("lightbox.zoomOut")} (-)`}
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="w-11 sm:w-12 text-center text-[11px] font-medium tabular-nums">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                onClick={() => changeZoom(zoom + 0.5)}
                disabled={zoom >= 5}
                className="rounded-full p-1.5 hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                title={`${t("lightbox.zoomIn")} (+)`}
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <span className="mx-0.5 h-4 w-px bg-zinc-700/80" />
              <button
                type="button"
                onClick={rotateLeft}
                className="rounded-full p-1.5 hover:bg-zinc-800 cursor-pointer"
                title={t("lightbox.rotateLeft")}
                aria-label={t("lightbox.rotateLeft")}
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
              {normRotation !== 0 && (
                <span className="px-1 text-[10.5px] font-mono text-emerald-300 tabular-nums">
                  {normRotation}°
                </span>
              )}
              <button
                type="button"
                onClick={rotateRight}
                className="rounded-full p-1.5 hover:bg-zinc-800 cursor-pointer"
                title={t("lightbox.rotateRight")}
                aria-label={t("lightbox.rotateRight")}
              >
                <RotateCw className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={resetView}
                disabled={zoom <= 1 && normRotation === 0}
                className="rounded-full px-1.5 sm:px-2 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40 cursor-pointer flex items-center gap-1"
                title={t("lightbox.resetZoom")}
              >
                <Maximize2 className="h-3 w-3" />
                <span className="hidden sm:inline">{t("lightbox.fit")}</span>
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1 rounded-full border border-zinc-700/80 bg-zinc-900/90 px-2 py-1 text-[11px] text-zinc-200 shadow-sm">
              <button
                type="button"
                onClick={rotateLeft}
                className="rounded-full p-1.5 hover:bg-zinc-800 cursor-pointer"
                title={t("lightbox.rotateLeft")}
                aria-label={t("lightbox.rotateLeft")}
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
              {normRotation !== 0 && (
                <span className="px-1 text-[10.5px] font-mono text-emerald-300 tabular-nums">
                  {normRotation}°
                </span>
              )}
              <button
                type="button"
                onClick={rotateRight}
                className="rounded-full p-1.5 hover:bg-zinc-800 cursor-pointer"
                title={t("lightbox.rotateRight")}
                aria-label={t("lightbox.rotateRight")}
              >
                <RotateCw className="h-3.5 w-3.5" />
              </button>
              {normRotation !== 0 && (
                <button
                  type="button"
                  onClick={resetView}
                  className="rounded-full p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
                  title={t("lightbox.resetRotation")}
                  aria-label={t("lightbox.resetRotation")}
                >
                  <Maximize2 className="h-3 w-3" />
                </button>
              )}
              <span className="mx-0.5 h-4 w-px bg-zinc-700/80" />
              <div className="flex items-center gap-1.5 px-1.5 text-zinc-300 tabular-nums">
                <Film className="h-3.5 w-3.5 text-sky-400" />
                <span>{formatDuration(details?.durationMs || photo.durationMs)}</span>
              </div>
            </div>
          )}

          {photos.length > 1 ? (
            <button
              type="button"
              disabled={!hasNext}
              onClick={() => {
                setNavDir("next");
                onNavigate(currentIndex + 1);
              }}
              className="flex sm:hidden items-center justify-center rounded-full border border-zinc-700/80 bg-zinc-900 p-2 text-zinc-100 hover:bg-zinc-800 disabled:opacity-35 cursor-pointer shrink-0"
              title={t("lightbox.next")}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          ) : (
            <span className="sm:hidden w-8" />
          )}
        </div>
      </div>

      {/* Rich Animated Info Panel (slides smoothly on open & close) */}
      <div
        aria-hidden={!showInfo}
        onClick={(e) => e.stopPropagation()}
        className={`shrink-0 overflow-hidden bg-zinc-950 transition-[max-height,width,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          showInfo
            ? "max-h-[45dvh] lg:max-h-full w-full lg:w-88 opacity-100 translate-y-0 lg:translate-y-0 lg:translate-x-0 border-t lg:border-t-0 lg:border-l border-zinc-800"
            : "max-h-0 lg:max-h-full w-full lg:w-0 opacity-0 translate-y-4 lg:translate-y-0 lg:translate-x-6 border-t-0 lg:border-l-0 pointer-events-none"
        }`}
      >
        <div className="flex h-full max-h-[45dvh] lg:max-h-full w-full lg:w-88 flex-col p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-5 overflow-y-auto overscroll-y-contain">
          <div className="mb-4 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-zinc-100 truncate" title={filename}>
              {filename}
            </h3>
            <div className="flex items-center gap-1.5 shrink-0">
              {loadingDetails && (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400 shrink-0" />
              )}
              <button
                type="button"
                onClick={() => setShowInfo(false)}
                className="lg:hidden rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
                title={t("lightbox.hideInfo")}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="space-y-3 text-xs">
            {mode === "locked" && (
              <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-300">
                <ShieldCheck className="h-3.5 w-3.5" />
                {t("nav.locked")}
              </div>
            )}
            <div
              className={`flex items-center justify-between gap-2 rounded-xl border p-3 ${
                quotaState === "uses_space"
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                  : quotaState === "zero_quota"
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  : "border-sky-500/30 bg-sky-500/10 text-sky-300"
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                {quotaState === "uses_space" ? (
                  <>
                    <HardDrive className="h-4 w-4 shrink-0" />
                    <span>
                      {t("lightbox.usesStorage")} <strong>{formatBytes(spaceTaken)}</strong>
                    </span>
                  </>
                ) : quotaState === "zero_quota" ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>{t("lightbox.zeroQuota")}</span>
                  </>
                ) : (
                  <>
                    <ScanSearch className="h-4 w-4 shrink-0" />
                    <span>{t("lightbox.quotaUnknown")}</span>
                  </>
                )}
              </div>
              {mode === "locked" && quotaState === "unknown" && onScanQuota && (
                <button
                  type="button"
                  disabled={scanningQuota}
                  onClick={() => void handleScanSingleQuota()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-sky-400/40 bg-sky-500/20 px-2 py-1 text-[11px] font-semibold text-sky-100 hover:bg-sky-500/30 disabled:opacity-50 cursor-pointer"
                >
                  {scanningQuota ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ScanSearch className="h-3 w-3" />
                  )}
                  {t("locked.scanQuotaItem")}
                </button>
              )}
            </div>

            {/* Editable Description */}
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-3 space-y-2">
              <div className="flex items-center justify-between text-[11px] text-zinc-500">
                <span className="flex items-center gap-1.5">
                  <AlignLeft className="h-3.5 w-3.5" /> {t("lightbox.description")}
                </span>
                {effectiveDedupKey && !editingDesc && (
                  <button
                    onClick={() => {
                      setDescDraft(details?.description || "");
                      setEditingDesc(true);
                    }}
                    className="flex items-center gap-1 text-zinc-400 hover:text-emerald-400 cursor-pointer"
                  >
                    <Pencil className="h-3 w-3" /> {t("common.edit")}
                  </button>
                )}
              </div>
              {editingDesc ? (
                <div className="space-y-2">
                  <textarea
                    value={descDraft}
                    onChange={(e) => setDescDraft(e.target.value)}
                    rows={3}
                    placeholder={t("lightbox.descPlaceholder")}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 text-xs text-zinc-100 outline-none focus:border-emerald-500/50"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      onClick={() => setEditingDesc(false)}
                      className="rounded-lg px-2.5 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 cursor-pointer"
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      onClick={handleSaveDescription}
                      disabled={savingMeta}
                      className="flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                    >
                      <Check className="h-3 w-3" /> {t("common.save")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="text-zinc-300 whitespace-pre-wrap">
                  {details?.description || (
                    <span className="text-zinc-600 italic">{t("lightbox.noDescription")}</span>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
              {/* Editable Captured Date */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Calendar className="h-3.5 w-3.5" /> {t("lightbox.captured")}
                  </span>
                  {!editingDate ? (
                    <button
                      onClick={() => {
                        setDateDraft(toDatetimeLocalValue(capturedMs));
                        setEditingDate(true);
                      }}
                      className="flex items-center gap-1 text-zinc-200 hover:text-emerald-400 text-right cursor-pointer"
                      title={t("lightbox.editDate")}
                    >
                      <span>{formatDate(capturedMs, lang)}</span>
                      <Pencil className="h-3 w-3 text-zinc-500" />
                    </button>
                  ) : null}
                </div>
                {editingDate && (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="datetime-local"
                      value={dateDraft}
                      onChange={(e) => setDateDraft(e.target.value)}
                      className="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-100 outline-none"
                    />
                    <button
                      onClick={handleSaveDate}
                      disabled={savingMeta}
                      className="rounded-lg bg-emerald-500 p-1.5 text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                    >
                      <Check className="h-3 w-3" />
                    </button>
                    <button
                      onClick={() => setEditingDate(false)}
                      className="rounded-lg border border-zinc-700 p-1.5 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </div>

              {uploadMs > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Upload className="h-3.5 w-3.5" /> {t("lightbox.uploaded")}
                  </span>
                  <span className="text-zinc-200 text-right">{formatDate(uploadMs, lang)}</span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-zinc-500">
                  <ShieldCheck className="h-3.5 w-3.5" /> {t("lightbox.quality")}
                </span>
                <span className="text-zinc-200 font-medium">
                  {isOriginal === true
                    ? t("lightbox.originalQuality")
                    : isOriginal === false
                    ? t("lightbox.storageSaver")
                    : t("common.unknown")}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-zinc-500">
                  <Maximize2 className="h-3.5 w-3.5" /> {t("lightbox.resolution")}
                </span>
                <span className="text-zinc-200">
                  {width} × {height}
                  {mp ? ` (${mp} MP)` : ""}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-zinc-500">
                  <FileArchive className="h-3.5 w-3.5" /> {t("lightbox.fileSize")}
                </span>
                <span className="text-zinc-200">{formatBytes(sizeBytes)}</span>
              </div>
              {isVideo && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Film className="h-3.5 w-3.5" /> {t("lightbox.duration")}
                  </span>
                  <span className="text-zinc-200">
                    {formatDuration(details?.durationMs || photo.durationMs)}
                  </span>
                </div>
              )}
              {details?.uploadSource && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Smartphone className="h-3.5 w-3.5" /> {t("lightbox.source")}
                  </span>
                  <span className="text-zinc-200 text-right">{details.uploadSource}</span>
                </div>
              )}
              {(details?.cameraMake || details?.cameraModel) && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Camera className="h-3.5 w-3.5" /> {t("lightbox.camera")}
                  </span>
                  <span className="text-zinc-200 text-right">
                    {[details.cameraMake, details.cameraModel].filter(Boolean).join(" ")}
                  </span>
                </div>
              )}
              {(details?.aperture || details?.exposureTime || details?.iso || details?.focalLength) && (
                <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-400 border-t border-zinc-800/80 pt-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <SlidersHorizontal className="h-3.5 w-3.5" /> EXIF
                  </span>
                  <span className="text-right text-zinc-300">
                    {[
                      details.focalLength ? `${details.focalLength.toFixed(1)}mm` : null,
                      details.aperture ? `f/${details.aperture}` : null,
                      details.exposureTime || null,
                      details.iso ? `ISO ${details.iso}` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
              )}
              {details?.locationName && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <MapPin className="h-3.5 w-3.5" /> {t("lightbox.location")}
                  </span>
                  <span className="text-zinc-200 text-right">{details.locationName}</span>
                </div>
              )}
              {details && details.albums.length > 0 && (
                <div className="border-t border-zinc-800/80 pt-2 space-y-1">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Folder className="h-3.5 w-3.5" /> {t("lightbox.albums")}
                  </span>
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {details.albums.map((a) => (
                      <span
                        key={a.albumKey}
                        className="rounded-md bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-200"
                      >
                        {a.title}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="break-all rounded-xl border border-zinc-800 bg-zinc-900/40 p-2.5 font-mono text-[10px] text-zinc-500">
              <div className="mb-1.5 flex items-center gap-1.5 font-sans text-[10.5px] font-medium text-zinc-400">
                <KeyRound className="h-3 w-3" /> {t("lightbox.identifiers")}
              </div>
              <div>mediaKey: {photo.mediaKey}</div>
              {effectiveDedupKey && <div className="mt-1">dedupKey: {effectiveDedupKey}</div>}
            </div>
          </div>

          <div className="mt-auto space-y-2 pt-4">
            {mode === "trash" ? (
              <>
                {onRestore && (
                  <button
                    onClick={() => setConfirmKind("restore")}
                    className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t("trash.restoreSelected")}
                  </button>
                )}
                {onDeletePermanent && (
                  <button
                    onClick={() => setConfirmKind("delete")}
                    className="flex w-full items-center justify-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t("trash.deleteSelected")}
                  </button>
                )}
              </>
            ) : mode === "locked" ? (
              <>
                {quotaState === "uses_space" && onReclaim && (
                  <button
                    type="button"
                    disabled={actionBusy !== null || scanningQuota}
                    onClick={() => setConfirmKind("reclaim")}
                    className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                  >
                    {actionBusy === "reclaim" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    {t("photos.reclaimStorage")}
                  </button>
                )}
                {quotaState === "unknown" && onScanQuota && (
                  <button
                    type="button"
                    disabled={actionBusy !== null || scanningQuota}
                    onClick={() => void handleScanSingleQuota()}
                    className="flex w-full items-center justify-center gap-2 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer"
                  >
                    {scanningQuota ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ScanSearch className="h-3.5 w-3.5" />
                    )}
                    {t("locked.scanQuotaItem")}
                  </button>
                )}
                {onUnlock && (
                  <button
                    onClick={() => setConfirmKind("unlock")}
                    className="flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 cursor-pointer"
                  >
                    <Unlock className="h-3.5 w-3.5" />
                    {t("locked.unlockSelected")}
                  </button>
                )}
                {onTrash && (
                  <button
                    onClick={() => setConfirmKind("trash")}
                    className="flex w-full items-center justify-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t("photos.moveToTrash")}
                  </button>
                )}
              </>
            ) : (
              <>
                {takesUpSpace && onReclaim && (
                  <button
                    onClick={() => setConfirmKind("reclaim")}
                    className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    {t("photos.reclaimStorage")}
                  </button>
                )}
                {onTrash && (
                  <button
                    onClick={() => setConfirmKind("trash")}
                    className="flex w-full items-center justify-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t("photos.moveToTrash")}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />

      <AddToAlbumModal
        open={albumModalOpen}
        mediaKeys={[photo.mediaKey]}
        onClose={() => setAlbumModalOpen(false)}
        onAdded={(albName) => {
          onToast?.(t("lightbox.addedToAlbum", { album: albName }));
          onChanged();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "trash"}
        title={t("lightbox.confirmTrashTitle")}
        description={t("lightbox.confirmTrashDesc", { filename })}
        confirmLabel={t("photos.confirmTrashBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          setActionBusy("trash");
          try {
            await onTrash?.(photo);
          } finally {
            setActionBusy(null);
          }
        }}
      />

      <ConfirmDialog
        open={confirmKind === "reclaim"}
        title={t("lightbox.confirmReclaimTitle")}
        description={t("lightbox.confirmReclaimDesc", { filename })}
        confirmLabel={t("lightbox.confirmReclaimBtn")}
        cancelLabel={t("common.no")}
        danger={false}
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          setActionBusy("reclaim");
          try {
            await onReclaim?.(photo);
          } finally {
            setActionBusy(null);
          }
        }}
      />

      <ConfirmDialog
        open={confirmKind === "restore"}
        title={t("trash.confirmRestoreTitle", { count: 1 })}
        description={t("trash.confirmRestoreDesc")}
        confirmLabel={t("trash.restoreSelected")}
        cancelLabel={t("common.no")}
        danger={false}
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          setActionBusy("restore");
          try {
            await onRestore?.(photo);
          } finally {
            setActionBusy(null);
          }
        }}
      />

      <ConfirmDialog
        open={confirmKind === "delete"}
        title={t("trash.confirmDeleteTitle", { count: 1 })}
        description={t("trash.confirmDeleteDesc")}
        confirmLabel={t("trash.confirmDeleteBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          setActionBusy("delete");
          try {
            await onDeletePermanent?.(photo);
          } finally {
            setActionBusy(null);
          }
        }}
      />

      <ConfirmDialog
        open={confirmKind === "unlock"}
        title={t("locked.confirmUnlockTitle", { count: 1 })}
        description={t("locked.confirmUnlockDesc")}
        confirmLabel={t("locked.unlockSelected")}
        cancelLabel={t("common.no")}
        danger={false}
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          setActionBusy("unlock");
          try {
            await onUnlock?.(photo);
          } finally {
            setActionBusy(null);
          }
        }}
      />
    </div>

      {editorOpen && !isVideo && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-[70] flex items-center justify-center bg-zinc-950/95">
              <Loader2 className="h-7 w-7 animate-spin text-emerald-400" />
            </div>
          }
        >
          <PhotoEditorModal
            photo={photo}
            onClose={() => setEditorOpen(false)}
            onToast={onToast}
            onSaved={(res) => {
              setEditorOpen(false);
              if (res.mode === "replace") {
                onToast?.(t("editor.replacedToast", { name: res.filename }));
                onChanged();
                requestClose();
              } else {
                onToast?.(t("editor.savedCopyToast", { name: res.filename }));
                onChanged();
              }
            }}
          />
        </Suspense>
      )}
      <ShareMediaModal
        target={shareTarget}
        onClose={() => setShareTarget(null)}
        onToast={onToast}
      />
    </>,
    document.body
  );
}
