import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { getMe, setResourceMonitor, setShowAdult } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { PROGRESS_KEY } from "../../hooks/useReadingProgress";
import { when } from "../../lib/format";
import type { Account } from "../../api";
import { Toggle } from "../../components/Toggle";

const ROLE_LABEL: Record<string, string> = { admin: "Admin", contributor: "Contributor", reader: "Reader" };

const ROLE_HINT: Record<string, string> = {
  admin: "You manage accounts, server settings and everyone's sessions.",
  contributor: "You can build the library and work in the Studio.",
  reader: "You can read what has been published.",
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-4 py-2.5">
      <dt className="w-32 shrink-0 text-xs text-gray-400">{label}</dt>
      <dd className="text-sm text-gray-200">{children}</dd>
    </div>
  );
}

/** Who this account is, as the server sees it. An admin changes any of it from the Server area. */
export function ProfileSection({ account }: { account: Account }) {
  return (
    <div className="max-w-2xl space-y-5">
      <AdultToggle account={account} />
      <MonitorToggle account={account} />
      <div className="overflow-hidden rounded-xl border border-gray-800 bg-gray-950">
      <dl className="divide-y divide-gray-800">
        <Row label="Username">{account.username}</Row>
        <Row label="Display name">
          {account.display_name ?? <span className="text-gray-500">not set</span>}
        </Row>
        <Row label="Email">{account.email ?? <span className="text-gray-500">not set</span>}</Row>
        <Row label="Role">
          {ROLE_LABEL[account.role] ?? account.role}
          <span className="ml-2 text-xs text-gray-500">{ROLE_HINT[account.role]}</span>
        </Row>
        <Row label="Account made">{when(account.created_at)}</Row>
        <Row label="Last seen">{when(account.last_seen_at)}</Row>
        </dl>
      </div>
    </div>
  );
}

type Me = Awaited<ReturnType<typeof getMe>>;

/**
 * Sets one switch of the signed-in account in the cache, and nothing else. The account page's switches save
 * independently, so each writes only its own field: a whole account from one answer, or a snapshot rolled back, would
 * undo what the other saved in between.
 */
function setMeField(qc: QueryClient, field: "show_adult" | "resource_monitor", value: boolean): void {
  qc.setQueryData<Me>(["me"], (me) => (me?.user ? { ...me, user: { ...me.user, [field]: value } } : me));
}

/**
 * Whether the monitor of what the server's machine is doing is on this account's pages. Offered only to an account the
 * server lets read it (`/api/resources`, contributors and admins): a reader would get a monitor that is refused.
 */
function MonitorToggle({ account }: { account: Account }) {
  const qc = useQueryClient();
  const { can } = useAuth();
  // Optimistic, as the adult switch is: the box follows the click, and a refused save puts it back
  const save = useMutation({
    mutationFn: (show: boolean) => setResourceMonitor(show),
    onMutate: async (show: boolean) => {
      await qc.cancelQueries({ queryKey: ["me"], exact: true });
      const before = qc.getQueryData<Me>(["me"])?.user?.resource_monitor;
      setMeField(qc, "resource_monitor", show);
      return { before };
    },
    onError: (_error, _show, context) => {
      if (context?.before !== undefined) setMeField(qc, "resource_monitor", context.before);
    },
    onSuccess: (answer) => setMeField(qc, "resource_monitor", answer.user.resource_monitor),
  });
  if (!can("contributor")) return null;

  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900 p-5">
      <h3 className="text-sm font-semibold text-gray-100">Server resource monitor</h3>
      <Toggle
        checked={account.resource_monitor}
        onChange={(show) => save.mutate(show)}
        disabled={save.isPending}
        className="mt-3 text-sm text-gray-300"
      >
        Show the monitor on every page
        {save.isPending && <Loader2 size={13} className="animate-spin text-gray-500" />}
      </Toggle>
      <p className="mt-1 text-xs text-gray-500">
        A button in the bottom-right corner that opens what the server's machine is doing: processor, memory and GPU. It
        reads only while it is open. Off, there is no button and nothing is read.
      </p>
      {save.error && <p className="mt-2 text-sm text-red-400">{save.error.message}</p>}
    </section>
  );
}

/** What this account sees in the reader. Off until somebody turns it on, and never on for a guest. */
function AdultToggle({ account }: { account: Account }) {
  const qc = useQueryClient();
  // Optimistic: the box follows the click at once, and a refused save puts it back. The answer is written straight
  // into the signed-in account rather than waiting on a fresh `/me`, which is what left the box showing the old value
  // (every click then sent the same "on" again)
  const save = useMutation({
    mutationFn: (show: boolean) => setShowAdult(show),
    onMutate: async (show: boolean) => {
      await qc.cancelQueries({ queryKey: ["me"], exact: true });
      const before = qc.getQueryData<Me>(["me"])?.user?.show_adult;
      setMeField(qc, "show_adult", show);
      return { before };
    },
    // Only this switch's own field, back or forward: the other switch may have saved meanwhile
    onError: (_error, _show, context) => {
      if (context?.before !== undefined) setMeField(qc, "show_adult", context.before);
    },
    onSuccess: (answer) => {
      setMeField(qc, "show_adult", answer.user.show_adult);
      // The library and every series page filter on this, so they all have to be asked again
      void qc.invalidateQueries({ queryKey: ["series"] });
      void qc.invalidateQueries({ queryKey: ["chapter"] });
      // So do continue reading and the read marks: an adult series must leave them as soon as the switch is off
      void qc.invalidateQueries({ queryKey: [PROGRESS_KEY] });
    },
  });

  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900 p-5">
      <h3 className="text-sm font-semibold text-gray-100">What you see in the reader</h3>
      {/* One save at a time: two in flight could answer out of order, and the older answer would win */}
      <Toggle
        checked={account.show_adult}
        onChange={(show) => save.mutate(show)}
        disabled={save.isPending}
        className="mt-3 text-sm text-gray-300"
      >
        Show adult series
        {save.isPending && <Loader2 size={13} className="animate-spin text-gray-500" />}
      </Toggle>
      <p className="mt-1 text-xs text-gray-500">
        Off by default. With it off, adult series aren't listed and their pages can't be opened, even by their address.
      </p>
      {save.error && <p className="mt-2 text-sm text-red-400">{save.error.message}</p>}
    </section>
  );
}
