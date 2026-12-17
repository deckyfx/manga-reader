import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fingerprint, Link2, Loader2, Unlink } from "lucide-react";
import { listOidcLinks, oidcLink, unlinkOidc } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { useConfirm } from "../../components/ConfirmDialog";
import { ListError } from "../../components/ListError";
import { when } from "../../lib/format";
import { fieldClass } from "../../lib/styles";

const field = `w-full ${fieldClass}`;

/**
 * Your identities at the server's sign-in provider: linked here, each signs you in from the sign-in screen's button.
 * Linking asks for your password, as adding any way in does; the provider's page does the rest and sends you back.
 */
export function OidcSection() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { account } = useAuth();
  // Under the account's id, so another account signing in on this page never sees the last one's list
  const linksQ = useQuery({ queryKey: ["oidc-links", account?.id], queryFn: listOidcLinks });
  const [password, setPassword] = useState("");

  // The provider's page, as a whole page: it sends the browser back to the server, which brings it here
  // Each clears the other's settled complaint as it starts, so only the latest action's failure is shown; neither
  // starts while the other runs (the buttons wait on `busy`), so no reset ever forgets a request still on its way
  const linkM = useMutation({
    mutationFn: () => oidcLink(password),
    onMutate: (): void => unlinkM.reset(),
    onSuccess: ({ url }) => window.location.assign(url),
  });
  const unlinkM = useMutation({
    mutationFn: unlinkOidc,
    onMutate: (): void => linkM.reset(),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["oidc-links"] }),
  });

  const busy = linkM.isPending || unlinkM.isPending;

  const unlink = async (id: number, label: string) => {
    const ok = await confirm({ title: `Unlink ${label}?`, message: "It stops signing you in here. Your password still does.", confirmLabel: "Unlink", danger: true });
    // Asked again after the dialog: the other action may have started while it was open
    if (ok && !linkM.isPending && !unlinkM.isPending) unlinkM.mutate(id);
  };

  if (linksQ.isLoading) return <Loader2 size={16} className="animate-spin text-gray-500" />;
  if (linksQ.isError) return <ListError error={linksQ.error} onRetry={() => void linksQ.refetch()} />;
  if (!linksQ.data) return null;
  const { configured, usable, links } = linksQ.data;

  return (
    <div className="max-w-3xl">
      {!configured && (
        <p className="mb-3 text-sm text-gray-500">This server has no sign-in provider set up. An admin sets one up in Settings → Sign-in.</p>
      )}
      {configured && !usable && (
        <p className="mb-3 rounded-lg border border-gray-800 bg-gray-950 p-2 text-xs text-amber-300">
          The sign-in screen doesn't offer the provider yet: an admin still has to switch it on, or test it, in
          Settings → Sign-in. You can link your identity already.
        </p>
      )}
      {/* Listed whether or not a provider is set up now, so a link left from an earlier one can still be removed */}
      {links.length === 0 ? (
        configured && <p className="text-sm text-gray-500">Nothing linked yet.</p>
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
          <form
            className="mt-4 flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (password) linkM.mutate();
            }}
          >
            <label className="min-w-40 max-w-xs flex-1 space-y-1">
              <span className="text-xs text-gray-400">Your password — needed to link</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" className={field} />
            </label>
            <button
              type="submit"
              disabled={!password || busy || linkM.isSuccess}
              className="flex items-center gap-1.5 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-50"
            >
              {linkM.isPending || linkM.isSuccess ? <Loader2 size={13} className="animate-spin" /> : <Link2 size={13} />}
              {links.length > 0 ? "Link another identity" : "Link an identity"}
            </button>
          </form>
      )}

      {(linkM.error ?? unlinkM.error) && <p className="mt-2 text-sm text-red-400">{(linkM.error ?? unlinkM.error)?.message}</p>}
    </div>
  );
}
