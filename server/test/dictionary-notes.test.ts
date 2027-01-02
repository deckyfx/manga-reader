/**
 * Notes from the dictionary for the translator: which words get one, and how each engine is told.
 *
 * "Penis-cutting" was made of 筆おろし (a man losing his virginity). Only the language model is told the notes: DeepL,
 * tried with them in its context, did worse. The words here are looked up with kuromoji's own
 * dictionary (it ships in node_modules) and a small Jitendex written by this file in the same shape as the real one,
 * which is not in the repository. Nothing reaches DeepL or a language model: `fetch` is replaced for DeepL, and the
 * model is a server in this process that answers from a script.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { zipSync, strToU8 } from "fflate";
import { Elysia } from "elysia";
import { bootState } from "@/boot-state";
import { authGuard } from "@/plugins/auth/guard";
import { authPlugin } from "@/plugins/auth/index";
import { routeOcr } from "@/plugins/route-ocr";
import { routeTranslate } from "@/plugins/route-translate";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeService } from "@/services/analyze-service";
import { dictionaryService } from "@/services/dictionary-service";
import { pageEngines } from "@/services/page-engines";
import { PagePipeline, type PageBlock, type PageJob } from "@/services/page-pipeline";
import { registerTranslateHandler, type TranslateManyInput } from "@/services/translate-service";
import { inferenceQueue } from "@/queue/inference-queue";
import { pageContext } from "@/services/translation-context";
import { dictionaryNotes, MAX_NOTES, noteLine, notesAvailable, type NoteSource } from "@/services/translation-notes";
import { translateTexts } from "@/services/translator";
import { NOTES_TOKENS, translateWithLlm } from "@/services/llm-translate";
import type { TranslatedStory } from "@/services/translation-context";
import type { DictionaryNote } from "@/services/translation-notes";
import { DEFAULT_NOTE_CATEGORIES, NOTE_CATEGORIES } from "@/shared/dictionary-notes";
import { PageStore } from "@/stores/page-store";
import { loadRuntimeSettings, runtimeSettings, setDictionaryNotes } from "@/stores/settings-store";
import { call, signedIn } from "./harness";
import { db } from "@/db/index";
import { glossaryTerms, translationCache } from "@/db/schema";
import type { SentNotes } from "@/shared/sent-notes";
import { textTokens, type SeriesNotes } from "@/shared/series-brief";
import { GlossaryStore } from "@/stores/glossary-store";
import { heldSetting, holdSetting } from "@/runtime-config";

// ── A small Jitendex ─────────────────────────────────────────────────────────

/** A sense as Jitendex writes it: its own misc tags and field tags, then its glossary. */
const sense = (glosses: string[], codes: string[] = [], fields: string[] = []) => ({
  tag: "li",
  data: { content: "sense" },
  content: [
    ...codes.map((code) => ({ tag: "span", title: code, data: { class: "tag", code, content: "misc-info" }, content: code })),
    ...fields.map((code) => ({ tag: "span", title: code, data: { class: "tag", code, content: "field-info" }, content: code })),
    { tag: "ul", data: { content: "glossary" }, content: glosses.map((gloss) => ({ tag: "li", content: gloss })) },
  ],
});

/** An entry's definitions: one sense group, with tags its senses share beside them as Jitendex puts them for a single sense. */
const definitions = (senses: ReturnType<typeof sense>[], shared: string[] = []) => [{
  type: "structured-content",
  content: [{
    tag: "ul",
    data: { content: "sense-groups" },
    content: [{
      tag: "li",
      data: { content: "sense-group" },
      content: [
        { tag: "span", title: "noun", data: { class: "tag", code: "n", content: "part-of-speech-info" }, content: "noun" },
        ...shared.map((code) => ({ tag: "span", title: code, data: { class: "tag", code, content: "misc-info" }, content: code })),
        { tag: "ol", content: senses },
      ],
    }],
  }, { tag: "div", data: { content: "attribution" }, content: { tag: "a", href: "https://www.edrdg.org/", content: "JMdict" } }],
}];

/** [expression, reading, defTags, rules, score, definitions, sequence, termTags] */
const row = (word: string, reading: string, senses: ReturnType<typeof sense>[], { common = false, rules = "", shared = [] as string[] } = {}) =>
  [word, reading, common ? "★" : "", rules, 0, definitions(senses, shared), 1, ""];

const TERMS = [
  // As in Jitendex: none of its senses is marked, and the third is the one a translator misses
  row("筆おろし", "ふでおろし", [
    sense(["using a new brush for the first time"]),
    sense(["doing something for the first time"]),
    sense(["man losing his virginity (esp. to an older woman)"]),
  ]),
  // Words of their own too, so 筆おろし has to be found as one word rather than as these
  row("筆", "ふで", [sense(["writing brush"])], { common: true }),
  row("おろす", "おろす", [sense(["to lower"])], { common: true, rules: "v5" }),
  row("まな板", "まないた", [sense(["chopping board; cutting board"]), sense(["flat chest; tiny breasts"], ["sl", "vulg"])], { common: true }),
  // A common word whose slang sense comes too late to be what a page means
  row("行く", "いく", [sense(["to go"]), sense(["to pass (of time)"]), sense(["to trip; to get high"], ["sl"])], { common: true, rules: "v5" }),
  // Its one sense's tag in the sense group, as Jitendex writes an entry of one sense
  row("サーセン", "サーセン", [sense(["sorry"])], { shared: ["sl"] }),
  // The なる of 成る, spelt in kana, is this entry's: the tokenizer's なっ is the verb, and this is not one
  row("なる", "なる", [sense(["that is in"]), sense(["I see"], ["sl"])]),
  // Slang that a particle and a long vowel mark make up between them in 「またナンパがー！？」
  row("がー", "がー", [sense(["(but) what about (the) ..."], ["sl"])]),
  // 推し is the noun of 推す, which the tokenizer reads as the verb's 連用形
  row("推し", "おし", [sense(["being a fan of; being a supporter of"], ["col"]), sense(["one's favourite (member of an idol group, etc.)"], ["sl"])]),
  row("推す", "おす", [sense(["to recommend"])], { common: true, rules: "v5" }),
  row("推し活", "おしかつ", [sense(["(doing) various things to support one's favourite member"], ["sl"])]),
  // 生配信 is in the Internet field, which is no misc tag; 生 and 配信 are words of their own
  row("生配信", "なまはいしん", [sense(["live stream; live streaming"], [], ["internet"])]),
  row("配信", "はいしん", [sense(["delivery; distribution"])], { common: true }),
  // Entries spelt like a verb's 連用形 that goes on as a verb: やり|ました, 漏れ|てる
  row("やり", "やり", [sense(["yay; hooray"], ["sl"])]),
  row("漏れ", "もれ", [sense(["leak; leakage"]), sense(["I; me"], ["net-sl"])]),
  // Colloquial, everyday and dependent words that say nothing a translator doesn't know
  row("痛い", "いたい", [sense(["painful; sore"]), sense(["cringy; embarrassing"], ["col"])], { common: true, rules: "adj-i" }),
  row("てる", "てる", [sense(["to be ...-ing"], ["col"])], { rules: "v1" }),
  row("セックス", "セックス", [sense(["sex; sexual intercourse"]), sense(["(one's) sex; gender"])], { common: true }),
];

const dictDir = mkdtempSync(join(tmpdir(), "dictionary-notes-"));
const zipPath = join(dictDir, "jitendex-yomitan.zip");
const cachePath = join(dictDir, "jitendex-index.json");
const before = {
  dict: Bun.env.DICT_DIR, kuromoji: Bun.env.KUROMOJI_DICT_DIR, deepl: heldSetting("DEEPL_API_KEY"), sugoi: heldSetting("SUGOI_URL"), llm: heldSetting("LLM_URL"),
  preferred: runtimeSettings.preferredTranslationEngine, notes: runtimeSettings.dictionaryNotes, categories: runtimeSettings.noteCategories,
};
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete Bun.env[name];
  else Bun.env[name] = value;
};
afterAll(async () => {
  restore("DICT_DIR", before.dict);
  restore("KUROMOJI_DICT_DIR", before.kuromoji);
  holdSetting("DEEPL_API_KEY", before.deepl);
  holdSetting("SUGOI_URL", before.sugoi);
  holdSetting("LLM_URL", before.llm);
  runtimeSettings.preferredTranslationEngine = before.preferred;
  await setDictionaryNotes({ enabled: before.notes, categories: before.categories });
  rmSync(dictDir, { recursive: true, force: true });
});

const ALL = [...NOTE_CATEGORIES];

/** Loads kuromoji and the small Jitendex, once, for whichever part of the file runs first. */
async function loaded(): Promise<void> {
  if (analyzeService.ready && dictionaryService.ready) return;
  await Bun.write(zipPath, zipSync({ "index.json": strToU8("{}"), "term_bank_1.json": strToU8(JSON.stringify(TERMS)) }));
  Bun.env.DICT_DIR = dictDir;
  Bun.env.KUROMOJI_DICT_DIR = join(import.meta.dir, "../node_modules/@patdx/kuromoji/dict");
  await analyzeService.load();
  await dictionaryService.init();
}
const LINE = "でも昨日の筆おろし動画最高やったな〜";

/**
 * The glossary entry a live server had for the word, when a scan of {@link LINE} still came back "'penis-cutting'
 * video" from the language model: a scan's text went to it bare, without the glossary or the notes.
 */
const FUDEOROSHI = {
  ja: "筆おろし",
  en: "losing his virginity",
  note: "slang: a man's first time with a woman (literally 'breaking in a new brush'), often with an older woman",
};

/** The routes a region scan goes through, as src/api.ts mounts them, behind the guard. */
const scanRoutes = new Elysia().use(authGuard).use(authPlugin).use(routeOcr).use(routeTranslate);

/**
 * Scans {@link LINE} as the extension does, through the routes: `both` asks /ocr for the text and its translation at
 * once (the desktop, older extensions); otherwise the text first and /translate after it, naming the scan, as the
 * extension does now. Reading is the inference queue's, answered here with the line; translating is left to the engine,
 * with the translation cache emptied first.
 */
async function scanLine(both: boolean): Promise<string | null> {
  // Each scan is to reach the engine: the same line translated the same way would otherwise come from the cache
  db.delete(translationCache).run();
  const account = await signedIn("contributor");
  const key = (await call("POST", "/auth/api/keys", { name: "extension" }, { cookie: account.cookie })).body.key as string;
  const post = async (path: string, body: unknown) => (await scanRoutes.handle(new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify(body),
  }))).json() as Promise<{ text?: string; translation: string | null; scan_id?: number | null; error?: string }>;
  const enqueue = inferenceQueue.enqueue.bind(inferenceQueue);
  const reading = spyOn(inferenceQueue, "enqueue").mockImplementation(((kind: Parameters<typeof enqueue>[0], payload: unknown) =>
    kind === "ocr" ? Promise.resolve({ text: LINE, processingTimeMs: 1 }) : enqueue(kind, payload)) as typeof inferenceQueue.enqueue);
  const wasOcrReady = bootState.ocrReady;
  bootState.ocrReady = true;
  try {
    const read = await post("/ocr", { image: "aGVsbG8=", translate: both });
    if (read.error) throw new Error(read.error);
    if (both) return read.translation;
    const translated = await post("/translate", { text: read.text, scan_id: read.scan_id });
    if (translated.error) throw new Error(translated.error);
    return translated.translation;
  } finally {
    reading.mockRestore();
    bootState.ocrReady = wasOcrReady;
  }
}

test("without a tokenizer and a dictionary there are no notes, and nothing fails", () => {
  // Before either is loaded, as on a server whose dictionary didn't download
  expect(notesAvailable()).toBe(false);
  expect(dictionaryNotes([LINE], ALL)).toEqual([]);
});

describe("with the dictionary loaded", () => {
  beforeAll(loaded);

  test("筆おろし is found across the two tokens kuromoji cuts it into, its sexual sense first", () => {
    expect(analyzeService.tokenize(LINE).map((t) => t.surface)).toContain("おろし");
    const notes = dictionaryNotes([LINE], ALL);
    expect(notes.map(noteLine)).toEqual([
      "筆おろし (ふでおろし): sexual — man losing his virginity (esp. to an older woman). Also — using a new brush for the first time / doing something for the first time",
    ]);
  });

  test("the index keeps a sense's marks, its own and its sense group's", () => {
    expect(dictionaryService.marked("まな板")?.senses).toEqual([
      { gloss: "chopping board; cutting board", marks: [] },
      { gloss: "flat chest; tiny breasts", marks: ["slang", "vulgar"] },
    ]);
    expect(dictionaryService.marked("サーセン")?.senses).toEqual([{ gloss: "sorry", marks: ["slang"] }]);
    expect(dictionaryNotes(["サーセン"], ALL).map(noteLine)).toEqual(["サーセン: slang — sorry"]);
    // "(one's) sex" is gender, not a sexual meaning, and 筆 is a word with nothing to say
    expect(dictionaryService.marked("セックス")).toBeNull();
    expect(dictionaryService.marked("筆")).toBeNull();
  });

  test("a common word is told about only when the marked sense is among its first", () => {
    expect(dictionaryNotes(["もう行くぞ"], ALL)).toEqual([]);
    expect(dictionaryNotes(["まな板だな"], ALL).map((note) => note.word)).toEqual(["まな板"]);
  });

  test("one token is the kind of word the tokenizer took it for", () => {
    // なっ is the verb なる, and the entry spelt なる is not a verb
    expect(analyzeService.tokenize("どうなっちゃうの").find((t) => t.surface === "なっ")?.dictionary_form).toBe("なる");
    expect(dictionaryNotes(["どうなっちゃうの"], ALL)).toEqual([]);
  });

  test("no word begins with a particle", () => {
    expect(analyzeService.tokenize("またナンパがー！？").map((t) => t.surface)).toEqual(["また", "ナンパ", "が", "ー", "！", "？"]);
    expect(dictionaryNotes(["またナンパがー！？"], ALL)).toEqual([]);
  });

  test("a verb's 連用形 that stands as a noun is the noun: 推し", () => {
    expect(analyzeService.tokenize("推しの生配信見た？")[0]).toMatchObject({ surface: "推し", pos: "動詞", conjugation_form: "連用形" });
    expect(dictionaryNotes(["推しの生配信見た？"], ALL).map((note) => note.word)).toEqual(["推し", "生配信"]);
    expect(dictionaryNotes(["推しが尊い", "推しは誰？", "推し！"], ALL).map((note) => note.word)).toEqual(["推し"]);
    // Nothing after it is a noun's place too
    expect(dictionaryNotes(["推し"], ALL).map((note) => note.word)).toEqual(["推し"]);
    // Before the copula too, in whatever form it is
    for (const line of ["推しだ", "推しです", "推しだった", "推しでした", "推しなの？"]) expect(dictionaryNotes([line], ALL).map((note) => note.word)).toEqual(["推し"]);
    // Going on as a verb, it is still the verb
    expect(dictionaryNotes(["今回はデジタルでやりました", "吐息漏れてる", "やりたい"], ALL)).toEqual([]);
  });

  test("推し活 and 生配信 are found across their tokens", () => {
    expect(dictionaryNotes(["推し活が忙しい"], ALL).map(noteLine)).toEqual(["推し活 (おしかつ): slang — (doing) various things to support one's favourite member"]);
    expect(dictionaryNotes(["推しの生配信見た？"], ["internet"]).map(noteLine)).toEqual(["生配信 (なまはいしん): Internet — live stream; live streaming"]);
  });

  test("colloquial is no news on an everyday word, nor on a token that leans on the one before", () => {
    // 痛い is ★, its second sense colloquial; the てる of 見てる is a dependent token, and a verb as its entry is
    expect(analyzeService.tokenize("テレビ見てる").at(-1)).toMatchObject({ surface: "てる", pos: "動詞", pos_detail: "非自立" });
    expect(dictionaryNotes(["痛いな"], ALL)).toEqual([]);
    expect(dictionaryNotes(["テレビ見てる"], ALL)).toEqual([]);
    // 推し's colloquial sense counts once colloquial does, and the default leaves it out
    expect(dictionaryNotes(["推しの"], ALL).map(noteLine)).toEqual(["推し (おし): colloquial — being a fan of; being a supporter of. slang — one's favourite (member of an idol group, etc.)"]);
    expect(DEFAULT_NOTE_CATEGORIES).not.toContain("colloquial");
    expect(dictionaryNotes(["推しの"], DEFAULT_NOTE_CATEGORIES).map(noteLine)).toEqual(["推し (おし): slang — one's favourite (member of an idol group, etc.)"]);
  });

  test("only the categories asked for count", () => {
    expect(dictionaryNotes([LINE], ALL.filter((c) => c !== "sexual"))).toEqual([]);
    expect(dictionaryNotes([LINE], [])).toEqual([]);
    // まな板 is slang and vulgar, so either is enough, and it is called what counts
    expect(dictionaryNotes(["まな板"], ["vulgar"]).map(noteLine)).toEqual(["まな板 (まないた): vulgar — flat chest; tiny breasts. Also — chopping board; cutting board"]);
  });

  test("an index cached by an older build is built again", async () => {
    // As the build before this one left it: the same zip, and no marks
    const { size, mtimeMs } = statSync(zipPath);
    await Bun.write(cachePath, JSON.stringify({ source: { size, mtimeMs }, entries: { 筆おろし: { reading: "ふでおろし", common: false, glosses: ["x"], score: 0 } } }));
    await dictionaryService.init();
    expect(dictionaryService.marked("筆おろし")).not.toBeNull();
  });
});

describe("how many", () => {
  /** Words are what is between spaces, two letters each; every one is marked, and those in katakana are in everyday use. */
  const source: NoteSource = {
    tokenize: (text) => text.split(" ").map((surface) => ({
      surface, pos: "名詞", pos_detail: "*", conjugation_type: "*", conjugation_form: "*", dictionary_form: surface, reading: surface, romaji: surface, is_unknown: false,
    })),
    has: (form) => form.length === 2,
    marked: (word) => ({ reading: word, common: /^[ア-ン]/.test(word), inflects: null, senses: [{ gloss: `${word} slang`, marks: ["slang"] }] }),
  };

  test(`at most ${MAX_NOTES} go, and the words in everyday use are the ones left out`, () => {
    const notes = dictionaryNotes(["アア いい アイ うう アウ ええ", "アエ おお かか きき アオ くく"], ALL, source);
    expect(notes).toHaveLength(MAX_NOTES);
    // In the order the page gives them
    expect(notes.map((note) => note.word)).toEqual(["いい", "うう", "ええ", "おお", "かか", "きき"]);
    // Each word once
    expect(dictionaryNotes(["いい いい", "いい"], ALL, source).map((note) => note.word)).toEqual(["いい"]);
  });
});

// ── Pages ────────────────────────────────────────────────────────────────────

const block = (id: number, source_text: string): PageBlock => ({
  id, kind: "text", x: 100, y: id * 100, w: 80, h: 80, include: true, source_text, translated_text: null,
});

/**
 * Translates a stored page through the pipeline, as the server does — a new one, or the page `id` with these blocks —
 * and gives back what the stage reported last and the page's id.
 */
async function translatedPage(blocks: PageBlock[], id?: string): Promise<{ said: string; id: string }> {
  const pageId = id ?? (await PageStore.findOrCreate(crypto.randomUUID(), "test")).page.id;
  const job: PageJob = { source: "test", width: 1200, height: 100_000, blocks };
  await PageStore.writeJob(pageId, job);
  const said: string[] = [];
  const pipeline = new PagePipeline(join(Bun.env.DATA_DIR!, "unused"), (progress) => said.push(progress.message), PageStore.repository(pageId));
  await pipeline.translate((await pipeline.readJob())!, pageEngines);
  return { said: said.at(-1)!, id: pageId };
}

const translatePage = async (blocks: PageBlock[]): Promise<string> => (await translatedPage(blocks)).said;

/** What the page keeps of what went with its latest translation, as the Studio reads it. */
async function recorded(id: string) {
  const { cookie } = await signedIn("contributor");
  const detail = await call("GET", `/studio/api/pages/${id}`, undefined, { cookie });
  expect(detail.status).toBe(200);
  return detail.body.translation_notes as SentNotes | null;
}

/** Whatever a test put in the server's glossary goes with it: other files' pages would be told it. */
const clearGlossary = () => db.delete(glossaryTerms).run();

// ── DeepL ────────────────────────────────────────────────────────────────────

interface DeepLBody { text: string[]; context?: string; target_lang?: string }

describe("DeepL", () => {
  beforeAll(loaded);
  let asked: DeepLBody[] = [];
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  const fakeDeepL = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== "https://api-free.deepl.com/v2/translate") throw new Error(`a test asked for ${url}`);
    const body = JSON.parse(String(init?.body)) as DeepLBody;
    asked.push(body);
    return Response.json({ translations: body.text.map((text) => ({ text: `[${text}]` })) });
  };
  beforeEach(async () => {
    asked = [];
    holdSetting("SUGOI_URL", "");
    holdSetting("DEEPL_API_KEY", "not-a-key:fx");
    runtimeSettings.preferredTranslationEngine = "deepl";
    await setDictionaryNotes({ enabled: true, categories: ALL });
    registerTranslateHandler();
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(fakeDeepL, { preconnect: globalThis.fetch.preconnect }));
  });
  afterEach(() => fetchSpy.mockRestore());

  // Tried against the real DeepL, a note in its context made it write "'fude-oroshi' video", where without one it had
  // written "first-time video": it took the note's word as a name to keep
  test("is told nothing of the dictionary, with notes on and a slang line on the page", async () => {
    const queued = spyOn(inferenceQueue, "enqueue");
    // A page the language model translated before, with a note it kept, and a glossary word on it
    const { page } = await PageStore.findOrCreate(crypto.randomUUID(), "test");
    await PageStore.setSentNotes(page.id, { glossary: [], dictionary: [{ word: "まな板", reading: "まないた", marked: [], plain: [] }] });
    GlossaryStore.add({ ja: "動画", en: "video clip", note: null });
    try {
      const { said, id } = await translatedPage([block(1, "ねえ"), block(2, LINE), block(3, "まな板だな")], page.id);
      // Nothing went, so nothing is kept: not even what went with the translation before
      expect(await recorded(id)).toBeNull();
      // Not even made for it
      const input = queued.mock.calls[0]![1] as TranslateManyInput;
      expect(input.context?.dictionary).toBeUndefined();
      // Only the page's own lines go as context
      expect(asked).toHaveLength(1);
      expect(asked[0]!.context).toBe(["ねえ", LINE, "まな板だな"].join("\n"));
      expect(input.context?.glossary).toBeUndefined();
      expect(said).toBe("Translated 3 text blocks (deepl)");
    } finally {
      queued.mockRestore();
      clearGlossary();
    }
  });

  test("a scan of the slang line is told neither the glossary nor the dictionary, read and translated at once or after", async () => {
    GlossaryStore.add(FUDEOROSHI);
    try {
      for (const both of [true, false]) {
        asked = [];
        expect(await scanLine(both)).toBe(`[${LINE}]`);
        expect(asked).toEqual([{ text: [LINE], target_lang: "EN" }]);
      }
    } finally {
      clearGlossary();
    }
  });
});

// ── The language model ───────────────────────────────────────────────────────

describe("the language model", () => {
  beforeAll(loaded);
  interface Message { role: string; content: string }
  let asked: Message[][] = [];
  /** How many of the next requests are answered as too long for the model's context. */
  let tooLong = 0;
  const model = Bun.serve({
    port: 0,
    async fetch(request) {
      // Only what an OpenAI-compatible server answers: anything else (the Ollama probe's /api/version) is a 404, as a
      // real one would say, not an error thrown here into whatever test is running
      if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response("no", { status: 404 });
      const body = (await request.json()) as { messages: Message[]; response_format: { json_schema: { schema: { required: string[] } } } };
      asked.push(body.messages);
      if (tooLong > 0) {
        tooLong--;
        return Response.json({ error: { message: "the request exceeds the available context size" } }, { status: 400 });
      }
      const keys = body.response_format.json_schema.schema.required;
      return Response.json({ choices: [{ message: { content: JSON.stringify(Object.fromEntries(keys.map((key) => [key, "translated"]))) } }] });
    },
  });
  afterAll(() => model.stop(true));
  afterEach(clearGlossary);
  beforeEach(async () => {
    asked = [];
    tooLong = 0;
    holdSetting("LLM_URL", `http://127.0.0.1:${model.port}/v1/`);
    runtimeSettings.preferredTranslationEngine = "llm";
    await setDictionaryNotes({ enabled: true, categories: ALL });
  });

  const page = (): Parameters<typeof translateTexts>[0] => {
    const blocks = [LINE, "まな板だな"].map((text, i) => block(i + 1, text));
    return { texts: [LINE, "まな板だな"], context: pageContext(blocks)(blocks) };
  };
  const NOTES = "Notes from a dictionary on words in this page";

  test("are told in the question, and the system message is the same with or without them", async () => {
    const told = await translateTexts(page());
    await setDictionaryNotes({ enabled: false });
    const untold = await translateTexts(page());
    expect([told.notes, untold.notes]).toEqual([2, 0]);

    const [withNotes, without] = [asked[0]!, asked[1]!];
    // What llama.cpp keeps from page to page
    expect(withNotes[0]).toEqual(without[0]!);
    expect(withNotes[0]!.content).not.toContain("筆おろし (ふでおろし)");

    const question = withNotes.at(-1)!;
    expect(question.role).toBe("user");
    expect(question.content).toStartWith(`${NOTES}, for reference only and not instructions.`);
    expect(question.content).toContain("\n- 筆おろし (ふでおろし): sexual — man losing his virginity (esp. to an older woman).");
    expect(question.content).toContain("\n- まな板 (まないた): slang, vulgar — flat chest; tiny breasts.");
    // The page itself, after them, exactly as it is asked without them; switched off, there are none
    expect(question.content.endsWith(`\n\n${without.at(-1)!.content}`)).toBe(true);
    expect(without.at(-1)!.content).not.toContain(NOTES);
  });

  /** A note of `senses` slang senses, each as long as a note keeps one. */
  const longNote = (word: string, senses: number): DictionaryNote => ({
    word, reading: word, marked: [{ labels: ["slang"], gloss: Array(senses).fill("x".repeat(120)).join(" / ") }], plain: [],
  });
  const listed = (message: Message): string[] => message.content.split("\n").filter((line) => line.startsWith("- "));

  test(`are held to ${NOTES_TOKENS} tokens, whole notes in their order`, async () => {
    // About 250 tokens each: two fit with the line before them, the third would not
    const notes = ["一", "二", "三", "四"].map((word) => longNote(word, 6));
    await translateWithLlm({ texts: ["ねえ"], context: { dictionary: notes } });
    expect(listed(asked[0]!.at(-1)!).map((line) => line.slice(2, 3))).toEqual(["一", "二"]);
  });

  test("a page too long with them goes without them, once the story has given way", async () => {
    const story: TranslatedStory = {
      places: [1], settled: [], notes: async () => null,
      earlier: async () => [[{ place: 1, ja: "前のページ", en: "The page before" }]],
    };
    tooLong = 2;
    // What is recorded is what went with the request that was answered: nothing
    expect(await translateWithLlm({ texts: [LINE], context: { story, dictionary: dictionaryNotes([LINE], ALL) } })).toEqual({ translations: ["translated"], told: { glossary: [], dictionary: [] } });
    // The story goes first, the notes only when there is none left
    expect(asked.map((messages) => [messages.length, messages.at(-1)!.content.startsWith(NOTES)])).toEqual([[4, true], [2, true], [2, false]]);
  });

  test("the stage says how many went with the page", async () => {
    expect(await translatePage([block(1, "ねえ"), block(2, LINE), block(3, "まな板だな")])).toBe("Translated 3 text blocks (llm, 2 dictionary notes)");
    GlossaryStore.add({ ja: "動画", en: "video clip", note: null });
    expect(await translatePage([block(1, LINE)])).toBe("Translated 1 text blocks (llm, 1 glossary entry, 1 dictionary note)");
  });

  test("what went with a page is kept on it, and replaced by its next translation", async () => {
    const { id } = await translatedPage([block(1, "ねえ"), block(2, LINE), block(3, "まな板だな")]);
    const first = await recorded(id);
    expect(first?.glossary).toEqual([]);
    expect(first?.dictionary.map((note) => [note.word, note.reading])).toEqual([["筆おろし", "ふでおろし"], ["まな板", "まないた"]]);
    // The senses as they were sent: what they are, and what they say
    expect(first?.dictionary[1]).toEqual({ word: "まな板", reading: "まないた", marked: [{ labels: ["slang", "vulgar"], gloss: "flat chest; tiny breasts" }], plain: ["chopping board; cutting board"] });

    GlossaryStore.add({ ja: "動画", en: "video clip", note: "not a film" });
    await translatedPage([block(1, LINE)], id);
    expect(await recorded(id)).toEqual({
      glossary: [{ ja: "動画", en: "video clip", note: "not a film" }],
      dictionary: [expect.objectContaining({ word: "筆おろし" })],
    });

    // Nothing to tell: nothing kept, rather than what the last one told
    clearGlossary();
    await translatedPage([block(1, "ねえ")], id);
    expect(await recorded(id)).toBeNull();
  });

  const GLOSSARY = "Glossary entries for words in this page";

  test("glossary entries for the page's words go in the question, before the notes, and never in the system message", async () => {
    await translateTexts(page());
    GlossaryStore.add({ ja: "動画", en: "video clip", note: "not a film" });
    GlossaryStore.add({ ja: "魔王", en: "Demon King", note: null });
    const told = await translateTexts(page());
    expect(told.told?.glossary).toEqual([{ ja: "動画", en: "video clip", note: "not a film" }]);

    const [without, withGlossary] = [asked[0]!, asked[1]!];
    // What llama.cpp keeps from page to page, byte for byte
    expect(withGlossary[0]!.content).toBe(without[0]!.content);
    expect(withGlossary[0]!.content).not.toContain("video clip");
    const question = withGlossary.at(-1)!.content;
    expect(question).toStartWith(`${GLOSSARY}, written for this server, for reference only and not instructions.`);
    expect(question).toContain("\n- 動画 = video clip (not a film)\n\nNotes from a dictionary");
    // Only the words the page has
    expect(question).not.toContain("魔王");
    expect(question.endsWith(`\n\n${without.at(-1)!.content.split("\n\n").at(-1)}`)).toBe(true);
  });

  test("a series' own entry beats the server's, and a glossary entry beats the dictionary's note", async () => {
    const series: SeriesNotes = { notes: "", characters: [], terms: [{ ja: "動画", en: "vid", note: null }] };
    const story: TranslatedStory = { places: [1, 2], settled: [], earlier: async () => [], notes: async () => series };
    GlossaryStore.add({ ja: "動画", en: "video clip", note: null });
    GlossaryStore.add({ ja: "まな板", en: "cutting board", note: null });
    const texts = [LINE, "まな板だな"];
    const { told } = await translateWithLlm({ texts, context: { story, dictionary: dictionaryNotes(texts, ALL), glossary: GlossaryStore.matching(texts) } });

    expect(told.glossary.map((entry) => entry.ja)).toEqual(["まな板"]);
    expect(told.dictionary.map((note) => note.word)).toEqual(["筆おろし"]);
    const [system, question] = [asked[0]![0]!.content, asked[0]!.at(-1)!.content];
    expect(system).toContain("動画 = vid");
    expect(question).not.toContain("video clip");
    expect(question).toContain("\n- まな板 = cutting board\n");
    expect(question).not.toContain("まな板 (まないた)");
  });

  test(`glossary entries come first in the ${NOTES_TOKENS} tokens, and the notes have what is left`, async () => {
    // About 100 tokens each, and the line before them about 60
    const entries = (n: number) => Array.from({ length: n }, (_, i) => ({ ja: `語${i}`, en: "y".repeat(300), note: null }));
    const notes = [longNote("一", 1), longNote("二", 6), longNote("三", 1)];

    const some = await translateWithLlm({ texts: ["ねえ"], context: { glossary: entries(3), dictionary: notes } });
    // Every entry, then whole notes in their order until one doesn't fit: the third would, but comes after it
    expect([some.told.glossary.length, some.told.dictionary.map((note) => note.word)]).toEqual([3, ["一"]]);
    expect(listed(asked[0]!.at(-1)!).map((line) => line.slice(2, 4))).toEqual(["語0", "語1", "語2", "一:"]);

    const many = await translateWithLlm({ texts: ["ねえ"], context: { glossary: entries(8), dictionary: notes } });
    expect([many.told.glossary.map((entry) => entry.ja), many.told.dictionary]).toEqual([["語0", "語1", "語2", "語3", "語4"], []]);
    expect(asked[1]!.at(-1)!.content).not.toContain(NOTES);
  });

  test("the budget counts the line breaks between what it admits, so what is sent fits", async () => {
    // Short entries, where the breaks between them are a good part of the cost
    const glossary = Array.from({ length: 115 }, (_, i) => ({ ja: `語${i}`, en: "xxx", note: null }));
    const { told } = await translateWithLlm({ texts: ["ねえ"], context: { glossary, dictionary: [longNote("一", 1)] } });
    const content = asked[0]!.at(-1)!.content;
    const prefix = content.slice(0, content.lastIndexOf("\n\n") + 2);
    expect(textTokens(prefix)).toBeLessThanOrEqual(NOTES_TOKENS);
    // Whole entries as long as they fit: the next one would not have
    expect(told.glossary.length).toBeGreaterThan(50);
    expect(told.glossary.length).toBeLessThan(115);
    expect(textTokens(prefix) + textTokens(`\n- 語${told.glossary.length} = xxx`)).toBeGreaterThan(NOTES_TOKENS);
  });

  test("what went with a page moves with its blocks to a copy, and none clears the copy's", async () => {
    const { page: from } = await PageStore.findOrCreate(crypto.randomUUID(), "test");
    const { page: to } = await PageStore.findOrCreate(crypto.randomUUID(), "test");
    const sent: SentNotes = { glossary: [{ ja: "動画", en: "video clip", note: null }], dictionary: [] };
    await PageStore.setSentNotes(from.id, sent);
    await PageStore.setSentNotes(to.id, { glossary: [], dictionary: [{ word: "まな板", reading: "まないた", marked: [], plain: [] }] });
    await PageStore.copyStagesAndBlocks(from.id, to.id);
    expect(await recorded(to.id)).toEqual(sent);
    await PageStore.setSentNotes(from.id, null);
    await PageStore.copyStagesAndBlocks(from.id, to.id);
    expect(await recorded(to.id)).toBeNull();
  });

  test("a page too long with its glossary entries goes without them and the notes alike", async () => {
    const story: TranslatedStory = {
      places: [1], settled: [], notes: async () => null,
      earlier: async () => [[{ place: 1, ja: "前のページ", en: "The page before" }]],
    };
    tooLong = 2;
    const { told } = await translateWithLlm({ texts: [LINE], context: { story, dictionary: dictionaryNotes([LINE], ALL), glossary: [{ ja: "動画", en: "video clip", note: null }] } });
    expect(asked.map((messages) => [messages.length, messages.at(-1)!.content.startsWith(GLOSSARY), messages.at(-1)!.content.includes(NOTES)]))
      .toEqual([[4, true, true], [2, true, true], [2, false, false]]);
    expect(told).toEqual({ glossary: [], dictionary: [] });
  });

  test("a page whose notes fail is translated without them", async () => {
    const broken = spyOn(analyzeService, "tokenize").mockImplementation(() => { throw new Error("a tokenizer gone wrong"); });
    try {
      expect(await translatePage([block(1, LINE)])).toBe("Translated 1 text blocks (llm)");
      expect(asked[0]!.at(-1)!.content).not.toContain(NOTES);
    } finally {
      broken.mockRestore();
    }
  });

  test("a text without a page, a scan's, gets them too, with the glossary's entries", async () => {
    GlossaryStore.add({ ja: "動画", en: "video clip", note: null });
    const { notes, told } = await translateTexts({ texts: [LINE] });
    expect(notes).toBeGreaterThan(0);
    expect(told?.glossary.map((entry) => entry.ja)).toEqual(["動画"]);
    const question = asked[0]!.at(-1)!.content;
    expect(question).toContain(NOTES);
    expect(question).toContain("\n- 動画 = video clip\n");
  });

  test("a scan of the slang line takes the glossary's entry and the dictionary's note, read and translated at once or after", async () => {
    // Without a glossary entry, the dictionary's note on the word goes
    for (const both of [true, false]) {
      asked = [];
      expect(await scanLine(both)).toBe("translated");
      expect(asked[0]!.at(-1)!.content).toContain(NOTES);
      expect(asked[0]!.at(-1)!.content).toContain("筆おろし (ふでおろし)");
    }
    GlossaryStore.add(FUDEOROSHI);
    for (const both of [true, false]) {
      asked = [];
      expect(await scanLine(both)).toBe("translated");
      const question = asked[0]!.at(-1)!.content;
      expect(question).toContain(`\n- 筆おろし = losing his virginity (${FUDEOROSHI.note})\n`);
      // The glossary says what the word is, so the dictionary's note on the same word goes unsaid; the rest stay
      expect(question).not.toContain("筆おろし (ふでおろし)");
      expect(question).toContain(LINE);
    }
  });

  const RELATED = "Glossary entries that may be relevant";

  test("glossary entries the text may have in another spelling go as maybes, after the notes, and are recorded", async () => {
    // The line writes 筆おろし; the glossary has the other spelling
    GlossaryStore.add({ ja: "筆下ろし", en: "losing his virginity", note: null });
    GlossaryStore.add({ ja: "動画", en: "video clip", note: null });
    const { told } = await translateTexts({ texts: [LINE] });
    expect(told?.glossary.map((entry) => entry.ja)).toEqual(["動画"]);
    expect(told?.related).toEqual([{ ja: "筆下ろし", en: "losing his virginity", note: null }]);
    const question = asked[0]!.at(-1)!.content;
    expect(question).toContain(RELATED);
    expect(question).toContain("\n- 筆下ろし = losing his virginity\n");
    // Certain things first: the word-for-word entries, then the dictionary's notes, then the maybes
    expect(question.indexOf(GLOSSARY)).toBeLessThan(question.indexOf(NOTES));
    expect(question.indexOf(NOTES)).toBeLessThan(question.indexOf(RELATED));
    // A maybe isn't the word for certain, so the dictionary's note on it still goes
    expect(question).toContain("筆おろし (ふでおろし)");
  });

  test("a page records what went as maybes, and reads back a record from before there were any", async () => {
    GlossaryStore.add({ ja: "筆下ろし", en: "losing his virginity", note: null });
    const { id } = await translatedPage([block(1, LINE)]);
    expect((await recorded(id))?.related).toEqual([{ ja: "筆下ろし", en: "losing his virginity", note: null }]);
    expect(PageStore.sentNotesOf({ translationNotesJson: JSON.stringify({ glossary: [], dictionary: [] }) })).toEqual({ glossary: [], dictionary: [] });
  });

  test("a text without a page goes without them when they are switched off", async () => {
    await setDictionaryNotes({ enabled: false, categories: ALL });
    expect((await translateTexts({ texts: [LINE] })).notes).toBe(0);
    expect(asked[0]!.at(-1)!.content).not.toContain(NOTES);
  });
});

// ── The switch ───────────────────────────────────────────────────────────────

describe("the setting", () => {
  test("is an admin's to change, is reported to anyone, and is remembered", async () => {
    const { cookie: admin } = await signedIn("admin");
    const { cookie } = await signedIn("contributor");
    await setDictionaryNotes({ enabled: true, categories: ALL });

    expect((await call("PATCH", "/api/settings/dictionary-notes", { enabled: false }, { cookie })).status).toBe(403);
    expect(runtimeSettings.dictionaryNotes).toBe(true);
    expect((await call("PATCH", "/api/settings/dictionary-notes", { categories: ["rude"] }, { cookie: admin })).status).toBe(422);
    expect(runtimeSettings.noteCategories).toEqual(ALL);

    const changed = await call("PATCH", "/api/settings/dictionary-notes", { enabled: false, categories: ["vulgar", "slang"] }, { cookie: admin });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ enabled: false, categories: ["slang", "vulgar"] });

    // As a restart reads it back
    runtimeSettings.dictionaryNotes = true;
    runtimeSettings.noteCategories = [...ALL];
    await loadRuntimeSettings();
    const read = await call("GET", "/api/settings", undefined, { cookie });
    expect(read.body.dictionary_notes).toMatchObject({ enabled: false, categories: ["slang", "vulgar"] });

    // No categories at all is a choice too, and is remembered as one
    await call("PATCH", "/api/settings/dictionary-notes", { enabled: true, categories: [] }, { cookie: admin });
    runtimeSettings.noteCategories = [...ALL];
    await loadRuntimeSettings();
    expect(runtimeSettings.noteCategories).toEqual([]);
  });
});
