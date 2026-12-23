import { useEffect, useState } from "react";
import {
  Calendar,
  CheckCircle2,
  Crown,
  ExternalLink,
  HardDrive,
  RefreshCw,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, resolveQuotaBar } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { QuotaDetails, StorageQuota } from "../lib/types";
import { QuotaProgressBar } from "./QuotaProgressBar";

interface QuotaModalProps {
  open: boolean;
  accountEmail?: string;
  initialDetails?: QuotaDetails | null;
  liveQuota?: StorageQuota | null;
  spaceConsumingCount: number;
  spaceConsumingBytes: number;
  onClose: () => void;
  onLoaded?: (d: QuotaDetails, isRefresh?: boolean) => void;
  onOpenReclaimer: () => void;
}

function formatExpiry(sec: number, lang: "en" | "vi"): string {
  return new Date(sec * 1000).toLocaleDateString(lang === "vi" ? "vi-VN" : "en-GB", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

export function QuotaModal({
  open,
  accountEmail,
  initialDetails = null,
  liveQuota = null,
  spaceConsumingCount,
  spaceConsumingBytes,
  onClose,
  onLoaded,
  onOpenReclaimer,
}: QuotaModalProps) {
  const { lang, t } = useI18n();
  const [details, setDetails] = useState<QuotaDetails | null>(initialDetails);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setDetails(initialDetails);
  }, [initialDetails, accountEmail]);

  const load = async (refresh = false) => {
    setLoading(true);
    setError("");
    try {
      const res = await bridge.getQuotaDetails(refresh, accountEmail);
      setDetails(res);
      if (onLoaded) onLoaded(res, refresh);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void load(false);
  }, [open, accountEmail]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const effectiveQuota: StorageQuota = liveQuota ?? {
    totalUsed: details?.usedBytes || 0,
    totalAvailable: details?.totalBytes || 0,
    usedByGphotos: details?.services.find((s) => s.code === 3)?.bytes ?? 0,
  };
  const quotaBar = resolveQuotaBar(effectiveQuota, details);
  const total = quotaBar.totalBytes;
  const remainingBytes = Math.max(0, total - quotaBar.usedBytes);
  const reconciledByCode = new Map(quotaBar.segments.map((seg) => [seg.code, seg]));
  const modalServices = details
    ? details.services.map((s) => {
        const rec = reconciledByCode.get(s.code);
        const bytes = quotaBar.stale ? rec?.bytes ?? 0 : Math.max(0, s.bytes);
        const percent = total > 0 ? (bytes / total) * 100 : 0;
        return {
          ...s,
          bytes,
          label: formatBytes(bytes),
          percent,
        };
      })
    : [];

  return (
    <div
      className="zq-animate-fade fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-6 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="zq-animate-scale flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
              <HardDrive className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
                {t("quota.title")}
              </h2>
              {details && (
                <p className="text-[11px] text-zinc-400 truncate">
                  {details.ownerName ? `${details.ownerName} · ` : ""}
                  {details.accountEmail}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => load(true)}
              disabled={loading}
              className="rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-zinc-300 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              title={t("common.refresh")}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              onClick={onClose}
              className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
              {error}
            </div>
          )}

          {loading && !details ? (
            <div className="space-y-4">
              <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
                <div className="flex justify-between">
                  <div className="h-7 w-40 rounded-lg zq-skeleton" />
                  <div className="h-5 w-24 rounded-lg zq-skeleton" />
                </div>
                <div className="h-3 w-full rounded-full zq-skeleton" />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-16 rounded-xl border border-zinc-800 zq-skeleton" />
                ))}
              </div>
              <div className="h-28 rounded-2xl border border-zinc-800 zq-skeleton" />
            </div>
          ) : details ? (
            <>
              {/* Total Storage Summary */}
              <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <span className="text-xl sm:text-2xl font-bold text-zinc-100 tabular-nums">
                      {formatBytes(quotaBar.usedBytes)}
                    </span>
                    <span className="ml-2 text-xs text-zinc-400">
                      {t("quota.usedOf", { total: formatBytes(total) })}
                    </span>
                  </div>
                  <span className="text-xs font-medium text-emerald-400 tabular-nums">
                    {t("quota.free", { size: formatBytes(remainingBytes) })}
                  </span>
                </div>

                {/* Proportional multi-segment progress bar */}
                <QuotaProgressBar
                  totalBytes={total}
                  usedBytes={quotaBar.usedBytes}
                  segments={quotaBar.segments}
                  heightClass="h-3"
                />

                {details.source === "gphotos_fallback" && (
                  <p className="text-[11px] text-amber-300/90">
                    {t("quota.fallbackNote")}
                  </p>
                )}
              </div>

              {/* Per-service breakdown */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {modalServices.map((s) => (
                  <div
                    key={s.code}
                    className="flex items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3.5"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className="h-3 w-3 rounded-full shrink-0"
                        style={{ backgroundColor: s.colorHex }}
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-zinc-100 truncate">
                          {s.name}
                        </div>
                        <div className="text-[11px] text-zinc-500 tabular-nums">
                          {s.bytes <= 0
                            ? "0%"
                            : s.percent < 0.01
                              ? "<0.01%"
                              : `${s.percent.toFixed(s.percent < 1 ? 2 : 1)}%`}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs font-semibold text-zinc-200 tabular-nums">{s.label}</span>
                      {s.manageUrl && (
                        <a
                          href={s.manageUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-zinc-500 hover:text-zinc-200"
                          title={t("quota.openService", { name: s.name })}
                        >
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {/* Google One Plan Card */}
              {details.plan && (
                <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-4 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
                        <Crown className="h-5 w-5" />
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-zinc-100">
                          {details.plan.planName}
                        </div>
                        <div className="text-[11px] text-zinc-400">
                          {details.plan.priceLabel || details.plan.tierLabel} ·{" "}
                          <span className="font-mono text-[10px] text-zinc-500">
                            {details.plan.skuId}
                          </span>
                        </div>
                      </div>
                    </div>
                    {details.plan.expiresAtSec && (
                      <div className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-zinc-950/60 px-2.5 py-1.5 text-[11px] text-emerald-300">
                        <Calendar className="h-3.5 w-3.5" />
                        <span>{t("quota.expires", { date: formatExpiry(details.plan.expiresAtSec, lang) })}</span>
                      </div>
                    )}
                  </div>

                  {details.plan.benefits.length > 0 && (
                    <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1 text-[11px] text-zinc-300">
                      {details.plan.benefits.slice(0, 6).map((b, i) => (
                        <li key={i} className="flex items-start gap-1.5">
                          <CheckCircle2 className="h-3.5 w-3.5 mt-0.5 text-emerald-400 shrink-0" />
                          <span className="leading-snug">{b}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* Family Members */}
              {details.familyMembers.length > 0 && (
                <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-4 space-y-2.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                    <Users className="h-4 w-4 text-sky-400" />
                    {t("quota.familyGroup", { count: details.familyMembers.length })}
                  </div>
                  <div className="divide-y divide-zinc-800/70">
                    {details.familyMembers.map((m) => (
                      <div
                        key={m.email || m.name}
                        className="flex items-center justify-between gap-2 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="text-zinc-200 truncate">{m.name || m.email}</div>
                          {m.email && (
                            <div className="text-[11px] text-zinc-500 truncate">{m.email}</div>
                          )}
                        </div>
                        <span className="text-zinc-300 font-medium shrink-0">{m.label}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Reclaim CTA if space-consuming items exist */}
              {spaceConsumingCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs">
                  <span className="text-amber-200">
                    <strong>{spaceConsumingCount}</strong>{" "}
                    {t("quota.reclaimBannerBefore", { size: formatBytes(spaceConsumingBytes) })}
                  </span>
                  <button
                    onClick={() => {
                      onClose();
                      onOpenReclaimer();
                    }}
                    className="flex items-center gap-1.5 rounded-lg bg-amber-400 px-3 py-1.5 font-semibold text-zinc-950 hover:bg-amber-300 cursor-pointer"
                  >
                    <Sparkles className="h-3.5 w-3.5" /> {t("quota.openReclaimer")}
                  </button>
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
