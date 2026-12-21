import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Bug, Copy, FolderOpen, X } from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import {
  openGitHubIssue,
  subscribeCapturedErrors,
  type CapturedError,
} from "../lib/errorReporter";
import { useI18n } from "../lib/i18n";

export function ErrorBanner() {
  const { t } = useI18n();
  const [error, setError] = useState<CapturedError | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    return subscribeCapturedErrors((err) => {
      setError(err);
      setCopied(false);
    });
  }, []);

  if (!error) return null;

  return createPortal(
    <div className="zq-animate-toast fixed bottom-[calc(1.25rem+env(safe-area-inset-bottom))] left-4 sm:left-5 z-[195] w-[calc(100vw-2rem)] sm:w-[calc(100vw-2.5rem)] max-w-md rounded-2xl border border-rose-500/40 bg-zinc-900/95 p-3.5 shadow-2xl backdrop-blur">
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-rose-200">
              {t("error.capturedSource", { source: error.source })}
            </span>
            <button
              onClick={() => setError(null)}
              className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer"
              aria-label={t("error.dismiss")}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <p className="mt-1 line-clamp-3 text-[11px] text-zinc-300 break-words">
            {error.message}
          </p>
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <button
              onClick={() => void openGitHubIssue(error)}
              className="flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
            >
              <Bug className="h-3 w-3" /> {t("error.reportShort")}
            </button>
            <button
              onClick={async () => {
                const ok = await copyTextToClipboard(error.markdownReport);
                if (ok) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1800);
                }
              }}
              className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 cursor-pointer"
            >
              <Copy className="h-3 w-3" /> {copied ? t("common.copied") : t("common.copy")}
            </button>
            {isTauri() && (
              <button
                onClick={() => void bridge.revealLogFile(error.logPath)}
                className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 cursor-pointer"
              >
                <FolderOpen className="h-3 w-3" /> {t("error.logShort")}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
