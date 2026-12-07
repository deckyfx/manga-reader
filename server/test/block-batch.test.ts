/**
 * Deleting several regions at once and putting them back, as the Studio's canvas does for a delete and its undo: one
 * transaction each way, the delete answering with the regions as they were, and the restore putting each back under
 * its own index while that is free — so that two restored regions can never end up under one number.
 */
import { describe, expect, test } from "bun:test";
import { MAX_BLOCKS_AT_ONCE } from "@/shared/block-batch";
import { PageStore, type StageName } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

const ALL_STAGES: StageName[] = ["ocr", "translate", "clean_text", "clean_sfx", "render"];

interface Block {
  id: number;
  kind: string;
  x: number;
  y: number;
  w: number;
  h: number;
  include: boolean;
  include_edited: boolean;
  source_text: string | null;
  translated_text: string | null;
  source_edited: boolean;
  translation_edited: boolean;
  style: Record<string, unknown> | null;
  shape: { type: string } | null;
}

interface Detail {
  blocks: Block[];
}

/** A page with five text blocks (1–5), every stage fresh. Block 3 has a style and a translation by hand. */
async function page(cookie: string): Promise<string> {
  const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Batch ${crypto.randomUUID()}` }, { cookie });
  const form = new FormData();
  form.append("files", new File([await png("#ffffff", 200, 400)], "1.png", { type: "image/png" }));
  form.append("start_index", "0");
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
  const pageId = upload.body.pages[0]!.id;
  for (let n = 1; n <= 5; n++) {
    const body = {
      kind: n === 5 ? "sfx" : "text", x: 10, y: n * 60, w: 80, h: 40, source_text: `元${n}`, translated_text: `line ${n}`,
      source_edited: false, translation_edited: n === 3, ...(n === 3 ? { style: { font_size: 30 }, shape: { type: "ellipse" } } : {}),
    };
    expect((await call("POST", `/studio/api/pages/${pageId}/blocks`, body, { cookie })).status).toBe(200);
  }
  for (const stage of ALL_STAGES) await PageStore.setStage(pageId, stage, "fresh");
  return pageId;
}

async function stale(pageId: string): Promise<StageName[]> {
  const rows = await PageStore.listStages(pageId);
  return ALL_STAGES.filter((stage) => rows.find((r) => r.stage === stage)?.status === "stale");
}

/** What the restore takes, from what the delete answered with. */
const restorable = (b: Block) => ({
  idx: b.id, kind: b.kind, x: b.x, y: b.y, w: b.w, h: b.h, ...(b.shape ? { shape: b.shape } : {}),
  include: b.include, include_edited: b.include_edited, source_text: b.source_text, translated_text: b.translated_text,
  source_edited: b.source_edited, translation_edited: b.translation_edited, style: b.style,
});

describe("deleting several regions", () => {
  test("removes them together, answers with them as they were, and outdates what they fed", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    // Saved a moment before the delete: the answer has it, whatever the client's copy of the page says
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/3`, { translated_text: "just typed" }, { cookie });
    await PageStore.setStage(pageId, "render", "fresh");
    const deleted = await call<{ page: Detail; deleted: Block[] }>("POST", `/studio/api/pages/${pageId}/blocks/delete`, { ids: [5, 3] }, { cookie });
    expect(deleted.status).toBe(200);
    expect(deleted.body.page.blocks.map((b) => b.id)).toEqual([1, 2, 4]);
    expect(deleted.body.deleted.map((b) => [b.id, b.translated_text])).toEqual([[3, "just typed"], [5, "line 5"]]);
    expect(deleted.body.deleted[0]).toMatchObject({ style: { font_size: 30 }, shape: { type: "ellipse" }, translation_edited: true });
    expect(await stale(pageId)).toEqual(["clean_text", "clean_sfx", "render"]);
  });

  test("one that isn't there deletes none of them", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    const refused = await call("POST", `/studio/api/pages/${pageId}/blocks/delete`, { ids: [2, 9] }, { cookie });
    expect(refused.status).toBe(404);
    expect((await PageStore.readJob(pageId))!.blocks.map((b) => b.id)).toEqual([1, 2, 3, 4, 5]);
    expect(await stale(pageId)).toEqual([]);
  });

  test("is a contributor's to do", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    const reader = await signedIn("reader");
    expect((await call("POST", `/studio/api/pages/${pageId}/blocks/delete`, { ids: [1] }, { cookie: reader.cookie })).status).toBe(403);
    expect((await call("GET", `/studio/api/pages/${pageId}/blocks/1`, undefined, { cookie: reader.cookie })).status).toBe(403);
  });
});

describe("putting deleted regions back", () => {
  test("each goes back under its own index, with its text, authors, style and outline", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    const deleted = await call<{ page: Detail; deleted: Block[] }>("POST", `/studio/api/pages/${pageId}/blocks/delete`, { ids: [3, 5] }, { cookie });
    // Before, these went back as max + 1: 3 became 5 and 5 became 6, and an undo that followed one to the other lost one
    const restored = await call<{ page: Detail; ids: number[] }>("POST", `/studio/api/pages/${pageId}/blocks/restore`, { blocks: deleted.body.deleted.map(restorable) }, { cookie });
    expect(restored.status).toBe(200);
    expect(restored.body.ids).toEqual([3, 5]);
    const back = restored.body.page.blocks;
    expect(back.map((b) => b.id)).toEqual([1, 2, 3, 4, 5]);
    expect(back.find((b) => b.id === 3)).toMatchObject({
      translated_text: "line 3", translation_edited: true, source_edited: false, style: { font_size: 30 }, shape: { type: "ellipse" }, kind: "text",
    });
    expect(back.find((b) => b.id === 5)).toMatchObject({ kind: "sfx", translated_text: "line 5", translation_edited: false });
  });

  test("one whose index was taken meanwhile gets a new one, never another restored region's", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    const deleted = await call<{ deleted: Block[] }>("POST", `/studio/api/pages/${pageId}/blocks/delete`, { ids: [3, 5] }, { cookie });
    // A region drawn after the delete takes 5, the next free index then
    await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 100, y: 10, w: 50, h: 40 }, { cookie });
    const restored = await call<{ page: Detail; ids: number[] }>("POST", `/studio/api/pages/${pageId}/blocks/restore`, { blocks: deleted.body.deleted.map(restorable) }, { cookie });
    expect(restored.body.ids).toEqual([3, 6]);
    expect(restored.body.page.blocks.map((b) => [b.id, b.translated_text])).toEqual([[1, "line 1"], [2, "line 2"], [3, "line 3"], [4, "line 4"], [5, null], [6, "line 5"]]);
  });

  test("a region that doesn't fit the page puts none of them back", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    const deleted = await call<{ deleted: Block[] }>("POST", `/studio/api/pages/${pageId}/blocks/delete`, { ids: [3, 5] }, { cookie });
    const blocks = deleted.body.deleted.map(restorable);
    blocks[1] = { ...blocks[1]!, y: 390 };
    const refused = await call("POST", `/studio/api/pages/${pageId}/blocks/restore`, { blocks }, { cookie });
    expect(refused.status).toBe(422);
    expect((await PageStore.readJob(pageId))!.blocks.map((b) => b.id)).toEqual([1, 2, 4]);
  });

  test("one block can be read as the server has it", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    const block = await call<Block>("GET", `/studio/api/pages/${pageId}/blocks/3`, undefined, { cookie });
    expect(block.body).toMatchObject({ id: 3, translated_text: "line 3", translation_edited: true, style: { font_size: 30 } });
    expect((await call("GET", `/studio/api/pages/${pageId}/blocks/9`, undefined, { cookie })).status).toBe(404);
  });
});

describe("editing several blocks at once", () => {
  test("makes every edit or none, and answers with each block as it was just before", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    // Block 2 is left out of cleaning first: the second change has to see that, not what the client last saw
    await call("POST", `/studio/api/pages/${pageId}/blocks/edit`, { edits: [{ idx: 2, include: false }] }, { cookie });
    const edited = await call<{ page: Detail; before: Block[] }>("POST", `/studio/api/pages/${pageId}/blocks/edit`, {
      edits: [{ idx: 3, style: { font_size: 12 } }, { idx: 2, include: true }],
    }, { cookie });
    expect(edited.status).toBe(200);
    expect(edited.body.before.map((b) => [b.id, b.include, b.style])).toEqual([[3, true, { font_size: 30 }], [2, false, null]]);
    expect(edited.body.page.blocks.find((b) => b.id === 3)!.style).toEqual({ font_size: 12 });

    const refused = await call("POST", `/studio/api/pages/${pageId}/blocks/edit`, {
      edits: [{ idx: 1, style: { font_size: 40 } }, { idx: 9, include: false }],
    }, { cookie });
    expect(refused.status).toBe(404);
    expect((await PageStore.readJob(pageId))!.blocks.find((b) => b.id === 1)!.style).toBeUndefined();
    const invalid = await call("POST", `/studio/api/pages/${pageId}/blocks/edit`, {
      edits: [{ idx: 1, style: { font_size: 40 } }, { idx: 2, translation_edited: false }],
    }, { cookie });
    expect(invalid.status).toBe(422);
    expect((await PageStore.readJob(pageId))!.blocks.find((b) => b.id === 1)!.style).toBeUndefined();
  });
});

describe("what a batch may name", () => {
  test("a block named twice is refused before anything is written", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    const rev = (await call<{ text_rev: number }>("GET", `/studio/api/pages/${pageId}/blocks/1`, undefined, { cookie })).body.text_rev;
    const twice = await call("POST", `/studio/api/pages/${pageId}/blocks/edit`, {
      edits: [{ idx: 1, translated_text: "X", confirmed: true, rev }, { idx: 2, include: false }, { idx: 1, translated_text: "Y" }],
    }, { cookie });
    expect([twice.status, twice.body.error]).toEqual([422, "#1: one edit per block"]);
    const blocks = (await PageStore.readJob(pageId))!.blocks;
    expect([blocks[0]!.translated_text, blocks[0]!.confirmed ?? false, blocks[1]!.include]).toEqual(["line 1", false, true]);
  });

  test("no more blocks than the Studio lets one change touch", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    const edits = Array.from({ length: MAX_BLOCKS_AT_ONCE + 1 }, (_, i) => ({ idx: i + 1, include: false }));
    expect((await call("POST", `/studio/api/pages/${pageId}/blocks/edit`, { edits }, { cookie })).status).toBe(422);
    const ids = edits.map((edit) => edit.idx);
    expect((await call("POST", `/studio/api/pages/${pageId}/blocks/delete`, { ids }, { cookie })).status).toBe(422);
  });
});

describe("what an undo puts back through the block edit", () => {
  test("a machine's translation typed over and typed back is the machine's again", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    // One visit to the field: typed "B", then "line 1" again; the text is as it was, the author isn't
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { translated_text: "B" }, { cookie });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { translated_text: "line 1" }, { cookie });
    expect((await PageStore.readJob(pageId))!.blocks[0]!.translation_edited).toBe(true);
    const undone = await call<Detail>("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { translated_text: "line 1", translation_edited: false }, { cookie });
    expect(undone.status).toBe(200);
    expect(undone.body.blocks[0]).toMatchObject({ translated_text: "line 1", translation_edited: false });
  });

  test("a source text never read goes back unread, and still to be read", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    // A region drawn without text: nothing read yet
    await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 120, y: 10, w: 50, h: 40 }, { cookie });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/6`, { source_text: "typed" }, { cookie });
    for (const stage of ALL_STAGES) await PageStore.setStage(pageId, stage, "fresh");
    const undone = await call<Detail>("PATCH", `/studio/api/pages/${pageId}/blocks/6`, { source_text: null, source_edited: false, needs_ocr: false }, { cookie });
    expect(undone.status).toBe(200);
    const block = (await call<Block & { needs_ocr: boolean }>("GET", `/studio/api/pages/${pageId}/blocks/6`, undefined, { cookie })).body;
    expect([block.source_text, block.source_edited]).toEqual([null, false]);
    // Unread text is nobody's, even when the request says somebody wrote it
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/6`, { source_text: null, source_edited: true }, { cookie });
    expect((await call<Block>("GET", `/studio/api/pages/${pageId}/blocks/6`, undefined, { cookie })).body).toMatchObject({ source_text: null, source_edited: false });
    // A change of source text like any other: what was translated from "typed" no longer stands
    expect(await stale(pageId)).toEqual(["translate", "render"]);
    // A region moved since it was read waits to be read again, and an undo puts that back too
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { source_text: "直した" }, { cookie });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { source_text: "元1", source_edited: false, needs_ocr: true }, { cookie });
    expect((await call("GET", `/studio/api/pages/${pageId}/blocks/1`, undefined, { cookie })).body).toMatchObject({ source_text: "元1", source_edited: false, needs_ocr: true });
  });

  test("a cleaning choice goes back with whose it was", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await page(cookie);
    await PageStore.updateBlock(pageId, 5, { includeEdited: false });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/5`, { include: false }, { cookie });
    expect((await PageStore.readJob(pageId))!.blocks[4]!.include_edited).toBe(true);
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/5`, { include: true, include_edited: false }, { cookie });
    expect((await PageStore.readJob(pageId))!.blocks[4]).toMatchObject({ include: true, include_edited: false });
    const alone = await call("PATCH", `/studio/api/pages/${pageId}/blocks/5`, { style: null, include_edited: false }, { cookie });
    expect(alone.status).toBe(422);
  });
});
