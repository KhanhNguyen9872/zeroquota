import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2, Shield, ShieldOff } from "lucide-react";
import logoImg from "../assets/logo.png";
import { formatBytes } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { VaultMigrationStatus } from "../lib/types";
import { useAnimatedPresence } from "../lib/useAnimatedPresence";

interface VaultMigrationScreenProps {
  status: VaultMigrationStatus | null;
}

export function VaultMigrationScreen({ status }: VaultMigrationScreenProps) {
  const { t } = useI18n();
  const [holdingDone, setHoldingDone] = useState(false);
  const wasActiveRef = useRef(false);

  const isActive = Boolean(status?.active);

  useEffect(() => {
    if (isActive) {
      wasActiveRef.current = true;
      setHoldingDone(false);
      return;
    }
    if (wasActiveRef.current && status?.phase === "done") {
      setHoldingDone(true);
      const timer = window.setTimeout(() => {
        setHoldingDone(false);
        wasActiveRef.current = false;
      }, 450);
      return () => window.clearTimeout(timer);
    }
    wasActiveRef.current = false;
    setHoldingDone(false);
  }, [isActive, status?.phase]);

  const shouldShow = isActive || holdingDone;
  const { mounted, visible } = useAnimatedPresence(shouldShow, 240);

  if (!mounted || !status) return null;

  const isDecrypt = status.direction === "decrypt" || status.phase === "decrypting";
  const isDone = !isActive && status.phase === "done";
  const pct = isDone ? 100 : Math.max(0, Math.min(100, status.percent || 0));

  const title = isDecrypt
    ? isDone
      ? t("vault.decryptDoneTitle")
      : t("vault.decryptTitle")
    : isDone
      ? t("vault.migrationDoneTitle")
      : t("vault.migrationTitle");

  const desc = isDecrypt ? t("vault.decryptDesc") : t("vault.migrationDesc");

  const progressLabel = isDone
    ? isDecrypt
      ? t("vault.decryptDoneLabel")
      : t("vault.migrationDoneLabel")
    : isDecrypt
      ? t("vault.decryptProgressFiles", {
          done: status.processedFiles.toLocaleString(),
          total: status.totalFiles.toLocaleString(),
        })
      : t("vault.migrationProgressFiles", {
          done: status.processedFiles.toLocaleString(),
          total: status.totalFiles.toLocaleString(),
        });

  return (
    <div
      className={`fixed inset-0 z-[178] flex items-center justify-center bg-zinc-950 px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] transition-opacity duration-[240ms] ease-out ${
        visible ? "opacity-100" : "opacity-0 pointer-events-none"
      }`}
      role="status"
      aria-live="polite"
    >
      <div
        className={`w-full max-w-sm rounded-3xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl space-y-5 transition-[transform,opacity] duration-[240ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
          visible ? "scale-100 translate-y-0 opacity-100" : "scale-95 translate-y-2 opacity-0"
        }`}
      >
        <div className="flex flex-col items-center text-center gap-3">
          <div className="relative">
            <img
              src={logoImg}
              alt="ZeroQuota"
              className="h-14 w-14 rounded-2xl shadow-lg object-cover"
            />
            <span
              className={`absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full border-2 border-zinc-900 ${
                isDone
                  ? "bg-emerald-500 text-zinc-950"
                  : isDecrypt
                    ? "bg-amber-400 text-zinc-950"
                    : "bg-emerald-500 text-zinc-950"
              }`}
            >
              {isDone ? (
                <CheckCircle2 className="h-3.5 w-3.5" />
              ) : isDecrypt ? (
                <ShieldOff className="h-3 w-3" />
              ) : (
                <Shield className="h-3 w-3" />
              )}
            </span>
          </div>
          <div>
            <h1 className="text-base font-semibold text-zinc-100">{title}</h1>
            <p className="mt-1 text-xs leading-relaxed text-zinc-400">{desc}</p>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="inline-flex items-center gap-1.5 font-medium text-zinc-200">
              {!isDone && (
                <Loader2
                  className={`h-3.5 w-3.5 animate-spin ${
                    isDecrypt ? "text-amber-400" : "text-emerald-400"
                  }`}
                />
              )}
              {progressLabel}
            </span>
            <span
              className={`font-mono text-xs font-semibold tabular-nums ${
                isDecrypt && !isDone ? "text-amber-400" : "text-emerald-400"
              }`}
            >
              {pct}%
            </span>
          </div>

          <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800">
            <div
              className={`h-full rounded-full transition-all duration-150 ${
                isDecrypt && !isDone
                  ? "bg-gradient-to-r from-amber-500 to-orange-400"
                  : "bg-gradient-to-r from-emerald-500 to-teal-400"
              }`}
              style={{ width: `${Math.max(pct, isDone ? 100 : 4)}%` }}
            />
          </div>

          {status.totalBytes > 0 && (
            <div className="flex items-center justify-between text-[11px] font-mono text-zinc-500 tabular-nums">
              <span>{formatBytes(isDone ? status.totalBytes : status.processedBytes)}</span>
              <span>{formatBytes(status.totalBytes)}</span>
            </div>
          )}
        </div>

        <p className="text-center text-[11px] text-zinc-500">{t("vault.migrationKeepOpen")}</p>
      </div>
    </div>
  );
}
