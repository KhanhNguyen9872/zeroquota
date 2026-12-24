import { useCallback, useLayoutEffect, useState } from "react";
import { initialGridWidth } from "./justifiedLayout";

export function useGridContainerWidth(
  targetRef: { current: HTMLDivElement | null },
  isActive: boolean
): {
  containerWidth: number;
  scrollRef: (node: HTMLDivElement | null) => void;
  scrollEl: HTMLDivElement | null;
} {
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(() => initialGridWidth());

  const scrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      targetRef.current = node;
      setScrollEl((prev) => (prev === node ? prev : node));
    },
    [targetRef]
  );

  useLayoutEffect(() => {
    const el = scrollEl;
    if (!el) return;

    const update = () => {
      if (el.clientWidth <= 0) return;
      const styles = window.getComputedStyle(el);
      const padLeft = parseFloat(styles.paddingLeft) || 0;
      const padRight = parseFloat(styles.paddingRight) || 0;
      const inner = Math.floor(el.clientWidth - padLeft - padRight);
      if (inner <= 0) return;
      setContainerWidth((prev) => (prev === inner ? prev : inner));
    };

    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener("resize", update);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", update);

    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
      vv?.removeEventListener("resize", update);
    };
  }, [scrollEl, isActive]);

  return { containerWidth, scrollRef, scrollEl };
}
