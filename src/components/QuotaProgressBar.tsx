export interface QuotaBarSegment {
  code: number;
  name: string;
  bytes: number;
  label: string;
  colorHex: string;
}

interface QuotaProgressBarProps {
  totalBytes: number;
  usedBytes: number;
  segments: QuotaBarSegment[];
  heightClass?: string;
  className?: string;
}

/**
 * Renders an honest proportional storage progress bar shared across TopBar, AccountsPage, and
 * QuotaModal. Filters out zero-byte services and never inflates individual segments with fixed
 * per-segment minimum widths.
 */
export function QuotaProgressBar({
  totalBytes,
  usedBytes,
  segments,
  heightClass = "h-2",
  className = "",
}: QuotaProgressBarProps) {
  const visibleSegments = segments.filter((s) => s.bytes > 0);
  const segmentsSum = visibleSegments.reduce((acc, s) => acc + s.bytes, 0);
  const effectiveUsed = usedBytes > 0 ? usedBytes : segmentsSum;
  const pct =
    totalBytes > 0 && effectiveUsed > 0
      ? Math.min(100, Math.max(0, (effectiveUsed / totalBytes) * 100))
      : 0;

  return (
    <div
      className={`flex ${heightClass} w-full overflow-hidden rounded-full bg-zinc-800/90 ${className}`}
    >
      {totalBytes > 0 && effectiveUsed > 0 && (
        <div
          className="flex h-full overflow-hidden rounded-full transition-all duration-500 ease-out"
          style={{ width: `${pct}%`, minWidth: "4px" }}
        >
          {visibleSegments.length > 0 ? (
            visibleSegments.map((s) => (
              <div
                key={s.code}
                className="h-full"
                style={{
                  flexGrow: s.bytes,
                  flexShrink: 1,
                  flexBasis: "0%",
                  minWidth: 0,
                  backgroundColor: s.colorHex,
                }}
                title={`${s.name}: ${s.label}`}
              />
            ))
          ) : (
            <div
              className={`h-full w-full ${
                pct > 85 ? "bg-rose-500" : pct > 60 ? "bg-amber-400" : "bg-emerald-400"
              }`}
            />
          )}
        </div>
      )}
    </div>
  );
}
