import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  Check,
  Crop,
  Download,
  Eye,
  FlipHorizontal2,
  FlipVertical2,
  Grid,
  Highlighter,
  Loader2,
  Pencil,
  Redo2,
  RotateCcw,
  RotateCw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Square,
  Type,
  Undo2,
  X,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { useI18n } from "../lib/i18n";
import { useAnimatedPresence } from "../lib/useAnimatedPresence";
import {
  cloneEditState,
  computeAutoEnhance,
  computeTransformedBounds,
  DEFAULT_ADJUST,
  DEFAULT_CROP,
  DEFAULT_EDIT_STATE,
  exportEditedBlob,
  fitCropToAspect,
  getAspectRatioValue,
  hasAnyEdits,
  PHOTO_FILTERS,
  renderEditedCanvas,
  type AdjustState,
  type AspectPreset,
  type CropRect,
  type MarkupStroke,
  type MarkupTool,
  type PhotoEditState,
} from "../lib/photoEditorEngine";
import type { PhotoRecord, SaveEditedPhotoResult } from "../lib/types";
import { ConfirmDialog } from "./ConfirmDialog";

interface PhotoEditorModalProps {
  photo: PhotoRecord;
  onClose: () => void;
  onSaved: (res: SaveEditedPhotoResult) => void;
  onToast?: (msg: string) => void;
}

type EditorTab = "crop" | "adjust" | "filters" | "markup";

const ASPECT_PRESETS: AspectPreset[] = ["free", "original", "1:1", "4:3", "3:2", "16:9", "9:16"];
const MARKUP_COLORS = [
  "#ef4444",
  "#f59e0b",
  "#10b981",
  "#3b82f6",
  "#a855f7",
  "#ec4899",
  "#ffffff",
  "#18181b",
];

type DragKind =
  | "move"
  | "nw"
  | "n"
  | "ne"
  | "e"
  | "se"
  | "s"
  | "sw"
  | "w";

function buildOutputFilename(origName: string, format: "jpeg" | "png", isCopy: boolean): string {
  const base = origName.replace(/\.[^.]+$/, "") || "photo";
  const ext = format === "png" ? "png" : "jpg";
  if (isCopy && !base.toLowerCase().endsWith("_edited")) {
    return `${base}_edited.${ext}`;
  }
  return `${base}.${ext}`;
}

export function PhotoEditorModal({ photo, onClose, onSaved, onToast }: PhotoEditorModalProps) {
  const { t } = useI18n();
  const [sourceImg, setSourceImg] = useState<HTMLImageElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [tab, setTab] = useState<EditorTab>("adjust");
  const [state, setState] = useState<PhotoEditState>(() => cloneEditState(DEFAULT_EDIT_STATE));
  const [history, setHistory] = useState<PhotoEditState[]>(() => [cloneEditState(DEFAULT_EDIT_STATE)]);
  const [historyIdx, setHistoryIdx] = useState(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const historyIdxRef = useRef(historyIdx);
  historyIdxRef.current = historyIdx;

  const [comparing, setComparing] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const savePopover = useAnimatedPresence(saveOpen, 170);
  const [stageReady, setStageReady] = useState(false);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const [preserveMetadata, setPreserveMetadata] = useState(true);
  const [exportFormat, setExportFormat] = useState<"jpeg" | "png">("jpeg");
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [filterThumbs, setFilterThumbs] = useState<Record<string, string>>({});

  // Markup tool state
  const [markupTool, setMarkupTool] = useState<MarkupTool>("pen");
  const [markupColor, setMarkupColor] = useState("#ef4444");
  const [markupSize, setMarkupSize] = useState(8);
  const [draftStroke, setDraftStroke] = useState<MarkupStroke | null>(null);
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);
  const [canvasRect, setCanvasRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  // Crop drag tracking
  const cropDragRef = useRef<{
    kind: DragKind;
    startX: number;
    startY: number;
    startCrop: CropRect;
    rectW: number;
    rectH: number;
    ratio: number | null;
  } | null>(null);

  const dirty = useMemo(() => hasAnyEdits(state), [state]);
  const canUndo = historyIdx > 0;
  const canRedo = historyIdx < history.length - 1;

  const pushHistory = useCallback((next: PhotoEditState) => {
    const snap = cloneEditState(next);
    setHistory((prev) => {
      const sliced = prev.slice(0, historyIdxRef.current + 1);
      sliced.push(snap);
      if (sliced.length > 40) sliced.shift();
      setHistoryIdx(sliced.length - 1);
      return sliced;
    });
  }, []);

  const applyAndCommit = useCallback(
    (updater: (prev: PhotoEditState) => PhotoEditState) => {
      const next = updater(stateRef.current);
      setState(next);
      pushHistory(next);
    },
    [pushHistory]
  );

  const undo = useCallback(() => {
    if (historyIdxRef.current <= 0) return;
    const nextIdx = historyIdxRef.current - 1;
    setHistoryIdx(nextIdx);
    setState(cloneEditState(history[nextIdx]));
  }, [history]);

  const redo = useCallback(() => {
    if (historyIdxRef.current >= history.length - 1) return;
    const nextIdx = historyIdxRef.current + 1;
    setHistoryIdx(nextIdx);
    setState(cloneEditState(history[nextIdx]));
  }, [history]);

  const resetAll = useCallback(() => {
    applyAndCommit(() => cloneEditState(DEFAULT_EDIT_STATE));
  }, [applyAndCommit]);

  const finishClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    setStageReady(false);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, 180);
  }, [closing, onClose]);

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

  const requestClose = useCallback(() => {
    if (saving) return;
    if (dirty) setConfirmDiscard(true);
    else finishClose();
  }, [dirty, saving, finishClose]);

  // Load high-res image via fetch -> blob URL so Canvas is never CORS-tainted
  useEffect(() => {
    let active = true;
    let objUrl = "";
    setLoading(true);
    setLoadError("");
    const load = async () => {
      const urls = [
        bridge.thumbProxyUrl(photo.mediaKey, 4096, 4096, false, true),
        bridge.thumbProxyUrl(photo.mediaKey, 2048, 2048, false, true),
      ];
      let blob: Blob | null = null;
      let lastErr = "";
      for (const u of urls) {
        try {
          const res = await fetch(u);
          if (res.ok) {
            blob = await res.blob();
            break;
          }
          lastErr = `HTTP ${res.status}`;
        } catch (e) {
          lastErr = e instanceof Error ? e.message : String(e);
        }
      }
      if (!active) return;
      if (!blob) {
        setLoadError(lastErr || t("editor.loadFailed"));
        setLoading(false);
        return;
      }
      objUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        if (!active) {
          URL.revokeObjectURL(objUrl);
          return;
        }
        setSourceImg(img);
        setLoading(false);
      };
      img.onerror = () => {
        if (!active) return;
        URL.revokeObjectURL(objUrl);
        setLoadError(t("editor.loadFailed"));
        setLoading(false);
      };
      img.src = objUrl;
    };
    void load();
    return () => {
      active = false;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [photo.mediaKey, t]);

  // Pre-generate 72x72 filter preview thumbnails asynchronously once image loads
  useEffect(() => {
    if (!sourceImg) return;
    let cancelled = false;
    const base = document.createElement("canvas");
    const size = 72;
    const sw = sourceImg.naturalWidth;
    const sh = sourceImg.naturalHeight;
    const side = Math.min(sw, sh);
    base.width = size;
    base.height = size;
    const bctx = base.getContext("2d");
    if (!bctx) return;
    bctx.drawImage(sourceImg, (sw - side) / 2, (sh - side) / 2, side, side, 0, 0, size, size);

    const out: Record<string, string> = {};
    const tmp = document.createElement("canvas");
    tmp.width = size;
    tmp.height = size;
    const timer = window.setTimeout(() => {
      for (const f of PHOTO_FILTERS) {
        if (cancelled) return;
        const previewState: PhotoEditState = {
          ...cloneEditState(DEFAULT_EDIT_STATE),
          filterId: f.id,
          filterStrength: 100,
        };
        renderEditedCanvas(base, previewState, tmp, { maxDim: size, applyCrop: false, applyMarkups: false });
        out[f.id] = tmp.toDataURL("image/jpeg", 0.72);
      }
      if (!cancelled) setFilterThumbs(out);
    }, 30);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sourceImg]);

  const measureCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    if (!canvas || !stage) return;
    const cr = canvas.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    if (cr.width > 0 && cr.height > 0) {
      setCanvasRect({
        left: cr.left - sr.left,
        top: cr.top - sr.top,
        width: cr.width,
        height: cr.height,
      });
    }
  }, []);

  // Live Canvas preview render (rAF-throttled)
  useEffect(() => {
    if (!sourceImg || !canvasRef.current) return;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    let raf2 = 0;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const renderState: PhotoEditState = draftStroke
        ? { ...state, markups: [...state.markups, draftStroke] }
        : state;
      renderEditedCanvas(sourceImg, renderState, canvas, {
        maxDim: 1280,
        applyCrop: tab !== "crop",
        applyMarkups: tab !== "crop",
        compareOriginal: comparing,
      });
      measureCanvas();
      raf2 = requestAnimationFrame(() => {
        measureCanvas();
      });
    });
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [sourceImg, state, draftStroke, tab, comparing, measureCanvas]);

  useEffect(() => {
    const onResize = () => measureCanvas();
    window.addEventListener("resize", onResize);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => measureCanvas());
      if (stageRef.current) ro.observe(stageRef.current);
      if (canvasRef.current) ro.observe(canvasRef.current);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
    };
  }, [measureCanvas, sourceImg]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (confirmDiscard || confirmReplace) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        redo();
      } else if (e.key === "\\") {
        e.preventDefault();
        setComparing((c) => !c);
      } else if (e.key === "Escape") {
        if (saveOpen) setSaveOpen(false);
        else if (textDraft) setTextDraft(null);
        else requestClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo, saveOpen, textDraft, requestClose, confirmDiscard, confirmReplace]);

  // Crop overlay pointer handlers
  const transformedBounds = useMemo(() => {
    if (!sourceImg) return { width: 1, height: 1, autoZoom: 1 };
    return computeTransformedBounds(
      sourceImg.naturalWidth,
      sourceImg.naturalHeight,
      state.rotate90,
      state.straighten
    );
  }, [sourceImg, state.rotate90, state.straighten]);

  const startCropDrag = (kind: DragKind, e: React.PointerEvent) => {
    if (!canvasRect) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    cropDragRef.current = {
      kind,
      startX: e.clientX,
      startY: e.clientY,
      startCrop: { ...stateRef.current.crop },
      rectW: canvasRect.width,
      rectH: canvasRect.height,
      ratio: getAspectRatioValue(
        stateRef.current.aspect,
        transformedBounds.width,
        transformedBounds.height
      ),
    };
  };

  const onCropPointerMove = (e: React.PointerEvent) => {
    const drag = cropDragRef.current;
    if (!drag) return;
    const dx = (e.clientX - drag.startX) / Math.max(1, drag.rectW);
    const dy = (e.clientY - drag.startY) / Math.max(1, drag.rectH);
    const sc = drag.startCrop;
    const minS = 0.08;
    let { x, y, w, h } = sc;

    if (drag.kind === "move") {
      x = Math.max(0, Math.min(1 - w, sc.x + dx));
      y = Math.max(0, Math.min(1 - h, sc.y + dy));
    } else {
      let left = sc.x;
      let top = sc.y;
      let right = sc.x + sc.w;
      let bottom = sc.y + sc.h;
      if (drag.kind.includes("w")) left = Math.max(0, Math.min(right - minS, sc.x + dx));
      if (drag.kind.includes("e")) right = Math.min(1, Math.max(left + minS, sc.x + sc.w + dx));
      if (drag.kind.includes("n")) top = Math.max(0, Math.min(bottom - minS, sc.y + dy));
      if (drag.kind.includes("s")) bottom = Math.min(1, Math.max(top + minS, sc.y + sc.h + dy));
      x = left;
      y = top;
      w = right - left;
      h = bottom - top;
      if (drag.ratio !== null) {
        const imgRatio = transformedBounds.width / Math.max(1, transformedBounds.height);
        const normRatio = drag.ratio / imgRatio;
        if (drag.kind === "n" || drag.kind === "s") {
          w = Math.min(1 - x, Math.max(minS, h * normRatio));
          h = w / normRatio;
        } else {
          h = Math.min(1 - y, Math.max(minS, w / normRatio));
          w = h * normRatio;
        }
      }
    }
    setState((prev) => ({ ...prev, crop: { x, y, w, h } }));
  };

  const endCropDrag = () => {
    if (!cropDragRef.current) return;
    cropDragRef.current = null;
    pushHistory(stateRef.current);
  };

  // Markup pointer helpers
  const getNormalizedPoint = (e: React.PointerEvent): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const r = canvas.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
      y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
    };
  };

  const onMarkupDown = (e: React.PointerEvent) => {
    if (tab !== "markup" || comparing) return;
    const pt = getNormalizedPoint(e);
    if (!pt) return;
    if (markupTool === "text") {
      setTextDraft({ x: pt.x, y: pt.y, value: "" });
      return;
    }
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (markupTool === "pen" || markupTool === "highlighter") {
      setDraftStroke({ kind: markupTool, points: [pt], color: markupColor, size: markupSize });
    } else {
      setDraftStroke({
        kind: markupTool,
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
        color: markupColor,
        size: markupSize,
      });
    }
  };

  const onMarkupMove = (e: React.PointerEvent) => {
    if (!draftStroke) return;
    const pt = getNormalizedPoint(e);
    if (!pt) return;
    setDraftStroke((prev) => {
      if (!prev) return null;
      if (prev.kind === "pen" || prev.kind === "highlighter") {
        return { ...prev, points: [...prev.points, pt] };
      }
      if (prev.kind === "arrow" || prev.kind === "rect" || prev.kind === "blur") {
        return { ...prev, x2: pt.x, y2: pt.y };
      }
      return prev;
    });
  };

  const onMarkupUp = () => {
    if (!draftStroke) return;
    const stroke = draftStroke;
    setDraftStroke(null);
    applyAndCommit((prev) => ({ ...prev, markups: [...prev.markups, stroke] }));
  };

  const commitTextDraft = () => {
    if (!textDraft) return;
    const val = textDraft.value.trim();
    const { x, y } = textDraft;
    setTextDraft(null);
    if (!val) return;
    applyAndCommit((prev) => ({
      ...prev,
      markups: [...prev.markups, { kind: "text", x, y, text: val, color: markupColor, size: markupSize }],
    }));
  };

  // Save actions
  const runSave = async (action: "copy" | "replace" | "download") => {
    if (!sourceImg || saving) return;
    setSaving(true);
    try {
      const mime = exportFormat === "png" ? "image/png" : "image/jpeg";
      const blob = await exportEditedBlob(sourceImg, state, mime, 0.93);
      const outName = buildOutputFilename(photo.filename || "photo.jpg", exportFormat, action === "copy");

      if (action === "download") {
        const saved = await bridge.saveBlobLocally(outName, blob);
        if (saved) {
          onToast?.(t("editor.downloadedToast", { name: outName }));
          setSaveOpen(false);
        }
        return;
      }

      const res = await bridge.saveEditedPhoto({
        sourceMediaKey: photo.mediaKey,
        filename: outName,
        blob,
        mode: action,
        preserveMetadata,
      });
      setSaveOpen(false);
      onSaved(res);
    } catch (e) {
      onToast?.(t("editor.saveFailed", { error: String(e) }));
    } finally {
      setSaving(false);
    }
  };

  const setAspect = (preset: AspectPreset) => {
    applyAndCommit((prev) => {
      const ratio = getAspectRatioValue(preset, transformedBounds.width, transformedBounds.height);
      const nextCrop =
        ratio === null
          ? prev.crop
          : fitCropToAspect(prev.crop, ratio, transformedBounds.width, transformedBounds.height);
      return { ...prev, aspect: preset, crop: nextCrop };
    });
  };

  const updateAdjust = (key: keyof AdjustState, value: number) => {
    setState((prev) => ({ ...prev, adjust: { ...prev.adjust, [key]: value } }));
  };

  const adjustItems: Array<{ key: keyof AdjustState; label: string; min: number; max: number }> = [
    { key: "exposure", label: t("editor.adj.exposure"), min: -100, max: 100 },
    { key: "brightness", label: t("editor.adj.brightness"), min: -100, max: 100 },
    { key: "contrast", label: t("editor.adj.contrast"), min: -100, max: 100 },
    { key: "highlights", label: t("editor.adj.highlights"), min: -100, max: 100 },
    { key: "shadows", label: t("editor.adj.shadows"), min: -100, max: 100 },
    { key: "saturation", label: t("editor.adj.saturation"), min: -100, max: 100 },
    { key: "warmth", label: t("editor.adj.warmth"), min: -100, max: 100 },
    { key: "tint", label: t("editor.adj.tint"), min: -100, max: 100 },
    { key: "sharpness", label: t("editor.adj.sharpness"), min: 0, max: 100 },
    { key: "vignette", label: t("editor.adj.vignette"), min: 0, max: 100 },
  ];

  const handleAutoEnhance = () => {
    if (!sourceImg) return;
    const auto = computeAutoEnhance(sourceImg);
    applyAndCommit((prev) => ({ ...prev, adjust: { ...prev.adjust, ...auto } }));
    onToast?.(t("editor.autoEnhanced"));
  };

  const handleResetCrop = () => {
    applyAndCommit((prev) => ({
      ...prev,
      crop: { ...DEFAULT_CROP },
      aspect: "free",
      rotate90: 0,
      straighten: 0,
      flipH: false,
      flipV: false,
    }));
  };

  const markupTools: Array<{ id: MarkupTool; label: string; icon: React.ReactNode }> = [
    { id: "pen", label: t("editor.markup.pen"), icon: <Pencil className="h-4 w-4" /> },
    { id: "highlighter", label: t("editor.markup.highlighter"), icon: <Highlighter className="h-4 w-4" /> },
    { id: "arrow", label: t("editor.markup.arrow"), icon: <ArrowUpRight className="h-4 w-4" /> },
    { id: "rect", label: t("editor.markup.rect"), icon: <Square className="h-4 w-4" /> },
    { id: "blur", label: t("editor.markup.blur"), icon: <Grid className="h-4 w-4" /> },
    { id: "text", label: t("editor.markup.text"), icon: <Type className="h-4 w-4" /> },
  ];

  return createPortal(
    <div
      style={{
        opacity: stageReady && !closing ? 1 : 0,
        transform: stageReady && !closing ? "scale(1)" : "scale(0.985)",
      }}
      className="fixed inset-0 z-[70] flex h-[100dvh] w-full flex-col bg-zinc-950 text-zinc-100 select-none transition-[opacity,transform] duration-[200ms] ease-[cubic-bezier(0.22,1,0.36,1)]"
      role="dialog"
      aria-modal="true"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {/* Top Studio Toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-800/90 bg-zinc-950 px-2.5 sm:px-4 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={requestClose}
            className="rounded-lg border border-zinc-700 bg-zinc-900 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer shrink-0"
            title={t("editor.cancel")}
          >
            <X className="h-4 w-4" />
          </button>
          <span className="hidden md:inline truncate text-xs font-medium text-zinc-300 max-w-[240px]">
            {photo.filename || photo.mediaKey}
          </span>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5">
          <button
            type="button"
            onClick={undo}
            disabled={!canUndo}
            className="rounded-lg border border-zinc-700 bg-zinc-900 p-2 text-zinc-200 hover:bg-zinc-800 disabled:opacity-35 cursor-pointer"
            title={`${t("editor.undo")} (Ctrl+Z)`}
          >
            <Undo2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={redo}
            disabled={!canRedo}
            className="rounded-lg border border-zinc-700 bg-zinc-900 p-2 text-zinc-200 hover:bg-zinc-800 disabled:opacity-35 cursor-pointer"
            title={`${t("editor.redo")} (Ctrl+Y)`}
          >
            <Redo2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            onPointerDown={() => setComparing(true)}
            onPointerUp={() => setComparing(false)}
            onPointerCancel={() => setComparing(false)}
            onPointerLeave={() => setComparing(false)}
            className={`flex items-center gap-1 rounded-lg border px-2.5 py-2 text-xs font-medium transition cursor-pointer ${
              comparing
                ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-300"
                : "border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800"
            }`}
            title={t("editor.compareHint")}
          >
            <Eye className="h-4 w-4" />
            <span className="hidden sm:inline">{t("editor.compare")}</span>
          </button>
          {dirty && (
            <button
              type="button"
              onClick={resetAll}
              className="hidden sm:flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-xs text-zinc-300 hover:bg-zinc-800 cursor-pointer"
              title={t("editor.resetAll")}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{t("editor.reset")}</span>
            </button>
          )}
        </div>

        <div className="relative flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSaveOpen((o) => !o)}
            disabled={!sourceImg || saving}
            className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-45 cursor-pointer"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            <span>{t("editor.save")}</span>
          </button>

          {savePopover.mounted && (
            <div
              className={`fixed sm:absolute inset-x-3 bottom-3 sm:inset-x-auto sm:bottom-auto sm:right-0 sm:top-12 z-[80] w-auto sm:w-80 origin-top-right rounded-2xl border border-zinc-700 bg-zinc-900 p-4 shadow-2xl space-y-3 transition-[opacity,transform] duration-[170ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
                savePopover.visible ? "opacity-100 scale-100 translate-y-0" : "opacity-0 scale-95 -translate-y-1 pointer-events-none"
              }`}
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-zinc-100">{t("editor.saveTitle")}</h3>
                <button
                  type="button"
                  onClick={() => setSaveOpen(false)}
                  className="text-zinc-400 hover:text-zinc-100 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <label className="flex items-start gap-2.5 text-xs text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={preserveMetadata}
                  onChange={(e) => setPreserveMetadata(e.target.checked)}
                  className="mt-0.5 accent-emerald-500"
                />
                <span>{t("editor.preserveMeta")}</span>
              </label>

              <div className="flex items-center gap-2 text-xs">
                <span className="text-zinc-400">{t("editor.format")}:</span>
                {(["jpeg", "png"] as const).map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => setExportFormat(fmt)}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium uppercase cursor-pointer ${
                      exportFormat === fmt
                        ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-300"
                        : "border-zinc-700 bg-zinc-800 text-zinc-300"
                    }`}
                  >
                    {fmt === "jpeg" ? "JPEG (93%)" : "PNG"}
                  </button>
                ))}
              </div>

              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void runSave("copy")}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-3 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                >
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                  {t("editor.saveCopy")}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setConfirmReplace(true)}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-300 hover:bg-amber-500/25 disabled:opacity-50 cursor-pointer"
                >
                  {t("editor.replaceOriginal")}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void runSave("download")}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50 cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  {t("editor.downloadLocal")}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Main Editor Body */}
      <div className="flex flex-1 min-h-0 flex-col lg:flex-row overflow-hidden">
        {/* Canvas Stage */}
        <div
          ref={stageRef}
          className="relative flex flex-1 min-h-0 min-w-0 items-center justify-center overflow-hidden bg-zinc-950 p-3 sm:p-6"
          onPointerMove={(e) => {
            onCropPointerMove(e);
            onMarkupMove(e);
          }}
          onPointerUp={() => {
            endCropDrag();
            onMarkupUp();
          }}
        >
          {loading ? (
            <div className="flex flex-col items-center gap-2 text-xs text-zinc-400">
              <Loader2 className="h-7 w-7 animate-spin text-emerald-400" />
              <span>{t("editor.loading")}</span>
            </div>
          ) : loadError ? (
            <div className="text-center text-sm text-rose-400 max-w-md px-4">{loadError}</div>
          ) : (
            <>
              <canvas
                ref={canvasRef}
                className="max-h-full max-w-full rounded-md shadow-2xl object-contain"
              />
              {comparing && (
                <div className="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 rounded-full border border-white/20 bg-black/75 px-3 py-1 text-xs font-medium text-white backdrop-blur">
                  {t("editor.originalBadge")}
                </div>
              )}

              {/* Interactive Crop Overlay */}
              {tab === "crop" && !comparing && canvasRect && (
                <div
                  className="pointer-events-none absolute"
                  style={{
                    left: canvasRect.left,
                    top: canvasRect.top,
                    width: canvasRect.width,
                    height: canvasRect.height,
                  }}
                >
                  {/* Crop Box */}
                  <div
                    className="pointer-events-auto absolute border-2 border-white shadow-[0_0_0_9999px_rgba(0,0,0,0.62)] cursor-move touch-none"
                    style={{
                      left: `${state.crop.x * 100}%`,
                      top: `${state.crop.y * 100}%`,
                      width: `${state.crop.w * 100}%`,
                      height: `${state.crop.h * 100}%`,
                    }}
                    onPointerDown={(e) => startCropDrag("move", e)}
                  >
                    {/* Rule-of-thirds grid */}
                    <div className="pointer-events-none absolute inset-0 grid grid-cols-3 grid-rows-3">
                      {Array.from({ length: 9 }).map((_, i) => (
                        <div key={i} className="border border-white/30" />
                      ))}
                    </div>
                    {/* 4 corner handles + 4 edge handles */}
                    {(
                      [
                        ["nw", "-top-1.5 -left-1.5 cursor-nwse-resize"],
                        ["ne", "-top-1.5 -right-1.5 cursor-nesw-resize"],
                        ["sw", "-bottom-1.5 -left-1.5 cursor-nesw-resize"],
                        ["se", "-bottom-1.5 -right-1.5 cursor-nwse-resize"],
                        ["n", "-top-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize"],
                        ["s", "-bottom-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize"],
                        ["w", "top-1/2 -left-1.5 -translate-y-1/2 cursor-ew-resize"],
                        ["e", "top-1/2 -right-1.5 -translate-y-1/2 cursor-ew-resize"],
                      ] as Array<[DragKind, string]>
                    ).map(([kind, cls]) => (
                      <div
                        key={kind}
                        onPointerDown={(e) => startCropDrag(kind, e)}
                        className={`absolute h-4 w-4 rounded-sm bg-white border border-zinc-900 shadow touch-none ${cls}`}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* Interactive Markup Layer */}
              {tab === "markup" && !comparing && canvasRect && (
                <div
                  className="absolute touch-none cursor-crosshair"
                  style={{
                    left: canvasRect.left,
                    top: canvasRect.top,
                    width: canvasRect.width,
                    height: canvasRect.height,
                  }}
                  onPointerDown={onMarkupDown}
                >
                  {textDraft && (
                    <input
                      autoFocus
                      type="text"
                      value={textDraft.value}
                      onChange={(e) => setTextDraft({ ...textDraft, value: e.target.value })}
                      onBlur={commitTextDraft}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitTextDraft();
                        else if (e.key === "Escape") setTextDraft(null);
                      }}
                      placeholder={t("editor.markup.textPlaceholder")}
                      style={{
                        left: `${textDraft.x * 100}%`,
                        top: `${textDraft.y * 100}%`,
                        color: markupColor,
                      }}
                      className="absolute min-w-[120px] -translate-y-1/2 rounded border border-emerald-400 bg-black/70 px-2 py-1 text-sm font-bold focus:outline-none"
                    />
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Right / Bottom Inspector Panel */}
        <div className="flex w-full lg:w-[340px] max-h-[42dvh] lg:max-h-none shrink-0 flex-col border-t lg:border-t-0 lg:border-l border-zinc-800 bg-zinc-900/95 pb-[env(safe-area-inset-bottom)]">
          {/* Inspector Tabs */}
          <div className="grid grid-cols-4 border-b border-zinc-800 shrink-0">
            {(
              [
                ["crop", t("editor.tab.crop"), <Crop className="h-4 w-4" />],
                ["adjust", t("editor.tab.adjust"), <SlidersHorizontal className="h-4 w-4" />],
                ["filters", t("editor.tab.filters"), <Sparkles className="h-4 w-4" />],
                ["markup", t("editor.tab.markup"), <Pencil className="h-4 w-4" />],
              ] as const
            ).map(([id, label, icon]) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={`flex flex-col items-center gap-1 py-2.5 text-[11px] font-medium transition cursor-pointer border-b-2 ${
                  tab === id
                    ? "border-emerald-400 text-emerald-300 bg-zinc-800/40"
                    : "border-transparent text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {icon}
                <span>{label}</span>
              </button>
            ))}
          </div>

          {/* Tab Content */}
          <div className="flex-1 overflow-y-auto p-3.5 sm:p-4 space-y-4">
            {tab === "crop" && (
              <>
                <div className="grid grid-cols-4 gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      applyAndCommit((p) => ({
                        ...p,
                        rotate90: (((p.rotate90 + 270) % 360) as 0 | 90 | 180 | 270),
                      }))
                    }
                    className="flex flex-col items-center gap-1 rounded-xl border border-zinc-700 bg-zinc-800/70 py-2.5 text-[11px] hover:bg-zinc-700 cursor-pointer"
                  >
                    <RotateCcw className="h-4 w-4" /> -90°
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      applyAndCommit((p) => ({
                        ...p,
                        rotate90: (((p.rotate90 + 90) % 360) as 0 | 90 | 180 | 270),
                      }))
                    }
                    className="flex flex-col items-center gap-1 rounded-xl border border-zinc-700 bg-zinc-800/70 py-2.5 text-[11px] hover:bg-zinc-700 cursor-pointer"
                  >
                    <RotateCw className="h-4 w-4" /> +90°
                  </button>
                  <button
                    type="button"
                    onClick={() => applyAndCommit((p) => ({ ...p, flipH: !p.flipH }))}
                    className={`flex flex-col items-center gap-1 rounded-xl border py-2.5 text-[11px] cursor-pointer ${
                      state.flipH
                        ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-300"
                        : "border-zinc-700 bg-zinc-800/70 hover:bg-zinc-700"
                    }`}
                  >
                    <FlipHorizontal2 className="h-4 w-4" /> {t("editor.flipH")}
                  </button>
                  <button
                    type="button"
                    onClick={() => applyAndCommit((p) => ({ ...p, flipV: !p.flipV }))}
                    className={`flex flex-col items-center gap-1 rounded-xl border py-2.5 text-[11px] cursor-pointer ${
                      state.flipV
                        ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-300"
                        : "border-zinc-700 bg-zinc-800/70 hover:bg-zinc-700"
                    }`}
                  >
                    <FlipVertical2 className="h-4 w-4" /> {t("editor.flipV")}
                  </button>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-zinc-300">{t("editor.straighten")}</span>
                    <button
                      type="button"
                      onClick={() => applyAndCommit((p) => ({ ...p, straighten: 0 }))}
                      className="tabular-nums text-zinc-400 hover:text-zinc-100 cursor-pointer"
                    >
                      {state.straighten.toFixed(1)}°
                    </button>
                  </div>
                  <input
                    type="range"
                    min={-45}
                    max={45}
                    step={0.5}
                    value={state.straighten}
                    onChange={(e) =>
                      setState((p) => ({ ...p, straighten: Number(e.target.value) }))
                    }
                    onPointerUp={() => pushHistory(stateRef.current)}
                    onKeyUp={() => pushHistory(stateRef.current)}
                    className="w-full accent-emerald-500"
                  />
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-medium text-zinc-300">{t("editor.aspect")}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {ASPECT_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setAspect(preset)}
                        className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium cursor-pointer ${
                          state.aspect === preset
                            ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-300"
                            : "border-zinc-700 bg-zinc-800/70 text-zinc-300 hover:bg-zinc-700"
                        }`}
                      >
                        {preset === "free"
                          ? t("editor.aspectFree")
                          : preset === "original"
                          ? t("editor.aspectOriginal")
                          : preset}
                      </button>
                    ))}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleResetCrop}
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-800/70 py-2 text-xs text-zinc-300 hover:bg-zinc-700 cursor-pointer"
                >
                  {t("editor.resetCrop")}
                </button>
              </>
            )}

            {tab === "adjust" && (
              <>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleAutoEnhance}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-500/20 border border-emerald-500/40 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/30 cursor-pointer"
                  >
                    <Sparkles className="h-3.5 w-3.5" /> {t("editor.autoEnhance")}
                  </button>
                  <button
                    type="button"
                    onClick={() => applyAndCommit((p) => ({ ...p, adjust: { ...DEFAULT_ADJUST } }))}
                    className="rounded-xl border border-zinc-700 bg-zinc-800/70 px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-700 cursor-pointer"
                  >
                    {t("editor.reset")}
                  </button>
                </div>

                <div className="space-y-3">
                  {adjustItems.map((item) => {
                    const val = state.adjust[item.key];
                    return (
                      <div key={item.key} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-zinc-300">{item.label}</span>
                          <button
                            type="button"
                            onClick={() =>
                              applyAndCommit((p) => ({
                                ...p,
                                adjust: { ...p.adjust, [item.key]: 0 },
                              }))
                            }
                            className={`tabular-nums cursor-pointer ${
                              val !== 0 ? "text-emerald-300 font-medium" : "text-zinc-500"
                            }`}
                          >
                            {val > 0 ? `+${val}` : val}
                          </button>
                        </div>
                        <input
                          type="range"
                          min={item.min}
                          max={item.max}
                          step={1}
                          value={val}
                          onChange={(e) => updateAdjust(item.key, Number(e.target.value))}
                          onPointerUp={() => pushHistory(stateRef.current)}
                          onKeyUp={() => pushHistory(stateRef.current)}
                          onDoubleClick={() =>
                            applyAndCommit((p) => ({
                              ...p,
                              adjust: { ...p.adjust, [item.key]: 0 },
                            }))
                          }
                          className="w-full accent-emerald-500"
                        />
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {tab === "filters" && (
              <>
                <div className="flex overflow-x-auto lg:grid lg:grid-cols-3 gap-2 pb-1 lg:pb-0">
                  {PHOTO_FILTERS.map((f) => {
                    const active = state.filterId === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => applyAndCommit((p) => ({ ...p, filterId: f.id }))}
                        className={`flex shrink-0 flex-col items-center gap-1 rounded-xl border p-1.5 transition cursor-pointer ${
                          active
                            ? "border-emerald-400 bg-emerald-500/15"
                            : "border-zinc-800 bg-zinc-800/40 hover:bg-zinc-800"
                        }`}
                      >
                        <div className="h-14 w-14 lg:h-16 lg:w-full overflow-hidden rounded-lg bg-zinc-900">
                          {filterThumbs[f.id] ? (
                            <img
                              src={filterThumbs[f.id]}
                              alt={f.label}
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="h-full w-full zq-skeleton" />
                          )}
                        </div>
                        <span className={`text-[10px] font-medium ${active ? "text-emerald-300" : "text-zinc-300"}`}>
                          {f.id === "original" ? t("editor.filterOriginal") : f.label}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {state.filterId !== "original" && (
                  <div className="space-y-1 pt-2 border-t border-zinc-800">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-zinc-300">{t("editor.filterStrength")}</span>
                      <span className="tabular-nums text-emerald-300">{state.filterStrength}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={1}
                      value={state.filterStrength}
                      onChange={(e) =>
                        setState((p) => ({ ...p, filterStrength: Number(e.target.value) }))
                      }
                      onPointerUp={() => pushHistory(stateRef.current)}
                      onKeyUp={() => pushHistory(stateRef.current)}
                      className="w-full accent-emerald-500"
                    />
                  </div>
                )}
              </>
            )}

            {tab === "markup" && (
              <>
                <div className="grid grid-cols-3 gap-2">
                  {markupTools.map((mt) => (
                    <button
                      key={mt.id}
                      type="button"
                      onClick={() => setMarkupTool(mt.id)}
                      className={`flex flex-col items-center gap-1 rounded-xl border py-2.5 text-[11px] font-medium cursor-pointer ${
                        markupTool === mt.id
                          ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-300"
                          : "border-zinc-700 bg-zinc-800/70 text-zinc-300 hover:bg-zinc-700"
                      }`}
                    >
                      {mt.icon}
                      <span>{mt.label}</span>
                    </button>
                  ))}
                </div>

                {markupTool !== "blur" && (
                  <div className="space-y-2">
                    <div className="text-xs text-zinc-300">{t("editor.markup.color")}</div>
                    <div className="flex flex-wrap gap-2">
                      {MARKUP_COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          onClick={() => setMarkupColor(c)}
                          style={{ backgroundColor: c }}
                          className={`h-7 w-7 rounded-full border-2 cursor-pointer ${
                            markupColor === c ? "border-emerald-400 scale-110" : "border-zinc-700"
                          }`}
                        />
                      ))}
                    </div>
                  </div>
                )}

                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-zinc-300">{t("editor.markup.size")}</span>
                    <span className="tabular-nums text-zinc-400">{markupSize}px</span>
                  </div>
                  <input
                    type="range"
                    min={2}
                    max={28}
                    step={1}
                    value={markupSize}
                    onChange={(e) => setMarkupSize(Number(e.target.value))}
                    className="w-full accent-emerald-500"
                  />
                </div>

                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={state.markups.length === 0}
                    onClick={() =>
                      applyAndCommit((p) => ({ ...p, markups: p.markups.slice(0, -1) }))
                    }
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-800/70 py-2 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-40 cursor-pointer"
                  >
                    <Undo2 className="h-3.5 w-3.5" /> {t("editor.markup.undoStroke")}
                  </button>
                  <button
                    type="button"
                    disabled={state.markups.length === 0}
                    onClick={() => applyAndCommit((p) => ({ ...p, markups: [] }))}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/10 py-2 text-xs text-rose-300 hover:bg-rose-500/20 disabled:opacity-40 cursor-pointer"
                  >
                    {t("editor.markup.clear")}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDiscard}
        title={t("editor.discardTitle")}
        description={t("editor.discardDesc")}
        confirmLabel={t("editor.discard")}
        cancelLabel={t("common.cancel")}
        danger
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false);
          finishClose();
        }}
      />

      <ConfirmDialog
        open={confirmReplace}
        title={t("editor.replaceTitle")}
        description={t("editor.replaceDesc")}
        confirmLabel={t("editor.replaceOriginal")}
        cancelLabel={t("common.cancel")}
        danger
        onCancel={() => setConfirmReplace(false)}
        onConfirm={() => {
          setConfirmReplace(false);
          void runSave("replace");
        }}
      />
    </div>,
    document.body
  );
}
