import { useEffect, useState } from "react";
import { CheckCircle2, ChevronDown, Globe, KeyRound, Plus, Trash2 } from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { formatBytes } from "../lib/format";
import type { AccountRecord } from "../lib/types";
import { ConfirmDialog } from "../components/ConfirmDialog";

interface AccountsPageProps {
  accounts: AccountRecord[];
  onChanged: () => void;
}

export function AccountsPage({ accounts, onChanged }: AccountsPageProps) {
  const [oauthToken, setOauthToken] = useState("");
  const [webCookies, setWebCookies] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [pendingRemoveEmail, setPendingRemoveEmail] = useState<string | null>(null);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    bridge
      .subscribeEvents((kind, payload) => {
        if (kind === "auth:progress") {
          const data = payload as { message?: string; stage?: string };
          if (data?.stage === "mobile_error") {
            setError(data.message || "Sign-in failed.");
            setMsg("");
          } else if (data?.message) {
            setMsg(data.message);
            setError("");
          }
          onChanged();
        } else if (kind === "auth:complete") {
          const data = payload as { email?: string };
          setMsg(data?.email ? `Signed in as ${data.email}.` : "Account connected.");
          setError("");
          onChanged();
        }
      })
      .then((fn) => {
        cleanup = fn;
      });
    return () => {
      if (cleanup) cleanup();
    };
  }, [onChanged]);

  const openSignIn = async (webOnly = false) => {
    setError("");
    setMsg(webOnly ? "Complete sign-in to link your Photos library." : "Sign in in the popup window.");
    try {
      await bridge.openMobileLogin(webOnly);
    } catch (e) {
      setError(String(e));
    }
  };

  const addManual = async () => {
    setBusy(true);
    setError("");
    setMsg("");
    try {
      const res = await bridge.addAccountManual(oauthToken || undefined, webCookies || undefined);
      setMsg(`Connected ${res.email}.`);
      setOauthToken("");
      setWebCookies("");
      onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-auto p-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5">
        <div>
          <h2 className="text-base font-semibold text-zinc-100">Google Accounts</h2>
          <p className="mt-0.5 text-xs text-zinc-400">
            Sign in once to enable zero-quota backup and library sync.
          </p>
        </div>
        <button
          onClick={() => openSignIn(false)}
          disabled={!isTauri()}
          className="flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
        >
          <Plus className="h-4 w-4" />
          {isTauri() ? "Sign in with Google" : "Desktop App Only"}
        </button>
      </div>

      {msg && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
          {msg}
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-3">
        <h3 className="text-sm font-semibold text-zinc-100">Connected</h3>
        {accounts.length === 0 ? (
          <p className="text-xs text-zinc-500">No accounts yet.</p>
        ) : (
          <div className="space-y-2">
            {accounts.map((a) => (
              <div
                key={a.email}
                className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 text-xs ${
                  a.isActive
                    ? "border-emerald-500/40 bg-emerald-500/10"
                    : "border-zinc-800 bg-zinc-900/50"
                }`}
              >
                <div>
                  <div className="flex items-center gap-2 font-semibold text-zinc-100">
                    {a.email}
                    {a.isActive && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] text-emerald-300">
                        <CheckCircle2 className="h-3 w-3" /> Active
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex items-center gap-3 text-[11px] text-zinc-400">
                    <span>Uploads: {a.hasMobileAuth ? "Ready" : "Not linked"}</span>
                    <span>Library: {a.hasWebSession ? "Ready" : "Not linked"}</span>
                    <span>
                      {formatBytes(a.totalUsed)} / {formatBytes(a.totalAvailable)}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {!a.hasWebSession && isTauri() && (
                    <button
                      onClick={() => openSignIn(true)}
                      className="flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 font-medium text-sky-200 hover:bg-sky-500/25 cursor-pointer"
                    >
                      <Globe className="h-3.5 w-3.5" /> Link Library
                    </button>
                  )}
                  {!a.isActive && (
                    <button
                      onClick={async () => {
                        await bridge.setActiveAccount(a.email);
                        onChanged();
                      }}
                      className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                    >
                      Use
                    </button>
                  )}
                  <button
                    onClick={() => setPendingRemoveEmail(a.email)}
                    className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <details className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5">
        <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium text-zinc-400 hover:text-zinc-200">
          <span className="flex items-center gap-2">
            <KeyRound className="h-3.5 w-3.5" /> Advanced: Manual Sign-in
          </span>
          <ChevronDown className="h-4 w-4" />
        </summary>
        <div className="mt-4 space-y-3">
          <input
            value={oauthToken}
            onChange={(e) => setOauthToken(e.target.value)}
            placeholder="Token (optional)"
            className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
          />
          <textarea
            value={webCookies}
            onChange={(e) => setWebCookies(e.target.value)}
            placeholder="Browser cookie header (optional)"
            rows={3}
            className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
          />
          <button
            onClick={addManual}
            disabled={busy || (!oauthToken.trim() && !webCookies.trim())}
            className="rounded-xl bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-50 cursor-pointer"
          >
            {busy ? "Connecting..." : "Connect"}
          </button>
        </div>
      </details>

      <ConfirmDialog
        open={pendingRemoveEmail !== null}
        title="Remove Google Account?"
        description={`Remove "${pendingRemoveEmail || ""}" from ZeroQuota? Saved tokens and sessions on this device will be deleted. Your cloud photos are NOT affected.`}
        confirmLabel="Yes, Remove Account"
        cancelLabel="No"
        danger
        onCancel={() => setPendingRemoveEmail(null)}
        onConfirm={async () => {
          const email = pendingRemoveEmail;
          setPendingRemoveEmail(null);
          if (!email) return;
          await bridge.removeAccount(email);
          onChanged();
        }}
      />
    </div>
  );
}
