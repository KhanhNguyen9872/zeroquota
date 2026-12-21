export const DESKTOP_BREAKPOINT = 1024;

export function isDesktopViewport(): boolean {
  return typeof window !== "undefined" ? window.innerWidth >= DESKTOP_BREAKPOINT : true;
}
