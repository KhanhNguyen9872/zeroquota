import { X, Trash2, Sparkles, HardDrive, CheckCircle2, Calendar, Film } from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, formatDate, formatDuration } from "../lib/format";
import type { PhotoRecord } from "../lib/types";

interface LightboxProps {
  photo: PhotoRecord;
  onClose: () => void;
  onTrash: (p: PhotoRecord) => void;
  onReclaim: (p: PhotoRecord) => void;
}

export function Lightbox({ photo, onClose, onTrash, onReclaim }: LightboxProps) {
  const fullUrl = bridge.thumbProxyUrl(photo.mediaKey, 1600, 1600, false);
  return (
    <div
      className="fixed inset-0 z-50 flex bg-black/90 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="flex flex-1 items-center justify-center p-8"
        onClick={(e) => e.stopPropagation()}
      >
        {photo.thumbUrl ? (
          <img
            src={fullUrl}
            alt={photo.filename}
            className="max-h-full max-w-full rounded-lg object-contain shadow-2xl"
          />
        ) : (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-10 text-zinc-500">
            No preview URL cached
          </div>
        )}
      </div>

      <div
        className="flex w-80 shrink-0 flex-col border-l border-zinc-800 bg-zinc-950 p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-zinc-100 truncate pr-2">
            {photo.filename || photo.mediaKey}
          </h3>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 text-xs">
          <div
            className={`flex items-center gap-2 rounded-xl border p-3 ${
              photo.takesUpSpace
                ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
            }`}
          >
            {photo.takesUpSpace ? (
              <>
                <HardDrive className="h-4 w-4 shrink-0" />
                <span>
                  Consumes quota: <strong>{formatBytes(photo.spaceTaken || photo.sizeBytes)}</strong>
                </span>
              </>
            ) : (
              <>
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>Doesn&apos;t take up storage space</span>
              </>
            )}
          </div>

          <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-zinc-500">
                <Calendar className="h-3.5 w-3.5" /> Captured
              </span>
              <span className="text-zinc-200">{formatDate(photo.timestampMs)}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-500">Resolution</span>
              <span className="text-zinc-200">
                {photo.resWidth} × {photo.resHeight}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-500">File size</span>
              <span className="text-zinc-200">{formatBytes(photo.sizeBytes)}</span>
            </div>
            {photo.isVideo && (
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-zinc-500">
                  <Film className="h-3.5 w-3.5" /> Duration
                </span>
                <span className="text-zinc-200">{formatDuration(photo.durationMs)}</span>
              </div>
            )}
            <div className="flex items-center justify-between">
              <span className="text-zinc-500">Quality</span>
              <span className="text-zinc-200">
                {photo.isOriginalQuality === true
                  ? "Original"
                  : photo.isOriginalQuality === false
                  ? "Storage Saver"
                  : "Unknown"}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-500">Albums</span>
              <span className="text-zinc-200">{photo.albums.length}</span>
            </div>
          </div>

          <div className="break-all rounded-xl border border-zinc-800 bg-zinc-900/40 p-3 font-mono text-[10px] text-zinc-500">
            <div>mediaKey: {photo.mediaKey}</div>
            {photo.dedupKey && <div className="mt-1">dedupKey: {photo.dedupKey}</div>}
          </div>
        </div>

        <div className="mt-auto space-y-2 pt-5">
          {photo.takesUpSpace && (
            <button
              onClick={() => onReclaim(photo)}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Reclaim Storage
            </button>
          )}
          <button
            onClick={() => onTrash(photo)}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/20 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Move to Trash
          </button>
        </div>
      </div>
    </div>
  );
}
