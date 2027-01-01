import { createContext, useContext, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { getSeriesNotes, saveSeriesNotes } from "../../api";
import { useConfirm } from "../../components/ConfirmDialog";
import { Modal } from "../../components/Modal";
import { useToast } from "../../components/Toast";

/** The series a page in the editor is translated for, and the way to add to its notes; null for a page with none. */
export interface GlossaryTarget {
  seriesId: number;
  seriesTitle: string;
  /** Opens the dialog, filled in with the Japanese and the English it was asked from. */
  add: (ja: string, en: string) => void;
}

/** Given by the page editor; a block's editor offers "Add to glossary" when there is a series to add to. */
export const GlossaryTargetContext = createContext<GlossaryTarget | null>(null);

export const useGlossaryTarget = (): GlossaryTarget | null => useContext(GlossaryTargetContext);

type Kind = "term" | "character";

const fieldClass = "w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100 focus:border-indigo-500 focus:outline-none";

/**
 * Adds one entry to a series' notes, as a glossary term or a character, from a word met on a page: the notes are read,
 * the entry added (or put in place of the one for the same Japanese, when asked) and saved, without leaving the page.
 */
export function AddToGlossaryDialog({ seriesId, seriesTitle, ja: startJa, en: startEn, onClose }: {
  seriesId: number;
  seriesTitle: string;
  ja: string;
  en: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [kind, setKind] = useState<Kind>("term");
  const [ja, setJa] = useState(startJa);
  const [en, setEn] = useState(startEn);
  const [note, setNote] = useState("");

  const addM = useMutation({
    mutationFn: async (): Promise<boolean> => {
      const key = (text: string) => text.replace(/\s+/g, "");
      const word = ja.trim(), english = en.trim(), remark = note.trim() || null;
      // Asked first, on the notes as they are now; then read again right before the save, so a save somebody made while
      // the question was open is kept (the notes are saved whole, so what is sent must be the newest)
      const asked = await getSeriesNotes(seriesId);
      if (kind === "term") {
        const there = asked.terms.find((term) => key(term.ja) === key(word));
        if (there && !(await confirm({ title: `${word} is in the glossary already`, message: `As “${there.en}”. Replace it with “${english}”?`, confirmLabel: "Replace" }))) return false;
        const notes = await getSeriesNotes(seriesId);
        const entry = { ja: word, en: english, note: remark };
        const at = notes.terms.findIndex((term) => key(term.ja) === key(word));
        const terms = at >= 0 ? notes.terms.map((term, i) => (i === at ? entry : term)) : [...notes.terms, entry];
        qc.setQueryData(["series-notes", seriesId], await saveSeriesNotes(seriesId, { ...notes, terms }));
      } else {
        const there = asked.characters.find((c) => key(c.ja_name) === key(word));
        if (there && !(await confirm({ title: `${word} is on the character sheet already`, message: `As “${there.en_name}”. Call them “${english}” instead?`, confirmLabel: "Replace" }))) return false;
        const notes = await getSeriesNotes(seriesId);
        const at = notes.characters.findIndex((c) => key(c.ja_name) === key(word));
        const characters = at >= 0
          ? notes.characters.map((c, i) => (i === at ? { ...c, en_name: english, note: remark ?? c.note } : c))
          : [...notes.characters, { ja_name: word, en_name: english, pronoun: null, speech: null, first_person: null, calls_others: null, note: remark }];
        qc.setQueryData(["series-notes", seriesId], await saveSeriesNotes(seriesId, { ...notes, characters }));
      }
      return true;
    },
    onSuccess: (added) => {
      if (!added) return;
      toast.success(`Added to ${seriesTitle}'s ${kind === "term" ? "glossary" : "characters"}. Translate again to use it.`);
      onClose();
    },
  });

  const ready = ja.trim() !== "" && en.trim() !== "" && !addM.isPending;

  return (
    <Modal
      title={`Add to ${seriesTitle}`}
      onClose={onClose}
      width="max-w-md"
      footer={
        <>
          {addM.error && <span className="mr-auto self-center text-xs text-red-400">{addM.error.message}</span>}
          <button type="button" onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800">Cancel</button>
          <button
            type="button"
            onClick={() => addM.mutate()}
            disabled={!ready}
            className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {addM.isPending && <Loader2 size={14} className="animate-spin" />} Add
          </button>
        </>
      }
    >
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (ready) addM.mutate(); }}>
        <div className="flex gap-1" role="radiogroup" aria-label="Kind of entry">
          {(["term", "character"] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={kind === value}
              onClick={() => setKind(value)}
              className={`rounded-md px-3 py-1.5 text-sm ${kind === value ? "bg-gray-800 font-medium text-gray-100" : "text-gray-400 hover:text-gray-100"}`}
            >
              {value === "term" ? "Glossary term" : "Character"}
            </button>
          ))}
        </div>
        <label className="block space-y-1">
          <span className="text-xs text-gray-400">Japanese, as the page writes it</span>
          <input value={ja} onChange={(e) => setJa(e.target.value)} maxLength={100} autoFocus className={fieldClass} />
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-gray-400">{kind === "term" ? "Always translated as" : "Their name in English"}</span>
          <input value={en} onChange={(e) => setEn(e.target.value)} maxLength={100} className={fieldClass} />
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-gray-400">Note (optional)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder={kind === "character" ? "a name, not “company slave”" : ""} className={fieldClass} />
        </label>
        <p className="text-xs text-gray-500">
          Saved to the series' notes at once. The language model reads them with every page of {seriesTitle}; lines
          translated already change when they are translated again.
        </p>
      </form>
    </Modal>
  );
}
