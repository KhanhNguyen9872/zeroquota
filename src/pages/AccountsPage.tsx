import { useState } from "react";
import { CheckCircle2, KeyRound, Smartphone, Trash2 } from "lucide-react";
import { bridge, isTauri } from "../lib/bridge";
import { formatBytes } from "../lib/format";
import type { AccountRecord } from "../lib/types";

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

  const openMiniLogin = async () => {
    setError("");
    setMsg("Mini-window opened — sign in with Google + 2FA. ZeroQuota auto-captures oauth_token & web session.");
    try {
      await bridge.openMobileLogin();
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
      setMsg(`Connected ${res.email}`);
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
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-5">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
            <Smartphone className="h-6 w-6" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-zinc-100">Mobile Mini-Window Login</h2>
            <p className="text-xs text-zinc-400">
              Signs in via Google EmbeddedSetup and automatically captures HttpOnly oauth_token + photos.google.com cookies into OS Keyring.
            </p>
          </div>
        </div>
        <button
          onClick={openMiniLogin}
          disabled={!isTauri()}
          className="rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
        >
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
        <h3 className="text-sm font-semibold text-zinc-100">Connected Accounts</h3>
        {accounts.length === 0 ? (
          <p className="text-xs text-zinc-500">No accounts connected yet.</p>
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
                    <span>Mobile API: {a.hasMobileAuth ? "Connected" : "Missing"}</span>
                    <span>Web RPC: {a.hasWebSession ? "Connected" : "Missing"}</span>
                    <span>
                      Quota: {formatBytes(a.totalUsed)} / {formatBytes(a.totalAvailable)}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {!a.isActive && (
                    <button
                      onClick={async () => {
                        await bridge.setActiveAccount(a.email);
                        onChanged();
                      }}
                      className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                    >
                      Set Active
                    </button>
                  )}
                  <button
                    onClick={async () => {
                      await bridge.removeAccount(a.email);
                      onChanged();
                    }}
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

      <div className="rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-3">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-zinc-400" />
          <h3 className="text-sm font-semibold text-zinc-100">Manual Token / Cookie Fallback</h3>
        </div>
        <input
          value={oauthToken}
          onChange={(e) => setOauthToken(e.target.value)}
          placeholder="EmbeddedSetup oauth_token cookie or raw auth string (optional)"
          className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
        />
        <textarea
          value={webCookies}
          onChange={(e) => setWebCookies(e.target.value)}
          placeholder="photos.google.com Cookie header (SAPISID=...; __Secure-1PSID=...) (optional)"
          rows={3}
          className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500/50"
        />
        <button
          onClick={addManual}
          disabled={busy || (!oauthToken.trim() && !webCookies.trim())}
          className="rounded-xl bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-50 cursor-pointer"
        >
          {busy ? "Connecting..." : "Connect Account"}
        </button>
      </div>
    </div>
  );
}
