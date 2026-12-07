/**
 * The script's edits store (client/studio/script/edit-store.ts): one request out per line and the latest action after
 * it, kept across views; what a request carries (only the fields changed, and the text revision they were written
 * over); how that revision moves — only by the line's own accepted save, never by comparing text; what failures, holds
 * and a new session leave behind; and how a line with edits is shown.
 */
import { describe, expect, test } from "bun:test";
import type { ScriptLine } from "../client/api";
import { requestFor, ScriptEdits, shownLine, withEdits, type LineEdits, type Transport } from "../client/studio/script/edit-store";
import type { BlockSave, FlatLine } from "../client/studio/script/lines";

interface Block {
  id: number;
  text_rev: number;
}

/** A server stand-in: every request waits until the test answers it, with the revision the block went to. */
function server() {
  const sent: { lineId: number; body: BlockSave; answer: (rev: number) => void; fail: (status: number) => void }[] = [];
  const saved: number[] = [];
  const conflicts: string[] = [];
  const transport: Transport<Block> = {
    send: (_pageId, lineId, body) => new Promise<Block>((resolve, reject) => {
      sent.push({
        lineId, body,
        answer: (rev) => resolve({ id: lineId, text_rev: rev }),
        fail: (status) => reject(Object.assign(new Error(`failed ${status}`), { status })),
      });
    }),
    saved: (_pageId, block) => void saved.push(block.id),
    isConflict: (error) => (error as { status?: number }).status === 409,
    conflict: (_pageId, message) => void conflicts.push(message),
  };
  return { sent, saved, conflicts, transport };
}

/** Lets the store's promise chains run. */
const settle = () => Bun.sleep(1);

function store() {
  const s = server();
  const edits = new ScriptEdits<Block>(s.transport);
  return { s, edits, e: edits.getEpoch() };
}

const line = (extra: Partial<ScriptLine> = {}): ScriptLine => ({
  id: 1, x: 0, y: 0, w: 10, h: 10, include: true, source_text: "あ", translated_text: "Ah",
  needs_translate: false, source_edited: false, translation_edited: false, confirmed: false, text_rev: 5, ...extra,
});

describe("one request out per line", () => {
  test("the latest action waits for the one out, across a view that went away and one that came back", async () => {
    const { s, edits, e } = store();
    const first = edits.subscribe(() => {});
    edits.submit(e, "p", 1, { translation: "A" }, 5, { kind: "save" });
    edits.submit(e, "p", 1, { translation: "B" }, 5, { kind: "save" });
    first(); // the view goes away (the canvas is opened)…
    let seen = 0;
    edits.subscribe(() => seen++); // …and a new one comes back
    edits.submit(e, "p", 1, { translation: "C" }, 5, { kind: "save" });
    // Only A is out; B was replaced by C while waiting, and another line doesn't wait
    edits.submit(e, "p", 2, { translation: "Other" }, 9, { kind: "save" });
    expect(s.sent.map((r) => [r.lineId, r.body.translated_text])).toEqual([[1, "A"], [2, "Other"]]);
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ busy: true, typed: { translation: "C" } });

    s.sent[0]!.answer(6);
    await settle();
    // C is written over what A left: the revision A's save went to
    expect(s.sent[2]!.body).toEqual({ translated_text: "C", rev: 6 });
    s.sent[2]!.answer(7);
    s.sent[1]!.answer(10);
    await settle();
    expect(edits.getSnapshot().size).toBe(0);
    expect(s.saved).toEqual([1, 1, 2]);
    expect(seen).toBeGreaterThan(0);
  });
});

describe("what a request carries", () => {
  test("only the fields the reviewer changed, with the revision they were written over", () => {
    const { s, edits, e } = store();
    edits.submit(e, "p", 1, { translation: "Oh" }, 5, { kind: "save" });
    expect(s.sent[0]!.body).toEqual({ translated_text: "Oh", rev: 5 });
  });

  test("a confirmation names the revision it approves; text typed before it goes out makes it a plain save", async () => {
    const { s, edits, e } = store();
    edits.submit(e, "p", 1, { translation: "A" }, 5, { kind: "save" });
    edits.submit(e, "p", 1, {}, 5, { kind: "confirm", rev: 5 });
    edits.submit(e, "p", 1, { translation: "B" }, 5, { kind: "save" });
    s.sent[0]!.answer(6);
    await settle();
    // B was never confirmed: it is saved, and the line awaits confirmation again
    expect(s.sent[1]!.body).toEqual({ translated_text: "B", rev: 6 });

    const other = store();
    other.edits.submit(other.e, "p", 1, {}, 5, { kind: "confirm", rev: 5 });
    expect(other.s.sent[0]!.body).toEqual({ confirmed: true, rev: 5 });
  });

  test("the requests an action makes", () => {
    expect(requestFor({ translation: "Oh" }, 5, { kind: "confirm", rev: 3 })).toEqual({ translated_text: "Oh", rev: 5, confirmed: true });
    expect(requestFor({}, null, { kind: "confirm", rev: 3 })).toEqual({ confirmed: true, rev: 3 });
    expect(requestFor({}, null, { kind: "unconfirm" })).toEqual({ confirmed: false });
    expect(requestFor({ source: "お" }, 5, { kind: "unconfirm" })).toEqual({ source_text: "お", rev: 5, confirmed: false });
    expect(requestFor({}, null, { kind: "save" })).toBeNull();
  });
});

describe("the revision a line is written over", () => {
  test("moves past the line's own save only when the editor saw it: reopened over the canvas's Ah, it saves; over an unseen write, it conflicts", async () => {
    const { s, edits, e } = store();
    edits.submit(e, "p", 1, { translation: "A" }, 5, { kind: "save" });
    s.sent[0]!.answer(6);
    await settle();
    // The canvas puts Ah back (revision 7); the reviewer reopens the line, reads Ah at 7, and types B
    edits.submit(e, "p", 1, { translation: "B" }, 7, { kind: "save" });
    expect(s.sent[1]!.body).toEqual({ translated_text: "B", rev: 7 });
    s.sent[1]!.answer(8);
    await settle();
    // Somebody else writes A (revision 9) while the reviewer, who read B at 8, is typing: the save names 8 — a conflict
    edits.submit(e, "p", 1, { translation: "C" }, 8, { kind: "save" });
    expect(s.sent[2]!.body).toEqual({ translated_text: "C", rev: 8 });
  });

  test("an editor opened while its line's save was out takes the revision that save lands on", async () => {
    const { s, edits, e } = store();
    edits.submit(e, "p", 1, { translation: "A" }, 5, { kind: "save" });
    // Reopened before A landed: it shows A, written over 5
    expect(shownLine(line(), edits.getSnapshot().get("p:1")).text_rev).toBe(5);
    s.sent[0]!.answer(6);
    await settle();
    // …and is closed with B after it landed: B goes over 6, the revision A made, not over 5
    edits.submit(e, "p", 1, { translation: "B" }, 5, { kind: "save" });
    expect(s.sent[1]!.body).toEqual({ translated_text: "B", rev: 6 });
  });

  test("a confirmation waiting behind the line's own save approves the revision that save lands on; one of a revision written elsewhere still conflicts", async () => {
    const { s, edits, e } = store();
    edits.submit(e, "p", 1, { translation: "A" }, 5, { kind: "save" });
    // The reviewer confirms the line while A is out: they saw A, written over 5
    edits.submit(e, "p", 1, {}, 5, { kind: "confirm", rev: 5 });
    s.sent[0]!.answer(6);
    await settle();
    expect(s.sent[1]!.body).toEqual({ confirmed: true, rev: 6 });
    s.sent[1]!.answer(7);
    await settle();
    // The canvas writes (revision 8); a confirmation of what the reviewer read at 7 is not carried past it
    edits.submit(e, "p", 1, {}, 7, { kind: "confirm", rev: 7 });
    expect(s.sent[2]!.body).toEqual({ confirmed: true, rev: 7 });
  });

  test("…and while it is still out, the next save waits and goes over what it lands on", async () => {
    const { s, edits, e } = store();
    edits.submit(e, "p", 1, { translation: "A" }, 5, { kind: "save" });
    edits.submit(e, "p", 1, { translation: "B" }, 5, { kind: "save" });
    s.sent[0]!.answer(6);
    await settle();
    expect(s.sent[1]!.body).toEqual({ translated_text: "B", rev: 6 });
  });
});

describe("failures and holds", () => {
  test("keep the action that failed for Retry, the confirmation included", async () => {
    const { s, edits, e } = store();
    edits.submit(e, "p", 1, {}, 5, { kind: "confirm", rev: 5 });
    s.sent[0]!.fail(500);
    await settle();
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ busy: false, failed: { action: { kind: "confirm", rev: 5 }, conflict: false } });
    edits.retry("p", 1);
    expect(s.sent[1]!.body).toEqual({ confirmed: true, rev: 5 });
  });

  test("after a 409 the typed text is kept, a waiting confirmation dropped, and saving it again is over the revision now shown", async () => {
    const { s, edits, e } = store();
    edits.submit(e, "p", 1, { translation: "Oh" }, 5, { kind: "save" });
    // Ctrl+Enter again while that is out
    edits.submit(e, "p", 1, {}, 5, { kind: "confirm", rev: 5 });
    s.sent[0]!.fail(409);
    await settle();
    expect(s.conflicts).toEqual(["failed 409"]);
    expect(s.sent).toHaveLength(1);
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ busy: false, typed: { translation: "Oh" }, failed: { action: { kind: "save" }, conflict: true } });
    edits.retry("p", 1, 12);
    expect(s.sent[1]!.body).toEqual({ translated_text: "Oh", rev: 12 });
  });

  test("a 409 with nothing typed leaves nothing to retry", async () => {
    const { s, edits, e } = store();
    edits.submit(e, "p", 1, {}, 5, { kind: "confirm", rev: 5 });
    s.sent[0]!.fail(409);
    await settle();
    expect(edits.getSnapshot().has("p:1")).toBe(false);
  });

  test("a hold stops what was waiting, and outlives the answer to what was already out", async () => {
    const { s, edits, e } = store();
    edits.submit(e, "p", 1, { translation: "A" }, 5, { kind: "save" });
    edits.submit(e, "p", 1, { translation: "B" }, 5, { kind: "save" });
    edits.hold(e, "p", 1, { translation: "C" }, 5, "page is still being translated");
    s.sent[0]!.answer(6);
    await settle();
    expect(s.sent).toHaveLength(1);
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ typed: { translation: "C" }, rev: 6, failed: { message: "page is still being translated" } });
    edits.discard("p", 1);
    expect(edits.getSnapshot().has("p:1")).toBe(false);
  });
});

describe("a new session", () => {
  test("forgets every edit; nothing still out from before, and nothing an editor opened before submits, touches it", async () => {
    const { s, edits, e } = store();
    // A save this session made, moving line 4 from 5 to 6
    edits.submit(e, "p", 4, { translation: "Earlier" }, 5, { kind: "save" });
    s.sent[0]!.answer(6);
    await settle();
    s.sent.length = 0;
    edits.submit(e, "p", 1, { translation: "A" }, 5, { kind: "save" });
    edits.submit(e, "p", 1, { translation: "B" }, 5, { kind: "save" });
    edits.submit(e, "p", 2, { translation: "Failing" }, 5, { kind: "save" });
    edits.reset();
    expect(edits.getEpoch()).not.toBe(e);
    expect(edits.getSnapshot().size).toBe(0);
    s.sent[0]!.answer(6);
    s.sent[1]!.fail(500);
    await settle();
    // B, queued behind A, never went; A's answer wrote nothing; the failure left nothing to retry
    expect(s.sent).toHaveLength(2);
    expect(s.saved).toEqual([4]);
    expect(edits.getSnapshot().size).toBe(0);
    // An editor left open from the old session closes: what it submits, or holds, is ignored
    edits.submit(e, "p", 3, { translation: "Old draft" }, 5, { kind: "save" });
    edits.hold(e, "p", 3, { translation: "Old draft" }, 5, "read-only");
    expect(s.sent).toHaveLength(2);
    expect(edits.getSnapshot().size).toBe(0);
    // What the old session's saves moved is forgotten too: a new editor's revision is its own
    edits.submit(edits.getEpoch(), "p", 4, { translation: "New" }, 5, { kind: "save" });
    expect(s.sent[2]!.body).toEqual({ translated_text: "New", rev: 5 });
  });
});

describe("how a line with edits is shown", () => {
  const edits = (typed: { source?: string; translation?: string }, rev: number | null = 9): LineEdits =>
    ({ pageId: "p", lineId: 1, typed, rev, busy: false, failed: null });

  test("its typed text in place of the server's at the revision it is written over, confirmed only while the text shown is the text confirmed", () => {
    const confirmed = line({ confirmed: true });
    expect(shownLine(confirmed, edits({ translation: "Oh" }))).toMatchObject({ translated_text: "Oh", source_text: "あ", confirmed: false, text_rev: 9 });
    expect(shownLine(confirmed, edits({ translation: "Ah" })).confirmed).toBe(true);
    expect(shownLine(confirmed, undefined)).toBe(confirmed);
    expect(shownLine(confirmed, edits({}, null))).toBe(confirmed);
  });

  test("lines without edits keep their objects", () => {
    const page = { id: "p", number: 1, name: null, width: 10, height: 10, status: "done", finalized: false, has_original: true, read_only: null, awaits_start_over: false, lines: [] };
    const lines: FlatLine[] = [{ key: "p:1", page, line: line() }, { key: "p:2", page, line: line({ id: 2 }) }];
    const shown = withEdits(lines, new Map([["p:1", edits({ translation: "Oh" })]]));
    expect(shown[0]!.line.translated_text).toBe("Oh");
    expect(shown[1]).toBe(lines[1]);
    expect(withEdits(lines, new Map())).toBe(lines);
  });
});
