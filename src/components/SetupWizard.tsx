import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Clock,
  FileJson,
  HelpCircle,
  KeyRound,
  Languages,
  Loader2,
  Monitor,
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
import { detectOsTimezone, resolveTimezoneOptions } from "../lib/timezones";
import type { AccountRecord, AppSettings } from "../lib/types";

interface SetupWizardProps {
  open: boolean;
  accounts: AccountRecord[];
  settings: AppSettings | null;
  onChangeTheme: (next: ThemeMode) => void;
  onChangeLang: (next: Language) => void;
  onAccountsChanged: () => void;
  onSaveAutoStart?: (enabled: boolean) => Promise<void>;
  onSaveTimezone?: (tzName: string, offsetHours: number) => Promise<void>;
  onFinish: (options: { startTour: boolean; startSync: boolean }) => void;
  onSkip: () => void;
}

type AccountTab = "oauth" | "file" | "paste";

interface WizardOAuthState {
  stage: "opening" | "waiting_window" | "connecting" | "linking";
  detail?: string;
}

export function SetupWizard({
  open,
  accounts,
  settings,
  onChangeTheme,
  onChangeLang,
  onAccountsChanged,
  onSaveAutoStart,
  onSaveTimezone,
  onFinish,
  onSkip,
}: SetupWizardProps) {
  const { lang, theme, t } = useI18n();
  const osTz = useMemo(() => detectOsTimezone(), []);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [accountTab, setAccountTab] = useState<AccountTab>(() =>
    isTauri() ? "oauth" : "file"
  );
  const [pasteJson, setPasteJson] = useState("");
  const [busy, setBusy] = useState(false);
  const [oauthState, setOauthState] = useState<WizardOAuthState | null>(null);
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [startTour, setStartTour] = useState(true);
  const [startSync, setStartSync] = useState(true);
  const [autoStart, setAutoStart] = useState(false);
  const [selectedTz, setSelectedTz] = useState<string>(osTz.iana);
  const webFileInputRef = useRef<HTMLInputElement>(null);

  const { options: tzOptions } = useMemo(
    () =>
      resolveTimezoneOptions(
        selectedTz,
        settings?.defaultTimezoneOffsetHours ?? osTz.offsetHours
      ),
    [selectedTz, settings?.defaultTimezoneOffsetHours, osTz.offsetHours]
  );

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
    setOauthState(null);
    setStartTour(true);
    setStartSync(true);
    setAutoStart(Boolean(settings?.autoStartEnabled));
    setSelectedTz(
      settings?.defaultTimezoneName?.trim() ? settings.defaultTimezoneName : osTz.iana
    );
  }, [open, settings?.autoStartEnabled, settings?.defaultTimezoneName, osTz.iana]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onSkip();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onSkip, busy]);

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
          if (data?.stage === "window_opened") {
            setOauthState({ stage: "waiting_window" });
            setErrorMsg("");
          } else if (data?.stage === "window_closed") {
            setOauthState((prev) =>
              prev && (prev.stage === "opening" || prev.stage === "waiting_window")
                ? null
                : prev
            );
          } else if (data?.stage === "mobile_connecting") {
            setOauthState({
              stage: "connecting",
              detail: t("accounts.authConnecting"),
            });
            setStatusMsg("");
            setErrorMsg("");
          } else if (data?.stage === "mobile_connected") {
            setOauthState({
              stage: "linking",
              detail: t("accounts.authConnectedLinking", { email: data.email || "" }),
            });
            setStatusMsg("");
            setErrorMsg("");
          } else if (data?.stage === "mobile_error") {
            setOauthState(null);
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
        } else if (kind === "auth:complete" || kind === "auth:reverified") {
          const data = payload as { email?: string };
          setOauthState(null);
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
    setStatusMsg("");
    setOauthState({ stage: "opening" });
    try {
      await bridge.openMobileLogin(false);
      setOauthState((prev) =>
        prev && prev.stage === "opening" ? { stage: "waiting_window" } : prev
      );
    } catch (e) {
      setOauthState(null);
      setErrorMsg(String(e));
    }
  };

  const handlePickJsonFile = async () => {
    setErrorMsg("");
    setStatusMsg("");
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
    setStatusMsg("");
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
    setStatusMsg("");
    try {
      const rep = await bridge.importAccountsJson(pasteJson.trim());
      finishImportReport(rep);
    } catch (e) {
      setErrorMsg(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleTimezoneSelect = (tzIana: string) => {
    setSelectedTz(tzIana);
    const chosen = tzOptions.find((o) => o.iana === tzIana);
    if (chosen && onSaveTimezone) {
      void onSaveTimezone(chosen.iana, chosen.offsetHours).catch(() => {});
    }
  };

  const handleFinish = async () => {
    const chosenTz = tzOptions.find((o) => o.iana === selectedTz);
    if (
      onSaveTimezone &&
      chosenTz &&
      (settings?.defaultTimezoneName !== chosenTz.iana ||
        settings?.defaultTimezoneOffsetHours !== chosenTz.offsetHours)
    ) {
      try {
        await onSaveTimezone(chosenTz.iana, chosenTz.offsetHours);
      } catch {
        // Non-fatal
      }
    }
    if (
      isTauri() &&
      onSaveAutoStart &&
      settings &&
      autoStart !== Boolean(settings.autoStartEnabled)
    ) {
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

  const stepsMeta = [
    { idx: 1 as const, label: t("wizard.step1Short") },
    { idx: 2 as const, label: t("wizard.step2Short") },
    { idx: 3 as const, label: t("wizard.step3Short") },
  ];

  const oauthBannerTitle =
    oauthState?.stage === "opening"
      ? t("accounts.openingPopup")
      : oauthState?.stage === "waiting_window"
      ? t("accounts.oauthWaitingTitle")
      : oauthState?.detail || t("accounts.oauthVerifyingTitle");

  return createPortal(
    <div className="fixed inset-0 z-[75] flex h-dvh w-full items-center justify-center bg-black/70 px-3 sm:px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-sm zq-animate-fade">
      <div
        role="dialog"
        aria-modal="true"
        className="zq-animate-scale relative flex w-full max-w-xl max-h-[92dvh] flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl"
      >
        {/* Top Emerald Accent Strip */}
        <div className="h-1 w-full bg-zinc-900 shrink-0">
          <div
            className="h-full bg-emerald-500 transition-all duration-300 ease-out"
            style={{ width: `${(step / 3) * 100}%` }}
          />
        </div>

        {/* Header & Numbered Stepper */}
        <div className="shrink-0 border-b border-zinc-800/80 px-5 pt-4 pb-3.5 space-y-3.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <img
                src={logoImg}
                alt="ZeroQuota"
                className="h-8 w-8 rounded-lg object-cover shrink-0 ring-1 ring-emerald-500/30"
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

          <div className="grid grid-cols-3 gap-2">
            {stepsMeta.map(({ idx, label }) => {
              const done = idx < step;
              const current = idx === step;
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => setStep(idx)}
                  className={`flex items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left transition cursor-pointer ${
                    current
                      ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-200"
                      : done
                      ? "border-emerald-500/25 bg-emerald-500/5 text-emerald-300/90 hover:bg-emerald-500/10"
                      : "border-zinc-800 bg-zinc-900/50 text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  <span
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
                      done
                        ? "bg-emerald-500 text-zinc-950"
                        : current
                        ? "bg-emerald-500/25 text-emerald-300 ring-1 ring-emerald-400/50"
                        : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    {done ? <Check className="h-3 w-3" /> : idx}
                  </span>
                  <span className="truncate text-[11px] font-medium">{label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto overscroll-y-contain p-5 space-y-5">
          {step === 1 && (
            <div className="space-y-4">
              <div>
                <h2 className="text-lg font-bold text-zinc-100">
                  {t("wizard.welcomeTitle")}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                  {t("wizard.welcomeDesc")}
                </p>
              </div>

              {/* Language */}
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
                        className={`flex items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition cursor-pointer zq-press ${
                          active
                            ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                            : "border-zinc-800 bg-zinc-900/60 text-zinc-200 hover:bg-zinc-800"
                        }`}
                      >
                        <span className="text-xs sm:text-sm font-medium">{item.label}</span>
                        <span className="rounded-md bg-zinc-800 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-300">
                          {item.sub}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 3-way Theme (Auto / Light / Dark) */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
                  <Palette className="h-3.5 w-3.5 text-emerald-400" />
                  {t("wizard.themeLabel")}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      {
                        mode: "auto" as ThemeMode,
                        label: t("wizard.themeAuto"),
                        icon: Monitor,
                      },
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
                        className={`flex flex-col sm:flex-row items-center justify-center gap-1.5 sm:gap-2 rounded-xl border px-2.5 py-2.5 text-xs font-medium transition cursor-pointer zq-press ${
                          active
                            ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                            : "border-zinc-800 bg-zinc-900/60 text-zinc-200 hover:bg-zinc-800"
                        }`}
                      >
                        <Icon className="h-4 w-4 shrink-0" />
                        <span className="truncate">{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Timezone Picker (OS default) */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
                    <Clock className="h-3.5 w-3.5 text-emerald-400" />
                    {t("wizard.timezoneLabel")}
                  </div>
                  {selectedTz !== osTz.iana && (
                    <button
                      type="button"
                      onClick={() => handleTimezoneSelect(osTz.iana)}
                      className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[10px] font-medium text-emerald-300 hover:bg-zinc-800 cursor-pointer"
                    >
                      {t("settings.timezoneUseOs")}
                    </button>
                  )}
                </div>
                <select
                  value={selectedTz}
                  onChange={(e) => handleTimezoneSelect(e.target.value)}
                  className="w-full rounded-xl border border-zinc-800 bg-zinc-900/80 px-3 py-2.5 text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
                >
                  {tzOptions.map((tz) => (
                    <option key={tz.iana} value={tz.iana}>
                      {tz.label}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-zinc-500">
                  {t("settings.timezoneHint", { os: osTz.label })}
                </p>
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
                  <div className="min-w-0">
                    <div className="font-semibold break-all">
                      {t("wizard.connectedAs", { email: activeAccount.email })}
                    </div>
                    <div className="mt-0.5 opacity-85">
                      {t("wizard.addAnotherHint")}
                    </div>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-3 gap-1.5 border-b border-zinc-800 pb-3">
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
                    disabled={busy}
                    onClick={() => {
                      setAccountTab(id);
                      setErrorMsg("");
                      setStatusMsg("");
                    }}
                    className={`flex items-center justify-center gap-1.5 rounded-xl border px-2.5 py-2 text-xs font-medium transition cursor-pointer disabled:opacity-50 ${
                      accountTab === id
                        ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                        : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{label}</span>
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
                      disabled={oauthState !== null}
                      onClick={() => void handleOAuth()}
                      className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-60 cursor-pointer zq-press"
                    >
                      {oauthState ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <KeyRound className="h-4 w-4" />
                      )}
                      {oauthState
                        ? oauthState.stage === "opening"
                          ? t("accounts.openingPopup")
                          : t("accounts.connecting")
                        : t("wizard.oauthBtn")}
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
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                  >
                    {busy ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Upload className="h-4 w-4" />
                    )}
                    {busy ? t("accounts.importing") : t("wizard.pickFileBtn")}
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
                    disabled={busy}
                    rows={4}
                    placeholder={t("wizard.pastePlaceholder")}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-emerald-500/60"
                  />
                  <button
                    type="button"
                    disabled={busy || !pasteJson.trim()}
                    onClick={() => void handleImportPaste()}
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
                  >
                    {busy ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <ClipboardPaste className="h-4 w-4" />
                    )}
                    {busy ? t("accounts.importing") : t("wizard.importBtn")}
                  </button>
                </div>
              )}

              {/* Live Animated OAuth Checking Indicator */}
              {oauthState && (
                <div className="rounded-xl border border-sky-500/40 bg-sky-500/10 p-3.5 space-y-2 zq-animate-toast">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-sky-400" />
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-sky-100">
                          {oauthBannerTitle}
                        </div>
                        <div className="mt-0.5 text-[11px] text-sky-200/80">
                          {t("accounts.oauthWaitingDesc")}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setOauthState(null)}
                      className="rounded p-0.5 text-sky-300/70 hover:text-sky-100 cursor-pointer shrink-0"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="h-1 w-full overflow-hidden rounded-full bg-sky-950/80">
                    <div className="h-full w-2/5 rounded-full bg-sky-400 animate-pulse" />
                  </div>
                </div>
              )}

              {/* Live Animated JSON Checking Indicator */}
              {busy && (
                <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 zq-animate-toast">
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

              {statusMsg && !oauthState && !busy && (
                <div className="flex items-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="break-words">{statusMsg}</span>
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
                <label className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 cursor-pointer hover:border-zinc-700 hover:bg-zinc-900 transition">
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
                  className={`flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 transition ${
                    hasAccount
                      ? "cursor-pointer hover:border-zinc-700 hover:bg-zinc-900"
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
                  <label className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 cursor-pointer hover:border-zinc-700 hover:bg-zinc-900 transition">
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
                className="inline-flex items-center gap-1 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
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
                className="rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800 cursor-pointer zq-press"
              >
                {t("wizard.skipForNow")}
              </button>
            )}
            {step < 3 ? (
              <button
                type="button"
                onClick={() => setStep((s) => (s === 1 ? 2 : 3))}
                className="inline-flex items-center gap-1 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer zq-press"
              >
                {t("wizard.next")}
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleFinish()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer zq-press"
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
