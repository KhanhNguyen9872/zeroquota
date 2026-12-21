export type AspectPreset = "free" | "original" | "1:1" | "4:3" | "3:2" | "16:9" | "9:16";

export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AdjustState {
  exposure: number; // -100..100
  brightness: number; // -100..100
  contrast: number; // -100..100
  highlights: number; // -100..100
  shadows: number; // -100..100
  saturation: number; // -100..100
  warmth: number; // -100..100
  tint: number; // -100..100
  sharpness: number; // 0..100
  vignette: number; // 0..100
}

export type MarkupTool = "pen" | "highlighter" | "arrow" | "rect" | "blur" | "text";

export type MarkupStroke =
  | {
      kind: "pen" | "highlighter";
      points: Array<{ x: number; y: number }>;
      color: string;
      size: number;
    }
  | {
      kind: "arrow" | "rect" | "blur";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      color: string;
      size: number;
    }
  | {
      kind: "text";
      x: number;
      y: number;
      text: string;
      color: string;
      size: number;
    };

export interface PhotoEditState {
  crop: CropRect;
  aspect: AspectPreset;
  rotate90: 0 | 90 | 180 | 270;
  straighten: number; // -45..45 degrees
  flipH: boolean;
  flipV: boolean;
  adjust: AdjustState;
  filterId: string;
  filterStrength: number; // 0..100
  markups: MarkupStroke[];
}

export const DEFAULT_ADJUST: AdjustState = {
  exposure: 0,
  brightness: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  saturation: 0,
  warmth: 0,
  tint: 0,
  sharpness: 0,
  vignette: 0,
};

export const DEFAULT_CROP: CropRect = { x: 0, y: 0, w: 1, h: 1 };

export const DEFAULT_EDIT_STATE: PhotoEditState = {
  crop: { ...DEFAULT_CROP },
  aspect: "free",
  rotate90: 0,
  straighten: 0,
  flipH: false,
  flipV: false,
  adjust: { ...DEFAULT_ADJUST },
  filterId: "original",
  filterStrength: 100,
  markups: [],
};

export function cloneEditState(s: PhotoEditState): PhotoEditState {
  return {
    crop: { ...s.crop },
    aspect: s.aspect,
    rotate90: s.rotate90,
    straighten: s.straighten,
    flipH: s.flipH,
    flipV: s.flipV,
    adjust: { ...s.adjust },
    filterId: s.filterId,
    filterStrength: s.filterStrength,
    markups: s.markups.map((m) =>
      m.kind === "pen" || m.kind === "highlighter"
        ? { ...m, points: m.points.map((p) => ({ ...p })) }
        : { ...m }
    ),
  };
}

export function isDefaultCrop(crop: CropRect): boolean {
  return (
    Math.abs(crop.x) < 0.002 &&
    Math.abs(crop.y) < 0.002 &&
    Math.abs(crop.w - 1) < 0.002 &&
    Math.abs(crop.h - 1) < 0.002
  );
}

export function hasAnyEdits(s: PhotoEditState): boolean {
  if (!isDefaultCrop(s.crop)) return true;
  if (s.rotate90 !== 0 || Math.abs(s.straighten) > 0.05 || s.flipH || s.flipV) return true;
  if (s.filterId !== "original" && s.filterStrength > 0) return true;
  if (s.markups.length > 0) return true;
  return Object.values(s.adjust).some((v) => Math.abs(v) > 0.05);
}

export interface PhotoFilterPreset {
  id: string;
  label: string;
  exposure?: number;
  brightness?: number;
  contrast?: number;
  highlights?: number;
  shadows?: number;
  saturation?: number;
  warmth?: number;
  tint?: number;
  vignette?: number;
  fade?: number; // 0..1 matte lift
  grayscale?: number; // 0..1
  sepia?: number; // 0..1
}

export const PHOTO_FILTERS: PhotoFilterPreset[] = [
  { id: "original", label: "Original" },
  { id: "vivid", label: "Vivid", contrast: 18, saturation: 28, shadows: 10, highlights: -8 },
  { id: "west", label: "West", warmth: 24, contrast: 14, saturation: -8, fade: 0.08, vignette: 18 },
  { id: "palma", label: "Palma", warmth: 12, tint: -10, saturation: 18, shadows: 16, contrast: 8 },
  { id: "metro", label: "Metro", contrast: 24, saturation: -28, warmth: -12, fade: 0.05, vignette: 22 },
  { id: "eiffel", label: "Eiffel", exposure: 6, warmth: 16, saturation: -14, contrast: 10, fade: 0.1 },
  { id: "blush", label: "Blush", warmth: 10, tint: 22, brightness: 6, saturation: 10, fade: 0.06 },
  { id: "modena", label: "Modena", contrast: 26, warmth: 14, saturation: -6, highlights: -14, vignette: 24 },
  { id: "reel", label: "Reel", warmth: 20, contrast: 10, saturation: -22, fade: 0.16, sepia: 0.18 },
  { id: "vogue", label: "Vogue", contrast: 20, saturation: -18, brightness: 4, highlights: 10, tint: -6 },
  { id: "ollie", label: "Ollie", exposure: 8, shadows: 18, warmth: 6, saturation: 12, contrast: -6 },
  { id: "bazaar", label: "Bazaar", warmth: 28, saturation: 22, contrast: 12, shadows: -6 },
  { id: "alpaca", label: "Alpaca", contrast: -8, warmth: 14, saturation: -18, fade: 0.22, sepia: 0.1 },
  { id: "vista", label: "Vista", warmth: -18, saturation: 20, contrast: 16, highlights: -12, shadows: 12 },
  { id: "noir", label: "Noir", grayscale: 1, contrast: 42, shadows: -16, highlights: 12, vignette: 35 },
  { id: "bw", label: "B&W", grayscale: 1, contrast: 16, shadows: 8 },
];

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

export function getAspectRatioValue(preset: AspectPreset, transformedW: number, transformedH: number): number | null {
  switch (preset) {
    case "free":
      return null;
    case "original":
      return transformedH > 0 ? transformedW / transformedH : 1;
    case "1:1":
      return 1;
    case "4:3":
      return 4 / 3;
    case "3:2":
      return 3 / 2;
    case "16:9":
      return 16 / 9;
    case "9:16":
      return 9 / 16;
  }
}

export function fitCropToAspect(crop: CropRect, ratio: number, canvasW: number, canvasH: number): CropRect {
  if (canvasW <= 0 || canvasH <= 0 || ratio <= 0) return crop;
  const imgRatio = canvasW / canvasH;
  // normalized w/h ratio target = ratio / imgRatio
  const normRatio = ratio / imgRatio;
  const cx = crop.x + crop.w / 2;
  const cy = crop.y + crop.h / 2;
  let w = crop.w;
  let h = w / normRatio;
  if (h > 1) {
    h = 1;
    w = h * normRatio;
  }
  if (w > 1) {
    w = 1;
    h = w / normRatio;
  }
  w = Math.max(0.05, Math.min(1, w));
  h = Math.max(0.05, Math.min(1, h));
  const x = Math.max(0, Math.min(1 - w, cx - w / 2));
  const y = Math.max(0, Math.min(1 - h, cy - h / 2));
  return { x, y, w, h };
}

export function computeTransformedBounds(
  srcW: number,
  srcH: number,
  rotate90: 0 | 90 | 180 | 270,
  straightenDeg: number
): { width: number; height: number; autoZoom: number } {
  const swapped = rotate90 === 90 || rotate90 === 270;
  const width = swapped ? srcH : srcW;
  const height = swapped ? srcW : srcH;
  const rad = (Math.abs(straightenDeg) * Math.PI) / 180;
  if (rad < 0.0001 || width <= 0 || height <= 0) {
    return { width, height, autoZoom: 1 };
  }
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // Minimal uniform scale so rotated rectangle fully covers output frame (zero black corners).
  const autoZoom = cos + sin * Math.max(width / height, height / width);
  return { width, height, autoZoom };
}

export function computeAutoEnhance(source: HTMLImageElement | HTMLCanvasElement): Partial<AdjustState> {
  const maxS = 160;
  const sw = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const sh = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  if (sw <= 0 || sh <= 0) return {};
  const scale = Math.min(1, maxS / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) return {};
  ctx.drawImage(source, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const hist = new Uint32Array(256);
  let satSum = 0;
  const count = w * h;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const luma = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
    hist[luma < 0 ? 0 : luma > 255 ? 255 : luma]++;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    satSum += max > 0 ? (max - min) / max : 0;
  }
  const percentile = (p: number) => {
    const target = count * p;
    let acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= target) return i;
    }
    return 255;
  };
  const p5 = percentile(0.05);
  const p50 = percentile(0.5);
  const p95 = percentile(0.95);
  const range = Math.max(40, p95 - p5);
  const avgSat = satSum / Math.max(1, count);

  const exposure = Math.round(Math.max(-22, Math.min(24, ((124 - p50) / 128) * 28)));
  const contrast = Math.round(Math.max(-5, Math.min(28, ((210 - range) / 170) * 32)));
  const shadows = Math.round(Math.max(0, Math.min(26, ((60 - p5) / 60) * 24)));
  const highlights = Math.round(Math.max(-24, Math.min(0, ((225 - p95) / 40) * 16)));
  const saturation = Math.round(Math.max(4, Math.min(22, (0.34 - avgSat) * 45)));

  return { exposure, contrast, shadows, highlights, saturation };
}

function applyUnsharpMask(imageData: ImageData, amount: number): void {
  const { width: w, height: h, data } = imageData;
  if (w < 3 || h < 3 || amount <= 0) return;
  const src = new Uint8ClampedArray(data);
  const k = (amount / 100) * 1.15;
  for (let y = 1; y < h - 1; y++) {
    const rowOff = y * w * 4;
    for (let x = 1; x < w - 1; x++) {
      const i = rowOff + x * 4;
      for (let ch = 0; ch < 3; ch++) {
        const center = src[i + ch];
        const avg =
          (src[i - 4 + ch] +
            src[i + 4 + ch] +
            src[i - w * 4 + ch] +
            src[i + w * 4 + ch]) *
          0.25;
        data[i + ch] = clamp255(center + (center - avg) * k);
      }
    }
  }
}

function drawMarkups(ctx: CanvasRenderingContext2D, w: number, h: number, markups: MarkupStroke[]): void {
  const baseUnit = Math.max(1, Math.min(w, h) / 600);
  for (const m of markups) {
    if (m.kind === "blur") {
      const rx = Math.round(Math.min(m.x1, m.x2) * w);
      const ry = Math.round(Math.min(m.y1, m.y2) * h);
      const rw = Math.round(Math.abs(m.x2 - m.x1) * w);
      const rh = Math.round(Math.abs(m.y2 - m.y1) * h);
      if (rw < 4 || rh < 4) continue;
      const cx = Math.max(0, rx);
      const cy = Math.max(0, ry);
      const cw = Math.min(w - cx, rw);
      const ch = Math.min(h - cy, rh);
      if (cw < 4 || ch < 4) continue;
      const blockSize = Math.max(6, Math.round(Math.max(cw, ch) / 14 * (m.size / 12 + 0.6)));
      const tw = Math.max(1, Math.round(cw / blockSize));
      const th = Math.max(1, Math.round(ch / blockSize));
      const tmp = document.createElement("canvas");
      tmp.width = tw;
      tmp.height = th;
      const tctx = tmp.getContext("2d");
      if (tctx) {
        tctx.drawImage(ctx.canvas, cx, cy, cw, ch, 0, 0, tw, th);
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(tmp, 0, 0, tw, th, cx, cy, cw, ch);
        ctx.restore();
      }
      continue;
    }

    ctx.save();
    ctx.strokeStyle = m.color;
    ctx.fillStyle = m.color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (m.kind === "pen" || m.kind === "highlighter") {
      if (m.points.length === 0) {
        ctx.restore();
        continue;
      }
      ctx.globalAlpha = m.kind === "highlighter" ? 0.36 : 1;
      ctx.lineWidth = Math.max(2, m.size * baseUnit * (m.kind === "highlighter" ? 2.4 : 1));
      ctx.beginPath();
      ctx.moveTo(m.points[0].x * w, m.points[0].y * h);
      for (let i = 1; i < m.points.length; i++) {
        const prev = m.points[i - 1];
        const curr = m.points[i];
        const mx = ((prev.x + curr.x) / 2) * w;
        const my = ((prev.y + curr.y) / 2) * h;
        ctx.quadraticCurveTo(prev.x * w, prev.y * h, mx, my);
      }
      const last = m.points[m.points.length - 1];
      ctx.lineTo(last.x * w, last.y * h);
      ctx.stroke();
    } else if (m.kind === "rect") {
      ctx.lineWidth = Math.max(2, m.size * baseUnit);
      ctx.strokeRect(
        Math.min(m.x1, m.x2) * w,
        Math.min(m.y1, m.y2) * h,
        Math.abs(m.x2 - m.x1) * w,
        Math.abs(m.y2 - m.y1) * h
      );
    } else if (m.kind === "arrow") {
      const x1 = m.x1 * w;
      const y1 = m.y1 * h;
      const x2 = m.x2 * w;
      const y2 = m.y2 * h;
      const lw = Math.max(2.5, m.size * baseUnit);
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = Math.max(12, lw * 3.8);
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(
        x2 - headLen * Math.cos(angle - Math.PI / 6),
        y2 - headLen * Math.sin(angle - Math.PI / 6)
      );
      ctx.lineTo(
        x2 - headLen * Math.cos(angle + Math.PI / 6),
        y2 - headLen * Math.sin(angle + Math.PI / 6)
      );
      ctx.closePath();
      ctx.fill();
    } else if (m.kind === "text") {
      const fontSize = Math.max(14, Math.round(m.size * baseUnit * 4.2));
      ctx.font = `700 ${fontSize}px system-ui, -apple-system, sans-serif`;
      ctx.textBaseline = "top";
      ctx.lineWidth = Math.max(2.5, fontSize * 0.14);
      ctx.strokeStyle = "rgba(0,0,0,0.65)";
      const tx = m.x * w;
      const ty = m.y * h;
      const lines = m.text.split("\n");
      lines.forEach((line, idx) => {
        const ly = ty + idx * fontSize * 1.18;
        ctx.strokeText(line, tx, ly);
        ctx.fillText(line, tx, ly);
      });
    }
    ctx.restore();
  }
}

export function renderEditedCanvas(
  source: HTMLImageElement | HTMLCanvasElement,
  state: PhotoEditState,
  target: HTMLCanvasElement,
  opts?: { maxDim?: number; applyCrop?: boolean; applyMarkups?: boolean; compareOriginal?: boolean }
): void {
  const sw = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const sh = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  if (sw <= 0 || sh <= 0) return;

  const applyCrop = opts?.applyCrop !== false;
  const applyMarkups = opts?.applyMarkups !== false;
  const compareOriginal = Boolean(opts?.compareOriginal);
  const maxDim = opts?.maxDim ?? 4096;

  if (compareOriginal) {
    const scale = Math.min(1, maxDim / Math.max(sw, sh));
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));
    if (target.width !== dw) target.width = dw;
    if (target.height !== dh) target.height = dh;
    const ctx = target.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, dw, dh);
    ctx.drawImage(source, 0, 0, dw, dh);
    return;
  }

  const { width: trW, height: trH, autoZoom } = computeTransformedBounds(
    sw,
    sh,
    state.rotate90,
    state.straighten
  );

  const crop = applyCrop ? state.crop : DEFAULT_CROP;
  const regionW = Math.max(1, trW * crop.w);
  const regionH = Math.max(1, trH * crop.h);
  const scale = Math.min(1, maxDim / Math.max(regionW, regionH));
  const outW = Math.max(1, Math.round(regionW * scale));
  const outH = Math.max(1, Math.round(regionH * scale));

  if (target.width !== outW) target.width = outW;
  if (target.height !== outH) target.height = outH;
  const ctx = target.getContext("2d", { willReadFrequently: true });
  if (!ctx) return;
  ctx.save();
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, outW, outH);

  // Translate to cropped region origin inside full transformed frame
  const fullOutW = trW * scale;
  const fullOutH = trH * scale;
  ctx.translate(fullOutW / 2 - crop.x * fullOutW, fullOutH / 2 - crop.y * fullOutH);
  ctx.scale(state.flipH ? -1 : 1, state.flipV ? -1 : 1);
  ctx.rotate(((state.rotate90 + state.straighten) * Math.PI) / 180);
  ctx.scale(autoZoom, autoZoom);
  ctx.drawImage(source, -(sw * scale) / 2, -(sh * scale) / 2, sw * scale, sh * scale);
  ctx.restore();

  const preset =
    state.filterId !== "original"
      ? PHOTO_FILTERS.find((f) => f.id === state.filterId)
      : undefined;
  const fAmt = preset ? Math.max(0, Math.min(1, state.filterStrength / 100)) : 0;

  const adj = state.adjust;
  const exposure = adj.exposure + (preset?.exposure ?? 0) * fAmt;
  const brightness = adj.brightness + (preset?.brightness ?? 0) * fAmt;
  const contrast = adj.contrast + (preset?.contrast ?? 0) * fAmt;
  const highlights = adj.highlights + (preset?.highlights ?? 0) * fAmt;
  const shadows = adj.shadows + (preset?.shadows ?? 0) * fAmt;
  const saturation = adj.saturation + (preset?.saturation ?? 0) * fAmt;
  const warmth = adj.warmth + (preset?.warmth ?? 0) * fAmt;
  const tint = adj.tint + (preset?.tint ?? 0) * fAmt;
  const vignette = Math.max(0, Math.min(100, adj.vignette + (preset?.vignette ?? 0) * fAmt));
  const fade = (preset?.fade ?? 0) * fAmt;
  const grayscale = (preset?.grayscale ?? 0) * fAmt;
  const sepia = (preset?.sepia ?? 0) * fAmt;

  const needsPixels =
    Math.abs(exposure) > 0.05 ||
    Math.abs(brightness) > 0.05 ||
    Math.abs(contrast) > 0.05 ||
    Math.abs(highlights) > 0.05 ||
    Math.abs(shadows) > 0.05 ||
    Math.abs(saturation) > 0.05 ||
    Math.abs(warmth) > 0.05 ||
    Math.abs(tint) > 0.05 ||
    fade > 0.001 ||
    grayscale > 0.001 ||
    sepia > 0.001 ||
    adj.sharpness > 0.05;

  if (needsPixels) {
    const imgData = ctx.getImageData(0, 0, outW, outH);
    const d = imgData.data;
    const expMul = Math.pow(2, exposure / 100);
    const briAdd = (brightness / 100) * 65;
    const cVal = contrast * 1.65;
    const cFactor = (259 * (cVal + 255)) / (255 * (259 - cVal));
    const satMul = 1 + saturation / 100;
    const warmShift = (warmth / 100) * 28;
    const tintShift = (tint / 100) * 22;
    const hlFactor = (highlights / 100) * 58;
    const shFactor = (shadows / 100) * 58;
    const fadeLift = fade * 38;

    for (let i = 0; i < d.length; i += 4) {
      let r = d[i] * expMul + briAdd;
      let g = d[i + 1] * expMul + briAdd;
      let b = d[i + 2] * expMul + briAdd;

      if (hlFactor !== 0 || shFactor !== 0) {
        const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        const clampedLum = lum < 0 ? 0 : lum > 1 ? 1 : lum;
        if (shFactor !== 0) {
          const wSh = (1 - clampedLum) * (1 - clampedLum);
          const add = shFactor * wSh;
          r += add;
          g += add;
          b += add;
        }
        if (hlFactor !== 0) {
          const wHl = clampedLum * clampedLum;
          const add = hlFactor * wHl;
          r += add;
          g += add;
          b += add;
        }
      }

      if (warmShift !== 0 || tintShift !== 0) {
        r += warmShift + tintShift * 0.45;
        g -= tintShift * 0.55;
        b -= warmShift - tintShift * 0.45;
      }

      if (contrast !== 0) {
        r = cFactor * (r - 128) + 128;
        g = cFactor * (g - 128) + 128;
        b = cFactor * (b - 128) + 128;
      }

      if (saturation !== 0) {
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = lum + (r - lum) * satMul;
        g = lum + (g - lum) * satMul;
        b = lum + (b - lum) * satMul;
      }

      if (sepia > 0.001) {
        const sr = r * 0.393 + g * 0.769 + b * 0.189;
        const sg = r * 0.349 + g * 0.686 + b * 0.168;
        const sb = r * 0.272 + g * 0.534 + b * 0.131;
        r = r + (sr - r) * sepia;
        g = g + (sg - g) * sepia;
        b = b + (sb - b) * sepia;
      }

      if (grayscale > 0.001) {
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        r = r + (lum - r) * grayscale;
        g = g + (lum - g) * grayscale;
        b = b + (lum - b) * grayscale;
      }

      if (fadeLift > 0.001) {
        r = r * (1 - fade * 0.16) + fadeLift;
        g = g * (1 - fade * 0.16) + fadeLift;
        b = b * (1 - fade * 0.16) + fadeLift;
      }

      d[i] = clamp255(r);
      d[i + 1] = clamp255(g);
      d[i + 2] = clamp255(b);
    }

    if (adj.sharpness > 0.05) {
      applyUnsharpMask(imgData, adj.sharpness);
    }
    ctx.putImageData(imgData, 0, 0);
  }

  if (vignette > 0.5) {
    const rad = Math.hypot(outW / 2, outH / 2);
    const grad = ctx.createRadialGradient(outW / 2, outH / 2, rad * 0.32, outW / 2, outH / 2, rad);
    grad.addColorStop(0, "rgba(0,0,0,0)");
    grad.addColorStop(1, `rgba(0,0,0,${(vignette / 100) * 0.72})`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, outW, outH);
  }

  if (applyMarkups && state.markups.length > 0) {
    drawMarkups(ctx, outW, outH, state.markups);
  }
}

export async function exportEditedBlob(
  source: HTMLImageElement | HTMLCanvasElement,
  state: PhotoEditState,
  mimeType: "image/jpeg" | "image/png" = "image/jpeg",
  quality = 0.93
): Promise<Blob> {
  const canvas = document.createElement("canvas");
  renderEditedCanvas(source, state, canvas, {
    maxDim: 4096,
    applyCrop: true,
    applyMarkups: true,
  });
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("Canvas export failed"))),
      mimeType,
      mimeType === "image/jpeg" ? quality : undefined
    );
  });
}
