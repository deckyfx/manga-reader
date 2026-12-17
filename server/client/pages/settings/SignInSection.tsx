import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, Copy, Loader2, PlugZap } from "lucide-react";
import { getSettings, listOidcLinks, oidcTest } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { Toggle } from "../../components/Toggle";
import { toast } from "../../components/Toast";
import { SettingField, useSaveRuntime } from "./SettingField";

/** Where the provider sends the browser back to: registered at the provider as the client's callback (redirect) URL. */
const CALLBACK_PATH = "/auth/api/oidc/callback";

/**
 * Sign-in with an OpenID Connect provider (Pocket ID, Authelia, Keycloak, Google…): where it is, which client this
 * server is there, and what the sign-in screen's button says. The screen offers it only once it is switched on and a
 * test with exactly these settings has worked; an account signs in through it once it is linked on its own page.
 */
export function SignInSection() {
  const qc = useQueryClient();
  const { can } = useAuth();
  const admin = can("admin");
  const settingsQ = useQuery({ queryKey: ["settings"], queryFn: getSettings });
  // Read again whenever the settings change: a saved secret or issuer undoes the last test
  const statusQ = useQuery({ queryKey: ["oidc-links", settingsQ.dataUpdatedAt], queryFn: listOidcLinks, enabled: admin });
  const save = useSaveRuntime();
  const testM = useMutation({ mutationFn: oidcTest, onSuccess: ({ url }) => window.location.assign(url) });
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  if (!admin) return <p className="text-sm text-gray-500">Only an admin sets up the sign-in provider.</p>;
  if (settingsQ.isLoading) return <Loader2 size={16} className="animate-spin text-gray-500" />;
  if (settingsQ.isError || !settingsQ.data) {
    return (
      <div className="flex items-center gap-2 text-sm text-red-400">
        <AlertCircle size={14} /> Failed to load the settings
      </div>
    );
  }
  const values = settingsQ.data.values;
  const enabled = values.OIDC_ENABLED?.value === "true";
  const status = statusQ.data;
  // The address people use now: the callback is registered at the provider for it (a second address needs its own)
  const callback = `${window.location.origin}${CALLBACK_PATH}`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(callback);
      setCopied(true);
    } catch {
      // A plain-http page may not be allowed the clipboard: the address is there to select by hand
      toast.error("Couldn't copy: select the address and copy it");
    }
  };

  return (
    <div className="flex max-w-2xl flex-col gap-4 text-sm">
      <div className="rounded-lg bg-gray-800 px-3 py-2">
        {/* The words are the switch's label, so a screen reader names it */}
        <Toggle
          checked={enabled}
          disabled={save.isPending}
          onChange={(on) => save.mutate({ OIDC_ENABLED: on ? "true" : "false" }, { onSuccess: () => void qc.invalidateQueries({ queryKey: ["me"] }) })}
          className="w-full flex-row-reverse justify-between text-gray-300"
        >
          <span className="flex flex-col">
            Offer the provider on the sign-in screen
            <span className="text-xs text-gray-500">Only once a test with the settings below has worked</span>
          </span>
        </Toggle>
        {save.error && <p className="mt-1 text-xs text-red-400">Not saved: {save.error.message}</p>}
      </div>

      <div className="space-y-1 rounded-lg border border-gray-800 bg-gray-950 p-3">
        <p className="text-xs text-gray-400">Callback URL — register this at the provider as the client's redirect / callback address</p>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 select-all overflow-x-auto rounded bg-gray-900 px-2 py-1 text-xs text-gray-200">{callback}</code>
          <button onClick={() => void copy()} className="flex shrink-0 items-center gap-1 rounded-lg border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800">
            {copied ? <CheckCircle2 size={12} className="text-green-400" /> : <Copy size={12} />} {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <p className="text-xs text-gray-500">
          It is this page's address: people who reach the server at another address need that one registered too.
          In Pocket ID, a new client lets nobody in until you choose <b>Unrestrict</b> under Allowed User Groups (or
          allow your groups) — otherwise the sign-in ends with "You're not allowed to access this service".
        </p>
      </div>

      <SettingField
        name="OIDC_ISSUER"
        label="Issuer"
        description="The provider's own name for itself, exactly as its /.well-known/openid-configuration gives it. https, or http on this machine only. Saving another issuer forgets the client secret: enter the new provider's after it"
        value={values.OIDC_ISSUER!}
        mayChange
        placeholder="https://id.example.com"
      />
      <SettingField name="OIDC_CLIENT_ID" label="Client ID" value={values.OIDC_CLIENT_ID!} mayChange />
      <SettingField
        name="OIDC_CLIENT_SECRET"
        label="Client secret"
        description="Leave it empty for a public client, which PKCE alone proves"
        value={values.OIDC_CLIENT_SECRET!}
        mayChange
        // The secret belongs to the issuer shown here: saved with it, it can't end up with one another admin saved since
        saveWith={{ OIDC_ISSUER: values.OIDC_ISSUER!.value }}
      />
      <SettingField name="OIDC_BUTTON_TEXT" label="Button text" description="What the sign-in screen's button says" value={values.OIDC_BUTTON_TEXT!} mayChange placeholder="Login with OIDC" />

      <div className="flex flex-wrap items-center gap-3 rounded-lg bg-gray-800 px-3 py-2">
        <span className="flex flex-1 flex-col text-gray-300">
          Test
          <span className="text-xs text-gray-500">
            Signs you in at the provider with the saved settings and comes back here. Linking an identity on an account
            page proves them too.
          </span>
        </span>
        {statusQ.isError && (
          <span className="flex items-center gap-2 text-xs text-red-400">
            Couldn't read whether it worked: {statusQ.error.message}
            <button onClick={() => void statusQ.refetch()} className="rounded border border-gray-700 px-1.5 py-0.5 text-gray-300 hover:bg-gray-700">Retry</button>
          </span>
        )}
        {status && (status.verified
          ? <span className="flex items-center gap-1 text-xs text-green-400"><CheckCircle2 size={13} /> Worked with these settings</span>
          : <span className="text-xs text-amber-300">{status.configured ? "Not tested with these settings" : "Save the issuer and client ID first"}</span>)}
        <button
          onClick={() => testM.mutate()}
          disabled={!status?.configured || testM.isPending || testM.isSuccess}
          className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {testM.isPending || testM.isSuccess ? <Loader2 size={13} className="animate-spin" /> : <PlugZap size={13} />} Test
        </button>
      </div>
      {testM.error && <p className="text-sm text-red-400">{testM.error.message}</p>}
      {enabled && status && !status.verified && (
        <p className="text-xs text-amber-300">Switched on, but the sign-in screen won't offer it until a test with these settings works.</p>
      )}
    </div>
  );
}
