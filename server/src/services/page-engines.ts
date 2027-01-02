import { bootState } from "@/boot-state";
import { inferenceQueue } from "@/queue/inference-queue";
import type { PipelineEngines } from "@/services/page-pipeline";
import { translationBatchSize } from "@/services/translate-service";
import { PAGE_LANGUAGE } from "@/services/translation-context";
import { resolveTranslationEngine } from "@/services/translation-engine";
import { translateTexts, translatorNotReady } from "@/services/translator";

/**
 * Both go where single bubble requests go too, so page work doesn't race them for the same model. `stop` is a page run
 * being stopped: what is waiting never starts, and a remote engine's request is dropped.
 */
export const pageEngines: PipelineEngines = {
  ocr: async (image, stop) => (await inferenceQueue.enqueue<{ imageBuffer: Buffer }, { text: string }>("ocr", { imageBuffer: image }, stop)).text,
  translate: async (texts, context, stop) => {
    const out = await translateTexts({ texts, sourceLang: PAGE_LANGUAGE, context }, stop);
    return { texts: out.translations, engine: out.engine, notes: out.notes ?? 0, told: out.told };
  },
  batchSize: translationBatchSize,
};

/**
 * The engines for a page run that can be stopped: {@link pageEngines}, each call given the run's signal. Through them
 * rather than copies of them, so what stands in for an engine stands in for every run.
 */
export const enginesFor = (stop: AbortSignal): PipelineEngines => ({
  ocr: (image) => pageEngines.ocr(image, stop),
  translate: (texts, context) => pageEngines.translate(texts, context, stop),
  batchSize: () => pageEngines.batchSize(),
});

/** Message for a 503 when reading can't be done yet, or null when it can. */
export const ocrNotReady = (): string | null => (bootState.ocrReady ? null : "Server not ready — models still loading");

/** Message for a 503 when reading or translating can't be done yet, or null when both can. */
export function enginesNotReady(): string | null {
  const reading = ocrNotReady();
  if (reading) return reading;
  // A server translating through DeepL or Sugoi is ready to work on pages whether or not it ever loaded a model
  const engine = resolveTranslationEngine();
  const notReady = translatorNotReady(engine);
  // The language model, DeepL and Sugoi have their own reasons, and the person reading this is the one who can do
  // something about them; only the built-in model is a matter of waiting
  return notReady && (engine === "local" ? "Server not ready — models still loading" : notReady);
}
