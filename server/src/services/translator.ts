/**
 * Having something translated, by whichever engine this server uses. The one way in for every route and the pipeline,
 * because where the work is done depends on who does it: the language model is another process and has a line of its
 * own, and everything else goes through the inference queue.
 */
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { inferenceQueue } from "@/queue/inference-queue";
import { installLlm, llmNotReady } from "@/services/llm-install";
import { translateWithLlm } from "@/services/llm-translate";
import type { TranslateManyInput, TranslateManyOutput } from "@/services/translate-service";
import { resolveTranslationEngine, type TranslationEngine } from "@/services/translation-engine";

/**
 * Translates several texts, answering in the same order. An answer with more or fewer translations than texts is an
 * error, whichever engine gave it: position is all that ties a translation to its text, so there is no telling which.
 */
export async function translateTexts(input: TranslateManyInput): Promise<TranslateManyOutput> {
  const out = await translatedBy(input);
  if (out.translations.length !== input.texts.length)
    throw new Error(`The ${out.engine} translator answered with ${out.translations.length} translations for ${input.texts.length} texts`);
  return out;
}

async function translatedBy(input: TranslateManyInput): Promise<TranslateManyOutput> {
  if (resolveTranslationEngine(input.engine) !== "llm") return inferenceQueue.enqueue<TranslateManyInput, TranslateManyOutput>("translate", input);
  const start = Date.now();
  const translations = await translateWithLlm(input);
  return { translations, engine: "llm", processingTimeMs: Date.now() - start };
}

/** Why this engine can't translate yet, in words for whoever asked; null when it can. Only two of them are this server's to have ready. */
export function translatorNotReady(engine: TranslationEngine): string | null {
  if (engine === "llm") return llmNotReady();
  return engine === "local" && !bootState.translateReady ? "Translate model not ready" : null;
}

/** Installs the language model in the background when it is what this server translates with, so a start doesn't wait for gigabytes. */
export function installLlmIfChosen(): void {
  if (env.LLM_URL || resolveTranslationEngine() !== "llm") return;
  // What goes wrong is said by installLlm itself, in the log and in Settings
  installLlm().catch(() => {});
}
