import { useEffect, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  ChevronRight,
  ClipboardPaste,
  CloudUpload,
  Copy,
  Download,
  FileJson,
  Globe,
  HardDrive,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  Users,
  X,
} from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { formatBytes, resolveQuotaBar } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type {
  AccountHealthStatus,
  AccountRecord,
  LiveActivity,
  QuotaDetails,
} from "../lib/types";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { InlineErrorAlert } from "../components/ErrorBanner";

interface AccountsPageProps {
  accounts: AccountRecord[];
  syncing?: boolean;
  liveActivity?: LiveActivity;
  quotaDetailsByAccount?: Record<string, QuotaDetails>;
  onQuotaDetailsLoaded?: (email: string, details: QuotaDetails) => void;
  onOpenQuotaDetails?: (email: string) => void;
  onAccountSwitched?: (email: string) => void;
  onChanged: () => void;
  onSyncAccount?: (email: string) => void;
}

type AddMode = "oauth" | "file" | "paste";

interface OAuthFlowState {
  stage: "opening" | "waiting_window" | "connecting" | "linking";
  email?: string;
  webOnly?: boolean;
  detail?: string;
}

export function AccountsPage({
  accounts,
  syncing = false,
  liveActivity,
  quotaDetailsByAccount = {},
  onQuotaDetailsLoaded,
  onOpenQuotaDetails,
  onAccountSwitched,
  onChanged,
  onSyncAccount,
}: AccountsPageProps) {
  const { t } = useI18n();
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [pendingRemoveEmail, setPendingRemoveEmail] = useState<string | null>(null);
  const [healthMap, setHealthMap] = useState<Record<string, AccountHealthStatus>>({});
  const [localQuotaDetails, setLocalQuotaDetails] = useState<Record<string, QuotaDetails>>({});
  const fetchedQuotaRef = useRef<Set<string>>(new Set());
  const [checkingEmail, setCheckingEmail] = useState<string | null>(null);
  const [checkingAll, setCheckingAll] = useState<{ done: number; total: number } | null>(null);
  const [switchingEmail, setSwitchingEmail] = useState<string | null>(null);
  const [oauthState, setOauthState] = useState<OAuthFlowState | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<{
    targetEmail: string;
    activeEmail: string;
    activeTasks: string[];
    afterSwitch?: () => void;
  } | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);

  // Load real per-account Google One multi-service breakdown (Drive/Gmail/Photos) for every card
  // and prune removed accounts so re-adding an account always refetches fresh details.
  useEffect(() => {
    const present = new Set(accounts.map((a) => a.email.toLowerCase()));
    for (const k of Array.from(fetchedQuotaRef.current)) {
      if (!present.has(k)) fetchedQuotaRef.current.delete(k);
    }
    setLocalQuotaDetails((prev) => {
      let changed = false;
      const next: Record<string, QuotaDetails> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (present.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
    let cancelled = false;
    for (const a of accounts) {
      const key = a.email.toLowerCase();
      if (quotaDetailsByAccount[key] || localQuotaDetails[key] || fetchedQuotaRef.current.has(key)) {
        continue;
      }
      fetchedQuotaRef.current.add(key);
      bridge
        .getQuotaDetails(false, a.email)
        .then((d) => {
          if (cancelled) return;
          if (d.accountEmail && d.accountEmail.toLowerCase() !== key) return;
          setLocalQuotaDetails((prev) => ({ ...prev, [key]: d }));
          onQuotaDetailsLoaded?.(a.email, d);
        })
        .catch(() => {
          fetchedQuotaRef.current.delete(key);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [accounts, quotaDetailsByAccount, localQuotaDetails, onQuotaDetailsLoaded]);

  const performSwitchAccount = async (targetEmail: string, afterSwitch?: () => void) => {
    setSwitchingEmail(targetEmail);
    try {
      await bridge.setActiveAccount(targetEmail);
      if (onAccountSwitched) {
        onAccountSwitched(targetEmail);
      } else {
        onChanged();
      }
      afterSwitch?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setSwitchingEmail(null);
    }
  };

  const requestSwitchAccount = async (targetEmail: string, afterSwitch?: () => void) => {
    const active = accounts.find((a) => a.isActive);
    if (!active || active.email.toLowerCase() === targetEmail.toLowerCase()) {
      afterSwitch?.();
      return;
    }
    const tasks: string[] = [];
    if (syncing || liveActivity?.librarySyncing) {
      tasks.push(t("accounts.taskSync"));
    }
    const q = liveActivity?.uploadQueue;
    if (
      q &&
      (q.status === "running" ||
        q.status === "waiting_network" ||
        q.items.some((i) => i.status === "uploading"))
    ) {
      tasks.push(t("accounts.taskUpload"));
    } else if (!liveActivity) {
      try {
        const fetchedQ = await bridge.getUploadQueue();
        if (
          fetchedQ.status === "running" ||
          fetchedQ.status === "waiting_network" ||
          fetchedQ.items.some((i) => i.status === "uploading")
        ) {
          tasks.push(t("accounts.taskUpload"));
        }
      } catch {
        // ignore transient check failure
      }
    }
    if (
      liveActivity?.activeReclaim &&
      (liveActivity.activeReclaim.status === "running" ||
        liveActivity.activeReclaim.status === "reuploading")
    ) {
      tasks.push(t("accounts.taskReclaim"));
    } else if (!liveActivity) {
      try {
        const jobs = await bridge.listReclaimJobs();
        if (jobs.some((j) => j.status === "running" || j.status === "reuploading")) {
          tasks.push(t("accounts.taskReclaim"));
        }
      } catch {
        // ignore transient check failure
      }
    }
    if (tasks.length > 0) {
      setPendingSwitch({
        targetEmail,
        activeEmail: active.email,
        activeTasks: tasks,
        afterSwitch,
      });
      return;
    }
    await performSwitchAccount(targetEmail, afterSwitch);
  };

  // Add Account modal
  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState<AddMode>("oauth");
  const [oauthToken, setOauthToken] = useState("");
  const [webCookies, setWebCookies] = useState("");
  const [pasteJson, setPasteJson] = useState("");
  const [busy, setBusy] = useState(false);
  const webFileInputRef = useRef<HTMLInputElement>(null);

  // Export Account modal
  const [exportOpen, setExportOpen] = useState(false);
  const [exportEmail, setExportEmail] = useState<string | undefined>(undefined);
  const [exportJson, setExportJson] = useState("");
  const [exportLoading, setExportLoading] = useState(false);
  const [savingExport, setSavingExport] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!addOpen && !exportOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        if (exportOpen) setExportOpen(false);
        else if (addOpen) setAddOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [addOpen, exportOpen, busy]);

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "auth:progress") {
          const data = payload as {
            message?: string;
            stage?: string;
            email?: string;
            webOnly?: boolean;
          };
          if (data?.stage === "window_opened") {
            setOauthState({
              stage: "waiting_window",
              email: data.email || undefined,
              webOnly: Boolean(data.webOnly),
            });
            setError("");
          } else if (data?.stage === "window_closed") {
            setOauthState((prev) =>
              prev && (prev.stage === "opening" || prev.stage === "waiting_window")
                ? null
                : prev
            );
          } else if (data?.stage === "mobile_connecting") {
            setOauthState({
              stage: "connecting",
              email: data.email || undefined,
              detail: t("accounts.authConnecting"),
            });
            setMsg("");
            setError("");
          } else if (data?.stage === "mobile_connected") {
            setOauthState({
              stage: "linking",
              email: data.email || undefined,
              detail: t("accounts.authConnectedLinking", { email: data.email || "" }),
            });
            setMsg("");
            setError("");
          } else if (data?.stage === "mobile_error") {
            setOauthState(null);
            const raw = data.message || "";
            setError(
              raw.toLowerCase().includes("no email")
                ? t("accounts.authNoEmail")
                : raw || t("accounts.msgSignInFailed")
            );
            setMsg("");
          } else if (data?.message) {
            setMsg(data.message);
            setError("");
          }
          onChanged();
        } else if (kind === "auth:complete" || kind === "auth:reverified") {
          const data = payload as { email?: string; health?: AccountHealthStatus | null };
          setOauthState(null);
          setMsg(
            data?.email
              ? t("accounts.msgSignedIn", { email: data.email })
              : t("accounts.msgConnected")
          );
          setError("");
          setAddOpen(false);
          onChanged();
          if (data?.email) {
            if (data.health) {
              setHealthMap((prev) => ({ ...prev, [data.email!]: data.health! }));
            } else {
              void checkHealth(data.email);
            }
          }
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else cleanup = fn;
      });
    return () => {
      disposed = true;
      if (cleanup) cleanup();
    };
  }, [onChanged, t]);

  const openSignIn = async (webOnly = false, emailHint?: string) => {
    setError("");
    setMsg("");
    setOauthState({
      stage: "opening",
      email: emailHint,
      webOnly,
    });
    try {
      await bridge.openMobileLogin(webOnly, emailHint);
      setOauthState((prev) =>
        prev && prev.stage === "opening"
          ? { stage: "waiting_window", email: emailHint, webOnly }
          : prev
      );
      if (!webOnly) setAddOpen(false);
    } catch (e) {
      setOauthState(null);
      setError(String(e));
    }
  };

  const checkHealth = async (email: string) => {
    setCheckingEmail(email);
    setError("");
    try {
      const status = await bridge.checkAccountHealth(email);
      setHealthMap((prev) => ({ ...prev, [email]: status }));
    } catch (e) {
      setError(String(e));
    } finally {
      setCheckingEmail(null);
    }
  };

  const checkAllHealth = async () => {
    if (accounts.length === 0 || checkingAll !== null) return;
    setError("");
    setCheckingAll({ done: 0, total: accounts.length });
    for (let i = 0; i < accounts.length; i++) {
      const email = accounts[i].email;
      setCheckingEmail(email);
      try {
        const status = await bridge.checkAccountHealth(email);
        setHealthMap((prev) => ({ ...prev, [email]: status }));
      } catch {
        // continue checking remaining accounts
      }
      setCheckingAll({ done: i + 1, total: accounts.length });
    }
    setCheckingEmail(null);
    setCheckingAll(null);
  };

  const healthLabelKey = (status: string) => {
    switch (status) {
      case "ok":
        return "accounts.health.ok" as const;
      case "rapt_required":
        return "accounts.health.rapt_required" as const;
      case "account_locked":
        return "accounts.health.account_locked" as const;
      case "account_disabled":
        return "accounts.health.account_disabled" as const;
      case "account_blocked":
        return "accounts.health.account_blocked" as const;
      case "service_unavailable":
        return "accounts.health.service_unavailable" as const;
      case "missing_auth":
        return "accounts.health.missing_auth" as const;
      case "offline":
        return "accounts.health.offline" as const;
      default:
        return "accounts.health.session_expired" as const;
    }
  };

  const addManual = async () => {
    setBusy(true);
    setError("");
    setMsg("");
    try {
      const res = await bridge.addAccountManual(
        oauthToken || undefined,
        webCookies || undefined
      );
      setMsg(t("accounts.msgSignedIn", { email: res.email }));
      setOauthToken("");
      setWebCookies("");
      setAddOpen(false);
      onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const finishImportReport = (rep: { imported: string[]; failed: string[] }) => {
    if (rep.imported.length > 0) {
      setMsg(
        t("accounts.msgImported", {
          count: rep.imported.length,
          list: rep.imported.join(", "),
        })
      );
      setError(
        rep.failed.length > 0
          ? t("accounts.failedPrefix", { list: rep.failed.join(" | ") })
          : ""
      );
      setPasteJson("");
      setAddOpen(false);
      onChanged();
    } else {
      setError(rep.failed.join(" | ") || t("accounts.msgNoImported"));
    }
  };

  const handleImportFile = async () => {
    setError("");
    if (isTauri()) {
      const files = await bridge.pickFiles(false, [
        { name: t("accounts.filterJsonAccount"), extensions: ["json"] },
      ]);
      if (!files[0]) return;
      setBusy(true);
      try {
        const rep = await bridge.importAccountsFromFile(files[0]);
        finishImportReport(rep);
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    } else {
      webFileInputRef.current?.click();
    }
  };

  const handleWebFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      const text = await file.text();
      const rep = await bridge.importAccountsJson(text);
      finishImportReport(rep);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
      e.target.value = "";
    }
  };

  const handleImportPaste = async () => {
    if (!pasteJson.trim()) return;
    setBusy(true);
    setError("");
    try {
      const rep = await bridge.importAccountsJson(pasteJson.trim());
      finishImportReport(rep);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const openExportModal = async (email?: string) => {
    setExportEmail(email);
    setExportJson("");
    setCopied(false);
    setExportOpen(true);
    setExportLoading(true);
    setError("");
    try {
      const jsonText = await bridge.exportAccountsJson(email);
      setExportJson(jsonText);
    } catch (e) {
      setError(String(e));
      setExportOpen(false);
    } finally {
      setExportLoading(false);
    }
  };

  const handleCopyExport = async () => {
    if (!exportJson) return;
    const ok = await copyTextToClipboard(exportJson);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleSaveExportFile = async () => {
    const safeName = exportEmail
      ? `zeroquota-${exportEmail.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`
      : "zeroquota-accounts.json";
    if (isTauri()) {
      const path = await bridge.saveFile(safeName, [
        { name: t("accounts.filterJson"), extensions: ["json"] },
      ]);
      if (!path) return;
      setSavingExport(true);
      try {
        const count = await bridge.exportAccountsToFile(path, exportEmail);
        setMsg(t("accounts.msgExported", { count, path }));
        setExportOpen(false);
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingExport(false);
      }
    } else {
      const blob = new Blob([exportJson], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = safeName;
      a.click();
      URL.revokeObjectURL(url);
      setMsg(t("accounts.msgDownloaded", { name: safeName }));
      setExportOpen(false);
    }
  };

  const oauthBannerTitle =
    oauthState?.stage === "opening"
      ? t("accounts.openingPopup")
      : oauthState?.stage === "waiting_window"
      ? t("accounts.oauthWaitingTitle")
      : oauthState?.detail || t("accounts.oauthVerifyingTitle");

  return (
    <div className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 sm:pb-8 space-y-4 sm:space-y-5">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-5">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
            <Users className="h-4 w-4 sm:h-5 sm:w-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
                {t("accounts.title")}
              </h2>
              {accounts.length > 0 && (
                <span className="rounded-md border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300 tabular-nums shrink-0">
                  {accounts.length}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-zinc-400">{t("accounts.subtitle")}</p>
          </div>
        </div>
        <div className="flex w-full sm:w-auto min-w-0 flex-wrap items-center gap-2">
          {accounts.length > 0 && (
            <>
              <button
                type="button"
                disabled={checkingAll !== null || checkingEmail !== null}
                onClick={() => void checkAllHealth()}
                className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer zq-press"
              >
                {checkingAll ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />
                )}
                {checkingAll
                  ? t("accounts.checkingAllHealth", {
                      done: checkingAll.done,
                      total: checkingAll.total,
                    })
                  : t("accounts.checkAllHealth")}
              </button>
              <button
                type="button"
                onClick={() => void openExportModal(undefined)}
                className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
              >
                <Download className="h-3.5 w-3.5" />
                {t("accounts.exportAll")}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              setAddMode(isTauri() ? "oauth" : "file");
              setError("");
              setAddOpen(true);
            }}
            className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer zq-press"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("accounts.addAccount")}
          </button>
        </div>
      </div>

      {/* Live Animated OAuth / Verification Banner */}
      {oauthState && (
        <div className="relative overflow-hidden rounded-2xl border border-sky-500/40 bg-sky-500/10 p-4 zq-animate-toast">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-500/20 text-sky-300">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-sky-400 animate-ping" />
              </div>
              <div className="min-w-0">
                <div className="text-xs sm:text-sm font-semibold text-sky-100">
                  {oauthBannerTitle}
                </div>
                <p className="mt-0.5 text-[11px] text-sky-200/80">
                  {oauthState.email
                    ? `${oauthState.email} — ${t("accounts.oauthWaitingDesc")}`
                    : t("accounts.oauthWaitingDesc")}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setOauthState(null)}
              title={t("common.close")}
              className="rounded-lg p-1 text-sky-300/70 hover:bg-sky-500/20 hover:text-sky-100 cursor-pointer shrink-0"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="mt-3 h-1 w-full overflow-hidden rounded-full bg-sky-950/80">
            <div className="h-full w-2/5 rounded-full bg-sky-400 animate-pulse" />
          </div>
        </div>
      )}

      {/* Live Animated JSON Checking Banner (visible if modal closed or inline) */}
      {busy && !addOpen && (
        <div className="flex items-center gap-3 rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-4 zq-animate-toast">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-emerald-400" />
          <div className="min-w-0">
            <div className="text-xs font-semibold text-emerald-100">
              {t("accounts.checkingJsonTitle")}
            </div>
            <div className="text-[11px] text-emerald-200/75">
              {t("accounts.checkingJsonDesc")}
            </div>
          </div>
        </div>
      )}

      {msg && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200 zq-animate-toast">
          <span className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span className="break-words">{msg}</span>
          </span>
          <button
            type="button"
            onClick={() => setMsg("")}
            className="rounded p-0.5 text-emerald-300/70 hover:text-emerald-100 cursor-pointer shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {error && (
        <InlineErrorAlert
          message={error}
          source="page:accounts"
          onDismiss={() => setError("")}
        />
      )}

      {/* Account Cards */}
      {accounts.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-800 bg-zinc-950/60 px-6 py-12 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
            <Users className="h-6 w-6" />
          </div>
          <h3 className="mt-3 text-sm font-semibold text-zinc-100">
            {t("accounts.emptyTitle")}
          </h3>
          <p className="mt-1 max-w-md text-xs leading-relaxed text-zinc-400">
            {t("accounts.emptyDesc")}
          </p>
          <button
            type="button"
            onClick={() => {
              setAddMode(isTauri() ? "oauth" : "file");
              setError("");
              setAddOpen(true);
            }}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer zq-press"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("accounts.addAccount")}
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5">
          {accounts.map((a) => {
            const emailKey = a.email.toLowerCase();
            const qDetails = quotaDetailsByAccount[emailKey] || localQuotaDetails[emailKey] || null;
            const quotaBar = resolveQuotaBar(
              {
                totalUsed: a.totalUsed,
                totalAvailable: a.totalAvailable,
                usedByGphotos: a.usedByGphotos || 0,
              },
              qDetails
            );
            const totalBytes = quotaBar.totalBytes;
            const usedBytes = quotaBar.usedBytes;
            const pct = totalBytes > 0 ? Math.min(100, (usedBytes / totalBytes) * 100) : 0;
            const hasBreakdown = quotaBar.totalBytes > 0 && quotaBar.segments.length > 0;
            const fallbackOtherBytes = Math.max(0, a.totalUsed - (a.usedByGphotos || 0));
            const breakdownTooltip = hasBreakdown
              ? quotaBar.segments.map((s) => `${s.name}: ${s.label}`).join(" · ")
              : t("topbar.quotaTooltip");
            const health = healthMap[a.email];
            const isOauthForThis =
              oauthState !== null &&
              oauthState.email?.toLowerCase() === emailKey;
            const initial = (a.email.trim()[0] || "G").toUpperCase();

            return (
              <div
                key={a.email}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const items = [];
                  if (!a.isActive) {
                    items.push({
                      id: "activate",
                      label: t("accounts.setActive"),
                      icon: <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />,
                      onSelect: () => {
                        void requestSwitchAccount(a.email);
                      },
                    });
                  }
                  items.push(
                    {
                      id: "sync",
                      label: t("topbar.syncLibrary"),
                      icon: <RefreshCw className="h-3.5 w-3.5" />,
                      onSelect: () => {
                        if (onSyncAccount) onSyncAccount(a.email);
                        else void bridge.syncLibrary().then(() => onChanged());
                      },
                    },
                    {
                      id: "relink",
                      label: t("accounts.relinkWeb"),
                      icon: <Globe className="h-3.5 w-3.5" />,
                      onSelect: () => {
                        void requestSwitchAccount(a.email, () =>
                          openSignIn(true, a.email)
                        );
                      },
                    },
                    {
                      id: "re-oauth",
                      label: t("accounts.reOauth"),
                      icon: <KeyRound className="h-3.5 w-3.5 text-amber-400" />,
                      onSelect: () => {
                        void requestSwitchAccount(a.email, () =>
                          openSignIn(false, a.email)
                        );
                      },
                    },
                    {
                      id: "check-health",
                      label: t("accounts.checkHealth"),
                      icon: <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />,
                      onSelect: () => void checkHealth(a.email),
                    },
                    {
                      id: "export",
                      label: t("accounts.exportJsonMenu"),
                      icon: <Download className="h-3.5 w-3.5" />,
                      onSelect: () => void openExportModal(a.email),
                    },
                    {
                      id: "copy-email",
                      label: t("accounts.copyEmail"),
                      icon: <Copy className="h-3.5 w-3.5" />,
                      onSelect: () => {
                        void copyTextToClipboard(a.email);
                        setMsg(t("accounts.copiedEmail"));
                      },
                    },
                    { id: "sep-rm", separator: true },
                    {
                      id: "remove",
                      label: t("accounts.removeAccount"),
                      icon: <Trash2 className="h-3.5 w-3.5" />,
                      danger: true,
                      onSelect: () => setPendingRemoveEmail(a.email),
                    }
                  );
                  setMenu({ x: e.clientX, y: e.clientY, header: a.email, items });
                }}
                className={`flex flex-col justify-between gap-4 rounded-2xl border p-4 sm:p-5 transition ${
                  a.isActive
                    ? "border-emerald-500/45 bg-emerald-500/[0.06]"
                    : "border-zinc-800 bg-zinc-950 hover:border-zinc-700"
                }`}
              >
                {/* Top: Identity + Badges */}
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0">
                    <div
                      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-sm font-bold ${
                        a.isActive
                          ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40"
                          : "bg-zinc-900 text-zinc-300 ring-1 ring-zinc-800"
                      }`}
                    >
                      {initial}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="text-sm font-semibold text-zinc-100 truncate min-w-0"
                          title={a.email}
                        >
                          {a.email}
                        </span>
                        <button
                          type="button"
                          title={t("accounts.copyEmail")}
                          onClick={() => {
                            void copyTextToClipboard(a.email);
                            setMsg(t("accounts.copiedEmail"));
                          }}
                          className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer shrink-0"
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        {a.isActive && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                            <CheckCircle2 className="h-3 w-3" />{" "}
                            {t("accounts.activeBadge")}
                          </span>
                        )}
                        {health && (
                          <span
                            title={health.message}
                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              health.status === "ok"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : [
                                    "account_locked",
                                    "account_disabled",
                                    "account_blocked",
                                  ].includes(health.status)
                                ? "bg-rose-500/20 text-rose-300"
                                : "bg-amber-500/20 text-amber-300"
                            }`}
                          >
                            {health.status === "ok" ? (
                              <ShieldCheck className="h-3 w-3" />
                            ) : (
                              <ShieldAlert className="h-3 w-3" />
                            )}
                            {t(healthLabelKey(health.status))}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPendingRemoveEmail(a.email)}
                    className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer shrink-0"
                    title={t("accounts.removeAccount")}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>

                {/* Middle: Clickable Multi-Color Storage Meter (opens QuotaModal) & Auth Capability Pills */}
                <div className="space-y-2.5">
                  <button
                    type="button"
                    onClick={() => onOpenQuotaDetails?.(a.email)}
                    title={breakdownTooltip}
                    className="group w-full text-left rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3 space-y-2 transition-colors hover:border-emerald-500/40 hover:bg-zinc-900/80 cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="inline-flex items-center gap-1.5 font-medium text-zinc-400 group-hover:text-zinc-200 transition-colors">
                        <HardDrive className="h-3.5 w-3.5 text-zinc-500 group-hover:text-emerald-400 transition-colors" />
                        {t("accounts.storageUsedLabel")}
                      </span>
                      <span className="inline-flex items-center gap-1 font-medium text-zinc-200 tabular-nums">
                        {totalBytes > 0
                          ? `${formatBytes(usedBytes)} / ${formatBytes(totalBytes)} (${Math.round(pct)}%)`
                          : t("accounts.noStorageInfo")}
                        <ChevronRight className="h-3.5 w-3.5 text-zinc-500 transition-transform group-hover:translate-x-0.5 group-hover:text-emerald-400" />
                      </span>
                    </div>

                    {hasBreakdown ? (
                      <div className="flex h-2 w-full overflow-hidden rounded-full bg-zinc-800/90">
                        {quotaBar.segments.map((s) => {
                          const w = (s.bytes / quotaBar.totalBytes) * 100;
                          if (w <= 0) return null;
                          return (
                            <div
                              key={s.code}
                              className="h-full transition-all duration-500 ease-out"
                              style={{
                                width: `${Math.max(w, 1.2)}%`,
                                backgroundColor: s.colorHex,
                              }}
                              title={`${s.name}: ${s.label}`}
                            />
                          );
                        })}
                      </div>
                    ) : totalBytes > 0 ? (
                      <div className="flex h-2 w-full overflow-hidden rounded-full bg-zinc-800/90">
                        {fallbackOtherBytes > 0 && (
                          <div
                            className="h-full transition-all duration-500 ease-out"
                            style={{
                              width: `${Math.max((fallbackOtherBytes / totalBytes) * 100, 1.2)}%`,
                              backgroundColor: "#4285F4",
                            }}
                            title={`${t("accounts.storageOtherLabel")}: ${formatBytes(fallbackOtherBytes)}`}
                          />
                        )}
                        {(a.usedByGphotos || 0) > 0 && (
                          <div
                            className="h-full transition-all duration-500 ease-out"
                            style={{
                              width: `${Math.max(((a.usedByGphotos || 0) / totalBytes) * 100, 1.2)}%`,
                              backgroundColor: "#FBBC04",
                            }}
                            title={`${t("accounts.storagePhotosLabel")}: ${formatBytes(a.usedByGphotos || 0)}`}
                          />
                        )}
                      </div>
                    ) : (
                      <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800/90" />
                    )}

                    {/* Service Color Legend */}
                    {hasBreakdown ? (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-zinc-400">
                        {quotaBar.segments
                          .filter((s) => s.bytes > 0)
                          .map((s) => (
                            <span key={s.code} className="inline-flex items-center gap-1">
                              <span
                                className="h-2 w-2 rounded-full shrink-0"
                                style={{ backgroundColor: s.colorHex }}
                              />
                              <span>{s.name}:</span>
                              <span className="font-medium text-zinc-300 tabular-nums">
                                {s.label}
                              </span>
                            </span>
                          ))}
                      </div>
                    ) : totalBytes > 0 && usedBytes > 0 ? (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-zinc-400">
                        {fallbackOtherBytes > 0 && (
                          <span className="inline-flex items-center gap-1">
                            <span
                              className="h-2 w-2 rounded-full shrink-0"
                              style={{ backgroundColor: "#4285F4" }}
                            />
                            <span>{t("accounts.storageOtherLabel")}:</span>
                            <span className="font-medium text-zinc-300 tabular-nums">
                              {formatBytes(fallbackOtherBytes)}
                            </span>
                          </span>
                        )}
                        {(a.usedByGphotos || 0) > 0 && (
                          <span className="inline-flex items-center gap-1">
                            <span
                              className="h-2 w-2 rounded-full shrink-0"
                              style={{ backgroundColor: "#FBBC04" }}
                            />
                            <span>{t("accounts.storagePhotosLabel")}:</span>
                            <span className="font-medium text-zinc-300 tabular-nums">
                              {formatBytes(a.usedByGphotos || 0)}
                            </span>
                          </span>
                        )}
                      </div>
                    ) : null}
                  </button>

                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 ${
                        a.hasMobileAuth
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                          : "border-zinc-800 bg-zinc-900 text-zinc-400"
                      }`}
                    >
                      <CloudUpload className="h-3 w-3 shrink-0" />
                      {t("accounts.uploadsLabel")}{" "}
                      <strong>
                        {a.hasMobileAuth ? t("accounts.ready") : t("accounts.notLinked")}
                      </strong>
                    </span>
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 ${
                        a.hasWebSession
                          ? "border-sky-500/30 bg-sky-500/10 text-sky-300"
                          : "border-zinc-800 bg-zinc-900 text-zinc-400"
                      }`}
                    >
                      <Globe className="h-3 w-3 shrink-0" />
                      {t("accounts.libraryLabel")}{" "}
                      <strong>
                        {a.hasWebSession ? t("accounts.ready") : t("accounts.notLinked")}
                      </strong>
                    </span>
                  </div>
                </div>

                {/* Bottom: Clean Action Bar */}
                <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800/80 pt-3 text-xs">
                  {!a.isActive && (
                    <button
                      type="button"
                      disabled={switchingEmail !== null}
                      onClick={() => void requestSwitchAccount(a.email)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                    >
                      {switchingEmail === a.email ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="h-3.5 w-3.5" />
                      )}
                      {t("accounts.use")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void checkHealth(a.email)}
                    disabled={checkingEmail === a.email || checkingAll !== null}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer zq-press"
                  >
                    {checkingEmail === a.email ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />
                    )}
                    {checkingEmail === a.email
                      ? t("accounts.checkingHealth")
                      : t("accounts.checkHealth")}
                  </button>
                  {isTauri() && (
                    <button
                      type="button"
                      disabled={isOauthForThis}
                      onClick={() =>
                        void requestSwitchAccount(a.email, () =>
                          openSignIn(false, a.email)
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1.5 font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-60 cursor-pointer zq-press"
                    >
                      {isOauthForThis && !oauthState?.webOnly ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <KeyRound className="h-3.5 w-3.5" />
                      )}
                      {t("accounts.reOauth")}
                    </button>
                  )}
                  {!a.hasWebSession && isTauri() && (
                    <button
                      type="button"
                      disabled={isOauthForThis}
                      onClick={() =>
                        void requestSwitchAccount(a.email, () =>
                          openSignIn(true, a.email)
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1.5 font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-60 cursor-pointer zq-press"
                    >
                      {isOauthForThis && oauthState?.webOnly ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Globe className="h-3.5 w-3.5" />
                      )}
                      {t("accounts.linkLibrary")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void openExportModal(a.email)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
                  >
                    <Download className="h-3.5 w-3.5" /> {t("accounts.export")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Add Account Modal (3 options: OAuth / JSON File / Paste JSON) */}
      {addOpen && (
        <div
          className="zq-animate-fade fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => {
            if (!busy) setAddOpen(false);
          }}
        >
          <div
            className="zq-animate-scale w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-950 p-5 shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                <Plus className="h-4 w-4 text-emerald-400" />
                {t("accounts.addModalTitle")}
              </h3>
              <button
                type="button"
                disabled={busy}
                onClick={() => setAddOpen(false)}
                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {[
                { id: "oauth" as const, label: t("accounts.tabOauth"), icon: KeyRound },
                { id: "file" as const, label: t("accounts.tabFile"), icon: FileJson },
                {
                  id: "paste" as const,
                  label: t("accounts.tabPaste"),
                  icon: ClipboardPaste,
                },
              ].map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  disabled={busy}
                  onClick={() => setAddMode(id)}
                  className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition cursor-pointer disabled:opacity-50 ${
                    addMode === id
                      ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              ))}
            </div>

            {/* Inline animated checking banner when validating JSON or manual creds */}
            {busy && (
              <div className="flex items-start gap-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 zq-animate-toast">
                <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-emerald-400" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-emerald-100">
                    {t("accounts.checkingJsonTitle")}
                  </div>
                  <div className="mt-0.5 text-[11px] text-emerald-200/80">
                    {t("accounts.checkingJsonDesc")}
                  </div>
                </div>
              </div>
            )}

            {addMode === "oauth" && (
              <div className="space-y-4">
                <button
                  type="button"
                  onClick={() => void openSignIn(false)}
                  disabled={!isTauri() || oauthState?.stage === "opening"}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-3 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                >
                  {oauthState?.stage === "opening" ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <KeyRound className="h-4 w-4" />
                  )}
                  {oauthState?.stage === "opening"
                    ? t("accounts.openingPopup")
                    : isTauri()
                    ? t("accounts.signInGoogle")
                    : t("accounts.desktopOnly")}
                </button>

                <div className="space-y-2.5 border-t border-zinc-800 pt-3">
                  <div className="text-[11px] font-medium text-zinc-500">
                    {t("accounts.orManual")}
                  </div>
                  <input
                    value={oauthToken}
                    onChange={(e) => setOauthToken(e.target.value)}
                    disabled={busy}
                    placeholder={t("accounts.oauthPlaceholder")}
                    className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                  />
                  <textarea
                    value={webCookies}
                    onChange={(e) => setWebCookies(e.target.value)}
                    disabled={busy}
                    placeholder={t("accounts.cookiesPlaceholder")}
                    rows={2}
                    className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                  />
                  <button
                    type="button"
                    onClick={() => void addManual()}
                    disabled={busy || (!oauthToken.trim() && !webCookies.trim())}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 hover:opacity-90 disabled:opacity-50 cursor-pointer zq-press"
                  >
                    {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {busy ? t("accounts.connecting") : t("accounts.connectManual")}
                  </button>
                </div>
              </div>
            )}

            {addMode === "file" && (
              <div className="space-y-3 py-4 text-center">
                <FileJson className="mx-auto h-10 w-10 text-emerald-400" />
                <p className="text-xs text-zinc-400">{t("accounts.fileHint")}</p>
                <input
                  ref={webFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={handleWebFileSelected}
                />
                <button
                  type="button"
                  onClick={() => void handleImportFile()}
                  disabled={busy}
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Upload className="h-4 w-4" />
                  )}
                  {busy ? t("accounts.importing") : t("accounts.chooseJson")}
                </button>
              </div>
            )}

            {addMode === "paste" && (
              <div className="space-y-3">
                <textarea
                  value={pasteJson}
                  onChange={(e) => setPasteJson(e.target.value)}
                  disabled={busy}
                  placeholder='{"format":"zeroquota-accounts-v1","accounts":[...]}'
                  rows={8}
                  className="w-full rounded-xl border border-zinc-800 bg-zinc-900 p-3 font-mono text-[11px] text-zinc-200 placeholder-zinc-600 outline-none focus:border-emerald-500/50"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void handleImportPaste()}
                    disabled={busy || !pasteJson.trim()}
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                  >
                    {busy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Upload className="h-3.5 w-3.5" />
                    )}
                    {busy ? t("accounts.importing") : t("accounts.importJson")}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Export Account Modal */}
      {exportOpen && (
        <div
          className="zq-animate-fade fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setExportOpen(false)}
        >
          <div
            className="zq-animate-scale w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-950 p-5 shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                <Download className="h-4 w-4 text-emerald-400 shrink-0" />
                <span className="truncate">
                  {t("accounts.exportTitle", {
                    target: exportEmail ? exportEmail : t("accounts.allAccounts"),
                  })}
                </span>
              </h3>
              <button
                type="button"
                onClick={() => setExportOpen(false)}
                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-[11px] text-amber-200">
              {t("accounts.exportWarning")}
            </div>

            {exportLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-zinc-400">
                <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
                {t("accounts.exportLoading")}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => void handleCopyExport()}
                    className="flex items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-3 text-xs font-semibold text-zinc-100 hover:bg-zinc-800 cursor-pointer zq-press"
                  >
                    {copied ? (
                      <>
                        <Check className="h-4 w-4 text-emerald-400" />
                        <span className="text-emerald-300">{t("common.copied")}</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-4 w-4" />
                        {t("accounts.copyClipboard")}
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={savingExport}
                    onClick={() => void handleSaveExportFile()}
                    className="flex items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-3 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                  >
                    {savingExport ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Download className="h-4 w-4" />
                    )}
                    {t("accounts.exportJsonFile")}
                  </button>
                </div>

                <details className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3">
                  <summary className="cursor-pointer text-[11px] font-medium text-zinc-400 hover:text-zinc-200">
                    {t("accounts.previewJson")}
                  </summary>
                  <pre className="mt-2 max-h-48 overflow-auto font-mono text-[10px] text-zinc-400 whitespace-pre-wrap break-all">
                    {exportJson}
                  </pre>
                </details>
              </>
            )}
          </div>
        </div>
      )}

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />

      <ConfirmDialog
        open={pendingSwitch !== null}
        title={t("accounts.confirmSwitchTitle")}
        description={t("accounts.confirmSwitchDesc", {
          from: pendingSwitch?.activeEmail || "",
          to: pendingSwitch?.targetEmail || "",
          tasks: pendingSwitch?.activeTasks.join(", ") || "",
        })}
        confirmLabel={t("accounts.confirmSwitchBtn")}
        cancelLabel={t("common.no")}
        danger={false}
        onCancel={() => setPendingSwitch(null)}
        onConfirm={async () => {
          const req = pendingSwitch;
          setPendingSwitch(null);
          if (!req) return;
          await performSwitchAccount(req.targetEmail, req.afterSwitch);
        }}
      />

      <ConfirmDialog
        open={pendingRemoveEmail !== null}
        title={t("accounts.confirmRemoveTitle")}
        description={t("accounts.confirmRemoveDesc", {
          email: pendingRemoveEmail || "",
        })}
        confirmLabel={t("accounts.confirmRemoveBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setPendingRemoveEmail(null)}
        onConfirm={async () => {
          const email = pendingRemoveEmail;
          setPendingRemoveEmail(null);
          if (!email) return;
          await bridge.removeAccount(email);
          onChanged();
        }}
      />
    </div>
  );
}
