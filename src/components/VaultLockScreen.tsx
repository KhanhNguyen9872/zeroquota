import { useEffect, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  Clock,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Monitor,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import logoImg from "../assets/logo.png";
import { bridge, isTauri } from "../lib/bridge";
import { useI18n } from "../lib/i18n";
import type { VaultStatus } from "../lib/types";
import { ConfirmDialog } from "./ConfirmDialog";

interface VaultLockScreenProps {
  status: VaultStatus;
  onUnlocked: (status: VaultStatus) => void;
}

function formatCountdown(totalSecs: number): string {
  const s = Math.max(0, Math.ceil(totalSecs));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function VaultLockScreen({ status, onUnlocked }: VaultLockScreenProps) {
  const { t } = useI18n();
  const isWeb = !isTauri();
  const [liveStatus, setLiveStatus] = useState<VaultStatus>(status);

  const pickCooldownSecs = (st: VaultStatus) =>
    isWeb ? st.webCooldownRemainingSecs || 0 : st.cooldownRemainingSecs || 0;

  const [cooldownEndAt, setCooldownEndAt] = useState<number>(() => {
    const rem = pickCooldownSecs(status);
    return rem > 0 ? Date.now() + rem * 1000 : 0;
  });
  const [cooldownSecs, setCooldownSecs] = useState<number>(() =>
    pickCooldownSecs(status)
  );
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);

  const syncFromStatus = (next: VaultStatus) => {
    setLiveStatus(next);
    const rem = isWeb
      ? next.webCooldownRemainingSecs || 0
      : next.cooldownRemainingSecs || 0;
    if (rem > 0) {
      setCooldownEndAt(Date.now() + rem * 1000);
      setCooldownSecs(rem);
    } else {
      setCooldownEndAt(0);
      setCooldownSecs(0);
    }
  };

  useEffect(() => {
    syncFromStatus(status);
  }, [status]);

  // Refresh live status on mount so persisted cooldown & failed count reflect exact server time
  useEffect(() => {
    bridge
      .getVaultStatus()
      .then(syncFromStatus)
      .catch(() => {});
  }, []);

  // Tick live countdown every 250ms until cooldown expires
  useEffect(() => {
    if (cooldownEndAt <= 0) {
      setCooldownSecs(0);
      return;
    }
    const tick = () => {
      const remMs = cooldownEndAt - Date.now();
      if (remMs <= 0) {
        setCooldownSecs(0);
        setCooldownEndAt(0);
        setError((prev) => (prev.startsWith("COOLDOWN:") ? "" : prev));
        return;
      }
      setCooldownSecs(Math.ceil(remMs / 1000));
    };
    tick();
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, [cooldownEndAt]);

  const webUnlockDisabled = isWeb && Boolean(liveStatus.webUnlockDisabled);
  const webUnlockBlocked = isWeb && Boolean(liveStatus.webUnlockBlocked);
  const webCannotUnlock = webUnlockDisabled || webUnlockBlocked;

  const isCoolingDown = !webCannotUnlock && cooldownSecs > 0;
  const maxAttempts = liveStatus.maxFailedAttempts ?? 10;
  const effectiveMaxAttempts = isWeb ? (maxAttempts > 0 ? maxAttempts : 10) : maxAttempts;
  const failedAttempts = isWeb
    ? liveStatus.webFailedAttempts ?? 0
    : liveStatus.failedAttempts ?? 0;
  const remainingAttempts = isWeb
    ? Math.max(
        0,
        liveStatus.webRemainingAttempts ?? effectiveMaxAttempts - failedAttempts
      )
    : effectiveMaxAttempts > 0
      ? Math.max(
          0,
          liveStatus.remainingAttempts ?? effectiveMaxAttempts - failedAttempts
        )
      : null;

  const handleUnlock = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || isCoolingDown || webCannotUnlock) return;
    setBusy(true);
    setError("");
    try {
      const next = await bridge.unlockVault(password);
      setPassword("");
      onUnlocked(next);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      let latest = liveStatus;
      try {
        latest = await bridge.getVaultStatus();
        syncFromStatus(latest);
      } catch {
        // ignore transient refresh failure
      }
      if (raw === "WEB_UNLOCK_DISABLED" || raw === "WEB_UNLOCK_BLOCKED") {
        setError("");
      } else if (raw.startsWith("COOLDOWN:")) {
        const parsed =
          Number(raw.slice("COOLDOWN:".length)) || pickCooldownSecs(latest) || 60;
        setCooldownEndAt(Date.now() + parsed * 1000);
        setCooldownSecs(parsed);
        setError("");
      } else if (raw.toLowerCase().includes("invalid password")) {
        if (isWeb) {
          const webMax =
            (latest.maxFailedAttempts ?? 0) > 0
              ? latest.maxFailedAttempts ?? 10
              : 10;
          const rem = Math.max(
            0,
            latest.webRemainingAttempts ?? webMax - (latest.webFailedAttempts ?? 0)
          );
          setError(t("vault.webInvalidPasswordRemaining", { remaining: rem }));
        } else {
          const rem =
            (latest.maxFailedAttempts ?? 0) > 0
              ? Math.max(
                  0,
                  latest.remainingAttempts ??
                    (latest.maxFailedAttempts ?? 10) - (latest.failedAttempts ?? 0)
                )
              : null;
          setError(
            rem !== null
              ? t("vault.invalidPasswordRemaining", { remaining: rem })
              : t("vault.invalidPasswordNoLimit")
          );
        }
      } else {
        setError(raw);
      }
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
    <div className="fixed inset-0 z-[180] flex items-center justify-center bg-zinc-950 px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]">
      <div className="w-full max-w-sm rounded-3xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl space-y-5">
        <div className="flex flex-col items-center text-center gap-2.5">
          <div className="relative">
            <img
              src={logoImg}
              alt="ZeroQuota"
              className="h-14 w-14 rounded-2xl shadow-lg object-cover"
            />
            <span className="absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full border-2 border-zinc-900 bg-emerald-500 text-zinc-950">
              <Lock className="h-3 w-3" />
            </span>
          </div>
          <div>
            <h1 className="text-lg font-semibold text-zinc-100">
              {t("vault.lockScreenTitle")}
            </h1>
            <p className="mt-1 text-xs text-zinc-400">
              {t("vault.lockScreenDesc")}
            </p>
          </div>
        </div>

        {webUnlockBlocked ? (
          <div className="rounded-2xl border border-rose-500/40 bg-rose-500/10 p-4 space-y-2 text-center">
            <ShieldAlert className="mx-auto h-7 w-7 text-rose-400" />
            <div className="text-sm font-semibold text-rose-200">
              {t("vault.webUnlockBlockedTitle")}
            </div>
            <p className="text-xs leading-relaxed text-rose-200/85">
              {t("vault.webUnlockBlockedDesc")}
            </p>
          </div>
        ) : webUnlockDisabled ? (
          <div className="rounded-2xl border border-amber-500/35 bg-amber-500/10 p-4 space-y-2 text-center">
            <Monitor className="mx-auto h-7 w-7 text-amber-400" />
            <div className="text-sm font-semibold text-amber-200">
              {t("vault.webUnlockDisabledTitle")}
            </div>
            <p className="text-xs leading-relaxed text-amber-200/85">
              {t("vault.webUnlockDisabledDesc")}
            </p>
          </div>
        ) : (
          <>
            {isCoolingDown && (
              <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
                <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  {t("vault.cooldownActiveBanner", {
                    time: formatCountdown(cooldownSecs),
                  })}
                </span>
              </div>
            )}

            <form onSubmit={(e) => void handleUnlock(e)} className="space-y-3">
              <div className="relative">
                <input
                  type={showPw ? "text" : "password"}
                  value={password}
                  autoFocus
                  disabled={busy || isCoolingDown}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError("");
                  }}
                  placeholder={t("vault.passwordPlaceholder")}
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3.5 py-2.5 pr-10 text-sm text-zinc-100 placeholder-zinc-500 outline-none focus:border-emerald-500/60 disabled:opacity-50"
                />
                <button
                  type="button"
                  onClick={() => setShowPw((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-lg p-1 text-zinc-400 hover:text-zinc-200 cursor-pointer transition-colors"
                  tabIndex={-1}
                >
                  {showPw ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>

              {error && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                  {error}
                </div>
              )}

              {failedAttempts > 0 && remainingAttempts !== null && (
                <div
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-[11px] ${
                    remainingAttempts <= 2
                      ? "border-rose-500/40 bg-rose-500/10 text-rose-200"
                      : "border-zinc-800 bg-zinc-950/80 text-zinc-300"
                  }`}
                >
                  <AlertTriangle
                    className={`h-3.5 w-3.5 shrink-0 ${
                      remainingAttempts <= 2 ? "text-rose-400" : "text-amber-400"
                    }`}
                  />
                  <span>
                    {isWeb
                      ? t("vault.webAttemptsRemainingHint", {
                          remaining: remainingAttempts,
                          max: effectiveMaxAttempts,
                        })
                      : t("vault.attemptsRemainingHint", {
                          remaining: remainingAttempts,
                          max: effectiveMaxAttempts,
                        })}
                  </span>
                </div>
              )}

              <button
                type="submit"
                disabled={busy || !password || isCoolingDown}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : isCoolingDown ? (
                  <Clock className="h-4 w-4" />
                ) : null}
                {isCoolingDown
                  ? t("vault.unlockWaitBtn", {
                      time: formatCountdown(cooldownSecs),
                    })
                  : t("vault.unlockBtn")}
              </button>
            </form>
          </>
        )}

        <div className="border-t border-zinc-800/80 pt-3 text-center">
          {isWeb ? (
            <p className="text-[11px] leading-relaxed text-zinc-500">
              {t("vault.webResetDesktopOnlyHint")}
            </p>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmReset(true)}
              className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] text-zinc-500 hover:text-rose-400 cursor-pointer transition-colors"
            >
              <Trash2 className="h-3 w-3" />
              {t("vault.forgotResetBtn")}
            </button>
          )}
        </div>
      </div>

      {!isWeb && (
        <ConfirmDialog
          open={confirmReset}
          title={t("vault.confirmResetTitle")}
          description={t("vault.confirmLockedResetDesc")}
          confirmLabel={t("vault.confirmResetBtn")}
          cancelLabel={t("common.no")}
          danger
          requireConfirmText={t("vault.confirmPhrase")}
          confirmPrompt={t("vault.confirmPhrasePrompt", {
            phrase: t("vault.confirmPhrase"),
          })}
          onCancel={() => setConfirmReset(false)}
          onConfirm={() => void handleReset()}
        />
      )}
    </div>
  );
}
