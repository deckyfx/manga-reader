/**
 * The dictionary and its tokenizer are in memory only while something uses them (services/dictionary-memory.ts).
 * What used them while they were always there must still find them: Explain (/analyze), and the notes a page takes to
 * the language model, which are made synchronously and so can't load anything themselves.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootState } from "@/boot-state";
import { routeAnalyze } from "@/plugins/route-analyze";
import { analyzeService } from "@/services/analyze-service";
import { loadDictionary, withDictionaryForNotes } from "@/services/dictionary-memory";
import { dictionaryService } from "@/services/dictionary-service";
import { modelLoaded, releaseModel } from "@/services/model-memory";
import { dictionaryNotes } from "@/services/translation-notes";
import { NOTE_CATEGORIES } from "@/shared/dictionary-notes";
import { runtimeSettings, setDictionaryNotes } from "@/stores/settings-store";

/** One Jitendex entry, slang: enough for a note. */
const TERMS = [[
  "まな板", "まないた", "★", "", 0,
  [{
    type: "structured-content",
    content: [{ tag: "ul", data: { content: "sense-groups" }, content: [{ tag: "li", data: { content: "sense-group" }, content: [{
      tag: "ol",
      content: [
        { tag: "li", data: { content: "sense" }, content: [{ tag: "ul", data: { content: "glossary" }, content: [{ tag: "li", content: "chopping board" }] }] },
        { tag: "li", data: { content: "sense" }, content: [
          { tag: "span", title: "sl", data: { class: "tag", code: "sl", content: "misc-info" }, content: "sl" },
          { tag: "ul", data: { content: "glossary" }, content: [{ tag: "li", content: "flat chest" }] },
        ] },
      ],
    }] }] }],
  }],
  1, "",
]];

const dir = mkdtempSync(join(tmpdir(), "idle-dictionary-"));
const before = {
  dict: Bun.env.DICT_DIR, kuromoji: Bun.env.KUROMOJI_DICT_DIR, ready: bootState.dictionaryReady,
  engine: runtimeSettings.preferredTranslationEngine, notes: runtimeSettings.dictionaryNotes, categories: runtimeSettings.noteCategories,
};

beforeAll(async () => {
  await Bun.write(join(dir, "jitendex-yomitan.zip"), zipSync({ "index.json": strToU8("{}"), "term_bank_1.json": strToU8(JSON.stringify(TERMS)) }));
  Bun.env.DICT_DIR = dir;
  Bun.env.KUROMOJI_DICT_DIR = join(import.meta.dir, "../node_modules/@patdx/kuromoji/dict");
  await loadDictionary();
  await setDictionaryNotes({ enabled: true, categories: [...NOTE_CATEGORIES] });
});
beforeEach(async () => {
  // As the idle time leaves it, whatever another test file loaded
  await releaseModel("dictionary");
  analyzeService.unload();
  dictionaryService.unload();
});
afterAll(async () => {
  for (const [name, value] of [["DICT_DIR", before.dict], ["KUROMOJI_DICT_DIR", before.kuromoji]] as const) {
    if (value === undefined) delete Bun.env[name];
    else Bun.env[name] = value;
  }
  bootState.dictionaryReady = before.ready;
  runtimeSettings.preferredTranslationEngine = before.engine;
  await setDictionaryNotes({ enabled: before.notes, categories: before.categories });
  rmSync(dir, { recursive: true, force: true });
});

describe("the dictionary, let go when idle", () => {
  test("is ready, though not in memory", () => {
    expect(bootState.dictionaryReady).toBe(true);
    expect(modelLoaded("dictionary")).toBe(false);
    expect(analyzeService.ready || dictionaryService.ready).toBe(false);
  });

  test("Explain loads it, and answers from it", async () => {
    const res = await routeAnalyze.handle(new Request("http://localhost/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "まな板だ" }),
    }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { definitions: ({ word: string } | null)[] };
    expect(body.definitions.find((d) => d?.word === "まな板")).toBeDefined();
    expect(modelLoaded("dictionary")).toBe(true);
  });

  /** A page's one line: a translation that comes with a context, as only a page's do. */
  const page = () => ({ texts: ["まな板だな"], context: { page: ["まな板だな"], previous: [], at: [0] } });

  test("a page going to the language model with notes on has it loaded while its notes are made", async () => {
    runtimeSettings.preferredTranslationEngine = "llm";
    const notes = await withDictionaryForNotes(page(), async () => dictionaryNotes(["まな板だな"], [...NOTE_CATEGORIES]));
    expect(notes.map((note) => note.word)).toEqual(["まな板"]);
  });

  test("any other translation leaves it where it is", async () => {
    runtimeSettings.preferredTranslationEngine = "local";
    const loaded = await withDictionaryForNotes(page(), async () => analyzeService.ready || dictionaryService.ready);
    expect(loaded).toBe(false);
    expect(modelLoaded("dictionary")).toBe(false);
  });
});
