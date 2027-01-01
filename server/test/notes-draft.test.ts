/**
 * The translation notes editor, when a save answers: what it shows then (client/lib/notes-draft.ts).
 */
import { describe, expect, test } from "bun:test";
import { draftAfterSave, mergeTerms } from "../client/lib/notes-draft";

describe("a save that answers", () => {
  const sent = { notes: "sent" };
  const saved = { notes: "sent, as stored" };

  test("replaces the draft it was sent from", () => {
    expect(draftAfterSave(sent, sent, saved, 1, 1)).toBe(saved);
  });

  test("leaves what was typed while it was on its way", () => {
    const typed = { notes: "sent, and more" };
    expect(draftAfterSave(typed, sent, saved, 1, 1)).toBe(typed);
  });

  test("leaves another series alone, opened while it was on its way", () => {
    // Even one whose draft happens to be the same object: it isn't the series this was saved to
    expect(draftAfterSave(sent, sent, saved, 1, 2)).toBe(sent);
    expect(draftAfterSave(null, sent, saved, 1, 2)).toBeNull();
  });
});

describe("merging an imported glossary", () => {
  const term = (ja: string, en: string) => ({ ja, en, note: null });

  test("new words come after what was there, each once; a word already there is kept, or replaced when asked", () => {
    const current = [term("社畜ちゃん", "Shachiku-chan"), term("先輩ちゃん", "Senpai")];
    const imported = [term("先輩 ちゃん", "Senpai-chan"), term("後輩ちゃん", "Kouhai-chan"), term("後輩ちゃん", "Junior")];
    const kept = mergeTerms(current, imported, "keep");
    expect(kept.terms.map((t) => t.en)).toEqual(["Shachiku-chan", "Senpai", "Kouhai-chan"]);
    expect(kept).toMatchObject({ added: 1, replaced: 0 });
    const replaced = mergeTerms(current, imported, "replace");
    expect(replaced.terms.map((t) => t.en)).toEqual(["Shachiku-chan", "Senpai-chan", "Junior"]);
    expect(replaced).toMatchObject({ added: 1, replaced: 2 });
  });
});
