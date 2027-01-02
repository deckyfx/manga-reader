/**
 * The Studio's block list and block window, in the parts worked out apart from React: text typed and not saved yet
 * (client/studio/editor/text-drafts.ts), what the rows say and how Previous / Next walk (block-list.ts), and where the
 * window goes beside a bubble (canvas/panel-pin.ts).
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { getTypesetter } from "@/services/typeset-service";
import type { CheckIssue, StudioBlock, StudioPageDetail } from "../client/api";
import { buildLettering } from "../client/studio/text/typesetter";
import {
  conflictDraft,
  dropDraft,
  rebaseDraft,
  settleDraft,
  shownPage,
  newOpening,
  typeDraft,
  useTextDrafts,
  withDrafts,
  type Drafts,
} from "../client/studio/editor/text-drafts";
import {
  adjacentBlock,
  blockOrder,
  glossaryUnusedNote,
  readWindowTab,
  rowChips,
  rowMarkers,
  saveWindowTab,
  WINDOW_TAB_KEY,
  windowStep,
} from "../client/studio/editor/block-list";
import { windowSpot } from "../client/studio/canvas/panel-pin";

const block = (id: number, fields: Partial<StudioBlock> = {}): StudioBlock => ({
  id, kind: "text", x: 20, y: 20 + id * 120, w: 200, h: 100, include: true, shape: null, area: null, style: null, style_id: null,
  source_text: "こんにちは", translated_text: "Hello", source_edited: false, translation_edited: false, confirmed: false,
  needs_translate: false, text_rev: 3, ...fields,
}) as Partial<StudioBlock> as StudioBlock;

const page = (blocks: StudioBlock[]): StudioPageDetail =>
  ({ page: { width: 400, height: 800 }, blocks, styles: [] }) as unknown as StudioPageDetail;

const none: Drafts = new Map();

describe("text typed in the window", () => {
  test("is laid over the block wherever it is shown, and nothing is copied when nothing is typed", () => {
    const blocks = [block(1), block(2)];
    expect(withDrafts(blocks, none)).toBe(blocks);
    const typed = typeDraft(none, blocks[0]!, "translated_text", "Hi there");
    const shown = withDrafts(blocks, typed);
    expect(shown.map((b) => b.translated_text)).toEqual(["Hi there", "Hello"]);
    // The Japanese nobody touched is the block's own, and the other block is the very same object
    expect(shown[0]!.source_text).toBe("こんにちは");
    expect(shown[1]).toBe(blocks[1]!);
    const detail = page(blocks);
    expect(shownPage(detail, none)).toBe(detail);
  });

  test("redraws the page's lettering before it is saved: the canvas's plan is built from the page as shown", async () => {
    const typesetter = await getTypesetter();
    const detail = page([block(1)]);
    const saved = buildLettering(detail, typesetter).items[0]!.paths!.d;
    const drafts = typeDraft(none, detail.blocks[0]!, "translated_text", "Something much longer to letter");
    const typed = buildLettering(shownPage(detail, drafts)!, typesetter).items[0]!.paths!.d;
    expect(typed).not.toBe(saved);
    // …and it is the lettering the text will have once saved
    const stored = page([block(1, { translated_text: "Something much longer to letter" })]);
    expect(typed).toBe(buildLettering(stored, typesetter).items[0]!.paths!.d);
  });

  test("is written over the revision the block had when the typing began, and keeps it while more is typed", () => {
    const one = typeDraft(none, block(1, { text_rev: 3 }), "translated_text", "H");
    // The page has moved on meanwhile (a poll brought revision 4): the draft still says what it was written over
    const two = typeDraft(one, block(1, { text_rev: 4 }), "translated_text", "Hi");
    expect(two.get(1)).toEqual({ translated_text: "Hi", rev: 3 });
  });

  test("a saved edit is the page's from then on: the draft goes, and a refetch shows the saved text", () => {
    const typed = typeDraft(none, block(1), "translated_text", "Hi");
    const answered = block(1, { translated_text: "Hi", text_rev: 4 });
    const settled = settleDraft(typed, answered);
    expect(settled.size).toBe(0);
    expect(withDrafts([answered], settled)[0]!.translated_text).toBe("Hi");
  });

  test("what was typed while a save was on its way stays, written over the revision that save made", () => {
    let drafts = typeDraft(none, block(1), "translated_text", "Hi");
    // Sent "Hi"; "Hi!" typed before the answer
    drafts = typeDraft(drafts, block(1), "translated_text", "Hi!");
    drafts = settleDraft(drafts, block(1, { translated_text: "Hi", text_rev: 4 }));
    expect(drafts.get(1)).toEqual({ translated_text: "Hi!", rev: 4 });
    // Typed back to what an earlier save is still sending: kept until that save's answer says it is the page's
    const back = typeDraft(typeDraft(none, block(1), "translated_text", "Hey"), block(1), "translated_text", "Hello");
    expect(back.get(1)?.translated_text).toBe("Hello");
  });

  test("a run changing the bubble while the window is open shows in it; what was typed over it stays, to be saved or let go", () => {
    const ran = block(1, { source_text: "さようなら", translated_text: "Goodbye", text_rev: 5 });
    expect(withDrafts([ran], none)[0]!.translated_text).toBe("Goodbye");
    const typed = typeDraft(none, block(1, { text_rev: 3 }), "translated_text", "Mine");
    const shown = withDrafts([ran], typed)[0]!;
    // The Japanese the run read shows; the English typed over the old one is still the person's
    expect([shown.source_text, shown.translated_text]).toEqual(["さようなら", "Mine"]);
  });

  test("a stale save is refused with the choice: save mine over the new revision, or take the page's", () => {
    const typed = typeDraft(none, block(1, { text_rev: 3 }), "translated_text", "Mine");
    const refused = conflictDraft(typed, 1);
    expect(refused.get(1)).toEqual({ translated_text: "Mine", rev: 3, conflict: true });
    // Save mine: written over revision 5, the one the page shows now, and no longer waiting for a choice
    expect(rebaseDraft(refused, 1, 5).get(1)).toEqual({ translated_text: "Mine", rev: 5 });
    // Take the page's: the draft goes, and the block shows what the page has
    const taken = dropDraft(refused, 1);
    expect(taken.size).toBe(0);
    expect(withDrafts([block(1, { translated_text: "Goodbye", text_rev: 5 })], taken)[0]!.translated_text).toBe("Goodbye");
    // A refusal for a block with nothing typed over it changes nothing
    expect(conflictDraft(none, 1)).toBe(none);
  });

  test("the store keeps one opening's drafts: a save landing after another page opened changes nothing there", () => {
    const store = useTextDrafts.getState();
    const first = newOpening();
    store.open("a", first);
    store.type(first, block(1), "translated_text", "Hi");
    expect(useTextDrafts.getState().drafts.get(1)?.translated_text).toBe("Hi");
    store.open("b", newOpening());
    store.settle(first, block(1, { translated_text: "Hi", text_rev: 4 }));
    store.type(first, block(2), "translated_text", "late");
    expect(useTextDrafts.getState().drafts.size).toBe(0);
  });

  test("…nor after the same page was left and opened again: the first visit's answer doesn't take the second's draft", () => {
    const store = useTextDrafts.getState();
    const first = newOpening();
    store.open("a", first);
    store.type(first, block(1), "translated_text", "Hi");
    const second = newOpening();
    store.open("a", second);
    store.type(second, block(1), "translated_text", "Hi");
    // The first visit's save answers now, with the very text typed again in the second
    store.settle(first, block(1, { translated_text: "Hi", text_rev: 4 }));
    store.drop(first, 1);
    store.conflict(first, 1);
    expect(useTextDrafts.getState().drafts.get(1)).toEqual({ translated_text: "Hi", rev: 3 });
  });
});

describe("the block rows", () => {
  const issue = (blockId: number | null, dismissed = false) => ({ block_id: blockId, dismissed }) as Pick<CheckIssue, "block_id" | "dismissed">;

  test("mark what is unsaved, checks open on the block, a translation due, left out, by hand and confirmed", () => {
    const marked = block(1, { needs_translate: true, include: false, source_edited: true, translation_edited: true, confirmed: true });
    expect(rowMarkers(marked, { draft: { }, checks: [issue(1), issue(1), issue(1, true), issue(2), issue(null)] })).toEqual([
      { kind: "unsaved" },
      { kind: "checks", count: 2 },
      { kind: "translate" },
      { kind: "excluded" },
      { kind: "by-hand", fields: "both" },
      { kind: "confirmed" },
    ]);
    expect(rowMarkers(block(1, { translation_edited: true }), { draft: undefined, checks: [] })).toEqual([{ kind: "by-hand", fields: "translation" }]);
    expect(rowMarkers(block(1), { draft: { conflict: true }, checks: [] })).toEqual([{ kind: "conflict" }]);
    expect(rowMarkers(block(1), { draft: undefined, checks: [] })).toEqual([]);
  });

  test("a sound effect is never read or translated: only its cleaning, checks and what is typed mark it", () => {
    const sfx = block(4, { kind: "sfx", include: false, needs_translate: true, source_edited: true, confirmed: true });
    expect(rowMarkers(sfx, { draft: undefined, checks: [issue(4)] })).toEqual([{ kind: "checks", count: 1 }, { kind: "excluded" }]);
  });

  test("chips name the block's style, whether it sets its own look, and an orientation chosen (its own or its style's)", () => {
    const styles = [{ id: 7, name: "Shout", style: { orientation: "stacked" as const } }];
    expect(rowChips(block(1), styles)).toEqual({ style: null, custom: false, orientation: null });
    expect(rowChips(block(1, { style_id: 7 }), styles)).toEqual({ style: "Shout", custom: false, orientation: "stacked" });
    expect(rowChips(block(1, { style_id: 7, style: { orientation: "sideways" } }), styles)).toEqual({ style: "Shout", custom: true, orientation: "sideways" });
    // Auto is the default, and no chip; a text box moved isn't a look of its own
    expect(rowChips(block(1, { style: { orientation: "auto", offset: { x: 3, y: 0 } } }), styles)).toEqual({ style: null, custom: true, orientation: null });
    expect(rowChips(block(1, { style: { offset: { x: 3, y: 0 } } }), styles).custom).toBe(false);
  });
});

describe("Previous and Next", () => {
  const blocks = [block(5, { kind: "sfx" }), block(2), block(9), block(3, { kind: "sfx" })];

  test("walk the list's order, text blocks then sound effects, and stop at either end", () => {
    const order = blockOrder(blocks);
    expect(order).toEqual([2, 9, 5, 3]);
    expect(adjacentBlock(order, 9, 1)).toBe(5);
    expect(adjacentBlock(order, 9, -1)).toBe(2);
    expect(adjacentBlock(order, 2, -1)).toBeNull();
    expect(adjacentBlock(order, 3, 1)).toBeNull();
    // A block no longer listed starts from an end; with none there is nowhere to go
    expect(adjacentBlock(order, 42, 1)).toBe(2);
    expect(adjacentBlock(order, null, -1)).toBe(3);
    expect(adjacentBlock([], 1, 1)).toBeNull();
  });

  test("are Alt+↑ and Alt+↓ alone, clear of the editor's other arrow keys", () => {
    const press = (key: string, mods: Partial<Record<"altKey" | "ctrlKey" | "metaKey" | "shiftKey", boolean>> = {}) =>
      windowStep({ key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...mods });
    expect(press("ArrowUp", { altKey: true })).toBe(-1);
    expect(press("ArrowDown", { altKey: true })).toBe(1);
    expect(press("ArrowDown")).toBeNull();
    expect(press("ArrowLeft", { altKey: true })).toBeNull();
    expect(press("ArrowDown", { altKey: true, ctrlKey: true })).toBeNull();
    expect(press("ArrowDown", { altKey: true, metaKey: true })).toBeNull();
    expect(press("ArrowDown", { altKey: true, shiftKey: true })).toBeNull();
  });
});

describe("the window", () => {
  const storage = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  beforeEach(() => {
    storage.clear();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) },
    });
  });
  afterAll(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  test("opens on the tab last used, Text at first or when what was kept is no tab", () => {
    expect(readWindowTab()).toBe("text");
    saveWindowTab("checks");
    expect(readWindowTab()).toBe("checks");
    storage.set(WINDOW_TAB_KEY, "preview");
    expect(readWindowTab()).toBe("text");
  });

  test("goes beside the bubble on the side with more room, level with it, inside the canvas area", () => {
    const area = { width: 1200, height: 800 };
    const size = { width: 440, height: 400 };
    // More room to the right
    expect(windowSpot({ left: 100, right: 300, top: 300, bottom: 400 }, area, size)).toEqual({ left: 312, top: 150 });
    // More room to the left
    expect(windowSpot({ left: 800, right: 1000, top: 300, bottom: 400 }, area, size)).toEqual({ left: 348, top: 150 });
    // Near the top and bottom, kept inside
    expect(windowSpot({ left: 100, right: 300, top: 0, bottom: 40 }, area, size).top).toBe(8);
    expect(windowSpot({ left: 100, right: 300, top: 760, bottom: 800 }, area, size).top).toBe(800 - 400 - 8);
    // No room beside it in a narrow area: the window stays in reach, over the bubble
    expect(windowSpot({ left: 100, right: 300, top: 300, bottom: 400 }, { width: 460, height: 800 }, size).left).toBe(460 - 440 - 8);
  });

  test("says beside Add to glossary when the translator in use reads no glossary", () => {
    expect(glossaryUnusedNote("llm")).toBeNull();
    expect(glossaryUnusedNote(undefined)).toBeNull();
    expect(glossaryUnusedNote("deepl")).toBe("Your translator is DeepL: the glossary isn't used until the language model is chosen.");
    expect(glossaryUnusedNote("sugoi")).toContain("Sugoi");
    expect(glossaryUnusedNote("local")).toContain("the built-in model");
  });
});
