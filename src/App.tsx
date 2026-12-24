import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, KeyRound, Power, ShieldAlert, UploadCloud, WifiOff, X } from "lucide-react";
import {
  bridge,
  getApiBaseUrl,
  getWebToken,
  hydrateWebTokenFromUrl,
  isHostedPwa,
  isTauri,
  setApiBaseUrl,
  setWebToken,
  subscribeWebTokenChanged,
  subscribeWebUnauthorized,
  WebUnauthorizedError,
} from "./lib/bridge";
import { activityStore } from "./lib/activityStore";
import { captureAppError } from "./lib/errorReporter";
import { formatBytes } from "./lib/format";
import { useI18n, type Language, type ThemeMode } from "./lib/i18n";
import { useAnimatedPresence } from "./lib/useAnimatedPresence";
import type {
  AccountRecord,
  ActiveReclaimSummary,
  AlbumRecord,
  AppSettings,
  AuthRequiredEvent,
  LiveActivity,
  PageId,
  QuotaDetails,
  ReclaimJobRecord,
  ReclaimPowerCountdownEvent,
  ReclaimProgressEvent,
  StorageQuota,
  ToolsStatus,
  UpdateCheckState,
  UpdateInfo,
  UpdateProgress,
  UploadQueueSnapshot,
  VaultMigrationStatus,
  VaultStatus,
} from "./lib/types";
import { Sidebar, type SidebarBadges } from "./components/Sidebar";
import { TopBar } from "./components/TopBar";
import { ActivityTray, formatActivityTaskTitle } from "./components/ActivityTray";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { PageRouteSkeleton } from "./components/PageSkeletons";
import { ErrorBanner } from "./components/ErrorBanner";
import { VaultLockScreen } from "./components/VaultLockScreen";
import { VaultMigrationScreen } from "./components/VaultMigrationScreen";
import { VaultRecoveryModal } from "./components/VaultRecoveryModal";
import { PhotosPage } from "./pages/PhotosPage";

const QuotaModal = lazy(() =>
  import("./components/QuotaModal").then((m) => ({ default: m.QuotaModal }))
);
const UpdateModal = lazy(() =>
  import("./components/UpdateModal").then((m) => ({ default: m.UpdateModal }))
);
const WebTokenModal = lazy(() =>
  import("./components/WebTokenModal").then((m) => ({ default: m.WebTokenModal }))
);
const ConnectHub = lazy(() =>
  import("./components/ConnectHub").then((m) => ({ default: m.ConnectHub }))
);
const SetupWizard = lazy(() =>
  import("./components/SetupWizard").then((m) => ({ default: m.SetupWizard }))
);
const ProductTour = lazy(() =>
  import("./components/ProductTour").then((m) => ({ default: m.ProductTour }))
);

const DuplicatesPage = lazy(() =>
  import("./pages/DuplicatesPage").then((m) => ({ default: m.DuplicatesPage }))
);

const AlbumsPage = lazy(() =>
  import("./pages/AlbumsPage").then((m) => ({ default: m.AlbumsPage }))
);
const TrashPage = lazy(() =>
  import("./pages/TrashPage").then((m) => ({ default: m.TrashPage }))
);
const LockedFolderPage = lazy(() =>
  import("./pages/LockedFolderPage").then((m) => ({ default: m.LockedFolderPage }))
);
const ReclaimerPage = lazy(() =>
  import("./pages/ReclaimerPage").then((m) => ({ default: m.ReclaimerPage }))
);
const SyncPage = lazy(() =>
  import("./pages/SyncPage").then((m) => ({ default: m.SyncPage }))
);
const TakeoutPage = lazy(() =>
  import("./pages/TakeoutPage").then((m) => ({ default: m.TakeoutPage }))
);
const AccountsPage = lazy(() =>
  import("./pages/AccountsPage").then((m) => ({ default: m.AccountsPage }))
);
const SettingsPage = lazy(() =>
  import("./pages/SettingsPage").then((m) => ({ default: m.SettingsPage }))
);

const EMPTY_QUEUE: UploadQueueSnapshot = {
  status: "idle",
  total: 0,
  completed: 0,
  skipped: 0,
  failed: 0,
  currentId: null,
  items: [],
};

function pickActiveReclaim(jobs: ReclaimJobRecord[]): ActiveReclaimSummary | null {
  const active = jobs.find((j) =>
    ["running", "reuploading", "await_trash_purge", "paused", "paused_offline"].includes(j.status)
  );
  if (!active) return null;
  return {
    jobId: active.id,
    status: active.status,
    step: active.status,
    completed: active.completedItems,
    failed: active.failedItems,
    total: active.totalItems,
  };
}

function KeepAlivePane({ active, children }: { active: boolean; children: ReactNode }) {
  return (
    <div
      className={active ? "h-full min-h-0 min-w-0 max-w-full overflow-x-hidden zq-animate-page" : "hidden"}
      aria-hidden={!active}
    >
      {children}
    </div>
  );
}

export function App() {
  const { setTheme, setLang, t } = useI18n();
  const prefsHydratedRef = useRef(false);
  const tRef = useRef(t);
  tRef.current = t;
  const [page, setPage] = useState<PageId>("photos");
  const [mountedPages, setMountedPages] = useState<Set<PageId>>(() => new Set(["photos"]));
  const [activeAlbumFilter, setActiveAlbumFilter] = useState("");
  const [accounts, setAccounts] = useState<AccountRecord[]>([]);
  const [quota, setQuota] = useState<StorageQuota>({
    totalUsed: 0,
    totalAvailable: 0,
    usedByGphotos: 0,
  });
  const [quotaDetails, setQuotaDetails] = useState<QuotaDetails | null>(null);
  const [quotaDetailsByAccount, setQuotaDetailsByAccount] = useState<
    Record<string, QuotaDetails>
  >({});
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const settingsRef = useRef<AppSettings | null>(null);
  settingsRef.current = settings;
  const setThemeRef = useRef(setTheme);
  setThemeRef.current = setTheme;
  const setLangRef = useRef(setLang);
  setLangRef.current = setLang;
  const [tools, setTools] = useState<ToolsStatus | null>(null);
  const [spaceCount, setSpaceCount] = useState(0);
  const [spaceBytes, setSpaceBytes] = useState(0);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [quotaModalOpen, setQuotaModalOpen] = useState(false);
  const [quotaModalEmail, setQuotaModalEmail] = useState<string | null>(null);
  const lastActiveAccountEmailRef = useRef<string>("");
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateCheckState, setUpdateCheckState] = useState<UpdateCheckState>({
    status: "idle",
    checkedAtMs: null,
  });
  const startupUpdateCheckedRef = useRef(false);
  const pendingAutoUpdateRef = useRef(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateModalMode, setUpdateModalMode] = useState<"update" | "reinstall">("update");
  const [updateProgress, setUpdateProgress] = useState<UpdateProgress | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [online, setOnline] = useState(
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [authAlert, setAuthAlert] = useState<AuthRequiredEvent | null>(null);
  const [powerCountdown, setPowerCountdown] = useState<ReclaimPowerCountdownEvent | null>(null);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const vaultStatusRef = useRef<VaultStatus | null>(null);
  vaultStatusRef.current = vaultStatus;
  const [vaultMigration, setVaultMigration] = useState<VaultMigrationStatus | null>(null);
  const [recoveryDismissed, setRecoveryDismissed] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncLabel, setSyncLabel] = useState("");
  const [lockedProbing, setLockedProbing] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [uploadQueue, setUploadQueue] = useState<UploadQueueSnapshot>(EMPTY_QUEUE);
  const [confirmLockJobs, setConfirmLockJobs] = useState<string[] | null>(null);
  const [activeReclaim, setActiveReclaim] = useState<ActiveReclaimSummary | null>(null);
  const [cachedTotal, setCachedTotal] = useState<number | null>(null);
  const [albumsList, setAlbumsList] = useState<AlbumRecord[]>([]);
  const [trashBadge, setTrashBadge] = useState<{ count: number; hasMore: boolean }>({
    count: 0,
    hasMore: false,
  });
  const [lockedCount, setLockedCount] = useState(0);
  const [lockedHasMore, setLockedHasMore] = useState(false);
  const [lockedSpace, setLockedSpace] = useState<{ count: number; bytes: number }>({
    count: 0,
    bytes: 0,
  });
  const [dupSummary, setDupSummary] = useState<{ count: number; wastedBytes: number }>({
    count: 0,
    wastedBytes: 0,
  });
  const [syncFoldersMeta, setSyncFoldersMeta] = useState<{ total: number; enabled: number }>({
    total: 0,
    enabled: 0,
  });
  const remoteBadgeProbedForRef = useRef("");
  const remoteBadgeInFlightRef = useRef("");
  const syncingRef = useRef(false);
  const autoSyncedEmailsRef = useRef<Set<string>>(new Set());
  const splashDismissedRef = useRef(false);
  const bootStartedAtRef = useRef(Date.now());
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dropOverlay = useAnimatedPresence(dragging, 180);
  const [takeoutPrefill, setTakeoutPrefill] = useState("");
  const [toast, setToast] = useState("");
  const toastTimerRef = useRef<number | null>(null);
  const [webTokenModalOpen, setWebTokenModalOpen] = useState(false);
  const [webTokenRequired, setWebTokenRequired] = useState(false);
  const [webTokenReason, setWebTokenReason] = useState("");
  const [hasWebToken, setHasWebToken] = useState(() => Boolean(getWebToken()));
  const hostedPwa = isHostedPwa();
  const [activeServerUrl, setActiveServerUrl] = useState(() => getApiBaseUrl());
  const [showConnectHub, setShowConnectHub] = useState(() => {
    if (!isHostedPwa()) return false;
    const h = typeof window !== "undefined" ? window.location.hash || "" : "";
    const q = typeof window !== "undefined" ? window.location.search || "" : "";
    if (/^#hub\b/i.test(h) || /url=/i.test(h) || /[?&]url=/i.test(q)) return true;
    return !getApiBaseUrl();
  });
  const [skipHubAutoConnect, setSkipHubAutoConnect] = useState(false);
  const [hubNotice, setHubNotice] = useState("");
  const [serverEpoch, setServerEpoch] = useState(0);
  const [remoteUnreachable, setRemoteUnreachable] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const onboardingCheckedRef = useRef(false);
  const browserUploadInputRef = useRef<HTMLInputElement>(null);

  const vaultLocked = Boolean(vaultStatus?.locked);
  const vaultMigrating = Boolean(vaultMigration?.active);
  const vaultRecoveryVisible = Boolean(
    vaultStatus &&
      !vaultLocked &&
      !vaultMigrating &&
      vaultStatus.recovery?.pending &&
      !recoveryDismissed
  );
  const vaultBlockingUi =
    vaultStatus === null || vaultLocked || vaultMigrating || vaultRecoveryVisible;
  const hasActiveAppProcess = Boolean(
    vaultBlockingUi ||
      activeReclaim !== null ||
      uploadQueue.status === "running" ||
      syncing ||
      lockedProbing ||
      batchBusy ||
      wizardOpen ||
      webTokenModalOpen
  );
  const vaultBlockingUiRef = useRef(vaultBlockingUi);
  vaultBlockingUiRef.current = vaultBlockingUi;
  const hasActiveAppProcessRef = useRef(hasActiveAppProcess);
  hasActiveAppProcessRef.current = hasActiveAppProcess;

  const liveActivity = useMemo<LiveActivity>(
    () => ({
      librarySyncing: syncing,
      librarySyncLabel: syncLabel,
      uploadQueue,
      activeReclaim,
    }),
    [syncing, syncLabel, uploadQueue, activeReclaim]
  );

  const dismissSplash = useCallback(() => {
    if (splashDismissedRef.current) return;
    splashDismissedRef.current = true;
    const el = document.getElementById("zq-boot-splash");
    if (!el) return;
    el.classList.add("zq-splash-hide");
    window.setTimeout(() => {
      el.remove();
    }, 320);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast("");
    }, 3500);
  }, []);

  const executeLockVault = useCallback(() => {
    void bridge
      .lockVault()
      .then((s) => setVaultStatus(s))
      .catch((e) => showToast(String(e)));
  }, [showToast]);

  const requestLockVault = useCallback(() => {
    const runningLabels: string[] = [];
    const seen = new Set<string>();
    const addLabel = (label: string) => {
      const trimmed = label.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        runningLabels.push(trimmed);
      }
    };
    if (
      activeReclaim &&
      ["running", "reuploading", "await_trash_purge"].includes(activeReclaim.status)
    ) {
      addLabel(t("activity.kind.reclaim_job"));
    }
    if (uploadQueue.status === "running") {
      addLabel(t("activity.kind.upload_queue"));
    }
    if (syncing) {
      addLabel(t("activity.kind.sync_library"));
    }
    if (lockedProbing) {
      addLabel(t("activity.kind.probe_locked"));
    }
    for (const task of activityStore.getSnapshot()) {
      if (task.status === "running") {
        addLabel(formatActivityTaskTitle(task, t));
      }
    }
    if (runningLabels.length === 0) {
      executeLockVault();
      return;
    }
    setConfirmLockJobs(runningLabels);
  }, [activeReclaim, uploadQueue.status, syncing, lockedProbing, t, executeLockVault]);

  const applyQuotaDetails = useCallback(
    (details: QuotaDetails, emailHint?: string, forceUpdateTotals = false) => {
      const k = (details.accountEmail || emailHint || "").trim().toLowerCase();
      if (!k) return;
      const photosBytes =
        details.services.length > 0
          ? details.services.find((s) => s.code === 3)?.bytes ?? 0
          : undefined;
      setQuotaDetailsByAccount((prev) => ({ ...prev, [k]: details }));
      if (forceUpdateTotals && details.totalBytes > 0) {
        setAccounts((prev) =>
          prev.map((a) =>
            a.email.toLowerCase() === k
              ? {
                  ...a,
                  totalUsed: details.usedBytes,
                  totalAvailable: details.totalBytes,
                  usedByGphotos: photosBytes ?? a.usedByGphotos,
                }
              : a
          )
        );
      }
      if (lastActiveAccountEmailRef.current === k) {
        setQuotaDetails(details);
        if (forceUpdateTotals && details.totalBytes > 0) {
          setQuota((prev) => ({
            totalUsed: details.usedBytes,
            totalAvailable: details.totalBytes,
            usedByGphotos: photosBytes ?? prev.usedByGphotos,
          }));
        }
      }
    },
    []
  );

  const resetAccountScopedUi = useCallback((nextEmail?: string) => {
    const normalized = (nextEmail || "").trim().toLowerCase();
    lastActiveAccountEmailRef.current = normalized;
    // Immediately unmount all inactive account-scoped pages so zero stale DOM/data leaks across accounts
    setMountedPages(new Set([pageRef.current]));
    setActiveAlbumFilter("");
    setAuthAlert(null);
    setBannerDismissed(false);
    setQuotaModalOpen(false);
    setQuotaModalEmail(null);
    setSpaceCount(0);
    setSpaceBytes(0);
    setCachedTotal(null);
    setAlbumsList([]);
    setTrashBadge({ count: 0, hasMore: false });
    setLockedCount(0);
    setLockedHasMore(false);
    setLockedSpace({ count: 0, bytes: 0 });
    setDupSummary({ count: 0, wastedBytes: 0 });
    setSyncFoldersMeta({ total: 0, enabled: 0 });
    setUploadQueue(EMPTY_QUEUE);
    setActiveReclaim(null);
    setQuota({ totalUsed: 0, totalAvailable: 0, usedByGphotos: 0 });
    setQuotaDetails(null);
    remoteBadgeProbedForRef.current = "";
    remoteBadgeInFlightRef.current = "";
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [accs, q, s, pq, allQ, uq, rjobs, cachedBadges] = await Promise.all([
        bridge.listAccounts(),
        bridge.getQuota(),
        bridge.getSettings(),
        bridge.queryPhotos({ mode: "space_consuming", limit: 1 }),
        bridge.queryPhotos({ mode: "all", limit: 1 }),
        bridge.getUploadQueue().catch(() => EMPTY_QUEUE),
        bridge.listReclaimJobs().catch(() => [] as ReclaimJobRecord[]),
        bridge.getSidebarBadges(false).catch(() => null),
      ]);
      setAccounts(accs);
      setQuota(q);
      setSettings(s);
      setUploadQueue(uq);
      setActiveReclaim(pickActiveReclaim(rjobs));
      bridge.getVaultStatus().then(setVaultStatus).catch(() => {});
      if (!onboardingCheckedRef.current) {
        onboardingCheckedRef.current = true;
        try {
          const done = localStorage.getItem("zq_onboarding_done") === "1";
          if (!done) {
            if (accs.length === 0) {
              setWizardOpen(true);
            } else {
              localStorage.setItem("zq_onboarding_done", "1");
            }
          }
        } catch {
          // ignore
        }
      }
      if (!prefsHydratedRef.current) {
        prefsHydratedRef.current = true;
        try {
          if (
            !localStorage.getItem("zq_theme") &&
            (s.theme === "dark" || s.theme === "light" || s.theme === "auto")
          ) {
            setTheme(s.theme);
          }
          if (!localStorage.getItem("zq_lang") && (s.language === "vi" || s.language === "en")) {
            setLang(s.language);
          }
        } catch {
          // ignore
        }
      }
      const presentEmails = new Set(accs.map((a) => a.email.toLowerCase()));
      for (const seen of Array.from(autoSyncedEmailsRef.current)) {
        if (!presentEmails.has(seen)) {
          autoSyncedEmailsRef.current.delete(seen);
        }
      }
      setQuotaDetailsByAccount((prev) => {
        let changed = false;
        const next: Record<string, QuotaDetails> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (presentEmails.has(k)) next[k] = v;
          else changed = true;
        }
        return changed ? next : prev;
      });
      const activeAcc = accs.find((a) => a.isActive);
      const activeEm = activeAcc?.email || "";
      const activeKey = activeEm.toLowerCase();
      if (
        lastActiveAccountEmailRef.current &&
        lastActiveAccountEmailRef.current !== activeKey
      ) {
        // Active account changed (e.g. switched/removed/imported) -> unmount stale pages immediately
        setMountedPages(new Set([pageRef.current]));
        setActiveAlbumFilter("");
        setAuthAlert(null);
        setQuotaModalOpen(false);
        setQuotaModalEmail(null);
        setQuotaDetails(null);
        remoteBadgeProbedForRef.current = "";
        remoteBadgeInFlightRef.current = "";
      }
      lastActiveAccountEmailRef.current = activeKey;

      if (activeAcc) {
        setSpaceCount(pq.totalSpaceConsuming);
        setSpaceBytes(pq.bytesSpaceConsuming);
        setCachedTotal(allQ.total);
        if (cachedBadges) {
          setLockedCount(cachedBadges.lockedCount);
          setLockedHasMore(cachedBadges.lockedHasMore);
          setLockedSpace({
            count: cachedBadges.lockedSpaceCount,
            bytes: cachedBadges.lockedSpaceBytes,
          });
          setTrashBadge({
            count: cachedBadges.trashCount,
            hasMore: cachedBadges.trashHasMore,
          });
        } else {
          setLockedCount(0);
          setLockedHasMore(false);
          setLockedSpace({ count: 0, bytes: 0 });
          setTrashBadge({ count: 0, hasMore: false });
        }
        bridge
          .getQuotaDetails(false, activeEm)
          .then((qd) => {
            applyQuotaDetails(qd, activeEm, false);
            const driftThreshold = Math.max(10 * 1024 * 1024, q.totalUsed * 0.01);
            if (q.totalUsed > 0 && Math.abs(q.totalUsed - qd.usedBytes) > driftThreshold) {
              bridge
                .getQuotaDetails(true, activeEm)
                .then((freshQd) => {
                  applyQuotaDetails(freshQd, activeEm, true);
                })
                .catch(() => {});
            }
          })
          .catch(() => {});
        bridge.listAlbums().then(setAlbumsList).catch(() => {});
        bridge
          .listSyncFolders()
          .then((list) =>
            setSyncFoldersMeta({
              total: list.length,
              enabled: list.filter((f) => f.enabled).length,
            })
          )
          .catch(() => {});
        bridge
          .getDuplicateSummary()
          .then((res) =>
            setDupSummary({
              count: res.totalDuplicateItems,
              wastedBytes: res.totalWastedBytes,
            })
          )
          .catch(() => {});
        if (
          activeKey &&
          activeAcc?.hasWebSession &&
          remoteBadgeProbedForRef.current !== activeKey &&
          remoteBadgeInFlightRef.current !== activeKey
        ) {
          remoteBadgeInFlightRef.current = activeKey;
          bridge
            .getSidebarBadges(true)
            .then((fresh) => {
              remoteBadgeProbedForRef.current = activeKey;
              setLockedCount(fresh.lockedCount);
              setLockedHasMore(fresh.lockedHasMore);
              setLockedSpace({
                count: fresh.lockedSpaceCount,
                bytes: fresh.lockedSpaceBytes,
              });
              setTrashBadge({
                count: fresh.trashCount,
                hasMore: fresh.trashHasMore,
              });
            })
            .catch(() => {})
            .finally(() => {
              if (remoteBadgeInFlightRef.current === activeKey) {
                remoteBadgeInFlightRef.current = "";
              }
            });
        }
      } else {
        setSpaceCount(0);
        setSpaceBytes(0);
        setCachedTotal(0);
        setAlbumsList([]);
        setTrashBadge({ count: 0, hasMore: false });
        setLockedCount(0);
        setLockedHasMore(false);
        setLockedSpace({ count: 0, bytes: 0 });
        setDupSummary({ count: 0, wastedBytes: 0 });
        setSyncFoldersMeta({ total: 0, enabled: 0 });
        remoteBadgeProbedForRef.current = "";
        remoteBadgeInFlightRef.current = "";
        setQuotaDetails(null);
        setActiveReclaim(null);
        setAuthAlert(null);
        setUploadQueue(EMPTY_QUEUE);
      }
    } catch {
      // Backend not ready yet
    } finally {
      const elapsed = Date.now() - bootStartedAtRef.current;
      const wait = Math.max(0, 260 - elapsed);
      window.setTimeout(() => dismissSplash(), wait);
    }
  }, [dismissSplash, applyQuotaDetails]);

  const handleRefreshAndBump = useCallback(() => {
    remoteBadgeProbedForRef.current = "";
    setRefreshSignal((n) => n + 1);
    void refreshAll();
  }, [refreshAll]);

  const handleTrashCountChange = useCallback((count: number, hasMore: boolean) => {
    setTrashBadge((prev) =>
      prev.count === count && prev.hasMore === hasMore ? prev : { count, hasMore }
    );
  }, []);

  const handleLockedCountChange = useCallback((count: number) => {
    setLockedCount((prev) => (prev === count ? prev : count));
    setLockedHasMore(false);
  }, []);

  const handleDuplicatesSummary = useCallback((count: number, wastedBytes: number) => {
    setDupSummary((prev) =>
      prev.count === count && prev.wastedBytes === wastedBytes
        ? prev
        : { count, wastedBytes }
    );
  }, []);

  useEffect(() => {
    if (hostedPwa && (showConnectHub || !activeServerUrl)) {
      dismissSplash();
      return;
    }
    setRemoteUnreachable(false);
    hydrateWebTokenFromUrl();
    setHasWebToken(Boolean(getWebToken()));
    const unsubToken = subscribeWebTokenChanged(() => {
      setHasWebToken(Boolean(getWebToken()));
    });
    const unsubUnauth = !isTauri()
      ? subscribeWebUnauthorized((reason) => {
          setWebTokenReason(reason || "unauthorized");
          setWebTokenRequired(true);
          setWebTokenModalOpen(true);
        })
      : () => {};

    refreshAll();
    bridge
      .getVaultStatus()
      .then((vs) => {
        setRemoteUnreachable(false);
        setVaultStatus(vs);
        if (vs.locked) dismissSplash();
      })
      .catch((err) => {
        if (hostedPwa && !(err instanceof WebUnauthorizedError)) {
          setRemoteUnreachable(true);
          dismissSplash();
        }
      });
    bridge
      .getVaultMigrationStatus()
      .then((ms) => {
        if (ms && ms.active) {
          setVaultMigration(ms);
          dismissSplash();
        }
      })
      .catch(() => {});
    const splashFailsafe = window.setTimeout(() => dismissSplash(), 3500);
    bridge.toolsStatus().then(setTools).catch(() => {});
    bridge.getNetworkStatus().then(setOnline).catch(() => {});

    const onBrowserOnline = () => setOnline(true);
    const onBrowserOffline = () => setOnline(false);
    window.addEventListener("online", onBrowserOnline);
    window.addEventListener("offline", onBrowserOffline);

    let refreshBurstTimer: number | null = null;
    const scheduleRefreshAll = () => {
      if (refreshBurstTimer !== null) return;
      refreshBurstTimer = window.setTimeout(() => {
        refreshBurstTimer = null;
        void refreshAll();
      }, 250);
    };
    let disposed = false;
    let cleanupEvents: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "app:second_instance") {
          showToast(tRef.current("app.alreadyRunning"));
        } else if (kind === "network:status") {
          const data = payload as { online?: boolean };
          if (typeof data?.online === "boolean") setOnline(data.online);
        } else if (kind === "update:progress") {
          setUpdateProgress(payload as UpdateProgress);
        } else if (kind === "sync:state") {
          const data = payload as { enabled?: boolean; running?: boolean };
          if (typeof data?.enabled === "boolean") {
            setSettings((prev) =>
              prev ? { ...prev, autoSyncEnabled: data.enabled! } : prev
            );
          }
          if (typeof data?.running === "boolean") {
            setTools((prev) =>
              prev ? { ...prev, syncRunning: data.running! } : prev
            );
          }
        } else if (kind === "settings:updated") {
          if (vaultStatusRef.current?.locked) return;
          bridge
            .getSettings()
            .then((next) => {
              setSettings(next);
              if (next.theme === "dark" || next.theme === "light" || next.theme === "auto") {
                setThemeRef.current(next.theme);
              }
              if (next.language === "en" || next.language === "vi") {
                setLangRef.current(next.language);
              }
            })
            .catch(() => {});
        } else if (kind === "library:sync_progress") {
          const p = payload as {
            phase?: string;
            items?: number;
            enriched?: number;
            albums?: number;
          };
          if (p?.phase === "timeline") {
            setSyncLabel(tRef.current("app.syncingItems", { count: (p.items || 0).toLocaleString() }));
          } else if (p?.phase === "enriching") {
            setSyncLabel(tRef.current("app.enrichingItems", { count: (p.enriched || 0).toLocaleString() }));
          } else if (p?.phase === "albums") {
            setSyncLabel(tRef.current("app.syncingAlbums", { count: p.albums || 0 }));
          } else if (p?.phase === "trash") {
            setSyncLabel(tRef.current("app.syncingTrash"));
          } else if (p?.phase === "locked") {
            setSyncLabel(tRef.current("app.syncingLocked"));
          }
        } else if (kind === "library:synced") {
          const data = payload as {
            reconciledAfterReclaim?: boolean;
            spaceConsumingCount?: number;
            spaceConsumingBytes?: number;
            trashSynced?: boolean;
            trashCount?: number;
            trashHasMore?: boolean;
            lockedSynced?: boolean;
            lockedCount?: number;
            lockedSpaceCount?: number;
            lockedSpaceBytes?: number;
          };
          if (typeof data?.trashCount === "number") {
            setTrashBadge({
              count: data.trashCount,
              hasMore: Boolean(data.trashHasMore),
            });
          }
          if (typeof data?.lockedCount === "number") {
            setLockedCount(data.lockedCount);
            setLockedHasMore(false);
            setLockedSpace({
              count: data.lockedSpaceCount || 0,
              bytes: data.lockedSpaceBytes || 0,
            });
          }
          if (typeof data?.spaceConsumingCount === "number") {
            const count = data.spaceConsumingCount;
            const bytes = data.spaceConsumingBytes || 0;
            setSpaceCount(count);
            setSpaceBytes(bytes);
            if (count === 0) {
              setBannerDismissed(true);
            } else {
              setBannerDismissed(false);
            }
            if (data.reconciledAfterReclaim) {
              if (count === 0) {
                showToast(tRef.current("reclaim.allClearToast"));
              } else {
                showToast(
                  tRef.current("reclaim.stillDetectedToast", {
                    count,
                    size: formatBytes(bytes),
                  })
                );
              }
            }
          }
          setRefreshSignal((n) => n + 1);
          setAuthAlert(null);
          scheduleRefreshAll();
        } else if (kind === "vault:recovery_required") {
          const vs = payload as VaultStatus;
          if (vs && typeof vs.locked === "boolean") {
            setVaultStatus(vs);
            setRecoveryDismissed(false);
          }
        } else if (kind === "vault:locked_http") {
          bridge
            .getVaultStatus()
            .then((vs) => {
              setVaultStatus(vs);
              if (vs.locked) {
                setQuotaModalOpen(false);
                setUpdateModalOpen(false);
                setWizardOpen(false);
                setTourOpen(false);
              }
            })
            .catch(() => {});
        } else if (kind === "vault:status_changed") {
          const vs = payload as VaultStatus;
          if (vs && typeof vs.locked === "boolean") {
            const wasLocked = Boolean(vaultStatusRef.current?.locked);
            setVaultStatus(vs);
            if (vs.locked) {
              setQuotaModalOpen(false);
              setUpdateModalOpen(false);
              setWizardOpen(false);
              setTourOpen(false);
            } else if (wasLocked) {
              if (vs.autoResetTriggered) {
                showToast(tRef.current("vault.autoResetToast"));
              }
              setRecoveryDismissed(false);
              remoteBadgeProbedForRef.current = "";
              setRefreshSignal((n) => n + 1);
              scheduleRefreshAll();
            }
          }
        } else if (kind === "vault:migration_progress") {
          const ms = payload as VaultMigrationStatus;
          if (ms && typeof ms.active === "boolean") {
            setVaultMigration(ms);
            if (ms.active) dismissSplash();
          }
        } else if (kind === "locked:probe_progress") {
          setLockedProbing(true);
        } else if (kind === "locked:probe_done") {
          setLockedProbing(false);
        } else if (kind === "batch:progress") {
          const bp = payload as { done?: boolean; status?: string };
          const finished =
            bp?.done === true ||
            bp?.status === "done" ||
            bp?.status === "error" ||
            bp?.status === "cancelled";
          setBatchBusy(!finished);
        } else if (kind === "auth:required") {
          const ev = payload as AuthRequiredEvent;
          if (ev?.email) {
            setAuthAlert(ev);
          }
        } else if (kind === "queue:updated") {
          bridge.getUploadQueue().then(setUploadQueue).catch(() => {});
        } else if (kind === "reclaim:progress") {
          const ev = payload as ReclaimProgressEvent;
          if (
            ["done", "stopped", "cancelled", "failed", "completed_with_errors"].includes(ev.status)
          ) {
            setActiveReclaim(null);
          } else {
            setActiveReclaim({
              jobId: ev.jobId,
              status: ev.status,
              step: ev.step,
              completed: ev.completed,
              failed: ev.failed,
              total: ev.total,
            });
          }
        } else if (kind === "reclaim:power_countdown") {
          const ev = payload as ReclaimPowerCountdownEvent;
          if (ev.error) {
            setPowerCountdown(null);
            showToast(t("reclaim.power.errorToast", { error: ev.error }));
          } else if (ev.cancelled || (ev.remainingSecs <= 0 && !ev.executing)) {
            setPowerCountdown(null);
          } else {
            setPowerCountdown(ev);
          }
        } else if (
          kind === "auth:complete" ||
          kind === "auth:reverified" ||
          kind === "account:switched" ||
          kind === "reclaim:updated" ||
          kind === "takeout:done" ||
          kind === "upload:done"
        ) {
          if (kind === "account:switched") {
            const ev = payload as { email?: string };
            resetAccountScopedUi(ev?.email);
          } else if (kind === "auth:complete" || kind === "auth:reverified") {
            setAuthAlert(null);
          }
          setRefreshSignal((n) => n + 1);
          scheduleRefreshAll();
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else cleanupEvents = fn;
      });

    let cleanupDrop: (() => void) | undefined;
    if (isTauri()) {
      import("@tauri-apps/api/webview").then(({ getCurrentWebview }) => {
        getCurrentWebview()
          .onDragDropEvent(async (event) => {
            if (event.payload.type === "enter" || event.payload.type === "over") {
              setDragging(true);
            } else if (event.payload.type === "leave") {
              setDragging(false);
            } else if (event.payload.type === "drop") {
              setDragging(false);
              const paths = event.payload.paths || [];
              if (paths.length === 0) return;
              if (paths.length === 1 && paths[0].toLowerCase().endsWith(".zip")) {
                setTakeoutPrefill(paths[0]);
                setPage("takeout");
                return;
              }
              try {
                const toLocked = pageRef.current === "sync" && uploadTargetRef.current === "locked";
                const targetAlbumTitle =
                  !toLocked && pageRef.current === "photos" && activeAlbumKeyRef.current
                    ? albumsRef.current.find((a) => a.albumKey === activeAlbumKeyRef.current)?.title
                    : undefined;
                const snap = await bridge.enqueueUploads(paths, targetAlbumTitle, toLocked);
                setUploadQueue(snap);
                showToast(
                  tRef.current(toLocked ? "sync.queuedAddedLocked" : "app.queuedItems", {
                    count: snap.total,
                  })
                );
                setPage("sync");
              } catch (e) {
                showToast(tRef.current("app.queueFailed", { error: String(e) }));
              }
            }
          })
          .then((unlisten) => {
            if (disposed) unlisten();
            else cleanupDrop = unlisten;
          });
      });
    }

    return () => {
      disposed = true;
      unsubToken();
      unsubUnauth();
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      if (refreshBurstTimer !== null) {
        window.clearTimeout(refreshBurstTimer);
        refreshBurstTimer = null;
      }
      window.clearTimeout(splashFailsafe);
      window.removeEventListener("online", onBrowserOnline);
      window.removeEventListener("offline", onBrowserOffline);
      if (cleanupEvents) cleanupEvents();
      if (cleanupDrop) cleanupDrop();
    };
  }, [refreshAll, showToast, dismissSplash, hostedPwa, showConnectHub, activeServerUrl, serverEpoch]);

  const activeAccount = accounts.find((a) => a.isActive) || null;

  useEffect(() => {
    setMountedPages((prev) => {
      if (prev.has(page)) return prev;
      const next = new Set(prev);
      next.add(page);
      return next;
    });
  }, [page]);

  const handleSyncLibrary = useCallback(async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    setSyncLabel(tRef.current("topbar.syncing"));
    try {
      const res = await bridge.syncLibrary();
      setSpaceCount(res.spaceConsumingCount || 0);
      setSpaceBytes(res.spaceConsumingBytes || 0);
      if (typeof res.trashCount === "number") {
        setTrashBadge({
          count: res.trashCount,
          hasMore: Boolean(res.trashHasMore),
        });
      }
      if (typeof res.lockedCount === "number") {
        setLockedCount(res.lockedCount);
        setLockedHasMore(false);
        setLockedSpace({
          count: res.lockedSpaceCount || 0,
          bytes: res.lockedSpaceBytes || 0,
        });
      }
      const failedParts: string[] = [];
      if (res.trashSynced === false) failedParts.push(tRef.current("nav.trash"));
      if (res.lockedSynced === false) failedParts.push(tRef.current("nav.locked"));
      const baseMsg =
        (res.spaceConsumingCount || 0) > 0
          ? tRef.current("app.syncedWithSpace", {
              items: res.items,
              space: res.spaceConsumingCount || 0,
            })
          : tRef.current("app.synced", { items: res.items });
      const extras =
        res.trashSynced && res.lockedSynced
          ? tRef.current("app.syncedExtras", {
              trash: res.trashCount ?? 0,
              locked: res.lockedCount ?? 0,
            })
          : "";
      const warn =
        failedParts.length > 0
          ? tRef.current("app.syncPartialWarning", { parts: failedParts.join(", ") })
          : "";
      if ((res.spaceConsumingCount || 0) > 0) {
        setBannerDismissed(false);
      }
      showToast(`${baseMsg}${extras}${warn}`);
      setRefreshSignal((n) => n + 1);
      await refreshAll();
    } catch (err) {
      void captureAppError(err, "sync_library", "ui:action");
      showToast(
        tRef.current("app.syncFailed", {
          error: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      syncingRef.current = false;
      setSyncing(false);
      setSyncLabel("");
    }
  }, [refreshAll, showToast]);

  // Auto-run Sync Library once only on Desktop when an active account has never synced yet.
  // WebUI/Connect sessions read cached state from the host and never trigger hidden syncs.
  useEffect(() => {
    if (!isTauri()) return;
    if (!activeAccount || !activeAccount.hasWebSession || !online) return;
    if (activeAccount.lastSyncedAt && activeAccount.lastSyncedAt > 0) return;
    if (cachedTotal !== 0) return;
    if (syncingRef.current) return;
    const key = activeAccount.email.toLowerCase();
    if (autoSyncedEmailsRef.current.has(key)) return;
    autoSyncedEmailsRef.current.add(key);
    showToast(tRef.current("app.autoSyncingFor", { email: activeAccount.email }));
    void handleSyncLibrary();
  }, [activeAccount, online, cachedTotal, handleSyncLibrary, showToast]);

  const handleDisconnectServer = useCallback(() => {
    if (!hostedPwa) return;
    setMobileMenuOpen(false);
    setApiBaseUrl("");
    setWebToken("");
    setActiveServerUrl("");
    setAccounts([]);
    setVaultStatus(null);
    setRemoteUnreachable(false);
    setWebTokenModalOpen(false);
    setWebTokenRequired(false);
    setWebTokenReason("");
    setHubNotice("");
    resetAccountScopedUi("");
    setSkipHubAutoConnect(true);
    setShowConnectHub(true);
    setServerEpoch((n) => n + 1);
  }, [hostedPwa, resetAccountScopedUi]);

  const activeAlbumKeyRef = useRef<string | null>(activeAlbumFilter);
  activeAlbumKeyRef.current = activeAlbumFilter;
  const uploadTargetRef = useRef<"photos" | "locked">("photos");
  const pageRef = useRef<PageId>(page);
  pageRef.current = page;
  const albumsRef = useRef<AlbumRecord[]>(albumsList);
  albumsRef.current = albumsList;

  const sidebarBadges = useMemo<SidebarBadges>(
    () => ({
      photosCount: cachedTotal ?? 0,
      albumsCount: albumsList.length,
      trashCount: trashBadge.count,
      trashHasMore: trashBadge.hasMore,
      lockedCount,
      lockedHasMore,
      lockedSpaceCount: lockedSpace.count,
      lockedSpaceBytes: lockedSpace.bytes,
      duplicateCount: dupSummary.count,
      duplicateWastedBytes: dupSummary.wastedBytes,
      spaceConsumingBytes: spaceBytes,
      syncFolderCount: syncFoldersMeta.total,
      syncEnabledFolderCount: syncFoldersMeta.enabled,
      accountsCount: accounts.length,
      hasAuthAlert: Boolean(authAlert),
    }),
    [
      cachedTotal,
      albumsList.length,
      trashBadge,
      lockedCount,
      lockedHasMore,
      lockedSpace,
      dupSummary,
      spaceBytes,
      syncFoldersMeta,
      accounts.length,
      authAlert,
    ]
  );

  const handleBrowserUploadFiles = useCallback(
    async (files: File[], album?: string) => {
      if (files.length === 0) return;
      showToast(tRef.current("photos.uploadingBrowserFiles", { count: files.length }));
      try {
        const snap = await bridge.uploadBrowserFiles(files, album);
        setUploadQueue(snap);
        showToast(tRef.current("app.queuedItems", { count: files.length }));
        setPage("sync");
      } catch (e) {
        showToast(tRef.current("app.queueFailed", { error: String(e) }));
      }
    },
    [showToast]
  );

  const handleQuickUpload = async () => {
    if (!isTauri()) {
      browserUploadInputRef.current?.click();
      return;
    }
    const files = await bridge.pickFiles(true);
    if (files.length === 0) {
      setPage("sync");
      return;
    }
    try {
      const snap = await bridge.enqueueUploads(files);
      setUploadQueue(snap);
      showToast(t("app.queuedItems", { count: snap.total }));
      setPage("sync");
    } catch (e) {
      showToast(t("app.queueFailed", { error: String(e) }));
    }
  };

  const handleChangeTheme = useCallback(
    (next: ThemeMode) => {
      setTheme(next);
      const cur = settingsRef.current;
      if (!cur) return;
      const updated: AppSettings = { ...cur, theme: next };
      setSettings(updated);
      void bridge.saveSettings(updated).catch(() => {});
    },
    [setTheme]
  );

  const handleChangeLang = useCallback(
    (next: Language) => {
      setLang(next);
      const cur = settingsRef.current;
      if (!cur) return;
      const updated: AppSettings = { ...cur, language: next };
      setSettings(updated);
      void bridge.saveSettings(updated).catch(() => {});
    },
    [setLang]
  );

  const handleCheckForUpdates = useCallback(
    async (silent = false): Promise<UpdateInfo | null> => {
      setUpdateCheckState((prev) => ({ ...prev, status: "checking", error: undefined }));
      try {
        const info = await bridge.checkForUpdates();
        setUpdateInfo(info);
        setUpdateCheckState({
          status: info.hasUpdate ? "available" : "up_to_date",
          checkedAtMs: Date.now(),
        });
        if (info.hasUpdate) {
          let skipped = settings?.skippedUpdateVersion || "";
          if (!skipped) {
            try {
              skipped = localStorage.getItem("zq_skipped_update_version") || "";
            } catch {
              // ignore
            }
          }
          const wantsOpen = !silent || skipped !== info.tagName;
          if (wantsOpen) {
            if (silent && hasActiveAppProcessRef.current) {
              // Defer automatic Update Available modal while locked, encrypting/decrypting,
              // recovering vault, or running an active reclaim/upload/sync/scan process.
              pendingAutoUpdateRef.current = true;
            } else if (!vaultBlockingUiRef.current) {
              pendingAutoUpdateRef.current = false;
              setUpdateModalMode("update");
              setUpdateProgress(null);
              setUpdateModalOpen(true);
            }
          }
        } else if (!silent) {
          showToast(tRef.current("update.upToDate", { version: `v${info.currentVersion}` }));
        }
        return info;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setUpdateCheckState({
          status: "error",
          checkedAtMs: Date.now(),
          error: msg,
        });
        if (!silent) {
          showToast(tRef.current("update.checkFailed", { error: msg }));
        }
        return null;
      }
    },
    [showToast]
  );

  const handleReinstallApp = useCallback(async (): Promise<void> => {
    try {
      const info = await bridge.getReinstallInfo();
      setUpdateInfo(info);
      setUpdateModalMode("reinstall");
      setUpdateProgress(null);
      setUpdateModalOpen(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast(tRef.current("update.reinstallFailed", { error: msg }));
    }
  }, [showToast]);

  // Block browser reload (F5 / Ctrl+R) and DevTools / View Source (F12 / Ctrl+Shift+I/J/C / Ctrl+U)
  // inside the Desktop Tauri app while preserving normal browser WebUI shortcuts.
  useEffect(() => {
    if (!isTauri()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      const isReload = key === "f5" || (mod && key === "r");
      const isDevTools =
        key === "f12" ||
        (mod && e.shiftKey && (key === "i" || key === "j" || key === "c")) ||
        (e.metaKey && e.altKey && (key === "i" || key === "j" || key === "c")) ||
        (mod && !e.shiftKey && key === "u");
      if (isReload || isDevTools) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // Close Update modal immediately if a blocking vault gate (lock screen / encrypt / decrypt) activates
  useEffect(() => {
    if (vaultLocked || vaultMigrating) {
      setUpdateModalOpen(false);
    }
  }, [vaultLocked, vaultMigrating]);

  // Surface a deferred auto-update modal once the app is unlocked, migration finishes, and idle
  useEffect(() => {
    if (!pendingAutoUpdateRef.current || hasActiveAppProcess || !updateInfo?.hasUpdate) return;
    pendingAutoUpdateRef.current = false;
    setUpdateModalMode("update");
    setUpdateProgress(null);
    setUpdateModalOpen(true);
  }, [hasActiveAppProcess, updateInfo]);

  // Automatic startup & periodic background update check (default ON; respects toggle
  // and waits until vault is unlocked and no encryption/decryption migration is running)
  useEffect(() => {
    if (!settings || settings.autoCheckUpdates === false || vaultBlockingUi) return;
    let startupTimer: number | undefined;
    if (!startupUpdateCheckedRef.current) {
      startupTimer = window.setTimeout(() => {
        if (vaultBlockingUiRef.current) return;
        startupUpdateCheckedRef.current = true;
        void handleCheckForUpdates(true);
      }, 3000);
    }
    const interval = window.setInterval(() => {
      if (vaultBlockingUiRef.current) return;
      void handleCheckForUpdates(true);
    }, 6 * 60 * 60 * 1000);
    return () => {
      if (startupTimer !== undefined) window.clearTimeout(startupTimer);
      window.clearInterval(interval);
    };
  }, [settings?.autoCheckUpdates, vaultBlockingUi, handleCheckForUpdates]);

  const handleToggleAutoSync = useCallback(
    async (enabled: boolean) => {
      try {
        const updated = await bridge.setAutoSync(enabled);
        setSettings(updated);
        bridge.toolsStatus().then(setTools).catch(() => {});
        showToast(tRef.current(enabled ? "sync.autoSyncOnToast" : "sync.autoSyncOffToast"));
      } catch (e) {
        showToast(String(e));
      }
    },
    [showToast]
  );

  return (
    <div
      className="relative flex h-dvh w-full overflow-hidden bg-zinc-950 text-zinc-100"
      onContextMenu={(e) => {
        const el = e.target as HTMLElement | null;
        if (
          el &&
          (el.tagName === "INPUT" ||
            el.tagName === "TEXTAREA" ||
            el.isContentEditable ||
            el.closest("input, textarea, [contenteditable='true']"))
        ) {
          return;
        }
        e.preventDefault();
      }}
      onDragOver={(e) => {
        if (!isTauri()) {
          const hasFiles = Array.from(e.dataTransfer?.types || []).includes("Files");
          if (!hasFiles) return;
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!isTauri() && e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        if (!isTauri()) {
          const hasFiles = Array.from(e.dataTransfer?.types || []).includes("Files");
          if (!hasFiles) return;
          e.preventDefault();
          setDragging(false);
          const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
          if (dropped.length > 0) {
            const targetAlbumTitle =
              pageRef.current === "photos" && activeAlbumKeyRef.current
                ? albumsRef.current.find((a) => a.albumKey === activeAlbumKeyRef.current)?.title
                : undefined;
            void handleBrowserUploadFiles(dropped, targetAlbumTitle);
          }
        }
      }}
    >
      {hostedPwa && showConnectHub ? (
        <div className="h-full w-full flex-1 overflow-y-auto overflow-x-hidden overscroll-contain">
          <Suspense fallback={null}>
            <ConnectHub
              activeServerUrl={activeServerUrl}
              initialNotice={hubNotice}
              skipAutoConnect={skipHubAutoConnect}
              onConnectInPlace={(dev) => {
                setApiBaseUrl(dev.url);
                setWebToken(dev.token);
                setActiveServerUrl(dev.url);
                setVaultStatus(null);
                setRemoteUnreachable(false);
                setHubNotice("");
                setSkipHubAutoConnect(false);
                setWebTokenModalOpen(false);
                setWebTokenRequired(false);
                setShowConnectHub(false);
                setServerEpoch((n) => n + 1);
              }}
              onCancel={
                activeServerUrl && !remoteUnreachable
                  ? () => setShowConnectHub(false)
                  : undefined
              }
            />
          </Suspense>
        </div>
      ) : hostedPwa && remoteUnreachable && vaultStatus === null ? (
        <div className="flex h-full w-full flex-1 items-center justify-center overflow-y-auto bg-zinc-950 p-5">
          <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900/70 p-6 text-center space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-rose-500/30 bg-rose-500/10 text-rose-400">
              <WifiOff className="h-6 w-6" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-base font-bold text-zinc-100">{t("hub.serverOfflineTitle")}</h2>
              <p className="text-xs text-zinc-400 break-all font-mono">{activeServerUrl}</p>
              <p className="text-xs text-zinc-400 leading-relaxed">{t("hub.serverOfflineDesc")}</p>
            </div>
            <div className="flex flex-col sm:flex-row gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  setRemoteUnreachable(false);
                  setServerEpoch((n) => n + 1);
                }}
                className="flex-1 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                {t("common.retry")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setHubNotice(t("hub.allOfflineNotice"));
                  setShowConnectHub(true);
                }}
                className="flex-1 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
              >
                {t("webAuth.openHub")}
              </button>
            </div>
          </div>
        </div>
      ) : (
      <>
      {!vaultLocked && !vaultMigrating && vaultStatus !== null && (
        <>
      <Sidebar
        active={page}
        onSelect={setPage}
        spaceConsumingCount={spaceCount}
        badges={sidebarBadges}
        liveActivity={liveActivity}
        webEnabled={Boolean(settings?.webEnabled)}
        autoSyncEnabled={Boolean(settings?.autoSyncEnabled)}
        downloadLimitKbps={settings?.downloadLimitKbps ?? 0}
        uploadLimitKbps={settings?.uploadLimitKbps ?? 0}
        syncRunning={Boolean(tools?.syncRunning)}
        onToggleAutoSync={handleToggleAutoSync}
        updateInfo={updateInfo}
        onOpenUpdate={() => {
          setUpdateModalMode("update");
          setUpdateProgress(null);
          setUpdateModalOpen(true);
        }}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        canLockVault={Boolean(vaultStatus?.hasPassword && !vaultStatus.locked)}
        onLockVault={requestLockVault}
        onDisconnectServer={hostedPwa ? handleDisconnectServer : undefined}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <TopBar
          activeAccount={activeAccount}
          quota={quota}
          quotaDetails={quotaDetails}
          settings={settings}
          syncing={syncing}
          syncLabel={syncLabel}
          online={online}
          activePage={page}
          liveActivity={liveActivity}
          onNavigate={setPage}
          onSyncLibrary={handleSyncLibrary}
          onQuickUpload={handleQuickUpload}
          onOpenQuotaDetails={() => {
            setQuotaModalEmail(null);
            setQuotaModalOpen(true);
          }}
          onOpenWebToken={() => {
            setWebTokenRequired(false);
            setWebTokenReason("");
            setWebTokenModalOpen(true);
          }}
          onOpenHub={
            hostedPwa
              ? () => {
                  setHubNotice("");
                  setShowConnectHub(true);
                }
              : undefined
          }
          hasWebToken={hasWebToken}
          onStartTour={() => setTourOpen(true)}
          onOpenMenu={() => setMobileMenuOpen(true)}
          onChangeTheme={handleChangeTheme}
          onChangeLang={handleChangeLang}
        />

        {powerCountdown && (
          <div className="zq-animate-fade flex flex-wrap items-center justify-between gap-3 border-b border-amber-500/50 bg-amber-500/15 px-4 sm:px-5 py-2.5 text-xs text-amber-100">
            <div className="flex items-center gap-2.5 min-w-0">
              <Power className="h-4 w-4 shrink-0 text-amber-400" />
              <div className="min-w-0">
                <div className="font-semibold">
                  {powerCountdown.executing
                    ? t("reclaim.power.executing", {
                        action: t(
                          powerCountdown.action === "sleep"
                            ? "reclaim.power.sleep"
                            : powerCountdown.action === "restart"
                            ? "reclaim.power.restart"
                            : "reclaim.power.shutdown"
                        ),
                      })
                    : t("reclaim.power.countdownTitle", {
                        action: t(
                          powerCountdown.action === "sleep"
                            ? "reclaim.power.sleep"
                            : powerCountdown.action === "restart"
                            ? "reclaim.power.restart"
                            : "reclaim.power.shutdown"
                        ),
                        secs: powerCountdown.remainingSecs,
                      })}
                </div>
                {!powerCountdown.executing && (
                  <div className="text-[11px] text-amber-200/80">
                    {t("reclaim.power.countdownDesc")}
                  </div>
                )}
              </div>
            </div>
            {!powerCountdown.executing && (
              <button
                type="button"
                onClick={() => {
                  void bridge
                    .cancelReclaimPowerAction()
                    .then(() => {
                      setPowerCountdown(null);
                      showToast(t("reclaim.power.cancelledToast"));
                    })
                    .catch((e) => showToast(String(e)));
                }}
                className="shrink-0 rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-300 cursor-pointer"
              >
                {t("reclaim.power.cancel")}
              </button>
            )}
          </div>
        )}

        {!online && (
          <div className="zq-animate-fade flex items-center gap-2 border-b border-rose-500/30 bg-rose-500/10 px-4 sm:px-5 py-2 text-xs text-rose-200">
            <WifiOff className="h-4 w-4 shrink-0 text-rose-400" />
            <span>
              <strong>{t("app.offlineMode")}</strong> — {t("app.offlineDesc")}
            </span>
          </div>
        )}

        {authAlert && (
          <div
            className={`zq-animate-fade flex flex-wrap items-center justify-between gap-3 border-b px-4 sm:px-5 py-2 text-xs ${
              ["account_locked", "account_disabled", "account_blocked"].includes(authAlert.status)
                ? "border-rose-500/40 bg-rose-500/10 text-rose-200"
                : "border-amber-500/40 bg-amber-500/10 text-amber-200"
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span className="truncate">
                <strong>{t("app.authAlertTitle")}:</strong>{" "}
                {authAlert.status === "account_locked"
                  ? t("app.authAlertLocked", { email: authAlert.email })
                  : authAlert.status === "account_disabled"
                  ? t("app.authAlertDisabled", { email: authAlert.email })
                  : authAlert.status === "account_blocked"
                  ? t("app.authAlertBlocked", { email: authAlert.email })
                  : authAlert.status === "service_unavailable"
                  ? t("app.authAlert503", { email: authAlert.email })
                  : t("app.authAlertExpired", { email: authAlert.email })}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {isTauri() && (
                <>
                  {!authAlert.needsFullOauth && authAlert.status !== "service_unavailable" && (
                    <button
                      onClick={() =>
                        void bridge
                          .openReauthWindow("https://photos.google.com/")
                          .catch((e) => showToast(String(e)))
                      }
                      className="rounded-lg bg-amber-400 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-amber-300 cursor-pointer"
                    >
                      {t("app.reVerifyBtn")}
                    </button>
                  )}
                  <button
                    onClick={() =>
                      void bridge
                        .openMobileLogin(false, authAlert.email)
                        .catch((e) => showToast(String(e)))
                    }
                    className="flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
                  >
                    <KeyRound className="h-3 w-3" /> {t("app.reOauthBtn")}
                  </button>
                </>
              )}
              <button
                onClick={() => setAuthAlert(null)}
                className="rounded-lg p-1 hover:bg-white/10 cursor-pointer"
                aria-label={t("app.dismissAlert")}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {spaceCount > 0 && !bannerDismissed && page !== "reclaimer" && (
          <div className="zq-animate-fade flex items-center justify-between gap-2 sm:gap-3 border-b border-amber-500/30 bg-amber-500/10 px-3 sm:px-5 py-1.5 sm:py-2 text-[11px] sm:text-xs text-amber-200">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
              <span className="truncate">
                {t("app.quotaDetectedPrefix")} <strong>{spaceCount}</strong>{" "}
                {t("app.quotaDetectedSuffix", { size: formatBytes(spaceBytes) })}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => setPage("reclaimer")}
                className="rounded-lg bg-amber-400 px-3 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-amber-300 cursor-pointer"
              >
                {t("app.openReclaimer")}
              </button>
              <button
                onClick={() => setBannerDismissed(true)}
                className="rounded-lg p-1 text-amber-300 hover:bg-amber-500/20 cursor-pointer"
                aria-label={t("app.dismissAlert")}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        <ActivityTray currentPage={page} onNavigate={setPage} />

        <main className="min-h-0 flex-1 overflow-hidden">
          {mountedPages.has("photos") && (
            <KeepAlivePane active={page === "photos"}>
              <PhotosPage
                key={activeAccount?.email.toLowerCase() || "__none__"}
                isActive={page === "photos"}
                activeAccountEmail={activeAccount?.email || ""}
                refreshSignal={refreshSignal}
                initialAlbumKey={activeAlbumFilter}
                onChanged={refreshAll}
                onToast={showToast}
              />
            </KeepAlivePane>
          )}
          <Suspense fallback={<PageRouteSkeleton />}>
            {mountedPages.has("albums") && (
              <KeepAlivePane active={page === "albums"}>
                <AlbumsPage
                  key={activeAccount?.email.toLowerCase() || "__none__"}
                  isActive={page === "albums"}
                  activeAccountEmail={activeAccount?.email || ""}
                  refreshSignal={refreshSignal}
                  onOpenAlbum={(albumKey) => {
                    setActiveAlbumFilter(albumKey);
                    setPage("photos");
                  }}
                  onUploadFilesToAlbum={(files, albumTitle) =>
                    void handleBrowserUploadFiles(files, albumTitle)
                  }
                  onOpenReclaimer={() => setPage("reclaimer")}
                  onChanged={refreshAll}
                  onToast={showToast}
                />
              </KeepAlivePane>
            )}
            {mountedPages.has("trash") && (
              <KeepAlivePane active={page === "trash"}>
                <TrashPage
                  key={activeAccount?.email.toLowerCase() || "__none__"}
                  isActive={page === "trash"}
                  activeAccountEmail={activeAccount?.email || ""}
                  refreshSignal={refreshSignal}
                  onTrashCountChange={handleTrashCountChange}
                  onChanged={refreshAll}
                  onToast={showToast}
                />
              </KeepAlivePane>
            )}
            {mountedPages.has("locked") && (
              <KeepAlivePane active={page === "locked"}>
                <LockedFolderPage
                  key={activeAccount?.email.toLowerCase() || "__none__"}
                  isActive={page === "locked"}
                  activeAccountEmail={activeAccount?.email || ""}
                  refreshSignal={refreshSignal}
                  onLockedCountChange={handleLockedCountChange}
                  onOpenReclaimer={() => setPage("reclaimer")}
                  onChanged={refreshAll}
                  onToast={showToast}
                />
              </KeepAlivePane>
            )}
            {mountedPages.has("duplicates") && (
              <KeepAlivePane active={page === "duplicates"}>
                <DuplicatesPage
                  key={activeAccount?.email.toLowerCase() || "__none__"}
                  isActive={page === "duplicates"}
                  activeAccountEmail={activeAccount?.email || ""}
                  refreshSignal={refreshSignal}
                  onDuplicatesSummary={handleDuplicatesSummary}
                  onChanged={refreshAll}
                  onToast={showToast}
                />
              </KeepAlivePane>
            )}
            {mountedPages.has("reclaimer") && (
              <KeepAlivePane active={page === "reclaimer"}>
                <ReclaimerPage
                  key={activeAccount?.email.toLowerCase() || "__none__"}
                  isActive={page === "reclaimer"}
                  spaceConsumingCount={spaceCount}
                  spaceConsumingBytes={spaceBytes}
                  usedByGphotos={quota.usedByGphotos}
                  syncing={syncing}
                  liveActivity={liveActivity}
                  onSyncLibrary={handleSyncLibrary}
                  onOpenTrash={() => setPage("trash")}
                  onOpenLockedFolder={() => setPage("locked")}
                  onOpenSync={() => setPage("sync")}
                  onToast={showToast}
                  refreshSignal={refreshSignal}
                  onChanged={refreshAll}
                />
              </KeepAlivePane>
            )}
            {mountedPages.has("sync") && (
              <KeepAlivePane active={page === "sync"}>
                <SyncPage
                  key={activeAccount?.email.toLowerCase() || "__none__"}
                  refreshSignal={refreshSignal}
                  activeAccountEmail={activeAccount?.email}
                  autoSyncEnabled={Boolean(settings?.autoSyncEnabled)}
                  onToggleAutoSync={handleToggleAutoSync}
                  sharedQueue={uploadQueue}
                  onQueueChange={setUploadQueue}
                  onUploadTargetChange={(target) => {
                    uploadTargetRef.current = target;
                  }}
                  activeReclaim={activeReclaim}
                  onOpenReclaimer={() => setPage("reclaimer")}
                  onToast={showToast}
                />
              </KeepAlivePane>
            )}
            {mountedPages.has("takeout") && (
              <KeepAlivePane active={page === "takeout"}>
                <TakeoutPage
                  key={activeAccount?.email.toLowerCase() || "__none__"}
                  initialPath={takeoutPrefill}
                  refreshSignal={refreshSignal}
                />
              </KeepAlivePane>
            )}
            {mountedPages.has("accounts") && (
              <KeepAlivePane active={page === "accounts"}>
                <AccountsPage
                  accounts={accounts}
                  syncing={syncing}
                  liveActivity={liveActivity}
                  quotaDetailsByAccount={quotaDetailsByAccount}
                  onQuotaDetailsLoaded={(em, details) => {
                    applyQuotaDetails(details, em, false);
                  }}
                  onOpenQuotaDetails={(em) => {
                    setQuotaModalEmail(em);
                    setQuotaModalOpen(true);
                  }}
                  onAccountSwitched={(em) => {
                    resetAccountScopedUi(em);
                    setRefreshSignal((n) => n + 1);
                    void refreshAll();
                  }}
                  onChanged={handleRefreshAndBump}
                  onSyncAccount={async (email) => {
                    if (!activeAccount || activeAccount.email !== email) {
                      await bridge.setActiveAccount(email);
                      resetAccountScopedUi(email);
                      await refreshAll();
                    }
                    void handleSyncLibrary();
                  }}
                />
              </KeepAlivePane>
            )}
            {mountedPages.has("settings") && (
              <KeepAlivePane active={page === "settings"}>
                <SettingsPage
                  isActive={page === "settings"}
                  settings={settings}
                  onSaved={(s) => {
                    setSettings(s);
                    bridge.toolsStatus().then(setTools).catch(() => {});
                  }}
                  updateInfo={updateInfo}
                  updateCheckState={updateCheckState}
                  onOpenUpdate={() => {
                    setUpdateModalMode("update");
                    setUpdateProgress(null);
                    setUpdateModalOpen(true);
                  }}
                  onCheckUpdates={() => handleCheckForUpdates(false)}
                  onReinstall={handleReinstallApp}
                  onStartTour={() => setTourOpen(true)}
                  onOpenWizard={() => setWizardOpen(true)}
                  vaultStatus={vaultStatus}
                  onVaultStatusChange={setVaultStatus}
                  onRequestLockVault={requestLockVault}
                />
              </KeepAlivePane>
            )}
          </Suspense>
        </main>
      </div>
        </>
      )}

      <input
        ref={browserUploadInputRef}
        type="file"
        multiple
        accept="image/*,video/*,.heic,.heif,.dng,.raw,.zip"
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = "";
          if (picked.length > 0) void handleBrowserUploadFiles(picked);
        }}
      />

      {dropOverlay.mounted && (
        <div
          className={`pointer-events-none fixed inset-0 z-[90] flex flex-col items-center justify-center bg-zinc-950/85 backdrop-blur-sm transition-opacity duration-[180ms] ease-out ${
            dropOverlay.visible ? "opacity-100" : "opacity-0"
          }`}
        >
          <div
            className={`flex flex-col items-center gap-3 rounded-3xl border-2 border-dashed border-emerald-400 bg-emerald-500/10 px-12 sm:px-16 py-10 sm:py-12 transition-transform duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
              dropOverlay.visible ? "scale-100" : "scale-95"
            }`}
          >
            <UploadCloud className="h-12 w-12 text-emerald-400" />
            <div className="text-lg font-semibold text-emerald-200 text-center">
              {t("app.dropOverlay")}
            </div>
          </div>
        </div>
      )}

      {toast &&
        createPortal(
          <div
            role="status"
            aria-live="polite"
            onClick={() => setToast("")}
            className="zq-animate-toast fixed bottom-[calc(1.25rem+env(safe-area-inset-bottom))] right-4 sm:right-5 z-[200] max-w-[calc(100vw-2rem)] sm:max-w-md rounded-xl border border-emerald-500/40 bg-zinc-900/95 px-4 py-2.5 text-xs font-medium text-emerald-200 shadow-2xl backdrop-blur-md break-words cursor-pointer"
          >
            {toast}
          </div>,
          document.body
        )}

      <ErrorBanner />

      {vaultLocked && vaultStatus && (
        <VaultLockScreen
          status={vaultStatus}
          onUnlocked={(next) => {
            setVaultStatus(next);
            setRecoveryDismissed(false);
            remoteBadgeProbedForRef.current = "";
            if (next.autoResetTriggered) {
              showToast(t("vault.autoResetToast"));
            }
            bridge
              .getVaultMigrationStatus()
              .then((ms) => {
                if (ms && ms.active) setVaultMigration(ms);
              })
              .catch(() => {});
            setRefreshSignal((n) => n + 1);
            void refreshAll();
          }}
        />
      )}

      {!vaultLocked && <VaultMigrationScreen status={vaultMigration} />}

      {vaultRecoveryVisible && vaultStatus && (
        <VaultRecoveryModal
          open
          status={vaultStatus}
          onDismiss={() => setRecoveryDismissed(true)}
          onDiscarded={(next, files, bytes) => {
            setVaultStatus(next);
            setRecoveryDismissed(false);
            showToast(
              t("vault.recoveryDiscardedToast", {
                files,
                size: formatBytes(bytes),
              })
            );
            setRefreshSignal((n) => n + 1);
            void refreshAll();
          }}
        />
      )}

      <Suspense fallback={null}>
        {webTokenModalOpen && !vaultLocked && !vaultMigrating && (
          <WebTokenModal
            open={webTokenModalOpen}
            required={webTokenRequired}
            reason={webTokenReason}
            onClose={() => setWebTokenModalOpen(false)}
            onOpenHub={
              hostedPwa
                ? () => {
                    setWebTokenModalOpen(false);
                    setHubNotice("");
                    setShowConnectHub(true);
                  }
                : undefined
            }
            onAuthenticated={() => {
              setWebTokenModalOpen(false);
              setWebTokenRequired(false);
              setWebTokenReason("");
              showToast(t("webAuth.connectedToast"));
              bridge.getVaultStatus().then(setVaultStatus).catch(() => {});
              setRefreshSignal((n) => n + 1);
              void refreshAll();
            }}
          />
        )}

        {quotaModalOpen && !vaultBlockingUi && (() => {
          const targetEmail = quotaModalEmail || activeAccount?.email || undefined;
          const targetKey = targetEmail ? targetEmail.toLowerCase() : "";
          const isTargetActive =
            !quotaModalEmail ||
            (activeAccount !== null &&
              activeAccount.email.toLowerCase() === targetKey);
          const initial = targetKey
            ? quotaDetailsByAccount[targetKey] || (isTargetActive ? quotaDetails : null)
            : quotaDetails;
          const targetAccount = targetKey
            ? accounts.find((a) => a.email.toLowerCase() === targetKey) || null
            : activeAccount;
          const targetLiveQuota = isTargetActive
            ? quota
            : targetAccount
              ? {
                  totalUsed: targetAccount.totalUsed,
                  totalAvailable: targetAccount.totalAvailable,
                  usedByGphotos: targetAccount.usedByGphotos || 0,
                }
              : null;
          return (
            <QuotaModal
              open={quotaModalOpen}
              accountEmail={targetEmail}
              initialDetails={initial}
              liveQuota={targetLiveQuota}
              spaceConsumingCount={isTargetActive ? spaceCount : 0}
              spaceConsumingBytes={isTargetActive ? spaceBytes : 0}
              onClose={() => {
                setQuotaModalOpen(false);
                setQuotaModalEmail(null);
              }}
              onLoaded={(d, isRefresh) => {
                applyQuotaDetails(d, targetEmail, Boolean(isRefresh));
              }}
              onOpenReclaimer={() => {
                setQuotaModalOpen(false);
                setQuotaModalEmail(null);
                setPage("reclaimer");
              }}
            />
          );
        })()}

        {updateModalOpen && !vaultBlockingUi && (
          <UpdateModal
            open={updateModalOpen}
            mode={updateModalMode}
            update={updateInfo}
            progress={updateProgress}
            onClose={() => setUpdateModalOpen(false)}
            onResetProgress={() => setUpdateProgress(null)}
            onSkipVersion={(tag) => {
              try {
                localStorage.setItem("zq_skipped_update_version", tag);
              } catch {
                // ignore
              }
              if (settings) {
                const next = { ...settings, skippedUpdateVersion: tag };
                setSettings(next);
                void bridge.saveSettings(next).catch(() => {});
              }
              setUpdateModalOpen(false);
            }}
          />
        )}

        {wizardOpen && !webTokenModalOpen && !vaultBlockingUi && (
          <SetupWizard
            open={wizardOpen && !webTokenModalOpen && !vaultBlockingUi}
            accounts={accounts}
            settings={settings}
            onChangeTheme={handleChangeTheme}
            onChangeLang={handleChangeLang}
            onAccountsChanged={handleRefreshAndBump}
            onSaveAutoStart={async (enabled) => {
              if (!settings) return;
              const next = { ...settings, autoStartEnabled: enabled };
              setSettings(next);
              await bridge.saveSettings(next);
            }}
            onSaveTimezone={async (tzName, offsetHours) => {
              if (!settings) return;
              const next = {
                ...settings,
                defaultTimezoneName: tzName,
                defaultTimezoneOffsetHours: offsetHours,
              };
              setSettings(next);
              await bridge.saveSettings(next);
            }}
            onFinish={({ startTour, startSync }) => {
              try {
                localStorage.setItem("zq_onboarding_done", "1");
              } catch {
                // ignore
              }
              setWizardOpen(false);
              if (startSync) {
                void handleSyncLibrary();
              }
              if (startTour) {
                window.setTimeout(() => setTourOpen(true), 220);
              }
            }}
            onSkip={() => {
              try {
                localStorage.setItem("zq_onboarding_done", "1");
              } catch {
                // ignore
              }
              setWizardOpen(false);
            }}
          />
        )}

        {tourOpen && !vaultBlockingUi && (
          <ProductTour
            open={tourOpen && !vaultBlockingUi}
            onClose={() => {
              setTourOpen(false);
              setMobileMenuOpen(false);
            }}
            onNavigate={setPage}
            onSetMobileMenu={setMobileMenuOpen}
          />
        )}
      </Suspense>
      </>
      )}

      <ConfirmDialog
        open={confirmLockJobs !== null}
        title={t("vault.confirmLockActiveTitle")}
        description={t("vault.confirmLockActiveDesc", {
          jobs: (confirmLockJobs ?? []).join(", "),
        })}
        confirmLabel={t("vault.confirmLockActiveYes")}
        cancelLabel={t("common.no")}
        danger
        onCancel={() => setConfirmLockJobs(null)}
        onConfirm={() => {
          setConfirmLockJobs(null);
          executeLockVault();
        }}
      />
    </div>
  );
}
export default App;
