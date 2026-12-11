/**
 * Whose text a block holds: what a person wrote is left alone by a run over the whole page, is replaced by a run on
 * that very block, and stays theirs through every copy of the page. And what a forced run would cost, said beforehand.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { bootState } from "@/boot-state";
import { db } from "@/db/index";
import { pageBlocks, pages } from "@/db/schema";
import { pageEngines } from "@/services/page-engines";
import { pageDir, PageStore, STAGE_NAMES } from "@/stores/page-store";
import { runtimeSettings } from "@/stores/settings-store";
import { WorkspaceStore } from "@/stores/workspace-store";
import { call, png, signedIn } from "./harness";
import { heldSetting, holdSetting } from "@/runtime-config";
import { readValue, writeValue } from "./settings-values";

let cookie = "";
beforeAll(async () => {
  ({ cookie } = await signedIn("contributor"));
});

const ready = { ocr: bootState.ocrReady, translate: bootState.translateReady };
beforeEach(() => {
  bootState.ocrReady = bootState.translateReady = true;
  spyOn(pageEngines, "batchSize").mockReturnValue(50);
  spyOn(pageEngines, "ocr").mockImplementation(async () => "読");
  spyOn(pageEngines, "translate").mockImplementation(async (texts) => ({ texts: texts.map((text) => `machine ${text}`), engine: "test" }));
});
afterEach(() => {
  mock.restore();
  bootState.ocrReady = ready.ocr;
  bootState.translateReady = ready.translate;
});

/** A chapter holding one finished page with two machine-made text blocks. */
async function chapterPage(): Promise<{ chapterId: number; pageId: string }> {
  const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `By hand ${crypto.randomUUID()}` }, { cookie });
  const chapter = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "1" }, { cookie });
  const chapterId = chapter.body.unsorted[0]!.id;
  await addPage(chapterId);
  const page = (await PageStore.listByChapter(chapterId))[0]!;
  return { chapterId, pageId: page.id };
}

async function addPage(chapterId: number): Promise<void> {
  const before = new Set((await PageStore.listByChapter(chapterId)).map((page) => page.id));
  const form = new FormData();
  form.append("files", new File([await png("#ffffff", 200, 300)], "1.png", { type: "image/png" }));
  await call("POST", `/manage/api/chapters/${chapterId}/pages`, form, { cookie });
  const page = (await PageStore.listByChapter(chapterId)).find((p) => !before.has(p.id))!;
  const text = (id: number) => ({ id, kind: "text" as const, x: 20, y: id * 80, w: 100, h: 60, include: true, source_text: `元${id}`, translated_text: `old ${id}`, translation_edited: false });
  PageStore.writeJob(page.id, { source: "upload", width: 200, height: 300, blocks: [text(1), text(2)] });
  await Bun.write(join(pageDir(page.id), "result.png"), await png("#ffffff", 200, 300));
  for (const stage of STAGE_NAMES) if (stage !== "clean_sfx") await PageStore.setStage(page.id, stage, "fresh");
  await PageStore.update(page.id, { status: "done" });
}

interface Detail {
  stages: { stage: string; status: string }[];
  blocks: { id: number; source_text: string | null; translated_text: string | null; source_edited: boolean; translation_edited: boolean; needs_translate: boolean }[];
}
const edit = (id: string, block: number, fields: Record<string, unknown>) => call<Detail>("PATCH", `/studio/api/pages/${id}/blocks/${block}`, fields, { cookie });
const runStage = (id: string, stage: "ocr" | "translate", blockIds?: number[]) =>
  call<Detail>("POST", `/studio/api/pages/${id}/run`, { stage, ...(blockIds ? { block_ids: blockIds } : {}) }, { cookie });

/** Block 1 of an answer, as the editor gets it: its texts and whose they are. */
const first = ({ body }: { body: Detail }) => {
  const b = body.blocks.find((block) => block.id === 1)!;
  return [b.source_text, b.source_edited, b.translated_text, b.translation_edited];
};

describe("whose text it is", () => {
  test("typing makes it the person's, saving it unchanged doesn't, clearing gives it back", async () => {
    const { pageId } = await chapterPage();
    expect(first(await edit(pageId, 1, { source_text: "元1", translated_text: "old 1" }))).toEqual(["元1", false, "old 1", false]);
    expect((await PageStore.findById(pageId))?.handEdited).toBe(false);
    expect(first(await edit(pageId, 1, { source_text: "手書き" }))).toEqual(["手書き", true, "old 1", false]);
    expect(first(await edit(pageId, 1, { translated_text: "By hand" }))).toEqual(["手書き", true, "By hand", true]);
    expect(first(await edit(pageId, 1, { source_text: "", translated_text: "" }))).toEqual(["", false, "", false]);
    expect((await PageStore.findById(pageId))?.handEdited).toBe(true);
  });

  test("a translation written for a new source text is what the block was waiting for", async () => {
    const { pageId } = await chapterPage();
    expect((await edit(pageId, 1, { source_text: "直した" })).body.blocks[0]!.needs_translate).toBe(true);
    expect((await edit(pageId, 1, { translated_text: "By hand" })).body.blocks[0]!.needs_translate).toBe(false);
  });

  test("text a region is drawn with is the person's, unless it is a deleted region coming back", async () => {
    const { pageId } = await chapterPage();
    const region = { kind: "text", x: 10, y: 10, w: 40, h: 40, source_text: "あ", translated_text: "A" };
    const drawn = await call<Detail>("POST", `/studio/api/pages/${pageId}/blocks`, region, { cookie });
    expect(drawn.body.blocks.at(-1)).toMatchObject({ source_edited: true, translation_edited: true });
    const restored = await call<Detail>("POST", `/studio/api/pages/${pageId}/blocks`, { ...region, source_edited: false, translation_edited: true }, { cookie });
    expect(restored.body.blocks.at(-1)).toMatchObject({ source_edited: false, translation_edited: true });
  });
});

describe("running one stage", () => {
  test("of reading doesn't wait for a language model that isn't installed; translating does", async () => {
    const { pageId } = await chapterPage();
    const before = { engine: runtimeSettings.preferredTranslationEngine, env: (["LLM_URL", "LLM_MODELS_DIR", "LLAMA_DIR"] as const).map((name) => [name, readValue(name)] as const) };
    const empty = mkdtempSync(join(tmpdir(), "no-llm-"));
    runtimeSettings.preferredTranslationEngine = "llm";
    holdSetting("LLM_URL", undefined);
    Bun.env.LLM_MODELS_DIR = join(empty, "models");
    Bun.env.LLAMA_DIR = join(empty, "llama");
    try {
      expect((await runStage(pageId, "ocr", [1])).status).toBe(200);
      const translating = await runStage(pageId, "translate", [1]);
      expect(translating.status).toBe(503);
      expect(JSON.stringify(translating.body)).toMatch(/isn't installed/);
    } finally {
      runtimeSettings.preferredTranslationEngine = before.engine;
      for (const [name, value] of before.env) if (value === undefined) writeValue(name, undefined); else writeValue(name, value);
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("over the whole page leaves hand-written text alone, and still covers the page", async () => {
    const { pageId } = await chapterPage();
    await edit(pageId, 1, { source_text: "手書き" });
    const read = await runStage(pageId, "ocr");
    expect(read.body.blocks.map((b) => b.source_text)).toEqual(["手書き", "読"]);

    await edit(pageId, 1, { translated_text: "By hand" });
    const translated = await runStage(pageId, "translate");
    expect(translated.body.blocks.map((b) => b.translated_text)).toEqual(["By hand", "machine 読"]);
    const status = (stage: string) => translated.body.stages.find((s) => s.stage === stage)?.status;
    expect([status("ocr"), status("translate"), status("render")]).toEqual(["fresh", "fresh", "stale"]);
  });

  test("over the whole page keeps a translation that may be a person's from before that was recorded", async () => {
    const { pageId } = await chapterPage();
    // Corrected back then, and perhaps translated by hand after: nobody knows, and the block still asks to be translated
    await db.update(pageBlocks).set({ translationEdited: null, needsTranslate: true }).where(eq(pageBlocks.pageId, pageId));
    await db.update(pageBlocks).set({ needsTranslate: false }).where(and(eq(pageBlocks.pageId, pageId), eq(pageBlocks.idx, 2)));
    const whole = await runStage(pageId, "translate");
    // Block 2 isn't waiting for anything, so asking for the whole page again means it too
    expect(whole.body.blocks.map((b) => [b.translated_text, b.needs_translate])).toEqual([["old 1", true], ["machine 元2", false]]);

    // Covering the page means the same blocks
    await PageStore.markStale(pageId, ["translate"]);
    expect((await runStage(pageId, "translate", [2])).body.stages.find((s) => s.stage === "translate")?.status).toBe("fresh");
    expect(first(await runStage(pageId, "translate", [1]))).toEqual(["元1", false, "machine 元1", false]);
  });

  test("over every block but the hand-written ones covers the page as well", async () => {
    const { pageId } = await chapterPage();
    await edit(pageId, 1, { translated_text: "By hand" });
    await edit(pageId, 2, { source_text: "直した" });
    const translated = await runStage(pageId, "translate", [2]);
    expect(translated.body.stages.find((s) => s.stage === "translate")?.status).toBe("fresh");
  });

  test("on the block itself replaces its text, which is then the machine's", async () => {
    const { pageId } = await chapterPage();
    await edit(pageId, 1, { source_text: "手書き", translated_text: "By hand" });
    expect(first(await runStage(pageId, "translate", [1]))).toEqual(["手書き", true, "machine 手書き", false]);
    expect(first(await runStage(pageId, "ocr", [1]))).toEqual(["読", false, "machine 手書き", false]);
    expect(first(await runStage(pageId, "translate"))).toEqual(["読", false, "machine 読", false]);
  });

  test("over the whole page fills in what was cleared", async () => {
    const { pageId } = await chapterPage();
    await edit(pageId, 1, { translated_text: "By hand" });
    await edit(pageId, 1, { translated_text: "" });
    expect(first(await runStage(pageId, "translate"))).toEqual(["元1", false, "machine 元1", false]);
  });
});

describe("copies of a page", () => {
  test("a draft made from a chapter page, and the chapter page it is published over, keep whose text is whose", async () => {
    const { chapterId, pageId } = await chapterPage();
    await edit(pageId, 1, { source_text: "手書き" });
    const sent = await call<{ workspace_id: number }>("POST", `/manage/api/chapters/${chapterId}/to-studio`, undefined, { cookie });
    const draft = (await WorkspaceStore.pages(sent.body.workspace_id))[0]!;
    expect(draft.handEdited).toBe(true);
    expect((await PageStore.readJob(draft.id))!.blocks[0]).toMatchObject({ source_edited: true, translation_edited: false });

    // Only the draft knows about this one until it is published
    await PageStore.update(pageId, { handEdited: false });
    await edit(draft.id, 2, { translated_text: "By hand" });
    await PageStore.setStage(draft.id, "render", "fresh");
    expect((await call("POST", `/studio/api/pages/${draft.id}/publish`, undefined, { cookie })).status).toBe(200);
    const [one, two] = (await PageStore.readJob(pageId))!.blocks;
    expect([one!.source_edited, two!.translation_edited]).toEqual([true, true]);
    expect((await PageStore.findById(pageId))?.handEdited).toBe(true);
  });
});

describe("what a forced chapter run would cost", () => {
  const cost = async (chapterId: number) => (await call<{ pages: number; edited: string[] }>("GET", `/manage/api/chapters/${chapterId}/hand-edits`, undefined, { cookie })).body;

  test("counts the pages it starts over, and names the ones worked on by hand", async () => {
    const { chapterId, pageId } = await chapterPage();
    await addPage(chapterId);
    expect(await cost(chapterId)).toEqual({ pages: 2, edited: [] });
    // Burned since, so nothing but the record says a region was taken out
    await call("DELETE", `/studio/api/pages/${pageId}/blocks/2`, undefined, { cookie });
    for (const stage of STAGE_NAMES) if (stage !== "clean_sfx") await PageStore.setStage(pageId, stage, "fresh");
    expect(await cost(chapterId)).toEqual({ pages: 2, edited: [pageId] });
    expect((await call("GET", "/manage/api/chapters/999999/hand-edits", undefined, { cookie })).status).toBe(404);
  });

  test("a page worked on before it was recorded is known by what that left behind", async () => {
    const traces: ((id: string) => Promise<unknown>)[] = [
      (id) => edit(id, 1, { style: { font_size: 20 } }),
      (id) => call("PUT", `/studio/api/pages/${id}/blocks/1`, { x: 20, y: 80, w: 100, h: 60, shape: { type: "ellipse" } }, { cookie }),
      (id) => Bun.write(join(pageDir(id), "mask-add.png"), "painted"),
    ];
    for (const leaveTrace of traces) {
      const { chapterId, pageId } = await chapterPage();
      await leaveTrace(pageId);
      for (const stage of STAGE_NAMES) if (stage !== "clean_sfx") await PageStore.setStage(pageId, stage, "fresh");
      await db.update(pages).set({ handEdited: false }).where(eq(pages.id, pageId));
      expect(await cost(chapterId)).toEqual({ pages: 1, edited: [pageId] });
    }
    // An edit nobody burned yet
    const { chapterId, pageId } = await chapterPage();
    await edit(pageId, 1, { translated_text: "By hand" });
    await db.update(pages).set({ handEdited: false }).where(eq(pages.id, pageId));
    await db.update(pageBlocks).set({ translationEdited: null }).where(eq(pageBlocks.pageId, pageId));
    expect(await cost(chapterId)).toEqual({ pages: 1, edited: [pageId] });
  });
});
