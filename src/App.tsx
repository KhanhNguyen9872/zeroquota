import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, UploadCloud, WifiOff, X } from "lucide-react";
import { bridge, isTauri } from "./lib/bridge";
import { captureAppError } from "./lib/errorReporter";
import { formatBytes } from "./lib/format";
import { useI18n, type Language, type ThemeMode } from "./lib/i18n";
import type {
  AccountRecord,
  AppSettings,
  PageId,
  QuotaDetails,
  StorageQuota,
  ToolsStatus,
} from "./lib/types";
import { Sidebar } from "./components/Sidebar";
import { TopBar } from "./components/TopBar";
import { QuotaModal } from "./components/QuotaModal";
import { ErrorBanner } from "./components/ErrorBanner";
import { PhotosPage } from "./pages/PhotosPage";
import { AlbumsPage } from "./pages/AlbumsPage";
import { ReclaimerPage } from "./pages/ReclaimerPage";
import { SyncPage } from "./pages/SyncPage";
import { TakeoutPage } from "./pages/TakeoutPage";
import { AccountsPage } from "./pages/AccountsPage";
import { SettingsPage } from "./pages/SettingsPage";

export function App() {
  const { setTheme, setLang, t } = useI18n();
  const prefsHydratedRef = useRef(false);
  const tRef = useRef(t);
  tRef.current = t;
  const [page, setPage] = useState<PageId>("photos");
  const [albumsMounted, setAlbumsMounted] = useState(false);
  const [activeAlbumFilter, setActiveAlbumFilter] = useState("");
  const [accounts, setAccounts] = useState<AccountRecord[]>([]);
  const [quota, setQuota] = useState<StorageQuota>({
    totalUsed: 0,
    totalAvailable: 0,
    usedByGphotos: 0,
  });
  const [quotaDetails, setQuotaDetails] = useState<QuotaDetails | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [tools, setTools] = useState<ToolsStatus | null>(null);
  const [spaceCount, setSpaceCount] = useState(0);
  const [spaceBytes, setSpaceBytes] = useState(0);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [quotaModalOpen, setQuotaModalOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [online, setOnline] = useState(
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [syncing, setSyncing] = useState(false);
  const [syncLabel, setSyncLabel] = useState("");
  const [cachedTotal, setCachedTotal] = useState<number | null>(null);
  const syncingRef = useRef(false);
  const autoSyncedEmailsRef = useRef<Set<string>>(new Set());
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [takeoutPrefill, setTakeoutPrefill] = useState("");
  const [toast, setToast] = useState("");

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 3500);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [accs, q, s, pq, allQ] = await Promise.all([
        bridge.listAccounts(),
        bridge.getQuota(),
        bridge.getSettings(),
        bridge.queryPhotos({ mode: "space_consuming", limit: 1 }),
        bridge.queryPhotos({ mode: "all", limit: 1 }),
      ]);
      setAccounts(accs);
      setQuota(q);
      setSettings(s);
      if (!prefsHydratedRef.current) {
        prefsHydratedRef.current = true;
        try {
          if (!localStorage.getItem("zq_theme") && (s.theme === "dark" || s.theme === "light")) {
            setTheme(s.theme);
          }
          if (!localStorage.getItem("zq_lang") && (s.language === "vi" || s.language === "en")) {
            setLang(s.language);
          }
        } catch {
          // ignore
        }
      }
      setSpaceCount(pq.totalSpaceConsuming);
      setSpaceBytes(pq.bytesSpaceConsuming);
      setCachedTotal(allQ.total);
      if (accs.some((a) => a.isActive)) {
        bridge.getQuotaDetails(false).then(setQuotaDetails).catch(() => {});
      } else {
        setQuotaDetails(null);
      }
    } catch {
      // Backend not ready yet
    }
  }, []);

  useEffect(() => {
    refreshAll();
    bridge.toolsStatus().then(setTools).catch(() => {});
    bridge.getNetworkStatus().then(setOnline).catch(() => {});

    const onBrowserOnline = () => setOnline(true);
    const onBrowserOffline = () => setOnline(false);
    window.addEventListener("online", onBrowserOnline);
    window.addEventListener("offline", onBrowserOffline);

    let cleanupEvents: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "network:status") {
          const data = payload as { online?: boolean };
          if (typeof data?.online === "boolean") setOnline(data.online);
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
          }
        } else if (kind === "library:synced") {
          const data = payload as {
            spaceConsumingCount?: number;
            spaceConsumingBytes?: number;
          };
          if (typeof data?.spaceConsumingCount === "number") {
            setSpaceCount(data.spaceConsumingCount);
            setSpaceBytes(data.spaceConsumingBytes || 0);
            if (data.spaceConsumingCount > 0) {
              setBannerDismissed(false);
            }
          }
          setRefreshSignal((n) => n + 1);
          refreshAll();
        } else if (
          kind === "auth:complete" ||
          kind === "account:switched" ||
          kind === "reclaim:updated" ||
          kind === "takeout:done" ||
          kind === "upload:done"
        ) {
          setRefreshSignal((n) => n + 1);
          refreshAll();
        }
      })
      .then((fn) => {
        cleanupEvents = fn;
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
                const snap = await bridge.enqueueUploads(paths);
                showToast(tRef.current("app.queuedItems", { count: snap.total }));
                setPage("sync");
              } catch (e) {
                showToast(tRef.current("app.queueFailed", { error: String(e) }));
              }
            }
          })
          .then((unlisten) => {
            cleanupDrop = unlisten;
          });
      });
    }

    return () => {
      window.removeEventListener("online", onBrowserOnline);
      window.removeEventListener("offline", onBrowserOffline);
      if (cleanupEvents) cleanupEvents();
      if (cleanupDrop) cleanupDrop();
    };
  }, [refreshAll, showToast]);

  const activeAccount = accounts.find((a) => a.isActive) || null;

  useEffect(() => {
    if (page === "albums") setAlbumsMounted(true);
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
      if ((res.spaceConsumingCount || 0) > 0) {
        setBannerDismissed(false);
        showToast(
          tRef.current("app.syncedWithSpace", {
            items: res.items,
            space: res.spaceConsumingCount || 0,
          })
        );
      } else {
        showToast(tRef.current("app.synced", { items: res.items }));
      }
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

  // Auto-run Sync Library once when an active account has a web session but no local cached metadata yet
  useEffect(() => {
    if (!activeAccount || !activeAccount.hasWebSession || !online) return;
    if (cachedTotal !== 0) return;
    if (syncingRef.current) return;
    const key = activeAccount.email.toLowerCase();
    if (autoSyncedEmailsRef.current.has(key)) return;
    autoSyncedEmailsRef.current.add(key);
    showToast(tRef.current("app.autoSyncingFor", { email: activeAccount.email }));
    void handleSyncLibrary();
  }, [activeAccount, online, cachedTotal, handleSyncLibrary, showToast]);

  const handleQuickUpload = async () => {
    const files = await bridge.pickFiles(true);
    if (files.length === 0) {
      setPage("sync");
      return;
    }
    try {
      const snap = await bridge.enqueueUploads(files);
      showToast(t("app.queuedItems", { count: snap.total }));
      setPage("sync");
    } catch (e) {
      showToast(t("app.queueFailed", { error: String(e) }));
    }
  };

  const handleChangeTheme = useCallback(
    (next: ThemeMode) => {
      setTheme(next);
      setSettings((prev) => {
        if (!prev) return prev;
        const updated: AppSettings = { ...prev, theme: next };
        void bridge.saveSettings(updated).catch(() => {});
        return updated;
      });
    },
    [setTheme]
  );

  const handleChangeLang = useCallback(
    (next: Language) => {
      setLang(next);
      setSettings((prev) => {
        if (!prev) return prev;
        const updated: AppSettings = { ...prev, language: next };
        void bridge.saveSettings(updated).catch(() => {});
        return updated;
      });
    },
    [setLang]
  );

  return (
    <div
      className="relative flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100"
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
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!isTauri() && e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        if (!isTauri()) {
          e.preventDefault();
          setDragging(false);
          setPage("sync");
        }
      }}
    >
      <Sidebar
        active={page}
        onSelect={setPage}
        spaceConsumingCount={spaceCount}
        webEnabled={Boolean(settings?.webEnabled)}
        syncRunning={Boolean(tools?.syncRunning)}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar
          activeAccount={activeAccount}
          quota={quota}
          quotaDetails={quotaDetails}
          settings={settings}
          syncing={syncing}
          syncLabel={syncLabel}
          online={online}
          onSyncLibrary={handleSyncLibrary}
          onQuickUpload={handleQuickUpload}
          onOpenQuotaDetails={() => setQuotaModalOpen(true)}
          onOpenMenu={() => setMobileMenuOpen(true)}
          onChangeTheme={handleChangeTheme}
          onChangeLang={handleChangeLang}
        />

        {!online && (
          <div className="zq-animate-fade flex items-center gap-2 border-b border-rose-500/30 bg-rose-500/10 px-4 sm:px-5 py-2 text-xs text-rose-200">
            <WifiOff className="h-4 w-4 shrink-0 text-rose-400" />
            <span>
              <strong>{t("app.offlineMode")}</strong> — {t("app.offlineDesc")}
            </span>
          </div>
        )}

        {spaceCount > 0 && !bannerDismissed && (
          <div className="zq-animate-fade flex items-center justify-between gap-3 border-b border-amber-500/30 bg-amber-500/10 px-5 py-2 text-xs text-amber-200">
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

        <main className="min-h-0 flex-1 overflow-hidden">
          <div className={page === "photos" ? "h-full" : "hidden"}>
            <PhotosPage
              isActive={page === "photos"}
              activeAccountEmail={activeAccount?.email || ""}
              refreshSignal={refreshSignal}
              initialAlbumKey={activeAlbumFilter}
              onChanged={refreshAll}
              onToast={showToast}
            />
          </div>
          {albumsMounted && (
            <div className={page === "albums" ? "h-full" : "hidden"}>
              <AlbumsPage
                activeAccountEmail={activeAccount?.email || ""}
                refreshSignal={refreshSignal}
                onOpenAlbum={(albumKey) => {
                  setActiveAlbumFilter(albumKey);
                  setPage("photos");
                }}
                onToast={showToast}
              />
            </div>
          )}
          {page === "reclaimer" && (
            <ReclaimerPage
              spaceConsumingCount={spaceCount}
              spaceConsumingBytes={spaceBytes}
              refreshSignal={refreshSignal}
              onChanged={refreshAll}
            />
          )}
          {page === "sync" && (
            <SyncPage
              refreshSignal={refreshSignal}
              activeAccountEmail={activeAccount?.email}
            />
          )}
          {page === "takeout" && <TakeoutPage initialPath={takeoutPrefill} />}
          {page === "accounts" && (
            <AccountsPage
              accounts={accounts}
              onChanged={() => {
                setRefreshSignal((n) => n + 1);
                refreshAll();
              }}
              onSyncAccount={async (email) => {
                if (!activeAccount || activeAccount.email !== email) {
                  await bridge.setActiveAccount(email);
                  await refreshAll();
                }
                void handleSyncLibrary();
              }}
            />
          )}
          {page === "settings" && (
            <SettingsPage
              settings={settings}
              onSaved={(s) => {
                setSettings(s);
                bridge.toolsStatus().then(setTools).catch(() => {});
              }}
            />
          )}
        </main>
      </div>

      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center bg-zinc-950/85 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-3 rounded-3xl border-2 border-dashed border-emerald-400 bg-emerald-500/10 px-16 py-12">
            <UploadCloud className="h-12 w-12 text-emerald-400" />
            <div className="text-lg font-semibold text-emerald-200">
              {t("app.dropOverlay")}
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="zq-animate-toast fixed bottom-5 right-5 z-50 rounded-xl border border-emerald-500/40 bg-zinc-900 px-4 py-2.5 text-xs font-medium text-emerald-200 shadow-2xl">
          {toast}
        </div>
      )}

      <ErrorBanner />

      <QuotaModal
        open={quotaModalOpen}
        initialDetails={quotaDetails}
        spaceConsumingCount={spaceCount}
        spaceConsumingBytes={spaceBytes}
        onClose={() => setQuotaModalOpen(false)}
        onLoaded={setQuotaDetails}
        onOpenReclaimer={() => setPage("reclaimer")}
      />
    </div>
  );
}
export default App;
