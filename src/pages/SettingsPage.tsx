import { useEffect, useState } from "react";
import { Bug, FolderOpen, Minus, Plus, Save, Wrench } from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { buildBlankBugReportUrl } from "../lib/errorReporter";
import type { AppSettings, ToolsStatus } from "../lib/types";
import { ConfirmDialog } from "../components/ConfirmDialog";

interface SettingsPageProps {
  settings: AppSettings | null;
  onSaved: (s: AppSettings) => void;
}

function ToggleRow({
  label,
  hint,
  checked,
  disabled,
  indent,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  indent?: boolean;
  onChange: (val: boolean) => void;
}) {
  return (
    <div
      className={`flex items-center justify-between gap-4 py-2 ${
        indent ? "pl-6" : ""
      } ${disabled ? "opacity-45" : ""}`}
    >
      <div>
        <div className="text-sm font-medium text-zinc-100">{label}</div>
        {hint && <div className="text-[11px] text-zinc-500">{hint}</div>}
      </div>
      <button
        type="button"
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-11 shrink-0 rounded-full transition-colors cursor-pointer disabled:cursor-not-allowed ${
          checked ? "bg-emerald-500" : "bg-zinc-700"
        }`}
        aria-pressed={checked}
      >
        <span
          className={`block h-5 w-5 rounded-full bg-white shadow transition-transform ${
            checked ? "translate-x-[22px]" : "translate-x-[2px]"
          }`}
        />
      </button>
    </div>
  );
}

export function SettingsPage({ settings, onSaved }: SettingsPageProps) {
  const [form, setForm] = useState<AppSettings | null>(settings);
  const [tools, setTools] = useState<ToolsStatus | null>(null);
  const [savedMsg, setSavedMsg] = useState("");
  const [confirmDeleteHost, setConfirmDeleteHost] = useState(false);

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
    <div className="h-full overflow-auto p-4 sm:p-6 space-y-6">
      {/* gotohp-style Upload Options */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-3">
        <div className="flex items-center justify-between pb-2 border-b border-zinc-800/80">
          <h2 className="text-base font-semibold text-zinc-100">Upload Options</h2>
          <div className="flex items-center gap-3">
            <span className="text-xs text-zinc-400">Upload Threads</span>
            <div className="flex items-center rounded-xl border border-emerald-500/40 bg-zinc-900">
              <button
                type="button"
                onClick={() =>
                  setForm({ ...form, uploadThreads: Math.max(1, form.uploadThreads - 1) })
                }
                className="px-2.5 py-1.5 text-zinc-300 hover:text-white cursor-pointer"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <span className="w-8 text-center text-xs font-semibold text-zinc-100">
                {form.uploadThreads}
              </span>
              <button
                type="button"
                onClick={() =>
                  setForm({ ...form, uploadThreads: Math.min(16, form.uploadThreads + 1) })
                }
                className="px-2.5 py-1.5 text-zinc-300 hover:text-white cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>

        <div className="divide-y divide-zinc-800/60">
          <ToggleRow
            label="Use Quota"
            hint="Off = zero-quota backup mode"
            checked={form.useQuota}
            onChange={(v) => setForm({ ...form, useQuota: v })}
          />
          <ToggleRow
            label="Storage Saver Quality"
            checked={form.storageSaver}
            onChange={(v) => setForm({ ...form, storageSaver: v })}
          />
          <ToggleRow
            label="Recursive Directory Upload"
            checked={form.recursiveUpload}
            onChange={(v) => setForm({ ...form, recursiveUpload: v })}
          />
          <ToggleRow
            label="Force Upload"
            hint="Upload even if file already exists in library"
            checked={form.forceUpload}
            onChange={(v) => setForm({ ...form, forceUpload: v })}
          />
          <div className="py-1">
            <ToggleRow
              label="Pair Apple Live Photos"
              checked={form.pairLivePhotos}
              onChange={(v) => setForm({ ...form, pairLivePhotos: v })}
            />
            <ToggleRow
              label="Skip Incomplete Live Photos"
              indent
              disabled={!form.pairLivePhotos}
              checked={form.skipIncompleteLivePhotos}
              onChange={(v) => setForm({ ...form, skipIncompleteLivePhotos: v })}
            />
            <ToggleRow
              label="Update Existing Photos to Live Photos"
              indent
              disabled={!form.pairLivePhotos}
              checked={form.updateExistingToLivePhotos}
              onChange={(v) => setForm({ ...form, updateExistingToLivePhotos: v })}
            />
          </div>
          <ToggleRow
            label="Disable Unsupported Files Filter"
            checked={form.disableUnsupportedFilter}
            onChange={(v) => setForm({ ...form, disableUnsupportedFilter: v })}
          />
          <ToggleRow
            label="Set Upload Date from Filename"
            checked={form.dateFromFilename}
            onChange={(v) => setForm({ ...form, dateFromFilename: v })}
          />
          <ToggleRow
            label="Delete From Host After Upload"
            hint="Permanently deletes local files after successful upload"
            checked={form.deleteFromHost}
            onChange={(v) => {
              if (v) setConfirmDeleteHost(true);
              else setForm({ ...form, deleteFromHost: false });
            }}
          />
          <ToggleRow
            label="Auto-Sync Watched Folders"
            checked={form.autoSyncEnabled}
            onChange={(v) => setForm({ ...form, autoSyncEnabled: v })}
          />
          <ToggleRow
            label="Launch at Startup (Minimized to Tray)"
            hint="Supports Windows, macOS, and Linux (off by default)"
            checked={form.autoStartEnabled}
            onChange={(v) => setForm({ ...form, autoStartEnabled: v })}
          />
        </div>

        <div className="grid gap-4 pt-3 sm:grid-cols-3 text-xs border-t border-zinc-800/80">
          <label className="space-y-1.5 sm:col-span-2">
            <span className="text-zinc-400">Proxy URL (optional)</span>
            <input
              value={form.proxyUrl}
              onChange={(e) => setForm({ ...form, proxyUrl: e.target.value })}
              placeholder="http://127.0.0.1:7890"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-emerald-500/50"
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
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-emerald-500/50"
            />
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
            <div className="flex gap-1.5">
              <input
                value={form.webToken}
                onChange={(e) => setForm({ ...form, webToken: e.target.value })}
                placeholder="Required for LAN (0.0.0.0)"
                className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-emerald-500/50"
              />
              <button
                type="button"
                onClick={() => {
                  const bytes = new Uint8Array(16);
                  crypto.getRandomValues(bytes);
                  const tok = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
                  setForm({ ...form, webToken: tok });
                }}
                className="shrink-0 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                Generate
              </button>
            </div>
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
        <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 text-xs space-y-2 text-zinc-400">
          <div className="flex items-center gap-2 font-semibold text-zinc-200 mb-2">
            <Wrench className="h-4 w-4 text-emerald-400" /> Status
          </div>
          <div>Upload Engine: <span className="text-zinc-200">{tools.gotohpPath ? "Ready" : "Missing"}</span></div>
          <div>Metadata Tool: <span className="text-zinc-200">{tools.exiftoolVersion ? `ExifTool ${tools.exiftoolVersion}` : "Not installed"}</span></div>
          <div className="flex flex-wrap items-center gap-2 pt-2">
            <button
              type="button"
              onClick={() => void bridge.openExternalUrl(buildBlankBugReportUrl())}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              <Bug className="h-3.5 w-3.5 text-emerald-400" /> Report Bug on GitHub
            </button>
            {isTauri() && (
              <button
                type="button"
                onClick={() => void bridge.revealLogFile()}
                className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                <FolderOpen className="h-3.5 w-3.5 text-zinc-400" /> Open Logs Folder
              </button>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDeleteHost}
        title="Enable Delete From Host After Upload?"
        description="When enabled, local photos and videos will be permanently deleted from your computer immediately after uploading. Are you sure?"
        confirmLabel="Yes, Enable"
        cancelLabel="No"
        danger
        onCancel={() => setConfirmDeleteHost(false)}
        onConfirm={() => {
          setConfirmDeleteHost(false);
          setForm({ ...form, deleteFromHost: true });
        }}
      />
    </div>
  );
}
