import { useEffect, useState } from "react";
import { PackageOpen, Search, Upload } from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatDate } from "../lib/format";
import type { TakeoutReport, TakeoutRunRecord } from "../lib/types";

export function TakeoutPage() {
  const [sourcePath, setSourcePath] = useState("");
  const [report, setReport] = useState<TakeoutReport | null>(null);
  const [runs, setRuns] = useState<TakeoutRunRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const loadRuns = () => bridge.listTakeoutRuns().then(setRuns).catch(() => {});

  useEffect(() => {
    loadRuns();
  }, []);

  const pickZip = async () => {
    const picked = await bridge.pickFiles(false, [{ name: "Takeout ZIP", extensions: ["zip"] }]);
    if (picked[0]) setSourcePath(picked[0]);
  };

  const run = async (dryRun: boolean) => {
    if (!sourcePath.trim()) return;
    setBusy(true);
    setError("");
    try {
      const rep = await bridge.importTakeout(sourcePath.trim(), dryRun);
      setReport(rep);
      loadRuns();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-auto p-6 space-y-6">
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5 space-y-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
            <PackageOpen className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-zinc-100">Smart Takeout Importer</h2>
            <p className="text-xs text-zinc-400">
              Skips paired Motion Photo .MP sidecars, deduplicates by SHA-1 against SQLite, keeps original EXIF bytes untouched for cloud dedup, and injects +07:00 EXIF only when missing.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            value={sourcePath}
            onChange={(e) => setSourcePath(e.target.value)}
            placeholder="Path to takeout-*.zip or extracted folder"
            className="min-w-[320px] flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
          />
          <button
            onClick={pickZip}
            className="rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
          >
            Browse ZIP
          </button>
          <button
            onClick={() => run(true)}
            disabled={busy || !sourcePath.trim()}
            className="flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer"
          >
            <Search className="h-3.5 w-3.5" /> Analyze Only
          </button>
          <button
            onClick={() => run(false)}
            disabled={busy || !sourcePath.trim()}
            className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
          >
            <Upload className="h-3.5 w-3.5" /> {busy ? "Processing..." : "Import & Upload"}
          </button>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
            {error}
          </div>
        )}
      </div>

      {report && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            { label: "Total Media", value: report.totalMedia },
            { label: ".MP Sidecars Skipped", value: report.mpSidecarsSkipped },
            { label: "Duplicates Filtered", value: report.intraArchiveDupes + report.crossDbDupes },
            { label: "Kept Original EXIF", value: report.keptOriginalExif },
            { label: "EXIF Injected (JSON)", value: report.exifInjectedFromJson },
            { label: "EXIF Injected (Name)", value: report.exifInjectedFromFilename },
            { label: "Uploaded Unlimited", value: report.uploaded },
            { label: "Failed", value: report.failed },
          ].map((stat) => (
            <div key={stat.label} className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
              <div className="text-[11px] text-zinc-500">{stat.label}</div>
              <div className="mt-1 text-xl font-bold text-zinc-100">{stat.value}</div>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5">
        <h3 className="mb-3 text-sm font-semibold text-zinc-100">Import History</h3>
        {runs.length === 0 ? (
          <p className="text-xs text-zinc-500">No Takeout imports recorded yet.</p>
        ) : (
          <div className="overflow-auto rounded-xl border border-zinc-800">
            <table className="w-full text-left text-xs">
              <thead className="bg-zinc-900 text-[11px] uppercase text-zinc-500">
                <tr>
                  <th className="px-3 py-2">Source</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">Media</th>
                  <th className="px-3 py-2">Dupes</th>
                  <th className="px-3 py-2">EXIF Fixed</th>
                  <th className="px-3 py-2">Uploaded</th>
                  <th className="px-3 py-2">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/80">
                {runs.map((r) => (
                  <tr key={r.id}>
                    <td className="px-3 py-2 text-zinc-300 truncate max-w-[260px]">{r.sourcePath}</td>
                    <td className="px-3 py-2 text-zinc-200">{r.status}</td>
                    <td className="px-3 py-2 text-zinc-400">{r.totalMedia}</td>
                    <td className="px-3 py-2 text-zinc-400">{r.dupesSkipped}</td>
                    <td className="px-3 py-2 text-zinc-400">{r.exifInjected}</td>
                    <td className="px-3 py-2 text-emerald-400">{r.uploaded}</td>
                    <td className="px-3 py-2 text-zinc-500">{formatDate(r.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
