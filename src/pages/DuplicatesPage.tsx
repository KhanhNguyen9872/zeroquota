import { useEffect, useState } from "react";
import { Copy, RefreshCw, Trash2 } from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, formatDate, sizedThumbUrl } from "../lib/format";
import type { DuplicateGroup } from "../lib/types";

export function DuplicatesPage() {
  const [groups, setGroups] = useState<DuplicateGroup[]>([]);
  const [loading, setLoading] = useState(false);

  const scan = async () => {
    setLoading(true);
    try {
      setGroups(await bridge.findDuplicates());
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    scan();
  }, []);

  return (
    <div className="h-full overflow-auto p-6 space-y-5">
      <div className="flex items-center justify-between rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5">
        <div className="flex items-center gap-3">
          <Copy className="h-5 w-5 text-emerald-400" />
          <div>
            <h2 className="text-base font-semibold text-zinc-100">Duplicate Finder</h2>
            <p className="text-xs text-zinc-400">Exact SHA-1 duplicates & perceptual 64-bit dHash clusters (Hamming ≤ 5).</p>
          </div>
        </div>
        <button
          onClick={scan}
          disabled={loading}
          className="flex items-center gap-1.5 rounded-xl bg-zinc-100 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-white cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} /> Rescan
        </button>
      </div>

      {groups.length === 0 ? (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-10 text-center text-xs text-zinc-500">
          No duplicate clusters found in cached library hashes.
        </div>
      ) : (
        <div className="space-y-4">
          {groups.map((g) => (
            <div key={`${g.kind}-${g.signature}`} className="rounded-2xl border border-zinc-800 bg-zinc-950 p-4">
              <div className="mb-3 flex items-center justify-between text-xs">
                <span className="font-semibold uppercase text-emerald-400">
                  {g.kind} · {g.items.length} copies
                </span>
                <span className="font-mono text-[10px] text-zinc-500">{g.signature}</span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-4">
                {g.items.map((item) => (
                  <div key={item.mediaKey} className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900">
                    <div className="aspect-square bg-zinc-950">
                      {item.thumbUrl && (
                        <img
                          src={sizedThumbUrl(item.thumbUrl, 300, 300)}
                          alt={item.filename}
                          className="h-full w-full object-cover"
                        />
                      )}
                    </div>
                    <div className="p-2.5 text-[11px] space-y-1">
                      <div className="truncate font-medium text-zinc-200">{item.filename || item.mediaKey}</div>
                      <div className="text-zinc-500">
                        {formatBytes(item.sizeBytes)} · {formatDate(item.timestampMs)}
                      </div>
                      <button
                        onClick={async () => {
                          if (!item.dedupKey) return;
                          await bridge.trashPhotos([item.dedupKey], [item.mediaKey]);
                          scan();
                        }}
                        className="mt-1 flex w-full items-center justify-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 py-1 text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                      >
                        <Trash2 className="h-3 w-3" /> Trash Copy
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
