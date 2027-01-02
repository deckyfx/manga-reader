/**
 * A region scan's translation, told where it was taken (services/scan-context.ts), and kept for the next time the same
 * bubble is scanned (services/translation-cache.ts).
 *
 * Nothing is read or translated for real: the inference queue answers for the reader and the built-in translator, and
 * the language model is a server in this process that answers from a script.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { bootState } from "@/boot-state";
import { db } from "@/db/index";
import { chapters, glossaryTerms, regionScans, series, translationCache, workspaces } from "@/db/schema";
import { authGuard } from "@/plugins/auth/guard";
import { authPlugin } from "@/plugins/auth/index";
import { routeOcr } from "@/plugins/route-ocr";
import { routeTranslate } from "@/plugins/route-translate";
import { inferenceQueue } from "@/queue/inference-queue";
import { heldSetting, holdSetting } from "@/runtime-config";
import { EARLIER_SCANS, scanContext, seriesOfPageUrl } from "@/services/scan-context";
import { translationCacheKey } from "@/services/translation-cache";
import type { TranslationContext } from "@/services/translation-context";
import type { TranslateManyInput, TranslateManyOutput } from "@/services/translate-service";
import { normalisePageUrl, PAGE_URL_MAX } from "@/shared/page-url";
import { ScanStore } from "@/stores/scan-store";
import { SeriesNotesStore } from "@/stores/series-notes-store";
import { runtimeSettings } from "@/stores/settings-store";
import { TranslationCacheStore } from "@/stores/translation-cache-store";
import { call, signedIn } from "./harness";

const PAGE = "https://manga.example/series/1/chapter-12?page=3";

/** What the reader reads next, and what the built-in translator was given. */
let reading = "ねこ";
let translated: TranslateManyInput[] = [];
const queue = spyOn(inferenceQueue, "enqueue").mockImplementation((async (kind: string, payload: unknown) => {
  if (kind === "ocr") return { text: reading, processingTimeMs: 5 };
  const input = payload as TranslateManyInput;
  translated.push(input);
  return { translations: input.texts.map((text) => `EN${translated.length}:${text}`), engine: "local", processingTimeMs: 1 } satisfies TranslateManyOutput;
}) as typeof inferenceQueue.enqueue);

const before = { ocr: bootState.ocrReady, translate: bootState.translateReady, engine: runtimeSettings.preferredTranslationEngine, llm: heldSetting("LLM_URL") };
beforeAll(() => {
  bootState.ocrReady = true;
  bootState.translateReady = true;
});
beforeEach(() => {
  // The built-in engine, answered by the queue above: a stored DeepL key must not make this a real request
  runtimeSettings.preferredTranslationEngine = "local";
  translated = [];
  db.delete(translationCache).run();
});
afterAll(() => {
  queue.mockRestore();
  bootState.ocrReady = before.ocr;
  bootState.translateReady = before.translate;
  runtimeSettings.preferredTranslationEngine = before.engine;
  holdSetting("LLM_URL", before.llm);
});

/** The routes a scan goes through, mounted as src/api.ts mounts them, behind the same guard. */
const app = new Elysia().use(authGuard).use(authPlugin).use(routeOcr).use(routeTranslate);

/** A contributor's API key, which is what the extension holds. */
async function contributor(): Promise<{ id: number; key: string }> {
  const account = await signedIn("contributor");
  const made = await call("POST", "/auth/api/keys", { name: "extension" }, { cookie: account.cookie });
  return { id: account.id, key: made.body.key as string };
}

async function ask(path: string, body: unknown, key: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify(body),
  }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Scans `text` as the extension does: the text first, on `page` (null: a client that doesn't say), and its translation after it, naming the scan. */
async function scan(key: string, text: string, page: string | null = PAGE, extra: Record<string, unknown> = {}) {
  reading = text;
  const read = await ask("/ocr", { image: "aGVsbG8=", translate: false, ...(page !== null ? { page_url: page } : {}) }, key);
  const scanId = read.body.scan_id as number;
  const done = await ask("/translate", { text, scan_id: scanId, ...extra }, key);
  return { scanId, ...done.body } as { scanId: number; translation: string; cached: boolean; engine: string };
}

const logged = async (id: number) => (await db.select().from(regionScans).where(eq(regionScans.id, id)))[0]!;
/** What the last translation was told about where its text stands. */
const lastContext = (): TranslationContext | undefined => translated.at(-1)?.context;

describe("a page's address", () => {
  test("is kept without its fragment, with its query, and only for a web page", () => {
    expect(normalisePageUrl("https://manga.example/read?ch=12#page-4")).toBe("https://manga.example/read?ch=12");
    expect(normalisePageUrl("  http://manga.example/a  ")).toBe("http://manga.example/a");
    for (const nothing of ["file:///home/me/a.html", "chrome-extension://abc/options.html", "javascript:alert(1)", "not a url", "", null, undefined]) {
      expect(normalisePageUrl(nothing)).toBeNull();
    }
    expect(normalisePageUrl(`https://manga.example/?q=${"x".repeat(PAGE_URL_MAX)}`)).toBeNull();
  });

  test("is logged with the scan as kept; a client that sends none, or no web page, logs none", async () => {
    const me = await contributor();
    expect((await logged((await scan(me.key, "いち", `${PAGE}#panel-2`)).scanId)).pageUrl).toBe(PAGE);
    expect((await logged((await scan(me.key, "に", null)).scanId)).pageUrl).toBeNull();
    expect((await logged((await scan(me.key, "さん", "file:///tmp/a.html")).scanId)).pageUrl).toBeNull();
  });
});

describe("the scans before it on the page", () => {
  test("go with a scan's translation, oldest first, with the English they were given", async () => {
    const me = await contributor();
    const other = await contributor();
    await scan(me.key, "おはよう");
    await scan(me.key, "元気？");
    // Another page, and another account's scan of this one, say nothing about it
    await scan(me.key, "別のページ", "https://manga.example/series/1/chapter-13");
    await scan(other.key, "他の人");
    await scan(me.key, "うん、元気だよ");

    const context = lastContext()!;
    expect(context.previous).toEqual(["おはよう", "元気？"]);
    expect(context.page).toEqual(["うん、元気だよ"]);
    expect(context.at).toEqual([0]);
    expect(context.story?.places).toEqual([3]);
    expect(context.story?.settled).toEqual([
      { place: 1, ja: "おはよう", en: expect.stringContaining(":おはよう") },
      { place: 2, ja: "元気？", en: expect.stringContaining(":元気？") },
    ]);
    expect(await context.story?.earlier()).toEqual([]);
    expect(await context.story?.notes()).toBeNull();
  });

  test(`at most ${EARLIER_SCANS}, none from more than six hours before, and one not translated is a line without English`, async () => {
    const me = await contributor();
    const old = await ScanStore.insert({ userId: me.id, username: "me", sourceText: "昨日の", translatedText: "yesterday's", translateEngine: "local", elapsedMs: 1, pageUrl: PAGE });
    await db.update(regionScans).set({ createdAt: sql`datetime('now', '-7 hours')` }).where(eq(regionScans.id, old.id));
    for (const text of ["一", "二", "三", "四", "五", "六"]) {
      await ScanStore.insert({ userId: me.id, username: "me", sourceText: text, translatedText: text === "三" ? null : `<${text}>`, translateEngine: "local", elapsedMs: 1, pageUrl: PAGE });
    }
    const now = await ScanStore.insert({ userId: me.id, username: "me", sourceText: "七", translatedText: null, translateEngine: "none", elapsedMs: 1, pageUrl: PAGE });
    const context = (await scanContext(now, "七"))!;
    expect(context.previous).toEqual(["二", "三", "四", "五", "六"]);
    expect(context.story?.settled.map((line) => [line.place, line.ja])).toEqual([[1, "二"], [3, "四"], [4, "五"], [5, "六"]]);
    expect(context.story?.places).toEqual([6]);

    // Alone on its page but for a scan from seven hours before: that is another reading, and says nothing
    const page = "https://manga.example/read-yesterday";
    const yesterday = await ScanStore.insert({ userId: me.id, username: "me", sourceText: "昨日", translatedText: "yesterday", translateEngine: "local", elapsedMs: 1, pageUrl: page });
    await db.update(regionScans).set({ createdAt: sql`datetime('now', '-7 hours')` }).where(eq(regionScans.id, yesterday.id));
    const today = await ScanStore.insert({ userId: me.id, username: "me", sourceText: "今日", translatedText: null, translateEngine: "none", elapsedMs: 1, pageUrl: page });
    expect(await scanContext(today, "今日")).toBeUndefined();
  });

  test("none for a scan with no page, or the first on its page: translated as a text alone", async () => {
    const me = await contributor();
    await scan(me.key, "ひとつめ", null);
    expect(lastContext()).toBeUndefined();
    await scan(me.key, "ひとつめ", "https://manga.example/a-page-of-its-own");
    expect(lastContext()).toBeUndefined();
  });

  test("the same bubble scanned again isn't context for itself", async () => {
    const me = await contributor();
    await scan(me.key, "同じ", "https://manga.example/again");
    await scan(me.key, "同じ", "https://manga.example/again", { fresh: true });
    expect(lastContext()).toBeUndefined();
  });

  test("a scan read and translated at once (the desktop) is told them too", async () => {
    const me = await contributor();
    await scan(me.key, "まえ", "https://manga.example/at-once");
    reading = "あと";
    const read = await ask("/ocr", { image: "aGVsbG8=", translate: true, page_url: "https://manga.example/at-once" }, me.key);
    expect(read.body.translation).toEqual(expect.stringContaining(":あと"));
    expect(lastContext()?.previous).toEqual(["まえ"]);
  });
});

describe("a page of a chapter in the library", () => {
  /** A chapter of a series with notes, imported from `address` into a workspace that works on it. */
  async function imported(address: string, { chapter = true } = {}): Promise<number> {
    const [s] = await db.insert(series).values({ title: "A series" }).returning();
    const [c] = await db.insert(chapters).values({ seriesId: s!.id, title: "Chapter 12" }).returning();
    await db.insert(workspaces).values({ name: "import", sourceUrl: address, chapterId: chapter ? c!.id : null });
    SeriesNotesStore.replace(s!.id, { notes: "Hana is a girl; she speaks roughly.", characters: [], terms: [] });
    return s!.id;
  }

  test("is told the series' notes, matched on the address without its fragment", async () => {
    const address = "https://manga.example/series/7/chapter-1";
    const seriesId = await imported(`${address}#p1`);
    expect(await seriesOfPageUrl(address)).toBe(seriesId);

    const me = await contributor();
    await scan(me.key, "うるせえ", address);
    // The first scan on the page, so the notes are all there is around it
    const context = lastContext()!;
    expect(context.previous).toEqual([]);
    expect((await context.story?.notes())?.notes).toBe("Hana is a girl; she speaks roughly.");
  });

  test("however the import wrote the address: a bare host, in capitals, is the page the scan names", async () => {
    const seriesId = await imported("HTTPS://Manga.Example");
    expect(await seriesOfPageUrl(normalisePageUrl("https://manga.example")!)).toBe(seriesId);
  });

  test("but not when the import isn't tied to a chapter, or the address only looks alike", async () => {
    await imported("https://manga.example/series/8/chapter-1", { chapter: false });
    expect(await seriesOfPageUrl("https://manga.example/series/8/chapter-1")).toBeNull();
    await imported("https://manga.example/series/9/chapter-1");
    expect(await seriesOfPageUrl("https://manga.example/series/9/chapter-10")).toBeNull();
    expect(await seriesOfPageUrl("https://manga.example/series/9/chapter_1")).toBeNull();
  });
});

describe("the translation cache", () => {
  test("answers the same text, translated the same way, without translating it again", async () => {
    const me = await contributor();
    const first = await scan(me.key, "キャッシュ", null);
    const second = await scan(me.key, "キャッ シュ", null);
    expect([first.cached, second.cached]).toEqual([false, true]);
    expect(second.translation).toBe(first.translation);
    expect(translated).toHaveLength(1);
    // The scan answered from the cache gets the translation in its log as well
    expect((await logged(second.scanId)).translatedText).toBe(first.translation);
  });

  test("Translate again translates it again, keeps the new one, and replaces the scan's", async () => {
    const me = await contributor();
    const first = await scan(me.key, "もう一度", null);
    const again = await ask("/translate", { text: "もう一度", scan_id: first.scanId, fresh: true }, me.key);
    expect(again.body).toMatchObject({ cached: false });
    expect(again.body.translation).not.toBe(first.translation);
    expect((await logged(first.scanId)).translatedText).toBe(again.body.translation as string);
    expect(again.body.scan_saved).toBe(true);
    // The new one is what the cache answers with now
    const later = await ask("/translate", { text: "もう一度" }, me.key);
    expect(later.body).toMatchObject({ cached: true, translation: again.body.translation });
  });

  test("without fresh, a scan already translated keeps its translation", async () => {
    const me = await contributor();
    const row = await ScanStore.insert({ userId: me.id, username: "me", sourceText: "既に", translatedText: "already", translateEngine: "deepl", elapsedMs: 1 });
    await ask("/translate", { text: "既に", scan_id: row.id }, me.key);
    expect((await logged(row.id)).translatedText).toBe("already");
  });

  test("somebody else's scan is never written to, fresh or not, and tells the asker nothing of its page", async () => {
    const owner = await contributor();
    const other = await contributor();
    await scan(owner.key, "前の行");
    const row = await ScanStore.insert({ userId: owner.id, username: "owner", sourceText: "人の", translatedText: "theirs", translateEngine: "local", elapsedMs: 1, pageUrl: PAGE });
    await ask("/translate", { text: "人の", scan_id: row.id, fresh: true }, other.key);
    expect((await logged(row.id)).translatedText).toBe("theirs");
    expect(lastContext()).toBeUndefined();
  });

  test("an empty translation never replaces a scan's, and leaves an untranslated one for a later translation", async () => {
    const me = await contributor();
    const empty = (async () => ({ translations: [""], engine: "local", processingTimeMs: 1 })) as unknown as typeof inferenceQueue.enqueue;
    const kept = await ScanStore.insert({ userId: me.id, username: "me", sourceText: "残す", translatedText: "kept", translateEngine: "local", elapsedMs: 1 });
    queue.mockImplementationOnce(empty);
    await ask("/translate", { text: "残す", scan_id: kept.id, fresh: true }, me.key);
    expect((await logged(kept.id)).translatedText).toBe("kept");

    const open = await ScanStore.insert({ userId: me.id, username: "me", sourceText: "空く", translatedText: null, translateEngine: "none", elapsedMs: 1 });
    queue.mockImplementationOnce(empty);
    const blank = await ask("/translate", { text: "空く", scan_id: open.id }, me.key);
    expect(blank.body.scan_saved).toBe(false);
    expect((await logged(open.id)).translatedText).toBeNull();
    await ask("/translate", { text: "空く", scan_id: open.id }, me.key);
    expect((await logged(open.id)).translatedText).toStartWith("EN");
  });

  test("a translation made while Settings changed isn't kept, even when the change was undone", async () => {
    const me = await contributor();
    const was = heldSetting("SUGOI_URL");
    queue.mockImplementationOnce((async (_kind: string, payload: unknown) => {
      // Another model chosen and the first chosen again while this was translated: the key says the first, but which
      // one wrote the answer can't be told
      holdSetting("SUGOI_URL", "http://127.0.0.1:9/changed");
      holdSetting("SUGOI_URL", was);
      return { translations: (payload as TranslateManyInput).texts.map(() => "made meanwhile"), engine: "local", processingTimeMs: 1 };
    }) as unknown as typeof inferenceQueue.enqueue);
    const answer = await ask("/translate", { text: "変わる" }, me.key);
    expect(answer.body).toMatchObject({ translation: "made meanwhile", cached: false });
    expect(db.select().from(translationCache).all()).toEqual([]);
  });

  test("an empty translation isn't kept", async () => {
    const me = await contributor();
    queue.mockImplementationOnce((async () => ({ translations: [""], engine: "local", processingTimeMs: 1 })) as unknown as typeof inferenceQueue.enqueue);
    await ask("/translate", { text: "からっぽ" }, me.key);
    expect(db.select().from(translationCache).all()).toEqual([]);
  });

  test("drops what is older than its days", () => {
    TranslationCacheStore.put("old", "old", "local");
    TranslationCacheStore.put("new", "new", "local");
    db.update(translationCache).set({ createdAt: sql`datetime('now', '-31 days')` }).where(eq(translationCache.key, "old")).run();
    expect(TranslationCacheStore.purgeOlderThan(30)).toBe(1);
    expect(db.select({ key: translationCache.key }).from(translationCache).all()).toEqual([{ key: "new" }]);
  });
});

describe("the cache's key", () => {
  const context = (previous: string[], notes: string | null = null): TranslationContext => ({
    page: ["それで"],
    previous,
    at: [0],
    story: {
      places: [previous.length + 1],
      settled: previous.map((ja, i) => ({ place: i + 1, ja, en: `<${ja}>` })),
      earlier: async () => [],
      notes: async () => (notes === null ? null : { notes, characters: [], terms: [] }),
    },
  });
  const key = translationCacheKey;

  test("is the text's, whatever spaces and line breaks the scan put in it", async () => {
    expect(await key("それ で\nいい", "local", {})).toBe(await key("それでいい", "local", {}));
    expect(await key("それでいい", "local", {})).not.toBe(await key("それがいい", "local", {}));
  });

  test("is another for another engine, or another model of it", async () => {
    expect(await key("それで", "local", {})).not.toBe(await key("それで", "deepl", {}));
    holdSetting("LLM_URL", "http://127.0.0.1:1/v1");
    const one = await key("それで", "llm", {});
    holdSetting("LLM_URL", "http://127.0.0.1:2/v1");
    expect(await key("それで", "llm", {})).not.toBe(one);
  });

  test("counts only what the engine reads: the built-in model reads a text alone, DeepL the lines with it", async () => {
    expect(await key("それで", "local", { context: context(["まえ"]) })).toBe(await key("それで", "local", {}));
    expect(await key("それで", "deepl", { context: context(["まえ"]) })).not.toBe(await key("それで", "deepl", {}));
    // DeepL is told no series' notes, so they change nothing for it
    expect(await key("それで", "deepl", { context: context(["まえ"], "notes") })).toBe(await key("それで", "deepl", { context: context(["まえ"]) }));
  });

  test("for the language model, counts the lines before, the series' notes, and every glossary entry and note told", async () => {
    const plain = await key("それで", "llm", {});
    expect(await key("それで", "llm", { context: context(["まえ"]) })).not.toBe(plain);
    expect(await key("それで", "llm", { context: context(["まえ"], "Hana is a girl") })).not.toBe(await key("それで", "llm", { context: context(["まえ"]) }));
    const entry = { ja: "それ", en: "that", note: null };
    expect(await key("それで", "llm", { reference: { glossary: [entry] } })).not.toBe(plain);
    expect(await key("それで", "llm", { reference: { related: [entry] } })).not.toBe(plain);
    expect(await key("それで", "llm", { reference: { related: [entry] } })).not.toBe(await key("それで", "llm", { reference: { glossary: [entry] } }));
    expect(await key("それで", "llm", { reference: { dictionary: [{ word: "それ", reading: "それ", marked: [], plain: ["that"] }] } })).not.toBe(plain);
  });

  test("counts the glossary a scan's context carries, and any beside it, as the translator may put it either way", async () => {
    const entry = { ja: "それ", en: "that", note: null };
    const withLines = await key("それで", "llm", { context: context(["まえ"]) });
    expect(await key("それで", "llm", { context: { ...context(["まえ"]), glossary: [entry] } })).not.toBe(withLines);
    expect(await key("それで", "llm", { context: context(["まえ"]), reference: { glossary: [entry] } })).not.toBe(withLines);
  });
});

describe("with the language model", () => {
  interface Message { role: string; content: string }
  let asked: Message[][] = [];
  const model = Bun.serve({
    port: 0,
    async fetch(request) {
      // Only what an OpenAI-compatible server answers: anything else (the Ollama probe's /api/version) is a 404, as a
      // real one would say, not an error thrown here into whatever test is running
      if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response("no", { status: 404 });
      const body = (await request.json()) as { messages: Message[]; response_format: { json_schema: { schema: { required: string[] } } } };
      asked.push(body.messages);
      const keys = body.response_format.json_schema.schema.required;
      return Response.json({ choices: [{ message: { content: JSON.stringify(Object.fromEntries(keys.map((k) => [k, `English ${asked.length}`]))) } }] });
    },
  });
  afterAll(() => model.stop(true));
  beforeEach(() => {
    asked = [];
    holdSetting("LLM_URL", `http://127.0.0.1:${model.port}/v1`);
    runtimeSettings.preferredTranslationEngine = "llm";
  });
  afterEach(() => {
    db.delete(glossaryTerms).run();
  });

  test("the scans before are a question it has answered, with their English, and the series' notes are in the system message", async () => {
    const address = "https://manga.example/series/20/chapter-3";
    const [s] = await db.insert(series).values({ title: "A series" }).returning();
    const [c] = await db.insert(chapters).values({ seriesId: s!.id, title: "Chapter 3" }).returning();
    await db.insert(workspaces).values({ name: "import", sourceUrl: address, chapterId: c!.id });
    SeriesNotesStore.replace(s!.id, { notes: "Hana is a girl.", characters: [], terms: [] });

    const me = await contributor();
    await scan(me.key, "おはよう", address);
    await scan(me.key, "元気？", address);
    asked = [];
    await scan(me.key, "うん", address);

    const [system, question, answer, page] = asked[0]!;
    expect(asked[0]).toHaveLength(4);
    expect(system!.content).toContain("Hana is a girl.");
    expect([question!.role, answer!.role, page!.role]).toEqual(["user", "assistant", "user"]);
    expect(question!.content).toContain("\"01\": \"おはよう\"");
    expect(question!.content).toContain("\"02\": \"元気？\"");
    expect(answer!.content).toContain("\"01 おはよう\": \"English 1\"");
    expect(answer!.content).toContain("\"02 元気？\": \"English 2\"");
    expect(page!.content).toContain("\"03\": \"うん\"");
  });

  test("a scan alone is asked exactly as before: the system message and its text", async () => {
    const me = await contributor();
    await scan(me.key, "ひとり", null);
    expect(asked[0]!.map((message) => message.role)).toEqual(["system", "user"]);
  });
});
