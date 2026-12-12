/**
 * What the language model was told about the page's words with its latest translation: the server glossary's entries,
 * those it was told only may be relevant, and the dictionary's notes (shared/sent-notes.ts). Read-only, and nothing at all when none went — after an engine that
 * takes none, too.
 */
import { useState } from "react";
import { Link } from "react-router";
import { BookOpen, ChevronDown, ChevronRight } from "lucide-react";
import { sentAnything, type SentNotes } from "../../../src/shared/sent-notes";

export function SentNotesPanel({ sent }: { sent: SentNotes | null }) {
  const [open, setOpen] = useState(false);
  if (!sentAnything(sent)) return null;
  const related = sent.related ?? [];
  const count = sent.glossary.length + related.length + sent.dictionary.length;
  return (
    <div className="pt-2 border-t border-gray-800 space-y-2">
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 text-xs text-gray-400 hover:text-gray-200"
        title="What the language model was told about this page's words when it last translated it"
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <BookOpen size={13} /> Dictionary notes sent with this page
        <span className="text-gray-500">{count}</span>
      </button>
      {open && (
        <div className="space-y-2 text-xs">
          <p className="text-gray-500">
            With its last translation by the language model. They come from the dictionary automatically, and are switched
            in <Link to="/settings/dictionary" className="text-indigo-300 hover:text-indigo-200">Settings → Dictionary</Link>;
            glossary entries come from the <Link to="/settings/glossary" className="text-indigo-300 hover:text-indigo-200">Glossary</Link>.
          </p>
          {sent.glossary.length > 0 && (
            <ul className="space-y-1" aria-label="Glossary entries sent">
              {sent.glossary.map((entry) => (
                <li key={entry.ja} className="rounded-md bg-gray-900 px-2 py-1">
                  <span className="text-gray-100">{entry.ja}</span>
                  <span className="text-gray-500"> = </span>
                  <span className="text-gray-200">{entry.en}</span>
                  <span className="ml-1.5 rounded bg-gray-800 px-1 py-px text-[10px] text-gray-400">glossary</span>
                  {entry.note && <div className="text-gray-500">{entry.note}</div>}
                </li>
              ))}
            </ul>
          )}
          {related.length > 0 && (
            <ul className="space-y-1" aria-label="Glossary entries sent as maybes">
              {related.map((entry) => (
                <li key={entry.ja} className="rounded-md bg-gray-900 px-2 py-1" title="The page may have this word in another spelling or form; the model was told it may be relevant">
                  <span className="text-gray-100">{entry.ja}</span>
                  <span className="text-gray-500"> = </span>
                  <span className="text-gray-200">{entry.en}</span>
                  <span className="ml-1.5 rounded bg-gray-800 px-1 py-px text-[10px] text-gray-400">glossary, may be relevant</span>
                  {entry.note && <div className="text-gray-500">{entry.note}</div>}
                </li>
              ))}
            </ul>
          )}
          {sent.dictionary.length > 0 && (
            <ul className="space-y-1" aria-label="Dictionary notes sent">
              {sent.dictionary.map((note) => (
                <li key={note.word} className="rounded-md bg-gray-900 px-2 py-1">
                  <span className="text-gray-100">{note.word}</span>
                  {note.reading && note.reading !== note.word && <span className="text-gray-500"> ({note.reading})</span>}
                  {note.marked.map((sense, i) => (
                    <div key={i} className="text-gray-300">
                      {sense.labels.map((label) => (
                        <span key={label} className="mr-1 rounded bg-amber-900/40 px-1 py-px text-[10px] text-amber-200">{label}</span>
                      ))}
                      {sense.gloss}
                    </div>
                  ))}
                  {note.plain.length > 0 && <div className="text-gray-500">Also: {note.plain.join(" / ")}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
