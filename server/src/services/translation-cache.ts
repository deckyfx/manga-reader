/**
 * The key a single text's translation is cached under (`translation_cache`): the text, and the recipe that translates it.
 *
 * The recipe is everything the engine is given that could change what it writes: which engine, and which model of it;
 * for DeepL, the lines read with it; for the language model, those lines with their English, the series' notes, and the
 * glossary entries and dictionary notes that go with the text. So the same bubble scanned again on the same page is
 * answered from the cache, while a new glossary entry, another model or another scan before it is a new question. What
 * an engine ignores is left out of its key — Sugoi and the built-in model read a text alone, so a scan before it
 * changes nothing for them.
 *
 * Never the image: the same text from another picture is the same question.
 */
import { env } from "@/env";
import { runtime } from "@/runtime-config";
import type { TranslationEngine } from "@/services/translation-engine";
import type { TranslationContext } from "@/services/translation-context";
import type { DictionaryNote } from "@/services/translation-notes";
import type { GlossaryEntry } from "@/shared/glossary";
import { llmModelPin } from "@/shared/model-pins";

/** Raised when what goes into a key changes, so no entry written by an older build is read by this one. */
const KEY_VERSION = 1;

/** The text as asked: spaces and line breaks say nothing in Japanese, and a scan cut over two lines is the same bubble. */
export const cachedText = (text: string): string => text.replace(/\s+/g, "");

/** Which model an engine is, as far as this server can tell. */
export function engineIdentity(engine: TranslationEngine): string {
  switch (engine) {
    case "llm": {
      if (runtime.LLM_URL) return `llm url=${runtime.LLM_URL} model=${runtime.LLM_MODEL}`;
      const pin = llmModelPin(runtime.LLM_LOCAL_MODEL);
      return `llm local=${runtime.LLM_LOCAL_MODEL}@${pin.revision}/${pin.file}`;
    }
    case "sugoi":
      return `sugoi ${runtime.SUGOI_URL}`;
    case "local":
      return `local ${env.TRANSLATE_MODEL_REPO}@${env.TRANSLATE_MODEL_REVISION}`;
    default:
      return engine;
  }
}

/** What the language model is told besides the text: a scan's context, with what the translator put in it. */
export interface Told {
  context?: TranslationContext;
  reference?: { glossary?: GlossaryEntry[]; related?: GlossaryEntry[]; dictionary?: DictionaryNote[] };
}

/** The recipe's part that isn't the engine: what this engine reads of the text's surroundings. */
async function surroundings(engine: TranslationEngine, { context, reference }: Told): Promise<unknown> {
  if (engine === "deepl") return context ? { previous: context.previous, page: context.page } : null;
  if (engine !== "llm") return null;
  // The translator puts them in the context when there is one and beside the text when there isn't; both are read, so
  // no way of telling them can leave one out of the key
  const both = <T>(pick: (from: Told["reference"]) => T[] | undefined): T[] => [...(pick(context) ?? []), ...(pick(reference) ?? [])];
  return {
    context: context ? { previous: context.previous, settled: context.story?.settled ?? [], notes: (await context.story?.notes()) ?? null } : null,
    glossary: both((from) => from?.glossary),
    related: both((from) => from?.related),
    dictionary: both((from) => from?.dictionary),
  };
}

/** The cache key of `text` translated by `engine` with what it is told. */
export async function translationCacheKey(text: string, engine: TranslationEngine, told: Told): Promise<string> {
  const recipe = JSON.stringify([KEY_VERSION, cachedText(text), engineIdentity(engine), await surroundings(engine, told)]);
  return new Bun.CryptoHasher("sha256").update(recipe).digest("hex");
}
