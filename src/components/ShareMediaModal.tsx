import { useEffect, useState } from "react";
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
import type { ShareExpiry, ShareProvider, ShareUploadResult } from "../lib/types";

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
  maxMb: number;
  descKey: string;
  defaultExpiry: ShareExpiry;
  expiries: { id: ShareExpiry; labelKey: string }[];
}

const PROVIDERS: ProviderConfig[] = [
  {
    id: "litterbox",
    name: "Litterbox",
    domain: "litterbox.catbox.moe",
    maxMb: 200,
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
    maxMb: 200,
    descKey: "share.providerCatboxDesc",
    defaultExpiry: "never",
    expiries: [],
  },
  {
    id: "temp_sh",
    name: "temp.sh",
    domain: "temp.sh",
    maxMb: 200,
    descKey: "share.providerTempShDesc",
    defaultExpiry: "default",
    expiries: [],
  },
  {
    id: "tmpfiles",
    name: "tmpfiles.org",
    domain: "tmpfiles.org",
    maxMb: 100,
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
    maxMb: 100,
    descKey: "share.providerUguuDesc",
    defaultExpiry: "default",
    expiries: [],
  },
  {
    id: "pomf",
    name: "Pomf (lain.la)",
    domain: "pomf2.lain.la",
    maxMb: 100,
    descKey: "share.providerPomfDesc",
    defaultExpiry: "never",
    expiries: [],
  },
  {
    id: "quax",
    name: "qu.ax",
    domain: "qu.ax",
    maxMb: 100,
    descKey: "share.providerQuaxDesc",
    defaultExpiry: "never",
    expiries: [],
  },
];

export function ShareMediaModal({ target, onClose, onToast }: ShareMediaModalProps) {
  const { t } = useI18n();
  const [step, setStep] = useState<"provider" | "expiry">("provider");
  const [providerId, setProviderId] = useState<ShareProvider>("litterbox");
  const [expiry, setExpiry] = useState<ShareExpiry>("24h");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ShareUploadResult | null>(null);
  const [copied, setCopied] = useState(false);

  const provider = PROVIDERS.find((p) => p.id === providerId) ?? PROVIDERS[0];
  const supportsExpiry = provider.expiries.length > 0;

  useEffect(() => {
    if (!target) return;
    setStep("provider");
    setError("");
    setResult(null);
    setCopied(false);
  }, [target]);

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
    if (busy) return;
    setBusy(true);
    setError("");
    setResult(null);
    setCopied(false);
    try {
      const res = await bridge.shareMedia({
        mediaKey: target.mediaKey || null,
        localPath: target.localPath || null,
        filename: target.filename,
        provider: chosenProvider.id,
        expiry: chosenExpiry,
      });
      setResult(res);
      onToast?.(t("share.createdToast"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSelectProvider = (p: ProviderConfig) => {
    setProviderId(p.id);
    setExpiry(p.defaultExpiry);
    setError("");
    setResult(null);
  };

  const handlePrimaryAction = () => {
    if (step === "provider") {
      if (supportsExpiry) {
        setStep("expiry");
        return;
      }
      // Provider has no custom expiry options -> upload directly with its default!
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
              {typeof target.sizeBytes === "number" && target.sizeBytes > 0 && (
                <div className="text-[11px] text-zinc-500 tabular-nums">
                  {formatBytes(target.sizeBytes)}
                </div>
              )}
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
                  const selected = p.id === providerId;
                  const tooLarge =
                    typeof target.sizeBytes === "number" &&
                    target.sizeBytes > p.maxMb * 1024 * 1024;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      disabled={busy || tooLarge}
                      onClick={() => handleSelectProvider(p)}
                      className={`flex items-start justify-between gap-3 rounded-xl border p-3 text-left transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        selected
                          ? "border-emerald-500/60 bg-emerald-500/12"
                          : "border-zinc-800 bg-zinc-900/60 hover:bg-zinc-900"
                      }`}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-zinc-100">{p.name}</span>
                          <span className="font-mono text-[10px] text-zinc-500">
                            {p.domain}
                          </span>
                          <span className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-[9.5px] font-medium text-zinc-400">
                            ≤ {p.maxMb} MiB
                          </span>
                        </div>
                        <p className="text-[11px] text-zinc-400">
                          {t(p.descKey as never)}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                          p.expiries.length > 0
                            ? "border-sky-500/35 bg-sky-500/10 text-sky-300"
                            : "border-zinc-700 bg-zinc-950 text-zinc-400"
                        }`}
                      >
                        {p.expiries.length > 0
                          ? t("share.customExpiryBadge")
                          : t("share.directBadge")}
                      </span>
                    </button>
                  );
                })}
              </div>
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
              disabled={busy}
              onClick={handlePrimaryAction}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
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
