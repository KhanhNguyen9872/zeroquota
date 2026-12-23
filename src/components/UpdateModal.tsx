import { useEffect, useState } from "react";
import { ArrowRight, Download, ExternalLink, Loader2, X } from "lucide-react";
import logoImg from "../assets/logo.png";
import { bridge, isTauri } from "../lib/bridge";
import { formatBytes } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { UpdateInfo, UpdateProgress } from "../lib/types";

interface UpdateModalProps {
  open: boolean;
  mode?: "update" | "reinstall";
  update: UpdateInfo | null;
  progress: UpdateProgress | null;
  onClose: () => void;
  onSkipVersion: (tag: string) => void;
  onResetProgress?: () => void;
}

function renderInline(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={i} className="font-semibold text-zinc-100">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={i}
          className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-emerald-400"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={i}>{part}</span>;
  });
}

function ChangelogView({ markdown }: { markdown: string }) {
  const { t } = useI18n();
  const lines = markdown.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return <p className="text-xs text-zinc-500 italic">{t("update.noChangelog")}</p>;
  }
  return (
    <div className="space-y-1.5 text-xs leading-relaxed text-zinc-300">
      {lines.map((raw, idx) => {
        const line = raw.trim();
        if (/^-{3,}$/.test(line)) {
          return <hr key={idx} className="my-3 border-zinc-800" />;
        }
        if (line.startsWith("#### ")) {
          return (
            <h5 key={idx} className="pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-300">
              {renderInline(line.slice(5))}
            </h5>
          );
        }
        if (line.startsWith("### ")) {
          return (
            <h4 key={idx} className="pt-2 text-xs font-semibold text-zinc-100">
              {renderInline(line.slice(4))}
            </h4>
          );
        }
        if (line.startsWith("## ")) {
          return (
            <h3 key={idx} className="pt-2 text-sm font-semibold text-zinc-100">
              {renderInline(line.slice(3))}
            </h3>
          );
        }
        if (line.startsWith("# ")) {
          return (
            <h3 key={idx} className="pt-1 text-sm font-bold text-zinc-100">
              {renderInline(line.slice(2))}
            </h3>
          );
        }
        if (line.startsWith("> ")) {
          return (
            <p
              key={idx}
              className="border-l-2 border-zinc-700 pl-2.5 text-[11px] italic text-zinc-400"
            >
              {renderInline(line.slice(2))}
            </p>
          );
        }
        if (line.startsWith("- ") || line.startsWith("* ") || line.startsWith("• ")) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
              <span>{renderInline(line.slice(2))}</span>
            </div>
          );
        }
        return <p key={idx}>{renderInline(line)}</p>;
      })}
    </div>
  );
}

export function UpdateModal({
  open,
  mode = "update",
  update,
  progress,
  onClose,
  onSkipVersion,
  onResetProgress,
}: UpdateModalProps) {
  const { t } = useI18n();
  const isReinstall = mode === "reinstall";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [doneMsg, setDoneMsg] = useState("");

  useEffect(() => {
    if (!open) {
      setError("");
      setDoneMsg("");
      setBusy(false);
    }
  }, [open]);

  useEffect(() => {
    if (progress?.stage === "error") {
      setBusy(false);
      if (progress.message) {
        setError(progress.message);
      }
    }
  }, [progress]);

  useEffect(() => {
    if (!open || busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy, onClose]);

  if (!open || !update) return null;

  const isDownloading =
    !error &&
    progress?.stage !== "error" &&
    (busy || progress?.stage === "downloading" || progress?.stage === "installing");
  const pct = Math.max(0, Math.min(100, progress?.percent ?? 0));
  const publishedDate = update.publishedAt
    ? new Date(update.publishedAt).toLocaleDateString()
    : null;

  const handleInstall = async () => {
    if (!update.assetUrl || !update.assetName || !isTauri()) {
      void bridge.openExternalUrl(update.assetUrl || update.releaseUrl);
      return;
    }
    setError("");
    setDoneMsg("");
    onResetProgress?.();
    setBusy(true);
    try {
      const res = await bridge.downloadAndInstallUpdate(update.assetUrl, update.assetName);
      setDoneMsg(t("update.readyToInstall"));
      if (!res.exiting) {
        setBusy(false);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
      onResetProgress?.();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[160] flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm zq-animate-fade"
      onClick={() => {
        if (!isDownloading) onClose();
      }}
    >
      <div
        className="zq-animate-scale w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-950 p-6 shadow-2xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <img
              src={logoImg}
              alt="ZeroQuota"
              className="h-10 w-10 shrink-0 rounded-xl shadow-sm object-cover"
            />
            <div>
              <h2 className="text-base font-semibold text-zinc-100">
                {isReinstall ? t("update.reinstallTitle") : t("update.title")}
              </h2>
              <p className="text-xs text-zinc-400">
                {isReinstall ? t("update.reinstallSubtitle") : t("update.subtitle")}
              </p>
            </div>
          </div>
          {!isDownloading && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100 cursor-pointer"
              aria-label={t("common.close")}
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/60 px-3.5 py-2.5 text-xs">
          {isReinstall && update.currentVersion === update.latestVersion ? (
            <span className="rounded-md bg-emerald-500/20 px-2 py-0.5 font-mono font-semibold text-emerald-400">
              v{update.latestVersion}
            </span>
          ) : (
            <>
              <span className="rounded-md bg-zinc-800 px-2 py-0.5 font-mono text-zinc-300">
                v{update.currentVersion}
              </span>
              <ArrowRight className="h-3.5 w-3.5 text-emerald-400" />
              <span className="rounded-md bg-emerald-500/20 px-2 py-0.5 font-mono font-semibold text-emerald-400">
                v{update.latestVersion}
              </span>
            </>
          )}
          {publishedDate && (
            <span className="ml-auto text-[11px] text-zinc-500">{publishedDate}</span>
          )}
        </div>

        {update.assetName && update.assetSize != null && (
          <div className="text-[11px] text-zinc-400 font-mono">
            {t("update.installerSize", {
              name: update.assetName,
              size: formatBytes(update.assetSize),
            })}
          </div>
        )}

        <div className="space-y-2">
          <div className="text-xs font-semibold text-zinc-200">{t("update.changelog")}</div>
          <div className="max-h-64 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900/40 p-3.5">
            <ChangelogView markdown={update.changelog} />
          </div>
        </div>

        {(isDownloading || progress?.stage === "downloaded" || progress?.stage === "ready") && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-zinc-300">
              <span className="flex items-center gap-2">
                {(progress?.stage === "downloading" || progress?.stage === "installing") && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                )}
                {progress?.stage === "installing"
                  ? t("update.installing")
                  : progress?.stage === "ready" || progress?.stage === "downloaded"
                    ? t("update.readyToInstall")
                    : t("update.downloading")}
              </span>
              {progress && progress.totalBytes > 0 && (
                <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                  {pct}% · {formatBytes(progress.downloadedBytes)} / {formatBytes(progress.totalBytes)}
                </span>
              )}
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-400 transition-all duration-150"
                style={{ width: `${progress?.stage === "installing" ? 100 : pct}%` }}
              />
            </div>
          </div>
        )}

        {doneMsg && !isDownloading && (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-400">
            {doneMsg}
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
            {error}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-zinc-800/80">
          <div className="flex items-center gap-3">
            {!isReinstall && (
              <button
                type="button"
                disabled={isDownloading}
                onClick={() => onSkipVersion(update.tagName)}
                className="text-[11px] text-zinc-500 hover:text-zinc-300 cursor-pointer disabled:opacity-40"
              >
                {t("update.skipVersion")}
              </button>
            )}
            <button
              type="button"
              onClick={() => void bridge.openExternalUrl(update.releaseUrl)}
              className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200 cursor-pointer"
            >
              <ExternalLink className="h-3 w-3" /> {t("update.viewOnGithub")}
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isDownloading}
              onClick={onClose}
              className="rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer disabled:opacity-40"
            >
              {isReinstall ? t("common.cancel") : t("update.later")}
            </button>
            <button
              type="button"
              disabled={isDownloading}
              onClick={() => void handleInstall()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer disabled:opacity-50"
            >
              {isDownloading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              {update.assetUrl && isTauri()
                ? isReinstall
                  ? t("update.reinstallNow")
                  : t("update.downloadAndInstall")
                : t("update.downloadOnly")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
