import { useEffect, useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, Copy, Loader2, PlugZap } from "lucide-react";
import { getSettings, listOidcLinks, oidcTest } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { Toggle } from "../../components/Toggle";
import { toast } from "../../components/Toast";
import { fieldClass } from "../../lib/styles";
import { forgetsSecret, formFrom, providerChanges, secretOutOfStep, type ProviderDraft, type ProviderSaved } from "../../lib/provider-form";
import { primary, secondary, useSaveRuntime } from "./SettingField";

/** Where the provider sends the browser back to: registered at the provider as the client's callback (redirect) URL. */
const CALLBACK_PATH = "/auth/api/oidc/callback";

/**
 * Sign-in with an OpenID Connect provider (Pocket ID, Authelia, Keycloak, Google…): where it is, which client this
 * server is there, and what the sign-in screen's button says. The screen offers it only once it is switched on and a
 * test with exactly these settings has worked; an account signs in through it once it is linked on its own page.
 * One form, saved by one button in one request: nothing is saved field by field.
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
  // The fields edited since the last save, and only those: the rest show what is saved now
  const [edits, setEdits] = useState<Partial<ProviderDraft>>({});
  const ids = useId();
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
  const saved: ProviderSaved = {
    enabled: values.OIDC_ENABLED?.value === "true",
    only: values.OIDC_ONLY?.value === "true",
    issuer: values.OIDC_ISSUER?.value ?? "",
    clientId: values.OIDC_CLIENT_ID?.value ?? "",
    buttonText: values.OIDC_BUTTON_TEXT?.source === "default" ? "" : (values.OIDC_BUTTON_TEXT?.value ?? ""),
    secretSet: values.OIDC_CLIENT_SECRET?.set === true,
  };
  const form = formFrom(saved, edits);
  const changes = providerChanges(saved, form);
  const outOfStep = secretOutOfStep(form);
  const dirty = Object.keys(changes).length > 0;
  const edit = (patch: Partial<ProviderDraft>) => {
    // The fields are locked while a save is on its way (a reset would cut it loose: its answer would go unheard)
    if (save.isPending) return;
    setEdits((current) => ({ ...current, ...patch }));
    save.reset();
  };
  const commit = () =>
    save.mutate(changes, {
      onSuccess: () => {
        setEdits({});
        // The sign-in screen's button: whether it is offered, and what it says
        void qc.invalidateQueries({ queryKey: ["me"] });
      },
    });
  const status = statusQ.data;
  const last4 = values.OIDC_CLIENT_SECRET?.last4;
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
          checked={form.enabled}
          disabled={save.isPending}
          onChange={(on) => edit({ enabled: on })}
          className="w-full flex-row-reverse justify-between text-gray-300"
        >
          <span className="flex flex-col">
            Offer the provider on the sign-in screen
            <span className="text-xs text-gray-500">Only once a test with the settings below has worked</span>
          </span>
        </Toggle>
        <Toggle
          checked={form.only}
          disabled={save.isPending}
          onChange={(on) => edit({ only: on })}
          className="mt-2 w-full flex-row-reverse justify-between border-t border-gray-700 pt-2 text-gray-300"
        >
          <span className="flex flex-col">
            Sign in with the provider only
            <span className="text-xs text-gray-500">
              No account signs in with its password, admins included, while the provider works. Turning it on needs
              your own identity linked (your account page → Security). Switching the provider off, or changing its
              issuer, client or secret, turns this off too; <code>app --allow-passwords</code> does if it is down.
            </span>
          </span>
        </Toggle>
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

      <Field id={`${ids}-issuer`} label="Issuer" description="The provider's own name for itself, exactly as its /.well-known/openid-configuration gives it. https, or http on this machine only">
        <input id={`${ids}-issuer`} disabled={save.isPending} value={form.issuer} onChange={(e) => edit({ issuer: e.target.value })} placeholder="https://id.example.com" autoComplete="off" spellCheck={false} className={`${fieldClass} w-full font-mono`} />
      </Field>
      <Field id={`${ids}-client`} label="Client ID">
        <input id={`${ids}-client`} disabled={save.isPending} value={form.clientId} onChange={(e) => edit({ clientId: e.target.value })} autoComplete="off" spellCheck={false} className={`${fieldClass} w-full font-mono`} />
      </Field>
      <Field
        id={`${ids}-secret`}
        label="Client secret"
        description="Leave it empty for a public client, which PKCE alone proves"
        current={form.removeSecret ? "removed when you save" : saved.secretSet ? `set${last4 ? `, ending …${last4}` : ""}` : "none"}
      >
        <div className="flex flex-wrap items-center gap-2">
          <input
            id={`${ids}-secret`}
            type="password"
            disabled={save.isPending}
            value={form.secret}
            // Typed for the issuer shown as the typing begins: a secret belongs to its provider
            onChange={(e) => edit({ secret: e.target.value, removeSecret: false, secretIssuer: form.secret === "" ? form.issuer : (form.secretIssuer ?? form.issuer) })}
            placeholder={saved.secretSet ? "Paste a new one to replace it" : "Paste the secret"}
            autoComplete="off"
            spellCheck={false}
            className={`${fieldClass} min-w-0 flex-1 font-mono`}
          />
          {outOfStep && (
            // Cleared, the next secret typed is typed for the issuer shown; typing over the old one is not
            <button type="button" onClick={() => edit({ secret: "", secretIssuer: undefined })} disabled={save.isPending} className={secondary}>
              Clear
            </button>
          )}
          {saved.secretSet && form.secret === "" && (
            <button type="button" onClick={() => edit({ removeSecret: !form.removeSecret })} disabled={save.isPending} className={secondary}>
              {form.removeSecret ? "Keep it" : "Remove"}
            </button>
          )}
        </div>
      </Field>
      <Field id={`${ids}-button`} label="Button text" description="What the sign-in screen's button says">
        <input id={`${ids}-button`} disabled={save.isPending} value={form.buttonText} onChange={(e) => edit({ buttonText: e.target.value })} placeholder="Login with OIDC" autoComplete="off" className={`${fieldClass} w-full`} />
      </Field>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={commit} disabled={!dirty || save.isPending || outOfStep} className={primary}>
          {save.isPending ? <Loader2 size={14} className="animate-spin" /> : "Save"}
        </button>
        {dirty && <button type="button" onClick={() => { setEdits({}); save.reset(); }} disabled={save.isPending} className={secondary}>Discard</button>}
        {dirty && !save.isPending && <span className="text-xs text-amber-300">Not saved yet</span>}
        {save.isSuccess && !dirty && <span className="flex items-center gap-1 text-xs text-green-400"><CheckCircle2 size={13} /> Saved</span>}
      </div>
      {outOfStep && (
        <p className="text-xs text-red-400">
          The issuer changed since you typed the secret, so it may be another provider's. Clear it, type the secret for
          the issuer shown, then save.
        </p>
      )}
      {forgetsSecret(saved, form) && (
        <p className="text-xs text-amber-300">Another issuer: the saved secret was the old provider's and is forgotten when you save. Paste the new provider's secret too.</p>
      )}
      {save.error && <p className="text-sm text-red-400">Not saved: {save.error.message}</p>}

      <div className="flex flex-wrap items-center gap-3 rounded-lg bg-gray-800 px-3 py-2">
        <span className="flex flex-1 flex-col text-gray-300">
          Test
          <span className="text-xs text-gray-500">
            Signs you in at the provider with the saved settings and comes back here. Linking an identity on an account
            page proves them too.{dirty && " Save first: it tests what is saved, not what is typed."}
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
          disabled={dirty || !status?.configured || testM.isPending || testM.isSuccess}
          className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {testM.isPending || testM.isSuccess ? <Loader2 size={13} className="animate-spin" /> : <PlugZap size={13} />} Test
        </button>
      </div>
      {testM.error && <p className="text-sm text-red-400">{testM.error.message}</p>}
      {saved.enabled && status && !status.verified && (
        <p className="text-xs text-amber-300">Switched on, but the sign-in screen won't offer it until a test with these settings works.</p>
      )}
    </div>
  );
}

/** One labelled field of the form, laid out as Settings' other fields are; `current` is what is saved, when it helps. */
function Field({ id, label, description, current, children }: { id: string; label: string; description?: string; current?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-lg bg-gray-800 px-3 py-2">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={id} className="flex flex-col text-gray-400">
          <span>{label}</span>
          {description && <span className="text-xs text-gray-500">{description}</span>}
        </label>
        {current && <span className="shrink-0 font-mono text-xs text-gray-500">{current}</span>}
      </div>
      {children}
    </div>
  );
}
