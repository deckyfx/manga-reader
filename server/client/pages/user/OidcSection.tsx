import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fingerprint, Link2, Loader2, Unlink } from "lucide-react";
import { listOidcLinks, oidcLink, unlinkOidc } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { Card } from "../../components/Card";
import { useConfirm } from "../../components/ConfirmDialog";
import { ListError } from "../../components/ListError";
import { Modal } from "../../components/Modal";
import { when } from "../../lib/format";
import { fieldClass } from "../../lib/styles";

const TITLE = "OIDC";
const DESCRIPTION = "Your identity at the server's sign-in provider, which signs you in here once it is linked.";

/**
 * Your identities at the server's sign-in provider, as a card of the Security section: linked here, each signs you in
 * from the sign-in screen's button. Link account asks for your password in a dialog, as adding any way in does; the
 * provider's page does the rest and sends you back. Not shown at all while the server has no provider and nothing is
 * linked, which is most servers.
 */
export function OidcCard() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { account, oidcOnly } = useAuth();
  // Under the account's id, so another account signing in on this page never sees the last one's list
  const linksQ = useQuery({ queryKey: ["oidc-links", account?.id], queryFn: listOidcLinks });
  const [asking, setAsking] = useState(false);

  // The provider's page, as a whole page: it sends the browser back to the server, which brings it here
  // Each clears the other's settled complaint as it starts, so only the latest action's failure is shown; neither
  // starts while the other runs (the buttons wait on `busy`), so no reset ever forgets a request still on its way
  const linkM = useMutation({
    mutationFn: (password: string) => oidcLink(password),
    onMutate: (): void => unlinkM.reset(),
    onSuccess: ({ url }) => window.location.assign(url),
  });
  const unlinkM = useMutation({
    mutationFn: unlinkOidc,
    onMutate: (): void => linkM.reset(),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["oidc-links"] }),
  });
  const busy = linkM.isPending || unlinkM.isPending;
  // Stable, as the dialog asks of what closes it; a link on its way can't be closed out from under
  const closeDialog = useCallback(() => {
    if (!linkM.isPending && !linkM.isSuccess) setAsking(false);
  }, [linkM.isPending, linkM.isSuccess]);

  const unlink = async (id: number, label: string) => {
    // With passwords switched off the server keeps the last identity at the provider, and says so
    const message = oidcOnly ? "It stops signing you in here." : "It stops signing you in here. Your password still does.";
    const ok = await confirm({ title: `Unlink ${label}?`, message, confirmLabel: "Unlink", danger: true });
    // Asked again after the dialog: the other action may have started while it was open
    if (ok && !linkM.isPending && !unlinkM.isPending) unlinkM.mutate(id);
  };

  if (linksQ.isLoading) return <Card title={TITLE} description={DESCRIPTION}><Loader2 size={16} className="animate-spin text-gray-500" /></Card>;
  if (linksQ.isError) return <Card title={TITLE} description={DESCRIPTION}><ListError error={linksQ.error} onRetry={() => void linksQ.refetch()} /></Card>;
  if (!linksQ.data) return null;
  const { configured, usable, links } = linksQ.data;
  // A link left from an earlier provider is still listed, so it can be removed
  if (!configured && links.length === 0) return null;

  return (
    <Card title={TITLE} description={DESCRIPTION}>
      {!configured && (
        <p className="mb-3 text-sm text-gray-500">This server has no sign-in provider set up now. An admin sets one up in Settings → Authentication.</p>
      )}
      {configured && !usable && (
        <p className="mb-3 rounded-lg border border-gray-800 bg-gray-950 p-2 text-xs text-amber-300">
          The sign-in screen doesn't offer the provider yet: an admin still has to switch it on, or test it, in
          Settings → Authentication. You can link your identity already.
        </p>
      )}
      {links.length === 0 ? (
        <p className="text-sm text-gray-500">Nothing linked yet.</p>
      ) : (
        <ul className="divide-y divide-gray-800 overflow-hidden rounded-lg border border-gray-800">
          {links.map((link) => {
            const label = link.label ?? "Your identity";
            return (
              <li key={link.id} className="flex flex-wrap items-center gap-2 bg-gray-950 px-3 py-2">
                <Fingerprint size={14} className="text-gray-500" />
                <span className="text-sm">{label}</span>
                <span className="text-xs text-gray-500">{link.issuer}</span>
                {!link.current && <span className="text-xs text-amber-300">(a provider no longer set up: it signs nobody in)</span>}
                <span className="ml-auto text-xs text-gray-500">linked {when(link.created_at)}</span>
                <button
                  onClick={() => void unlink(link.id, label)}
                  disabled={busy}
                  title="Unlink"
                  aria-label={`Unlink ${label}`}
                  className="rounded p-1 text-gray-500 hover:bg-gray-800 hover:text-red-300 disabled:opacity-40"
                >
                  <Unlink size={13} />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {configured && (
        <button
          type="button"
          onClick={() => { linkM.reset(); setAsking(true); }}
          disabled={busy}
          className="mt-4 flex items-center gap-1.5 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-50"
        >
          <Link2 size={13} /> {links.length > 0 ? "Link another account" : "Link account"}
        </button>
      )}
      {unlinkM.error && <p className="mt-2 text-sm text-red-400">{unlinkM.error.message}</p>}

      {asking && (
        <PasswordDialog
          onClose={closeDialog}
          onSubmit={(password) => linkM.mutate(password)}
          pending={linkM.isPending || linkM.isSuccess}
          error={linkM.error?.message ?? null}
        />
      )}
    </Card>
  );
}

/** Asks for the account's password before going to the provider: linking adds a way in, so it is the owner's to do. */
function PasswordDialog({ onClose, onSubmit, pending, error }: { onClose: () => void; onSubmit: (password: string) => void; pending: boolean; error: string | null }) {
  const [password, setPassword] = useState("");
  const input = useRef<HTMLInputElement>(null);
  // After the dialog's own focus, which goes to its first button: the password is what is wanted first
  useEffect(() => input.current?.focus(), []);
  // The field is disabled while an attempt is out, which takes its focus; a refused one gives it back, to type again
  useEffect(() => {
    if (error !== null && !pending) input.current?.focus();
  }, [error, pending]);
  const submit = () => {
    if (password && !pending) onSubmit(password);
  };

  return (
    <Modal
      title="Link account"
      onClose={onClose}
      width="max-w-sm"
      footer={
        <>
          <button type="button" onClick={onClose} disabled={pending} className="rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800 disabled:opacity-50">
            Cancel
          </button>
          <button type="button" onClick={submit} disabled={!password || pending} className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50">
            {pending ? <Loader2 size={13} className="animate-spin" /> : <Link2 size={13} />} Continue to the provider
          </button>
        </>
      }
    >
      <form onSubmit={(e) => { e.preventDefault(); submit(); }} className="space-y-2">
        <label className="block space-y-1">
          <span className="text-xs text-gray-400">Your password, to confirm it is you</span>
          <input
            ref={input}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            disabled={pending}
            className={`w-full ${fieldClass}`}
          />
        </label>
        <p className="text-xs text-gray-500">You sign in at the provider next, and come back here once it is linked.</p>
        {error && <p className="text-sm text-red-400">{error}</p>}
      </form>
    </Modal>
  );
}
