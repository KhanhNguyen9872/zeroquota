import { useEffect, useState } from "react";
import { FolderPlus, Plus, X } from "lucide-react";
import { bridge } from "../lib/bridge";
import { useI18n } from "../lib/i18n";
import type { AlbumRecord } from "../lib/types";

interface AddToAlbumModalProps {
  open: boolean;
  mediaKeys: string[];
  onClose: () => void;
  onAdded: (albumName: string) => void;
}

export function AddToAlbumModal({
  open,
  mediaKeys,
  onClose,
  onAdded,
}: AddToAlbumModalProps) {
  const { t } = useI18n();
  const [albums, setAlbums] = useState<AlbumRecord[]>([]);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setNewName("");
    setError("");
    bridge.listAlbums().then(setAlbums).catch(() => {});
  }, [open]);

  useEffect(() => {
    if (!open || busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  const addExisting = async (album: AlbumRecord) => {
    setBusy(true);
    setError("");
    try {
      await bridge.addToAlbum(mediaKeys, album.albumKey);
      onAdded(album.title);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const createAndAdd = async () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    setBusy(true);
    setError("");
    try {
      await bridge.addToAlbum(mediaKeys, undefined, trimmed);
      onAdded(trimmed);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="zq-animate-fade fixed inset-0 z-[90] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="zq-animate-scale w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950 p-5 shadow-2xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FolderPlus className="h-4 w-4 text-emerald-400" />
            <h3 className="text-sm font-semibold text-zinc-100">
              {t("addAlbum.title", { count: mediaKeys.length })}
            </h3>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-300">
            {error}
          </div>
        )}

        <div className="flex items-center gap-2">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && createAndAdd()}
            placeholder={t("addAlbum.placeholder")}
            className="flex-1 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
          />
          <button
            onClick={createAndAdd}
            disabled={busy || !newName.trim()}
            className="flex items-center gap-1 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" /> {t("common.create")}
          </button>
        </div>

        <div className="max-h-60 overflow-y-auto divide-y divide-zinc-800/70 rounded-xl border border-zinc-800">
          {albums.length === 0 ? (
            <div className="p-4 text-center text-xs text-zinc-500">
              {t("addAlbum.empty")}
            </div>
          ) : (
            albums.map((alb) => (
              <button
                key={alb.albumKey}
                disabled={busy}
                onClick={() => addExisting(alb)}
                className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs hover:bg-zinc-900 disabled:opacity-50 cursor-pointer"
              >
                <span className="truncate font-medium text-zinc-200">{alb.title}</span>
                <span className="text-[11px] text-zinc-500 shrink-0 ml-2">
                  {t("addAlbum.itemsCount", { count: alb.itemCount })}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
