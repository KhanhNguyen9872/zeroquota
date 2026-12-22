import React from "react";
import { AlertTriangle, Bug, Copy, FolderOpen, RotateCw } from "lucide-react";
import logoImg from "../assets/logo.png";
import { bridge, isTauri } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import {
  captureAppError,
  openGitHubIssue,
  type CapturedError,
} from "../lib/errorReporter";
import { getCurrentLang, translateKey } from "../lib/i18n";

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
  stack: string;
  report: CapturedError | null;
  copied: boolean;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = {
      hasError: false,
      message: "",
      stack: "",
      report: null,
      copied: false,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      message: error?.message || String(error),
      stack: error?.stack || "",
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    void captureAppError(
      error,
      info.componentStack || undefined,
      "react:render"
    ).then((report) => {
      this.setState({ report });
    });
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const { report, message, stack, copied } = this.state;
    const lang = getCurrentLang();
    const tr = (k: Parameters<typeof translateKey>[1], vars?: Record<string, string | number>) =>
      translateKey(lang, k, vars);

    return (
      <div className="flex min-h-dvh w-full items-center justify-center overflow-y-auto bg-zinc-950 p-4 sm:p-6 text-zinc-100">
        <div className="w-full max-w-xl rounded-2xl border border-rose-500/35 bg-zinc-900/95 p-4 sm:p-6 shadow-2xl space-y-4">
          <div className="flex items-center gap-2.5 pb-2 border-b border-zinc-800/80">
            <img src={logoImg} alt="ZeroQuota" className="h-7 w-7 rounded-lg object-cover" />
            <span className="text-sm font-semibold text-zinc-100">ZeroQuota</span>
          </div>
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-500/15 text-rose-400">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <h1 className="text-base font-semibold text-zinc-100">
                {tr("error.boundaryTitle")}
              </h1>
              <p className="mt-1 text-xs text-zinc-400 break-words">
                {message || tr("error.unknownRender")}
              </p>
              {report?.timestamp && (
                <p className="mt-1 text-[11px] text-zinc-500">
                  {tr("error.capturedAt", {
                    time: new Date(report.timestamp).toLocaleString(lang === "vi" ? "vi-VN" : "en-GB"),
                  })}
                </p>
              )}
            </div>
          </div>

          {(stack || report?.logPath) && (
            <details className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 text-[11px] text-zinc-400">
              <summary className="cursor-pointer font-medium text-zinc-300">
                {tr("error.techDetails")}
              </summary>
              {report?.logPath && (
                <div className="mt-2 text-zinc-500 break-all">
                  {tr("error.logFile")} <span className="text-zinc-300">{report.logPath}</span>
                </div>
              )}
              {stack && (
                <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px] text-rose-300/90">
                  {stack}
                </pre>
              )}
            </details>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              onClick={() => {
                if (report) void openGitHubIssue(report);
              }}
              disabled={!report}
              className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
            >
              <Bug className="h-3.5 w-3.5" /> {tr("error.reportIssue")}
            </button>
            <button
              onClick={async () => {
                if (!report) return;
                const ok = await copyTextToClipboard(report.markdownReport);
                if (ok) {
                  this.setState({ copied: true });
                  setTimeout(() => this.setState({ copied: false }), 2000);
                }
              }}
              disabled={!report}
              className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50 cursor-pointer"
            >
              <Copy className="h-3.5 w-3.5" /> {copied ? tr("common.copied") : tr("error.copyReport")}
            </button>
            {isTauri() && (
              <button
                onClick={() => void bridge.revealLogFile(report?.logPath)}
                className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-700 cursor-pointer"
              >
                <FolderOpen className="h-3.5 w-3.5" /> {tr("error.openLogFile")}
              </button>
            )}
            <button
              onClick={() => window.location.reload()}
              className="ml-auto flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              <RotateCw className="h-3.5 w-3.5" /> {tr("error.reloadApp")}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
