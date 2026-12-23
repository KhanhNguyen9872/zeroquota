import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Clock,
  Copy,
  ExternalLink,
  Film,
  Globe,
  Image as ImageIcon,
  Loader2,
  Share2,
  X,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { copyTextToClipboard } from "../lib/clipboard";
import { formatBytes } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type {
  ShareExpiry,
  ShareProgressEvent,
  ShareProvider,
  ShareUploadResult,
} from "../lib/types";

export interface ShareMediaTarget {
  mediaKey?: string | null;
  localPath?: string | null;
  filename: string;
  isVideo?: boolean;
  sizeBytes?: number;
}

interface ShareMediaModalProps {
  target: ShareMediaTarget | null;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

interface ProviderConfig {
  id: ShareProvider;
  name: string;
  domain: string;
  maxBytes: number;
  limitLabel: string;
  descKey: string;
  defaultExpiry: ShareExpiry;
  expiries: { id: ShareExpiry; labelKey: string }[];
}

const PROVIDERS: ProviderConfig[] = [
  {
    id: "litterbox",
    name: "Litterbox",
    domain: "litterbox.catbox.moe",
    maxBytes: 1_000_000_000,
    limitLabel: "1 GB",
    descKey: "share.providerLitterboxDesc",
    defaultExpiry: "24h",
    expiries: [
      { id: "1h", labelKey: "share.exp1h" },
      { id: "12h", labelKey: "share.exp12h" },
      { id: "24h", labelKey: "share.exp24h" },
      { id: "72h", labelKey: "share.exp72h" },
    ],
  },
  {
    id: "catbox",
    name: "Catbox",
    domain: "catbox.moe",
    maxBytes: 200 * 1024 * 1024,
    limitLabel: "200 MiB",
    descKey: "share.providerCatboxDesc",
    defaultExpiry: "never",
    expiries: [],
  },
  {
    id: "temp_sh",
    name: "temp.sh",
    domain: "temp.sh",
    maxBytes: 4_000_000_000,
    limitLabel: "4 GB",
    descKey: "share.providerTempShDesc",
    defaultExpiry: "default",
    expiries: [],
  },
  {
    id: "tmpfiles",
    name: "tmpfiles.org",
    domain: "tmpfiles.org",
    maxBytes: 100_000_000,
    limitLabel: "100 MB",
    descKey: "share.providerTmpfilesDesc",
    defaultExpiry: "1h",
    expiries: [
      { id: "1h", labelKey: "share.exp1h" },
      { id: "6h", labelKey: "share.exp6h" },
      { id: "24h", labelKey: "share.exp24h" },
      { id: "48h", labelKey: "share.exp48h" },
    ],
  },
  {
    id: "uguu",
    name: "Uguu",
    domain: "uguu.se",
    maxBytes: 100_000_000,
    limitLabel: "100 MB",
    descKey: "share.providerUguuDesc",
    defaultExpiry: "default",
    expiries: [],
  },
  {
    id: "pomf",
    name: "Pomf (lain.la)",
    domain: "pomf2.lain.la",
    maxBytes: 512_000_000,
    limitLabel: "512 MB",
    descKey: "share.providerPomfDesc",
    defaultExpiry: "never",
    expiries: [],
  },
  {
    id: "quax",
    name: "qu.ax",
    domain: "qu.ax",
    maxBytes: 256_000_000,
    limitLabel: "256 MB",
    descKey: "share.providerQuaxDesc",
    defaultExpiry: "never",
    expiries: [],
  },
];

function createShareJobId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return `share_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function ShareMediaModal({ target, onClose, onToast }: ShareMediaModalProps) {
  const { t } = useI18n();
  const [step, setStep] = useState<"provider" | "expiry">("provider");
  const [providerId, setProviderId] = useState<ShareProvider>("litterbox");
  const [expiry, setExpiry] = useState<ShareExpiry>("24h");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ShareUploadResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [resolvedSize, setResolvedSize] = useState<number | null>(null);
  const [checkingSize, setCheckingSize] = useState(false);
  const [progress, setProgress] = useState<ShareProgressEvent | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  const effectiveSize =
    typeof target?.sizeBytes === "number" && target.sizeBytes > 0
      ? target.sizeBytes
      : resolvedSize;

  const provider = PROVIDERS.find((p) => p.id === providerId) ?? PROVIDERS[0];
  const supportsExpiry = provider.expiries.length > 0;
  const fittingProviders =
    effectiveSize !== null
      ? PROVIDERS.filter((p) => effectiveSize <= p.maxBytes)
      : PROVIDERS;
  const noProviderFits = effectiveSize !== null && fittingProviders.length === 0;
  const selectedTooLarge = effectiveSize !== null && effectiveSize > provider.maxBytes;

  useEffect(() => {
    if (!target) {
      unsubRef.current?.();
      unsubRef.current = null;
      activeJobIdRef.current = null;
      return;
    }
    setStep("provider");
    setError("");
    setResult(null);
    setCopied(false);
    setProgress(null);
    setResolvedSize(null);

    if (typeof target.sizeBytes === "number" && target.sizeBytes > 0) {
      setCheckingSize(false);
      return;
    }
    if (!target.mediaKey) {
      setCheckingSize(false);
      return;
    }
    let cancelled = false;
    setCheckingSize(true);
    bridge
      .getPhotoDetails(target.mediaKey)
      .then((details) => {
        if (cancelled) return;
        if (typeof details.sizeBytes === "number" && details.sizeBytes > 0) {
          setResolvedSize(details.sizeBytes);
        }
      })
      .catch(() => {
        // Fallback: server still enforces real provider size limits on download/upload.
      })
      .finally(() => {
        if (!cancelled) setCheckingSize(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target]);

  useEffect(() => {
    if (!target || effectiveSize === null) return;
    const current = PROVIDERS.find((p) => p.id === providerId) ?? PROVIDERS[0];
    if (effectiveSize > current.maxBytes) {
      const firstFit = PROVIDERS.find((p) => effectiveSize <= p.maxBytes);
      if (firstFit) {
        setProviderId(firstFit.id);
        setExpiry(firstFit.defaultExpiry);
        setStep("provider");
      }
    }
  }, [target, effectiveSize, providerId]);

  useEffect(() => {
    return () => {
      unsubRef.current?.();
      unsubRef.current = null;
      activeJobIdRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [target, busy, onClose]);

  if (!target) return null;

  const uploadWith = async (chosenProvider: ProviderConfig, chosenExpiry: ShareExpiry) => {
    if (busy || noProviderFits) return;
    if (effectiveSize !== null && effectiveSize > chosenProvider.maxBytes) return;
    const jobId = createShareJobId();
    activeJobIdRef.current = jobId;
    setBusy(true);
    setError("");
    setResult(null);
    setCopied(false);
    setProgress({
      jobId,
      phase: target.localPath ? "uploading" : "downloading",
      sentBytes: 0,
      totalBytes: effectiveSize ?? 0,
      percent: 0,
      speedBps: 0,
      provider: chosenProvider.domain,
      filename: target.filename,
    });
    let localUnsub: (() => void) | null = null;
    try {
      localUnsub = await bridge.subscribeEvents((kind, payload) => {
        if (kind !== "share:progress") return;
        const ev = payload as ShareProgressEvent;
        if (!ev || ev.jobId !== activeJobIdRef.current) return;
        setProgress(ev);
      });
      unsubRef.current = localUnsub;
    } catch {
      // Event stream failure shouldn't block the upload itself.
    }
    try {
      const res = await bridge.shareMedia({
        mediaKey: target.mediaKey || null,
        localPath: target.localPath || null,
        filename: target.filename,
        provider: chosenProvider.id,
        expiry: chosenExpiry,
        jobId,
      });
      setResult(res);
      onToast?.(t("share.createdToast"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (localUnsub) {
        localUnsub();
        if (unsubRef.current === localUnsub) unsubRef.current = null;
      }
      if (activeJobIdRef.current === jobId) activeJobIdRef.current = null;
      setBusy(false);
    }
  };

  const handleSelectProvider = (p: ProviderConfig) => {
    if (effectiveSize !== null && effectiveSize > p.maxBytes) return;
    setProviderId(p.id);
    setExpiry(p.defaultExpiry);
    setError("");
    setResult(null);
  };

  const handlePrimaryAction = () => {
    if (noProviderFits || selectedTooLarge) return;
    if (step === "provider") {
      if (supportsExpiry) {
        setStep("expiry");
        return;
      }
      void uploadWith(provider, provider.defaultExpiry);
      return;
    }
    void uploadWith(provider, expiry);
  };

  const handleCopy = async () => {
    if (!result?.url) return;
    const ok = await copyTextToClipboard(result.url);
    if (ok) {
      setCopied(true);
      onToast?.(t("share.copiedToast"));
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  const progressLabel = (() => {
    const host = progress?.provider || provider.domain;
    if (!progress || progress.phase === "downloading") {
      return t("share.downloadingCloud");
    }
    if (progress.phase === "uploading" && progress.totalBytes > 0 && progress.percent >= 100) {
      return t("share.waitingServer").replace("{host}", host);
    }
    return t("share.uploadingTo").replace("{host}", host);
  })();

  const indeterminate =
    !progress ||
    progress.totalBytes === 0 ||
    (progress.phase === "uploading" && progress.percent >= 100);

  return createPortal(
    <div
      className="fixed inset-0 z-[130] flex items-center justify-center bg-black/75 p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur-sm zq-animate-fade"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between gap-3 border-b border-zinc-800 px-4 py-3.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
              <Share2 className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-zinc-100 truncate">
                {t("share.title")}
              </h3>
              <p className="text-[11px] text-zinc-400 truncate">
                {step === "provider"
                  ? t("share.stepProvider")
                  : `${provider.name} · ${t("share.stepExpiry")}`}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label={t("common.close")}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-100 disabled:opacity-40 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-4 space-y-4 text-xs">
          <div className="flex items-center gap-2.5 rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-3 py-2.5">
            {target.isVideo ? (
              <Film className="h-4 w-4 shrink-0 text-sky-400" />
            ) : (
              <ImageIcon className="h-4 w-4 shrink-0 text-emerald-400" />
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium text-zinc-100">{target.filename}</div>
              {effectiveSize !== null ? (
                <div className="text-[11px] text-zinc-500 tabular-nums">
                  {formatBytes(effectiveSize)}
                </div>
              ) : checkingSize ? (
                <div className="flex items-center gap-1 text-[11px] text-zinc-500">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>{t("share.checkingSize")}</span>
                </div>
              ) : null}
            </div>
          </div>

          {step === "provider" ? (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 font-medium text-zinc-300">
                <Globe className="h-3.5 w-3.5 text-emerald-400" />
                <span>{t("share.providerLabel")}</span>
              </div>
              <div className="grid grid-cols-1 gap-2 max-h-[50dvh] overflow-y-auto pr-0.5">
                {PROVIDERS.map((p) => {
                  const tooLarge = effectiveSize !== null && effectiveSize > p.maxBytes;
                  const selected = !tooLarge && p.id === providerId;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      disabled={busy || tooLarge}
                      onClick={() => handleSelectProvider(p)}
                      className={`flex items-start justify-between gap-3 rounded-xl border p-3 text-left transition-colors ${
                        tooLarge
                          ? "border-zinc-800/70 bg-zinc-900/30 opacity-45 cursor-not-allowed"
                          : selected
                            ? "border-emerald-500/60 bg-emerald-500/12 cursor-pointer"
                            : "border-zinc-800 bg-zinc-900/60 hover:bg-zinc-900 cursor-pointer"
                      } disabled:opacity-45 disabled:cursor-not-allowed`}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-zinc-100">{p.name}</span>
                          <span className="font-mono text-[10px] text-zinc-500">
                            {p.domain}
                          </span>
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[9.5px] font-medium tabular-nums ${
                              tooLarge
                                ? "border-rose-500/35 bg-rose-500/10 text-rose-300"
                                : "border-zinc-700 bg-zinc-950 text-zinc-400"
                            }`}
                          >
                            ≤ {p.limitLabel}
                          </span>
                        </div>
                        <p className="text-[11px] text-zinc-400">
                          {t(p.descKey as never)}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                          tooLarge
                            ? "border-rose-500/35 bg-rose-500/10 text-rose-300"
                            : p.expiries.length > 0
                              ? "border-sky-500/35 bg-sky-500/10 text-sky-300"
                              : "border-zinc-700 bg-zinc-950 text-zinc-400"
                        }`}
                      >
                        {tooLarge
                          ? t("share.overLimitBadge")
                          : p.expiries.length > 0
                            ? t("share.customExpiryBadge")
                            : t("share.directBadge")}
                      </span>
                    </button>
                  );
                })}
              </div>
              {noProviderFits && (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
                  {t("share.noProviderFits")}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-zinc-300">
                  <Clock className="h-3.5 w-3.5 text-emerald-400" />
                  <span>{t("share.expiryLabel")}</span>
                </div>
                <span className="font-mono text-[10.5px] text-zinc-400">{provider.domain}</span>
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {provider.expiries.map((opt) => {
                  const active = expiry === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setExpiry(opt.id);
                        setResult(null);
                      }}
                      className={`rounded-lg border px-2 py-2.5 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                        active
                          ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                          : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-100"
                      }`}
                    >
                      {t(opt.labelKey as never)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {busy && (
            <div className="space-y-2 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="flex items-center gap-1.5 font-medium text-sky-200 truncate">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
                  <span className="truncate">{progressLabel}</span>
                </span>
                {progress && progress.totalBytes > 0 && (
                  <span className="shrink-0 font-mono font-semibold text-sky-200 tabular-nums">
                    {progress.percent}%
                  </span>
                )}
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-900/90">
                <div
                  className={`h-full rounded-full bg-sky-400 transition-[width] duration-150 ${
                    indeterminate ? "animate-pulse" : ""
                  }`}
                  style={{
                    width:
                      progress && progress.totalBytes > 0
                        ? `${Math.max(2, Math.min(100, progress.percent))}%`
                        : "100%",
                  }}
                />
              </div>
              <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono text-zinc-300 tabular-nums">
                <span>
                  {progress ? formatBytes(progress.sentBytes) : "0 B"}
                  {progress && progress.totalBytes > 0
                    ? ` / ${formatBytes(progress.totalBytes)}`
                    : ""}
                </span>
                <span>
                  {progress && progress.speedBps > 0
                    ? `${formatBytes(progress.speedBps)}/s`
                    : ""}
                </span>
              </div>
            </div>
          )}

          <p className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-200/90">
            {t("share.privacyNote")}
          </p>

          {error && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300 break-words">
              {error}
            </div>
          )}

          {result && (
            <div className="space-y-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3">
              <div className="flex items-center justify-between gap-2 text-[11px] text-emerald-300 font-semibold">
                <span>{t("share.readyLabel")}</span>
                <span className="font-mono text-[10px] text-emerald-200/80">
                  {result.provider} · {formatBytes(result.sizeBytes)}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  readOnly
                  value={result.url}
                  onFocus={(e) => e.currentTarget.select()}
                  className="min-w-0 flex-1 rounded-lg border border-emerald-500/30 bg-zinc-950 px-2.5 py-2 font-mono text-[11px] text-emerald-200 outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-emerald-500 px-2.5 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? t("settings.qrCopied") : t("common.copy")}
                </button>
                <button
                  type="button"
                  onClick={() => void bridge.openExternalUrl(result.url)}
                  title={t("share.openLink")}
                  aria-label={t("share.openLink")}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-emerald-500/35 bg-zinc-950 text-emerald-300 hover:bg-zinc-900 cursor-pointer"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-1">
            {step === "expiry" ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setStep("provider");
                  setError("");
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                {t("share.backBtn")}
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                {t("common.close")}
              </button>
            )}
            <button
              type="button"
              disabled={busy || noProviderFits || selectedTooLarge}
              onClick={handlePrimaryAction}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer zq-press"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : step === "provider" && supportsExpiry ? (
                <ArrowRight className="h-3.5 w-3.5" />
              ) : (
                <Share2 className="h-3.5 w-3.5" />
              )}
              {busy
                ? t("share.uploading")
                : step === "provider" && supportsExpiry
                  ? t("share.nextBtn")
                  : result
                    ? t("share.regenerateBtn")
                    : t("share.createBtn")}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
