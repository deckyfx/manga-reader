/**
 * The OCR and translation engines, loaded for the command-line tools (scripts/page.ts, scripts/regress.ts) the way
 * the server loads them. Translation goes the server's own way in, so every engine works here as it does there.
 */
import { inferenceHandlers } from "@/queue/inference-queue";
import type { PipelineEngines } from "@/services/page-pipeline";
import { PAGE_LANGUAGE } from "@/services/translation-context";

const signal = new AbortController().signal;

let settled: Promise<void> | null = null;

/**
 * The engines, keys and switches the server was given in Settings, read from its database as the server reads them. A
 * data folder with no database yet runs on the defaults, said once.
 */
function settings(): Promise<void> {
  settled ??= import("@/stores/settings-store")
    .then(({ loadRuntimeSettings }) => loadRuntimeSettings())
    .catch((err: unknown) => console.warn(`Settings couldn't be read (${err instanceof Error ? err.message : String(err)}); using the defaults`));
  return settled;
}

export async function ocrEngine(): Promise<PipelineEngines["ocr"]> {
  process.env.OCR_DEBUG = "false";
  await settings();
  const { loadOcrEngine } = await import("@/services/ocr-engine");
  await loadOcrEngine();
  return async (image) => ((await inferenceHandlers.ocr({ imageBuffer: image }, signal)) as { text: string }).text;
}

export async function translateEngine(): Promise<Pick<PipelineEngines, "translate" | "batchSize">> {
  await settings();
  const { loadTranslateModel, registerTranslateHandler, translationBatchSize } = await import("@/services/translate-service");
  const { resolveTranslationEngine } = await import("@/services/translation-engine");
  const { translateTexts } = await import("@/services/translator");
  // The language model runs in a process of its own, with nothing of this server's to load for it
  // Only the built-in model needs its files here; DeepL and Sugoi only need the handler that reaches them
  const engine = resolveTranslationEngine();
  if (engine === "local") await loadTranslateModel();
  else if (engine !== "llm") registerTranslateHandler();
  return {
    // The way the server translates a page, so the language model goes its own way rather than through the queue
    translate: async (texts, context) => {
      const out = await translateTexts({ texts, sourceLang: PAGE_LANGUAGE, context });
      return { texts: out.translations, engine: out.engine };
    },
    batchSize: translationBatchSize,
  };
}
