/**
 * What becomes of a draft when a save of it answers. Kept out of the component so the two ways a late answer goes wrong
 * can be tested without one: it lands on another series opened since, or over what was typed while it was on its way.
 */

/**
 * The draft to show once `saved` comes back for series `target`: the saved notes only when that series is still open
 * and nothing was typed since the save was sent (`current` is still the very draft that was `sent`), else the draft as
 * it is. The saved notes become the baseline either way; that is the caller's to record.
 */
export function draftAfterSave<T>(current: T | null, sent: T, saved: T, target: number, open: number): T | null {
  return target === open && current === sent ? saved : current;
}

/** A glossary entry of a series, as the notes keep it. */
export interface DraftTerm {
  ja: string;
  en: string;
  note: string | null;
}

/**
 * The glossary with `imported` entries added, in the order they came, each one at most once by its Japanese (spaces
 * ignored): an entry for a word already there is kept as it was (`keep`) or takes the imported one's place (`replace`).
 * What was there stays in its order; new words come after it. Says how many were added and replaced.
 */
export function mergeTerms(current: readonly DraftTerm[], imported: readonly DraftTerm[], mode: "keep" | "replace"): { terms: DraftTerm[]; added: number; replaced: number } {
  const key = (ja: string) => ja.replace(/\s+/g, "");
  const terms = [...current];
  const at = new Map(terms.map((term, i) => [key(term.ja), i]));
  let added = 0, replaced = 0;
  for (const term of imported) {
    const k = key(term.ja);
    if (!k) continue;
    const found = at.get(k);
    if (found === undefined) {
      at.set(k, terms.length);
      terms.push({ ...term });
      added++;
    } else if (mode === "replace") {
      terms[found] = { ...term };
      replaced++;
    }
  }
  return { terms, added, replaced };
}
