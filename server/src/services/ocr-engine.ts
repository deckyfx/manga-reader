/**
 * The reader the settings ask for, loaded and answering the `ocr` inference queue.
 *
 * One place knows which engines there are, so the server and the command-line tools can't disagree about it. Only the
 * one asked for is imported: the others' code is in the build, but not in memory.
 */
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { childLogger } from "@/lib/logger";
import { inferenceHandlers } from "@/queue/inference-queue";
import type { OcrInput, OcrOutput } from "@/services/ocr-service";

const log = childLogger("ocr");

/** What a reader does: one crop in, its text out. `debugTag` saves what it was given and what it saw. */
export interface OcrReader {
  recognize(image: Buffer, signal?: AbortSignal, debugTag?: string): Promise<string>;
}

/** Makes a reader the one that answers, and says the server can read. */
export function serveOcr(name: string, reader: OcrReader): void {
  inferenceHandlers.ocr = async (input: unknown, signal: AbortSignal): Promise<OcrOutput> => {
    const { imageBuffer } = input as OcrInput;
    const start = Date.now();
    const tag = env.OCR_DEBUG ? start.toString(36) : undefined;
    const text = await reader.recognize(imageBuffer, signal, tag);
    if (tag) log.debug({ tag, text }, `OCR debug — "${text}"`);
    return { text, processingTimeMs: Date.now() - start };
  };
  bootState.ocrReady = true;
  log.info(`${name} model loaded.`);
}

/** Loads the engine `OCR_ENGINE` names, from the folder the settings give. */
export async function loadOcrEngine(dir: string = env.OCR_MODELS_DIR): Promise<void> {
  switch (env.OCR_ENGINE) {
    case "manga-ocr": {
      // The oldest of them registers itself
      const { loadOcrModel } = await import("@/services/ocr-service");
      return loadOcrModel(dir);
    }
    case "hayai": {
      const { HayaiOcr } = await import("@/services/hayai-ocr-service");
      return serveOcr("Hayai OCR", await HayaiOcr.load(dir));
    }
    case "baberu": {
      const { BaberuOcr } = await import("@/services/baberu-ocr-service");
      return serveOcr("Baberu OCR", await BaberuOcr.load(dir));
    }
  }
}
