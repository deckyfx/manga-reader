/**
 * Having something translated, by whichever engine this server uses. The one way in for every route and the pipeline,
 * because where the work is done depends on who does it: the language model is another process and has a line of its
 * own, and everything else goes through the inference queue.
 */
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { runtime } from "@/runtime-config";
import { inferenceQueue } from "@/queue/inference-queue";
import { installLlm, llmNotReady } from "@/services/llm-install";
import { withDictionaryForNotes } from "@/services/dictionary-memory";
import { translateWithLlm } from "@/services/llm-translate";
import type { TranslateManyInput, TranslateManyOutput } from "@/services/translate-service";
import { resolveTranslationEngine, type TranslationEngine } from "@/services/translation-engine";
import { dictionaryNotes } from "@/services/translation-notes";
import { childLogger } from "@/lib/logger";
import { GlossaryStore } from "@/stores/glossary-store";
import { runtimeSettings } from "@/stores/settings-store";

const log = childLogger("translate");

/**
 * Translates several texts, answering in the same order. An answer with more or fewer translations than texts is an
 * error, whichever engine gave it: position is all that ties a translation to its text, so there is no telling which.
 */
export async function translateTexts(input: TranslateManyInput): Promise<TranslateManyOutput> {
  // The notes are made from the dictionary, which is in memory only while something uses it
  const out = await withDictionaryForNotes(input, () => translatedBy(withReference(input)));
  if (out.translations.length !== input.texts.length)
    throw new Error(`The ${out.engine} translator answered with ${out.translations.length} translations for ${input.texts.length} texts`);
  return out;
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
 * "'fude-oroshi' video" with it in its context — it took the note as a name to keep, not a meaning. So DeepL gets none;
 * its fixed renderings are for a glossary. Sugoi and the built-in model have nowhere to put a note.
 *
 * Only a page's texts, the ones that come with a context. A text without a page is a selection in the browser or a
 * region of the screen: it may not be Japanese at all, and the person who asked for it has the same dictionary a click
 * away, sense by sense, in the extension's Explain. And a note is never worth a failed page: whatever goes wrong making
 * them, the page goes without.
 */
function withReference(input: TranslateManyInput): TranslateManyInput {
  if (!input.context || resolveTranslationEngine(input.engine) !== "llm") return input;
  const context = { ...input.context };
  if (runtimeSettings.dictionaryNotes) {
    try {
      const dictionary = dictionaryNotes(input.texts, runtimeSettings.noteCategories);
      if (dictionary.length > 0) log.debug({ words: dictionary.map((note) => note.word) }, "Dictionary notes go with the texts");
      if (dictionary.length > 0) context.dictionary = dictionary;
    } catch (err) {
      log.warn({ err }, "Dictionary notes failed; translating without them");
    }
  }
  try {
    const glossary = GlossaryStore.matching(input.texts);
    if (glossary.length > 0) log.debug({ words: glossary.map((entry) => entry.ja) }, "Glossary entries go with the texts");
    if (glossary.length > 0) context.glossary = glossary;
  } catch (err) {
    log.warn({ err }, "The glossary couldn't be read; translating without it");
  }
  return { ...input, context };
}

async function translatedBy(input: TranslateManyInput): Promise<TranslateManyOutput> {
  if (resolveTranslationEngine(input.engine) !== "llm") return inferenceQueue.enqueue<TranslateManyInput, TranslateManyOutput>("translate", input);
  const start = Date.now();
  const { translations, told } = await translateWithLlm(input);
  return { translations, engine: "llm", processingTimeMs: Date.now() - start, notes: told.dictionary.length, told };
}

/** Why this engine can't translate yet, in words for whoever asked; null when it can. Only two of them are this server's to have ready. */
export function translatorNotReady(engine: TranslationEngine): string | null {
  if (engine === "llm") return llmNotReady();
  return engine === "local" && !bootState.translateReady ? "Translate model not ready" : null;
}

/** Installs the language model in the background when it is what this server translates with, so a start doesn't wait for gigabytes. */
export function installLlmIfChosen(): void {
  if (runtime.LLM_URL || resolveTranslationEngine() !== "llm") return;
  // What goes wrong is said by installLlm itself, in the log and in Settings
  installLlm().catch(() => {});
}
