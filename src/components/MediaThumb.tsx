import { useEffect, useState, type MouseEvent } from "react";
import { Film, Image as ImageIcon } from "lucide-react";
import { bridge } from "../lib/bridge";

export interface MediaThumbProps {
  mediaKey?: string | null;
  localPath?: string | null;
  isVideo?: boolean;
  size?: "sm" | "md";
  alt?: string;
  className?: string;
  title?: string;
  onClick?: (e: MouseEvent<HTMLElement>) => void;
}

export function MediaThumb({
  mediaKey,
  localPath,
  isVideo = false,
  size = "sm",
  alt = "",
  className = "",
  title,
  onClick,
}: MediaThumbProps) {
  const [cloudFailed, setCloudFailed] = useState(false);
  const [localFailed, setLocalFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setCloudFailed(false);
  }, [mediaKey]);

  useEffect(() => {
    setLocalFailed(false);
  }, [localPath]);

  const cleanKey = mediaKey?.trim() || "";
  const cleanPath = localPath?.trim() || "";

  let src: string | null = null;
  let sourceKind: "cloud" | "local" | null = null;

  if (cleanKey && !cloudFailed) {
    src = bridge.thumbProxyUrl(cleanKey, 96, 96, true);
    sourceKind = "cloud";
  } else if (cleanPath && !isVideo && !localFailed) {
    src = bridge.localMediaUrl(cleanPath, true);
    sourceKind = "local";
  }

  useEffect(() => {
    setLoaded(false);
  }, [src]);

  const sizeClass = size === "md" ? "h-10 w-10" : "h-9 w-9";
  const interactiveClass = onClick
    ? "cursor-pointer transition hover:ring-2 hover:ring-emerald-400/60"
    : "";

  const content = (
    <>
      {src ? (
        <>
          {!loaded && <div className="absolute inset-0 zq-skeleton" />}
          <img
            src={src}
            alt={alt}
            loading="lazy"
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={() => {
              setLoaded(false);
              if (sourceKind === "cloud") setCloudFailed(true);
              else if (sourceKind === "local") setLocalFailed(true);
            }}
            className={`h-full w-full object-cover transition-opacity duration-200 ${
              loaded ? "opacity-100" : "opacity-0"
            }`}
          />
        </>
      ) : isVideo ? (
        <Film className="h-4 w-4 text-sky-400" />
      ) : (
        <ImageIcon className="h-4 w-4 text-zinc-500" />
      )}
      {isVideo && src && loaded && (
        <span className="pointer-events-none absolute bottom-0.5 right-0.5 rounded bg-black/75 p-0.5 text-sky-300">
          <Film className="h-2.5 w-2.5" />
        </span>
      )}
    </>
  );

  const baseClass = `relative ${sizeClass} shrink-0 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900 flex items-center justify-center ${interactiveClass} ${className}`;

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={title}
        className={baseClass}
      >
        {content}
      </button>
    );
  }

  return (
    <div title={title} className={baseClass}>
      {content}
    </div>
  );
}
