import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, BookA, Loader2, RefreshCw } from "lucide-react";
import { Link } from "react-router";
import { checkJitendex, getJitendex, getSettings, patchDictionaryNotes, updateJitendex, type JitendexStatus } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { useConfirm } from "../../components/ConfirmDialog";
import { EngineReferenceNotice } from "../../components/EngineReferenceNotice";
import { Toggle } from "../../components/Toggle";
import { when } from "../../lib/format";
import { downloadSize } from "../../../src/shared/download-size";
import { NOTE_CATEGORIES, NOTE_CATEGORY_LABELS } from "../../../src/shared/dictionary-notes";

type Settings = Awaited<ReturnType<typeof getSettings>>;

/** What the dictionary is for here, which build of it is installed, and the notes it gives the language model. */
export function DictionarySection() {
  const { can } = useAuth();
  const mayChange = can("admin");
  return (
    <div className="flex max-w-2xl flex-col gap-4 text-sm">
      <DictionaryNotes mayChange={mayChange} />
      {/* Which build is installed is the admin's business: the routes are an admin's, in a browser */}
      {mayChange && <JitendexBuild />}
    </div>
  );
}

/**
 * Whether the language model is told what the dictionary says about a page's slang, crude and Internet words, and
 * which kinds of sense. Moved here from Translation as it was.
 */
function DictionaryNotes({ mayChange }: { mayChange: boolean }) {
  const qc = useQueryClient();
  const settingsQ = useQuery({ queryKey: ["settings"], queryFn: getSettings });
  // Each toggle sends the whole list it sees, so the next one must see this one's: the answer goes into the settings at
  // once, and the controls stay disabled (the mutation pending) until they have been read again
  const notesM = useMutation({
    mutationFn: patchDictionaryNotes,
    onSuccess: (notes) => {
      qc.setQueryData<Settings>(["settings"], (old) => old && { ...old, dictionary_notes: notes });
      return qc.invalidateQueries({ queryKey: ["settings"] });
    },
  });

  if (settingsQ.isLoading) {
    return (
      <div className="flex items-center gap-2 text-gray-500">
        <Loader2 size={14} className="animate-spin" /> Loading…
      </div>
    );
  }
  if (settingsQ.isError || !settingsQ.data) {
    return (
      <div className="flex items-center gap-2 text-red-400">
        <AlertCircle size={14} /> Failed to load the dictionary settings
      </div>
    );
  }
  const notes = settingsQ.data.dictionary_notes;
  const saving = notesM.isPending || !mayChange;

  return (
    <div className="flex flex-col gap-2">
      <EngineReferenceNotice kept="dictionary-notes" />
      <div className="flex flex-col gap-2 rounded-lg bg-gray-800 px-3 py-2">
        <div className="flex items-center justify-between gap-3">
          <span className="flex flex-col text-gray-400">
            Dictionary notes
            <span className="text-xs text-gray-500">
              {notes.available
                ? "Only the language model is told what the dictionary says about a page's slang, crude and Internet words; DeepL, Sugoi and the built-in model aren't (DeepL, told them, did worse)"
                : "The dictionary isn't loaded, so pages go without notes"}
            </span>
          </span>
          <Toggle checked={notes.enabled} onChange={(enabled) => notesM.mutate({ enabled })} disabled={saving}>
            <span className="sr-only">Dictionary notes</span>
          </Toggle>
        </div>
        {notes.enabled && (
          // One category a line, with what it covers under its name: side by side, they wrapped into a ragged block
          <ul className="flex flex-col gap-1.5">
            {NOTE_CATEGORIES.map((category) => (
              <li key={category}>
                <Toggle
                  size="sm"
                  checked={notes.categories.includes(category)}
                  onChange={(on) =>
                    notesM.mutate({ categories: on ? [...notes.categories, category] : notes.categories.filter((c) => c !== category) })
                  }
                  disabled={saving}
                  className="items-start text-sm text-gray-300"
                >
                  <span className="flex flex-col">
                    {NOTE_CATEGORY_LABELS[category].label}
                    <span className="text-xs text-gray-500">{NOTE_CATEGORY_LABELS[category].hint}</span>
                  </span>
                </Toggle>
              </li>
            ))}
          </ul>
        )}
        <Link to="/settings/glossary" className="flex items-center gap-1.5 self-start text-xs text-indigo-300 hover:text-indigo-200">
          <BookA size={13} /> Your own terms: Glossary
        </Link>
      </div>
      {!mayChange && <p className="text-xs text-gray-500">Only an admin can change the dictionary notes.</p>}
      {notesM.error && <p className="text-red-400">{notesM.error.message}</p>}
    </div>
  );
}

/** The step an update is at, in words. */
const STEP: Record<NonNullable<JitendexStatus["update"]["step"]>, string> = {
  downloading: "Downloading",
  indexing: "Indexing the new build",
  swapping: "Putting it in",
};

/**
 * Which Jitendex build the dictionary is, the newest one published, and putting that in. Nothing asks GitHub until
 * "Check for updates" is pressed; an update is followed until it ends.
 */
function JitendexBuild() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const statusQ = useQuery({
    queryKey: ["jitendex"],
    queryFn: getJitendex,
    // Only while an update runs
    refetchInterval: (query) => (query.state.data?.update.running ? 1000 : false),
  });
  // A check's answer was made before it was given: an update started meanwhile is still running, whatever it says, and
  // the polling that follows the update corrects it once it ends
  const putChecked = (checked: JitendexStatus) => qc.setQueryData<JitendexStatus>(["jitendex"], (old) =>
    old?.update.running && !checked.update.running ? { ...checked, update: old.update } : checked);
  const checkM = useMutation({ mutationFn: checkJitendex, onSuccess: putChecked });
  const updateM = useMutation({
    mutationFn: updateJitendex,
    onSuccess: (started) => qc.setQueryData(["jitendex"], started),
    // An answer that was lost may still have started the update: the status says whether it did
    onSettled: () => qc.invalidateQueries({ queryKey: ["jitendex"] }),
  });
  /** The update's confirmation is open: no check may start under it. */
  const [confirming, setConfirming] = useState(false);
  const status = statusQ.data;

  if (statusQ.isLoading) return <Loader2 size={14} className="animate-spin text-gray-500" />;
  if (statusQ.isError || !status) {
    return (
      <p className="flex items-center gap-2 text-red-400">
        <AlertCircle size={14} /> Couldn't read which dictionary is installed: {statusQ.error?.message}
      </p>
    );
  }
  const { installed, latest, update } = status;
  const update_ = async () => {
    setConfirming(true);
    const confirmed = await confirm({
      title: `Update the dictionary to ${latest?.tag ?? "the newest build"}?`,
      message: `The server downloads${latest?.size ? ` ${downloadSize(latest.size)}` : " it"}, builds its index (a minute or so, and some memory), and puts it in. Explain and the notes go on using the old one until then.`,
      confirmLabel: "Update",
    }).finally(() => setConfirming(false));
    if (confirmed) updateM.mutate();
  };
  const busy = checkM.isPending || updateM.isPending || update.running || confirming;

  return (
    <div className="flex flex-col gap-2 rounded-lg bg-gray-800 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="flex flex-col text-gray-400">
          Jitendex
          <span className="text-xs text-gray-500">
            {installed
              ? <>Installed: {installed.tag ?? "a build of unknown date"} · {downloadSize(installed.size)} · since {when(installed.installed_at)}</>
              : "Not downloaded yet: it comes with the dictionary, in Models"}
          </span>
          <span className="text-xs text-gray-500">
            {status.checked_at
              ? latest
                ? <>Newest published: {latest.tag}{status.update_available ? "" : " — this is it"} (checked {when(status.checked_at)})</>
                : <>Checked {when(status.checked_at)}</>
              : "Not checked for updates yet"}
          </span>
        </span>
        <span className="flex gap-2">
          <button
            type="button"
            onClick={() => checkM.mutate()}
            disabled={busy}
            className="flex items-center gap-1.5 rounded-lg border border-gray-700 px-3 py-1.5 text-sm font-medium text-gray-300 hover:bg-gray-700 disabled:opacity-50"
          >
            {checkM.isPending ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Check for updates
          </button>
          {status.update_available && (
            <button
              type="button"
              onClick={() => void update_()}
              disabled={busy}
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              Update
            </button>
          )}
        </span>
      </div>
      {update.running && update.step && (
        <p className="flex items-center gap-2 text-xs text-gray-400">
          <Loader2 size={12} className="animate-spin" /> {STEP[update.step]}
          {update.step === "downloading" && update.progress !== null && update.progress >= 0 ? ` (${update.progress}%)` : ""}…
        </p>
      )}
      {!update.running && update.finished_at && !update.error && (
        <p className="text-xs text-emerald-400">Updated {when(update.finished_at)}; the next use of the dictionary loads it.</p>
      )}
      {/* The server says whether the dictionary is as it was: a failure before the swap leaves it, one after doesn't */}
      {update.error && <p className="text-xs text-red-400">The update failed: {update.error}</p>}
      {status.check_error && <p className="text-xs text-amber-300">{status.check_error}</p>}
      {(checkM.error ?? updateM.error) && <p className="text-xs text-red-400">{(checkM.error ?? updateM.error)!.message}</p>}
    </div>
  );
}
