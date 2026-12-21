import { useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";
import { useAnimatedPresence } from "../lib/useAnimatedPresence";
import type { ActiveCloudDrag } from "../lib/useCloudDrag";
import { MediaThumb } from "./MediaThumb";

export interface CloudDockAction {
  id: string;
  label: string;
  icon: ReactNode;
  tone?: "emerald" | "amber" | "rose" | "sky" | "neutral";
}

interface CloudActionDockProps {
  drag: ActiveCloudDrag | null;
  actions: CloudDockAction[];
}

const TONE_IDLE: Record<NonNullable<CloudDockAction["tone"]>, string> = {
  emerald: "border-zinc-700/80 bg-zinc-900/90 text-emerald-300",
  amber: "border-zinc-700/80 bg-zinc-900/90 text-amber-300",
  rose: "border-zinc-700/80 bg-zinc-900/90 text-rose-300",
  sky: "border-zinc-700/80 bg-zinc-900/90 text-sky-300",
  neutral: "border-zinc-700/80 bg-zinc-900/90 text-zinc-200",
};

const TONE_HOVER: Record<NonNullable<CloudDockAction["tone"]>, string> = {
  emerald:
    "border-emerald-400 bg-emerald-500/25 text-emerald-200 shadow-[0_0_24px_rgba(16,185,129,0.45)] scale-110 -translate-y-1.5",
  amber:
    "border-amber-400 bg-amber-500/25 text-amber-200 shadow-[0_0_24px_rgba(245,158,11,0.45)] scale-110 -translate-y-1.5",
  rose:
    "border-rose-400 bg-rose-500/25 text-rose-200 shadow-[0_0_24px_rgba(244,63,94,0.45)] scale-110 -translate-y-1.5",
  sky:
    "border-sky-400 bg-sky-500/25 text-sky-200 shadow-[0_0_24px_rgba(14,165,233,0.45)] scale-110 -translate-y-1.5",
  neutral:
    "border-zinc-300 bg-zinc-800 text-white shadow-[0_0_24px_rgba(255,255,255,0.2)] scale-110 -translate-y-1.5",
};

export function CloudActionDock({ drag, actions }: CloudActionDockProps) {
  const { t } = useI18n();
  const lastDragRef = useRef<ActiveCloudDrag | null>(null);
  if (drag) lastDragRef.current = drag;
  const active = drag || lastDragRef.current;
  const { mounted, visible } = useAnimatedPresence(Boolean(drag), 200);

  if (!mounted || !active) return null;

  const hoveredAction = actions.find((a) => a.id === active.hoveredActionId) || null;
  const ghostX = Math.max(12, Math.min(window.innerWidth - 220, active.x + 14));
  const ghostY = Math.max(12, Math.min(window.innerHeight - 90, active.y - (active.isTouch ? 86 : 44)));

  return createPortal(
    <>
      {/* Floating Ghost Stack */}
      <div
        style={{
          transform: `translate3d(${ghostX}px, ${ghostY}px, 0) scale(${visible ? 1 : 0.9})`,
          opacity: visible && drag ? 1 : 0,
        }}
        className="pointer-events-none fixed left-0 top-0 z-[72] flex max-w-[240px] items-center gap-2.5 rounded-2xl border border-emerald-400/50 bg-zinc-950/92 px-2.5 py-2 shadow-2xl backdrop-blur-md transition-[opacity,transform] duration-150"
      >
        <div className="relative shrink-0">
          {active.primary.thumbKey ? (
            <MediaThumb
              mediaKey={active.primary.thumbKey}
              isVideo={active.primary.isVideo}
              size="sm"
              alt={active.primary.label}
            />
          ) : (
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/20 text-xs font-bold text-emerald-300">
              {active.keys.length}
            </div>
          )}
          <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-emerald-500 px-1 text-[10px] font-bold text-zinc-950 shadow tabular-nums">
            {active.keys.length}
          </span>
        </div>
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold text-zinc-100">
            {t("drag.itemsCount", { count: active.keys.length })}
          </div>
          <div className={`truncate text-[10px] ${hoveredAction ? "text-emerald-300 font-medium" : "text-zinc-400"}`}>
            {hoveredAction
              ? t("drag.releaseTo", { action: hoveredAction.label })
              : t("drag.slideOrDrop")}
          </div>
        </div>
      </div>

      {/* Bottom Floating Drop Action Dock */}
      <div
        className={`fixed inset-x-0 bottom-[calc(0.9rem+env(safe-area-inset-bottom))] z-[65] flex justify-center px-3 pointer-events-none transition-[transform,opacity] duration-[240ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
          visible ? "translate-y-0 opacity-100" : "translate-y-8 opacity-0"
        }`}
      >
        <div className="pointer-events-auto flex max-w-full items-center gap-2 overflow-x-auto rounded-2xl border border-zinc-700/80 bg-zinc-950/92 px-2.5 py-2 shadow-2xl backdrop-blur-xl">
          {actions.map((action) => {
            const tone = action.tone || "neutral";
            const isHovered = active.hoveredActionId === action.id;
            return (
              <div
                key={action.id}
                data-zq-drop-action={action.id}
                className={`flex min-w-[68px] sm:min-w-[78px] shrink-0 flex-col items-center justify-center gap-1 rounded-xl border px-2.5 py-2.5 text-[10px] sm:text-[11px] font-semibold transition-[transform,background-color,border-color,box-shadow,color] duration-180 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  isHovered ? TONE_HOVER[tone] : TONE_IDLE[tone]
                }`}
              >
                <span className={isHovered ? "scale-110 transition-transform" : "transition-transform"}>
                  {action.icon}
                </span>
                <span className="max-w-[78px] truncate">{action.label}</span>
              </div>
            );
          })}
        </div>
      </div>
    </>,
    document.body
  );
}
