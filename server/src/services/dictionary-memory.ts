/**
 * The dictionary index and the tokenizer, in memory only while something needs them: the extension's Explain
 * (`/analyze`) and the dictionary notes that go to the language model with a page. Together they are about 320 MB —
 * 170 for kuromoji's dictionary, 150 for the index of 280,000 Jitendex entries — and most servers go days between
 * uses of either. Loaded together, by the first use, and let go together when idle (services/model-memory.ts).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { childLogger } from "@/lib/logger";
import { analyzeService, KUROMOJI_DICT_FILES } from "@/services/analyze-service";
import { dictionaryService } from "@/services/dictionary-service";
import { holdModel, markPresent } from "@/services/model-memory";
import type { TranslateManyInput } from "@/services/translate-service";
import { resolveTranslationEngine } from "@/services/translation-engine";
import { GlossaryStore } from "@/stores/glossary-store";
import { runtimeSettings } from "@/stores/settings-store";

const log = childLogger("dictionary");

/** The index's zip in DICT_DIR, which its cache is made from. */
const ZIP = "jitendex-yomitan.zip";

const dictionary = holdModel("dictionary", {
  name: "Dictionary and tokenizer",
  load: async () => {
    try {
      // Loaded by somebody else already (a test, a command-line tool): nothing more to do
      if (!analyzeService.ready) await analyzeService.load();
      if (!dictionaryService.ready) await dictionaryService.init();
      return true;
    } catch (err) {
      // The holder has nothing to let go when the load fails, so what did load is let go here: the tokenizer, when the
      // index failed, or the index itself, when only writing its cache did
      unloadBoth();
      throw err;
    }
  },
  unload: unloadBoth,
});

function unloadBoth(): void {
  analyzeService.unload();
  dictionaryService.unload();
}

/** Whether the latest attempt to load the dictionary failed (and nothing has loaded it since). */
export function dictionaryFailedToLoad(): boolean {
  return dictionary.state === "failed";
}

/** Makes the dictionary ready to load on first use. Nothing is loaded; missing files are said now. */
export async function loadDictionary(): Promise<void> {
  if (!existsSync(join(env.DICT_DIR, ZIP))) throw new Error(`${ZIP} not found in ${env.DICT_DIR}`);
  const missing = KUROMOJI_DICT_FILES.filter((file) => !existsSync(join(env.KUROMOJI_DICT_DIR, file)));
  if (missing.length > 0) throw new Error(`Kuromoji dictionary files missing in ${env.KUROMOJI_DICT_DIR}: ${missing.join(", ")}`);
  markPresent("dictionary");
}

/** Runs `task` with the tokenizer and the index in memory, loading them first when they aren't. */
export function withDictionary<T>(task: () => Promise<T>): Promise<T> {
  return dictionary.use(task);
}

/**
 * Runs a translation with the dictionary in memory when the language model is to be told about its words: texts going to
 * it (a page's or a scan's) with dictionary notes switched on, or with a glossary to look for words of in another
 * spelling or form (services/glossary-related.ts, which needs the tokenizer). services/translator.ts makes both
 * synchronously, so the dictionary has to be there before. Otherwise, as most translations are, it just runs.
 *
 * A dictionary that won't load costs the page its notes, never the page: it is translated without them, as on a server
 * that has no dictionary.
 */
export async function withDictionaryForNotes<T>(input: TranslateManyInput, task: () => Promise<T>): Promise<T> {
  if (!bootState.dictionaryReady || resolveTranslationEngine(input.engine) !== "llm") return task();
  if (!runtimeSettings.dictionaryNotes && !hasGlossary()) return task();
  let started = false;
  try {
    return await dictionary.use(() => {
      started = true;
      return task();
    });
  } catch (err) {
    if (started) throw err;
    log.warn({ err }, "The dictionary couldn't be loaded; translating without notes");
    return task();
  }
}

/** Whether the server glossary has any entries; one that can't be read is taken to have none. */
function hasGlossary(): boolean {
  try {
    return GlossaryStore.count() > 0;
  } catch {
    return false;
  }
}
