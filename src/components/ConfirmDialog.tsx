import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, X } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { useAnimatedPresence } from "../lib/useAnimatedPresence";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  requireConfirmText?: string;
  confirmPrompt?: string;
  requirePassword?: boolean;
  passwordLabel?: string;
  passwordPlaceholder?: string;
  onConfirm: (password?: string) => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  danger = true,
  requireConfirmText,
  confirmPrompt,
  requirePassword = false,
  passwordLabel,
  passwordPlaceholder,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  const { mounted, visible } = useAnimatedPresence(open, 190);
  const [typedConfirm, setTypedConfirm] = useState("");
  const [typedPassword, setTypedPassword] = useState("");

  useEffect(() => {
    if (!open) {
      setTypedConfirm("");
      setTypedPassword("");
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onCancel]);

  if (!mounted) return null;

  const expected = requireConfirmText?.trim() ?? "";
  const textMatches =
    !expected || typedConfirm.trim().toLocaleLowerCase() === expected.toLocaleLowerCase();
  const passwordReady = !requirePassword || typedPassword.length > 0;
  const canConfirm = textMatches && passwordReady;

  return createPortal(
    <div
      className={`fixed inset-0 z-[190] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm transition-opacity duration-[190ms] ease-out ${
        visible ? "opacity-100" : "opacity-0 pointer-events-none"
      }`}
      onClick={onCancel}
      role="dialog"
      aria-modal="true"
    >
      <div
        className={`w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950 p-5 shadow-2xl space-y-4 transition-[transform,opacity] duration-[200ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
          visible ? "scale-100 translate-y-0 opacity-100" : "scale-95 translate-y-2 opacity-0"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div
              className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                danger
                  ? "bg-rose-500/15 text-rose-400 border border-rose-500/30"
                  : "bg-amber-500/15 text-amber-400 border border-amber-500/30"
              }`}
            >
              <AlertTriangle className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-zinc-100">{title}</h3>
              <p className="mt-1 text-xs leading-relaxed text-zinc-400">{description}</p>
            </div>
          </div>
          <button
            onClick={onCancel}
            className="rounded-lg p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer zq-press"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {(requirePassword || expected) && (
          <div className="space-y-2.5 rounded-xl border border-rose-500/25 bg-rose-500/5 p-3">
            {requirePassword && (
              <div className="space-y-1.5">
                <label className="block text-[11px] font-medium text-zinc-300">
                  {passwordLabel || t("vault.currentPasswordPlaceholder")}
                </label>
                <input
                  type="password"
                  autoFocus
                  value={typedPassword}
                  onChange={(e) => setTypedPassword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && canConfirm) {
                      e.preventDefault();
                      onConfirm(typedPassword);
                    }
                  }}
                  placeholder={passwordPlaceholder || t("vault.currentPasswordPlaceholder")}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-rose-500/60"
                />
              </div>
            )}
            {expected && (
              <div className="space-y-1.5">
                <label className="block text-[11px] leading-relaxed text-zinc-300">
                  {confirmPrompt || expected}
                </label>
                <input
                  type="text"
                  autoFocus={!requirePassword}
                  value={typedConfirm}
                  onChange={(e) => setTypedConfirm(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && canConfirm) {
                      e.preventDefault();
                      onConfirm(typedPassword || undefined);
                    }
                  }}
                  placeholder={expected}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-rose-500/60"
                />
              </div>
            )}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer zq-press"
          >
            {cancelLabel || t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={!canConfirm}
            onClick={() => onConfirm(typedPassword || undefined)}
            className={`rounded-xl px-4 py-2 text-xs font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed zq-press ${
              danger
                ? "bg-rose-500 text-white hover:bg-rose-400"
                : "bg-emerald-500 text-zinc-950 hover:bg-emerald-400"
            }`}
          >
            {confirmLabel || t("common.confirm")}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
