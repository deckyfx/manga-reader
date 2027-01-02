/**
 * Having something translated, by whichever engine this server uses. The one way in for every route and the pipeline,
 * because where the work is done depends on who does it: the language model is another process and has a line of its
 * own, and everything else goes through the inference queue.
 */
import { bootState } from "@/boot-state";
import { runtime, settingsGeneration } from "@/runtime-config";
import { inferenceQueue } from "@/queue/inference-queue";
import { installLlm, llmNotReady } from "@/services/llm-install";
import { withDictionaryForNotes } from "@/services/dictionary-memory";
import { translateWithLlm } from "@/services/llm-translate";
import type { TranslateManyInput, TranslateManyOutput } from "@/services/translate-service";
import { engineNotSetUp, resolveTranslationEngine, type TranslationEngine } from "@/services/translation-engine";
import { dictionaryNotes } from "@/services/translation-notes";
import { childLogger } from "@/lib/logger";
import { relatedGlossary } from "@/services/glossary-related";
import { translationCacheKey } from "@/services/translation-cache";
import type { TranslationContext } from "@/services/translation-context";
import { GlossaryStore } from "@/stores/glossary-store";
import { TranslationCacheStore } from "@/stores/translation-cache-store";
import type { DictionaryNote } from "@/services/translation-notes";
import type { GlossaryEntry } from "@/shared/glossary";
import { takesReference } from "@/shared/engine-reference";
import { collapseReaderLoops } from "@/shared/reader-loops";
import { runtimeSettings } from "@/stores/settings-store";

const log = childLogger("translate");

/**
 * Translates several texts, answering in the same order. An answer with more or fewer translations than texts is an
 * error, whichever engine gave it: position is all that ties a translation to its text, so there is no telling which.
 * `signal` stops it: a request to a remote engine is dropped at once, and work waiting its turn never starts.
 */
export async function translateTexts(asked: TranslateManyInput, signal?: AbortSignal): Promise<TranslateManyOutput> {
  // Refused here as well as by the routes, so every caller (the command line's too) is told what the engine needs
  const notSetUp = engineNotSetUp(resolveTranslationEngine(asked.engine));
  if (notSetUp) throw new Error(notSetUp);
  const input = withoutReaderLoops(asked);
  // The notes are made from the dictionary, which is in memory only while something uses it
  const out = await withDictionaryForNotes(input, () => translatedBy(withReference(input), signal));
  if (out.translations.length !== input.texts.length)
    throw new Error(`The ${out.engine} translator answered with ${out.translations.length} translations for ${input.texts.length} texts`);
  return out;
}

/**
 * The input as it is sent: every text, and every line of the page around them, with the reader's loops cut
 * (shared/reader-loops.ts). What an engine is given it may have to copy — the language model writes each line's
 * Japanese out as the key of its answer — and a loop copied is a loop it carries on. Only what is sent changes: the
 * blocks keep what was read, for a person to see and the checks to flag, and every text keeps its place.
 */
function withoutReaderLoops(input: TranslateManyInput): TranslateManyInput {
  const cut = (text: string): string => collapseReaderLoops(text).text;
  const loops = input.texts.flatMap((text) => collapseReaderLoops(text).loops);
  if (loops.length > 0) log.info({ loops }, "The reader repeated a character in a text; translating it with the run cut short");
  const context = input.context;
  if (!context) return { ...input, texts: input.texts.map(cut) };
  const story = context.story;
  const lines = <T extends { ja: string }>(list: readonly T[]): T[] => list.map((line) => ({ ...line, ja: cut(line.ja) }));
  return {
    ...input,
    texts: input.texts.map(cut),
    context: {
      ...context,
      page: context.page.map(cut),
      previous: context.previous.map(cut),
      ...(story ? { story: { ...story, settled: lines(story.settled), earlier: async () => (await story.earlier()).map(lines) } } : {}),
    },
  };
}

/**
 * The input with what the language model, the one engine told them, is to know about its words: the server glossary's
 * entries for them, and what the dictionary says (when dictionary notes are switched on).
 *
 * The glossary is somebody's decision about a word, and goes whenever a page has one of its words; the series' own
 * glossary, which wins over it, is the language model's to weigh (services/llm-translate.ts). DeepL has its own kind of
 * glossary, which this one isn't synced to yet.
 *
 * On the notes:
 *
 * Tried on 「でも昨日の筆おろし動画最高やったな〜」 against the real engines: the language model went from "'penis-cutting'
 * video" to "virginity-loss video" with the note, while DeepL, which had managed "first-time video" without one, wrote
 * "'fude-oroshi' video" with it in its context — it took the note as a name to keep, not a meaning. So DeepL gets none,
 * and no glossary either (shared/engine-reference.ts says why). Sugoi and the built-in model have nowhere to put a note.
 *
 * A text without a page (a region scan, a selection) gets them too, beside it rather than in a page's context, since it
 * has none: a scanned 筆おろし is the same word as one on a page. A note is never worth a failed translation: whatever
 * goes wrong making them, the texts go without.
 */
function withReference(input: TranslateManyInput): ReferencedInput {
  if (!takesReference(resolveTranslationEngine(input.engine))) return input;
  const reference: Reference = {};
  if (runtimeSettings.dictionaryNotes) {
    try {
      const dictionary = dictionaryNotes(input.texts, runtimeSettings.noteCategories);
      if (dictionary.length > 0) log.debug({ words: dictionary.map((note) => note.word) }, "Dictionary notes go with the texts");
      if (dictionary.length > 0) reference.dictionary = dictionary;
    } catch (err) {
      log.warn({ err }, "Dictionary notes failed; translating without them");
    }
  }
  try {
    const entries = GlossaryStore.entries();
    const glossary = GlossaryStore.matching(input.texts, entries);
    if (glossary.length > 0) log.debug({ words: glossary.map((entry) => entry.ja) }, "Glossary entries go with the texts");
    if (glossary.length > 0) reference.glossary = glossary;
    // Entries for words the texts have in another spelling or form: with the tokenizer only, as maybes
    const related = relatedGlossary(input.texts, entries, glossary);
    if (related.length > 0) log.debug({ words: related.map((entry) => entry.ja) }, "Glossary entries that may be relevant go with the texts");
    if (related.length > 0) reference.related = related;
  } catch (err) {
    log.warn({ err }, "The glossary couldn't be read; translating without it");
  }
  if (!reference.dictionary && !reference.glossary && !reference.related) return input;
  // A page's go in its context, with the rest of what the page says; a text alone has only these to go with it
  return input.context ? { ...input, context: { ...input.context, ...reference } } : { ...input, reference };
}

/**
 * The glossary's entries and the dictionary's notes for texts, as the language model takes them: `glossary` the entries
 * the texts have word for word, `related` those they may have in another spelling or form (services/glossary-related.ts).
 */
interface Reference {
  dictionary?: DictionaryNote[];
  glossary?: GlossaryEntry[];
  related?: GlossaryEntry[];
}

/** The input as it reaches the engine: a text without a page may carry its reference beside it. */
type ReferencedInput = TranslateManyInput & { reference?: Reference };

async function translatedBy(input: ReferencedInput, signal?: AbortSignal): Promise<TranslateManyOutput> {
  if (resolveTranslationEngine(input.engine) !== "llm") return inferenceQueue.enqueue<TranslateManyInput, TranslateManyOutput>("translate", input, signal);
  const start = Date.now();
  const { translations, told } = await translateWithLlm({ ...input, context: input.context ?? input.reference }, signal);
  return { translations, engine: "llm", processingTimeMs: Date.now() - start, notes: told.dictionary.length, told };
}

/** One text to translate, with what is around it (a scan's page: services/scan-context.ts). */
export interface TranslateOneInput {
  text: string;
  /** The engine the route resolved; the server's choice when left out. */
  engine?: TranslationEngine;
  context?: TranslationContext;
  /** "Translate again": don't answer from the cache, and keep what this translation makes in its place. */
  fresh?: boolean;
}

export interface TranslateOneOutput {
  translation: string;
  engine: string;
  processingTimeMs: number;
  /** Whether it was answered from the cache rather than translated now. */
  cached: boolean;
}

/**
 * Translates one text, as a region scan or a selection asks: from the cache when the same text was translated by the
 * same recipe before (services/translation-cache.ts), otherwise by the engine, and cached for next time. The key is made
 * from what the engine would really be given — the glossary entries and notes worked out here — so a cached answer is
 * always one the same request would have been given. An empty translation is never kept. A cache that can't be read or
 * written costs the cache, not the translation.
 */
export async function translateOne({ text, engine, context, fresh = false }: TranslateOneInput): Promise<TranslateOneOutput> {
  const resolved = resolveTranslationEngine(engine);
  const notSetUp = engineNotSetUp(resolved);
  if (notSetUp) throw new Error(notSetUp);
  // The text as it is sent, loops cut, is what the cache key is made from too: it is what makes the translation
  const input = withoutReaderLoops({ texts: [text], engine: resolved, ...(context ? { context } : {}) });
  return withDictionaryForNotes(input, async () => {
    const referenced = withReference(input);
    let key: string | null = null;
    // The key names the model as Settings has it now; one changed while this waits its turn would leave the answer
    // keyed to a model that didn't write it (services/translation-cache.ts)
    const generation = settingsGeneration();
    try {
      key = await translationCacheKey(input.texts[0] ?? text, resolved, referenced);
      const hit = fresh ? null : TranslationCacheStore.get(key);
      if (hit) return { translation: hit.translation, engine: hit.engine, processingTimeMs: 0, cached: true };
    } catch (err) {
      log.warn({ err }, "The translation cache couldn't be read; translating");
    }
    const out = await translatedBy(referenced);
    if (out.translations.length !== 1) throw new Error(`The ${out.engine} translator answered with ${out.translations.length} translations for 1 text`);
    const translation = out.translations[0] ?? "";
    if (key && translation.trim() && settingsGeneration() === generation) {
      try {
        TranslationCacheStore.put(key, translation, out.engine);
      } catch (err) {
        log.warn({ err }, "The translation couldn't be cached");
      }
    }
    return { translation, engine: out.engine, processingTimeMs: out.processingTimeMs, cached: false };
  });
}

/**
 * Why this engine can't translate yet, in words for whoever asked; null when it can. DeepL and Sugoi need what
 * Settings asks for; the language model and the built-in one are this server's to have ready.
 */
export function translatorNotReady(engine: TranslationEngine): string | null {
  if (engine === "llm") return llmNotReady();
  if (engine === "deepl" || engine === "sugoi") return engineNotSetUp(engine);
  return engine === "local" && !bootState.translateReady ? "Translate model not ready" : null;
}

/** Installs the language model in the background when it is what this server translates with, so a start doesn't wait for gigabytes. */
export function installLlmIfChosen(): void {
  if (runtime.LLM_URL || resolveTranslationEngine() !== "llm") return;
  // What goes wrong is said by installLlm itself, in the log and in Settings
  installLlm().catch(() => {});
}
