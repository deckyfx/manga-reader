/**
 * What went to the language model with a page besides its lines: entries of the server's glossary and the dictionary's
 * notes. Recorded on the page by each translation (`pages.translation_notes_json`) and listed by the Studio, so what the
 * model was told is something a person can see rather than a count in a stage message. Browser-safe.
 */

/** A glossary entry as it was sent: the Japanese, the English it is given, and the note beside it, if any. */
export interface SentGlossaryEntry {
  ja: string;
  en: string;
  note: string | null;
}

/** A dictionary note as it was sent (services/translation-notes.ts, `DictionaryNote`). */
export interface SentDictionaryNote {
  /** As the dictionary writes it. */
  word: string;
  reading: string;
  /** Its marked senses: what they are (`labels`, such as "slang" or "X-rated") and what they say. */
  marked: { labels: string[]; gloss: string }[];
  /** Some of its other senses, sent after the marked ones as "also". */
  plain: string[];
}

export interface SentNotes {
  glossary: SentGlossaryEntry[];
  dictionary: SentDictionaryNote[];
  /**
   * Glossary entries sent as maybes: for words the page may have in another spelling or form. Absent from what was
   * recorded before they were sent.
   */
  related?: SentGlossaryEntry[];
}

/** Whether anything went at all: a translation that sent nothing records nothing. */
export const sentAnything = (sent: SentNotes | null | undefined): sent is SentNotes =>
  !!sent && (sent.glossary.length > 0 || sent.dictionary.length > 0 || (sent.related?.length ?? 0) > 0);

/** The lists together, each entry once: what several requests for one page sent between them. */
export function mergeSent(into: SentNotes, more: SentNotes): SentNotes {
  const glossary = [...into.glossary];
  for (const entry of more.glossary) if (!glossary.some((e) => e.ja === entry.ja)) glossary.push(entry);
  const dictionary = [...into.dictionary];
  for (const note of more.dictionary) if (!dictionary.some((n) => n.word === note.word)) dictionary.push(note);
  // A maybe that another request sent as certain is certain
  const related = (into.related ?? []).filter((entry) => !glossary.some((e) => e.ja === entry.ja));
  for (const entry of more.related ?? []) if (!related.some((e) => e.ja === entry.ja) && !glossary.some((e) => e.ja === entry.ja)) related.push(entry);
  return related.length > 0 ? { glossary, dictionary, related } : { glossary, dictionary };
}
