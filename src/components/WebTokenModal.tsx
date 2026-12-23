import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ClipboardPaste,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Router,
  Trash2,
  X,
} from "lucide-react";
import logoImg from "../assets/logo.png";
import { getPwaHubUrl, getWebToken, setWebToken, verifyWebToken } from "../lib/bridge";
import { useI18n } from "../lib/i18n";

interface WebTokenModalProps {
  open: boolean;
  required?: boolean;
  reason?: string;
  onAuthenticated: () => void;
  onClose: () => void;
  onOpenHub?: () => void;
}

export function WebTokenModal({
  open,
  required = false,
  reason = "",
  onAuthenticated,
  onClose,
  onOpenHub,
}: WebTokenModalProps) {
  const { t } = useI18n();
  const [value, setValue] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pasteHint, setPasteHint] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setValue(getWebToken());
    setError("");
    setPasteHint("");
    setShowToken(false);
    const id = window.setTimeout(() => inputRef.current?.focus(), 60);
    return () => window.clearTimeout(id);
  }, [open]);

  useEffect(() => {
    if (!open || required || busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, required, busy, onClose]);

  if (!open) return null;

  const hasSavedToken = Boolean(getWebToken());

  const handlePaste = async () => {
    setError("");
    setPasteHint("");
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
        throw new Error("clipboard unavailable");
      }
      const clip = (await navigator.clipboard.readText()).trim();
      if (!clip) {
        setPasteHint(t("webAuth.clipboardEmpty"));
        inputRef.current?.focus();
        return;
      }
      setValue(clip);
      inputRef.current?.focus();
    } catch {
      setPasteHint(t("webAuth.pasteBlocked"));
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.select();
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const candidate = value.trim();
    setBusy(true);
    setError("");
    setPasteHint("");
    try {
      const res = await verifyWebToken(candidate);
      if (!res.ok) {
        if (res.error === "session_disconnected") {
          setError(t("webAuth.disconnectedByHost"));
        } else {
          setError(res.error && res.error !== "unauthorized" ? res.error : t("webAuth.invalidToken"));
        }
        return;
      }
      setWebToken(candidate);
      onAuthenticated();
    } finally {
      setBusy(false);
    }
  };

  const handleClear = () => {
    setWebToken("");
    setValue("");
    setError("");
    setPasteHint("");
    inputRef.current?.focus();
  };

  return (
    <div
      className="zq-animate-fade fixed inset-0 z-[110] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      onClick={() => {
        if (!required && !busy) onClose();
      }}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        onClick={(e) => e.stopPropagation()}
        className="zq-animate-scale w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950 p-5 sm:p-6 shadow-2xl space-y-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src={logoImg}
              alt="ZeroQuota"
              className="h-10 w-10 shrink-0 rounded-xl shadow-sm object-cover"
            />
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-zinc-100">{t("webAuth.title")}</h2>
              <p className="mt-0.5 text-xs text-zinc-400 leading-relaxed">
                {t("webAuth.subtitle")}
              </p>
            </div>
          </div>
          {!required && (
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              aria-label={t("common.close")}
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100 cursor-pointer shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {reason && !error && (
          <div
            className={`flex items-start gap-2 rounded-xl border px-3 py-2.5 text-xs ${
              reason === "session_disconnected"
                ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                : "border-amber-500/30 bg-amber-500/10 text-amber-200"
            }`}
          >
            <AlertTriangle
              className={`h-3.5 w-3.5 shrink-0 mt-0.5 ${
                reason === "session_disconnected" ? "text-rose-400" : "text-amber-400"
              }`}
            />
            <div className="min-w-0 space-y-0.5">
              {reason === "session_disconnected" ? (
                <>
                  <div className="font-semibold text-rose-200">
                    {t("webAuth.disconnectedTitle")}
                  </div>
                  <p className="text-[11px] leading-relaxed text-rose-200/90">
                    {t("webAuth.disconnectedByHost")}
                  </p>
                </>
              ) : (
                <span className="break-words">{t("webAuth.invalidToken")}</span>
              )}
            </div>
          </div>
        )}

        <div className="space-y-1.5">
          <label className="text-xs font-medium text-zinc-300" htmlFor="zq-web-token-input">
            {t("webAuth.label")}
          </label>
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
              <input
                id="zq-web-token-input"
                ref={inputRef}
                type={showToken ? "text" : "password"}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  setError("");
                  setPasteHint("");
                }}
                autoComplete="off"
                spellCheck={false}
                placeholder={t("webAuth.placeholder")}
                className="w-full rounded-xl border border-zinc-700 bg-zinc-900 py-2.5 pl-9 pr-10 font-mono text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-emerald-500/60"
              />
              <button
                type="button"
                onClick={() => setShowToken((v) => !v)}
                title={showToken ? t("webAuth.hide") : t("webAuth.show")}
                aria-label={showToken ? t("webAuth.hide") : t("webAuth.show")}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
              >
                {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
            <button
              type="button"
              onClick={() => void handlePaste()}
              disabled={busy}
              className="flex shrink-0 items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              <ClipboardPaste className="h-3.5 w-3.5 text-emerald-400" />
              <span>{t("webAuth.paste")}</span>
            </button>
          </div>
          {pasteHint && (
            <p className="text-[11px] text-amber-300">{pasteHint}</p>
          )}
          <p className="text-[11px] text-zinc-500">{t("webAuth.hintUrl")}</p>
        </div>

        {error && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-300">
            <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-rose-400" />
            <span className="break-words">{error}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            {hasSavedToken && (
              <button
                type="button"
                onClick={handleClear}
                disabled={busy}
                className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-rose-300 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {t("webAuth.clearToken")}
              </button>
            )}
            {onOpenHub ? (
              <button
                type="button"
                onClick={onOpenHub}
                className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-emerald-300 cursor-pointer"
              >
                <Router className="h-3.5 w-3.5 text-emerald-400" />
                {t("webAuth.openHub")}
              </button>
            ) : (
              <a
                href={getPwaHubUrl()}
                className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-emerald-300 cursor-pointer"
              >
                <Router className="h-3.5 w-3.5 text-emerald-400" />
                {t("webAuth.openHub")}
              </a>
            )}
          </div>
          <div className="flex items-center gap-2 ml-auto">
            {!required && (
              <button
                type="button"
                onClick={onClose}
                disabled={busy}
                className="rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                {t("common.cancel")}
              </button>
            )}
            <button
              type="submit"
              disabled={busy}
              className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
            >
              {busy ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t("webAuth.verifying")}
                </>
              ) : (
                <>
                  <KeyRound className="h-3.5 w-3.5" />
                  {t("webAuth.connect")}
                </>
              )}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
