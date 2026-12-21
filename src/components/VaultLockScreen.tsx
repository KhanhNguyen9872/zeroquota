import { useState, type FormEvent } from "react";
import { Eye, EyeOff, Loader2, Lock, Shield, Trash2 } from "lucide-react";
import logoImg from "../assets/logo.png";
import { bridge } from "../lib/bridge";
import { useI18n } from "../lib/i18n";
import type { VaultStatus } from "../lib/types";
import { ConfirmDialog } from "./ConfirmDialog";

interface VaultLockScreenProps {
  status: VaultStatus;
  onUnlocked: (status: VaultStatus) => void;
}

export function VaultLockScreen({ status, onUnlocked }: VaultLockScreenProps) {
  const { t } = useI18n();
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);

  const handleUnlock = async (e: FormEvent) => {
    e.preventDefault();
    if (!password) return;
    setBusy(true);
    setError("");
    try {
      const next = await bridge.unlockVault(password);
      setPassword("");
      onUnlocked(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReset = async () => {
    setConfirmReset(false);
    setBusy(true);
    setError("");
    try {
      const next = await bridge.resetVault();
      onUnlocked(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[180] flex items-center justify-center bg-zinc-950/95 p-4 backdrop-blur-md">
      <div className="zq-animate-scale w-full max-w-sm rounded-3xl border border-zinc-800 bg-zinc-900/95 p-6 shadow-2xl space-y-5">
        <div className="flex flex-col items-center text-center gap-2.5">
          <div className="relative">
            <img src={logoImg} alt="ZeroQuota" className="h-14 w-14 rounded-2xl shadow-lg object-cover" />
            <span className="absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full border-2 border-zinc-900 bg-emerald-500 text-zinc-950">
              <Lock className="h-3 w-3" />
            </span>
          </div>
          <div>
            <h1 className="text-lg font-semibold text-zinc-100">{t("vault.lockScreenTitle")}</h1>
            <p className="mt-1 text-xs text-zinc-400">{t("vault.lockScreenDesc")}</p>
          </div>
          <div className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-medium text-emerald-300">
            <Shield className="h-3 w-3" />
            {status.cipher}
          </div>
        </div>

        <form onSubmit={(e) => void handleUnlock(e)} className="space-y-3">
          <div className="relative">
            <input
              type={showPw ? "text" : "password"}
              value={password}
              autoFocus
              onChange={(e) => {
                setPassword(e.target.value);
                if (error) setError("");
              }}
              placeholder={t("vault.passwordPlaceholder")}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3.5 py-2.5 pr-10 text-sm text-zinc-100 placeholder-zinc-500 outline-none focus:border-emerald-500/60"
            />
            <button
              type="button"
              onClick={() => setShowPw((v) => !v)}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-lg p-1 text-zinc-400 hover:text-zinc-200 cursor-pointer"
              tabIndex={-1}
            >
              {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={busy || !password}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            {t("vault.unlockBtn")}
          </button>
        </form>

        <div className="border-t border-zinc-800/80 pt-3 text-center">
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmReset(true)}
            className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500 hover:text-rose-400 cursor-pointer transition"
          >
            <Trash2 className="h-3 w-3" />
            {t("vault.forgotResetBtn")}
          </button>
        </div>
      </div>

      <ConfirmDialog
        open={confirmReset}
        title={t("vault.confirmResetTitle")}
        description={t("vault.confirmLockedResetDesc")}
        confirmLabel={t("vault.confirmResetBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmReset(false)}
        onConfirm={() => void handleReset()}
      />
    </div>
  );
}
