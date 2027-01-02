/**
 * Saving the block window's text (client/studio/editor/text-save.ts): a save keeps its own text and page when the
 * editor moves on, a block's saves name the revision the one before made, and page actions wait on `settleAll`, which
 * saves again what a failure left and refuses while a refused draft waits for the person's choice.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { ApiError, type BlockPatch, type StudioPageDetail } from "../client/api";
import { keepRefusedAway, newOpening, useTextDrafts, type DraftedBlock } from "../client/studio/editor/text-drafts";
import { TextSaver, UnsavedTextError } from "../client/studio/editor/text-save";

const block = (id: number, fields: Partial<DraftedBlock> = {}): DraftedBlock => ({
  id, source_text: "こんにちは", translated_text: "Hello", text_rev: 3, ...fields,
});

/**
 * Each test's pages are its own: text refused on a page stays with it in this tab (the drafts module keeps it), so a
 * page named "p1" in one test must not be another test's "p1".
 */
let testNo = 0;
beforeEach(() => { testNo += 1; });
const scoped = (pageId: string): string => `${pageId}#${testNo}`;

/** A server stand-in for one page: saves are answered when the test says, or at once with `auto`. */
function server(pageId: string, blocks: DraftedBlock[] = [block(1)]) {
  const stored = new Map(blocks.map((b) => [b.id, { ...b }]));
  const calls: { pageId: string; blockId: number; patch: BlockPatch }[] = [];
  const held: { answer: () => void; fail: (err: unknown) => void }[] = [];
  let auto = true;
  let failNext: unknown = null;
  const save = (blockId: number, patch: BlockPatch): Promise<StudioPageDetail> => {
    calls.push({ pageId, blockId, patch });
    const apply = (): StudioPageDetail => {
      const current = stored.get(blockId)!;
      if (patch.rev !== undefined && patch.rev !== current.text_rev) throw new ApiError("the block changed", 409);
      const next = { ...current, ...(patch.source_text !== undefined ? { source_text: patch.source_text } : {}),
        ...(patch.translated_text !== undefined ? { translated_text: patch.translated_text } : {}), text_rev: current.text_rev + 1 };
      stored.set(blockId, next);
      return { blocks: [...stored.values()] } as unknown as StudioPageDetail;
    };
    if (failNext !== null) {
      const err = failNext;
      failNext = null;
      return Promise.reject(err);
    }
    if (auto) return Promise.resolve().then(apply);
    return new Promise((resolve, reject) => held.push({ answer: () => { try { resolve(apply()); } catch (err) { reject(err); } }, fail: reject }));
  };
  return {
    stored, calls, held, save,
    hold: () => { auto = false; },
    failOnce: (err: unknown) => { failNext = err; },
  };
}

/** A saver for a fresh opening of page `pageId`, as the editor makes it, and the drafts opened for it. */
function opened(pageId: string, srv: ReturnType<typeof server>) {
  const opening = newOpening();
  useTextDrafts.getState().open(scoped(pageId), opening);
  let refusals = 0;
  const saver = new TextSaver({
    pageId: scoped(pageId),
    opening,
    save: srv.save,
    changed: () => {},
    refused: () => { refusals += 1; },
    hasBlock: (blockId) => srv.stored.has(blockId),
    isSfx: () => false,
  });
  return { saver, opening, refusals: () => refusals };
}

const flushed = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a text save", () => {
  test("keeps its own text and page when another page opens before its turn, and names the revision the one before made", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    page.hold();
    const first = saver.send(saver.type(block(1), "translated_text", "Hi", 1));
    await flushed();
    // More typed while the first save is on its way: its save waits for the first's answer
    const second = saver.send(saver.type(block(1), "translated_text", "Hi there", 1));
    await flushed();
    // Another page opens while the first save is on its way: the drafts are that page's now
    opened("p2", server("p2"));
    page.held.shift()!.answer();
    await first;
    await flushed();
    page.held.shift()!.answer();
    await second;
    expect(page.calls.map((call) => [call.pageId, call.patch.translated_text, call.patch.rev])).toEqual([
      ["p1", "Hi", 3],
      ["p1", "Hi there", 4],
    ]);
    expect(page.stored.get(1)?.translated_text).toBe("Hi there");
  });

  test("asked after another page opened, names the revision this block's last save made, not the older one it was typed over", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    // Saved, and the block's chain has emptied since
    await saver.send(saver.type(block(1), "translated_text", "Hi", 1));
    await flushed();
    // Typed again over the page's data as it was before that save landed (text_rev 3), then another page opens
    const target = saver.type(block(1), "translated_text", "Hi there", 1);
    opened("p2", server("p2"));
    await saver.send(target);
    expect(page.calls.map((call) => [call.patch.translated_text, call.patch.rev])).toEqual([["Hi", 3], ["Hi there", 4]]);
    expect(page.stored.get(1)?.translated_text).toBe("Hi there");
  });

  test("from an earlier visit never names a revision a later visit's save made, so it can't overwrite newer text", async () => {
    const page = server("p1");
    const first = opened("p1", page);
    const old = first.saver.type(block(1), "translated_text", "Old", 1);
    // Back on the page later: something newer typed and saved there
    const second = opened("p1", page);
    await second.saver.send(second.saver.type(block(1), "translated_text", "Newer", 1));
    opened("p2", server("p2"));
    // The first visit's save goes only now: over the revision it was typed over, so the server refuses it
    await expect(first.saver.send(old)).rejects.toBeInstanceOf(UnsavedTextError);
    expect(page.stored.get(1)?.translated_text).toBe("Newer");
  });

  test("refused after the editor moved on is offered again, with the choice, when the page is next opened", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    const target = saver.type(block(1), "translated_text", "Mine", 1);
    opened("p2", server("p2"));
    // A run translated the bubble meanwhile
    page.stored.set(1, block(1, { translated_text: "The run's", text_rev: 7 }));
    await expect(saver.send(target)).rejects.toBeInstanceOf(UnsavedTextError);
    opened("p1", page);
    expect(useTextDrafts.getState().drafts.get(1)).toMatchObject({ translated_text: "Mine", conflict: true });
  });

  test("refused from two earlier visits, the later visit's text is the one offered, whichever refusal comes first", async () => {
    const page = server("p1");
    page.hold();
    const first = opened("p1", page);
    const old = first.saver.send(first.saver.type(block(1), "translated_text", "Old", 1));
    await flushed();
    const second = opened("p1", page);
    const newer = second.saver.send(second.saver.type(block(1), "translated_text", "Newer", 1));
    // A run translated the bubble meanwhile, and the page is open again before either save is answered
    page.stored.set(1, block(1, { translated_text: "The run's", text_rev: 7 }));
    opened("p1", page);
    page.held.shift()!.answer();
    await expect(old).rejects.toBeInstanceOf(UnsavedTextError);
    await flushed();
    page.held.shift()!.answer();
    await expect(newer).rejects.toBeInstanceOf(UnsavedTextError);
    expect(useTextDrafts.getState().drafts.get(1)).toMatchObject({ translated_text: "Newer", conflict: true });
  });

  test("kept for a page not open, an older visit's refusal arriving late doesn't replace a newer one's", () => {
    opened("p2", server("p2"));
    keepRefusedAway(scoped("p1"), 1, { translated_text: "Newer", rev: 3, conflict: true, from: 20 });
    keepRefusedAway(scoped("p1"), 1, { translated_text: "Old", rev: 3, conflict: true, from: 10 });
    opened("p1", server("p1"));
    expect(useTextDrafts.getState().drafts.get(1)).toMatchObject({ translated_text: "Newer", conflict: true });
  });

  test("refused while the page was open and left before the choice, is offered again when the page is next opened", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    const target = saver.type(block(1), "translated_text", "Mine", 1);
    page.stored.set(1, block(1, { translated_text: "The run's", text_rev: 7 }));
    await expect(saver.send(target)).rejects.toBeInstanceOf(UnsavedTextError);
    expect(useTextDrafts.getState().drafts.get(1)).toMatchObject({ conflict: true });
    opened("p2", server("p2"));
    expect(useTextDrafts.getState().drafts.size).toBe(0);
    opened("p1", page);
    expect(useTextDrafts.getState().drafts.get(1)).toMatchObject({ translated_text: "Mine", conflict: true });
  });

  test("while the editor is still open, saves the draft as it is then: what was typed since, or nothing once taken back", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    const target = saver.type(block(1), "translated_text", "Hi", 1);
    saver.type(block(1), "translated_text", "Hi!", 1);
    await saver.send(target);
    expect(page.calls.map((call) => call.patch.translated_text)).toEqual(["Hi!"]);
    expect(useTextDrafts.getState().drafts.size).toBe(0);
    const dropped = saver.type(block(1, { text_rev: 4 }), "translated_text", "Never mind", 2);
    saver.drop(1);
    await saver.send(dropped);
    expect(page.calls).toHaveLength(1);
  });

  test("refused because the block moved on: the draft is kept for the choice, and the save fails rather than passing", async () => {
    const page = server("p1");
    const { saver, refusals } = opened("p1", page);
    const target = saver.type(block(1), "translated_text", "Mine", 1);
    // A run translated the bubble meanwhile
    page.stored.set(1, block(1, { translated_text: "The run's", text_rev: 5 }));
    await expect(saver.send(target)).rejects.toBeInstanceOf(UnsavedTextError);
    expect(useTextDrafts.getState().drafts.get(1)).toEqual({ translated_text: "Mine", rev: 3, conflict: true });
    expect(refusals()).toBe(1);
    // A save asked for again while it waits for the choice saves nothing, and says so
    await expect(saver.send(target)).rejects.toBeInstanceOf(UnsavedTextError);
    expect(page.calls).toHaveLength(1);
  });
});

describe("a page action's wait on the drafts", () => {
  test("nothing typed: it goes ahead", async () => {
    const { saver } = opened("p1", server("p1"));
    await saver.settleAll();
  });

  test("a draft whose save failed, in a window closed since, is saved again before the action", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    page.failOnce(new Error("network down"));
    await expect(saver.send(saver.type(block(1), "translated_text", "Hi", 1))).rejects.toThrow("network down");
    expect(useTextDrafts.getState().drafts.has(1)).toBe(true);
    await saver.settleAll();
    expect(page.stored.get(1)?.translated_text).toBe("Hi");
    expect(useTextDrafts.getState().drafts.size).toBe(0);
  });

  test("a draft that still can't be saved stops the action, naming its bubble", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    page.failOnce(new Error("network down"));
    await saver.send(saver.type(block(1), "translated_text", "Hi", 1)).catch(() => {});
    page.failOnce(new Error("still down"));
    const refused = await saver.settleAll().then(() => null, (err: unknown) => err);
    expect(refused).toBeInstanceOf(UnsavedTextError);
    expect((refused as UnsavedTextError).message).toContain("still down");
    expect((refused as UnsavedTextError).blockId).toBe(1);
  });

  test("refuses while a refused draft waits for Save mine or Take the page's, and goes ahead once chosen", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    const target = saver.type(block(1), "translated_text", "Mine", 1);
    page.stored.set(1, block(1, { translated_text: "The run's", text_rev: 5 }));
    await saver.send(target).catch(() => {});
    const refused = await saver.settleAll().then(() => null, (err: unknown) => err);
    expect(refused).toBeInstanceOf(UnsavedTextError);
    expect((refused as UnsavedTextError).blockId).toBe(1);
    expect(page.calls).toHaveLength(1);
    // Save mine: written over revision 5, it saves (the action's wait saves it, the window closed or not)
    saver.keepMine(1, 5);
    await saver.settleAll();
    expect(page.stored.get(1)).toMatchObject({ translated_text: "Mine", text_rev: 6 });
  });

  test("saves what was typed while its own saves were out before it lets the action go", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    saver.type(block(1), "translated_text", "A", 1);
    page.hold();
    let settled = false;
    const waiting = saver.settleAll().then(() => { settled = true; });
    await flushed();
    // Typed while the save of "A" is on its way
    saver.type(block(1), "translated_text", "B", 1);
    page.held.shift()!.answer();
    await flushed();
    await flushed();
    expect(settled).toBe(false);
    page.held.shift()!.answer();
    await waiting;
    expect(page.stored.get(1)?.translated_text).toBe("B");
    expect(useTextDrafts.getState().drafts.size).toBe(0);
  });

  test("refuses the action while somebody keeps typing through every round", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    saver.type(block(1), "translated_text", "0", 1);
    page.hold();
    // Its outcome taken at once: it fails before the loop below is done with it
    const waiting = saver.settleAll().then(() => null, (err: unknown) => err);
    for (let round = 1; round <= 3; round++) {
      await flushed();
      saver.type(block(1), "translated_text", String(round), 1);
      page.held.shift()!.answer();
      await flushed();
    }
    expect(await waiting).toBeInstanceOf(UnsavedTextError);
  });

  test("lets go of a refused draft whose bubble was deleted since, rather than wait for a choice nobody can make", async () => {
    const page = server("p1");
    const { saver } = opened("p1", page);
    const target = saver.type(block(1), "translated_text", "Mine", 1);
    page.stored.set(1, block(1, { translated_text: "The run's", text_rev: 5 }));
    await saver.send(target).catch(() => {});
    page.stored.delete(1);
    await saver.settleAll();
    expect(useTextDrafts.getState().drafts.size).toBe(0);
  });

  test("waits for a save under way, and lets go of a draft over a bubble deleted since", async () => {
    const page = server("p1", [block(1), block(2)]);
    const { saver } = opened("p1", page);
    page.hold();
    const saving = saver.send(saver.type(block(1), "translated_text", "Hi", 1));
    saver.type(block(2), "translated_text", "Gone", 2);
    page.stored.delete(2);
    let settled = false;
    const waiting = saver.settleAll().then(() => { settled = true; });
    await flushed();
    expect(settled).toBe(false);
    page.held.shift()!.answer();
    await saving;
    await waiting;
    expect(useTextDrafts.getState().drafts.size).toBe(0);
    expect(page.calls.map((call) => call.blockId)).toEqual([1]);
  });
});
