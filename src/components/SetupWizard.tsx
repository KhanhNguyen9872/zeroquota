import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  FileJson,
  HelpCircle,
  KeyRound,
  Languages,
  Loader2,
  Moon,
  Palette,
  Power,
  RefreshCw,
  Sun,
  Upload,
  X,
} from "lucide-react";
import logoImg from "../assets/logo.png";
import { bridge, isTauri } from "../lib/bridge";
import { useI18n, type Language, type ThemeMode } from "../lib/i18n";
import type { AccountRecord, AppSettings } from "../lib/types";

interface SetupWizardProps {
  open: boolean;
  accounts: AccountRecord[];
  settings: AppSettings | null;
  onChangeTheme: (next: ThemeMode) => void;
  onChangeLang: (next: Language) => void;
  onAccountsChanged: () => void;
  onSaveAutoStart?: (enabled: boolean) => Promise<void>;
  onFinish: (options: { startTour: boolean; startSync: boolean }) => void;
  onSkip: () => void;
}

type AccountTab = "oauth" | "file" | "paste";

export function SetupWizard({
  open,
  accounts,
  settings,
  onChangeTheme,
  onChangeLang,
  onAccountsChanged,
  onSaveAutoStart,
  onFinish,
  onSkip,
}: SetupWizardProps) {
  const { lang, theme, t } = useI18n();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [accountTab, setAccountTab] = useState<AccountTab>(() =>
    isTauri() ? "oauth" : "file"
  );
  const [pasteJson, setPasteJson] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [startTour, setStartTour] = useState(true);
  const [startSync, setStartSync] = useState(true);
  const [autoStart, setAutoStart] = useState(false);
  const webFileInputRef = useRef<HTMLInputElement>(null);

  const activeAccount =
    accounts.find((a) => a.isActive) || accounts[0] || null;
  const hasAccount = accounts.length > 0;

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setAccountTab(isTauri() ? "oauth" : "file");
    setPasteJson("");
    setStatusMsg("");
    setErrorMsg("");
    setBusy(false);
    setStartTour(true);
    setStartSync(true);
    setAutoStart(Boolean(settings?.autoStartEnabled));
  }, [open, settings?.autoStartEnabled]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onSkip();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onSkip]);

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "auth:progress") {
          const data = payload as {
            message?: string;
            stage?: string;
            email?: string;
          };
          if (data?.stage === "mobile_connecting") {
            setStatusMsg(t("accounts.authConnecting"));
            setErrorMsg("");
          } else if (data?.stage === "mobile_connected") {
            setStatusMsg(
              t("accounts.authConnectedLinking", { email: data.email || "" })
            );
            setErrorMsg("");
          } else if (data?.stage === "mobile_error") {
            const raw = data.message || "";
            setErrorMsg(
              raw.toLowerCase().includes("no email")
                ? t("accounts.authNoEmail")
                : raw || t("accounts.msgSignInFailed")
            );
            setStatusMsg("");
          } else if (data?.message) {
            setStatusMsg(data.message);
            setErrorMsg("");
          }
          onAccountsChanged();
        } else if (kind === "auth:complete") {
          const data = payload as { email?: string };
          setStatusMsg(
            data?.email
              ? t("accounts.msgSignedIn", { email: data.email })
              : t("accounts.msgConnected")
          );
          setErrorMsg("");
          onAccountsChanged();
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else cleanup = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [open, onAccountsChanged, t]);

  if (!open) return null;

  const finishImportReport = (rep: { imported: string[]; failed: string[] }) => {
    if (rep.imported.length > 0) {
      setStatusMsg(
        t("accounts.msgImported", {
          count: rep.imported.length,
          list: rep.imported.join(", "),
        })
      );
      setErrorMsg(
        rep.failed.length > 0
          ? t("accounts.failedPrefix", { list: rep.failed.join(" | ") })
          : ""
      );
      setPasteJson("");
      onAccountsChanged();
    } else {
      setErrorMsg(rep.failed.join(" | ") || t("accounts.msgNoImported"));
    }
  };

  const handleOAuth = async () => {
    setErrorMsg("");
    setStatusMsg(t("accounts.msgPopup"));
    try {
      await bridge.openMobileLogin(false);
    } catch (e) {
      setErrorMsg(String(e));
      setStatusMsg("");
    }
  };

  const handlePickJsonFile = async () => {
    setErrorMsg("");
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
        setErrorMsg(String(e));
      } finally {
        setBusy(false);
      }
    } else {
      webFileInputRef.current?.click();
    }
  };

  const handleWebFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setErrorMsg("");
    try {
      const text = await file.text();
      const rep = await bridge.importAccountsJson(text);
      finishImportReport(rep);
    } catch (err) {
      setErrorMsg(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImportPaste = async () => {
    if (!pasteJson.trim()) return;
    setBusy(true);
    setErrorMsg("");
    try {
      const rep = await bridge.importAccountsJson(pasteJson.trim());
      finishImportReport(rep);
    } catch (e) {
      setErrorMsg(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleFinish = async () => {
    if (isTauri() && onSaveAutoStart && settings && autoStart !== Boolean(settings.autoStartEnabled)) {
      try {
        await onSaveAutoStart(autoStart);
      } catch {
        // Non-fatal; user can change in Settings later
      }
    }
    onFinish({
      startTour,
      startSync: startSync && hasAccount,
    });
  };

  return createPortal(
    <div className="fixed inset-0 z-[75] flex h-dvh w-screen items-center justify-center bg-black/65 p-3 sm:p-4 backdrop-blur-sm zq-animate-fade">
      <div
        role="dialog"
        aria-modal="true"
        className="zq-animate-scale relative flex w-full max-w-xl max-h-[92dvh] flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl"
      >
        {/* Header & Progress Bar */}
        <div className="shrink-0 border-b border-zinc-800/80 px-5 pt-4 pb-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <img
                src={logoImg}
                alt="ZeroQuota"
                className="h-8 w-8 rounded-lg object-cover shrink-0"
              />
              <div className="min-w-0">
                <div className="text-sm font-semibold text-zinc-100">
                  ZeroQuota
                </div>
                <div className="text-[11px] text-zinc-400">
                  {t("wizard.stepOf", { current: step, total: 3 })}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onSkip}
              title={t("wizard.skip")}
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="mt-3 grid grid-cols-3 gap-1.5">
            {[1, 2, 3].map((idx) => (
              <div
                key={idx}
                className={`h-1.5 rounded-full transition-colors ${
                  idx <= step ? "bg-emerald-500" : "bg-zinc-800"
                }`}
              />
            ))}
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto overscroll-y-contain p-5 space-y-5">
          {step === 1 && (
            <div className="space-y-5">
              <div>
                <h2 className="text-lg font-bold text-zinc-100">
                  {t("wizard.welcomeTitle")}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                  {t("wizard.welcomeDesc")}
                </p>
              </div>

              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
                  <Languages className="h-3.5 w-3.5 text-emerald-400" />
                  {t("wizard.languageLabel")}
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  {(
                    [
                      { code: "en" as Language, label: "English", sub: "EN" },
                      {
                        code: "vi" as Language,
                        label: "Tiếng Việt",
                        sub: "VI",
                      },
                    ] as const
                  ).map((item) => {
                    const active = lang === item.code;
                    return (
                      <button
                        key={item.code}
                        type="button"
                        onClick={() => onChangeLang(item.code)}
                        className={`flex items-center justify-between rounded-xl border px-3.5 py-3 text-left transition cursor-pointer ${
                          active
                            ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                            : "border-zinc-800 bg-zinc-900/60 text-zinc-200 hover:bg-zinc-800"
                        }`}
                      >
                        <span className="text-sm font-medium">{item.label}</span>
                        <span className="rounded-md bg-zinc-800 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-300">
                          {item.sub}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
                  <Palette className="h-3.5 w-3.5 text-emerald-400" />
                  {t("wizard.themeLabel")}
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  {(
                    [
                      {
                        mode: "light" as ThemeMode,
                        label: t("wizard.themeLight"),
                        icon: Sun,
                      },
                      {
                        mode: "dark" as ThemeMode,
                        label: t("wizard.themeDark"),
                        icon: Moon,
                      },
                    ] as const
                  ).map(({ mode, label, icon: Icon }) => {
                    const active = theme === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => onChangeTheme(mode)}
                        className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-3 text-sm font-medium transition cursor-pointer ${
                          active
                            ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                            : "border-zinc-800 bg-zinc-900/60 text-zinc-200 hover:bg-zinc-800"
                        }`}
                      >
                        <Icon className="h-4 w-4 shrink-0" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-4">
              <div>
                <h2 className="text-lg font-bold text-zinc-100">
                  {t("wizard.accountTitle")}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                  {t("wizard.accountDesc")}
                </p>
              </div>

              {hasAccount && activeAccount && (
                <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-300">
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">
                      {t("wizard.connectedAs", { email: activeAccount.email })}
                    </div>
                    <div className="mt-0.5 opacity-85">
                      {t("wizard.addAnotherHint")}
                    </div>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap gap-1.5 border-b border-zinc-800 pb-2.5">
                {(
                  [
                    {
                      id: "oauth" as AccountTab,
                      label: t("wizard.tabOauth"),
                      icon: KeyRound,
                    },
                    {
                      id: "file" as AccountTab,
                      label: t("wizard.tabFile"),
                      icon: FileJson,
                    },
                    {
                      id: "paste" as AccountTab,
                      label: t("wizard.tabPaste"),
                      icon: ClipboardPaste,
                    },
                  ] as const
                ).map(({ id, label, icon: Icon }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setAccountTab(id);
                      setErrorMsg("");
                      setStatusMsg("");
                    }}
                    className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition cursor-pointer ${
                      accountTab === id
                        ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                        : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {label}
                  </button>
                ))}
              </div>

              {accountTab === "oauth" && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                  <div className="text-sm font-semibold text-zinc-100">
                    {t("wizard.oauthTitle")}
                  </div>
                  <p className="text-xs leading-relaxed text-zinc-400">
                    {isTauri()
                      ? t("wizard.oauthDesc")
                      : t("wizard.oauthWebHint")}
                  </p>
                  {isTauri() && (
                    <button
                      type="button"
                      onClick={() => void handleOAuth()}
                      className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                    >
                      <KeyRound className="h-4 w-4" />
                      {t("wizard.oauthBtn")}
                    </button>
                  )}
                </div>
              )}

              {accountTab === "file" && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                  <p className="text-xs leading-relaxed text-zinc-400">
                    {t("wizard.fileDesc")}
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handlePickJsonFile()}
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                  >
                    {busy ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Upload className="h-4 w-4" />
                    )}
                    {t("wizard.pickFileBtn")}
                  </button>
                  <input
                    ref={webFileInputRef}
                    type="file"
                    accept=".json,application/json"
                    className="hidden"
                    onChange={(e) => void handleWebFileChange(e)}
                  />
                </div>
              )}

              {accountTab === "paste" && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                  <p className="text-xs leading-relaxed text-zinc-400">
                    {t("wizard.pasteDesc")}
                  </p>
                  <textarea
                    value={pasteJson}
                    onChange={(e) => setPasteJson(e.target.value)}
                    rows={4}
                    placeholder={t("wizard.pastePlaceholder")}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-emerald-500/60"
                  />
                  <button
                    type="button"
                    disabled={busy || !pasteJson.trim()}
                    onClick={() => void handleImportPaste()}
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                  >
                    {busy ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <ClipboardPaste className="h-4 w-4" />
                    )}
                    {t("wizard.importBtn")}
                  </button>
                </div>
              )}

              {statusMsg && (
                <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-300">
                  {statusMsg}
                </div>
              )}
              {errorMsg && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300 break-words">
                  {errorMsg}
                </div>
              )}
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <div>
                <h2 className="text-lg font-bold text-zinc-100">
                  {t("wizard.readyTitle")}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                  {t("wizard.readyDesc")}
                </p>
              </div>

              <div className="space-y-2.5">
                <label className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 cursor-pointer hover:bg-zinc-900">
                  <input
                    type="checkbox"
                    checked={startTour}
                    onChange={(e) => setStartTour(e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-emerald-500 shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm font-semibold text-zinc-100">
                      <HelpCircle className="h-4 w-4 text-emerald-400 shrink-0" />
                      {t("wizard.optTourTitle")}
                    </div>
                    <p className="mt-0.5 text-xs text-zinc-400">
                      {t("wizard.optTourDesc")}
                    </p>
                  </div>
                </label>

                <label
                  className={`flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 ${
                    hasAccount
                      ? "cursor-pointer hover:bg-zinc-900"
                      : "opacity-50 cursor-not-allowed"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={startSync && hasAccount}
                    disabled={!hasAccount}
                    onChange={(e) => setStartSync(e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-emerald-500 shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm font-semibold text-zinc-100">
                      <RefreshCw className="h-4 w-4 text-emerald-400 shrink-0" />
                      {t("wizard.optSyncTitle")}
                    </div>
                    <p className="mt-0.5 text-xs text-zinc-400">
                      {t("wizard.optSyncDesc")}
                    </p>
                  </div>
                </label>

                {isTauri() && (
                  <label className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 cursor-pointer hover:bg-zinc-900">
                    <input
                      type="checkbox"
                      checked={autoStart}
                      onChange={(e) => setAutoStart(e.target.checked)}
                      className="mt-0.5 h-4 w-4 accent-emerald-500 shrink-0"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-sm font-semibold text-zinc-100">
                        <Power className="h-4 w-4 text-emerald-400 shrink-0" />
                        {t("wizard.optAutoStartTitle")}
                      </div>
                      <p className="mt-0.5 text-xs text-zinc-400">
                        {t("wizard.optAutoStartDesc")}
                      </p>
                    </div>
                  </label>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="shrink-0 flex items-center justify-between gap-2 border-t border-zinc-800/80 bg-zinc-950/90 px-5 py-3.5">
          <div className="flex items-center gap-2">
            {step > 1 ? (
              <button
                type="button"
                onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
                className="inline-flex items-center gap-1 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                {t("wizard.back")}
              </button>
            ) : (
              <button
                type="button"
                onClick={onSkip}
                className="rounded-xl px-2.5 py-2 text-xs font-medium text-zinc-400 hover:text-zinc-200 cursor-pointer"
              >
                {t("wizard.skip")}
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {step === 2 && !hasAccount && (
              <button
                type="button"
                onClick={() => setStep(3)}
                className="rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800 cursor-pointer"
              >
                {t("wizard.skipForNow")}
              </button>
            )}
            {step < 3 ? (
              <button
                type="button"
                onClick={() => setStep((s) => (s === 1 ? 2 : 3))}
                className="inline-flex items-center gap-1 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
              >
                {t("wizard.next")}
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleFinish()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
              >
                <CheckCircle2 className="h-4 w-4" />
                {t("wizard.finish")}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
