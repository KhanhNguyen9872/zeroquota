import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Check,
  CheckCircle2,
  CheckSquare,
  CopyCheck,
  HardDrive,
  Heart,
  Loader2,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatBytes, formatDate } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { useCloudDrag } from "../lib/useCloudDrag";
import type { DuplicateGroup, DuplicateScanResult, PhotoRecord } from "../lib/types";
import { CloudActionDock } from "../components/CloudActionDock";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Lightbox, type LightboxOriginRect } from "../components/Lightbox";
import { MediaThumb } from "../components/MediaThumb";

interface DuplicatesPageProps {
  isActive?: boolean;
  activeAccountEmail?: string;
  refreshSignal: number;
  onDuplicatesSummary?: (count: number, wastedBytes: number) => void;
  onChanged: () => void;
  onToast?: (msg: string) => void;
}

export function DuplicatesPage({
  isActive = true,
  activeAccountEmail = "",
  refreshSignal,
  onDuplicatesSummary,
  onChanged,
  onToast,
}: DuplicatesPageProps) {
  const { lang, t } = useI18n();
  const [result, setResult] = useState<DuplicateScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [lightboxPhotos, setLightboxPhotos] = useState<PhotoRecord[]>([]);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [lightboxOrigin, setLightboxOrigin] = useState<LightboxOriginRect | null>(null);
  const lastAccountRef = useRef(activeAccountEmail);
  const lastRefreshRef = useRef(refreshSignal);
  const scannedOnceRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const runScan = useCallback(async () => {
    setScanning(true);
    setError("");
    try {
      const res = await bridge.findDuplicatePhotos();
      setResult(res);
      setSelected(new Set());
      onDuplicatesSummary?.(res.totalDuplicateItems, res.totalWastedBytes);
    } catch (e) {
      setError(String(e));
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    const accountChanged = lastAccountRef.current !== activeAccountEmail;
    const refreshed = lastRefreshRef.current !== refreshSignal;
    if (accountChanged) {
      lastAccountRef.current = activeAccountEmail;
      scannedOnceRef.current = false;
      setResult(null);
      setSelected(new Set());
    }
    if (refreshed) {
      lastRefreshRef.current = refreshSignal;
    }
    if (!activeAccountEmail) {
      setResult(null);
      setSelected(new Set());
      return;
    }
    if (!scannedOnceRef.current) {
      scannedOnceRef.current = true;
      void runScan();
    }
  }, [isActive, activeAccountEmail, refreshSignal, runScan]);

  const groups = result?.groups ?? [];

  const rowVirtualizer = useVirtualizer({
    count: groups.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 220,
    overscan: 4,
  });

  const allItemsByKey = useMemo(() => {
    const map = new Map<string, PhotoRecord>();
    for (const g of groups) {
      for (const it of g.items) {
        map.set(it.mediaKey, it);
      }
    }
    return map;
  }, [groups]);

  const toggleSelect = (mediaKey: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(mediaKey)) next.delete(mediaKey);
      else next.add(mediaKey);
      return next;
    });
  };

  const selectAllExtras = () => {
    const next = new Set<string>();
    for (const g of groups) {
      for (const it of g.items) {
        if (it.mediaKey !== g.recommendedKeepKey) {
          next.add(it.mediaKey);
        }
      }
    }
    setSelected(next);
  };

  const handleTrashSelected = async () => {
    setConfirmTrash(false);
    const targets = Array.from(selected)
      .map((mk) => allItemsByKey.get(mk))
      .filter((x): x is PhotoRecord => Boolean(x && x.dedupKey));
    if (targets.length === 0) return;
    setBusy(true);
    setError("");
    try {
      await bridge.trashPhotos(
        targets.map((x) => x.dedupKey),
        targets.map((x) => x.mediaKey)
      );
      onToast?.(t("duplicates.trashedToast", { count: targets.length }));
      setSelected(new Set());
      onChanged();
      await runScan();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const { activeDrag, getCardDragProps, shouldSuppressClick } = useCloudDrag({
    enabled: groups.length > 0 && !busy,
    selectedKeys: selected,
    onSelectKey: (mk) => setSelected(new Set([mk])),
    onAddSelectedKey: (mk) =>
      setSelected((prev) => {
        if (prev.has(mk)) return prev;
        const next = new Set(prev);
        next.add(mk);
        return next;
      }),
    onDropAction: (actionId, keys) => {
      if (actionId === "trash" && keys.length > 0) {
        setSelected(new Set(keys));
        setConfirmTrash(true);
      }
    },
  });

  const reasonLabel = (reason: DuplicateGroup["reason"]) => {
    if (reason === "exact_hash") return t("duplicates.reason.exact_hash");
    if (reason === "same_file_size") return t("duplicates.reason.same_file_size");
    return t("duplicates.reason.same_resolution_time");
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-x-hidden">
      <div className="shrink-0 p-4 pb-3 sm:p-6 sm:pb-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-5">
          <div className="flex items-start gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
              <CopyCheck className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-semibold text-zinc-100 truncate">
                {t("duplicates.title")}
              </h2>
              <p className="mt-0.5 text-xs text-zinc-400">{t("duplicates.subtitle")}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={scanning || busy || !activeAccountEmail}
              onClick={() => void runScan()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} />
              {scanning ? t("duplicates.scanning") : t("duplicates.scanBtn")}
            </button>
            {groups.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={selectAllExtras}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                <CheckSquare className="h-3.5 w-3.5 text-emerald-400" />
                {t("duplicates.selectAllDupes")}
              </button>
            )}
            {selected.size > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmTrash(true)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-500 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-400 disabled:opacity-50 cursor-pointer"
              >
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                {t("duplicates.trashSelected", { count: selected.size })}
              </button>
            )}
          </div>
        </div>

        {result && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-zinc-300">
              {t("duplicates.groupsFound", { count: groups.length })}
            </span>
            <span className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-zinc-300">
              {t("duplicates.copiesCount", { count: result.totalDuplicateItems })}
            </span>
            <span className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 font-semibold text-amber-300">
              {t("duplicates.wastedSpace")}: {formatBytes(result.totalWastedBytes)}
            </span>
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
            {error}
          </div>
        )}
      </div>

      <div
        ref={scrollRef}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain px-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:px-6 sm:pb-8"
      >
        {scanning && !result ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 text-zinc-400">
            <Loader2 className="h-6 w-6 animate-spin text-emerald-400" />
            <span className="text-xs">{t("duplicates.scanning")}</span>
          </div>
        ) : groups.length === 0 ? (
          <div className="flex h-56 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-zinc-800 text-center px-6">
            <CheckCircle2 className="h-8 w-8 text-emerald-400/80" />
            <p className="text-sm font-semibold text-zinc-200">{t("duplicates.emptyTitle")}</p>
            <p className="text-xs text-zinc-500 max-w-sm">{t("duplicates.emptyDesc")}</p>
          </div>
        ) : (
          <div
            style={{
              height: `${rowVirtualizer.getTotalSize()}px`,
              width: "100%",
              position: "relative",
            }}
          >
            {rowVirtualizer.getVirtualItems().map((vRow) => {
              const g = groups[vRow.index];
              if (!g) return null;
              return (
                <div
                  key={g.id}
                  data-index={vRow.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vRow.start}px)`,
                    paddingBottom: "14px",
                  }}
                >
                  <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-3.5 sm:p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-semibold text-sky-300">
                          {reasonLabel(g.reason)}
                        </span>
                        <span className="text-zinc-400 tabular-nums">
                          {g.items.length} × {g.items[0]?.filename || "—"}
                        </span>
                      </div>
                      {g.reclaimableBytes > 0 && (
                        <span className="font-semibold text-amber-300 tabular-nums">
                          {formatBytes(g.reclaimableBytes)}
                        </span>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                      {g.items.map((it, idx) => {
                        const isKeep = it.mediaKey === g.recommendedKeepKey;
                        const checked = selected.has(it.mediaKey);
                        return (
                          <div
                            key={it.mediaKey}
                            {...getCardDragProps({
                              key: it.mediaKey,
                              label: it.filename || it.mediaKey,
                              thumbKey: it.mediaKey,
                              isVideo: it.isVideo,
                              takesUpSpace: Boolean(it.takesUpSpace),
                            })}
                            onClick={() => {
                              if (shouldSuppressClick()) return;
                              toggleSelect(it.mediaKey);
                            }}
                            className={`flex items-center gap-3 rounded-xl border p-2.5 cursor-pointer transition zq-card-lift ${
                              checked
                                ? "border-rose-500/60 bg-rose-500/10"
                                : isKeep
                                ? "border-emerald-500/40 bg-emerald-500/5"
                                : "border-zinc-800 bg-zinc-900/50 hover:border-zinc-700"
                            }`}
                          >
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleSelect(it.mediaKey);
                              }}
                              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition cursor-pointer ${
                                checked
                                  ? "border-rose-400 bg-rose-500 text-white"
                                  : "border-zinc-600 bg-zinc-900 text-transparent"
                              }`}
                            >
                              <Check className="h-3 w-3" />
                            </button>

                            <MediaThumb
                              mediaKey={it.mediaKey}
                              isVideo={it.isVideo}
                              size="md"
                              alt={it.filename}
                              onClick={(e) => {
                                e.stopPropagation();
                                const r = e.currentTarget.getBoundingClientRect();
                                setLightboxPhotos(g.items);
                                setLightboxOrigin({
                                  left: r.left,
                                  top: r.top,
                                  width: r.width,
                                  height: r.height,
                                });
                                setLightboxIdx(idx);
                              }}
                            />

                            <div className="min-w-0 flex-1 space-y-0.5 text-[11px]">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="truncate font-medium text-zinc-100">
                                  {it.filename || it.mediaKey}
                                </span>
                                {isKeep && (
                                  <span className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                                    {t("duplicates.keepBadge")}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-zinc-400">
                                <span>{formatBytes(it.spaceTaken > 0 ? it.spaceTaken : it.sizeBytes)}</span>
                                {it.resWidth > 0 && it.resHeight > 0 && (
                                  <span>
                                    {it.resWidth}×{it.resHeight}
                                  </span>
                                )}
                                {it.takesUpSpace && (
                                  <span className="inline-flex items-center gap-0.5 text-amber-300 font-medium">
                                    <HardDrive className="h-2.5 w-2.5" />
                                    {formatBytes(it.spaceTaken || it.sizeBytes)}
                                  </span>
                                )}
                                {it.isFavorite && (
                                  <Heart className="h-2.5 w-2.5 fill-rose-400 text-rose-400" />
                                )}
                              </div>
                              {it.timestampMs > 0 && (
                                <div className="text-[10px] text-zinc-500 truncate">
                                  {formatDate(it.timestampMs, lang)}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {lightboxIdx !== null && lightboxPhotos[lightboxIdx] && (
        <Lightbox
          photos={lightboxPhotos}
          currentIndex={lightboxIdx}
          originRect={lightboxOrigin}
          onNavigate={setLightboxIdx}
          onClose={() => setLightboxIdx(null)}
          onChanged={() => {
            onChanged();
            void runScan();
          }}
          onToast={onToast}
        />
      )}

      <ConfirmDialog
        open={confirmTrash}
        title={t("duplicates.confirmTrashTitle", { count: selected.size })}
        description={t("duplicates.confirmTrashDesc")}
        confirmLabel={t("photos.moveToTrash")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmTrash(false)}
        onConfirm={() => void handleTrashSelected()}
      />

      <CloudActionDock
        drag={activeDrag}
        actions={[
          {
            id: "trash",
            label: t("drag.trash"),
            icon: <Trash2 className="h-4 w-4" />,
            tone: "rose",
          },
        ]}
      />
    </div>
  );
}
