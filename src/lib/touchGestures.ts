import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";

export interface Point2D {
  x: number;
  y: number;
}

export interface UseMediaGesturesOptions {
  enabled: boolean;
  allowZoom: boolean;
  zoom: number;
  pan: Point2D;
  minZoom?: number;
  maxZoom?: number;
  setZoom: (z: number) => void;
  setPan: (p: Point2D) => void;
  resetZoom: () => void;
  onSwipePrev?: () => void;
  onSwipeNext?: () => void;
  onSwipeDownClose?: () => void;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function getTwoPointers(
  map: Map<number, Point2D>
): [Point2D, Point2D] | null {
  if (map.size < 2) return null;
  const iter = map.values();
  const a = iter.next().value;
  const b = iter.next().value;
  if (!a || !b) return null;
  return [a, b];
}

function safeReleaseCapture(el: Element | null, pointerId: number): void {
  if (!el) return;
  try {
    if ("hasPointerCapture" in el && (el as HTMLElement).hasPointerCapture(pointerId)) {
      (el as HTMLElement).releasePointerCapture(pointerId);
    }
  } catch {
    // Pointer may already be released or not captured
  }
}

export function useMediaGestures(options: UseMediaGesturesOptions) {
  const {
    enabled,
    allowZoom,
    zoom,
    pan,
    minZoom = 1,
    maxZoom = 5,
    setZoom,
    setPan,
    resetZoom,
    onSwipePrev,
    onSwipeNext,
    onSwipeDownClose,
  } = options;

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [isInteracting, setIsInteracting] = useState(false);

  // Keep latest values in refs so wheel listener & pointer handlers stay fresh without churn
  const optsRef = useRef({
    enabled,
    allowZoom,
    zoom,
    pan,
    minZoom,
    maxZoom,
    setZoom,
    setPan,
    resetZoom,
    onSwipePrev,
    onSwipeNext,
    onSwipeDownClose,
  });
  optsRef.current = {
    enabled,
    allowZoom,
    zoom,
    pan,
    minZoom,
    maxZoom,
    setZoom,
    setPan,
    resetZoom,
    onSwipePrev,
    onSwipeNext,
    onSwipeDownClose,
  };

  const pointersRef = useRef<Map<number, Point2D>>(new Map());
  const pinchRef = useRef<{
    active: boolean;
    startDist: number;
    startZoom: number;
    startMidX: number;
    startMidY: number;
    origPanX: number;
    origPanY: number;
  }>({
    active: false,
    startDist: 1,
    startZoom: 1,
    startMidX: 0,
    startMidY: 0,
    origPanX: 0,
    origPanY: 0,
  });
  const panDragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
    moved: false,
  });
  const swipeRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    startTime: number;
    cancelled: boolean;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    startTime: 0,
    cancelled: false,
  });
  const lastTapRef = useRef<{ time: number; x: number; y: number }>({
    time: 0,
    x: 0,
    y: 0,
  });
  const hadPinchRef = useRef(false);

  // Non-passive wheel / trackpad Ctrl+wheel pinch listener
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const o = optsRef.current;
      if (!o.enabled || !o.allowZoom) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        // Trackpad pinch gesture on macOS / Windows / Linux precision touchpads
        const next = clamp(
          Math.round(o.zoom * Math.exp(-e.deltaY * 0.008) * 100) / 100,
          o.minZoom,
          o.maxZoom
        );
        if (next <= o.minZoom + 0.01) {
          o.resetZoom();
        } else {
          o.setZoom(next);
        }
      } else {
        const delta = e.deltaY < 0 ? 0.25 : -0.25;
        const next = clamp(
          Math.round((o.zoom + delta) * 100) / 100,
          o.minZoom,
          o.maxZoom
        );
        if (next <= o.minZoom + 0.01) {
          o.resetZoom();
        } else {
          o.setZoom(next);
        }
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  const beginPinchIfReady = useCallback(() => {
    const o = optsRef.current;
    if (!o.allowZoom) return;
    const pair = getTwoPointers(pointersRef.current);
    if (!pair) return;
    const [p1, p2] = pair;
    const startDist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
    pinchRef.current = {
      active: true,
      startDist,
      startZoom: o.zoom,
      startMidX: (p1.x + p2.x) / 2,
      startMidY: (p1.y + p2.y) / 2,
      origPanX: o.pan.x,
      origPanY: o.pan.y,
    };
    hadPinchRef.current = true;
    panDragRef.current.active = false;
    swipeRef.current.cancelled = true;
    swipeRef.current.active = false;
    setIsInteracting(true);
  }, []);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const o = optsRef.current;
      if (!o.enabled) return;
      // Ignore secondary/context mouse clicks
      if (e.pointerType === "mouse" && e.button !== 0) return;

      // Do not hijack taps on interactive controls inside the stage (buttons, video, inputs)
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, a, input, textarea, select, video, [data-gesture-ignore]")) {
        return;
      }

      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (e.pointerType !== "mouse" && pointersRef.current.size >= 2) {
        beginPinchIfReady();
        return;
      }

      if (o.allowZoom && o.zoom > o.minZoom) {
        panDragRef.current = {
          active: true,
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          origX: o.pan.x,
          origY: o.pan.y,
          moved: false,
        };
        swipeRef.current.active = false;
        setIsInteracting(true);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if browser rejects capture
        }
      } else if (e.pointerType !== "mouse") {
        hadPinchRef.current = false;
        swipeRef.current = {
          active: true,
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          startTime: Date.now(),
          cancelled: false,
        };
      }
    },
    [beginPinchIfReady]
  );

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const o = optsRef.current;
    if (!o.enabled) return;
    if (!pointersRef.current.has(e.pointerId)) return;

    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pinchRef.current.active && o.allowZoom && pointersRef.current.size >= 2) {
      const pair = getTwoPointers(pointersRef.current);
      if (!pair) return;
      const [p1, p2] = pair;
      const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const midX = (p1.x + p2.x) / 2;
      const midY = (p1.y + p2.y) / 2;
      const ratio = dist / pinchRef.current.startDist;
      const nextZoom = clamp(
        Math.round(pinchRef.current.startZoom * ratio * 100) / 100,
        o.minZoom,
        o.maxZoom
      );
      if (nextZoom <= o.minZoom + 0.02) {
        o.resetZoom();
      } else {
        o.setZoom(nextZoom);
        o.setPan({
          x: pinchRef.current.origPanX + (midX - pinchRef.current.startMidX),
          y: pinchRef.current.origPanY + (midY - pinchRef.current.startMidY),
        });
      }
      return;
    }

    if (panDragRef.current.active && panDragRef.current.pointerId === e.pointerId) {
      const dx = e.clientX - panDragRef.current.startX;
      const dy = e.clientY - panDragRef.current.startY;
      if (Math.hypot(dx, dy) > 4) {
        panDragRef.current.moved = true;
      }
      o.setPan({
        x: panDragRef.current.origX + dx,
        y: panDragRef.current.origY + dy,
      });
    }
  }, []);

  const finishPointer = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const o = optsRef.current;
      const wasTracked = pointersRef.current.has(e.pointerId);
      pointersRef.current.delete(e.pointerId);
      safeReleaseCapture(e.currentTarget, e.pointerId);

      // Ending a pinch gesture
      if (pinchRef.current.active && pointersRef.current.size < 2) {
        pinchRef.current.active = false;
        // Seamlessly transition remaining finger to pan drag when zoomed
        if (!cancelled && pointersRef.current.size === 1 && o.allowZoom && o.zoom > o.minZoom) {
          const remaining = pointersRef.current.entries().next().value;
          if (remaining) {
            const [remId, remPt] = remaining;
            panDragRef.current = {
              active: true,
              pointerId: remId,
              startX: remPt.x,
              startY: remPt.y,
              origX: o.pan.x,
              origY: o.pan.y,
              moved: true,
            };
            return;
          }
        }
        setIsInteracting(false);
        return;
      }

      // Ending a single-pointer pan drag
      if (panDragRef.current.active && panDragRef.current.pointerId === e.pointerId) {
        const moved = panDragRef.current.moved;
        panDragRef.current.active = false;
        setIsInteracting(false);
        // Allow double-tap zoom out while zoomed in on touch/pen
        if (!cancelled && !moved && e.pointerType !== "mouse" && o.allowZoom) {
          const now = Date.now();
          const last = lastTapRef.current;
          if (now - last.time < 300 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 32) {
            lastTapRef.current = { time: 0, x: 0, y: 0 };
            o.resetZoom();
          } else {
            lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };
          }
        }
        return;
      }

      // Ending a single-finger touch swipe or tap
      if (
        wasTracked &&
        swipeRef.current.active &&
        swipeRef.current.pointerId === e.pointerId
      ) {
        const swipe = swipeRef.current;
        swipeRef.current.active = false;
        if (cancelled || swipe.cancelled || hadPinchRef.current) {
          setIsInteracting(false);
          return;
        }
        const dx = e.clientX - swipe.startX;
        const dy = e.clientY - swipe.startY;
        const dist = Math.hypot(dx, dy);
        const dt = Date.now() - swipe.startTime;

        if (dist < 14 && e.pointerType !== "mouse" && o.allowZoom) {
          const now = Date.now();
          const last = lastTapRef.current;
          if (now - last.time < 300 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 32) {
            lastTapRef.current = { time: 0, x: 0, y: 0 };
            if (o.zoom > o.minZoom) {
              o.resetZoom();
            } else {
              o.setZoom(Math.min(o.maxZoom, 2.5));
            }
          } else {
            lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };
          }
        } else if (dt < 500 || dist >= 60) {
          if (Math.abs(dx) >= 55 && Math.abs(dx) > Math.abs(dy) * 1.35) {
            if (dx < 0) o.onSwipeNext?.();
            else o.onSwipePrev?.();
          } else if (dy >= 110 && dy > Math.abs(dx) * 1.8 && o.onSwipeDownClose) {
            o.onSwipeDownClose();
          }
        }
      }

      if (pointersRef.current.size === 0) {
        setIsInteracting(false);
      }
    },
    []
  );

  const onPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => finishPointer(e, false),
    [finishPointer]
  );

  const onPointerCancel = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => finishPointer(e, true),
    [finishPointer]
  );

  return {
    stageRef,
    isInteracting,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
    },
  };
}

export function useLongPressContextMenu(
  onTrigger: (x: number, y: number) => void,
  delayMs = 480
) {
  const timerRef = useRef<number | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const triggeredRef = useRef(false);
  const onTriggerRef = useRef(onTrigger);
  onTriggerRef.current = onTrigger;

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startRef.current = null;
  }, []);

  useEffect(() => clear, [clear]);

  const onTouchStart = useCallback(
    (e: ReactTouchEvent) => {
      clear();
      triggeredRef.current = false;
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      const x = touch.clientX;
      const y = touch.clientY;
      startRef.current = { x, y };
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        triggeredRef.current = true;
        try {
          if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
            navigator.vibrate(15);
          }
        } catch {
          // Vibration optional
        }
        onTriggerRef.current(x, y);
      }, delayMs);
    },
    [clear, delayMs]
  );

  const onTouchMove = useCallback(
    (e: ReactTouchEvent) => {
      if (!startRef.current) return;
      if (e.touches.length !== 1) {
        clear();
        return;
      }
      const touch = e.touches[0];
      if (
        Math.hypot(
          touch.clientX - startRef.current.x,
          touch.clientY - startRef.current.y
        ) > 10
      ) {
        clear();
      }
    },
    [clear]
  );

  const onTouchEnd = useCallback(() => {
    clear();
  }, [clear]);

  const onTouchCancel = useCallback(() => {
    clear();
  }, [clear]);

  const wasLongPressed = useCallback(() => {
    if (triggeredRef.current) {
      triggeredRef.current = false;
      return true;
    }
    return false;
  }, []);

  return {
    handlers: {
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onTouchCancel,
    },
    wasLongPressed,
  };
}
