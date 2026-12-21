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
        const overflow = used - containerWidth;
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
