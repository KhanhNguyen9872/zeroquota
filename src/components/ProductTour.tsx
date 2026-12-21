import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, HelpCircle, X } from "lucide-react";
import { useI18n, type TranslationKey } from "../lib/i18n";
import type { PageId } from "../lib/types";

interface TourStep {
  target: string;
  titleKey: TranslationKey;
  descKey: TranslationKey;
  ensurePage?: PageId;
  requiresSidebar?: boolean;
}

const TOUR_STEPS: TourStep[] = [
  {
    target: "topbar-account",
    titleKey: "tour.account.title",
    descKey: "tour.account.desc",
  },
  {
    target: "topbar-sync",
    titleKey: "tour.sync.title",
    descKey: "tour.sync.desc",
  },
  {
    target: "topbar-upload",
    titleKey: "tour.upload.title",
    descKey: "tour.upload.desc",
  },
  {
    target: "photos-filters",
    titleKey: "tour.filters.title",
    descKey: "tour.filters.desc",
    ensurePage: "photos",
  },
  {
    target: "nav-reclaimer",
    titleKey: "tour.reclaimer.title",
    descKey: "tour.reclaimer.desc",
    requiresSidebar: true,
  },
  {
    target: "nav-sync",
    titleKey: "tour.autosync.title",
    descKey: "tour.autosync.desc",
    requiresSidebar: true,
  },
  {
    target: "nav-accounts",
    titleKey: "tour.accounts.title",
    descKey: "tour.accounts.desc",
    requiresSidebar: true,
  },
  {
    target: "nav-settings",
    titleKey: "tour.settings.title",
    descKey: "tour.settings.desc",
    requiresSidebar: true,
  },
  {
    target: "topbar-help",
    titleKey: "tour.help.title",
    descKey: "tour.help.desc",
  },
];

interface SpotlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface ProductTourProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (page: PageId) => void;
  onSetMobileMenu: (open: boolean) => void;
}

export function ProductTour({
  open,
  onClose,
  onNavigate,
  onSetMobileMenu,
}: ProductTourProps) {
  const { t } = useI18n();
  const [stepIndex, setStepIndex] = useState(0);
  const [rect, setRect] = useState<SpotlightRect | null>(null);
  const [viewport, setViewport] = useState<{ w: number; h: number }>({
    w: typeof window !== "undefined" ? window.innerWidth : 1280,
    h: typeof window !== "undefined" ? window.innerHeight : 800,
  });

  const step = TOUR_STEPS[stepIndex] || TOUR_STEPS[0];
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === TOUR_STEPS.length - 1;

  const finish = useCallback(() => {
    onSetMobileMenu(false);
    onClose();
  }, [onClose, onSetMobileMenu]);

  useEffect(() => {
    if (open) {
      setStepIndex(0);
    }
  }, [open]);

  const measureTarget = useCallback(() => {
    if (!open || !step) return;
    setViewport({ w: window.innerWidth, h: window.innerHeight });
    const el = document.querySelector(`[data-tour="${step.target}"]`);
    if (!(el instanceof HTMLElement)) {
      setRect(null);
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      setRect(null);
      return;
    }
    const pad = 6;
    const left = Math.max(4, r.left - pad);
    const top = Math.max(4, r.top - pad);
    const right = Math.min(window.innerWidth - 4, r.right + pad);
    const bottom = Math.min(window.innerHeight - 4, r.bottom + pad);
    setRect({
      left,
      top,
      width: Math.max(12, right - left),
      height: Math.max(12, bottom - top),
    });
  }, [open, step]);

  useEffect(() => {
    if (!open || !step) return;
    if (step.ensurePage) {
      onNavigate(step.ensurePage);
    }
    if (window.innerWidth < 768) {
      onSetMobileMenu(Boolean(step.requiresSidebar));
    }

    const scrollTimer = window.setTimeout(() => {
      const el = document.querySelector(`[data-tour="${step.target}"]`);
      if (el instanceof HTMLElement) {
        try {
          el.scrollIntoView({
            block: "nearest",
            inline: "nearest",
            behavior: "smooth",
          });
        } catch {
          // ignore
        }
      }
      measureTarget();
    }, 60);

    const settleTimer = window.setTimeout(measureTarget, 260);
    window.addEventListener("resize", measureTarget);
    window.addEventListener("scroll", measureTarget, true);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(settleTimer);
      window.removeEventListener("resize", measureTarget);
      window.removeEventListener("scroll", measureTarget, true);
    };
  }, [open, step, onNavigate, onSetMobileMenu, measureTarget]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        finish();
      } else if (e.key === "ArrowRight" || e.key === "Enter") {
        e.preventDefault();
        if (isLast) finish();
        else setStepIndex((i) => Math.min(TOUR_STEPS.length - 1, i + 1));
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        setStepIndex((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, isLast, finish]);

  if (!open || !step) return null;

  // Smart popover positioning inside viewport bounds
  const popW = Math.min(340, Math.max(240, viewport.w - 24));
  const estH = 210;
  let popLeft = Math.round((viewport.w - popW) / 2);
  let popTop = Math.round((viewport.h - estH) / 2);

  if (rect) {
    const spaceBelow = viewport.h - (rect.top + rect.height);
    const spaceAbove = rect.top;
    const spaceRight = viewport.w - (rect.left + rect.width);

    if (spaceRight >= popW + 24 && rect.left < 280) {
      // Ideal placement for sidebar navigation items on desktop
      popLeft = Math.min(viewport.w - popW - 12, rect.left + rect.width + 16);
      popTop = Math.max(12, Math.min(viewport.h - estH - 12, rect.top - 12));
    } else if (spaceBelow >= estH + 18) {
      popTop = rect.top + rect.height + 14;
      popLeft = Math.max(
        12,
        Math.min(viewport.w - popW - 12, rect.left + rect.width / 2 - popW / 2)
      );
    } else if (spaceAbove >= estH + 18) {
      popTop = Math.max(12, rect.top - estH - 14);
      popLeft = Math.max(
        12,
        Math.min(viewport.w - popW - 12, rect.left + rect.width / 2 - popW / 2)
      );
    } else {
      popLeft = Math.round((viewport.w - popW) / 2);
      popTop = Math.max(12, viewport.h - estH - 16);
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[80] overflow-hidden select-none">
      {/* Dim backdrop with smooth SVG spotlight cutout */}
      <svg className="absolute inset-0 h-full w-full pointer-events-auto">
        <defs>
          <mask id="zq-tour-mask">
            <rect x="0" y="0" width="100%" height="100%" fill="white" />
            {rect && (
              <rect
                x={rect.left}
                y={rect.top}
                width={rect.width}
                height={rect.height}
                rx="12"
                fill="black"
              />
            )}
          </mask>
        </defs>
        <rect
          x="0"
          y="0"
          width="100%"
          height="100%"
          fill="rgba(9, 9, 11, 0.72)"
          mask="url(#zq-tour-mask)"
        />
      </svg>

      {/* Emerald highlight ring around spotlighted control */}
      {rect && (
        <div
          className="pointer-events-none absolute rounded-xl border-2 border-emerald-400 shadow-[0_0_0_4px_rgba(16,185,129,0.22)] transition-all duration-200"
          style={{
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          }}
        />
      )}

      {/* Coach Mark Popover Card */}
      <div
        role="dialog"
        aria-modal="true"
        style={{
          left: popLeft,
          top: popTop,
          width: popW,
        }}
        className="zq-animate-scale absolute z-10 rounded-2xl border border-emerald-500/40 bg-zinc-950 p-4 shadow-2xl transition-[left,top] duration-200"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
              <HelpCircle className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-zinc-100 leading-tight">
                {t(step.titleKey)}
              </h3>
              <div className="text-[10px] font-medium text-emerald-400 tabular-nums">
                {t("tour.stepOf", {
                  current: stepIndex + 1,
                  total: TOUR_STEPS.length,
                })}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={finish}
            title={t("tour.skip")}
            className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-2.5 text-xs leading-relaxed text-zinc-300">
          {t(step.descKey)}
        </p>

        {/* Progress dots */}
        <div className="mt-3 flex items-center gap-1">
          {TOUR_STEPS.map((s, idx) => (
            <button
              key={s.target}
              type="button"
              onClick={() => setStepIndex(idx)}
              aria-label={t(s.titleKey)}
              className={`h-1.5 rounded-full transition-all cursor-pointer ${
                idx === stepIndex
                  ? "w-5 bg-emerald-400"
                  : idx < stepIndex
                  ? "w-1.5 bg-emerald-500/50"
                  : "w-1.5 bg-zinc-700"
              }`}
            />
          ))}
        </div>

        <div className="mt-3.5 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={finish}
            className="text-[11px] font-medium text-zinc-400 hover:text-zinc-200 cursor-pointer"
          >
            {t("tour.skip")}
          </button>
          <div className="flex items-center gap-1.5">
            {!isFirst && (
              <button
                type="button"
                onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
                className="inline-flex items-center gap-0.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                {t("tour.prev")}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (isLast) finish();
                else setStepIndex((i) => Math.min(TOUR_STEPS.length - 1, i + 1));
              }}
              className="inline-flex items-center gap-0.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
            >
              {isLast ? t("tour.done") : t("tour.next")}
              {!isLast && <ChevronRight className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
