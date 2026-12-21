import type { ReactNode } from "react";

interface CollapsibleProps {
  open: boolean;
  children: ReactNode;
  className?: string;
}

/**
 * GPU-friendly CSS Grid row collapse/expand wrapper so filter bars, toolbars,
 * and section headers glide open and closed without JS height measurements.
 */
export function Collapsible({ open, children, className = "" }: CollapsibleProps) {
  return (
    <div
      aria-hidden={!open}
      className={`grid transition-[grid-template-rows,opacity,transform] duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
        open
          ? "grid-rows-[1fr] opacity-100 translate-y-0"
          : "grid-rows-[0fr] opacity-0 -translate-y-1 pointer-events-none"
      } ${className}`}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}
