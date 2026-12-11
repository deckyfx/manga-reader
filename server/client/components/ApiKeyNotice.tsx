import { useState } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { KeyRound, X } from "lucide-react";
import { listApiKeys } from "../api";
import { useAuth } from "../auth/AuthProvider";

/** Where "not now" is remembered, per account, so a shared browser asks each person once. */
const dismissedKey = (userId: number): string => `api-key-notice-dismissed:${userId}`;

function wasDismissed(userId: number): boolean {
  try {
    return localStorage.getItem(dismissedKey(userId)) === "1";
  } catch {
    return false;
  }
}

function rememberDismissed(userId: number): void {
  try {
    localStorage.setItem(dismissedKey(userId), "1");
  } catch {
    // Not remembered; it is still hidden for this visit
  }
}

/**
 * Tells an account that can use the browser extension, and has no API key it could use, that the extension needs one
 * and where to make it. Contributors and admins only: a reader can't make a key, and OCR refuses one anyway. A revoked
 * key doesn't count, since nothing can sign in with it. Gone once a key exists, or for good once dismissed.
 */
export function ApiKeyNotice({ className = "" }: { className?: string }) {
  const { account, can } = useAuth();
  const eligible = account !== null && can("contributor");
  // Read on every render rather than once: the account may load, or change, after this first renders
  const [hiddenNow, setHiddenNow] = useState<number | null>(null);
  const dismissed = account !== null && (hiddenNow === account.id || wasDismissed(account.id));
  const keysQ = useQuery({ queryKey: ["api-keys", account?.id], queryFn: listApiKeys, enabled: eligible && !dismissed });

  // Nothing while the list loads or can't be read (even with an older list cached): a notice that is wrong is worse
  // than one a moment late
  if (!eligible || dismissed || keysQ.isError || !keysQ.data) return null;
  if (keysQ.data.some((key) => !key.revoked)) return null;

  const dismiss = () => {
    rememberDismissed(account.id);
    setHiddenNow(account.id);
  };

  return (
    <section
      className={`flex items-start gap-3 rounded-xl border border-indigo-500/40 bg-indigo-500/10 p-4 ${className}`}
      aria-labelledby="api-key-notice"
    >
      <KeyRound size={20} className="mt-0.5 shrink-0 text-indigo-400" aria-hidden />
      <div className="min-w-0 flex-1">
        <h2 id="api-key-notice" className="text-sm font-semibold">Using the browser extension?</h2>
        <p className="mt-1 text-sm text-gray-300">
          It connects to this server with an API key, and you don't have one yet. Make one on your account page, then
          paste it into the extension's options under <strong>Remote server</strong>.
        </p>
        <Link
          to="/user/api-keys"
          className="mt-3 inline-flex items-center gap-2 rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500"
        >
          Create an API key
        </Link>
      </div>
      <button
        type="button"
        onClick={dismiss}
        className="shrink-0 rounded p-1 text-gray-400 hover:bg-gray-800 hover:text-gray-200"
        aria-label="Don't show this again"
        title="Don't show this again"
      >
        <X size={16} />
      </button>
    </section>
  );
}
