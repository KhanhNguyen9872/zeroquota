import { useEffect, useState } from "react";
import { Save, Wrench } from "lucide-react";
import { bridge } from "../lib/bridge";
import type { AppSettings, ToolsStatus } from "../lib/types";

interface SettingsPageProps {
  settings: AppSettings | null;
  onSaved: (s: AppSettings) => void;
}

export function SettingsPage({ settings, onSaved }: SettingsPageProps) {
  const [form, setForm] = useState<AppSettings | null>(settings);
  const [tools, setTools] = useState<ToolsStatus | null>(null);
  const [savedMsg, setSavedMsg] = useState("");

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  useEffect(() => {
    bridge.toolsStatus().then(setTools).catch(() => {});
  }, []);

  if (!form) return null;

  const save = async () => {
    const res = await bridge.saveSettings(form);
    onSaved(res);
    setSavedMsg("Saved.");
    setTimeout(() => setSavedMsg(""), 2000);
    bridge.toolsStatus().then(setTools).catch(() => {});
  };

  return (
    <div className="h-full overflow-auto p-6 space-y-6">
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4">
        <h2 className="text-base font-semibold text-zinc-100">Uploads</h2>
        <div className="grid gap-4 sm:grid-cols-2 text-xs">
          <label className="space-y-1.5">
            <span className="text-zinc-400">Parallel Uploads</span>
            <input
              type="number"
              min={1}
              max={16}
              value={form.uploadThreads}
              onChange={(e) => setForm({ ...form, uploadThreads: Number(e.target.value) || 4 })}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none"
            />
          </label>
          <label className="space-y-1.5">
            <span className="text-zinc-400">Timezone (UTC offset)</span>
            <input
              type="number"
              value={form.defaultTimezoneOffsetHours}
              onChange={(e) =>
                setForm({ ...form, defaultTimezoneOffsetHours: Number(e.target.value) || 0 })
              }
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none"
            />
          </label>
          <label className="space-y-1.5 sm:col-span-2">
            <span className="text-zinc-400">Proxy (optional)</span>
            <input
              value={form.proxyUrl}
              onChange={(e) => setForm({ ...form, proxyUrl: e.target.value })}
              placeholder="http://127.0.0.1:7890"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none"
            />
          </label>
        </div>

        <div className="flex flex-wrap gap-5 pt-2 text-xs text-zinc-300">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={!form.useQuota}
              onChange={(e) => setForm({ ...form, useQuota: !e.target.checked })}
            />
            Unlimited Uploads
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={form.storageSaver}
              onChange={(e) => setForm({ ...form, storageSaver: e.target.checked })}
            />
            Storage Saver
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={form.autoSyncEnabled}
              onChange={(e) => setForm({ ...form, autoSyncEnabled: e.target.checked })}
            />
            Auto-Sync
          </label>
        </div>
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-zinc-100">Web Access</h2>
            <p className="text-xs text-zinc-400">Open ZeroQuota from a browser on your network.</p>
          </div>
          <label className="flex items-center gap-2 text-xs font-medium text-zinc-200 cursor-pointer">
            <input
              type="checkbox"
              checked={form.webEnabled}
              onChange={(e) => setForm({ ...form, webEnabled: e.target.checked })}
            />
            On
          </label>
        </div>

        <div className="grid gap-4 sm:grid-cols-3 text-xs">
          <label className="space-y-1.5">
            <span className="text-zinc-400">Host</span>
            <input
              value={form.webHost}
              onChange={(e) => setForm({ ...form, webHost: e.target.value })}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none"
            />
          </label>
          <label className="space-y-1.5">
            <span className="text-zinc-400">Port</span>
            <input
              type="number"
              value={form.webPort}
              onChange={(e) => setForm({ ...form, webPort: Number(e.target.value) || 47821 })}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none"
            />
          </label>
          <label className="space-y-1.5">
            <span className="text-zinc-400">Access Token</span>
            <input
              value={form.webToken}
              onChange={(e) => setForm({ ...form, webToken: e.target.value })}
              placeholder="Optional password"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none"
            />
          </label>
        </div>

        <div className="flex items-center gap-3 pt-2">
          <button
            onClick={save}
            className="flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 cursor-pointer"
          >
            <Save className="h-3.5 w-3.5" /> Save
          </button>
          {savedMsg && <span className="text-xs text-emerald-400">{savedMsg}</span>}
        </div>
      </div>

      {tools && (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 text-xs space-y-1.5 text-zinc-400">
          <div className="flex items-center gap-2 font-semibold text-zinc-200 mb-2">
            <Wrench className="h-4 w-4 text-emerald-400" /> Status
          </div>
          <div>Upload Engine: <span className="text-zinc-200">{tools.gotohpPath ? "Ready" : "Missing"}</span></div>
          <div>Metadata Tool: <span className="text-zinc-200">{tools.exiftoolVersion ? `ExifTool ${tools.exiftoolVersion}` : "Not installed"}</span></div>
        </div>
      )}
    </div>
  );
}
