import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Calendar,
  Check,
  Copy,
  FileArchive,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Info,
  RotateCcw,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { formatBytes, formatDate } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { useMediaGestures } from "../lib/touchGestures";
import { isDesktopViewport } from "../lib/viewport";
import { ContextMenu, type ContextMenuState } from "./ContextMenu";
import type { LightboxOriginRect } from "./Lightbox";

export interface LocalMediaPreviewItem {
  filename: string;
  localPath?: string | null;
  sizeBytes?: number;
  isVideo?: boolean;
  status?: string;
  error?: string | null;
  timestampMs?: number;
}

interface LocalMediaModalProps {
  item: LocalMediaPreviewItem | null;
  originRect?: LightboxOriginRect | null;
  onClose: () => void;
  onRetry?: () => void;
}

export function LocalMediaModal({
  item,
  originRect,
  onClose,
  onRetry,
}: LocalMediaModalProps) {
  const { lang, t, tStatus } = useI18n();
  const [stageReady, setStageReady] = useState(false);
  const [closing, setClosing] = useState(false);
  const [showInfo, setShowInfo] = useState(() => isDesktopViewport());
  const [imgFailed, setImgFailed] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [rotation, setRotation] = useState(0);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [mediaNatSize, setMediaNatSize] = useState({ width: 0, height: 0 });
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const normRotation = ((rotation % 360) + 360) % 360;

  const requestClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    setStageReady(false);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, 170);
  }, [closing, onClose]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!item) return;
    setClosing(false);
    setStageReady(false);
    setImgFailed(false);
    setVideoFailed(false);
    setCopiedPath(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setRotation(0);
    setMediaNatSize({ width: 0, height: 0 });
    setMenu(null);
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        setStageReady(true);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [item]);

  useEffect(() => {
    if (!item) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") requestClose();
      else if (e.key === "i" || e.key === "I") setShowInfo((v) => !v);
      else if (e.key === "+" || e.key === "=") setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)));
      else if (e.key === "-") {
        setZoom((z) => {
          const next = Math.max(1, +(z - 0.25).toFixed(2));
          if (next === 1) setPan({ x: 0, y: 0 });
          return next;
        });
      } else if (e.key === "0") {
        setZoom(1);
        setPan({ x: 0, y: 0 });
        setRotation(0);
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        setRotation((r) => (e.shiftKey ? r - 90 : r + 90));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [item, requestClose]);

  const hasLocalPath = Boolean(item?.localPath && item.localPath.trim().length > 0);
  const resetZoom = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);
  const changeZoom = useCallback((next: number) => {
    const clamped = Math.min(4, Math.max(1, Math.round(next * 100) / 100));
    setZoom(clamped);
    if (clamped <= 1) setPan({ x: 0, y: 0 });
  }, []);

  const { stageRef, isInteracting, handlers: gestureHandlers } = useMediaGestures({
    enabled: Boolean(item && !item.isVideo && hasLocalPath && !imgFailed),
    allowZoom: Boolean(item && !item.isVideo),
    zoom,
    pan,
    minZoom: 1,
    maxZoom: 4,
    setZoom: changeZoom,
    setPan,
    resetZoom,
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
  }, [stageRef, showInfo, item?.localPath]);

  if (!item) return null;

  const fullUrl = hasLocalPath ? bridge.localMediaUrl(item.localPath!, false) : "";
  const rotatedFitScale = (() => {
    if (
      Math.abs(rotation % 180) !== 90 ||
      stageSize.width <= 0 ||
      stageSize.height <= 0 ||
      mediaNatSize.width <= 0 ||
      mediaNatSize.height <= 0
    ) {
      return 1;
    }
    const s0 = Math.min(stageSize.width / mediaNatSize.width, stageSize.height / mediaNatSize.height);
    const s90 = Math.min(stageSize.width / mediaNatSize.height, stageSize.height / mediaNatSize.width);
    return s0 > 0 ? s90 / s0 : 1;
  })();

  const computeHeroTransform = () => {
    if (!originRect || typeof window === "undefined") {
      return stageReady ? "translate3d(0,0,0) scale(1)" : "translate3d(0,12px,0) scale(0.95)";
    }
    if (stageReady) return "translate3d(0,0,0) scale(1)";
    const cx = originRect.left + originRect.width / 2;
    const cy = originRect.top + originRect.height / 2;
    const vx = window.innerWidth / 2;
    const vy = window.innerHeight / 2;
    const dx = cx - vx;
    const dy = cy - vy;
    const s = Math.max(
      0.18,
      Math.min(
        0.9,
        Math.max(originRect.width, originRect.height) /
          Math.min(window.innerWidth, window.innerHeight)
      )
    );
    return `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${s.toFixed(3)})`;
  };

  const handleCopyPath = async () => {
    if (!item.localPath) return;
    const ok = await copyTextToClipboard(item.localPath);
    if (ok) {
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1800);
    }
  };

  const openViewportMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const itemsList = [];
    if (hasLocalPath && !(item.isVideo ? videoFailed : imgFailed)) {
      itemsList.push(
        {
          id: "rotate-left",
          label: t("lightbox.rotateLeft"),
          shortcut: "Shift+R",
          icon: <RotateCcw className="h-3.5 w-3.5" />,
          onSelect: () => setRotation((r) => r - 90),
        },
        {
          id: "rotate-right",
          label: t("lightbox.rotateRight"),
          shortcut: "R",
          icon: <RotateCw className="h-3.5 w-3.5" />,
          onSelect: () => setRotation((r) => r + 90),
        }
      );
      if (item.isVideo) {
        itemsList.push({ id: "sep-rot", separator: true });
      }
    }
    if (!item.isVideo && hasLocalPath && !imgFailed) {
      itemsList.push(
        {
          id: "zoom-in",
          label: t("lightbox.zoomIn"),
          shortcut: "+",
          icon: <ZoomIn className="h-3.5 w-3.5" />,
          disabled: zoom >= 4,
          onSelect: () => setZoom((z) => Math.min(4, +(z + 0.5).toFixed(2))),
        },
        {
          id: "zoom-out",
          label: t("lightbox.zoomOut"),
          shortcut: "-",
          icon: <ZoomOut className="h-3.5 w-3.5" />,
          disabled: zoom <= 1,
          onSelect: () =>
            setZoom((z) => {
              const next = Math.max(1, +(z - 0.5).toFixed(2));
              if (next === 1) setPan({ x: 0, y: 0 });
              return next;
            }),
        },
        {
          id: "zoom-reset",
          label: t("lightbox.resetZoom"),
          shortcut: "0",
          icon: <RotateCw className="h-3.5 w-3.5" />,
          onSelect: () => {
            setZoom(1);
            setPan({ x: 0, y: 0 });
          },
        },
        { id: "sep-zoom", separator: true }
      );
    }
    if (item.localPath) {
      itemsList.push({
        id: "copy-path",
        label: t("sync.copyPath"),
        icon: <Copy className="h-3.5 w-3.5" />,
        onSelect: () => void handleCopyPath(),
      });
    }
    if (onRetry) {
      itemsList.push({
        id: "retry",
        label: t("common.retry"),
        icon: <RotateCw className="h-3.5 w-3.5 text-emerald-400" />,
        onSelect: () => {
          onRetry();
          requestClose();
        },
      });
    }
    itemsList.push(
      { id: "sep-close", separator: true },
      {
        id: "close",
        label: t("common.close"),
        shortcut: "Esc",
        icon: <X className="h-3.5 w-3.5" />,
        onSelect: requestClose,
      }
    );
    setMenu({ x: e.clientX, y: e.clientY, header: item.filename, items: itemsList });
  };

  const statusBadgeClass =
    item.status === "done" || item.status === "uploaded"
      ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/30"
      : item.status === "skipped"
      ? "bg-amber-500/20 text-amber-300 border-amber-500/30"
      : item.status === "failed"
      ? "bg-rose-500/20 text-rose-300 border-rose-500/30"
      : item.status === "uploading" || item.status === "running"
      ? "bg-sky-500/20 text-sky-300 border-sky-500/30"
      : "bg-zinc-800 text-zinc-200 border-zinc-700";

  return createPortal(
    <div
      className={`fixed inset-0 z-50 flex h-dvh w-full flex-col lg:flex-row overflow-hidden bg-zinc-950/95 backdrop-blur-sm transition-opacity duration-200 ${
        stageReady && !closing ? "opacity-100" : "opacity-0"
      }`}
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      {/* Main Media Stage */}
      <div
        className="relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden"
        onClick={(e) => {
          if (e.target === e.currentTarget) requestClose();
        }}
        onContextMenu={openViewportMenu}
      >
        {/* Top Toolbar */}
        <div className="z-10 flex items-center justify-between gap-2 px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3 border-b border-zinc-800/80 bg-zinc-950/80 backdrop-blur">
          <div className="flex items-center gap-2 min-w-0">
            {item.isVideo ? (
              <Film className="h-4 w-4 shrink-0 text-sky-400" />
            ) : (
              <ImageIcon className="h-4 w-4 shrink-0 text-emerald-400" />
            )}
            <span className="truncate text-sm font-medium text-zinc-100">{item.filename}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {hasLocalPath && !(item.isVideo ? videoFailed : imgFailed) && (
              <>
                <button
                  type="button"
                  onClick={() => setRotation((r) => r - 90)}
                  title={t("lightbox.rotateLeft")}
                  aria-label={t("lightbox.rotateLeft")}
                  className="rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                >
                  <RotateCcw className="h-4 w-4" />
                </button>
                {normRotation !== 0 && (
                  <button
                    type="button"
                    onClick={() => setRotation(0)}
                    title={t("lightbox.resetRotation")}
                    className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2 py-1.5 text-[11px] font-mono text-emerald-300 tabular-nums cursor-pointer"
                  >
                    {normRotation}°
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setRotation((r) => r + 90)}
                  title={t("lightbox.rotateRight")}
                  aria-label={t("lightbox.rotateRight")}
                  className="rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                >
                  <RotateCw className="h-4 w-4" />
                </button>
              </>
            )}
            {!item.isVideo && hasLocalPath && !imgFailed && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    setZoom((z) => {
                      const next = Math.max(1, +(z - 0.5).toFixed(2));
                      if (next === 1) setPan({ x: 0, y: 0 });
                      return next;
                    })
                  }
                  disabled={zoom <= 1}
                  title={t("lightbox.zoomOut")}
                  className="rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                >
                  <ZoomOut className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setZoom(1);
                    setPan({ x: 0, y: 0 });
                  }}
                  title={t("lightbox.resetZoom")}
                  className="rounded-lg border border-zinc-700 bg-zinc-900/80 px-2 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 tabular-nums cursor-pointer"
                >
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  onClick={() => setZoom((z) => Math.min(4, +(z + 0.5).toFixed(2)))}
                  disabled={zoom >= 4}
                  title={t("lightbox.zoomIn")}
                  className="rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                >
                  <ZoomIn className="h-4 w-4" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setShowInfo((v) => !v)}
              title={showInfo ? t("lightbox.hideInfo") : t("lightbox.showInfo")}
              className={`rounded-lg border p-2 transition cursor-pointer ${
                showInfo
                  ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                  : "bg-zinc-900/80 text-zinc-200 border-zinc-700 hover:bg-zinc-800"
              }`}
            >
              <Info className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={requestClose}
              title={t("lightbox.close")}
              className="rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Media Viewport */}
        <div
          ref={stageRef}
          {...gestureHandlers}
          className={`relative flex flex-1 min-h-0 min-w-0 items-center justify-center p-3 sm:p-4 overflow-hidden select-none ${
            !item.isVideo && hasLocalPath && !imgFailed ? "touch-none" : ""
          }`}
          onDoubleClick={() => {
            if (item.isVideo) return;
            if (zoom > 1) resetZoom();
            else changeZoom(2);
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) requestClose();
          }}
        >
          <div
            className="flex h-full w-full min-h-0 min-w-0 items-center justify-center transition-[transform,opacity] duration-200 ease-out"
            style={{
              transform: computeHeroTransform(),
              opacity: stageReady && !closing ? 1 : 0.35,
            }}
          >
            {hasLocalPath && item.isVideo && !videoFailed ? (
              <video
                key={fullUrl}
                src={fullUrl}
                controls
                playsInline
                autoPlay
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  if (v.videoWidth > 0 && v.videoHeight > 0) {
                    setMediaNatSize({ width: v.videoWidth, height: v.videoHeight });
                  }
                }}
                onError={() => setVideoFailed(true)}
                style={{
                  transform: `rotate(${rotation}deg) scale(${rotatedFitScale})`,
                  transition: "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)",
                }}
                className="max-h-full max-w-full w-auto h-auto rounded-xl bg-black object-contain shadow-2xl"
              />
            ) : hasLocalPath && !item.isVideo && !imgFailed ? (
              <img
                src={fullUrl}
                alt={item.filename}
                draggable={false}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setMediaNatSize({ width: img.naturalWidth, height: img.naturalHeight });
                  }
                }}
                onError={() => setImgFailed(true)}
                style={{
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) rotate(${rotation}deg) scale(${rotatedFitScale * zoom})`,
                  cursor: zoom > 1 ? "grab" : "zoom-in",
                  transition: isInteracting ? "none" : "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)",
                }}
                className="max-h-full max-w-full rounded-xl object-contain shadow-2xl"
              />
            ) : (
              <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-zinc-800 bg-zinc-900/90 px-10 py-12 text-center shadow-xl">
                {item.isVideo ? (
                  <Film className="h-12 w-12 text-sky-400/80" />
                ) : (
                  <ImageIcon className="h-12 w-12 text-zinc-500" />
                )}
                <div className="max-w-xs text-sm font-medium text-zinc-200 break-all">
                  {item.filename}
                </div>
                {item.error && (
                  <div className="max-w-sm rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {item.error}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Right Animated Info Panel */}
      <aside
        aria-hidden={!showInfo}
        onClick={(e) => e.stopPropagation()}
        className={`shrink-0 overflow-hidden bg-zinc-950 text-xs transition-[max-height,width,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          showInfo
            ? "max-h-[45dvh] lg:max-h-full w-full lg:w-80 opacity-100 translate-y-0 lg:translate-y-0 lg:translate-x-0 border-t lg:border-t-0 lg:border-l border-zinc-800"
            : "max-h-0 lg:max-h-full w-full lg:w-0 opacity-0 translate-y-4 lg:translate-y-0 lg:translate-x-6 border-t-0 lg:border-l-0 pointer-events-none"
        }`}
      >
        <div className="flex h-full max-h-[45dvh] lg:max-h-full w-full lg:w-80 flex-col p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] overflow-y-auto overscroll-y-contain">
          <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
            <div className="flex items-center gap-2 font-semibold text-zinc-100 min-w-0">
              <Info className="h-4 w-4 text-emerald-400 shrink-0" />
              <span className="truncate">{item.filename}</span>
            </div>
            <button
              type="button"
              onClick={() => setShowInfo(false)}
              className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-4 space-y-3">
            {item.status && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3">
                <span className="flex items-center gap-1.5 text-zinc-400">
                  {item.status === "failed" ? (
                    <AlertTriangle className="h-3.5 w-3.5 text-rose-400" />
                  ) : (
                    <Info className="h-3.5 w-3.5 text-zinc-500" />
                  )}
                  {t("localPreview.status")}
                </span>
                <span className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold ${statusBadgeClass}`}>
                  {tStatus(item.status)}
                </span>
              </div>
            )}

            {item.error && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 space-y-1.5">
                <div className="flex items-center gap-1.5 font-medium text-rose-300">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  {t("localPreview.error")}
                </div>
                <p className="break-words text-[11px] leading-relaxed text-rose-200/90">
                  {item.error}
                </p>
              </div>
            )}

            <div className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-zinc-500">
                  {item.isVideo ? <Film className="h-3.5 w-3.5" /> : <ImageIcon className="h-3.5 w-3.5" />}
                  {t("localPreview.file")}
                </span>
                <span className="truncate max-w-[165px] text-right font-medium text-zinc-200" title={item.filename}>
                  {item.filename}
                </span>
              </div>
              {typeof item.sizeBytes === "number" && item.sizeBytes > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <FileArchive className="h-3.5 w-3.5" />
                    {t("lightbox.fileSize")}
                  </span>
                  <span className="text-zinc-200">{formatBytes(item.sizeBytes)}</span>
                </div>
              )}
              {typeof item.timestampMs === "number" && item.timestampMs > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Calendar className="h-3.5 w-3.5" />
                    {t("localPreview.time")}
                  </span>
                  <span className="text-zinc-200">{formatDate(item.timestampMs, lang)}</span>
                </div>
              )}
            </div>

            {item.localPath && (
              <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <FolderOpen className="h-3.5 w-3.5" />
                    {t("localPreview.path")}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyPath()}
                    className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800 cursor-pointer"
                  >
                    {copiedPath ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-400" />
                        {t("common.copied")}
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        {t("sync.copyPath")}
                      </>
                    )}
                  </button>
                </div>
                <div className="break-all font-mono text-[10.5px] leading-relaxed text-zinc-400">
                  {item.localPath}
                </div>
              </div>
            )}
          </div>

          <div className="mt-auto pt-4 space-y-2">
            {onRetry && (
              <button
                type="button"
                onClick={() => {
                  onRetry();
                  requestClose();
                }}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
              >
                <RotateCw className="h-3.5 w-3.5" />
                {t("common.retry")}
              </button>
            )}
            <button
              type="button"
              onClick={requestClose}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
            >
              <X className="h-3.5 w-3.5" />
              {t("common.close")}
            </button>
          </div>
        </div>
      </aside>

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
    </div>,
    document.body
  );
}
