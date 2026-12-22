import { memo, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Check, Film, HardDrive, Heart, Image as ImageIcon, Lock, Trash2 } from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, formatDuration } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { snapThumbDim } from "../lib/justifiedLayout";
import type { CloudDragItemMeta } from "../lib/useCloudDrag";
import type { PhotoRecord } from "../lib/types";
import type { LightboxOriginRect } from "./Lightbox";

export interface JustifiedMediaTileProps {
  photo: PhotoRecord;
  tileWidth: number;
  tileHeight: number;
  isSelected: boolean;
  selectMode: boolean;
  fallbackKind?: "photo" | "locked" | "trash";
  dragKey?: string;
  getCardDragProps: (item: CloudDragItemMeta) => {
    "data-zq-drag-key": string;
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  };
  shouldSuppressClick: () => boolean;
  onOpen: (p: PhotoRecord, origin?: LightboxOriginRect) => void;
  onToggleSelect: (key: string, shiftKey: boolean) => void;
  onContextMenu: (
    e: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void },
    p: PhotoRecord
  ) => void;
}

export const JustifiedMediaTile = memo(function JustifiedMediaTile({
  photo,
  tileWidth,
  tileHeight,
  isSelected,
  selectMode,
  fallbackKind = "photo",
  dragKey,
  getCardDragProps,
  shouldSuppressClick,
  onOpen,
  onToggleSelect,
  onContextMenu,
}: JustifiedMediaTileProps) {
  const { t } = useI18n();
  const imgRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);
  const [activeSrc, setActiveSrc] = useState("");
  const actionKey = dragKey ?? photo.mediaKey;

  const dragProps = getCardDragProps({
    key: actionKey,
    label: photo.filename || photo.mediaKey,
    thumbKey: photo.mediaKey,
    isVideo: photo.isVideo,
    takesUpSpace: Boolean(photo.takesUpSpace),
  });

  const reqW = snapThumbDim(tileWidth, 384);
  const reqH = snapThumbDim(tileHeight, 320);
  const thumbSrc = photo.thumbUrl
    ? bridge.thumbProxyUrl(photo.mediaKey, reqW, reqH, false, false)
    : "";

  useLayoutEffect(() => {
    setErrored(false);
    if (activeSrc === thumbSrc && imgRef.current?.complete && imgRef.current.naturalWidth > 0) {
      setLoaded(true);
    } else {
      setLoaded(false);
    }
  }, [photo.mediaKey, thumbSrc, activeSrc]);

  // Brief 65ms settle delay skips firing network requests for rows flung past during fast scroll
  useEffect(() => {
    if (!thumbSrc) {
      setActiveSrc("");
      return;
    }
    const timer = window.setTimeout(() => {
      setActiveSrc(thumbSrc);
    }, 65);
    return () => {
      window.clearTimeout(timer);
    };
  }, [thumbSrc]);

  useEffect(() => {
    const img = imgRef.current;
    return () => {
      if (img) {
        img.src = "";
        img.removeAttribute("src");
      }
    };
  }, [activeSrc, errored]);

  const FallbackIcon =
    fallbackKind === "locked" ? Lock : fallbackKind === "trash" ? Trash2 : ImageIcon;

  return (
    <div
      style={{ width: `${tileWidth}px`, height: `${tileHeight}px` }}
      onClick={(e) => {
        if (shouldSuppressClick()) return;
        if (e.shiftKey || selectMode) {
          onToggleSelect(actionKey, e.shiftKey);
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
          {activeSrc && (
            <img
              ref={imgRef}
              src={activeSrc}
              alt={photo.filename}
              loading="lazy"
              decoding="async"
              fetchPriority="low"
              onLoad={() => setLoaded(true)}
              onError={() => setErrored(true)}
              className={`h-full w-full object-cover transition-opacity duration-200 ${
                loaded ? "opacity-100" : "opacity-0"
              }`}
            />
          )}
        </>
      ) : (
        <div className="flex h-full flex-col items-center justify-center gap-1.5 text-zinc-500 p-2 text-center">
          <FallbackIcon
            className={`h-5 w-5 opacity-70 ${
              fallbackKind === "locked" ? "text-amber-400" : fallbackKind === "trash" ? "text-rose-400" : ""
            }`}
          />
          <span className="max-w-full truncate text-[10px]">
            {photo.filename || t("photos.noPreview")}
          </span>
        </div>
      )}

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onToggleSelect(actionKey, e.shiftKey);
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
            title={t("photos.consumesTooltip", {
              size: formatBytes(photo.spaceTaken || photo.sizeBytes),
            })}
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
