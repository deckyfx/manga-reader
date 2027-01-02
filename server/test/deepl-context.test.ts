/**
 * What DeepL is told about a page.
 *
 * It translates each text of a request on its own, so whatever a bubble's neighbours have to say about it has to be
 * sent as context. These tests look at the requests themselves: `fetch` is replaced, and nothing here reaches DeepL.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { inferenceQueue } from "@/queue/inference-queue";
import { pageEngines } from "@/services/page-engines";
import { PagePipeline, type PageBlock, type PageJob } from "@/services/page-pipeline";
import { registerTranslateHandler, type TranslateInput, type TranslateManyInput, type TranslateManyOutput, type TranslateOutput } from "@/services/translate-service";
import { contextAround } from "@/services/translation-context";
import { ChapterStore, SeriesStore } from "@/stores/library-store";
import { PageStore } from "@/stores/page-store";
import { runtimeSettings } from "@/stores/settings-store";
import { WorkspaceStore } from "@/stores/workspace-store";
import { heldSetting, holdSetting } from "@/runtime-config";

/** The request body, as the API documents it. */
interface DeepLBody {
  text: string[];
  target_lang: string;
  source_lang?: string;
  context?: string;
  model_type?: string;
}

const before = { sugoi: heldSetting("SUGOI_URL"), deepl: heldSetting("DEEPL_API_KEY"), preferred: runtimeSettings.preferredTranslationEngine };
afterAll(() => {
  holdSetting("SUGOI_URL", before.sugoi);
  holdSetting("DEEPL_API_KEY", before.deepl);
  runtimeSettings.preferredTranslationEngine = before.preferred;
});

/** Every body DeepL was sent, in order. */
let asked: DeepLBody[] = [];
/** Answers the next requests with these statuses instead of a translation. */
let refusals: number[] = [];

const fakeDeepL = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== "https://api-free.deepl.com/v2/translate") throw new Error(`a test asked for ${url}`);
  const body = JSON.parse(String(init?.body)) as DeepLBody;
  asked.push(body);
  const refused = refusals.shift();
  if (refused !== undefined) return new Response("no", { status: refused, headers: { "retry-after": "0" } });
  return Response.json({ translations: body.text.map((text) => ({ text: `[${text}]` })) });
};

let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
beforeEach(() => {
  asked = [];
  refusals = [];
  holdSetting("SUGOI_URL", "");
  holdSetting("DEEPL_API_KEY", "not-a-key:fx");
  runtimeSettings.preferredTranslationEngine = "deepl";
  registerTranslateHandler();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(fakeDeepL, { preconnect: globalThis.fetch.preconnect }));
});
afterEach(() => {
  fetchSpy.mockRestore();
});

/** A text block as OCR leaves it, one row of the page per id unless told otherwise. */
const block = (id: number, source_text: string | null, rest: Partial<PageBlock> = {}): PageBlock => ({
  id, kind: "text", x: 100, y: id * 100, w: 80, h: 80, include: true, source_text, translated_text: null, ...rest,
});

const jobOf = (blocks: PageBlock[]): PageJob => ({ source: "test", width: 1200, height: 100_000, blocks });

/** Runs the translate stage over a stored page, as the server does. */
async function translate(pageId: string, blockIds?: number[]): Promise<PageJob> {
  // The stage reads and writes rows only, so the folder is never made
  const pipeline = new PagePipeline(join(Bun.env.DATA_DIR!, "unused"), () => {}, PageStore.repository(pageId));
  const job = await pipeline.readJob();
  if (!job) throw new Error("the page has no blocks");
  await pipeline.translate(job, pageEngines, blockIds);
  return job;
}

/** A loose page with these blocks. */
async function loosePage(blocks: PageBlock[]): Promise<string> {
  const { page } = await PageStore.findOrCreate(crypto.randomUUID(), "test");
  PageStore.writeJob(page.id, jobOf(blocks));
  return page.id;
}

async function newChapter(): Promise<number> {
  const series = await SeriesStore.insert({ title: `Context ${crypto.randomUUID()}` });
  return (await ChapterStore.insert({ seriesId: series.id, title: "One" })).id;
}

async function chapterPage(chapterId: number, sortOrder: number, blocks: PageBlock[]): Promise<string> {
  const page = await PageStore.createInChapter(crypto.randomUUID(), "test", chapterId, sortOrder, null);
  PageStore.writeJob(page.id, jobOf(blocks));
  return page.id;
}

describe("translating a page through DeepL", () => {
  test("sends the page's text as context, its language and the better model", async () => {
    const job = await translate(await loosePage([block(1, "彼女は来ない"), block(2, "知ってる"), block(3, "東京")]));
    expect(asked).toEqual([{
      text: ["彼女は来ない", "知ってる", "東京"],
      target_lang: "EN",
      source_lang: "JA",
      context: "彼女は来ない\n知ってる\n東京",
      model_type: "quality_optimized",
    }]);
    expect(job.blocks.map((b) => b.translated_text)).toEqual(["[彼女は来ない]", "[知ってる]", "[東京]"]);
  });

  test("one block done again still brings the whole page", async () => {
    await translate(await loosePage([block(1, "彼女は来ない"), block(2, "知ってる"), block(3, "東京")]), [2]);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.text).toEqual(["知ってる"]);
    expect(asked[0]!.context).toBe("彼女は来ない\n知ってる\n東京");
  });

  test("the context is in reading order, wherever a region was numbered", async () => {
    // 3 was drawn in the Studio between the other two; 4 shares a row with 2 and is right of it, so it is read first
    await translate(await loosePage([
      block(1, "一番"), block(2, "四番", { y: 900 }), block(3, "二番", { y: 500 }), block(4, "三番", { x: 700, y: 900 }),
    ]));
    expect(asked[0]!.context).toBe("一番\n二番\n三番\n四番");
  });

  test("what the page isn't taken to say stays out", async () => {
    await translate(await loosePage([
      block(1, "行くぞ"),
      block(2, "四十二", { include: false }),
      block(3, "……"),
      block(4, "ドカーン", { kind: "sfx" }),
      block(5, null),
      block(6, "OK"),
      block(7, "待って"),
    ]));
    // An English word is something the page says, and goes as part of it
    expect(asked[0]!.context).toBe("行くぞ\nOK\n待って");
    expect(asked[0]!.source_lang).toBe("JA");
  });

  test("every batch of a long page carries the context, and the answers keep their places", async () => {
    const blocks = Array.from({ length: 60 }, (_, i) => block(i + 1, `台詞${i + 1}`));
    const job = await translate(await loosePage(blocks));
    const whole = blocks.map((b) => b.source_text).join("\n");
    expect(asked.map((body) => body.text.length)).toEqual([50, 10]);
    expect(asked.map((body) => body.context)).toEqual([whole, whole]);
    expect(job.blocks.map((b) => b.translated_text)).toEqual(blocks.map((b) => `[${b.source_text}]`));
  });

  test("a request tried again is the same request", async () => {
    refusals = [429, 503];
    const job = await translate(await loosePage([block(1, "彼女は来ない"), block(2, "知ってる")]));
    expect(asked).toHaveLength(3);
    expect(asked[0]!.context).toBe("彼女は来ない\n知ってる");
    expect(asked[1]).toEqual(asked[0]!);
    expect(asked[2]).toEqual(asked[0]!);
    expect(job.blocks[1]!.translated_text).toBe("[知ってる]");
  });
});

describe("the page before", () => {
  const lines = ["一", "二", "三", "四", "五", "六", "七"];

  test("its last lines come first, and only what it is taken to say", async () => {
    const chapter = await newChapter();
    await chapterPage(chapter, 1, [block(1, "ずっと前")]);
    await chapterPage(chapter, 2, [...lines.map((line, i) => block(i + 1, line)), block(8, "……"), block(9, "九", { include: false })]);
    const page = await chapterPage(chapter, 3, [block(1, "そうだな")]);
    await chapterPage(chapter, 4, [block(1, "その後")]);
    await translate(page);
    expect(asked[0]!.text).toEqual(["そうだな"]);
    expect(asked[0]!.context).toBe("三\n四\n五\n六\n七\nそうだな");
  });

  test("pages sharing a position are told apart as the reader orders them", async () => {
    const chapter = await newChapter();
    const ids = [
      await chapterPage(chapter, 1, [block(1, "甲")]),
      await chapterPage(chapter, 1, [block(1, "乙")]),
      await chapterPage(chapter, 1, [block(1, "丙")]),
    ];
    const order = (await PageStore.listByChapter(chapter)).map((page) => page.id);
    expect([...order].sort()).toEqual([...ids].sort());
    const before = await Promise.all(order.map(async (id) => (await PageStore.previousPage(id))?.id));
    expect(before).toEqual([undefined, order[0], order[1]]);
  });

  test("a workspace's pages follow each other too", async () => {
    const workspace = await WorkspaceStore.create({ name: "Context", createdBy: null });
    const ids: string[] = [];
    for (const [i, line] of ["前の頁", "次の頁"].entries()) {
      const page = await PageStore.createInWorkspace(crypto.randomUUID(), "test", workspace.id, i + 1, null);
      PageStore.writeJob(page.id, jobOf([block(1, line)]));
      ids.push(page.id);
    }
    await translate(ids[1]!);
    expect(asked[0]!.context).toBe("前の頁\n次の頁");
  });

  test("finalized, it still says what it said: its transcript stands in for the blocks it no longer has", async () => {
    const chapter = await newChapter();
    const before = await chapterPage(chapter, 1, [block(1, "前の頁"), block(2, "……"), block(3, "外", { include: false }), block(4, "最後", { translated_text: "Last" })]);
    const page = await chapterPage(chapter, 2, [block(1, "次の頁")]);
    PageStore.markFinalized(before, false);
    expect((await PageStore.readJob(before))?.blocks).toEqual([]);
    await translate(page);
    expect(asked[0]!.context).toBe("前の頁\n最後\n次の頁");
  });

  test("a loose page stands alone, and so does the first of a chapter", async () => {
    await loosePage([block(1, "別の話")]);
    const loose = await loosePage([block(1, "一人")]);
    const first = await chapterPage(await newChapter(), 1, [block(1, "始まり")]);
    await translate(loose);
    await translate(first);
    expect(asked.map((body) => body.context)).toEqual(["一人", "始まり"]);
  });
});

describe("a page that says too much", () => {
  /** 50 characters, told apart by number; two kana by turns, since one repeated is what a reader's loop looks like. */
  const line = (n: number) => `${String(n).padStart(3, "0")}${"あい".repeat(24).slice(0, 47)}`;

  test("keeps the lines around the block being translated", async () => {
    await translate(await strip(), [250]);
    const context = asked[0]!.context!;
    expect(context.length).toBeLessThanOrEqual(4000);
    // Full, or nearly: the cap is what stopped it
    expect(context.length).toBeGreaterThan(3900);
    const sent = context.split("\n");
    const at = sent.indexOf(line(250));
    expect(at).toBeGreaterThan(30);
    expect(sent.length - at).toBeGreaterThan(30);
    // One unbroken stretch of the page, not lines from here and there
    expect(sent).toEqual(sent.map((_, i) => line(250 - at + i)));
  });

  test("the page before is the first to go when the block is far from it", () => {
    const around = (at: number, limit: number) => contextAround({ previous: ["前"], page: ["一一", "二二", "三三"], at: [at] }, limit);
    expect(around(2, 100)).toBe("前\n一一\n二二\n三三");
    expect(around(2, 8)).toBe("一一\n二二\n三三");
    expect(around(2, 7)).toBe("二二\n三三");
    expect(around(0, 4)).toBe("前\n一一");
  });

  /** 300 blocks, far past what is sent; `said` replaces what some of them say. */
  const strip = (said: Record<number, string> = {}) => loosePage(Array.from({ length: 300 }, (_, i) => block(i + 1, said[i + 1] ?? line(i + 1))));

  test("of two blocks saying the same, the one asked for is the one it is about", async () => {
    const page = await strip({ 10: "はい", 250: "はい" });
    await translate(page, [250]);
    await translate(page, [10]);
    expect(asked.map((body) => body.text)).toEqual([["はい"], ["はい"]]);
    const [late, early] = asked.map((body) => body.context!.split("\n"));
    expect(late).toContain(line(249));
    expect(late).toContain(line(251));
    expect(late).not.toContain(line(11));
    expect(early).toContain(line(9));
    expect(early).toContain(line(11));
    expect(early).not.toContain(line(251));
  });

  test("a block that says nothing still brings its neighbours", async () => {
    await translate(await strip({ 5: "……", 250: "……" }), [250]);
    const sent = asked[0]!.context!.split("\n");
    expect(sent).toContain(line(249));
    expect(sent).toContain(line(251));
    expect(sent).not.toContain("……");
  });

  test("blocks far apart each keep their own neighbours", async () => {
    await translate(await strip(), [1, 250]);
    const sent = asked[0]!.context!.split("\n");
    for (const n of [1, 2, 20, 230, 249, 250, 251, 270]) expect(sent).toContain(line(n));
    expect(sent).not.toContain(line(125));
    // Still as the page is read
    expect(sent).toEqual([...sent].sort());
  });

  test("more texts than one request takes keep their places in the page", async () => {
    // Handed over in one go, so the cutting into fifties is the translator's: 1–50, then 251–260
    const numbers = [...Array.from({ length: 50 }, (_, i) => i + 1), ...Array.from({ length: 10 }, (_, i) => i + 251)];
    const page = Array.from({ length: 300 }, (_, i) => line(i + 1));
    await inferenceQueue.enqueue<TranslateManyInput, TranslateManyOutput>("translate", {
      texts: numbers.map(line), context: { page, previous: [], at: numbers.map((n) => n - 1) },
    });
    expect(asked.map((body) => body.text.length)).toEqual([50, 10]);
    const [first, second] = asked.map((body) => body.context!.split("\n"));
    expect(first).toContain(line(1));
    expect(first).not.toContain(line(255));
    expect(second).toContain(line(255));
    expect(second).not.toContain(line(1));
  });

  test("context only takes the room the texts leave", async () => {
    // A full batch, fifty texts of three-byte characters: 830 each leave room for a line of context but not for the
    // usual 4000 characters, and 865 each, which fit on their own, leave none (two kanji by turns: one repeated would be
    // cut as a reader's loop)
    for (const [length, lines] of [[830, 1], [865, 0]] as const) {
      asked = [];
      await translate(await loosePage(Array.from({ length: 50 }, (_, i) => block(i + 1, "長短".repeat(length).slice(0, length)))));
      expect(asked.map((body) => body.text.length)).toEqual([50]);
      expect(Buffer.byteLength(JSON.stringify(asked[0]!))).toBeLessThanOrEqual(128 * 1024);
      expect(asked[0]!.context?.split("\n").length ?? 0).toBe(lines);
    }
  });
});

describe("a text without a page", () => {
  test("is asked for as it always was", async () => {
    const result = await inferenceQueue.enqueue<TranslateInput, TranslateOutput>("translate", { text: "東京" });
    expect(asked).toEqual([{ text: ["東京"], target_lang: "EN" }]);
    expect(result.translatedText).toBe("[東京]");
  });

  test("takes a source language when it is given one", async () => {
    await inferenceQueue.enqueue<TranslateInput, TranslateOutput>("translate", { text: "東京", sourceLang: "ja" });
    expect(asked).toEqual([{ text: ["東京"], target_lang: "EN", source_lang: "JA" }]);
  });
});

describe("an engine with no use for context", () => {
  test("Sugoi is sent the texts and nothing else", async () => {
    fetchSpy.mockRestore();
    const seen: unknown[] = [];
    const stub = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = await request.json() as { content: string | string[] };
        seen.push(body);
        return Response.json([body.content].flat().map((text) => `[${text}]`));
      },
    });
    try {
      holdSetting("SUGOI_URL", stub.url.href);
      runtimeSettings.preferredTranslationEngine = "sugoi";
      const page = await loosePage([block(1, "彼女は来ない"), block(2, "知ってる")]);
      await translate(page);
      const job = await translate(page, [2]);
      expect(seen).toEqual([
        { content: ["彼女は来ない", "知ってる"], message: "translate sentences" },
        { content: "知ってる", message: "translate sentences" },
      ]);
      expect(job.blocks.map((b) => b.translated_text)).toEqual(["[彼女は来ない]", "[知ってる]"]);
    } finally {
      stub.stop(true);
    }
  });
});
