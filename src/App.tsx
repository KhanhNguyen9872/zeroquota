import { useCallback, useEffect, useState } from "react";
import { UploadCloud } from "lucide-react";
import { bridge, isTauri } from "./lib/bridge";
import type {
  AccountRecord,
  AppSettings,
  PageId,
  StorageQuota,
  ToolsStatus,
} from "./lib/types";
import { Sidebar } from "./components/Sidebar";
import { TopBar } from "./components/TopBar";
import { PhotosPage } from "./pages/PhotosPage";
import { ReclaimerPage } from "./pages/ReclaimerPage";
import { SyncPage } from "./pages/SyncPage";
import { TakeoutPage } from "./pages/TakeoutPage";
import { DuplicatesPage } from "./pages/DuplicatesPage";
import { AccountsPage } from "./pages/AccountsPage";
import { SettingsPage } from "./pages/SettingsPage";

export function App() {
  const [page, setPage] = useState<PageId>("photos");
  const [accounts, setAccounts] = useState<AccountRecord[]>([]);
  const [quota, setQuota] = useState<StorageQuota>({
    totalUsed: 0,
    totalAvailable: 0,
    usedByGphotos: 0,
  });
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [tools, setTools] = useState<ToolsStatus | null>(null);
  const [spaceCount, setSpaceCount] = useState(0);
  const [spaceBytes, setSpaceBytes] = useState(0);
  const [syncing, setSyncing] = useState(false);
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
      const [accs, q, s, pq] = await Promise.all([
        bridge.listAccounts(),
        bridge.getQuota(),
        bridge.getSettings(),
        bridge.queryPhotos({ mode: "space_consuming", limit: 1 }),
      ]);
      setAccounts(accs);
      setQuota(q);
      setSettings(s);
      setSpaceCount(pq.totalSpaceConsuming);
      setSpaceBytes(pq.bytesSpaceConsuming);
    } catch {
      // Backend not ready yet
    }
  }, []);

  useEffect(() => {
    refreshAll();
    bridge.toolsStatus().then(setTools).catch(() => {});

    let cleanupEvents: (() => void) | undefined;
    bridge
      .subscribeEvents(() => {
        setRefreshSignal((n) => n + 1);
        refreshAll();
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
              showToast(`Uploading ${paths.length} item(s)...`);
              try {
                const res = await bridge.uploadPaths(paths, undefined, true);
                showToast(`Uploaded ${res.succeeded}/${res.total} (skipped ${res.skipped})`);
                setRefreshSignal((n) => n + 1);
              } catch (e) {
                showToast(`Upload failed: ${String(e)}`);
              }
            }
          })
          .then((unlisten) => {
            cleanupDrop = unlisten;
          });
      });
    }

    return () => {
      if (cleanupEvents) cleanupEvents();
      if (cleanupDrop) cleanupDrop();
    };
  }, [refreshAll, showToast]);

  const activeAccount = accounts.find((a) => a.isActive) || null;

  const handleSyncLibrary = async () => {
    setSyncing(true);
    try {
      await bridge.syncLibrary();
      setRefreshSignal((n) => n + 1);
      await refreshAll();
    } finally {
      setSyncing(false);
    }
  };

  const handleQuickUpload = async () => {
    const files = await bridge.pickFiles(true);
    if (files.length === 0) {
      setPage("sync");
      return;
    }
    showToast(`Uploading ${files.length} file(s)...`);
    const res = await bridge.uploadPaths(files, undefined, true);
    showToast(`Uploaded ${res.succeeded}/${res.total}`);
    setRefreshSignal((n) => n + 1);
  };

  return (
    <div
      className="relative flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100"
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
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar
          activeAccount={activeAccount}
          quota={quota}
          settings={settings}
          syncing={syncing}
          onSyncLibrary={handleSyncLibrary}
          onQuickUpload={handleQuickUpload}
        />

        <main className="min-h-0 flex-1 overflow-hidden">
          {page === "photos" && (
            <PhotosPage refreshSignal={refreshSignal} onChanged={refreshAll} />
          )}
          {page === "reclaimer" && (
            <ReclaimerPage
              spaceConsumingCount={spaceCount}
              spaceConsumingBytes={spaceBytes}
              refreshSignal={refreshSignal}
              onChanged={refreshAll}
            />
          )}
          {page === "sync" && <SyncPage refreshSignal={refreshSignal} />}
          {page === "takeout" && <TakeoutPage initialPath={takeoutPrefill} />}
          {page === "duplicates" && <DuplicatesPage />}
          {page === "accounts" && (
            <AccountsPage accounts={accounts} onChanged={refreshAll} />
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
              Drop files or ZIP to upload
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed bottom-5 right-5 z-50 rounded-xl border border-emerald-500/40 bg-zinc-900 px-4 py-2.5 text-xs font-medium text-emerald-200 shadow-2xl">
          {toast}
        </div>
      )}
    </div>
  );
}
export default App;
