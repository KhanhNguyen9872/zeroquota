import { useCallback, useEffect, useState } from "react";
import {
  Check,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { bridge } from "../lib/bridge";
import { formatDate, formatDuration } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { CloudMediaItem } from "../lib/types";
import { ConfirmDialog } from "../components/ConfirmDialog";

interface TrashPageProps {
  isActive?: boolean;
  activeAccountEmail: string;
  refreshSignal: number;
  onChanged: () => void;
  onToast?: (msg: string) => void;
}

export function TrashPage({
  isActive = true,
  activeAccountEmail,
  refreshSignal,
  onChanged,
  onToast,
}: TrashPageProps) {
  const { lang, t } = useI18n();
  const [items, setItems] = useState<CloudMediaItem[]>([]);
  const [nextPageId, setNextPageId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(new Set());
  const [confirmKind, setConfirmKind] = useState<null | "empty" | "delete" | "restore">(null);

  const loadPage = useCallback(
    async (pageId?: string | null, append = false) => {
      if (!activeAccountEmail) return;
      setLoading(true);
      setError("");
      try {
        const res = await bridge.listTrashItems(pageId);
        setItems((prev) => (append ? [...prev, ...res.items] : res.items));
        setNextPageId(res.nextPageId || null);
        if (!append) {
          setSelected(new Set());
          setBrokenThumbs(new Set());
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [activeAccountEmail]
  );

  useEffect(() => {
    if (isActive && activeAccountEmail) {
      void loadPage(null, false);
    }
  }, [isActive, activeAccountEmail, refreshSignal, loadPage]);

  const toggleSelect = (dedupKey: string | null) => {
    if (!dedupKey) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(dedupKey)) next.delete(dedupKey);
      else next.add(dedupKey);
      return next;
    });
  };

  const selectAll = () => {
    setSelected(new Set(items.map((i) => i.dedupKey).filter((k): k is string => Boolean(k))));
  };

  const handleRestore = async () => {
    const keys = Array.from(selected);
    if (keys.length === 0) return;
    setBusy(true);
    setError("");
    try {
      const n = await bridge.restoreTrashItems(keys);
      onToast?.(t("trash.restoredToast", { count: n }));
      setSelected(new Set());
      await loadPage(null, false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSelected = async () => {
    const keys = Array.from(selected);
    if (keys.length === 0) return;
    setBusy(true);
    setError("");
    try {
      const n = await bridge.deleteTrashPermanently(keys);
      onToast?.(t("trash.deletedToast", { count: n }));
      setSelected(new Set());
      await loadPage(null, false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleEmptyTrash = async () => {
    setBusy(true);
    setError("");
    try {
      const n = await bridge.emptyTrash();
      onToast?.(t("trash.emptiedToast", { count: n }));
      setSelected(new Set());
      await loadPage(null, false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-auto p-4 sm:p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-400">
            <Trash2 className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-zinc-100">{t("trash.title")}</h2>
            <p className="mt-0.5 text-xs text-zinc-400">{t("trash.subtitle")}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 border border-zinc-800">
            {t("trash.itemsCount", { count: items.length })}
          </span>
          <button
            onClick={() => void loadPage(null, false)}
            disabled={loading || busy}
            className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            {t("common.refresh")}
          </button>
          <button
            onClick={() => void bridge.openTrashWindow()}
            className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t("trash.openWeb")}
          </button>
          <button
            onClick={() => setConfirmKind("empty")}
            disabled={busy || loading || items.length === 0}
            className="flex items-center gap-1.5 rounded-xl bg-rose-500 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-400 disabled:opacity-50 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t("trash.emptyTrash")}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {items.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950 px-3.5 py-2.5 text-xs">
          <div className="flex items-center gap-2">
            <button
              onClick={selectAll}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              {t("reclaim.selectAll")}
            </button>
            <button
              onClick={() => setSelected(new Set())}
              disabled={selected.size === 0}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40 cursor-pointer"
            >
              {t("reclaim.clearSelection")}
            </button>
            {selected.size > 0 && (
              <span className="font-medium text-emerald-300">
                {t("photos.selectedCount", { count: selected.size })}
              </span>
            )}
          </div>
          {selected.size > 0 && (
            <div className="flex items-center gap-2">
              <button
                onClick={() => setConfirmKind("restore")}
                disabled={busy}
                className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t("trash.restoreSelected")}
              </button>
              <button
                onClick={() => setConfirmKind("delete")}
                disabled={busy}
                className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {t("trash.deleteSelected")}
              </button>
            </div>
          )}
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="flex items-center justify-center py-20">
          <Loader2 className="h-6 w-6 animate-spin text-emerald-400" />
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-950 py-20 text-center space-y-2">
          <Trash2 className="mx-auto h-8 w-8 text-zinc-600" />
          <div className="text-sm font-medium text-zinc-300">{t("trash.emptyTitle")}</div>
          <p className="text-xs text-zinc-500">{t("trash.emptyDesc")}</p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7 gap-3">
            {items.map((it) => {
              const dk = it.dedupKey || "";
              const checked = dk !== "" && selected.has(dk);
              const isVideo = (it.duration ?? 0) > 0;
              const thumbBroken = !it.thumb || brokenThumbs.has(it.mediaKey);
              return (
                <button
                  key={it.mediaKey}
                  type="button"
                  onClick={() => toggleSelect(it.dedupKey)}
                  className={`group relative aspect-square overflow-hidden rounded-xl border text-left transition cursor-pointer ${
                    checked
                      ? "border-emerald-400 ring-2 ring-emerald-400/40"
                      : "border-zinc-800 bg-zinc-900 hover:border-zinc-600"
                  }`}
                >
                  {!thumbBroken ? (
                    <img
                      src={bridge.thumbProxyUrl(it.mediaKey, 280, 280, true)}
                      alt=""
                      loading="lazy"
                      onError={() =>
                        setBrokenThumbs((prev) => {
                          if (prev.has(it.mediaKey)) return prev;
                          const next = new Set(prev);
                          next.add(it.mediaKey);
                          return next;
                        })
                      }
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-zinc-900 text-zinc-500">
                      {isVideo ? <Film className="h-6 w-6 text-sky-400" /> : <ImageIcon className="h-6 w-6" />}
                    </div>
                  )}
                  <div
                    className={`absolute left-2 top-2 flex h-5 w-5 items-center justify-center rounded-full border transition ${
                      checked
                        ? "border-emerald-400 bg-emerald-500 text-zinc-950"
                        : "border-white/60 bg-black/40 text-transparent group-hover:text-white/60"
                    }`}
                  >
                    <Check className="h-3 w-3" />
                  </div>
                  {isVideo && (
                    <span className="absolute right-2 top-2 flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
                      <Film className="h-2.5 w-2.5" />
                      {formatDuration(it.duration ?? 0)}
                    </span>
                  )}
                  {it.timestamp && (
                    <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-2 pb-1.5 pt-4 text-[10px] text-zinc-200 truncate">
                      {formatDate(it.timestamp, lang)}
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          {nextPageId && (
            <div className="flex justify-center pt-2">
              <button
                onClick={() => void loadPage(nextPageId, true)}
                disabled={loading}
                className="flex items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {t("reclaim.loadMore")}
              </button>
            </div>
          )}
        </>
      )}

      <ConfirmDialog
        open={confirmKind === "restore"}
        title={t("trash.confirmRestoreTitle", { count: selected.size })}
        description={t("trash.confirmRestoreDesc")}
        confirmLabel={t("trash.restoreSelected")}
        cancelLabel={t("common.no")}
        danger={false}
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          await handleRestore();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "delete"}
        title={t("trash.confirmDeleteTitle", { count: selected.size })}
        description={t("trash.confirmDeleteDesc")}
        confirmLabel={t("trash.confirmDeleteBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          await handleDeleteSelected();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "empty"}
        title={t("trash.confirmEmptyTitle")}
        description={t("trash.confirmEmptyDesc")}
        confirmLabel={t("trash.confirmEmptyBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={async () => {
          setConfirmKind(null);
          await handleEmptyTrash();
        }}
      />
    </div>
  );
}
