import { useEffect, useState } from "react";
import {
  Calendar,
  Camera,
  CheckCircle2,
  Film,
  Folder,
  HardDrive,
  Info,
  Loader2,
  MapPin,
  Play,
  Smartphone,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, formatDate, formatDuration } from "../lib/format";
import type { PhotoRecord, RichMediaDetails } from "../lib/types";
import { ConfirmDialog } from "./ConfirmDialog";

interface LightboxProps {
  photo: PhotoRecord;
  onClose: () => void;
  onTrash: (p: PhotoRecord) => void;
  onReclaim: (p: PhotoRecord) => void;
}

export function Lightbox({ photo, onClose, onTrash, onReclaim }: LightboxProps) {
  const [details, setDetails] = useState<RichMediaDetails | null>(null);
  const [loadingDetails, setLoadingDetails] = useState(true);
  const [fullLoaded, setFullLoaded] = useState(false);
  const [playingVideo, setPlayingVideo] = useState(false);
  const [showInfo, setShowInfo] = useState(true);
  const [confirmKind, setConfirmKind] = useState<null | "trash" | "reclaim">(null);

  const previewUrl = bridge.thumbProxyUrl(photo.mediaKey, 280, 280, true, false);
  const fullUrl = bridge.thumbProxyUrl(photo.mediaKey, 2048, 2048, false, true);
  const videoUrl = bridge.mediaStreamUrl(photo.mediaKey);

  useEffect(() => {
    setDetails(null);
    setFullLoaded(false);
    setPlayingVideo(false);
    setLoadingDetails(true);
    let cancelled = false;
    bridge
      .getPhotoDetails(photo.mediaKey)
      .then((d) => {
        if (!cancelled) setDetails(d);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingDetails(false);
      });
    return () => {
      cancelled = true;
    };
  }, [photo.mediaKey]);

  const filename = details?.filename || photo.filename || photo.mediaKey;
  const width = details?.resWidth || photo.resWidth;
  const height = details?.resHeight || photo.resHeight;
  const sizeBytes = details?.sizeBytes || photo.sizeBytes;
  const takesUpSpace = details?.takesUpSpace ?? photo.takesUpSpace;
  const spaceTaken = details?.spaceTaken || photo.spaceTaken || sizeBytes;
  const isOriginal = details?.isOriginalQuality ?? photo.isOriginalQuality;
  const capturedMs = details?.timestampMs || photo.timestampMs;
  const uploadMs = details?.uploadTimestampMs || photo.creationTimestampMs;
  const isVideo = details?.isVideo ?? photo.isVideo;
  const mp = width > 0 && height > 0 ? ((width * height) / 1_000_000).toFixed(1) : null;

  return (
    <div
      className="zq-animate-fade fixed inset-0 z-50 flex flex-col lg:flex-row bg-black/92 backdrop-blur-sm"
      onClick={onClose}
    >
      {/* Media Viewport */}
      <div
        className="relative flex flex-1 min-h-0 items-center justify-center p-4 sm:p-8"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="absolute right-3 top-3 z-20 flex items-center gap-2">
          <button
            onClick={() => setShowInfo((s) => !s)}
            className={`rounded-lg p-2 text-xs transition cursor-pointer ${
              showInfo
                ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                : "bg-zinc-900/80 text-zinc-300 border border-zinc-700"
            }`}
            title="Toggle info panel"
          >
            <Info className="h-4 w-4" />
          </button>
          <button
            onClick={onClose}
            className="rounded-lg border border-zinc-700 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {isVideo ? (
          playingVideo ? (
            <video
              src={videoUrl}
              controls
              autoPlay
              playsInline
              className="max-h-full max-w-full rounded-lg shadow-2xl bg-black"
            />
          ) : (
            <div className="relative flex items-center justify-center max-h-full max-w-full">
              <img
                src={previewUrl}
                alt={filename}
                className="max-h-[75vh] max-w-full rounded-lg object-contain shadow-2xl"
              />
              <button
                onClick={() => setPlayingVideo(true)}
                className="absolute flex h-16 w-16 items-center justify-center rounded-full bg-black/70 text-white border border-white/30 backdrop-blur transition hover:scale-105 hover:bg-emerald-500 hover:text-zinc-950 cursor-pointer"
                title="Play video (streams on demand)"
              >
                <Play className="h-7 w-7 fill-current ml-0.5" />
              </button>
            </div>
          )
        ) : (
          <div className="relative flex items-center justify-center max-h-full max-w-full">
            {!fullLoaded && (
              <img
                src={previewUrl}
                alt={filename}
                className="max-h-[80vh] max-w-full rounded-lg object-contain opacity-85 blur-[1px]"
              />
            )}
            <img
              src={fullUrl}
              alt={filename}
              onLoad={() => setFullLoaded(true)}
              className={`max-h-[85vh] max-w-full rounded-lg object-contain shadow-2xl transition-opacity duration-200 ${
                fullLoaded ? "opacity-100" : "opacity-0 absolute inset-0 m-auto"
              }`}
            />
            {!fullLoaded && (
              <div className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 rounded-full bg-black/75 px-3 py-1 text-[11px] text-zinc-200 border border-zinc-700/80">
                <Loader2 className="h-3 w-3 animate-spin text-emerald-400" />
                Loading full resolution...
              </div>
            )}
          </div>
        )}
      </div>

      {/* Rich Info Panel */}
      {showInfo && (
        <div
          className="flex w-full lg:w-88 max-h-[45vh] lg:max-h-full shrink-0 flex-col border-t lg:border-t-0 lg:border-l border-zinc-800 bg-zinc-950 p-4 sm:p-5 overflow-y-auto"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mb-4 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-zinc-100 truncate" title={filename}>
              {filename}
            </h3>
            {loadingDetails && (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400 shrink-0" />
            )}
          </div>

          <div className="space-y-3 text-xs">
            <div
              className={`flex items-center gap-2 rounded-xl border p-3 ${
                takesUpSpace
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                  : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
              }`}
            >
              {takesUpSpace ? (
                <>
                  <HardDrive className="h-4 w-4 shrink-0" />
                  <span>
                    Uses storage: <strong>{formatBytes(spaceTaken)}</strong>
                  </span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>Zero quota (doesn&apos;t use storage)</span>
                </>
              )}
            </div>

            {details?.description && (
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-3 text-zinc-300 whitespace-pre-wrap">
                {details.description}
              </div>
            )}

            <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-zinc-500">
                  <Calendar className="h-3.5 w-3.5" /> Captured
                </span>
                <span className="text-zinc-200 text-right">{formatDate(capturedMs)}</span>
              </div>
              {uploadMs > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Upload className="h-3.5 w-3.5" /> Uploaded
                  </span>
                  <span className="text-zinc-200 text-right">{formatDate(uploadMs)}</span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">Quality</span>
                <span className="text-zinc-200 font-medium">
                  {isOriginal === true
                    ? "Original Quality"
                    : isOriginal === false
                    ? "Storage Saver"
                    : "Unknown"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">Resolution</span>
                <span className="text-zinc-200">
                  {width} × {height}
                  {mp ? ` (${mp} MP)` : ""}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">File size</span>
                <span className="text-zinc-200">{formatBytes(sizeBytes)}</span>
              </div>
              {isVideo && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Film className="h-3.5 w-3.5" /> Duration
                  </span>
                  <span className="text-zinc-200">
                    {formatDuration(details?.durationMs || photo.durationMs)}
                  </span>
                </div>
              )}
              {details?.uploadSource && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Smartphone className="h-3.5 w-3.5" /> Source
                  </span>
                  <span className="text-zinc-200 text-right">{details.uploadSource}</span>
                </div>
              )}
              {(details?.cameraMake || details?.cameraModel) && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Camera className="h-3.5 w-3.5" /> Camera
                  </span>
                  <span className="text-zinc-200 text-right">
                    {[details.cameraMake, details.cameraModel].filter(Boolean).join(" ")}
                  </span>
                </div>
              )}
              {(details?.aperture || details?.exposureTime || details?.iso || details?.focalLength) && (
                <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-400 border-t border-zinc-800/80 pt-2">
                  <span>EXIF</span>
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
                    <MapPin className="h-3.5 w-3.5" /> Location
                  </span>
                  <span className="text-zinc-200 text-right">{details.locationName}</span>
                </div>
              )}
              {details && details.albums.length > 0 && (
                <div className="border-t border-zinc-800/80 pt-2 space-y-1">
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <Folder className="h-3.5 w-3.5" /> Albums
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
              <div>mediaKey: {photo.mediaKey}</div>
              {(details?.dedupKey || photo.dedupKey) && (
                <div className="mt-1">dedupKey: {details?.dedupKey || photo.dedupKey}</div>
              )}
            </div>
          </div>

          <div className="mt-auto space-y-2 pt-4">
            {takesUpSpace && (
              <button
                onClick={() => setConfirmKind("reclaim")}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Reclaim Storage
              </button>
            )}
            <button
              onClick={() => setConfirmKind("trash")}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/20 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Move to Trash
            </button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmKind === "trash"}
        title="Move this item to Trash?"
        description={`"${filename}" will be moved to Google Photos Trash.`}
        confirmLabel="Yes, Move to Trash"
        cancelLabel="No"
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          setConfirmKind(null);
          onTrash(photo);
        }}
      />

      <ConfirmDialog
        open={confirmKind === "reclaim"}
        title="Reclaim this item?"
        description={`"${filename}" will be downloaded locally, verified, moved to Trash, and re-uploaded as zero-quota with its metadata restored.`}
        confirmLabel="Yes, Reclaim"
        cancelLabel="No"
        danger={false}
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          setConfirmKind(null);
          onReclaim(photo);
        }}
      />
    </div>
  );
}
