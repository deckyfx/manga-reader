/**
 * The script's edits store (client/studio/script/edit-store.ts): one request out per line and the latest action after
 * it, kept across views; what a request carries (only the fields changed, each with its base; a confirmation bound to
 * the text it saw); what failures, holds and a new session leave behind; and how a line with edits is shown.
 */
import { describe, expect, test } from "bun:test";
import type { ScriptLine } from "../client/api";
import { requestFor, ScriptEdits, shownLine, withEdits, type Transport } from "../client/studio/script/edit-store";
import type { BlockSave, FlatLine } from "../client/studio/script/lines";

interface Block {
  id: number;
}

/** A server stand-in: every request waits until the test answers it. */
function server() {
  const sent: { lineId: number; body: BlockSave; answer: (ok: boolean, status?: number) => void }[] = [];
  const saved: number[] = [];
  const conflicts: string[] = [];
  const transport: Transport<Block> = {
    send: (_pageId, lineId, body) => new Promise<Block>((resolve, reject) => {
      sent.push({
        lineId, body,
        answer: (ok, status = 500) => (ok ? resolve({ id: lineId }) : reject(Object.assign(new Error(`failed ${status}`), { status }))),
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

const line = (extra: Partial<ScriptLine> = {}): ScriptLine => ({
  id: 1, x: 0, y: 0, w: 10, h: 10, include: true, source_text: "あ", translated_text: "Ah",
  needs_translate: false, source_edited: false, translation_edited: false, confirmed: false, ...extra,
});

const NO_BASE = {};
const AH = { source: "あ", translation: "Ah" };

describe("one request out per line", () => {
  test("the latest action waits for the one out, across a view that went away and one that came back", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    const first = edits.subscribe(() => {});
    edits.submit("p", 1, { translation: "A" }, AH, { kind: "save" });
    edits.submit("p", 1, { translation: "B" }, AH, { kind: "save" });
    first(); // the view goes away (the canvas is opened)…
    let seen = 0;
    edits.subscribe(() => seen++); // …and a new one comes back
    edits.submit("p", 1, { translation: "C" }, AH, { kind: "save" });
    // Only A is out; B was replaced by C while waiting, and another line doesn't wait
    edits.submit("p", 2, { translation: "Other" }, AH, { kind: "save" });
    expect(s.sent.map((r) => [r.lineId, r.body.translated_text])).toEqual([[1, "A"], [2, "Other"]]);
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ busy: true, typed: { translation: "C" } });

    s.sent[0]!.answer(true);
    await settle();
    // C replaces what A saved, so that is its base now
    expect(s.sent[2]!.body).toEqual({ translated_text: "C", base_translated_text: "A" });
    s.sent[2]!.answer(true);
    s.sent[1]!.answer(true);
    await settle();
    expect(edits.getSnapshot().size).toBe(0);
    expect(s.saved).toEqual([1, 1, 2]);
    expect(seen).toBeGreaterThan(0);
  });
});

describe("what a request carries", () => {
  test("only the fields the reviewer changed, each with what it held when they started typing", () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "Oh" }, AH, { kind: "save" });
    expect(s.sent[0]!.body).toEqual({ translated_text: "Oh", base_translated_text: "Ah" });
  });

  test("a field typed again keeps the base it was first typed over", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "Oh" }, AH, { kind: "save" });
    s.sent[0]!.answer(false, 500);
    await settle();
    // Reopened while the failed text was shown: the server still holds "Ah", which is what the text replaces
    edits.submit("p", 1, { translation: "Oh!" }, { source: "あ", translation: "Oh" }, { kind: "save" });
    expect(s.sent[1]!.body).toEqual({ translated_text: "Oh!", base_translated_text: "Ah" });
  });

  test("a confirmation names the text the reviewer saw; text typed before it goes out makes it a plain save", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "A" }, AH, { kind: "save" });
    edits.submit("p", 1, {}, NO_BASE, { kind: "confirm", seen: { source: "あ", translation: "A" } });
    edits.submit("p", 1, { translation: "B" }, AH, { kind: "save" });
    s.sent[0]!.answer(true);
    await settle();
    // B was never confirmed: it is saved, and the line awaits confirmation again
    expect(s.sent[1]!.body).toEqual({ translated_text: "B", base_translated_text: "A" });

    const t = server();
    const other = new ScriptEdits<Block>(t.transport);
    other.submit("p", 1, { translation: "A" }, AH, { kind: "save" });
    other.submit("p", 1, {}, NO_BASE, { kind: "confirm", seen: { source: "あ", translation: "A" } });
    t.sent[0]!.answer(true);
    await settle();
    expect(t.sent[1]!.body).toEqual({ confirmed: true, expected_source_text: "あ", expected_translated_text: "A" });
  });

  test("the requests an action makes from what is typed", () => {
    const seen = { source: "あ", translation: "Oh" };
    expect(requestFor({ translation: "Oh" }, AH, { kind: "confirm", seen }))
      .toEqual({ translated_text: "Oh", base_translated_text: "Ah", confirmed: true, expected_source_text: "あ", expected_translated_text: "Oh" });
    expect(requestFor({ translation: "Oh!" }, AH, { kind: "confirm", seen })).toEqual({ translated_text: "Oh!", base_translated_text: "Ah" });
    expect(requestFor({}, NO_BASE, { kind: "unconfirm" })).toEqual({ confirmed: false });
    expect(requestFor({ source: "お" }, AH, { kind: "unconfirm" })).toEqual({ source_text: "お", base_source_text: "あ", confirmed: false });
    expect(requestFor({}, NO_BASE, { kind: "save" })).toBeNull();
  });
});

describe("failures and holds", () => {
  test("keep the action that failed for Retry, the confirmation included", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    const seen = { source: "あ", translation: "Ah" };
    edits.submit("p", 1, {}, NO_BASE, { kind: "confirm", seen });
    s.sent[0]!.answer(false, 500);
    await settle();
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ busy: false, failed: { action: { kind: "confirm", seen }, message: "failed 500", conflict: false } });
    edits.retry("p", 1);
    expect(s.sent[1]!.body).toEqual({ confirmed: true, expected_source_text: "あ", expected_translated_text: "Ah" });
  });

  test("after a 409 the typed text is kept, a waiting confirmation dropped, and saving it again is over the text now shown", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "Oh" }, AH, { kind: "save" });
    // Ctrl+Enter again while that is out: a confirmation of the text as it was shown
    edits.submit("p", 1, {}, NO_BASE, { kind: "confirm", seen: { source: "あ", translation: "Oh" } });
    s.sent[0]!.answer(false, 409);
    await settle();
    expect(s.conflicts).toEqual(["failed 409"]);
    expect(s.sent).toHaveLength(1);
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ busy: false, typed: { translation: "Oh" }, failed: { action: { kind: "save" }, conflict: true } });
    // Retry without the line's new text keeps the old base, and is refused again; with it, saves over that
    edits.retry("p", 1, { source: "あ", translation: "Canvas" });
    expect(s.sent[1]!.body).toEqual({ translated_text: "Oh", base_translated_text: "Canvas" });
  });

  test("a 409 with nothing typed leaves nothing to retry", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, {}, NO_BASE, { kind: "confirm", seen: AH });
    s.sent[0]!.answer(false, 409);
    await settle();
    expect(edits.getSnapshot().has("p:1")).toBe(false);
  });

  test("a hold stops what was waiting, and outlives the answer to what was already out", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "A" }, AH, { kind: "save" });
    edits.submit("p", 1, { translation: "B" }, AH, { kind: "save" });
    // The page turned read-only; the reviewer closes the line with C
    edits.hold("p", 1, { translation: "C" }, AH, "page is still being translated");
    s.sent[0]!.answer(true);
    await settle();
    expect(s.sent).toHaveLength(1);
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ typed: { translation: "C" }, failed: { message: "page is still being translated" } });
    edits.discard("p", 1);
    expect(edits.getSnapshot().has("p:1")).toBe(false);
  });
});

describe("a new session", () => {
  test("forgets every edit, and nothing still out from before touches the store or the caches", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "A" }, AH, { kind: "save" });
    edits.submit("p", 1, { translation: "B" }, AH, { kind: "save" });
    edits.submit("p", 2, { translation: "Failing" }, AH, { kind: "save" });
    edits.reset();
    expect(edits.getSnapshot().size).toBe(0);
    s.sent[0]!.answer(true);
    s.sent[1]!.answer(false, 500);
    await settle();
    // B, queued behind A, never went; A's answer wrote nothing; the failure left nothing to retry
    expect(s.sent).toHaveLength(2);
    expect(s.saved).toEqual([]);
    expect(edits.getSnapshot().size).toBe(0);
    edits.retry("p", 2);
    expect(s.sent).toHaveLength(2);
  });
});

describe("how a line with edits is shown", () => {
  const edits = (typed: { source?: string; translation?: string }) => ({ pageId: "p", lineId: 1, typed, busy: false, failed: null });

  test("its typed text in place of the server's, confirmed only while the text shown is the text confirmed", () => {
    const confirmed = line({ confirmed: true });
    expect(shownLine(confirmed, edits({ translation: "Oh" }))).toMatchObject({ translated_text: "Oh", source_text: "あ", confirmed: false });
    expect(shownLine(confirmed, edits({ translation: "Ah" })).confirmed).toBe(true);
    expect(shownLine(confirmed, undefined)).toBe(confirmed);
    expect(shownLine(confirmed, edits({}))).toBe(confirmed);
  });

  test("lines without edits keep their objects", () => {
    const page = { id: "p", number: 1, name: null, width: 10, height: 10, status: "done", finalized: false, has_original: true, read_only: null, lines: [] };
    const lines: FlatLine[] = [{ key: "p:1", page, line: line() }, { key: "p:2", page, line: line({ id: 2 }) }];
    const shown = withEdits(lines, new Map([["p:1", edits({ translation: "Oh" })]]));
    expect(shown[0]!.line.translated_text).toBe("Oh");
    expect(shown[1]).toBe(lines[1]);
    expect(withEdits(lines, new Map())).toBe(lines);
  });
});

describe("a line reopened while its own save was out", () => {
  test("typing over it starts from the text that save left, not the text it replaced", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "A" }, AH, { kind: "save" });
    // Reopened before A landed: the view's server text is still "Ah"
    s.sent[0]!.answer(true);
    await settle();
    edits.submit("p", 1, { translation: "B" }, AH, { kind: "save" });
    expect(s.sent[1]!.body).toEqual({ translated_text: "B", base_translated_text: "A" });
  });

  test("a base other than the one its save replaced stands, so somebody else's edit still conflicts", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "A" }, AH, { kind: "save" });
    s.sent[0]!.answer(true);
    await settle();
    edits.submit("p", 1, { translation: "B" }, { source: "あ", translation: "Theirs" }, { kind: "save" });
    expect(s.sent[1]!.body).toEqual({ translated_text: "B", base_translated_text: "Theirs" });
  });

  test("a new session forgets it", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "A" }, AH, { kind: "save" });
    s.sent[0]!.answer(true);
    await settle();
    edits.reset();
    edits.submit("p", 1, { translation: "B" }, AH, { kind: "save" });
    expect(s.sent[1]!.body).toEqual({ translated_text: "B", base_translated_text: "Ah" });
  });
});
