import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, Plus, Trash2, Upload } from "lucide-react";
import { getSeriesNotes, saveSeriesNotes, type CharacterEntry, type SeriesNotes, type TermEntry } from "../api";
import { useConfirm } from "./ConfirmDialog";
import { useToast } from "./Toast";
import { draftAfterSave, mergeTerms } from "../lib/notes-draft";
import { briefTokens, briefTooLong, CHARACTER_PRONOUNS, SERIES_BRIEF_TOKENS } from "../../src/shared/series-brief";
import { parseGlossary, writeGlossary, type GlossaryFormat } from "../../src/shared/glossary";

/** The limits the server keeps to, so a long sheet is cut here rather than refused there. */
const MAX_NOTES = 4000;
const MAX_CHARACTERS = 100;
const MAX_TERMS = 300;
/** A glossary entry's longest Japanese, English and note, as the notes route keeps them. */
const MAX_TERM_NAME = 100;
const MAX_TERM_NOTE = 300;

const inputClass =
  "w-full min-w-0 rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-sm text-gray-100 placeholder:text-gray-600 focus:border-indigo-500 focus:outline-none";

const emptyCharacter = (): CharacterEntry => ({ ja_name: "", en_name: "", pronoun: null, speech: null, first_person: null, calls_others: null, note: null });
const emptyTerm = (): TermEntry => ({ ja: "", en: "", note: null });

/** A row nobody has typed into: left out of the save rather than refused for its missing names. */
const blankCharacter = (c: CharacterEntry) => !c.ja_name.trim() && !c.en_name.trim() && !c.speech?.trim() && !c.first_person?.trim() && !c.calls_others?.trim() && !c.note?.trim() && !c.pronoun;
const blankTerm = (term: TermEntry) => !term.ja.trim() && !term.en.trim() && !term.note?.trim();

/** What would be saved: blank rows dropped, empty fields as null. */
export function toSave(draft: SeriesNotes): SeriesNotes {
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
 * A series' translation notes being edited: what is saved, the draft over it, and the save. Shared by the notes page in
 * Manage and the panel on a workspace, so both keep to the same rules.
 */
export function useSeriesNotes(seriesId: number) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const notesQ = useQuery({ queryKey: ["series-notes", seriesId], queryFn: () => getSeriesNotes(seriesId), enabled: Number.isFinite(seriesId) && seriesId > 0 });

  const [draft, setDraft] = useState<SeriesNotes | null>(null);
  // Another series in the same place (the address or the workspace's series changed) starts from its own notes
  useEffect(() => setDraft(null), [seriesId]);
  // The draft starts as what is saved, and is replaced by it again after a save
  useEffect(() => {
    if (notesQ.data && draft === null) setDraft(notesQ.data);
  }, [notesQ.data, draft]);

  // The series open now, for a save that answers after another has been opened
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
  const blocked = draft ? problem(draft) : null;

  const save = () => {
    if (draft) saveM.mutate({ id: seriesId, body: toSave(draft), sent: draft });
  };
  const discard = async () => {
    const confirmed = await confirm({ title: "Discard changes?", message: "The notes go back to what was last saved.", confirmLabel: "Discard", danger: true });
    if (confirmed && notesQ.data) setDraft(notesQ.data);
  };

  return { notesQ, draft, setDraft, dirty, blocked, save, saveM, discard };
}

/** Downloads `text` as a file named `name`. */
function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * The notes, character sheet and glossary of a series, as editable sections. The glossary can be exported and
 * imported as CSV (`japanese,english,note`) or GalTransl / LinguaGacha JSON, the server glossary's own formats: an
 * import lands in the draft, to be looked over and saved.
 */
export function SeriesNotesForm({ seriesId, draft, setDraft, fileStem, compact = false }: {
  /** The series being edited: an import that finishes after another has been opened is dropped. */
  seriesId: number;
  draft: SeriesNotes;
  /** The draft's setter, as `useSeriesNotes` gives it: an import lands on the draft as it is when the import ends. */
  setDraft: Dispatch<SetStateAction<SeriesNotes | null>>;
  /** The start of an exported file's name, e.g. the series title. */
  fileStem: string;
  /** Narrower: the character sheet shows fewer columns (the panel on a workspace). */
  compact?: boolean;
}) {
  const confirm = useConfirm();
  const toast = useToast();
  const importRef = useRef<HTMLInputElement>(null);
  const openSeries = useRef(seriesId);
  openSeries.current = seriesId;
  const cost = briefTokens(draft);
  const setCharacter = (index: number, change: Partial<CharacterEntry>) =>
    setDraft({ ...draft, characters: draft.characters.map((c, i) => (i === index ? { ...c, ...change } : c)) });
  const setTerm = (index: number, change: Partial<TermEntry>) =>
    setDraft({ ...draft, terms: draft.terms.map((term, i) => (i === index ? { ...term, ...change } : term)) });

  const exportAs = (format: GlossaryFormat) => {
    const terms = toSave(draft).terms;
    download(`${fileStem || "glossary"}-glossary.${format}`, writeGlossary(format, terms), format === "csv" ? "text/csv" : "application/json");
  };

  const importFile = async (file: File) => {
    const startedOn = seriesId;
    const format: GlossaryFormat = /\.json$/i.test(file.name) ? "json" : "csv";
    const parsed = parseGlossary(format, await file.text());
    if ("errors" in parsed) {
      toast.error(`Not imported: ${parsed.errors.slice(0, 3).join("; ")}`);
      return;
    }
    // The notes keep shorter entries than a server glossary may: such a file is turned away whole, saying which, rather
    // than taken in and refused at the save
    const tooLong = parsed.entries.filter((entry) => entry.ja.length > MAX_TERM_NAME || entry.en.length > MAX_TERM_NAME || (entry.note?.length ?? 0) > MAX_TERM_NOTE);
    if (tooLong.length > 0) {
      toast.error(`Not imported: ${tooLong.length} entr${tooLong.length === 1 ? "y is" : "ies are"} longer than the notes keep (${MAX_TERM_NAME} characters for the Japanese and the English, ${MAX_TERM_NOTE} for a note): ${tooLong.slice(0, 3).map((entry) => entry.ja).join(", ")}`);
      return;
    }
    const known = new Set(draft.terms.map((term) => term.ja.replace(/\s+/g, "")));
    const clashes = parsed.entries.filter((entry) => known.has(entry.ja.replace(/\s+/g, ""))).length;
    let mode: "keep" | "replace" = "keep";
    if (clashes > 0) {
      const replace = await confirm({
        title: `${clashes} of these words are in the glossary already`,
        message: "Replace them with the imported English, or keep what is there? Either way the new words are added.",
        confirmLabel: "Replace them",
        cancelLabel: "Keep mine",
      });
      mode = replace ? "replace" : "keep";
    }
    // Another series opened meanwhile (the address changed under the question): this import was for the one before
    if (openSeries.current !== startedOn) return;
    // Onto the draft as it is now: it stayed editable while the file was read and the question asked
    let outcome: ReturnType<typeof mergeTerms> | "too many" | null = null;
    setDraft((current) => {
      if (!current) return current;
      const merged = mergeTerms(current.terms, parsed.entries, mode);
      if (merged.terms.length > MAX_TERMS) {
        outcome = "too many";
        return current;
      }
      outcome = merged;
      return { ...current, terms: merged.terms };
    });
    // The updater has run by the next task; told then, once, whatever React did with it meanwhile
    setTimeout(() => {
      const told = outcome as ReturnType<typeof mergeTerms> | "too many" | null;
      if (told === "too many") toast.error(`Not imported: the glossary would hold more than ${MAX_TERMS} entries`);
      else if (told) toast.info(`Imported: ${told.added} added, ${told.replaced} replaced. Save to keep them.`);
    }, 0);
  };

  return (
    <div className="space-y-6">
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
          rows={compact ? 3 : 5}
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
            <table className={`w-full ${compact ? "min-w-[30rem]" : "min-w-[56rem]"} border-separate border-spacing-y-1 text-left text-xs`}>
              <thead className="text-gray-500">
                <tr>
                  <th className="px-1 font-medium">Japanese</th>
                  <th className="px-1 font-medium">English</th>
                  <th className="px-1 font-medium">Pronoun</th>
                  {!compact && <th className="px-1 font-medium">“I”</th>}
                  {!compact && <th className="px-1 font-medium">Way of speaking</th>}
                  {!compact && <th className="px-1 font-medium">Calls others</th>}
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
                    {!compact && <td className="w-20 px-1"><input value={c.first_person ?? ""} onChange={(e) => setCharacter(i, { first_person: e.target.value })} maxLength={20} aria-label={`What character ${i + 1} calls themself`} placeholder="私" className={inputClass} /></td>}
                    {!compact && <td className="px-1"><input value={c.speech ?? ""} onChange={(e) => setCharacter(i, { speech: e.target.value })} maxLength={300} aria-label={`Way of speaking of character ${i + 1}`} placeholder="polite, soft" className={inputClass} /></td>}
                    {!compact && <td className="px-1"><input value={c.calls_others ?? ""} onChange={(e) => setCharacter(i, { calls_others: e.target.value })} maxLength={300} aria-label={`What character ${i + 1} calls others`} placeholder="お兄ちゃん for Kuro" className={inputClass} /></td>}
                    <td className="px-1"><input value={c.note ?? ""} onChange={(e) => setCharacter(i, { note: e.target.value })} maxLength={300} aria-label={`Note on character ${i + 1}`} className={inputClass} /></td>
                    <td className="w-8 px-1">
                      <button
                        type="button"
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
        {compact && draft.characters.length > 0 && (
          <p className="text-xs text-gray-500">How each speaks, what they call themselves and others: on the series' notes page in Manage.</p>
        )}
        <button
          type="button"
          onClick={() => setDraft({ ...draft, characters: [...draft.characters, emptyCharacter()] })}
          disabled={draft.characters.length >= MAX_CHARACTERS}
          className="flex items-center gap-1.5 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-40"
        >
          <Plus size={13} />
          Add character
        </button>
      </section>

      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto text-sm font-semibold text-gray-300">Glossary</h2>
          <button type="button" onClick={() => exportAs("csv")} disabled={draft.terms.length === 0} title="The glossary as CSV: japanese, english, note" className="flex items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-40">
            <Download size={12} /> CSV
          </button>
          <button type="button" onClick={() => exportAs("json")} disabled={draft.terms.length === 0} title='GalTransl / LinguaGacha: [{"name": Japanese, "message": English}]' className="flex items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-40">
            <Download size={12} /> JSON
          </button>
          <button type="button" onClick={() => importRef.current?.click()} title="Add entries from a CSV or JSON file" className="flex items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800">
            <Upload size={12} /> Import
          </button>
          <input
            ref={importRef}
            type="file"
            accept=".csv,.json,text/csv,application/json"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void importFile(file);
            }}
          />
        </div>
        <p className="text-xs text-gray-500">Terms always given the same English: places, titles, techniques, made-up words.</p>
        {draft.terms.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[28rem] border-separate border-spacing-y-1 text-left text-xs">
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
                        type="button"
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
          type="button"
          onClick={() => setDraft({ ...draft, terms: [...draft.terms, emptyTerm()] })}
          disabled={draft.terms.length >= MAX_TERMS}
          className="flex items-center gap-1.5 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-40"
        >
          <Plus size={13} />
          Add term
        </button>
      </section>
    </div>
  );
}

/** Shown while a series' notes load, or when they can't be. */
export function NotesLoading({ error }: { error: Error | null }) {
  return error ? <p className="p-4 text-sm text-red-400">{error.message}</p> : <Loader2 className="m-4 animate-spin text-gray-500" />;
}
