import { useState } from "react";
import { AlertTriangle, Database, FolderOpen, HardDrive, KeyRound, Loader2, ShieldAlert, Trash2, X } from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { formatBytes } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { UndecryptableItem, VaultStatus } from "../lib/types";

interface VaultRecoveryModalProps {
  open: boolean;
  status: VaultStatus;
  onDismiss: () => void;
  onDiscarded: (nextStatus: VaultStatus, discardedFiles: number, discardedBytes: number) => void;
}

function kindIcon(kind: UndecryptableItem["kind"]) {
  switch (kind) {
    case "database":
      return <Database className="h-4 w-4 text-rose-400 shrink-0" />;
    case "credentials":
    case "web_sessions":
      return <KeyRound className="h-4 w-4 text-amber-400 shrink-0" />;
    default:
      return <HardDrive className="h-4 w-4 text-sky-400 shrink-0" />;
  }
}

export function VaultRecoveryModal({
  open,
  status,
  onDismiss,
  onDiscarded,
}: VaultRecoveryModalProps) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [typedConfirm, setTypedConfirm] = useState("");

  if (!open || !status.recovery?.pending) return null;

  const confirmPhrase = t("vault.confirmPhrase");
  const canDiscard =
    typedConfirm.trim().toLocaleLowerCase() === confirmPhrase.trim().toLocaleLowerCase();

  const items = status.recovery.items ?? [];
  const totalBytes = items.reduce((acc, it) => acc + (it.sizeBytes || 0), 0);

  const labelForKind = (it: UndecryptableItem) => {
    switch (it.kind) {
      case "database":
        return t("vault.recoveryKindDb");
      case "credentials":
        return t("vault.recoveryKindCreds");
      case "web_sessions":
        return t("vault.recoveryKindSessions");
      case "cache":
        return t("vault.recoveryKindCache", { count: it.count });
      default:
        return it.label;
    }
  };

  const handleDiscard = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await bridge.discardUndecryptableData();
      onDiscarded(res.status, res.discardedFiles, res.discardedBytes);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[175] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      <div className="zq-animate-scale w-full max-w-md rounded-2xl border border-amber-500/35 bg-zinc-950 p-5 shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-amber-500/35 bg-amber-500/15 text-amber-400">
              <ShieldAlert className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-semibold text-zinc-100">
                {t("vault.recoveryTitle")}
              </h3>
              <p className="mt-1 text-xs text-zinc-400 leading-relaxed">
                {status.recovery.keyRegenerated
                  ? t("vault.recoveryKeyLostDesc")
                  : t("vault.recoveryCorruptDesc")}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onDismiss}
            className="rounded-lg p-1 text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200 cursor-pointer"
            aria-label={t("common.close")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
          {items.map((it) => (
            <div
              key={`${it.kind}:${it.path}`}
              className="flex items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/70 px-3 py-2 text-xs"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                {kindIcon(it.kind)}
                <div className="min-w-0">
                  <div className="font-medium text-zinc-100 truncate">{labelForKind(it)}</div>
                  <div className="text-[10px] text-zinc-500 truncate" title={it.path}>
                    {it.label}
                  </div>
                </div>
              </div>
              <span className="shrink-0 font-mono text-[11px] text-zinc-300 tabular-nums">
                {formatBytes(it.sizeBytes)}
              </span>
            </div>
          ))}
        </div>

        <div className="flex items-start gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{t("vault.recoveryCloudSafeNote", { size: formatBytes(totalBytes) })}</span>
        </div>

        <div className="space-y-2 rounded-xl border border-rose-500/25 bg-rose-500/5 p-3">
          <label className="block text-[11px] leading-relaxed text-zinc-300">
            {t("vault.confirmPhrasePrompt", { phrase: confirmPhrase })}
          </label>
          <input
            type="text"
            value={typedConfirm}
            disabled={busy}
            onChange={(e) => setTypedConfirm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canDiscard && !busy) {
                e.preventDefault();
                void handleDiscard();
              }
            }}
            placeholder={confirmPhrase}
            className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-rose-500/60 disabled:opacity-50"
          />
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {error}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {isTauri() && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void bridge.openDataDir()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
            >
              <FolderOpen className="h-3.5 w-3.5 text-zinc-400" />
              {t("vault.recoveryOpenFolder")}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={onDismiss}
            className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
          >
            {t("vault.recoveryLaterBtn")}
          </button>
          <button
            type="button"
            disabled={busy || !canDiscard}
            onClick={() => void handleDiscard()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-400 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-amber-300 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed zq-press"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
            {t("vault.recoveryDiscardBtn")}
          </button>
        </div>
      </div>
    </div>
  );
}
