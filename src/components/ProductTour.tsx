import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, HelpCircle, X } from "lucide-react";
import { useI18n, type TranslationKey } from "../lib/i18n";
import { useAnimatedPresence } from "../lib/useAnimatedPresence";
import type { PageId } from "../lib/types";

interface TourStep {
  target: string;
  mobileTarget?: string;
  titleKey: TranslationKey;
  descKey: TranslationKey;
  ensurePage?: PageId;
  requiresSidebar?: boolean;
  isAvailable?: (viewportW: number) => boolean;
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
    isAvailable: (w) => w >= 640,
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

function isElementVisible(el: HTMLElement): boolean {
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return false;
  }
  const r = el.getBoundingClientRect();
  return (
    r.width > 0 &&
    r.height > 0 &&
    r.right > 0 &&
    r.bottom > 0 &&
    r.left < window.innerWidth &&
    r.top < window.innerHeight
  );
}

export function ProductTour({
  open,
  onClose,
  onNavigate,
  onSetMobileMenu,
}: ProductTourProps) {
  const { t } = useI18n();
  const { mounted, visible } = useAnimatedPresence(open, 190);
  const [stepIndex, setStepIndex] = useState(0);
  const [rect, setRect] = useState<SpotlightRect | null>(null);
  const [viewport, setViewport] = useState<{ w: number; h: number }>({
    w: typeof window !== "undefined" ? window.innerWidth : 1280,
    h: typeof window !== "undefined" ? window.innerHeight : 800,
  });

  const visibleSteps = useMemo(
    () => TOUR_STEPS.filter((s) => !s.isAvailable || s.isAvailable(viewport.w)),
    [viewport.w]
  );

  const safeIndex = Math.min(Math.max(0, stepIndex), Math.max(0, visibleSteps.length - 1));
  const step = visibleSteps[safeIndex] || visibleSteps[0];
  const isFirst = safeIndex === 0;
  const isLast = safeIndex >= visibleSteps.length - 1;

  const finish = useCallback(() => {
    onSetMobileMenu(false);
    onClose();
  }, [onClose, onSetMobileMenu]);

  useEffect(() => {
    if (open) {
      setViewport({ w: window.innerWidth, h: window.innerHeight });
      setStepIndex(0);
    }
  }, [open]);

  useEffect(() => {
    if (stepIndex !== safeIndex) {
      setStepIndex(safeIndex);
    }
  }, [stepIndex, safeIndex]);

  const resolveStepEl = useCallback((targetStep: TourStep, vpW: number): HTMLElement | null => {
    const key = vpW < 768 && targetStep.mobileTarget ? targetStep.mobileTarget : targetStep.target;
    const el = document.querySelector(`[data-tour="${key}"]`);
    if (el instanceof HTMLElement && isElementVisible(el)) {
      return el;
    }
    // Fallback to desktop target if mobileTarget wasn't rendered
    if (key !== targetStep.target) {
      const fallback = document.querySelector(`[data-tour="${targetStep.target}"]`);
      if (fallback instanceof HTMLElement && isElementVisible(fallback)) {
        return fallback;
      }
    }
    return null;
  }, []);

  const measureTarget = useCallback((): boolean => {
    if (!open || !step) return false;
    const vpW = window.innerWidth;
    const vpH = window.innerHeight;
    setViewport({ w: vpW, h: vpH });
    const el = resolveStepEl(step, vpW);
    if (!el) {
      setRect(null);
      return false;
    }
    const r = el.getBoundingClientRect();
    const pad = 6;
    const left = Math.max(4, r.left - pad);
    const top = Math.max(4, r.top - pad);
    const right = Math.min(vpW - 4, r.right + pad);
    const bottom = Math.min(vpH - 4, r.bottom + pad);
    setRect({
      left,
      top,
      width: Math.max(12, right - left),
      height: Math.max(12, bottom - top),
    });
    return true;
  }, [open, step, resolveStepEl]);

  useEffect(() => {
    if (!open || !step) return;
    if (step.ensurePage) {
      onNavigate(step.ensurePage);
    }
    const needsDrawer = window.innerWidth < 768 && Boolean(step.requiresSidebar) && !step.mobileTarget;
    if (window.innerWidth < 768) {
      onSetMobileMenu(needsDrawer);
    }

    const scrollTimer = window.setTimeout(() => {
      const el = resolveStepEl(step, window.innerWidth);
      if (el) {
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
    }, 80);

    const settleTimer = window.setTimeout(() => {
      const found = measureTarget();
      if (!found && !isLast && !needsDrawer) {
        // Skip dynamically hidden targets gracefully so users never see a dangling spotlight.
        setStepIndex((i) => Math.min(visibleSteps.length - 1, i + 1));
      }
    }, 340);

    const onResize = () => {
      setViewport({ w: window.innerWidth, h: window.innerHeight });
      measureTarget();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", measureTarget, true);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(settleTimer);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", measureTarget, true);
    };
  }, [open, step, isLast, visibleSteps.length, onNavigate, onSetMobileMenu, measureTarget, resolveStepEl]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        finish();
      } else if (e.key === "ArrowRight" || e.key === "Enter") {
        e.preventDefault();
        if (isLast) finish();
        else setStepIndex((i) => Math.min(visibleSteps.length - 1, i + 1));
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        setStepIndex((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, isLast, visibleSteps.length, finish]);

  if (!mounted || !step) return null;

  const popW = Math.min(360, Math.max(250, viewport.w - 24));
  const estH = 235;
  let popLeft = Math.round((viewport.w - popW) / 2);
  let popTop = Math.round((viewport.h - estH) / 2);

  if (rect) {
    const spaceBelow = viewport.h - (rect.top + rect.height);
    const spaceAbove = rect.top;
    const spaceRight = viewport.w - (rect.left + rect.width);

    if (spaceRight >= popW + 24 && rect.left < 280 && viewport.w >= 768) {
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
    <div
      className={`fixed inset-0 z-[80] overflow-hidden select-none transition-opacity duration-[190ms] ease-out ${
        visible ? "opacity-100" : "opacity-0 pointer-events-none"
      }`}
    >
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
          className="pointer-events-none absolute rounded-xl border-2 border-emerald-400 shadow-[0_0_0_4px_rgba(16,185,129,0.24),0_0_24px_rgba(16,185,129,0.28)] transition-all duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)]"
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
        className={`absolute z-10 overflow-hidden rounded-2xl border border-emerald-500/45 bg-zinc-950/95 backdrop-blur-md shadow-2xl transition-[left,top,transform,opacity] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
          visible ? "opacity-100 scale-100" : "opacity-0 scale-95"
        }`}
      >
        <div className="h-1 w-full bg-zinc-900">
          <div
            className="h-full bg-emerald-400 transition-all duration-300 ease-out"
            style={{
              width: `${((safeIndex + 1) / Math.max(1, visibleSteps.length)) * 100}%`,
            }}
          />
        </div>
        <div className="p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
              <HelpCircle className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-zinc-100 leading-tight">
                {t(step.titleKey)}
              </h3>
              <div className="text-[10px] font-semibold text-emerald-400 tabular-nums">
                {t("tour.stepOf", {
                  current: safeIndex + 1,
                  total: visibleSteps.length,
                })}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={finish}
            title={t("tour.skip")}
            className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer shrink-0 zq-press"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-2.5 text-xs leading-relaxed text-zinc-300">
          {t(step.descKey)}
        </p>

        {/* Progress dots + keyboard hint */}
        <div className="mt-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            {visibleSteps.map((s, idx) => (
              <button
                key={s.target}
                type="button"
                onClick={() => setStepIndex(idx)}
                aria-label={t(s.titleKey)}
                className={`h-1.5 rounded-full transition-all duration-200 cursor-pointer ${
                  idx === safeIndex
                    ? "w-5 bg-emerald-400"
                    : idx < safeIndex
                    ? "w-2 bg-emerald-500/50 hover:bg-emerald-400/70"
                    : "w-1.5 bg-zinc-700 hover:bg-zinc-600"
                }`}
              />
            ))}
          </div>
          <span className="hidden sm:inline text-[10px] text-zinc-500">
            {t("tour.keyboardHint")}
          </span>
        </div>

        <div className="mt-3.5 flex items-center justify-between gap-2 border-t border-zinc-800/80 pt-3">
          <button
            type="button"
            onClick={finish}
            className="text-[11px] font-medium text-zinc-400 hover:text-zinc-200 cursor-pointer zq-press"
          >
            {t("tour.skip")}
          </button>
          <div className="flex items-center gap-1.5">
            {!isFirst && (
              <button
                type="button"
                onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
                className="inline-flex items-center gap-0.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                {t("tour.prev")}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (isLast) finish();
                else setStepIndex((i) => Math.min(visibleSteps.length - 1, i + 1));
              }}
              className="inline-flex items-center gap-0.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer zq-press"
            >
              {isLast ? t("tour.done") : t("tour.next")}
              {!isLast && <ChevronRight className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
