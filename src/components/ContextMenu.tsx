import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";

export interface ContextMenuItem {
  id: string;
  label?: string;
  icon?: ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onSelect?: () => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  header?: string;
  items: ContextMenuItem[];
}

export function ContextMenu({
  menu,
  onClose,
}: {
  menu: ContextMenuState | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < 640 : false
  );

  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 640);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useLayoutEffect(() => {
    if (!menu || isMobile) {
      setPos(null);
      return;
    }
    const el = ref.current;
    const width = el?.offsetWidth || 220;
    const height = el?.offsetHeight || 240;
    const margin = 8;
    const left = Math.max(margin, Math.min(menu.x, window.innerWidth - width - margin));
    const top = Math.max(margin, Math.min(menu.y, window.innerHeight - height - margin));
    setPos({ left, top });
  }, [menu, isMobile]);

  useEffect(() => {
    if (!menu) return;
    const handlePointerDown = (e: PointerEvent | MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const closeNow = () => onClose();

    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("contextmenu", handlePointerDown, true);
    window.addEventListener("keydown", handleKey, true);
    if (!isMobile) {
      window.addEventListener("scroll", closeNow, true);
    }
    window.addEventListener("blur", closeNow);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("contextmenu", handlePointerDown, true);
      window.removeEventListener("keydown", handleKey, true);
      window.removeEventListener("scroll", closeNow, true);
      window.removeEventListener("blur", closeNow);
    };
  }, [menu, onClose, isMobile]);

  if (!menu) return null;

  if (isMobile) {
    return createPortal(
      <div
        className="fixed inset-0 z-[75] flex flex-col justify-end bg-black/55 backdrop-blur-[2px] zq-animate-fade"
        onClick={onClose}
      >
        <div
          ref={ref}
          role="menu"
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          className="w-full max-h-[80dvh] overflow-y-auto overscroll-y-contain rounded-t-3xl border-t border-zinc-800 bg-zinc-950 pt-2 pb-[calc(0.75rem+env(safe-area-inset-bottom))] shadow-2xl zq-animate-toast"
        >
          <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-zinc-700" />
          {menu.header && (
            <div className="truncate border-b border-zinc-800 px-4 pb-2.5 pt-0.5 text-xs font-semibold text-zinc-300">
              {menu.header}
            </div>
          )}
          <div className="py-1">
            {menu.items.map((item) => {
              if (item.separator) {
                return <div key={item.id} className="my-1 border-t border-zinc-800/90" />;
              }
              return (
                <button
                  key={item.id}
                  role="menuitem"
                  disabled={item.disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (item.disabled) return;
                    onClose();
                    item.onSelect?.();
                  }}
                  className={`flex w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
                    item.danger
                      ? "text-rose-400 active:bg-rose-500/15"
                      : "text-zinc-100 active:bg-zinc-800"
                  }`}
                >
                  {item.icon && (
                    <span className={`shrink-0 ${item.danger ? "text-rose-400" : "text-zinc-400"}`}>
                      {item.icon}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
          <div className="px-3 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-900 py-2.5 text-sm font-semibold text-zinc-200 active:bg-zinc-800 cursor-pointer"
            >
              {t("contextMenu.cancel")}
            </button>
          </div>
        </div>
      </div>,
      document.body
    );
  }

  return createPortal(
    <div
      ref={ref}
      role="menu"
      onContextMenu={(e) => e.preventDefault()}
      style={{
        left: `${pos ? pos.left : menu.x}px`,
        top: `${pos ? pos.top : menu.y}px`,
        visibility: pos ? "visible" : "hidden",
      }}
      className="zq-animate-scale fixed z-[75] min-w-[210px] max-w-[280px] rounded-xl border border-zinc-700/80 bg-zinc-950/95 py-1.5 shadow-2xl backdrop-blur"
    >
      {menu.header && (
        <div className="truncate border-b border-zinc-800 px-3 pb-1.5 pt-0.5 text-[11px] font-medium text-zinc-400">
          {menu.header}
        </div>
      )}
      {menu.items.map((item) => {
        if (item.separator) {
          return <div key={item.id} className="my-1 border-t border-zinc-800/90" />;
        }
        return (
          <button
            key={item.id}
            role="menuitem"
            disabled={item.disabled}
            onClick={(e) => {
              e.stopPropagation();
              if (item.disabled) return;
              onClose();
              item.onSelect?.();
            }}
            className={`flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-xs transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
              item.danger
                ? "text-rose-300 hover:bg-rose-500/15"
                : "text-zinc-200 hover:bg-zinc-800"
            }`}
          >
            {item.icon && (
              <span className={`shrink-0 ${item.danger ? "text-rose-400" : "text-zinc-400"}`}>
                {item.icon}
              </span>
            )}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.shortcut && (
              <span className="ml-2 shrink-0 text-[10px] text-zinc-500">{item.shortcut}</span>
            )}
          </button>
        );
      })}
    </div>,
    document.body
  );
}
