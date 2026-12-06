/**
 * The script's edits store (client/studio/script/edit-store.ts): one request out per line and the latest action after
 * it, kept across views; what a request carries (only the fields changed; a confirmation bound to the text it saw);
 * what failures leave for Retry; and how a line with edits is shown.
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

describe("one request out per line", () => {
  test("the latest action waits for the one out, across a view that went away and one that came back", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    const first = edits.subscribe(() => {});
    edits.submit("p", 1, { translation: "A" }, { kind: "save" });
    edits.submit("p", 1, { translation: "B" }, { kind: "save" });
    first(); // the view goes away (the canvas is opened)…
    let seen = 0;
    edits.subscribe(() => seen++); // …and a new one comes back
    edits.submit("p", 1, { translation: "C" }, { kind: "save" });
    // Only A is out; B was replaced by C while waiting, and another line doesn't wait
    edits.submit("p", 2, { translation: "Other" }, { kind: "save" });
    expect(s.sent.map((r) => [r.lineId, r.body.translated_text])).toEqual([[1, "A"], [2, "Other"]]);
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ busy: true, typed: { translation: "C" } });

    s.sent[0]!.answer(true);
    await settle();
    expect(s.sent.map((r) => r.body.translated_text)).toEqual(["A", "Other", "C"]);
    s.sent[2]!.answer(true);
    s.sent[1]!.answer(true);
    await settle();
    expect(edits.getSnapshot().size).toBe(0);
    expect(s.saved).toEqual([1, 1, 2]);
    expect(seen).toBeGreaterThan(0);
  });
});

describe("what a request carries", () => {
  test("only the fields the reviewer changed: an untouched Japanese isn't sent", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "Oh" }, { kind: "save" });
    expect(s.sent[0]!.body).toEqual({ translated_text: "Oh" });
  });

  test("a confirmation names the text the reviewer saw; text typed before it goes out makes it a plain save", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "A" }, { kind: "save" });
    edits.submit("p", 1, {}, { kind: "confirm", seen: { source: "あ", translation: "A" } });
    edits.submit("p", 1, { translation: "B" }, { kind: "save" });
    s.sent[0]!.answer(true);
    await settle();
    // B was never confirmed: it is saved, and the line awaits confirmation again
    expect(s.sent[1]!.body).toEqual({ translated_text: "B" });

    const t = server();
    const other = new ScriptEdits<Block>(t.transport);
    other.submit("p", 1, { translation: "A" }, { kind: "save" });
    other.submit("p", 1, {}, { kind: "confirm", seen: { source: "あ", translation: "A" } });
    t.sent[0]!.answer(true);
    await settle();
    expect(t.sent[1]!.body).toEqual({ confirmed: true, expected_source_text: "あ", expected_translated_text: "A" });
  });

  test("the requests an action makes from what is typed", () => {
    const seen = { source: "あ", translation: "Oh" };
    expect(requestFor({ translation: "Oh" }, { kind: "confirm", seen })).toEqual({ translated_text: "Oh", confirmed: true, expected_source_text: "あ", expected_translated_text: "Oh" });
    expect(requestFor({ translation: "Oh!" }, { kind: "confirm", seen })).toEqual({ translated_text: "Oh!" });
    expect(requestFor({}, { kind: "unconfirm" })).toEqual({ confirmed: false });
    expect(requestFor({ source: "お" }, { kind: "unconfirm" })).toEqual({ source_text: "お", confirmed: false });
    expect(requestFor({}, { kind: "save" })).toBeNull();
  });
});

describe("failures", () => {
  test("keep the action that failed for Retry, the confirmation included", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    const seen = { source: "あ", translation: "Ah" };
    edits.submit("p", 1, {}, { kind: "confirm", seen });
    s.sent[0]!.answer(false, 500);
    await settle();
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ busy: false, failed: { action: { kind: "confirm", seen }, message: "failed 500" } });
    edits.retry("p", 1);
    expect(s.sent[1]!.body).toEqual({ confirmed: true, expected_source_text: "あ", expected_translated_text: "Ah" });
  });

  test("after a 409 the typed text is kept, to be saved and confirmed again, never confirmed blind", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, { translation: "Oh" }, { kind: "confirm", seen: { source: "あ", translation: "Oh" } });
    s.sent[0]!.answer(false, 409);
    await settle();
    expect(s.conflicts).toEqual(["failed 409"]);
    expect(edits.getSnapshot().get("p:1")).toMatchObject({ typed: { translation: "Oh" }, failed: { action: { kind: "save" } } });
    edits.retry("p", 1);
    expect(s.sent[1]!.body).toEqual({ translated_text: "Oh" });
  });

  test("a 409 with nothing typed leaves nothing to retry; text held for a read-only page waits, and Discard drops it", async () => {
    const s = server();
    const edits = new ScriptEdits<Block>(s.transport);
    edits.submit("p", 1, {}, { kind: "confirm", seen: { source: "あ", translation: "Ah" } });
    s.sent[0]!.answer(false, 409);
    await settle();
    expect(edits.getSnapshot().has("p:1")).toBe(false);

    edits.hold("p", 2, { translation: "Kept" }, "page is still being translated");
    expect(s.sent).toHaveLength(1);
    expect(edits.getSnapshot().get("p:2")).toMatchObject({ typed: { translation: "Kept" }, failed: { message: "page is still being translated" } });
    edits.discard("p", 2);
    expect(edits.getSnapshot().has("p:2")).toBe(false);
  });
});

describe("how a line with edits is shown", () => {
  const edits = (typed: { source?: string; translation?: string }) => ({ typed, busy: false, failed: null });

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
