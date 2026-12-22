import { bridge, isTauri, WebUnauthorizedError } from "./bridge";
import { copyTextToClipboard } from "./clipboard";

export const GITHUB_REPO_URL = "https://github.com/KhanhNguyen9872/zeroquota";

export interface CapturedError {
  id: string;
  source: string;
  message: string;
  stack?: string;
  context?: string;
  timestamp: string;
  issueUrl: string;
  logPath?: string;
  markdownReport: string;
}

type ErrorListener = (err: CapturedError) => void;

const listeners = new Set<ErrorListener>();
let installed = false;
let lastSig = "";
let lastAt = 0;

export function getClientMeta(): string {
  const mode = isTauri() ? "Desktop (Tauri WebView)" : "WebUI Browser";
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "unknown";
  const lang = typeof navigator !== "undefined" ? navigator.language : "unknown";
  const vp =
    typeof window !== "undefined" ? `${window.innerWidth}x${window.innerHeight}` : "unknown";
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return `${mode} | ${vp} | ${lang} | ${tz} | UA: ${ua}`;
}

function buildEmptyCapturedError(message: string, source: string): CapturedError {
  return {
    id: "ignored-auth",
    source,
    message,
    timestamp: new Date().toISOString(),
    issueUrl: `${GITHUB_REPO_URL}/issues/new`,
    markdownReport: message,
  };
}

function buildFallbackReport(
  source: string,
  message: string,
  stack?: string,
  context?: string
): { issueUrl: string; markdownReport: string; timestamp: string } {
  const timestamp = new Date().toISOString();
  const title = `[Bug] ${message.split("\n")[0].slice(0, 75) || "Unexpected error"}`;
  const lines = [
    "### Summary",
    message,
    "",
    "### Environment",
    `- **Source**: \`${source}\``,
    `- **Timestamp (UTC)**: \`${timestamp}\``,
    `- **Client**: ${getClientMeta()}`,
  ];
  if (context) {
    lines.push("", "### Context", "```text", context.slice(0, 600), "```");
  }
  if (stack) {
    lines.push("", "### Stack Trace", "```text", stack.slice(0, 1200), "```");
  }
  lines.push("", "### Steps to Reproduce", "1. ", "2. ");
  const markdownReport = lines.join("\n");
  const base = `${GITHUB_REPO_URL}/issues/new?labels=bug&title=${encodeURIComponent(title)}&body=`;
  const maxBody = Math.max(200, 6000 - base.length);
  let body = markdownReport;
  while (encodeURIComponent(body).length > maxBody && body.length > 100) {
    body = body.slice(0, Math.floor(body.length * 0.75)) + "\n...(truncated)";
  }
  return {
    timestamp,
    markdownReport,
    issueUrl: `${base}${encodeURIComponent(body)}`,
  };
}

export function subscribeCapturedErrors(fn: ErrorListener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function normalizeError(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return { message: err.message || err.name || "Error", stack: err.stack };
  }
  if (typeof err === "string") {
    return { message: err };
  }
  try {
    return { message: JSON.stringify(err) };
  } catch {
    return { message: String(err) };
  }
}

export async function captureAppError(
  err: unknown,
  context?: string,
  source = "ui:runtime"
): Promise<CapturedError> {
  if (
    err instanceof WebUnauthorizedError ||
    (err instanceof Error && err.name === "WebUnauthorizedError")
  ) {
    return buildEmptyCapturedError(err.message || "unauthorized", source);
  }
  const { message, stack } = normalizeError(err);
  const sig = `${source}:${message}`;
  const now = Date.now();
  const isDuplicateBurst = sig === lastSig && now - lastAt < 3000;
  lastSig = sig;
  lastAt = now;

  const clientMeta = getClientMeta();
  let captured: CapturedError;
  try {
    const res = await bridge.reportClientError(source, message, stack, context, clientMeta);
    captured = {
      id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
      source,
      message,
      stack,
      context,
      timestamp: res.deviceInfo.timestampUtc,
      issueUrl: res.issueUrl,
      logPath: res.logPath,
      markdownReport: res.markdownReport,
    };
  } catch {
    const fallback = buildFallbackReport(source, message, stack, context);
    captured = {
      id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
      source,
      message,
      stack,
      context,
      timestamp: fallback.timestamp,
      issueUrl: fallback.issueUrl,
      markdownReport: fallback.markdownReport,
    };
  }

  if (!isDuplicateBurst) {
    listeners.forEach((fn) => fn(captured));
  }
  return captured;
}

export async function openGitHubIssue(report: CapturedError): Promise<void> {
  await copyTextToClipboard(report.markdownReport);
  await bridge.openExternalUrl(report.issueUrl);
}

/**
 * Logs an error to the backend error log silently (without popping the floating ErrorBanner
 * when the current page already renders an InlineErrorAlert).
 */
export async function logClientErrorSilent(
  err: unknown,
  context?: string,
  source = "ui:inline"
): Promise<CapturedError> {
  if (
    err instanceof WebUnauthorizedError ||
    (err instanceof Error && err.name === "WebUnauthorizedError")
  ) {
    return buildEmptyCapturedError(err.message || "unauthorized", source);
  }
  const { message, stack } = normalizeError(err);
  const now = Date.now();
  const clientMeta = getClientMeta();
  try {
    const res = await bridge.reportClientError(source, message, stack, context, clientMeta);
    return {
      id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
      source,
      message,
      stack,
      context,
      timestamp: res.deviceInfo.timestampUtc,
      issueUrl: res.issueUrl,
      logPath: res.logPath,
      markdownReport: res.markdownReport,
    };
  } catch {
    const fallback = buildFallbackReport(source, message, stack, context);
    return {
      id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
      source,
      message,
      stack,
      context,
      timestamp: fallback.timestamp,
      issueUrl: fallback.issueUrl,
      markdownReport: fallback.markdownReport,
    };
  }
}

export async function reportAndOpenGitHubIssue(
  err: unknown,
  context?: string,
  source = "ui:inline"
): Promise<CapturedError> {
  const report = await logClientErrorSilent(err, context, source);
  await openGitHubIssue(report);
  return report;
}

export function buildBlankBugReportUrl(): string {
  const meta = getClientMeta();
  const ts = new Date().toISOString();
  const body = [
    "### Describe the Bug",
    "",
    "",
    "### Environment",
    `- **Timestamp (UTC)**: \`${ts}\``,
    `- **Client**: ${meta}`,
    "",
    "### Steps to Reproduce",
    "1. ",
    "2. ",
  ].join("\n");
  return `${GITHUB_REPO_URL}/issues/new?labels=bug&title=${encodeURIComponent("[Bug] ")}&body=${encodeURIComponent(body)}`;
}

export function installGlobalErrorHandlers(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  window.addEventListener("error", (event) => {
    const msg = event.message || "Unhandled window error";
    // Ignore benign ResizeObserver loop notifications from Chromium/WebView2
    if (msg.includes("ResizeObserver loop")) return;
    const err = event.error || new Error(msg);
    const ctx = event.filename
      ? `${event.filename}:${event.lineno || 0}:${event.colno || 0}`
      : undefined;
    void captureAppError(err, ctx, "window:error");
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    if (
      reason instanceof WebUnauthorizedError ||
      (reason instanceof Error && reason.name === "WebUnauthorizedError")
    ) {
      return;
    }
    const msg = reason instanceof Error ? reason.message : String(reason || "");
    if (msg.includes("ResizeObserver loop")) return;
    void captureAppError(reason ?? "Unhandled promise rejection", undefined, "window:rejection");
  });
}
