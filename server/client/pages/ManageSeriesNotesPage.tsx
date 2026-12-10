import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Loader2, Plus, Save, Trash2 } from "lucide-react";
import { getSeries, getSeriesNotes, saveSeriesNotes, type CharacterEntry, type SeriesNotes, type TermEntry } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { useToast } from "../components/Toast";
import { draftAfterSave } from "../lib/notes-draft";
import { briefTokens, briefTooLong, CHARACTER_PRONOUNS, SERIES_BRIEF_TOKENS } from "../../src/shared/series-brief";

/** The limits the server keeps to, so a long sheet is cut here rather than refused there. */
const MAX_NOTES = 4000;
const MAX_CHARACTERS = 100;
const MAX_TERMS = 300;

const inputClass =
  "w-full min-w-0 rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-sm text-gray-100 placeholder:text-gray-600 focus:border-indigo-500 focus:outline-none";

const emptyCharacter = (): CharacterEntry => ({ ja_name: "", en_name: "", pronoun: null, speech: null, first_person: null, calls_others: null, note: null });
const emptyTerm = (): TermEntry => ({ ja: "", en: "", note: null });

/** A row nobody has typed into: left out of the save rather than refused for its missing names. */
const blankCharacter = (c: CharacterEntry) => !c.ja_name.trim() && !c.en_name.trim() && !c.speech?.trim() && !c.first_person?.trim() && !c.calls_others?.trim() && !c.note?.trim() && !c.pronoun;
const blankTerm = (term: TermEntry) => !term.ja.trim() && !term.en.trim() && !term.note?.trim();

/** What would be saved: blank rows dropped, empty fields as null. */
function toSave(draft: SeriesNotes): SeriesNotes {
  const orNull = (text: string | null) => text?.trim() || null;
  return {
    notes: draft.notes,
    characters: draft.characters.filter((c) => !blankCharacter(c)).map((c) => ({
      ...c,
      speech: orNull(c.speech),
      first_person: orNull(c.first_person),
      calls_others: orNull(c.calls_others),
      note: orNull(c.note),
    })),
    terms: draft.terms.filter((term) => !blankTerm(term)).map((term) => ({ ...term, note: orNull(term.note) })),
  };
}

/** Why the draft can't be saved as it is, or null. */
function problem(draft: SeriesNotes): string | null {
  const saved = toSave(draft);
  if (saved.characters.some((c) => !c.ja_name.trim() || !c.en_name.trim())) return "Every character needs a Japanese and an English name";
  if (saved.terms.some((term) => !term.ja.trim() || !term.en.trim())) return "Every glossary entry needs the Japanese and the English";
  return briefTooLong(saved);
}

/**
 * While `dirty`, following a link inside the app asks first, and closing or reloading the tab is left to the browser's
 * own question. The browser's Back and Forward buttons are not caught: the app's router (a declarative BrowserRouter)
 * offers no way to hold them, and undoing a history step after the fact is a guess about where it went.
 *
 * Links are caught before the router sees them, by listening on the document in the capture phase.
 */
function useLeaveGuard(dirty: boolean, confirm: ReturnType<typeof useConfirm>): void {
  const navigate = useNavigate();
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    const intercept = (e: MouseEvent) => {
      // Only a plain left click, in this tab, to a page of this app that isn't the one open
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!(link instanceof HTMLAnchorElement) || (link.target && link.target !== "_self") || link.hasAttribute("download")) return;
      const to = new URL(link.href, window.location.href);
      if (to.origin !== window.location.origin) return;
      const path = `${to.pathname}${to.search}${to.hash}`;
      if (path === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
      e.preventDefault();
      e.stopPropagation();
      void confirm({ title: "Leave without saving?", message: "The changes to the notes made since the last save are lost.", confirmLabel: "Leave", danger: true })
        .then((leave) => {
          if (leave) navigate(path);
        });
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", intercept, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", intercept, true);
    };
  }, [dirty, confirm, navigate]);
}

/**
 * What the translator is told about a series: free notes, a character sheet and a glossary. The language model reads
 * all of it with every page of the series; the other engines have nowhere to put it.
 */
export function ManageSeriesNotesPage() {
  const { id = "" } = useParams();
  const seriesId = Number(id);
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();

  const seriesQ = useQuery({ queryKey: ["series", seriesId, "library"], queryFn: () => getSeries(seriesId, true), enabled: Number.isFinite(seriesId) });
  const notesQ = useQuery({ queryKey: ["series-notes", seriesId], queryFn: () => getSeriesNotes(seriesId), enabled: Number.isFinite(seriesId) });

  const [draft, setDraft] = useState<SeriesNotes | null>(null);
  // Another series in the same page (the address changed under it) starts from its own notes
  useEffect(() => setDraft(null), [seriesId]);
  // The draft starts as what is saved, and is replaced by it again after a save
  useEffect(() => {
    if (notesQ.data && draft === null) setDraft(notesQ.data);
  }, [notesQ.data, draft]);

  // The series open now, for a save that answers after the address has moved on to another
  const openSeries = useRef(seriesId);
  openSeries.current = seriesId;

  const saveM = useMutation({
    /** `sent` is the draft as it was when saved, so the answer can tell whether anything was typed since. */
    mutationFn: ({ id: target, body }: { id: number; body: SeriesNotes; sent: SeriesNotes }) => saveSeriesNotes(target, body),
    onSuccess: (saved, { id: target, sent }) => {
      // What is saved is the baseline for the series it was saved to, whichever is open now
      qc.setQueryData(["series-notes", target], saved);
      // Typing that went on during the save stays, and still counts as unsaved against the new baseline
      setDraft((current) => draftAfterSave(current, sent, saved, target, openSeries.current));
      if (openSeries.current === target) toast.success("Translation notes saved");
    },
  });

  const dirty = draft !== null && notesQ.data !== undefined && JSON.stringify(toSave(draft)) !== JSON.stringify(toSave(notesQ.data));
  useLeaveGuard(dirty, confirm);

  if (seriesQ.isLoading || notesQ.isLoading) return <Loader2 className="m-4 animate-spin text-gray-500" />;
  if (!seriesQ.data || !notesQ.data) return <p className="m-4 text-sm text-red-400">{(seriesQ.error ?? notesQ.error)?.message ?? "Series not found"}</p>;
  if (!draft) return null;

  const blocked = problem(draft);
  // Counted over the rows a save keeps, as the server counts them
  const cost = briefTokens(draft);
  const setCharacter = (index: number, change: Partial<CharacterEntry>) =>
    setDraft({ ...draft, characters: draft.characters.map((c, i) => (i === index ? { ...c, ...change } : c)) });
  const setTerm = (index: number, change: Partial<TermEntry>) =>
    setDraft({ ...draft, terms: draft.terms.map((term, i) => (i === index ? { ...term, ...change } : term)) });

  const discard = async () => {
    const confirmed = await confirm({ title: "Discard changes?", message: "The notes go back to what was last saved.", confirmLabel: "Discard", danger: true });
    if (confirmed) setDraft(notesQ.data);
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-800 px-4 py-3">
        <Link to={`/manage/series/${seriesId}`} className="text-gray-400 hover:text-gray-50" title="Back to the series">
          <ArrowLeft size={18} />
        </Link>
        <h1 className="max-w-[min(36rem,60vw)] truncate text-base font-semibold" title={seriesQ.data.series.title}>
          Translation notes · {seriesQ.data.series.title}
        </h1>
        {saveM.isPending && <Loader2 size={14} className="animate-spin text-gray-500" />}
        {saveM.error && <span className="truncate text-xs text-red-400">{saveM.error.message}</span>}
        {!saveM.error && blocked && <span className="truncate text-xs text-amber-300">{blocked}</span>}

        <div className="ml-auto flex items-center gap-2">
          {dirty && (
            <button onClick={() => void discard()} className="rounded-lg px-3 py-1.5 text-sm text-gray-400 hover:bg-gray-800 hover:text-gray-100">
              Discard
            </button>
          )}
          <button
            onClick={() => saveM.mutate({ id: seriesId, body: toSave(draft), sent: draft })}
            disabled={!dirty || blocked !== null || saveM.isPending}
            className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Save size={14} />
            Save
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto hud-clear">
        <div className="mx-auto max-w-6xl space-y-6 p-4">
          <p className="text-sm text-gray-400">
            Given to the language model with every page of this series, before the pages that came earlier, so it knows who
            is who and what things are called. The model treats them as reference, not as instructions. DeepL, Sugoi and the
            built-in model don't use them. Pages already translated keep what they have; translate them again to use new notes.
          </p>

          <p className={`text-xs ${cost > SERIES_BRIEF_TOKENS ? "text-amber-300" : "text-gray-500"}`}>
            About {cost.toLocaleString("en")} of the {SERIES_BRIEF_TOKENS.toLocaleString("en")} tokens the model can be given with every page.
          </p>

          <section className="space-y-2">
            <div className="flex items-baseline justify-between">
              <h2 className="text-sm font-semibold text-gray-300">Notes</h2>
              <span className="text-xs text-gray-500">{draft.notes.length}/{MAX_NOTES}</span>
            </div>
            <textarea
              value={draft.notes}
              onChange={(e) => setDraft({ ...draft, notes: e.target.value.slice(0, MAX_NOTES) })}
              rows={5}
              placeholder="Who the story follows, how characters are related, the setting, anything a translator should know from the start."
              aria-label="Notes"
              className={`${inputClass} resize-y py-2`}
            />
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-gray-300">Characters</h2>
            <p className="text-xs text-gray-500">One line each for the model. The Japanese name as the page writes it; “I” is the word they use for themselves (俺, 私, 僕…).</p>
            {draft.characters.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[56rem] border-separate border-spacing-y-1 text-left text-xs">
                  <thead className="text-gray-500">
                    <tr>
                      <th className="px-1 font-medium">Japanese</th>
                      <th className="px-1 font-medium">English</th>
                      <th className="px-1 font-medium">Pronoun</th>
                      <th className="px-1 font-medium">“I”</th>
                      <th className="px-1 font-medium">Way of speaking</th>
                      <th className="px-1 font-medium">Calls others</th>
                      <th className="px-1 font-medium">Note</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {draft.characters.map((c, i) => (
                      <tr key={i}>
                        <td className="w-28 px-1"><input value={c.ja_name} onChange={(e) => setCharacter(i, { ja_name: e.target.value })} maxLength={100} aria-label={`Japanese name of character ${i + 1}`} placeholder="美香" className={inputClass} /></td>
                        <td className="w-28 px-1"><input value={c.en_name} onChange={(e) => setCharacter(i, { en_name: e.target.value })} maxLength={100} aria-label={`English name of character ${i + 1}`} placeholder="Mika" className={inputClass} /></td>
                        <td className="w-24 px-1">
                          <select
                            value={c.pronoun ?? ""}
                            onChange={(e) => setCharacter(i, { pronoun: e.target.value === "" ? null : (e.target.value as (typeof CHARACTER_PRONOUNS)[number]) })}
                            aria-label={`Pronoun of character ${i + 1}`}
                            className={inputClass}
                          >
                            <option value="">—</option>
                            {CHARACTER_PRONOUNS.map((pronoun) => <option key={pronoun} value={pronoun}>{pronoun}</option>)}
                          </select>
                        </td>
                        <td className="w-20 px-1"><input value={c.first_person ?? ""} onChange={(e) => setCharacter(i, { first_person: e.target.value })} maxLength={20} aria-label={`What character ${i + 1} calls themself`} placeholder="私" className={inputClass} /></td>
                        <td className="px-1"><input value={c.speech ?? ""} onChange={(e) => setCharacter(i, { speech: e.target.value })} maxLength={300} aria-label={`Way of speaking of character ${i + 1}`} placeholder="polite, soft" className={inputClass} /></td>
                        <td className="px-1"><input value={c.calls_others ?? ""} onChange={(e) => setCharacter(i, { calls_others: e.target.value })} maxLength={300} aria-label={`What character ${i + 1} calls others`} placeholder="お兄ちゃん for Kuro" className={inputClass} /></td>
                        <td className="px-1"><input value={c.note ?? ""} onChange={(e) => setCharacter(i, { note: e.target.value })} maxLength={300} aria-label={`Note on character ${i + 1}`} className={inputClass} /></td>
                        <td className="w-8 px-1">
                          <button
                            onClick={() => setDraft({ ...draft, characters: draft.characters.filter((_, at) => at !== i) })}
                            aria-label={`Remove character ${i + 1}`}
                            title="Remove"
                            className="rounded p-1 text-gray-500 hover:bg-gray-800 hover:text-red-300"
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <button
              onClick={() => setDraft({ ...draft, characters: [...draft.characters, emptyCharacter()] })}
              disabled={draft.characters.length >= MAX_CHARACTERS}
              className="flex items-center gap-1.5 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-40"
            >
              <Plus size={13} />
              Add character
            </button>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-gray-300">Glossary</h2>
            <p className="text-xs text-gray-500">Terms always given the same English: places, titles, techniques, made-up words.</p>
            {draft.terms.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[36rem] border-separate border-spacing-y-1 text-left text-xs">
                  <thead className="text-gray-500">
                    <tr>
                      <th className="px-1 font-medium">Japanese</th>
                      <th className="px-1 font-medium">English</th>
                      <th className="px-1 font-medium">Note</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {draft.terms.map((term, i) => (
                      <tr key={i}>
                        <td className="w-40 px-1"><input value={term.ja} onChange={(e) => setTerm(i, { ja: e.target.value })} maxLength={100} aria-label={`Japanese of term ${i + 1}`} placeholder="魔王" className={inputClass} /></td>
                        <td className="w-48 px-1"><input value={term.en} onChange={(e) => setTerm(i, { en: e.target.value })} maxLength={100} aria-label={`English of term ${i + 1}`} placeholder="Demon King" className={inputClass} /></td>
                        <td className="px-1"><input value={term.note ?? ""} onChange={(e) => setTerm(i, { note: e.target.value })} maxLength={300} aria-label={`Note on term ${i + 1}`} className={inputClass} /></td>
                        <td className="w-8 px-1">
                          <button
                            onClick={() => setDraft({ ...draft, terms: draft.terms.filter((_, at) => at !== i) })}
                            aria-label={`Remove term ${i + 1}`}
                            title="Remove"
                            className="rounded p-1 text-gray-500 hover:bg-gray-800 hover:text-red-300"
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <button
              onClick={() => setDraft({ ...draft, terms: [...draft.terms, emptyTerm()] })}
              disabled={draft.terms.length >= MAX_TERMS}
              className="flex items-center gap-1.5 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-40"
            >
              <Plus size={13} />
              Add term
            </button>
          </section>
        </div>
      </div>
    </div>
  );
}
