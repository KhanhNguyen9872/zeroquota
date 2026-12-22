import { useEffect, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  Download,
  FileJson,
  Globe,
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
import { formatBytes } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { AccountHealthStatus, AccountRecord, LiveActivity } from "../lib/types";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { InlineErrorAlert } from "../components/ErrorBanner";

interface AccountsPageProps {
  accounts: AccountRecord[];
  syncing?: boolean;
  liveActivity?: LiveActivity;
  onChanged: () => void;
  onSyncAccount?: (email: string) => void;
}

type AddMode = "oauth" | "file" | "paste";

export function AccountsPage({
  accounts,
  syncing = false,
  liveActivity,
  onChanged,
  onSyncAccount,
}: AccountsPageProps) {
  const { t } = useI18n();
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [pendingRemoveEmail, setPendingRemoveEmail] = useState<string | null>(null);
  const [healthMap, setHealthMap] = useState<Record<string, AccountHealthStatus>>({});
  const [checkingEmail, setCheckingEmail] = useState<string | null>(null);
  const [switchingEmail, setSwitchingEmail] = useState<string | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<{
    targetEmail: string;
    activeEmail: string;
    activeTasks: string[];
    afterSwitch?: () => void;
  } | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);

  const performSwitchAccount = async (targetEmail: string, afterSwitch?: () => void) => {
    setSwitchingEmail(targetEmail);
    try {
      await bridge.setActiveAccount(targetEmail);
      onChanged();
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
      if (e.key === "Escape") {
        if (exportOpen) setExportOpen(false);
        else if (addOpen) setAddOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [addOpen, exportOpen]);

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "auth:progress") {
          const data = payload as { message?: string; stage?: string; email?: string };
          if (data?.stage === "mobile_connecting") {
            setMsg(t("accounts.authConnecting"));
            setError("");
          } else if (data?.stage === "mobile_connected") {
            setMsg(t("accounts.authConnectedLinking", { email: data.email || "" }));
            setError("");
          } else if (data?.stage === "mobile_error") {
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
    setMsg(webOnly ? t("accounts.msgLinkWeb") : t("accounts.msgPopup"));
    try {
      await bridge.openMobileLogin(webOnly, emailHint);
      if (!webOnly) setAddOpen(false);
    } catch (e) {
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

  return (
    <div className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 sm:pb-8 space-y-4 sm:space-y-5">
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
            <p className="mt-0.5 text-xs text-zinc-400">
              {t("accounts.subtitle")}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {accounts.length > 0 && (
            <button
              onClick={() => openExportModal(undefined)}
              className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
            >
              <Download className="h-3.5 w-3.5" />
              {t("accounts.exportAll")}
            </button>
          )}
          <button
            onClick={() => {
              setAddMode("oauth");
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

      {msg && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
          {msg}
        </div>
      )}
      {error && (
        <InlineErrorAlert
          message={error}
          source="page:accounts"
          onDismiss={() => setError("")}
        />
      )}

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <ShieldCheck className="h-4 w-4 text-emerald-400" />
          {t("accounts.connected")}
        </h3>
        {accounts.length === 0 ? (
          <p className="text-xs text-zinc-500">{t("accounts.empty")}</p>
        ) : (
          <div className="space-y-2">
            {accounts.map((a) => (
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
                        void requestSwitchAccount(a.email, () => openSignIn(true, a.email));
                      },
                    },
                    {
                      id: "re-oauth",
                      label: t("accounts.reOauth"),
                      icon: <KeyRound className="h-3.5 w-3.5 text-amber-400" />,
                      onSelect: () => {
                        void requestSwitchAccount(a.email, () => openSignIn(false, a.email));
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
                className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 text-xs ${
                  a.isActive
                    ? "border-emerald-500/40 bg-emerald-500/10"
                    : "border-zinc-800 bg-zinc-900/50"
                }`}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 font-semibold text-zinc-100">
                    <span className="truncate">{a.email}</span>
                    {a.isActive && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] text-emerald-300">
                        <CheckCircle2 className="h-3 w-3" /> {t("accounts.activeBadge")}
                      </span>
                    )}
                    {healthMap[a.email] && (
                      <span
                        title={healthMap[a.email].message}
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] ${
                          healthMap[a.email].status === "ok"
                            ? "bg-emerald-500/15 text-emerald-300"
                            : ["account_locked", "account_disabled", "account_blocked"].includes(
                                healthMap[a.email].status
                              )
                            ? "bg-rose-500/20 text-rose-300"
                            : "bg-amber-500/20 text-amber-300"
                        }`}
                      >
                        {healthMap[a.email].status === "ok" ? (
                          <ShieldCheck className="h-3 w-3" />
                        ) : (
                          <ShieldAlert className="h-3 w-3" />
                        )}
                        {t(healthLabelKey(healthMap[a.email].status))}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-zinc-400">
                    <span>{t("accounts.uploadsLabel")} {a.hasMobileAuth ? t("accounts.ready") : t("accounts.notLinked")}</span>
                    <span>{t("accounts.libraryLabel")} {a.hasWebSession ? t("accounts.ready") : t("accounts.notLinked")}</span>
                    <span>
                      {formatBytes(a.totalUsed)} / {formatBytes(a.totalAvailable)}
                    </span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => void checkHealth(a.email)}
                    disabled={checkingEmail === a.email}
                    className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                  >
                    {checkingEmail === a.email ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5" />
                    )}
                    {checkingEmail === a.email ? t("accounts.checkingHealth") : t("accounts.checkHealth")}
                  </button>
                  {isTauri() && (
                    <button
                      onClick={() => void requestSwitchAccount(a.email, () => openSignIn(false, a.email))}
                      className="flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 font-medium text-amber-200 hover:bg-amber-500/25 cursor-pointer"
                    >
                      <KeyRound className="h-3.5 w-3.5" /> {t("accounts.reOauth")}
                    </button>
                  )}
                  <button
                    onClick={() => openExportModal(a.email)}
                    className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5" /> {t("accounts.export")}
                  </button>
                  {!a.hasWebSession && isTauri() && (
                    <button
                      onClick={() => void requestSwitchAccount(a.email, () => openSignIn(true, a.email))}
                      className="flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 font-medium text-sky-200 hover:bg-sky-500/25 cursor-pointer"
                    >
                      <Globe className="h-3.5 w-3.5" /> {t("accounts.linkLibrary")}
                    </button>
                  )}
                  {!a.isActive && (
                    <button
                      disabled={switchingEmail !== null}
                      onClick={() => void requestSwitchAccount(a.email)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-100 px-3 py-1.5 font-semibold text-zinc-950 hover:opacity-90 disabled:opacity-50 cursor-pointer"
                    >
                      {switchingEmail === a.email && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      {t("accounts.use")}
                    </button>
                  )}
                  <button
                    onClick={() => setPendingRemoveEmail(a.email)}
                    className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                    title={t("accounts.removeAccount")}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Add Account Modal (3 options: OAuth / JSON File / Paste JSON) */}
      {addOpen && (
        <div
          className="zq-animate-fade fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setAddOpen(false)}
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
                onClick={() => setAddOpen(false)}
                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {[
                { id: "oauth" as const, label: t("accounts.tabOauth"), icon: KeyRound },
                { id: "file" as const, label: t("accounts.tabFile"), icon: FileJson },
                { id: "paste" as const, label: t("accounts.tabPaste"), icon: ClipboardPaste },
              ].map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  onClick={() => setAddMode(id)}
                  className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition cursor-pointer ${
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

            {addMode === "oauth" && (
              <div className="space-y-4">
                <button
                  onClick={() => openSignIn(false)}
                  disabled={!isTauri()}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-3 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                >
                  <Plus className="h-4 w-4" />
                  {isTauri() ? t("accounts.signInGoogle") : t("accounts.desktopOnly")}
                </button>

                <div className="space-y-2.5 border-t border-zinc-800 pt-3">
                  <div className="text-[11px] font-medium text-zinc-500">
                    {t("accounts.orManual")}
                  </div>
                  <input
                    value={oauthToken}
                    onChange={(e) => setOauthToken(e.target.value)}
                    placeholder={t("accounts.oauthPlaceholder")}
                    className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                  />
                  <textarea
                    value={webCookies}
                    onChange={(e) => setWebCookies(e.target.value)}
                    placeholder={t("accounts.cookiesPlaceholder")}
                    rows={2}
                    className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
                  />
                  <button
                    onClick={addManual}
                    disabled={busy || (!oauthToken.trim() && !webCookies.trim())}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 hover:opacity-90 disabled:opacity-50 cursor-pointer"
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
                <p className="text-xs text-zinc-400">
                  {t("accounts.fileHint")}
                </p>
                <input
                  ref={webFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={handleWebFileSelected}
                />
                <button
                  onClick={handleImportFile}
                  disabled={busy}
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                  {busy ? t("accounts.importing") : t("accounts.chooseJson")}
                </button>
              </div>
            )}

            {addMode === "paste" && (
              <div className="space-y-3">
                <textarea
                  value={pasteJson}
                  onChange={(e) => setPasteJson(e.target.value)}
                  placeholder='{"format":"zeroquota-accounts-v1","accounts":[...]}'
                  rows={8}
                  className="w-full rounded-xl border border-zinc-800 bg-zinc-900 p-3 font-mono text-[11px] text-zinc-200 placeholder-zinc-600 outline-none focus:border-emerald-500/50"
                />
                <div className="flex justify-end">
                  <button
                    onClick={handleImportPaste}
                    disabled={busy || !pasteJson.trim()}
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                  >
                    {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                    {busy ? t("accounts.importing") : t("accounts.importJson")}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Export Account Modal (2 options: Copy Clipboard / Save JSON File) */}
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
                    onClick={handleCopyExport}
                    className="flex items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-3 text-xs font-semibold text-zinc-100 hover:bg-zinc-800 cursor-pointer"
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
                    disabled={savingExport}
                    onClick={handleSaveExportFile}
                    className="flex items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-3 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                  >
                    {savingExport ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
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
        description={t("accounts.confirmRemoveDesc", { email: pendingRemoveEmail || "" })}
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
