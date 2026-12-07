/**
 * The chapter script: every line of a workspace's or a chapter's pages in reading order, and the confirmation a person
 * gives a line there. Lines are edited through the page editor's own block route, so an edit in the script is held to
 * the same contract as one on the canvas — the same stages outdated, the same authorship recorded.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { bootState } from "@/boot-state";
import { rememberedTranslations } from "@/plugins/studio/script";
import { pageEngines } from "@/services/page-engines";
import type { PageBlock } from "@/services/page-pipeline";
import { lineKey } from "@/shared/script-line";
import { PageStore, STAGE_NAMES, type StageName } from "@/stores/page-store";
import { WorkspaceStore } from "@/stores/workspace-store";
import { call, png, signedIn } from "./harness";

let cookie = "";
beforeAll(async () => {
  ({ cookie } = await signedIn("contributor"));
});

const ready = { ocr: bootState.ocrReady, translate: bootState.translateReady };
beforeEach(() => {
  bootState.ocrReady = bootState.translateReady = true;
  spyOn(pageEngines, "batchSize").mockReturnValue(50);
  spyOn(pageEngines, "translate").mockImplementation(async (texts) => ({ texts: texts.map((text) => `machine ${text}`), engine: "test" }));
});
afterEach(() => {
  mock.restore();
  bootState.ocrReady = ready.ocr;
  bootState.translateReady = ready.translate;
});

interface Line {
  id: number;
  include: boolean;
  source_text: string | null;
  translated_text: string | null;
  source_edited: boolean;
  translation_edited: boolean;
  needs_translate: boolean;
  confirmed: boolean;
  text_rev: number;
}
interface ScriptPage {
  id: string;
  number: number;
  finalized: boolean;
  has_original: boolean;
  read_only: string | null;
  lines: Line[];
}
interface Script {
  scope: { kind: string; id: number; name: string; series_id: number | null };
  pages: ScriptPage[];
  remembered: { key: string; en: string; confirmed: boolean; count: number }[];
}
interface Detail {
  stages: { stage: string; status: string }[];
  blocks: (Line & { id: number })[];
}

const WIDTH = 400;
const HEIGHT = 600;

/** A text block as the pipeline stores it. */
const text = (id: number, x: number, y: number, ja: string, en: string | null, extra: Partial<PageBlock> = {}): PageBlock =>
  ({ id, kind: "text", x, y, w: 80, h: 60, include: true, source_text: ja, translated_text: en, translation_edited: false, ...extra });

/** A page that ran through every stage, holding these blocks. */
async function finishedPage(pageId: string, blocks: PageBlock[]): Promise<void> {
  PageStore.writeJob(pageId, { source: "upload", width: WIDTH, height: HEIGHT, blocks });
  for (const stage of STAGE_NAMES) await PageStore.setStage(pageId, stage, "fresh");
  await PageStore.update(pageId, { status: "done" });
}

/** A workspace of `count` uploaded pages (with their originals), optionally working on a chapter. */
async function workspace(count: number, chapterId: number | null = null): Promise<{ id: number; pageIds: string[] }> {
  const created = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Script ${crypto.randomUUID()}` }, { cookie });
  const form = new FormData();
  for (let i = 0; i < count; i++) form.append("files", new File([await png("#ffffff", WIDTH, HEIGHT)], `${i + 1}.png`, { type: "image/png" }));
  form.append("start_index", "0");
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${created.body.id}/pages`, form, { cookie });
  if (chapterId !== null) await WorkspaceStore.update(created.body.id, { chapterId });
  return { id: created.body.id, pageIds: upload.body.pages.map((page) => page.id) };
}

async function seriesWithChapters(count: number): Promise<{ seriesId: number; chapterIds: number[] }> {
  const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Script ${crypto.randomUUID()}` }, { cookie });
  const chapterIds: number[] = [];
  for (let i = 0; i < count; i++) {
    const chapter = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: `${i + 1}` }, { cookie });
    chapterIds.push(chapter.body.unsorted.at(-1)!.id);
  }
  return { seriesId: series.body.series.id, chapterIds };
}

const script = (query: string, as = cookie) => call<Script>("GET", `/studio/api/script?${query}`, undefined, { cookie: as });
const edit = (pageId: string, block: number, fields: Record<string, unknown>) =>
  call<Detail>("PATCH", `/studio/api/pages/${pageId}/blocks/${block}`, fields, { cookie });

/** The stages that are stale, in pipeline order. */
async function stale(pageId: string): Promise<StageName[]> {
  const rows = await PageStore.listStages(pageId);
  return STAGE_NAMES.filter((stage) => rows.find((r) => r.stage === stage)?.status === "stale");
}

async function freshen(pageId: string): Promise<void> {
  for (const stage of STAGE_NAMES) await PageStore.setStage(pageId, stage, "fresh");
}

const blockOf = (detail: Detail, id: number) => detail.blocks.find((b) => b.id === id)!;

/** A block's text revision as stored now. */
const revOf = async (pageId: string, block: number): Promise<number> =>
  (await PageStore.readJob(pageId))?.blocks.find((b) => b.id === block)?.text_rev ?? -1;

/** Confirms a block at the revision it holds now, as the script does after reading it. */
const confirm = async (pageId: string, block: number) => edit(pageId, block, { confirmed: true, rev: await revOf(pageId, block) });

describe("the script of a workspace", () => {
  test("lists every page in order and each page's text lines in reading order, excluded ones kept and sound effects left out", async () => {
    const { id, pageIds } = await workspace(2);
    const [first, second] = pageIds as [string, string];
    // Stored out of reading order: the lower-left bubble was found first, the top-right one drawn later
    await finishedPage(first, [
      text(1, 20, 300, "下の左", "Bottom left"),
      { id: 2, kind: "sfx", x: 200, y: 200, w: 50, h: 50, include: true, source_text: null, translated_text: null },
      text(3, 300, 20, "上の右", "Top right"),
      text(4, 20, 20, "上の左", "Top left"),
      text(5, 150, 500, "……", null, { include: false }),
    ]);
    await finishedPage(second, [text(1, 100, 100, "二ページ目", null)]);

    const { status, body } = await script(`workspace_id=${id}`);
    expect(status).toBe(200);
    expect(body.scope).toMatchObject({ kind: "workspace", id, series_id: null });
    expect(body.pages.map((page) => [page.id, page.number, page.read_only, page.has_original, page.finalized]))
      .toEqual([[first, 1, null, true, false], [second, 2, null, true, false]]);
    // Right to left within a row, then down the page
    expect(body.pages[0]!.lines.map((line) => line.id)).toEqual([3, 4, 1, 5]);
    expect(body.pages[0]!.lines.at(-1)).toMatchObject({ id: 5, include: false, translated_text: null, confirmed: false });
    expect(body.pages[1]!.lines.map((line) => line.source_text)).toEqual(["二ページ目"]);
    expect(body.remembered).toEqual([]);
  });

  test("a chapter's script reads its pages the same way", async () => {
    const { chapterIds } = await seriesWithChapters(1);
    const form = new FormData();
    form.append("files", new File([await png("#ffffff", WIDTH, HEIGHT)], "1.png", { type: "image/png" }));
    await call("POST", `/manage/api/chapters/${chapterIds[0]}/pages`, form, { cookie });
    const [page] = await PageStore.listByChapter(chapterIds[0]!);
    await finishedPage(page!.id, [text(1, 20, 20, "あ", "Ah")]);
    const { status, body } = await script(`chapter_id=${chapterIds[0]}`);
    expect(status).toBe(200);
    expect(body.scope.kind).toBe("chapter");
    expect(body.pages.map((p) => p.lines.map((line) => line.translated_text))).toEqual([["Ah"]]);
  });

  test("needs a contributor, and exactly one workspace or chapter that exists", async () => {
    const { id } = await workspace(1);
    expect((await call("GET", `/studio/api/script?workspace_id=${id}`)).status).toBe(401);
    const reader = await signedIn("reader");
    expect((await script(`workspace_id=${id}`, reader.cookie)).status).toBe(403);
    expect((await script("")).status).toBe(422);
    expect((await script(`workspace_id=${id}&chapter_id=1`)).status).toBe(422);
    expect((await script("workspace_id=999999")).status).toBe(404);
    expect((await script("chapter_id=999999")).status).toBe(404);
  });

  test("says why a page can't be changed: one being translated, one finalized (whose lines are gone)", async () => {
    const { id, pageIds } = await workspace(2);
    const [running, finalized] = pageIds as [string, string];
    await finishedPage(running, [text(1, 20, 20, "あ", "Ah")]);
    await finishedPage(finalized, [text(1, 20, 20, "い", "Eh")]);
    await PageStore.update(running, { status: "running" });
    PageStore.markFinalized(finalized, false);

    const { body } = await script(`workspace_id=${id}`);
    expect(body.pages.map((page) => [page.read_only, page.finalized, page.lines.length])).toEqual([
      ["page is still being translated", false, 1],
      ["this page is finalized — redo it to work on it again", true, 0],
    ]);
    // A draft published over the finalized page copies blocks back in; the script still shows it as finalized
    await finishedPage(finalized, [text(1, 20, 20, "い", "Eh")]);
    expect((await script(`workspace_id=${id}`)).body.pages[1]!.lines).toEqual([]);
    // The edit route refuses them just the same
    expect((await edit(running, 1, { confirmed: true, rev: 0 })).status).toBe(409);
    expect((await edit(finalized, 1, { confirmed: true, rev: 0 })).status).toBe(409);
  });
});

describe("confirming a line", () => {
  test("is recorded without outdating anything, and counts as a person's work", async () => {
    const { id, pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "Ah")]);

    const confirmed = await confirm(pageId, 1);
    expect(confirmed.status).toBe(200);
    expect(blockOf(confirmed.body, 1)).toMatchObject({ confirmed: true, translation_edited: false });
    expect(await stale(pageId)).toEqual([]);
    expect((await PageStore.findById(pageId))?.handEdited).toBe(true);
    expect((await script(`workspace_id=${id}`)).body.pages[0]!.lines[0]!.confirmed).toBe(true);

    const taken = await edit(pageId, 1, { confirmed: false });
    expect(blockOf(taken.body, 1).confirmed).toBe(false);
    expect(await stale(pageId)).toEqual([]);
  });

  test("is taken back by a change to its text, made here or on the canvas, and kept when the text is saved unchanged", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "Ah")]);
    await confirm(pageId, 1);

    // A blur on an untouched field saves the same text back
    expect(blockOf((await edit(pageId, 1, { source_text: "あ", translated_text: "Ah" })).body, 1).confirmed).toBe(true);

    const translated = await edit(pageId, 1, { translated_text: "Oh" });
    expect(blockOf(translated.body, 1)).toMatchObject({ confirmed: false, translation_edited: true });

    await confirm(pageId, 1);
    const reread = await edit(pageId, 1, { source_text: "お" });
    expect(blockOf(reread.body, 1)).toMatchObject({ confirmed: false, source_edited: true, needs_translate: true });
  });

  test("approves both texts at the revision it names: a line changed since, Japanese or English, is refused", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "Ah")]);
    const read = await revOf(pageId, 1);
    // Somebody changed only the Japanese since: the English is as it was, and still nothing is confirmed unread
    await edit(pageId, 1, { source_text: "前" });
    const stale = await edit(pageId, 1, { confirmed: true, rev: read });
    expect(stale.status).toBe(409);
    expect((stale.body as unknown as { error: string }).error).toBe("this line changed since it was read — look at it again");
    expect((await edit(pageId, 1, { confirmed: true })).status).toBe(422);
    expect((await PageStore.readJob(pageId))?.blocks[0]?.confirmed).toBeUndefined();
    // Texts sent with it are what it approves, written over the revision it names
    const both = await edit(pageId, 1, { source_text: "お", translated_text: "Oh", confirmed: true, rev: await revOf(pageId, 1) });
    expect(blockOf(both.body, 1)).toMatchObject({ confirmed: true, source_text: "お", translated_text: "Oh" });
  });

  test("a save naming the revision it read is refused when the block has moved on, and answers with the new one", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "Ah")]);
    const read = await revOf(pageId, 1);
    // Somebody changed the English on the canvas (which names no revision) after the reviewer started typing
    await edit(pageId, 1, { translated_text: "Canvas" });
    expect((await edit(pageId, 1, { translated_text: "Mine", rev: read })).status).toBe(409);
    expect((await PageStore.readJob(pageId))?.blocks[0]?.translated_text).toBe("Canvas");
    const now = await revOf(pageId, 1);
    const saved = await edit(pageId, 1, { translated_text: "Mine", rev: now });
    expect(saved.status).toBe(200);
    expect(blockOf(saved.body, 1)).toMatchObject({ translated_text: "Mine" });
    expect(blockOf(saved.body, 1).text_rev).toBeGreaterThan(now);
  });

  test("a block detection made again under the same number has a new revision, whatever it says", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "Ah")]);
    const read = await revOf(pageId, 1);
    await finishedPage(pageId, [text(1, 200, 300, "あ", "Ah")]);
    expect(await revOf(pageId, 1)).not.toBe(read);
    expect((await edit(pageId, 1, { translated_text: "Kept draft", rev: read })).status).toBe(409);
  });

  test("a long stored translation can be saved over and confirmed: only new text is limited", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "A".repeat(5000))]);
    expect((await confirm(pageId, 1)).status).toBe(200);
    expect((await edit(pageId, 1, { translated_text: "Short", rev: await revOf(pageId, 1) })).status).toBe(200);
    expect((await edit(pageId, 1, { translated_text: "B".repeat(2001), rev: await revOf(pageId, 1) })).status).toBe(422);
  });

  test("sent with a new translation confirms that translation, in the one request", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "Ah")]);
    const saved = await edit(pageId, 1, { translated_text: "Oh!", confirmed: true, rev: await revOf(pageId, 1) });
    expect(blockOf(saved.body, 1)).toMatchObject({ translated_text: "Oh!", confirmed: true, translation_edited: true });
    expect(await stale(pageId)).toEqual(["render"]);
  });

  test("is taken back when a translator replaces the text, and kept when it answers the same", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "machine あ"), text(2, 20, 200, "い", "Eh")]);
    await confirm(pageId, 1);
    await confirm(pageId, 2);
    await freshen(pageId);
    const run = await call<Detail>("POST", `/studio/api/pages/${pageId}/run`, { stage: "translate", block_ids: [1, 2] }, { cookie });
    expect(run.status).toBe(200);
    expect([blockOf(run.body, 1).confirmed, blockOf(run.body, 2).confirmed]).toEqual([true, false]);
    expect(blockOf(run.body, 2).translated_text).toBe("machine い");
  });

  test("is taken back when the text is read again as something else, and kept when it reads the same", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "Ah")]);
    await confirm(pageId, 1);
    const read = (reading: string) => {
      spyOn(pageEngines, "ocr").mockImplementation(async () => reading);
      return call<Detail>("POST", `/studio/api/pages/${pageId}/run`, { stage: "ocr", block_ids: [1] }, { cookie });
    };
    expect(blockOf((await read("あ")).body, 1).confirmed).toBe(true);
    const changed = await read("お");
    expect(blockOf(changed.body, 1)).toMatchObject({ source_text: "お", confirmed: false });
  });

  test("survives the page's blocks being written back whole, as every stage does", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "Ah")]);
    await confirm(pageId, 1);
    const job = await PageStore.readJob(pageId);
    PageStore.writeJob(pageId, job!);
    expect((await PageStore.readJob(pageId))?.blocks[0]?.confirmed).toBe(true);
  });
});

describe("a block's text revision", () => {
  test("rises with every change to its texts, whatever made it, and only then", async () => {
    const { id, pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "machine あ"), text(2, 20, 200, "い", "Eh")]);
    const revs: number[] = [await revOf(pageId, 1)];
    const step = async () => {
      const rev = await revOf(pageId, 1);
      expect(rev).toBeGreaterThan(revs.at(-1)!);
      revs.push(rev);
    };
    // The canvas (no revision named) and the script alike
    await edit(pageId, 1, { translated_text: "Canvas" });
    await step();
    await edit(pageId, 1, { source_text: "お", rev: revs.at(-1)! });
    await step();
    // A run that reads it again as something else, and one that translates it again
    spyOn(pageEngines, "ocr").mockImplementation(async () => "読");
    await call("POST", `/studio/api/pages/${pageId}/run`, { stage: "ocr", block_ids: [1] }, { cookie });
    await step();
    await call("POST", `/studio/api/pages/${pageId}/run`, { stage: "translate", block_ids: [1] }, { cookie });
    await step();
    // Nothing that leaves the texts as they are: the same text saved back, a move, a run answering the same
    await edit(pageId, 1, { translated_text: "machine 読" });
    await call("PUT", `/studio/api/pages/${pageId}/blocks/1`, { x: 30, y: 30, w: 80, h: 60 }, { cookie });
    await call("POST", `/studio/api/pages/${pageId}/run`, { stage: "translate", block_ids: [1] }, { cookie });
    expect(await revOf(pageId, 1)).toBe(revs.at(-1)!);
    // The script hands out the same revision
    const line = (await script(`workspace_id=${id}`)).body.pages[0]!.lines.find((l) => l.id === 1)!;
    expect(line.text_rev).toBe(revs.at(-1)!);
  });

  test("never comes back for a block made again under a number that was deleted", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "Ah")]);
    const drawn = await call<Detail>("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 20, y: 200, w: 40, h: 40, source_text: "い", translated_text: "Eh" }, { cookie });
    const old = blockOf(drawn.body, 2).text_rev;
    await call("DELETE", `/studio/api/pages/${pageId}/blocks/2`, undefined, { cookie });
    const again = await call<Detail>("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 20, y: 200, w: 40, h: 40, source_text: "い", translated_text: "Eh" }, { cookie });
    expect(blockOf(again.body, 2).text_rev).toBeGreaterThan(old);
  });

  test("of blocks copied onto another page are that page's own", async () => {
    const { pageIds } = await workspace(2);
    const [from, to] = pageIds as [string, string];
    await finishedPage(from, [text(1, 20, 20, "あ", "Ah")]);
    await finishedPage(to, [text(1, 20, 20, "い", "Eh")]);
    const read = await revOf(to, 1);
    await PageStore.copyStagesAndBlocks(from, to);
    expect(await revOf(to, 1)).toBeGreaterThan(read);
  });
});

describe("an edit made in the script", () => {
  test("outdates what an edit on the canvas does, and says whose text it is", async () => {
    const { pageIds } = await workspace(1);
    const pageId = pageIds[0]!;
    await finishedPage(pageId, [text(1, 20, 20, "あ", "Ah")]);

    const translation = await edit(pageId, 1, { translated_text: "Oh" });
    expect(blockOf(translation.body, 1)).toMatchObject({ translation_edited: true, source_edited: false });
    expect(await stale(pageId)).toEqual(["render"]);

    await freshen(pageId);
    const source = await edit(pageId, 1, { source_text: "お" });
    expect(blockOf(source.body, 1)).toMatchObject({ source_edited: true, needs_translate: true });
    expect(await stale(pageId)).toEqual(["translate", "render"]);
  });
});

describe("translations remembered from the series", () => {
  test("come from the series' other pages, by the Japanese, confirmed ones first", async () => {
    const { seriesId, chapterIds } = await seriesWithChapters(2);
    const [earlier, current] = chapterIds as [number, number];
    // The earlier chapter, filed, said はい two ways and confirmed the second
    const form = new FormData();
    form.append("files", new File([await png("#ffffff", WIDTH, HEIGHT)], "1.png", { type: "image/png" }));
    await call("POST", `/manage/api/chapters/${earlier}/pages`, form, { cookie });
    const [filed] = await PageStore.listByChapter(earlier);
    await finishedPage(filed!.id, [
      text(1, 20, 20, "は い", "Yeah"),
      text(2, 20, 120, "はい", "Yeah"),
      text(3, 20, 220, "はい", "Yes", { confirmed: true }),
      text(4, 20, 320, "知らない", "No idea"),
    ]);
    // This chapter's workspace has はい once, and a line the series never said
    const { id, pageIds } = await workspace(1, current);
    await finishedPage(pageIds[0]!, [text(1, 20, 20, "はい", null), text(2, 20, 200, "新しい", null)]);

    const { body } = await script(`workspace_id=${id}`);
    expect(body.scope.series_id).toBe(seriesId);
    expect(body.remembered).toEqual([
      { key: "はい", en: "Yes", confirmed: true, count: 1 },
      { key: "はい", en: "Yeah", confirmed: false, count: 2 },
    ]);
  });

  test("leave out the script's own pages and keep the likeliest few per line", () => {
    const row = (pageId: string, sourceText: string, translatedText: string, confirmed = false) => ({ pageId, sourceText, translatedText, confirmed });
    const rows = [
      row("own", "はい", "Own line"),
      ...["A", "B", "C", "D"].map((en, i) => row("other", "はい", en, i === 3)),
      row("other", "はい", "B"),
      row("other", "いいえ", "No"),
    ];
    const remembered = rememberedTranslations(rows, new Set([lineKey("はい")]), new Set(["own"]));
    expect(remembered.map((r) => r.en)).toEqual(["D", "B", "A"]);
  });
});

test("a line's key ignores spacing and width", () => {
  expect(lineKey(" は い\n！ ")).toBe(lineKey("はい!"));
  expect(lineKey("ｶﾅ")).toBe("カナ");
  expect(lineKey(null)).toBe("");
});
