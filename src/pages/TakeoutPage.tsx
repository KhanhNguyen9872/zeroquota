import { useEffect, useState } from "react";
import { History, PackageOpen, Search, Upload } from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatDate } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { TakeoutReport, TakeoutRunRecord } from "../lib/types";

interface TakeoutPageProps {
  initialPath?: string;
  refreshSignal?: number;
}

export function TakeoutPage({ initialPath, refreshSignal = 0 }: TakeoutPageProps) {
  const { lang, t, tStatus } = useI18n();
  const [sourcePath, setSourcePath] = useState(initialPath || "");
  const [report, setReport] = useState<TakeoutReport | null>(null);
  const [runs, setRuns] = useState<TakeoutRunRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (initialPath) setSourcePath(initialPath);
  }, [initialPath]);

  const loadRuns = () => bridge.listTakeoutRuns().then(setRuns).catch(() => {});

  useEffect(() => {
    loadRuns();
  }, [refreshSignal]);

  const pickZip = async () => {
    const picked = await bridge.pickFiles(false, [{ name: t("takeout.filterZip"), extensions: ["zip"] }]);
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
            <h2 className="text-base font-semibold text-zinc-100">{t("takeout.title")}</h2>
            <p className="text-xs text-zinc-400">
              {t("takeout.subtitle")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            value={sourcePath}
            onChange={(e) => setSourcePath(e.target.value)}
            placeholder={t("takeout.placeholder")}
            className="min-w-[300px] flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
          />
          <button
            onClick={pickZip}
            className="rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
          >
            {t("common.browse")}
          </button>
          <button
            onClick={() => run(true)}
            disabled={busy || !sourcePath.trim()}
            className="flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer"
          >
            <Search className="h-3.5 w-3.5" /> {t("takeout.preview")}
          </button>
          <button
            onClick={() => run(false)}
            disabled={busy || !sourcePath.trim()}
            className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
          >
            <Upload className="h-3.5 w-3.5" /> {busy ? t("takeout.importing") : t("takeout.import")}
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
            { label: t("takeout.statTotal"), value: report.totalMedia },
            { label: t("takeout.statDupes"), value: report.intraArchiveDupes + report.crossDbDupes },
            { label: t("takeout.statDates"), value: report.exifInjectedFromJson + report.exifInjectedFromFilename },
            { label: t("takeout.statUploaded"), value: report.uploaded },
          ].map((stat) => (
            <div key={stat.label} className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
              <div className="text-[11px] text-zinc-500">{stat.label}</div>
              <div className="mt-1 text-xl font-bold text-zinc-100">{stat.value}</div>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5">
        <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <History className="h-4 w-4 text-emerald-400" />
          {t("takeout.history")}
        </h3>
        {runs.length === 0 ? (
          <p className="text-xs text-zinc-500">{t("takeout.noImports")}</p>
        ) : (
          <div className="overflow-auto rounded-xl border border-zinc-800">
            <table className="w-full text-left text-xs">
              <thead className="bg-zinc-900 text-[11px] uppercase text-zinc-500">
                <tr>
                  <th className="px-3 py-2">{t("takeout.colSource")}</th>
                  <th className="px-3 py-2">{t("takeout.colStatus")}</th>
                  <th className="px-3 py-2">{t("takeout.colMedia")}</th>
                  <th className="px-3 py-2">{t("takeout.colDuplicates")}</th>
                  <th className="px-3 py-2">{t("takeout.colUploaded")}</th>
                  <th className="px-3 py-2">{t("takeout.colDate")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/80">
                {runs.map((r) => (
                  <tr key={r.id}>
                    <td className="px-3 py-2 text-zinc-300 truncate max-w-[260px]">{r.sourcePath}</td>
                    <td className="px-3 py-2 text-zinc-200">{tStatus(r.status)}</td>
                    <td className="px-3 py-2 text-zinc-400">{r.totalMedia}</td>
                    <td className="px-3 py-2 text-zinc-400">{r.dupesSkipped}</td>
                    <td className="px-3 py-2 text-emerald-400">{r.uploaded}</td>
                    <td className="px-3 py-2 text-zinc-500">{formatDate(r.createdAt, lang)}</td>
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
