import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

export interface CloudDragItemMeta {
  key: string;
  label: string;
  thumbKey?: string;
  isVideo?: boolean;
  takesUpSpace?: boolean;
}

export interface ActiveCloudDrag {
  keys: string[];
  primary: CloudDragItemMeta;
  x: number;
  y: number;
  hoveredActionId: string | null;
  scrubbedCount: number;
  isTouch: boolean;
}

interface UseCloudDragOptions {
  enabled?: boolean;
  selectedKeys: Set<string>;
  onSelectKey: (key: string) => void;
  onAddSelectedKey: (key: string) => void;
  onDropAction: (actionId: string, keys: string[]) => void;
}

const HOLD_MS = 380;
const MOVE_CANCEL_PX = 10;
const MOUSE_DRAG_PX = 9;

export function useCloudDrag({
  enabled = true,
  selectedKeys,
  onSelectKey,
  onAddSelectedKey,
  onDropAction,
}: UseCloudDragOptions) {
  const [activeDrag, setActiveDrag] = useState<ActiveCloudDrag | null>(null);
  const activeDragRef = useRef<ActiveCloudDrag | null>(null);
  activeDragRef.current = activeDrag;

  const selectedRef = useRef(selectedKeys);
  selectedRef.current = selectedKeys;
  const onSelectRef = useRef(onSelectKey);
  onSelectRef.current = onSelectKey;
  const onAddRef = useRef(onAddSelectedKey);
  onAddRef.current = onAddSelectedKey;
  const onDropRef = useRef(onDropAction);
  onDropRef.current = onDropAction;

  const holdTimerRef = useRef<number | null>(null);
  const suppressClickUntilRef = useRef(0);
  const pendingRef = useRef<{
    item: CloudDragItemMeta;
    pointerId: number;
    pointerType: string;
    startX: number;
    startY: number;
    wasSelected: boolean;
  } | null>(null);

  const clearPending = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    pendingRef.current = null;
  }, []);

  const beginDrag = useCallback(
    (item: CloudDragItemMeta, x: number, y: number, pointerType: string) => {
      const sel = selectedRef.current;
      let keys: string[];
      if (sel.has(item.key)) {
        keys = Array.from(sel);
      } else {
        onSelectRef.current(item.key);
        keys = [item.key];
      }
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        try {
          navigator.vibrate(15);
        } catch {
          // ignore
        }
      }
      suppressClickUntilRef.current = Date.now() + 500;
      const next: ActiveCloudDrag = {
        keys,
        primary: item,
        x,
        y,
        hoveredActionId: null,
        scrubbedCount: keys.length,
        isTouch: pointerType === "touch",
      };
      activeDragRef.current = next;
      setActiveDrag(next);
    },
    []
  );

  useEffect(() => {
    if (!enabled) {
      clearPending();
      setActiveDrag(null);
      return;
    }

    const onPointerMove = (e: PointerEvent) => {
      const pending = pendingRef.current;
      if (pending && e.pointerId === pending.pointerId && !activeDragRef.current) {
        const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
        if (pending.pointerType === "mouse" && pending.wasSelected && dist > MOUSE_DRAG_PX) {
          const item = pending.item;
          clearPending();
          beginDrag(item, e.clientX, e.clientY, "mouse");
          return;
        }
        if (dist > MOVE_CANCEL_PX) {
          // User is scrolling — cancel hold immediately so native scroll stays silky smooth.
          clearPending();
          return;
        }
      }

      const drag = activeDragRef.current;
      if (!drag) return;
      if (e.cancelable) e.preventDefault();

      const els = document.elementsFromPoint(e.clientX, e.clientY);
      let actionId: string | null = null;
      let tileKey: string | null = null;
      for (const el of els) {
        const actionEl = (el as HTMLElement).closest?.("[data-zq-drop-action]") as HTMLElement | null;
        if (actionEl) {
          actionId = actionEl.getAttribute("data-zq-drop-action");
          break;
        }
        const tileEl = (el as HTMLElement).closest?.("[data-zq-drag-key]") as HTMLElement | null;
        if (tileEl && !tileKey) {
          tileKey = tileEl.getAttribute("data-zq-drag-key");
        }
      }

      if (actionId && actionId !== drag.hoveredActionId) {
        if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
          try {
            navigator.vibrate(8);
          } catch {
            // ignore
          }
        }
      }

      let nextKeys = drag.keys;
      if (!actionId && tileKey && !drag.keys.includes(tileKey)) {
        nextKeys = [...drag.keys, tileKey];
        onAddRef.current(tileKey);
      }

      const next: ActiveCloudDrag = {
        ...drag,
        keys: nextKeys,
        scrubbedCount: nextKeys.length,
        x: e.clientX,
        y: e.clientY,
        hoveredActionId: actionId,
      };
      activeDragRef.current = next;
      setActiveDrag(next);
    };

    const onPointerUp = (e: PointerEvent) => {
      const pending = pendingRef.current;
      if (pending && e.pointerId === pending.pointerId) {
        clearPending();
      }
      const drag = activeDragRef.current;
      if (!drag) return;
      suppressClickUntilRef.current = Date.now() + 350;
      const hovered = drag.hoveredActionId;
      const keys = drag.keys;
      activeDragRef.current = null;
      setActiveDrag(null);
      if (hovered && keys.length > 0) {
        onDropRef.current(hovered, keys);
      }
    };

    const onPointerCancel = () => {
      clearPending();
      if (activeDragRef.current) {
        activeDragRef.current = null;
        setActiveDrag(null);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && activeDragRef.current) {
        e.preventDefault();
        e.stopPropagation();
        clearPending();
        activeDragRef.current = null;
        setActiveDrag(null);
      }
    };

    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [enabled, beginDrag, clearPending]);

  useEffect(() => clearPending, [clearPending]);

  const getCardDragProps = useCallback(
    (item: CloudDragItemMeta) => ({
      "data-zq-drag-key": item.key,
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        if (!enabled) return;
        if (e.pointerType === "mouse" && e.button !== 0) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("button, input, a, select, textarea, [data-zq-no-drag]")) {
          return;
        }
        clearPending();
        const startX = e.clientX;
        const startY = e.clientY;
        const pointerType = e.pointerType || "mouse";
        pendingRef.current = {
          item,
          pointerId: e.pointerId,
          pointerType,
          startX,
          startY,
          wasSelected: selectedRef.current.has(item.key),
        };
        holdTimerRef.current = window.setTimeout(() => {
          holdTimerRef.current = null;
          const p = pendingRef.current;
          if (!p || p.item.key !== item.key) return;
          pendingRef.current = null;
          beginDrag(item, startX, startY, pointerType);
        }, HOLD_MS);
      },
    }),
    [enabled, beginDrag, clearPending]
  );

  const shouldSuppressClick = useCallback(
    () => Date.now() < suppressClickUntilRef.current || Boolean(activeDragRef.current),
    []
  );

  return { activeDrag, getCardDragProps, shouldSuppressClick };
}
