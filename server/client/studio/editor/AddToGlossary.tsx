import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { addSeriesNotesEntry, ApiError, getSeriesNotes } from "../../api";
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
  /** Whether the dialog is still open: an answer that comes after it closed asks nothing and replaces nothing. */
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const addM = useMutation({
    mutationFn: async (): Promise<boolean> => {
      const entry = { kind, ja: ja.trim(), en: en.trim(), note: note.trim() || null };
      const key = (text: string) => text.replace(/\s+/g, "");
      // Added on the server in one go, so an addition somebody makes at the same time is kept. Asked only when the word
      // is there already, with what it is now
      let saved;
      try {
        saved = await addSeriesNotesEntry(seriesId, entry);
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 409) throw err;
        if (!open.current) return false;
        const notes = await getSeriesNotes(seriesId);
        const now = kind === "term"
          ? notes.terms.find((term) => key(term.ja) === key(entry.ja))?.en
          : notes.characters.find((c) => key(c.ja_name) === key(entry.ja))?.en_name;
        const question = kind === "term"
          ? { title: `${entry.ja} is in the glossary already`, message: `As “${now ?? "?"}”. Replace it with “${entry.en}”?` }
          : { title: `${entry.ja} is on the character sheet already`, message: `As “${now ?? "?"}”. Call them “${entry.en}” instead?` };
        if (!open.current || !(await confirm({ ...question, confirmLabel: "Replace" })) || !open.current) return false;
        saved = await addSeriesNotesEntry(seriesId, { ...entry, replace: true });
      }
      qc.setQueryData(["series-notes", seriesId], saved);
      // What the checks found depends on the notes: a word just given its English is looked for again
      void qc.invalidateQueries({ queryKey: ["studio-checks"] });
      void qc.invalidateQueries({ queryKey: ["studio-group-checks"] });
      return true;
    },
  });

  const ready = ja.trim() !== "" && en.trim() !== "" && !addM.isPending;
  // Told on this call, not the mutation: a dialog closed while it was on its way is told nothing, and so can't close a
  // newer one opened since
  const add = () => addM.mutate(undefined, {
    onSuccess: (added) => {
      if (!added) return;
      toast.success(`Added to ${seriesTitle}'s ${kind === "term" ? "glossary" : "characters"}. Translate again to use it.`);
      onClose();
    },
  });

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
            onClick={add}
            disabled={!ready}
            className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {addM.isPending && <Loader2 size={14} className="animate-spin" />} Add
          </button>
        </>
      }
    >
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (ready) add(); }}>
        {/*
          One entry, and this is where it goes: the fields below are the same either way, so switching keeps what was
          typed (a word that turns out to be a name). Native radio buttons, so it reads as a choice, not as tabs.
        */}
        <fieldset className="space-y-1.5">
          <legend className="mb-1 text-xs text-gray-400">Add as</legend>
          {(["term", "character"] as const).map((value) => (
            <label
              key={value}
              className="flex cursor-pointer items-start gap-2 rounded-md border border-gray-800 px-2.5 py-1.5 has-checked:border-indigo-500/70 has-checked:bg-indigo-950/30"
            >
              <input
                type="radio"
                name="glossary-kind"
                value={value}
                checked={kind === value}
                onChange={() => setKind(value)}
                className="mt-1 accent-indigo-500"
              />
              <span className="min-w-0">
                <span className="block text-sm text-gray-100">{value === "term" ? "A glossary term" : "A character"}</span>
                <span className="block text-xs text-gray-500">
                  {value === "term" ? "A word always translated the same way, in the series' glossary" : "A person's name, on the series' character sheet"}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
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
