import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  EyeOff,
  Film,
  HardDrive,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Lock,
  Maximize2,
  RefreshCw,
  ScanSearch,
  Search,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { formatBytes, formatDate } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { isDesktopViewport } from "../lib/viewport";
import {
  HEADER_HEIGHT,
  packJustifiedRows,
  ROW_GAP,
  targetRowHeightFor,
} from "../lib/justifiedLayout";
import type {
  CloudMediaItem,
  LockedFolderAccessStatus,
  LockedQuotaProbeProgress,
  LockedSyncProgress,
  PhotoRecord,
} from "../lib/types";
import { useCloudDrag } from "../lib/useCloudDrag";
import { CloudActionDock } from "../components/CloudActionDock";
import { Collapsible } from "../components/Collapsible";
import { ShareMediaModal, type ShareMediaTarget } from "../components/ShareMediaModal";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from "../components/ContextMenu";
import { InlineErrorAlert } from "../components/ErrorBanner";
import { JustifiedMediaTile } from "../components/JustifiedMediaTile";
import { Lightbox, type LightboxOriginRect } from "../components/Lightbox";

function lockedItemToPhotoRecord(item: CloudMediaItem, accountEmail: string): PhotoRecord {
  const ts = item.timestamp ?? item.creationTimestamp ?? 0;
  const isVideo = (item.duration ?? 0) > 0;
  const sz = item.size ?? 0;
  return {
    accountEmail,
    mediaKey: item.mediaKey,
    dedupKey: item.dedupKey || "",
    filename: item.fileName || item.mediaKey,
    thumbUrl: item.thumb || "",
    resWidth: item.resWidth ?? 0,
    resHeight: item.resHeight ?? 0,
    timestampMs: ts,
    timezoneOffsetMs: item.timezoneOffset ?? 0,
    creationTimestampMs: item.creationTimestamp ?? ts,
    sizeBytes: sz,
    takesUpSpace: item.takesUpSpace ?? null,
    spaceTaken: item.spaceTaken ?? sz,
    isOriginalQuality: item.isOriginalQuality ?? null,
    isArchived: false,
    isFavorite: false,
    isVideo,
    durationMs: item.duration ?? 0,
    isLivePhoto: false,
    isOwned: true,
    sha1Hex: null,
    dhashHex: null,
    albums: [],
  };
}

interface LockedFolderPageProps {
  isActive?: boolean;
  activeAccountEmail: string;
  refreshSignal: number;
  onLockedCountChange?: (count: number) => void;
  onOpenReclaimer?: () => void;
  onChanged: () => void;
  onToast?: (msg: string) => void;
}

type LockedFilterMode = "all" | "space" | "photos" | "videos";

export function LockedFolderPage({
  isActive = true,
  activeAccountEmail,
  refreshSignal,
  onLockedCountChange,
  onOpenReclaimer,
  onChanged,
  onToast,
}: LockedFolderPageProps) {
  const { lang, t } = useI18n();
  const [items, setItems] = useState<CloudMediaItem[]>([]);
  const [accessStatus, setAccessStatus] = useState<LockedFolderAccessStatus | null>(null);
  const [gatePassword, setGatePassword] = useState("");
  const [gateShowPw, setGateShowPw] = useState(false);
  const [gateBusy, setGateBusy] = useState(false);
  const [gateError, setGateError] = useState("");
  const awayTimerRef = useRef<number | null>(null);
  const [quotaMetaAvailable, setQuotaMetaAvailable] = useState(false);
  const [syncProgress, setSyncProgress] = useState<LockedSyncProgress | null>(null);
  const [probeProgress, setProbeProgress] = useState<LockedQuotaProbeProgress | null>(null);
  const [probeStopping, setProbeStopping] = useState(false);
  const [pendingRelockCount, setPendingRelockCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [busyAction, setBusyAction] = useState<
    null | "reclaim" | "smart_reclaim" | "scan_quota" | "recover_relock" | "unlock" | "trash"
  >(null);
  const busy = busyAction !== null;
  const [error, setError] = useState("");
  const [filterMode, setFilterMode] = useState<LockedFilterMode>("all");
  const [search, setSearch] = useState("");
  const [filtersExpanded, setFiltersExpanded] = useState(() => isDesktopViewport());
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmKind, setConfirmKind] = useState<
    | null
    | "unlock"
    | "trash"
    | "reclaim_selected"
    | "reclaim_all"
    | "scan_quota"
    | "scan_quota_selected"
  >(null);
  const [reclaimTargetKeys, setReclaimTargetKeys] = useState<string[]>([]);
  const [scanTargetKeys, setScanTargetKeys] = useState<string[]>([]);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [lightboxOrigin, setLightboxOrigin] = useState<LightboxOriginRect | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [shareTarget, setShareTarget] = useState<ShareMediaTarget | null>(null);
  const loadedKeyRef = useRef("");
  const gridScrollRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(960);

  const allPhotoRecords = useMemo(
    () => items.map((it) => lockedItemToPhotoRecord(it, activeAccountEmail)),
    [items, activeAccountEmail]
  );

  const filteredRecords = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allPhotoRecords.filter((p) => {
      if (filterMode === "space" && !p.takesUpSpace) return false;
      if (filterMode === "photos" && p.isVideo) return false;
      if (filterMode === "videos" && !p.isVideo) return false;
      if (q && !p.filename.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allPhotoRecords, filterMode, search]);

  const spaceStats = useMemo(() => {
    let count = 0;
    let bytes = 0;
    let unscannedCount = 0;
    let zeroCount = 0;
    for (const p of allPhotoRecords) {
      if (p.takesUpSpace === true) {
        count += 1;
        bytes += p.spaceTaken || p.sizeBytes || 0;
      } else if (p.takesUpSpace === false) {
        zeroCount += 1;
      } else {
        unscannedCount += 1;
      }
    }
    return { count, bytes, unscannedCount, zeroCount };
  }, [allPhotoRecords]);

  const handleDownloadSingle = useCallback(
    async (photo: PhotoRecord) => {
      if (!isTauri()) {
        window.open(bridge.originalDownloadUrl(photo.mediaKey), "_blank", "noopener,noreferrer");
        return;
      }
      const dest = await bridge.saveFile(photo.filename || photo.mediaKey);
      if (!dest) return;
      try {
        const bytes = await bridge.downloadPhotoOriginal(photo.mediaKey, dest);
        onToast?.(t("lightbox.downloadedTo", { size: formatBytes(bytes), dest }));
      } catch (e) {
        onToast?.(t("photos.downloadFailed", { error: String(e) }));
      }
    },
    [onToast, t]
  );

  const wipeMemoryAndLock = useCallback((next?: LockedFolderAccessStatus | null) => {
    if (awayTimerRef.current !== null) {
      window.clearTimeout(awayTimerRef.current);
      awayTimerRef.current = null;
    }
    setItems([]);
    setSelected(new Set());
    setLightboxIdx(null);
    setMenu(null);
    setError("");
    setSyncProgress(null);
    setProbeProgress(null);
    setHasLoaded(false);
    setLoading(false);
    loadedKeyRef.current = "";
    setAccessStatus((prev) =>
      next ?? (prev ? { ...prev, unlocked: false, away: false, remainingAwaySecs: null } : prev)
    );
  }, []);

  const isGateLocked = Boolean(accessStatus?.requiresPassword && !accessStatus.unlocked);

  const handleLockedGateErr = useCallback(
    (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("LOCKED_FOLDER_PASSWORD_REQUIRED")) {
        wipeMemoryAndLock();
        return true;
      }
      return false;
    },
    [wipeMemoryAndLock]
  );

  const formatGateError = useCallback(
    (raw: string): string => {
      if (raw.startsWith("COOLDOWN:")) {
        const secs = raw.slice("COOLDOWN:".length) || "60";
        return t("locked.gate.cooldown", { secs });
      }
      if (raw.includes("WEB_UNLOCK_DISABLED")) return t("locked.gate.webDisabled");
      if (raw.includes("WEB_UNLOCK_BLOCKED")) return t("locked.gate.webBlocked");
      if (raw.includes("Invalid password")) return t("locked.gate.invalidPassword");
      return raw;
    },
    [t]
  );

  const handleUnlockGate = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!gatePassword || gateBusy) return;
    setGateBusy(true);
    setGateError("");
    try {
      const st = await bridge.unlockLockedFolder(gatePassword);
      setGatePassword("");
      setGateShowPw(false);
      setAccessStatus(st);
      if (st.unlocked) {
        loadedKeyRef.current = "";
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setGateError(formatGateError(msg));
    } finally {
      setGateBusy(false);
    }
  };

  const handleLockNow = async () => {
    try {
      const st = await bridge.lockLockedFolder();
      wipeMemoryAndLock(st);
    } catch {
      wipeMemoryAndLock();
    }
  };

  // Query backend access status on mount/account switch (never fetches items while locked).
  useEffect(() => {
    let cancelled = false;
    if (!isActive) return;
    bridge
      .getLockedFolderAccessStatus()
      .then((st) => {
        if (cancelled) return;
        setAccessStatus(st);
        if (st.requiresPassword && !st.unlocked) {
          wipeMemoryAndLock(st);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAccessStatus({
            requiresPassword: false,
            unlocked: true,
            autoLockSecs: 60,
            away: false,
            remainingAwaySecs: null,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isActive, activeAccountEmail, refreshSignal, wipeMemoryAndLock]);

  // Track leaving screen / minimizing / hiding / blurring window and enforce auto-lock timer.
  useEffect(() => {
    if (!accessStatus?.requiresPassword || !accessStatus.unlocked) {
      if (awayTimerRef.current !== null) {
        window.clearTimeout(awayTimerRef.current);
        awayTimerRef.current = null;
      }
      return;
    }

    const markAway = () => {
      void bridge
        .setLockedFolderPresence(true)
        .then((st) => {
          if (st.requiresPassword && !st.unlocked) {
            wipeMemoryAndLock(st);
          } else {
            setAccessStatus(st);
          }
        })
        .catch(() => {});
      if (accessStatus.autoLockSecs === 0) {
        wipeMemoryAndLock();
        return;
      }
      if (awayTimerRef.current === null) {
        awayTimerRef.current = window.setTimeout(() => {
          awayTimerRef.current = null;
          wipeMemoryAndLock();
          void bridge.lockLockedFolder().catch(() => {});
        }, accessStatus.autoLockSecs * 1000);
      }
    };

    const markBack = () => {
      if (!isActive || document.visibilityState !== "visible" || !document.hasFocus()) {
        return;
      }
      if (awayTimerRef.current !== null) {
        window.clearTimeout(awayTimerRef.current);
        awayTimerRef.current = null;
      }
      void bridge
        .setLockedFolderPresence(false)
        .then((st) => {
          setAccessStatus(st);
          if (st.requiresPassword && !st.unlocked) {
            wipeMemoryAndLock(st);
          }
        })
        .catch(() => {});
    };

    if (!isActive || document.visibilityState !== "visible" || !document.hasFocus()) {
      markAway();
    } else {
      markBack();
    }

    const onVisibility = () => {
      if (document.visibilityState === "hidden") markAway();
      else markBack();
    };
    const onBlur = () => markAway();
    const onFocus = () => markBack();
    const onPageHide = () => markAway();

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [
    isActive,
    accessStatus?.requiresPassword,
    accessStatus?.unlocked,
    accessStatus?.autoLockSecs,
    wipeMemoryAndLock,
  ]);

  const refreshPendingRelock = useCallback(
    async (autoRecover = false) => {
      if (!activeAccountEmail) {
        setPendingRelockCount(0);
        return;
      }
      try {
        const cnt = await bridge.getPendingRelockCount();
        setPendingRelockCount(cnt);
        if (cnt > 0 && autoRecover) {
          const res = await bridge.recoverPendingRelock();
          setPendingRelockCount(res.remaining);
          if (res.relocked > 0) {
            onToast?.(t("locked.pendingRelockRecoveredToast", { count: res.relocked }));
          }
        }
      } catch {
        // ignore transient lookup failure
      }
    },
    [activeAccountEmail, onToast, t]
  );

  const syncFull = useCallback(
    async (silentToast = false) => {
      if (!activeAccountEmail) return;
      setLoading(true);
      setError("");
      setSyncProgress({ phase: "pages", pages: 0, items: 0, enriched: 0, total: 0 });
      try {
        const snap = await bridge.syncLockedFolder();
        setItems(snap.items);
        setQuotaMetaAvailable(snap.quotaMetadataAvailable);
        setPendingRelockCount(snap.pendingRelockCount ?? 0);
        setSelected(new Set());
        if (!silentToast) {
          onToast?.(t("locked.syncedToast", { count: snap.totalCount }));
        }
      } catch (e) {
        if (!handleLockedGateErr(e)) {
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        setLoading(false);
        setSyncProgress(null);
      }
    },
    [activeAccountEmail, handleLockedGateErr, onToast, t]
  );

  const loadInitialOrCached = useCallback(async () => {
    if (!activeAccountEmail || isGateLocked || !accessStatus) {
      if (!activeAccountEmail) {
        setLoading(false);
        setHasLoaded(true);
      }
      return;
    }
    setError("");
    setLoading(true);
    void refreshPendingRelock(true);
    try {
      const cached = await bridge.getLockedFolderCache();
      setPendingRelockCount(cached.pendingRelockCount ?? 0);
      if (cached.items.length > 0) {
        setItems(cached.items);
        setQuotaMetaAvailable(cached.quotaMetadataAvailable);
        setLoading(false);
        setHasLoaded(true);
        return;
      }
    } catch (e) {
      if (handleLockedGateErr(e)) return;
      // ignore cache miss and sync fresh
    }
    await syncFull(true);
    setHasLoaded(true);
  }, [
    activeAccountEmail,
    accessStatus,
    handleLockedGateErr,
    isGateLocked,
    refreshPendingRelock,
    syncFull,
  ]);

  useEffect(() => {
    if (!isActive || !activeAccountEmail || !accessStatus || isGateLocked) return;
    const key = `${activeAccountEmail}::${refreshSignal}`;
    if (loadedKeyRef.current === key) return;
    loadedKeyRef.current = key;
    void loadInitialOrCached();
  }, [isActive, activeAccountEmail, accessStatus, isGateLocked, refreshSignal, loadInitialOrCached]);

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "locked:sync_progress") {
          const ev = payload as LockedSyncProgress;
          if (ev) setSyncProgress(ev);
        } else if (kind === "locked:probe_progress") {
          const ev = payload as LockedQuotaProbeProgress;
          if (ev) {
            setProbeProgress(ev);
            if (typeof ev.pendingRelockCount === "number") {
              setPendingRelockCount(ev.pendingRelockCount);
            }
          }
        } else if (kind === "locked:relock_recovered") {
          const ev = payload as { remaining?: number };
          if (typeof ev?.remaining === "number") setPendingRelockCount(ev.remaining);
        } else if (kind === "locked:access_locked") {
          wipeMemoryAndLock();
        } else if (kind === "settings:updated") {
          bridge
            .getLockedFolderAccessStatus()
            .then((st) => {
              setAccessStatus(st);
              if (st.requiresPassword && !st.unlocked) {
                wipeMemoryAndLock(st);
              }
            })
            .catch(() => {});
        } else if (kind === "auth:reverified") {
          if (isGateLocked) return;
          onToast?.(t("locked.reauthSuccess"));
          setError("");
          void refreshPendingRelock(true).then(() => syncFull(true));
          onChanged();
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else cleanup = fn;
      });
    return () => {
      disposed = true;
      if (cleanup) cleanup();
    };
  }, [isGateLocked, refreshPendingRelock, syncFull, wipeMemoryAndLock, onChanged, onToast, t]);

  const handleOpenReauth = async () => {
    try {
      onToast?.(t("locked.reauthOpening"));
      await bridge.openReauthWindow("https://photos.google.com/lockedfolder");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const toggleSelect = useCallback((key: string) => {
    if (!key) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleDaySelect = useCallback((dayKeys: string[]) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const allSelected = dayKeys.length > 0 && dayKeys.every((k) => next.has(k));
      if (allSelected) {
        for (const k of dayKeys) next.delete(k);
      } else {
        for (const k of dayKeys) next.add(k);
      }
      return next;
    });
  }, []);

  const selectAll = () => {
    setSelected(
      new Set(filteredRecords.map((p) => p.dedupKey).filter((k): k is string => Boolean(k)))
    );
  };

  const selectedRecords = useMemo(
    () => allPhotoRecords.filter((p) => p.dedupKey && selected.has(p.dedupKey)),
    [allPhotoRecords, selected]
  );

  const handleUnlock = async () => {
    const keys = Array.from(selected);
    if (keys.length === 0) return;
    setBusyAction("unlock");
    setError("");
    try {
      const n = await bridge.removeFromLockedFolder(keys);
      onToast?.(t("locked.unlockedToast", { count: n }));
      setSelected(new Set());
      await syncFull(true);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleTrash = async () => {
    const keys = Array.from(selected);
    if (keys.length === 0) return;
    const mks = selectedRecords.map((p) => p.mediaKey);
    setBusyAction("trash");
    setError("");
    try {
      await bridge.trashPhotos(keys, mks);
      onToast?.(t("photos.trashedToast", { count: keys.length }));
      setSelected(new Set());
      await syncFull(true);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRecoverPendingRelock = async () => {
    setBusyAction("recover_relock");
    setError("");
    try {
      const res = await bridge.recoverPendingRelock();
      setPendingRelockCount(res.remaining);
      if (res.relocked > 0) {
        onToast?.(t("locked.pendingRelockRecoveredToast", { count: res.relocked }));
        await syncFull(true);
        onChanged();
      }
      if (res.error) {
        setError(res.error);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleScanQuota = async (rescanAll = false, mediaKeys?: string[]) => {
    const targeted = mediaKeys && mediaKeys.length > 0 ? mediaKeys : undefined;
    setBusyAction("scan_quota");
    setProbeStopping(false);
    setError("");
    setProbeProgress({
      phase: "unlocking",
      checked: 0,
      matched: 0,
      total: targeted ? targeted.length : spaceStats.unscannedCount || items.length,
    });
    try {
      const res = await bridge.probeLockedFolderQuota(rescanAll, targeted);
      setItems(res.snapshot.items);
      setQuotaMetaAvailable(res.snapshot.quotaMetadataAvailable);
      setPendingRelockCount(res.pendingRelockCount);
      if (res.warning) {
        onToast?.(res.warning);
      } else if (res.stopped) {
        onToast?.(
          t("locked.probeStoppedToast", {
            checked: res.checked,
            total: res.totalToCheck,
          })
        );
      } else {
        onToast?.(
          t("locked.probeDoneToast", {
            found: res.snapshot.spaceConsumingCount,
            size: formatBytes(res.snapshot.spaceConsumingBytes),
            checked: res.checked,
          })
        );
      }
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void refreshPendingRelock(false);
    } finally {
      setBusyAction(null);
      setProbeProgress(null);
      setProbeStopping(false);
    }
  };

  const handleStopProbe = async () => {
    setProbeStopping(true);
    try {
      await bridge.stopLockedFolderQuotaProbe();
    } catch {
      // ignore
    }
  };

  const handleSmartReclaimLocked = async () => {
    setBusyAction("smart_reclaim");
    setProbeStopping(false);
    setError("");
    setProbeProgress({ phase: "unlocking", checked: 0, matched: 0, skipped: 0, total: items.length });
    try {
      const job = await bridge.smartReclaimLockedFolder();
      onToast?.(t("locked.reclaimStartedToast", { count: job.totalItems }));
      setSelected(new Set());
      onChanged();
      onOpenReclaimer?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void refreshPendingRelock(false);
    } finally {
      setBusyAction(null);
      setProbeProgress(null);
      setProbeStopping(false);
    }
  };

  const handleStartLockedReclaim = async (mediaKeys?: string[], forceAll = false) => {
    setBusyAction("reclaim");
    setError("");
    try {
      const job = await bridge.startLockedReclaim(
        mediaKeys && mediaKeys.length > 0 ? mediaKeys : undefined,
        forceAll
      );
      onToast?.(t("locked.reclaimStartedToast", { count: job.totalItems }));
      setSelected(new Set());
      onChanged();
      onOpenReclaimer?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const errLower = error.toLowerCase();
  const isAuthHint =
    errLower.includes("401") ||
    errLower.includes("403") ||
    errLower.includes("rapt") ||
    errLower.includes("reauth") ||
    errLower.includes("auth") ||
    errLower.includes("session") ||
    errLower.includes("cookie") ||
    errLower.includes("denied") ||
    errLower.includes("permission") ||
    errLower.includes("unauthorized") ||
    errLower.includes("forbidden") ||
    errLower.includes("rejected") ||
    errLower.includes("dbw5ud");

  useEffect(() => {
    onLockedCountChange?.(items.length);
  }, [items.length, onLockedCountChange]);

  const { activeDrag, getCardDragProps, shouldSuppressClick } = useCloudDrag({
    enabled: filteredRecords.length > 0 && !busy,
    selectedKeys: selected,
    onSelectKey: (dk) => setSelected(new Set([dk])),
    onAddSelectedKey: (dk) =>
      setSelected((prev) => {
        if (prev.has(dk)) return prev;
        const next = new Set(prev);
        next.add(dk);
        return next;
      }),
    onDropAction: (actionId, keys) => {
      if (keys.length === 0) return;
      setSelected(new Set(keys));
      if (actionId === "unlock") setConfirmKind("unlock");
      else if (actionId === "trash") setConfirmKind("trash");
      else if (actionId === "scan_quota") {
        const mks = allPhotoRecords
          .filter((p) => p.dedupKey && keys.includes(p.dedupKey) && p.takesUpSpace == null)
          .map((p) => p.mediaKey);
        if (mks.length > 0) {
          setScanTargetKeys(mks);
          setConfirmKind("scan_quota_selected");
        }
      } else if (actionId === "reclaim") {
        const mks = allPhotoRecords
          .filter((p) => p.dedupKey && keys.includes(p.dedupKey) && p.takesUpSpace === true)
          .map((p) => p.mediaKey);
        if (mks.length > 0) {
          setReclaimTargetKeys(mks);
          setConfirmKind("reclaim_selected");
        }
      }
    },
  });

  useEffect(() => {
    const el = gridScrollRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth <= 0) return;
      const pad = window.innerWidth >= 640 ? 40 : 24;
      setContainerWidth(Math.max(260, el.clientWidth - pad));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rows = useMemo(
    () =>
      packJustifiedRows(
        filteredRecords,
        containerWidth,
        lang,
        undefined,
        (p) => p.dedupKey || p.mediaKey
      ),
    [filteredRecords, containerWidth, lang]
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => gridScrollRef.current,
    estimateSize: (idx) => {
      const r = rows[idx];
      if (!r) return 180;
      return r.type === "header" ? HEADER_HEIGHT : r.height + ROW_GAP;
    },
    overscan: 1,
  });

  useEffect(() => {
    if (isActive && containerWidth > 0) {
      virtualizer.measure();
    }
  }, [rows, containerWidth, isActive, virtualizer]);

  const getPreviewUrl = useCallback(
    (p: PhotoRecord) =>
      p.thumbUrl ? bridge.thumbProxyUrl(p.mediaKey, 384, 320, false, false) : "",
    []
  );

  const handleOpenPhoto = useCallback(
    (p: PhotoRecord, origin?: LightboxOriginRect) => {
      const idx = filteredRecords.findIndex((x) => x.mediaKey === p.mediaKey);
      if (idx !== -1) {
        setLightboxOrigin(origin ?? null);
        setLightboxIdx(idx);
      }
    },
    [filteredRecords]
  );

  const openItemContextMenu = useCallback(
    (
      e: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void },
      p: PhotoRecord
    ) => {
      e.preventDefault?.();
      e.stopPropagation?.();
      const dk = p.dedupKey;
      const ctxItems: ContextMenuItem[] = [
        {
          id: "open",
          label: t("lightbox.openItem"),
          icon: <Maximize2 className="h-3.5 w-3.5" />,
          onSelect: () => handleOpenPhoto(p),
        },
      ];
      if (!p.isVideo) {
        ctxItems.push({
          id: "copy-image",
          label: t("photos.copyImage"),
          icon: <ImageIcon className="h-3.5 w-3.5" />,
          onSelect: () => {
            onToast?.(t("photos.copyingImage"));
            bridge
              .copyImageToClipboard(p.mediaKey)
              .then(() => onToast?.(t("photos.copiedImage")))
              .catch((err) => onToast?.(t("photos.copyImageFailed", { error: String(err) })));
          },
        });
      }
      ctxItems.push(
        {
          id: "share",
          label: t("share.menuLabel"),
          icon: <Share2 className="h-3.5 w-3.5 text-emerald-400" />,
          onSelect: () =>
            setShareTarget({
              mediaKey: p.mediaKey,
              filename: p.filename || p.mediaKey,
              isVideo: p.isVideo,
              sizeBytes: p.sizeBytes ?? undefined,
            }),
        },
        {
          id: "dl",
          label: t("photos.downloadOriginal"),
          icon: <Download className="h-3.5 w-3.5" />,
          onSelect: () => void handleDownloadSingle(p),
        }
      );
      if (p.takesUpSpace === true) {
        ctxItems.push({
          id: "reclaim",
          label: t("photos.reclaimStorage"),
          icon: <Sparkles className="h-3.5 w-3.5 text-emerald-400" />,
          onSelect: () => {
            setReclaimTargetKeys([p.mediaKey]);
            setConfirmKind("reclaim_selected");
          },
        });
      } else if (p.takesUpSpace == null) {
        ctxItems.push({
          id: "scan-quota",
          label: t("locked.scanQuotaItem"),
          icon: <ScanSearch className="h-3.5 w-3.5 text-sky-400" />,
          onSelect: () => {
            void handleScanQuota(false, [p.mediaKey]);
          },
        });
      }
      if (dk) {
        ctxItems.push(
          { id: "sep", separator: true },
          {
            id: "unlock",
            label: t("locked.unlockSelected"),
            icon: <Unlock className="h-3.5 w-3.5" />,
            onSelect: () => {
              setSelected(new Set([dk]));
              setConfirmKind("unlock");
            },
          },
          {
            id: "trash",
            label: t("photos.moveToTrash"),
            icon: <Trash2 className="h-3.5 w-3.5" />,
            danger: true,
            onSelect: () => {
              setSelected(new Set([dk]));
              setConfirmKind("trash");
            },
          }
        );
      }
      setMenu({
        x: e.clientX,
        y: e.clientY,
        header: p.filename || (p.timestampMs ? formatDate(p.timestampMs, lang) : t("locked.title")),
        items: ctxItems,
      });
    },
    [handleDownloadSingle, handleOpenPhoto, lang, onToast, t]
  );

  if (accessStatus === null) {
    return (
      <div className="flex h-full min-h-0 items-center justify-center p-6">
        <Loader2 className="h-6 w-6 animate-spin text-amber-400" />
      </div>
    );
  }

  if (isGateLocked) {
    return (
      <div className="flex h-full min-h-0 items-center justify-center overflow-y-auto p-4 sm:p-6">
        <form
          onSubmit={(e) => void handleUnlockGate(e)}
          className="w-full max-w-sm rounded-2xl border border-zinc-800 bg-zinc-950 p-6 shadow-2xl space-y-4"
        >
          <div className="flex flex-col items-center text-center gap-2">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-amber-500/35 bg-amber-500/10 text-amber-400">
              <Lock className="h-6 w-6" />
            </div>
            <h2 className="text-base font-semibold text-zinc-100">
              {t("locked.gate.title")}
            </h2>
            <p className="text-xs text-zinc-400 leading-relaxed">
              {t("locked.gate.desc")}
            </p>
            <p className="text-[11px] text-amber-300/80">
              {accessStatus.autoLockSecs === 0
                ? t("locked.gate.autoLockInstantHint")
                : t("locked.gate.autoLockHint", { secs: accessStatus.autoLockSecs })}
            </p>
          </div>

          <div className="relative">
            <input
              type={gateShowPw ? "text" : "password"}
              autoFocus
              value={gatePassword}
              onChange={(e) => setGatePassword(e.target.value)}
              placeholder={t("locked.gate.placeholder")}
              className="w-full rounded-xl border border-zinc-800 bg-zinc-900 py-2.5 pl-3 pr-10 text-sm text-zinc-100 outline-none focus:border-amber-500/60"
            />
            <button
              type="button"
              onClick={() => setGateShowPw((v) => !v)}
              aria-label={
                gateShowPw ? t("locked.gate.hidePassword") : t("locked.gate.showPassword")
              }
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              {gateShowPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>

          {gateError && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {gateError}
            </div>
          )}

          <button
            type="submit"
            disabled={gateBusy || !gatePassword}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-amber-400 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-50 cursor-pointer zq-press"
          >
            {gateBusy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <KeyRound className="h-4 w-4" />
            )}
            {t("locked.gate.unlockBtn")}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="shrink-0 space-y-2.5 border-b border-zinc-800/80 bg-zinc-950/80 px-3 sm:px-5 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 sm:gap-2.5 min-w-0">
            <div className="flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-400">
              <Lock className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 sm:gap-2">
                <h2 className="text-sm sm:text-base font-semibold text-zinc-100 truncate">
                  {t("locked.title")}
                </h2>
                <span className="rounded-md bg-zinc-900 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300 border border-zinc-800 tabular-nums shrink-0">
                  {items.length.toLocaleString()}
                </span>
                {spaceStats.bytes > 0 && (
                  <span className="hidden md:inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300 shrink-0">
                    <HardDrive className="h-2.5 w-2.5" />
                    {t("locked.spaceUsingSummary", { size: formatBytes(spaceStats.bytes) })}
                  </span>
                )}
              </div>
              <p className="hidden sm:block text-[11px] text-zinc-500 truncate">
                {syncProgress
                  ? syncProgress.phase === "enriching"
                    ? t("locked.syncEnrichProgress", {
                        enriched: syncProgress.enriched,
                        total: syncProgress.total,
                      })
                    : t("locked.syncPagesProgress", {
                        pages: syncProgress.pages,
                        items: syncProgress.items,
                      })
                  : t("locked.subtitle")}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {accessStatus.requiresPassword && (
              <button
                type="button"
                onClick={() => void handleLockNow()}
                title={t("locked.gate.lockNowBtn")}
                aria-label={t("locked.gate.lockNowBtn")}
                className="flex items-center justify-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 lg:px-2.5 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/20 cursor-pointer zq-press"
              >
                <Lock className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden lg:inline">{t("locked.gate.lockNowBtn")}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void syncFull(false)}
              disabled={loading || busy}
              title={t("common.refresh")}
              aria-label={t("common.refresh")}
              className="flex items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2 lg:px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer zq-press"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              <span className="hidden lg:inline">{t("common.refresh")}</span>
            </button>
            {items.length > 0 && spaceStats.unscannedCount > 0 && (
              <button
                type="button"
                disabled={busy || loading}
                onClick={() => setConfirmKind("scan_quota")}
                title={`${t("locked.scanQuotaBtn")} (${spaceStats.unscannedCount.toLocaleString()})`}
                aria-label={`${t("locked.scanQuotaBtn")} (${spaceStats.unscannedCount.toLocaleString()})`}
                className="flex items-center justify-center gap-1 lg:gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2 lg:px-2.5 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer zq-press"
              >
                {busyAction === "scan_quota" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                ) : (
                  <ScanSearch className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="hidden lg:inline">{t("locked.scanQuotaBtn")}</span>
                <span className="tabular-nums text-[11px] lg:text-xs">
                  <span className="hidden lg:inline">(</span>
                  {spaceStats.unscannedCount.toLocaleString()}
                  <span className="hidden lg:inline">)</span>
                </span>
              </button>
            )}
            {spaceStats.count > 0 && (
              <button
                type="button"
                disabled={busy || loading}
                onClick={() => {
                  setReclaimTargetKeys([]);
                  setConfirmKind("reclaim_all");
                }}
                title={`${t("locked.reclaimAll")} (${spaceStats.count.toLocaleString()})`}
                aria-label={`${t("locked.reclaimAll")} (${spaceStats.count.toLocaleString()})`}
                className="flex items-center justify-center gap-1 lg:gap-1.5 rounded-lg bg-emerald-500 px-2 lg:px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer zq-press"
              >
                {busyAction === "reclaim" || busyAction === "smart_reclaim" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="hidden lg:inline">{t("locked.reclaimAll")}</span>
                <span className="tabular-nums text-[11px] lg:text-xs">
                  <span className="hidden lg:inline">(</span>
                  {spaceStats.count.toLocaleString()}
                  <span className="hidden lg:inline">)</span>
                </span>
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => setFiltersExpanded((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
              filtersExpanded || filterMode !== "all" || search.trim()
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
            <span>{t("ui.searchAndFilters")}</span>
            {(filterMode !== "all" ? 1 : 0) + (search.trim() ? 1 : 0) > 0 && (
              <span className="rounded-full bg-emerald-500 px-1.5 text-[10px] font-bold text-zinc-950">
                {(filterMode !== "all" ? 1 : 0) + (search.trim() ? 1 : 0)}
              </span>
            )}
            {filtersExpanded ? (
              <ChevronUp className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              if (selectMode) {
                setSelectMode(false);
                setSelected(new Set());
              } else {
                setSelectMode(true);
              }
            }}
            className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition cursor-pointer ${
              selectMode || selected.size > 0
                ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
            }`}
            title={selectMode ? t("photos.exitSelectMode") : t("photos.selectMode")}
          >
            <CheckSquare className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">
              {selectMode ? t("photos.exitSelectMode") : t("photos.selectMode")}
            </span>
          </button>
        </div>

        <Collapsible open={filtersExpanded}>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: "all", label: t("locked.filterAll"), icon: ImageIcon },
                  { id: "space", label: t("locked.filterSpace"), icon: HardDrive },
                  { id: "photos", label: t("locked.filterPhotos"), icon: ImageIcon },
                  { id: "videos", label: t("locked.filterVideos"), icon: Film },
                ] as const
              ).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setFilterMode(id)}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition cursor-pointer ${
                    filterMode === id
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <Icon className="h-3 w-3 shrink-0" />
                  {label}
                  {id === "space" && spaceStats.count > 0 && (
                    <span className="rounded bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-300 tabular-nums">
                      {spaceStats.count}
                    </span>
                  )}
                </button>
              ))}
            </div>

            <div className="relative min-w-0 flex-1 sm:flex-initial">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("locked.searchPlaceholder")}
                className="w-full sm:w-52 rounded-lg border border-zinc-800 bg-zinc-900 py-1 pl-8 pr-2.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
              />
            </div>
          </div>
        </Collapsible>
      </div>

      {pendingRelockCount > 0 && busyAction !== "scan_quota" && busyAction !== "smart_reclaim" && (
        <div className="shrink-0 mx-3 sm:mx-5 mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/15 p-3 text-xs text-amber-200 zq-animate-toast">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="font-semibold text-amber-100">
                {t("locked.pendingRelockTitle", { count: pendingRelockCount })}
              </div>
              <div className="mt-0.5 text-[11px] text-amber-200/80">
                {t("locked.pendingRelockDesc")}
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleRecoverPendingRelock()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-50 cursor-pointer shrink-0 zq-press"
          >
            {busyAction === "recover_relock" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Lock className="h-3.5 w-3.5" />
            )}
            {t("locked.pendingRelockBtn", { count: pendingRelockCount })}
          </button>
        </div>
      )}

      {probeProgress && (busyAction === "scan_quota" || busyAction === "smart_reclaim") && (
        <div className="shrink-0 mx-3 sm:mx-5 mt-3 rounded-xl border border-sky-500/35 bg-sky-500/10 p-3 text-xs space-y-2 zq-animate-toast">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 text-sky-200 font-medium">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400 shrink-0" />
              <span className="truncate">
                {probeStopping
                  ? t("locked.probeStopping")
                  : probeProgress.phase === "unlocking"
                  ? t("locked.probePhaseUnlocking", { batch: probeProgress.batchSize ?? 100 })
                  : probeProgress.phase === "checking"
                  ? t("locked.probePhaseChecking")
                  : probeProgress.phase === "relocking"
                  ? t("locked.probePhaseRelocking")
                  : probeProgress.phase === "refreshing"
                  ? t("locked.probePhaseRefreshing")
                  : t("locked.probePhaseChecking")}
              </span>
            </div>
            <button
              type="button"
              disabled={probeStopping}
              onClick={() => void handleStopProbe()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer shrink-0"
            >
              {probeStopping ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Square className="h-3 w-3" />
              )}
              {t("reclaim.stop")}
            </button>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full bg-sky-400 transition-all duration-300"
              style={{
                width: `${
                  probeProgress.total > 0
                    ? Math.min(100, Math.round((probeProgress.checked / probeProgress.total) * 100))
                    : 0
                }%`,
              }}
            />
          </div>
          <div className="text-[11px] text-sky-200/80 tabular-nums">
            {typeof probeProgress.skipped === "number"
              ? t("locked.probeProgressSkipped", {
                  checked: probeProgress.checked,
                  total: probeProgress.total,
                  found: probeProgress.spaceConsumingCount ?? 0,
                  size: formatBytes(probeProgress.spaceConsumingBytes ?? 0),
                  skipped: probeProgress.skipped,
                })
              : t("locked.probeProgressSummary", {
                  checked: probeProgress.checked,
                  total: probeProgress.total,
                  found: probeProgress.spaceConsumingCount ?? 0,
                  size: formatBytes(probeProgress.spaceConsumingBytes ?? 0),
                })}
          </div>
        </div>
      )}

      {error && (
        <InlineErrorAlert
          message={error}
          source="page:locked"
          hint={isAuthHint ? t("locked.reauthHint") : undefined}
          className="shrink-0 mx-3 sm:mx-5 mt-3"
          onDismiss={() => setError("")}
          actions={
            isTauri() ? (
              <button
                type="button"
                onClick={() => void handleOpenReauth()}
                title={t("locked.verifyDesc")}
                className="flex items-center gap-1.5 rounded-lg bg-amber-400 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-amber-300 cursor-pointer shrink-0 zq-press"
              >
                <KeyRound className="h-3 w-3" />
                {t("locked.verifyAccount")}
              </button>
            ) : undefined
          }
        />
      )}

      {selected.size > 0 && (
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-500/10 px-4 sm:px-5 py-2 text-xs zq-animate-toast">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={selectAll}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              <CheckSquare className="h-3 w-3" /> {t("reclaim.selectAll")}
            </button>
            <span className="font-medium text-emerald-200">
              {t("photos.selectedCount", { count: selected.size })}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            {(() => {
              const selUnscanned = selectedRecords.filter((p) => p.takesUpSpace == null);
              const selSpace = selectedRecords.filter((p) => p.takesUpSpace === true);
              return (
                <>
                  {selUnscanned.length > 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setScanTargetKeys(selUnscanned.map((p) => p.mediaKey));
                        setConfirmKind("scan_quota_selected");
                      }}
                      className="flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer"
                    >
                      {busyAction === "scan_quota" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ScanSearch className="h-3.5 w-3.5" />
                      )}
                      {t("locked.scanQuotaSelected", { count: selUnscanned.length })}
                    </button>
                  )}
                  {selSpace.length > 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setReclaimTargetKeys(selSpace.map((p) => p.mediaKey));
                        setConfirmKind("reclaim_selected");
                      }}
                      className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-2.5 py-1 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                    >
                      {busyAction === "reclaim" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      {t("locked.reclaimSelected", { count: selSpace.length })}
                    </button>
                  )}
                </>
              );
            })()}
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmKind("unlock")}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
            >
              {busyAction === "unlock" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Unlock className="h-3.5 w-3.5" />
              )}
              {t("locked.unlockSelected")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmKind("trash")}
              className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer"
            >
              {busyAction === "trash" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              {t("photos.moveToTrash")}
            </button>
            <button
              type="button"
              onClick={() => {
                setSelected(new Set());
                setSelectMode(false);
              }}
              className="px-2 py-1 text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      <div
        ref={gridScrollRef}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain px-3 sm:px-5 pt-3 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:pb-6"
      >
        {(loading || !hasLoaded) && items.length === 0 ? (
          <div className="space-y-3">
            <div className="h-4 w-28 rounded zq-skeleton" />
            {[
              [1.5, 0.75, 1.33, 1.2],
              [0.8, 1.77, 1.0, 1.4],
              [1.25, 1.0, 0.75, 1.5],
            ].map((ratios, rIdx) => {
              const sum = ratios.reduce((a, b) => a + b, 0);
              return (
                <div
                  key={rIdx}
                  className="flex gap-1"
                  style={{ height: `${targetRowHeightFor(containerWidth)}px` }}
                >
                  {ratios.map((ratio, cIdx) => (
                    <div
                      key={cIdx}
                      className="h-full rounded-[4px] zq-skeleton"
                      style={{ flexGrow: ratio / sum }}
                    />
                  ))}
                </div>
              );
            })}
          </div>
        ) : filteredRecords.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2 text-center">
            <Lock className="h-8 w-8 text-zinc-600" />
            <div className="text-sm font-medium text-zinc-300">{t("locked.emptyTitle")}</div>
            <p className="text-xs text-zinc-500">{t("locked.emptyDesc")}</p>
          </div>
        ) : (
          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              position: "relative",
              width: "100%",
            }}
          >
            {virtualizer.getVirtualItems().map((vItem) => {
              const row = rows[vItem.index];
              if (!row) return null;
              return (
                <div
                  key={vItem.key}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: `${vItem.size}px`,
                    transform: `translateY(${vItem.start}px)`,
                  }}
                >
                  {row.type === "header" ? (
                    (() => {
                      const allDaySelected =
                        row.dayKeys.length > 0 && row.dayKeys.every((k) => selected.has(k));
                      return (
                        <div className="group/day flex h-full items-center gap-2 pt-3 pb-1 text-sm font-medium text-zinc-200">
                          <button
                            type="button"
                            onClick={() => toggleDaySelect(row.dayKeys)}
                            title={allDaySelected ? t("photos.deselectDay") : t("photos.selectDay")}
                            className={`flex h-5 w-5 items-center justify-center rounded-full border transition cursor-pointer ${
                              allDaySelected
                                ? "border-emerald-400 bg-emerald-400 text-zinc-950"
                                : "border-zinc-600 bg-transparent text-zinc-500 hover:border-zinc-300 hover:text-zinc-200"
                            }`}
                          >
                            <Check className="h-3 w-3" />
                          </button>
                          <span>{row.label}</span>
                          <span className="text-[11px] font-normal text-zinc-500">
                            ({row.dayKeys.length})
                          </span>
                        </div>
                      );
                    })()
                  ) : (
                    <div
                      className="flex"
                      style={{ gap: `${ROW_GAP}px`, height: `${row.height}px` }}
                    >
                      {row.tiles.map((tile) => {
                        const actionKey = tile.photo.dedupKey || tile.photo.mediaKey;
                        return (
                          <JustifiedMediaTile
                            key={tile.photo.mediaKey}
                            photo={tile.photo}
                            tileWidth={tile.width}
                            tileHeight={tile.height}
                            isSelected={selected.has(actionKey)}
                            selectMode={selectMode || selected.size > 0}
                            fallbackKind="locked"
                            dragKey={actionKey}
                            getCardDragProps={getCardDragProps}
                            shouldSuppressClick={shouldSuppressClick}
                            onOpen={handleOpenPhoto}
                            onToggleSelect={toggleSelect}
                            onContextMenu={openItemContextMenu}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="shrink-0 flex items-center justify-between border-t border-zinc-800/80 px-4 sm:px-5 py-1.5 text-[11px] text-zinc-500">
        <span>{t("locked.itemsCount", { count: filteredRecords.length })}</span>
        {syncProgress ? (
          <span className="flex items-center gap-1.5 text-emerald-400 tabular-nums">
            <Loader2 className="h-3 w-3 animate-spin" />
            {syncProgress.phase === "enriching"
              ? t("locked.syncEnrichProgress", {
                  enriched: syncProgress.enriched,
                  total: syncProgress.total,
                })
              : t("locked.syncPagesProgress", {
                  pages: syncProgress.pages,
                  items: syncProgress.items,
                })}
          </span>
        ) : !quotaMetaAvailable && items.length > 0 ? (
          <span className="text-[10px] text-amber-400/80 truncate">
            {t("locked.quotaMetaUnknownHint")}
          </span>
        ) : null}
      </div>

      {lightboxIdx !== null && filteredRecords[lightboxIdx] && (
        <Lightbox
          photos={filteredRecords}
          currentIndex={lightboxIdx}
          mode="locked"
          originRect={lightboxOrigin}
          getPreviewUrl={getPreviewUrl}
          onNavigate={setLightboxIdx}
          onClose={() => setLightboxIdx(null)}
          onChanged={() => {
            void syncFull(true);
            onChanged();
          }}
          onToast={onToast}
          onReclaim={async (p) => {
            setLightboxIdx(null);
            await handleStartLockedReclaim([p.mediaKey], true);
          }}
          onScanQuota={async (p) => {
            await handleScanQuota(false, [p.mediaKey]);
          }}
          onUnlock={async (p) => {
            if (!p.dedupKey) return;
            try {
              const n = await bridge.removeFromLockedFolder([p.dedupKey]);
              onToast?.(t("locked.unlockedToast", { count: n }));
              setLightboxIdx(null);
              await syncFull(true);
              onChanged();
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            }
          }}
          onTrash={async (p) => {
            if (!p.dedupKey) return;
            try {
              await bridge.trashPhotos([p.dedupKey], [p.mediaKey]);
              onToast?.(t("photos.trashedToast", { count: 1 }));
              setLightboxIdx(null);
              await syncFull(true);
              onChanged();
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            }
          }}
        />
      )}

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
      <CloudActionDock
        drag={activeDrag}
        actions={(() => {
          const dragKeys = activeDrag?.keys ?? [];
          const dragged = dragKeys.length > 0
            ? allPhotoRecords.filter((p) => p.dedupKey && dragKeys.includes(p.dedupKey))
            : [];
          const hasUnscanned = dragged.some((p) => p.takesUpSpace == null);
          const hasSpace = dragged.some((p) => p.takesUpSpace === true);
          const list: Array<{
            id: string;
            label: string;
            icon: ReactNode;
            tone: "emerald" | "sky" | "rose";
          }> = [];
          if (hasUnscanned) {
            list.push({
              id: "scan_quota",
              label: t("locked.dragScanQuota"),
              icon: <ScanSearch className="h-4 w-4" />,
              tone: "sky",
            });
          }
          if (hasSpace) {
            list.push({
              id: "reclaim",
              label: t("drag.reclaim"),
              icon: <Sparkles className="h-4 w-4" />,
              tone: "emerald",
            });
          }
          list.push(
            {
              id: "unlock",
              label: t("drag.unlock"),
              icon: <Unlock className="h-4 w-4" />,
              tone: "sky",
            },
            {
              id: "trash",
              label: t("drag.trash"),
              icon: <Trash2 className="h-4 w-4" />,
              tone: "rose",
            }
          );
          return list;
        })()}
      />

      <ConfirmDialog
        open={confirmKind === "unlock"}
        title={t("locked.confirmUnlockTitle", { count: selected.size })}
        description={t("locked.confirmUnlockDesc")}
        confirmLabel={t("locked.unlockSelected")}
        cancelLabel={t("common.no")}
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          setConfirmKind(null);
          void handleUnlock();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "trash"}
        title={t("photos.confirmTrashTitle", { count: selected.size })}
        description={t("photos.confirmTrashDesc")}
        confirmLabel={t("photos.confirmTrashBtn")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          setConfirmKind(null);
          void handleTrash();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "scan_quota" || confirmKind === "scan_quota_selected"}
        title={
          confirmKind === "scan_quota_selected"
            ? t("locked.confirmScanQuotaSelectedTitle", { count: scanTargetKeys.length })
            : t("locked.confirmScanQuotaTitle")
        }
        description={t("locked.confirmScanQuotaDesc")}
        confirmLabel={t("locked.confirmScanQuotaBtn")}
        cancelLabel={t("common.no")}
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          const keys = confirmKind === "scan_quota_selected" ? scanTargetKeys : undefined;
          setConfirmKind(null);
          void handleScanQuota(false, keys);
        }}
      />

      <ConfirmDialog
        open={confirmKind === "reclaim_selected" || confirmKind === "reclaim_all"}
        title={t("locked.confirmReclaimTitle", {
          count:
            confirmKind === "reclaim_all"
              ? quotaMetaAvailable
                ? spaceStats.count
                : items.length
              : reclaimTargetKeys.length,
        })}
        description={
          confirmKind === "reclaim_all" && !quotaMetaAvailable
            ? t("locked.confirmReclaimQuotaUnknownDesc", { count: items.length })
            : t("locked.confirmReclaimDesc")
        }
        confirmLabel={
          confirmKind === "reclaim_all" && !quotaMetaAvailable
            ? t("locked.smartReclaimBtn")
            : t("photos.confirmReclaimBtn")
        }
        cancelLabel={t("common.no")}
        onCancel={() => setConfirmKind(null)}
        onConfirm={() => {
          const isAll = confirmKind === "reclaim_all";
          const keys = isAll ? undefined : reclaimTargetKeys;
          setConfirmKind(null);
          if (isAll && !quotaMetaAvailable) {
            void handleSmartReclaimLocked();
          } else {
            void handleStartLockedReclaim(keys, false);
          }
        }}
      />
      <ShareMediaModal
        target={shareTarget}
        onClose={() => setShareTarget(null)}
        onToast={onToast}
      />
    </div>
  );
}
