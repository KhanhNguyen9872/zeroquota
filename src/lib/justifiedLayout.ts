import { formatDayHeading } from "./format";
import type { Language } from "./i18n";
import type { PhotoRecord } from "./types";

export const ROW_GAP = 4;
export const HEADER_HEIGHT = 44;

export function snapThumbDim(px: number, max = 384): number {
  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 1.5) : 1;
  const scaled = px * dpr;
  if (scaled <= 220) return 220;
  if (scaled <= 320) return 320;
  return max;
}

export function photoAspect(p: PhotoRecord): number {
  if (p.resWidth > 0 && p.resHeight > 0) {
    return Math.min(3.2, Math.max(0.35, p.resWidth / p.resHeight));
  }
  return 1.0;
}

export function initialGridWidth(): number {
  if (typeof window === "undefined") return 960;
  const vw = Math.floor(window.visualViewport?.width ?? window.innerWidth ?? 960);
  const pad = vw >= 640 ? 40 : 24;
  return Math.max(160, Math.min(960, vw - pad));
}

export function maxTilesPerRow(containerWidth: number): number {
  if (containerWidth < 480) return 4;
  if (containerWidth < 760) return 6;
  return 10;
}

export function targetRowHeightFor(width: number): number {
  if (width >= 1200) return 205;
  if (width >= 760) return 175;
  return 135;
}

export type JustifiedTile = {
  photo: PhotoRecord;
  width: number;
  height: number;
};

export type GridRow =
  | { type: "header"; label: string; dayKeys: string[] }
  | { type: "row"; height: number; tiles: JustifiedTile[] };

export function packJustifiedRows(
  items: PhotoRecord[],
  containerWidth: number,
  lang: Language,
  singleGroupLabel?: string,
  keyForItem?: (p: PhotoRecord) => string
): GridRow[] {
  const grouped: GridRow[] = [];
  if (items.length === 0 || containerWidth <= 0) return grouped;

  const targetH = targetRowHeightFor(containerWidth);
  const maxPerRow = maxTilesPerRow(containerWidth);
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
      dayKeys: day.photos
        .map((p) => (keyForItem ? keyForItem(p) : p.mediaKey))
        .filter(Boolean),
    });

    let buf: Array<{ photo: PhotoRecord; aspect: number }> = [];
    let sumAspect = 0;

    const flush = (justify: boolean) => {
      if (buf.length === 0) return;
      const gapsTotal = ROW_GAP * (buf.length - 1);
      const avail = Math.max(1, containerWidth - gapsTotal);
      let rowH = targetH;
      if (justify) {
        rowH = Math.round(
          Math.min(targetH * 1.38, Math.max(targetH * 0.68, avail / Math.max(0.1, sumAspect)))
        );
      } else if (sumAspect * rowH > avail) {
        rowH = Math.max(48, Math.floor(avail / Math.max(0.1, sumAspect)));
      }
      const minTile = Math.max(1, Math.min(36, Math.floor(avail / buf.length)));
      const tiles: JustifiedTile[] = buf.map(({ photo, aspect }) => ({
        photo,
        width: Math.max(minTile, Math.round(aspect * rowH)),
        height: rowH,
      }));
      let used = tiles.reduce((acc, t) => acc + t.width, 0) + gapsTotal;
      if (used > containerWidth && tiles.length > 0) {
        const innerUsed = Math.max(1, used - gapsTotal);
        const scale = Math.max(0.01, avail / innerUsed);
        rowH = Math.max(1, Math.floor(rowH * scale));
        for (const t of tiles) {
          t.width = Math.max(minTile, Math.floor(t.width * scale));
          t.height = rowH;
        }
        used = tiles.reduce((acc, t) => acc + t.width, 0) + gapsTotal;
        let overflow = used - containerWidth;
        // Trim excess pixels from the widest tiles until row width fits inside containerWidth
        while (overflow > 0) {
          let widestIdx = 0;
          for (let i = 1; i < tiles.length; i++) {
            if (tiles[i].width > tiles[widestIdx].width) widestIdx = i;
          }
          if (tiles[widestIdx].width <= 1) break;
          const trim = Math.min(overflow, tiles[widestIdx].width - 1);
          tiles[widestIdx].width -= trim;
          overflow -= trim;
        }
      } else if (justify && tiles.length > 0) {
        const diff = containerWidth - used;
        if (diff > 0 && diff <= tiles.length * 4 + 8) {
          tiles[tiles.length - 1].width += diff;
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
      if (estWidth >= containerWidth || buf.length >= maxPerRow) {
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
