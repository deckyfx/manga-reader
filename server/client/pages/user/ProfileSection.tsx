import { useRef, useState } from "react";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ImageUp, Loader2, Trash2 } from "lucide-react";
import { getMe, removeAvatar, setResourceMonitor, setShowAdult, updateProfile, uploadAvatar } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { PROGRESS_KEY } from "../../hooks/useReadingProgress";
import { when } from "../../lib/format";
import { fieldClass } from "../../lib/styles";
import type { Account } from "../../api";
import { Avatar } from "../../components/Avatar";
import { useConfirm } from "../../components/ConfirmDialog";
import { Toggle } from "../../components/Toggle";
import { DISPLAY_NAME_MAX, displayNameValue, EMAIL_MAX, emailValue } from "../../../src/shared/account-rules";

/** What the server takes, checked here too so a large file isn't sent only to be refused. */
const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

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

/** Who this account is: its picture, name and email, which it changes itself, and what an admin decides. */
export function ProfileSection({ account }: { account: Account }) {
  return (
    <div className="max-w-2xl space-y-5">
      <PictureCard account={account} />
      <ProfileForm account={account} />
      <AdultToggle account={account} />
      <MonitorToggle account={account} />
      <div className="overflow-hidden rounded-xl border border-gray-800 bg-gray-950">
      <dl className="divide-y divide-gray-800">
        <Row label="Username">{account.username}</Row>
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
 * Writes the fields one card owns into the signed-in account, and only those: the picture card its `avatar`, the name
 * card its `display_name` and `email`. An answer also carries the fields it read before another card saved, and
 * writing those back would undo that card's save, whichever finished first.
 */
function setProfile(qc: QueryClient, fields: Partial<Pick<Account, "display_name" | "email" | "avatar">>): void {
  qc.setQueryData<Me>(["me"], (me) => (me?.user ? { ...me, user: { ...me.user, ...fields } } : me));
  // Reviews show the name and picture beside them
  void qc.invalidateQueries({ queryKey: ["reviews"] });
}

/**
 * Before a save: a read of the account already on its way would answer with what it was before the save, and land
 * over it. The switches below do the same.
 */
const holdAccountReads = (qc: QueryClient): Promise<void> => qc.cancelQueries({ queryKey: ["me"], exact: true });

/** The account's picture, and the buttons that set, change and remove it. */
function PictureCard({ account }: { account: Account }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const upload = useMutation({
    mutationFn: (file: File) => uploadAvatar(file),
    onMutate: async () => {
      setProblem(null);
      await holdAccountReads(qc);
    },
    onSuccess: (answer) => setProfile(qc, { avatar: answer.user.avatar }),
    onError: (error) => setProblem(error.message),
  });
  const remove = useMutation({
    mutationFn: removeAvatar,
    onMutate: async () => {
      setProblem(null);
      await holdAccountReads(qc);
    },
    onSuccess: (answer) => setProfile(qc, { avatar: answer.user.avatar }),
    onError: (error) => setProblem(error.message),
  });
  const busy = upload.isPending || remove.isPending;

  const choose = (file: File | undefined) => {
    if (!file) return;
    // The server checks what the file really is; this only spares sending what it would refuse by type or size
    if (file.type && !AVATAR_TYPES.includes(file.type)) return setProblem("A picture is PNG, JPEG, WebP or GIF.");
    if (file.size > AVATAR_MAX_BYTES) return setProblem("That picture is too large: 5 MB at most.");
    upload.mutate(file);
  };

  const drop = async () => {
    const ok = await confirm({
      title: "Remove your picture?",
      message: "Your initials show in its place. You can put up another at any time.",
      confirmLabel: "Remove picture",
      danger: true,
    });
    if (ok) remove.mutate();
  };

  return (
    <section className="flex flex-wrap items-center gap-5 rounded-xl border border-gray-800 bg-gray-900 p-5">
      <Avatar user={account} size={96} />
      <div className="min-w-0 flex-1 space-y-2">
        <h3 className="text-sm font-semibold text-gray-100">Picture</h3>
        <p className="text-xs text-gray-500">
          PNG, JPEG, WebP or GIF (its first frame), up to 5 MB. It is cropped square from the middle and shown beside
          your name to anyone signed in here.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={input}
            type="file"
            accept={AVATAR_TYPES.join(",")}
            className="hidden"
            onChange={(event) => {
              choose(event.target.files?.[0]);
              // So choosing the same file again still counts as a change
              event.target.value = "";
            }}
          />
          <button
            type="button"
            onClick={() => input.current?.click()}
            disabled={busy}
            className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {upload.isPending ? <Loader2 size={14} className="animate-spin" /> : <ImageUp size={14} />}
            {account.avatar ? "Change picture" : "Upload a picture"}
          </button>
          {account.avatar && (
            <button
              type="button"
              onClick={() => void drop()}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-50"
            >
              {remove.isPending ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
              Remove
            </button>
          )}
        </div>
        {problem && <p className="text-sm text-red-400">{problem}</p>}
      </div>
    </section>
  );
}

/** The display name and email, edited together and saved with one button. */
function ProfileForm({ account }: { account: Account }) {
  const qc = useQueryClient();
  const [name, setName] = useState(account.display_name ?? "");
  const [email, setEmail] = useState(account.email ?? "");
  const [saved, setSaved] = useState(false);

  const nameCheck = displayNameValue(name);
  const emailCheck = emailValue(email);
  const changed = (nameCheck.value ?? null) !== account.display_name || (emailCheck.value ?? null) !== account.email;
  const problem = nameCheck.problem ?? emailCheck.problem;

  const save = useMutation({
    mutationFn: () => updateProfile({ display_name: name, email }),
    onMutate: async () => {
      setSaved(false);
      await holdAccountReads(qc);
    },
    onSuccess: (answer) => {
      setProfile(qc, { display_name: answer.user.display_name, email: answer.user.email });
      // What the server kept (trimmed, the address lower-cased), so the fields show it
      setName(answer.user.display_name ?? "");
      setEmail(answer.user.email ?? "");
      setSaved(true);
    },
  });

  return (
    <form
      className="space-y-3 rounded-xl border border-gray-800 bg-gray-900 p-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (changed && !problem) save.mutate();
      }}
    >
      <h3 className="text-sm font-semibold text-gray-100">Name and email</h3>
      <label className="block space-y-1">
        <span className="text-xs text-gray-400">Display name</span>
        <input
          value={name}
          onChange={(event) => { setName(event.target.value); setSaved(false); save.reset(); }}
          placeholder={account.username}
          maxLength={DISPLAY_NAME_MAX * 2}
          autoComplete="nickname"
          // Fixed while a save is out: its answer replaces the fields, and must not replace a newer draft
          disabled={save.isPending}
          className={`w-full ${fieldClass} disabled:opacity-60`}
        />
        <span className="block text-xs text-gray-500">What others see beside your reviews. Empty shows your username, {account.username}.</span>
      </label>
      <label className="block space-y-1">
        <span className="text-xs text-gray-400">Email</span>
        <input
          type="email"
          value={email}
          onChange={(event) => { setEmail(event.target.value); setSaved(false); save.reset(); }}
          placeholder="not set"
          maxLength={EMAIL_MAX}
          autoComplete="email"
          // Fixed while a save is out: its answer replaces the fields, and must not replace a newer draft
          disabled={save.isPending}
          className={`w-full ${fieldClass} disabled:opacity-60`}
        />
        <span className="block text-xs text-gray-500">
          Optional, and shown only here and to admins. This server sends no mail and doesn't sign in with it, so it
          isn't checked; no two accounts may give the same one.
        </span>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={!changed || problem !== undefined || save.isPending}
          className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {save.isPending && <Loader2 size={14} className="animate-spin" />}
          Save
        </button>
        {problem && changed && <span className="text-sm text-amber-400">{problem}</span>}
        {save.error && <span className="text-sm text-red-400">{save.error.message}</span>}
        {saved && !changed && <span className="text-sm text-emerald-400">Saved.</span>}
      </div>
    </form>
  );
}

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
