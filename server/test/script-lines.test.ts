/**
 * The script view's walk through a chapter (client/studio/script/lines.ts): which line the keys go to, which
 * translation a line is offered, and how an answer from the server is folded back into the script.
 */
import { describe, expect, test } from "bun:test";
import type { ScriptLine, ScriptPage, StudioPageDetail } from "../client/api";
import {
  cropView, findLine, flattenScript, LineQueue, nextAwaiting, offeredTranslation, saveRequest, scriptProgress, settles, stepLine, stepPage, withLine,
  withSavedBlock, withUnsaved,
} from "../client/studio/script/lines";

const line = (id: number, ja: string | null, en: string | null, extra: Partial<ScriptLine> = {}): ScriptLine => ({
  id, x: 0, y: id * 10, w: 40, h: 30, include: true, source_text: ja, translated_text: en,
  needs_translate: false, source_edited: false, translation_edited: false, confirmed: false, ...extra,
});

const page = (id: string, number: number, lines: ScriptLine[], extra: Partial<ScriptPage> = {}): ScriptPage => ({
  id, number, name: null, width: 400, height: 600, status: "done", finalized: false, has_original: true, read_only: null, lines, ...extra,
});

/** Two pages: p1 has a confirmed line, an excluded one and an open one; p2 is read-only; p3 has two open lines. */
const script = {
  pages: [
    page("p1", 1, [line(1, "はい", "Yes", { confirmed: true }), line(2, "……", null, { include: false }), line(3, "いいえ", "No")]),
    page("p2", 2, [line(1, "待て", "Wait")], { read_only: "page is still being translated" }),
    page("p3", 3, [line(4, "はい", "Yeah"), line(2, "誰？", null)]),
  ],
};
const lines = flattenScript(script);
const keys = (indices: (number | null)[]) => indices.map((i) => (i === null ? null : lines[i]!.key));

describe("walking the lines", () => {
  test("the script reads as one list, page after page, keyed by page and block", () => {
    expect(lines.map((entry) => entry.key)).toEqual(["p1:1", "p1:2", "p1:3", "p2:1", "p3:4", "p3:2"]);
  });

  test("line by line passes over excluded lines only when asked, and stops at either end", () => {
    const skip = { skipExcluded: true };
    const all = { skipExcluded: false };
    expect(keys([stepLine(lines, 0, 1, skip), stepLine(lines, 0, 1, all)])).toEqual(["p1:3", "p1:2"]);
    expect(keys([stepLine(lines, 2, -1, skip), stepLine(lines, 5, 1, skip), stepLine(lines, 0, -1, skip)])).toEqual(["p1:1", "p3:2", "p1:1"]);
    expect(keys([stepLine(lines, -1, 1, skip)])).toEqual(["p1:1"]);
  });

  test("the next line to confirm skips confirmed, excluded and read-only lines, and goes round", () => {
    expect(keys([nextAwaiting(lines, -1), nextAwaiting(lines, 2), nextAwaiting(lines, 4), nextAwaiting(lines, 5)]))
      .toEqual(["p1:3", "p3:4", "p3:2", "p1:3"]);
    expect(keys([nextAwaiting(lines, 4, -1)])).toEqual(["p1:3"]);
    // Only the line just dealt with is left: there is nowhere to go
    const one = flattenScript({ pages: [page("p", 1, [line(1, "あ", "Ah"), line(2, "い", "Eh", { confirmed: true })])] });
    expect(nextAwaiting(one, 0)).toBeNull();
    expect(nextAwaiting([], -1)).toBeNull();
  });

  test("page by page lands on a page's first line, and stays put at either end", () => {
    const skip = { skipExcluded: true };
    expect(keys([stepPage(lines, 0, 1, skip), stepPage(lines, 3, 1, skip), stepPage(lines, 5, 1, skip)])).toEqual(["p2:1", "p3:4", "p3:2"]);
    expect(keys([stepPage(lines, 5, -1, skip), stepPage(lines, 3, -1, skip), stepPage(lines, 2, -1, skip)])).toEqual(["p2:1", "p1:1", "p1:3"]);
    // A page whose first line is excluded starts at the first one kept in
    const excludedFirst = flattenScript({ pages: [page("a", 1, [line(1, "x", "x")]), page("b", 2, [line(1, "……", null, { include: false }), line(2, "y", null)])] });
    expect(excludedFirst[stepPage(excludedFirst, 0, 1, skip)]!.key).toBe("b:2");
    expect(excludedFirst[stepPage(excludedFirst, 2, -1, skip)]!.key).toBe("a:1");
  });
});

describe("offering a translation", () => {
  const remembered = [{ key: "誰?", en: "Who?", confirmed: true, count: 2 }, { key: "いいえ", en: "Nope", confirmed: false, count: 1 }];

  test("takes a confirmed line of the chapter over the series, and says which page it is on", () => {
    expect(offeredTranslation(lines, 4, remembered)).toEqual({ en: "Yes", confirmed: true, page: 1 });
  });

  test("offers nothing the line already says", () => {
    const same = flattenScript({ pages: [page("p", 1, [line(1, "はい", "Yes", { confirmed: true }), line(2, "は い", "Yes")])] });
    expect(offeredTranslation(same, 1, [])).toBeNull();
    expect(offeredTranslation(lines, 0, remembered)).toEqual({ en: "Yeah", confirmed: false, page: 3 });
  });

  test("falls back to the series, matching the Japanese however it is spaced or written", () => {
    expect(offeredTranslation(lines, 5, remembered)).toEqual({ en: "Who?", confirmed: true, page: null });
    expect(offeredTranslation(lines, 2, remembered)).toEqual({ en: "Nope", confirmed: false, page: null });
    expect(offeredTranslation(lines, 1, remembered)).toBeNull();
  });

  test("among the chapter's own unconfirmed lines, an earlier one before a later one, then the nearest", () => {
    const chapter = flattenScript({ pages: [page("p", 1, [
      line(1, "よし", "Far before"), line(2, "よし", "Just before"), line(3, "よし", null), line(4, "よし", "Just after"),
    ])] });
    expect(offeredTranslation(chapter, 2, [])?.en).toBe("Just before");
    expect(offeredTranslation(chapter, 0, [])?.en).toBe("Just before");
    // Earlier wins even when a later one is nearer
    const apart = flattenScript({ pages: [page("p", 1, [line(1, "よし", "Before"), line(2, "別", "Else"), line(3, "よし", null), line(4, "よし", "After")])] });
    expect(offeredTranslation(apart, 2, [])?.en).toBe("Before");
  });
});

describe("folding answers back in", () => {
  test("a saved block updates its own line only, leaving the page's other lines as they are", () => {
    const block = { id: 3, kind: "text", x: 1, y: 2, w: 3, h: 4, include: true, source_text: "いいえ", translated_text: "No way", needs_translate: false, source_edited: false, translation_edited: true, confirmed: true } as unknown as StudioPageDetail["blocks"][number];
    // The other lines hold edits the answer knows nothing of
    const edited = withLine(script, "p1", 1, { translated_text: "Newer" });
    const next = withSavedBlock(edited, "p1", block);
    expect(next.pages[0]!.lines.map((l) => l.translated_text)).toEqual(["Newer", null, "No way"]);
    expect(next.pages[0]!.lines[2]).toEqual(line(3, "いいえ", "No way", { x: 1, y: 2, w: 3, h: 4, translation_edited: true, confirmed: true }));
    expect(next.pages[0]!.lines[0]).toBe(edited.pages[0]!.lines[0]);
    expect(next.pages[1]).toBe(script.pages[1]);
  });

  test("one line can be changed ahead of the answer", () => {
    const next = withLine(script, "p3", 2, { translated_text: "Who?", confirmed: true });
    expect(next.pages[2]!.lines[1]).toMatchObject({ translated_text: "Who?", confirmed: true });
    expect(next.pages[2]!.lines[0]).toBe(script.pages[2]!.lines[0]);
  });

  test("progress counts the lines there is something to do about", () => {
    expect(scriptProgress(lines)).toEqual({ open: 4, confirmed: 1, untranslated: 1 });
  });
});

describe("what saving a line sends", () => {
  const stored = line(7, "あ", "Ah");
  const typed = { source: "あ", translation: "Oh" };

  test("typed text goes whole with every request about the line, even a field that equals the server's", () => {
    expect(saveRequest(stored, typed, "save")).toEqual({ source_text: "あ", translated_text: "Oh" });
    expect(saveRequest(stored, typed, "confirm")).toEqual({ source_text: "あ", translated_text: "Oh", confirmed: true });
    // Taking a confirmation back doesn't leave the typed text behind
    expect(saveRequest({ ...stored, confirmed: true }, typed, "unconfirm")).toEqual({ source_text: "あ", translated_text: "Oh", confirmed: false });
    expect(saveRequest(stored, typed, "unconfirm")).toEqual({ source_text: "あ", translated_text: "Oh", confirmed: false });
  });

  test("without typed text: a confirmation names the server's texts it approves; nothing else is sent for nothing", () => {
    expect(saveRequest(stored, undefined, "confirm")).toEqual({ confirmed: true, expected_source_text: "あ", expected_translated_text: "Ah" });
    expect(saveRequest(line(7, "あ", null), undefined, "confirm")?.expected_translated_text).toBe("");
    expect(saveRequest({ ...stored, confirmed: true }, undefined, "confirm")).toBeNull();
    expect(saveRequest({ ...stored, confirmed: true }, undefined, "unconfirm")).toEqual({ confirmed: false });
    expect(saveRequest(stored, undefined, "unconfirm")).toBeNull();
    expect(saveRequest(stored, undefined, "save")).toBeNull();
  });

  test("a save settles the typed text only when it carried exactly what is typed now", () => {
    expect(settles(typed, { source_text: "あ", translated_text: "Oh" })).toBe(true);
    expect(settles({ source: "あ", translation: "Oh!" }, { source_text: "あ", translated_text: "Oh" })).toBe(false);
    expect(settles(typed, { confirmed: false })).toBe(false);
    expect(settles(undefined, { source_text: "あ", translated_text: "Oh" })).toBe(false);
  });

  test("the lines show typed text in place of the server's, and leave the others as they were", () => {
    const shown = withUnsaved(lines, new Map([["p3:2", { source: "誰？", translation: "Who?" }]]));
    expect(shown[5]!.line).toMatchObject({ source_text: "誰？", translated_text: "Who?" });
    expect(shown[4]).toBe(lines[4]);
    expect(withUnsaved(lines, new Map())).toBe(lines);
    expect(findLine(script, "p3", 2)?.translated_text).toBeNull();
    expect(findLine(script, "p3", 99)).toBeUndefined();
  });
});

describe("one save in flight per line", () => {
  /** A task that records when it starts and finishes, and ends when told to (failing if asked). */
  function task(log: string[], name: string) {
    let finish!: () => void;
    let fail!: () => void;
    const ended = new Promise<void>((resolve, reject) => { finish = resolve; fail = () => reject(new Error(name)); });
    return { run: async () => { log.push(`${name} start`); await ended; log.push(`${name} end`); }, finish, fail };
  }

  test("a line's next save starts only once the one before has settled, failed or not; other lines don't wait", async () => {
    const queue = new LineQueue();
    const log: string[] = [];
    const old = task(log, "old"), next = task(log, "new"), other = task(log, "other");
    const done = [queue.run("a", old.run), queue.run("a", next.run), queue.run("b", other.run)];
    await Bun.sleep(0);
    expect(log).toEqual(["old start", "other start"]);
    expect(queue.busy("a")).toBe(true);
    next.finish();
    other.finish();
    await Bun.sleep(0);
    expect(log).toEqual(["old start", "other start", "other end"]);
    old.fail();
    await Promise.all(done);
    expect(log).toEqual(["old start", "other start", "other end", "new start", "new end"]);
    expect([queue.busy("a"), queue.busy("b")]).toEqual([false, false]);
  });
});

test("a line's picture keeps its proportions within the limits, never enlarged past twice", () => {
  expect(cropView({ x: 100, y: 50, w: 200, h: 100 }, { width: 1000, height: 1500 }, 160, 120))
    .toEqual({ width: 160, height: 80, imageWidth: 800, imageHeight: 1200, left: -80, top: -40 });
  expect(cropView({ x: 10, y: 10, w: 20, h: 20 }, { width: 100, height: 100 }, 160, 120))
    .toEqual({ width: 40, height: 40, imageWidth: 200, imageHeight: 200, left: -20, top: -20 });
});
