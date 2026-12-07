/**
 * The translation notes editor, when a save answers: what it shows then (client/lib/notes-draft.ts).
 */
import { describe, expect, test } from "bun:test";
import { draftAfterSave } from "../client/lib/notes-draft";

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
