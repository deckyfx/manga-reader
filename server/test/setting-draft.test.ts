/**
 * A setting's field after a save it sent succeeds (client/lib/setting-draft.ts): typing again while the save was on
 * its way keeps that newer draft, and the field open with it — a secret's too, which would otherwise fold back to
 * "Replace" and hide what was typed.
 */
import { describe, expect, test } from "bun:test";
import { afterSave } from "../client/lib/setting-draft";

describe("a field after its save", () => {
  test("the draft saved is cleared, and the field closes", () => {
    expect(afterSave("new-key-0123", "new-key-0123")).toEqual({ draft: null, editing: false });
    expect(afterSave(null, "new-key-0123")).toEqual({ draft: null, editing: false });
  });

  test("a newer draft typed meanwhile is kept, and the field stays open for it", () => {
    expect(afterSave("newer-key-4567", "new-key-0123")).toEqual({ draft: "newer-key-4567", editing: true });
    // Cleared meanwhile: an empty draft is still a draft
    expect(afterSave("", "new-key-0123")).toEqual({ draft: "", editing: true });
  });
});
