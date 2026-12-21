import { useEffect, useState } from "react";

/**
 * Keeps an element mounted briefly after `open` flips to `false` so exit CSS
 * transitions can run smoothly, and waits two animation frames on open so the
 * initial closed state is committed before transitioning to `visible`.
 */
export function useAnimatedPresence(
  open: boolean,
  durationMs = 200
): { mounted: boolean; visible: boolean } {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(open);

  useEffect(() => {
    let raf1 = 0;
    let raf2 = 0;
    let timer = 0;

    if (open) {
      setMounted(true);
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          setVisible(true);
        });
      });
    } else {
      setVisible(false);
      timer = window.setTimeout(() => {
        setMounted(false);
      }, durationMs);
    }

    return () => {
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (timer) window.clearTimeout(timer);
    };
  }, [open, durationMs]);

  return { mounted, visible };
}
