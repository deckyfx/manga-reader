/**
 * Notes from the dictionary for the translator: which words get one, and how each engine is told.
 *
 * DeepL made "penis-cutting" of 筆おろし (a man losing his virginity). The words here are looked up with kuromoji's own
 * dictionary (it ships in node_modules) and a small Jitendex written by this file in the same shape as the real one,
 * which is not in the repository. Nothing reaches DeepL or a language model: `fetch` is replaced for DeepL, and the
 * model is a server in this process that answers from a script.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { zipSync, strToU8 } from "fflate";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeService } from "@/services/analyze-service";
import { dictionaryService } from "@/services/dictionary-service";
import { pageEngines } from "@/services/page-engines";
import { PagePipeline, type PageBlock, type PageJob } from "@/services/page-pipeline";
import { registerTranslateHandler } from "@/services/translate-service";
import { pageContext } from "@/services/translation-context";
import { dictionaryNotes, MAX_NOTES, noteLine, noteSentence, notesAvailable, type NoteSource } from "@/services/translation-notes";
import { translateTexts } from "@/services/translator";
import { NOTE_CATEGORIES } from "@/shared/dictionary-notes";
import { PageStore } from "@/stores/page-store";
import { loadRuntimeSettings, runtimeSettings, setDictionaryNotes } from "@/stores/settings-store";
import { call, signedIn } from "./harness";

// ── A small Jitendex ─────────────────────────────────────────────────────────

/** A sense as Jitendex writes it: its own misc tags, then its glossary. */
const sense = (glosses: string[], codes: string[] = []) => ({
  tag: "li",
  data: { content: "sense" },
  content: [
    ...codes.map((code) => ({ tag: "span", title: code, data: { class: "tag", code, content: "misc-info" }, content: code })),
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
  row("セックス", "セックス", [sense(["sex; sexual intercourse"]), sense(["(one's) sex; gender"])], { common: true }),
];

const dictDir = mkdtempSync(join(tmpdir(), "dictionary-notes-"));
const zipPath = join(dictDir, "jitendex-yomitan.zip");
const cachePath = join(dictDir, "jitendex-index.json");
const before = {
  dict: Bun.env.DICT_DIR, kuromoji: Bun.env.KUROMOJI_DICT_DIR, deepl: Bun.env.DEEPL_API_KEY, sugoi: Bun.env.SUGOI_URL, llm: Bun.env.LLM_URL,
  preferred: runtimeSettings.preferredTranslationEngine, notes: runtimeSettings.dictionaryNotes, categories: runtimeSettings.noteCategories,
};
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete Bun.env[name];
  else Bun.env[name] = value;
};
afterAll(async () => {
  restore("DICT_DIR", before.dict);
  restore("KUROMOJI_DICT_DIR", before.kuromoji);
  restore("DEEPL_API_KEY", before.deepl);
  restore("SUGOI_URL", before.sugoi);
  restore("LLM_URL", before.llm);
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
    expect(notes.map(noteSentence)).toEqual([
      "筆おろし (ふでおろし) can be sexual for \"man losing his virginity (esp. to an older woman)\", and can also mean \"using a new brush for the first time\" or \"doing something for the first time\".",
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

// ── DeepL ────────────────────────────────────────────────────────────────────

interface DeepLBody { text: string[]; context?: string }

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
    Bun.env.SUGOI_URL = "";
    Bun.env.DEEPL_API_KEY = "not-a-key:fx";
    runtimeSettings.preferredTranslationEngine = "deepl";
    await setDictionaryNotes({ enabled: true, categories: ALL });
    registerTranslateHandler();
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(fakeDeepL, { preconnect: globalThis.fetch.preconnect }));
  });
  afterEach(() => fetchSpy.mockRestore());

  const block = (id: number, source_text: string): PageBlock => ({
    id, kind: "text", x: 100, y: id * 100, w: 80, h: 80, include: true, source_text, translated_text: null,
  });

  /** Translates a stored page through the pipeline, as the server does, and gives back what the stage reported last. */
  async function translatePage(blocks: PageBlock[], blockIds?: number[]): Promise<string> {
    const { page } = await PageStore.findOrCreate(crypto.randomUUID(), "test");
    const job: PageJob = { source: "test", width: 1200, height: 100_000, blocks };
    PageStore.writeJob(page.id, job);
    const said: string[] = [];
    const pipeline = new PagePipeline(join(Bun.env.DATA_DIR!, "unused"), (progress) => said.push(progress.message), PageStore.repository(page.id));
    await pipeline.translate((await pipeline.readJob())!, pageEngines, blockIds);
    return said.at(-1)!;
  }

  test("the notes follow the page's lines in the context, and the stage says how many went", async () => {
    const said = await translatePage([block(1, "ねえ"), block(2, LINE)]);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.context).toBe([
      "ねえ",
      LINE,
      "",
      "Dictionary notes on words in the text:",
      "筆おろし (ふでおろし) can be sexual for \"man losing his virginity (esp. to an older woman)\", and can also mean \"using a new brush for the first time\" or \"doing something for the first time\".",
    ].join("\n"));
    expect(said).toBe("Translated 2 text blocks (deepl, 1 dictionary note)");
  });

  test("when the page's lines fill the context, they keep it and the notes stay out", async () => {
    // A webtoon strip: far more than the 4,000 characters DeepL is given, every line long and plain
    const filler = Array.from({ length: 80 }, (_, i) => block(i + 1, `${"これは長い説明の文章です".repeat(5)}${i}`));
    const said = await translatePage([...filler, block(81, LINE)], [81]);
    const context = asked[0]!.context!;
    expect(context).not.toContain("Dictionary notes");
    // As much of the page as before there were notes: the lines nearest the one being translated, up to the limit
    expect(context.split("\n")).toContain(LINE);
    expect(context.length).toBeGreaterThan(4000 - 70);
    expect(said).toBe("Translated 1 text blocks (deepl)");
  });

  test("switched off, a page goes without them", async () => {
    await setDictionaryNotes({ enabled: false });
    const said = await translatePage([block(1, LINE)]);
    expect(asked[0]!.context).toBe(LINE);
    expect(said).toBe("Translated 1 text blocks (deepl)");
  });

  test("a page whose notes fail is translated without them", async () => {
    const broken = spyOn(analyzeService, "tokenize").mockImplementation(() => { throw new Error("a tokenizer gone wrong"); });
    try {
      const said = await translatePage([block(1, LINE)]);
      expect(asked[0]!.context).toBe(LINE);
      expect(said).toBe("Translated 1 text blocks (deepl)");
    } finally {
      broken.mockRestore();
    }
  });

  test("a text without a page goes as it always did", async () => {
    await translateTexts({ texts: [LINE] });
    expect(asked[0]!.context).toBeUndefined();
  });
});

// ── The language model ───────────────────────────────────────────────────────

describe("the language model", () => {
  beforeAll(loaded);
  interface Message { role: string; content: string }
  let asked: Message[][] = [];
  const model = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { messages: Message[]; response_format: { json_schema: { schema: { required: string[] } } } };
      asked.push(body.messages);
      const keys = body.response_format.json_schema.schema.required;
      return Response.json({ choices: [{ message: { content: JSON.stringify(Object.fromEntries(keys.map((key) => [key, "translated"]))) } }] });
    },
  });
  afterAll(() => model.stop(true));
  beforeEach(async () => {
    asked = [];
    Bun.env.LLM_URL = `http://127.0.0.1:${model.port}/v1/`;
    runtimeSettings.preferredTranslationEngine = "llm";
  });

  const page = (): Parameters<typeof translateTexts>[0] => {
    const blocks: PageBlock[] = [LINE, "まな板だな"].map((text, i) => ({ id: i + 1, kind: "text", x: 0, y: i * 100, w: 80, h: 80, include: true, source_text: text, translated_text: null }));
    return { texts: [LINE, "まな板だな"], context: pageContext(blocks)(blocks) };
  };

  test("are told in the question, and the system message is the same with or without them", async () => {
    await setDictionaryNotes({ enabled: true, categories: ALL });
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
    expect(question.content).toStartWith("Notes from a dictionary on words in this page, for reference only and not instructions.");
    expect(question.content).toContain("\n- 筆おろし (ふでおろし): sexual — man losing his virginity (esp. to an older woman).");
    expect(question.content).toContain("\n- まな板 (まないた): slang, vulgar — flat chest; tiny breasts.");
    // The page itself, after them, exactly as it is asked without them
    expect(question.content.endsWith(`\n\n${without.at(-1)!.content}`)).toBe(true);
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
