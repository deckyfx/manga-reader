/**
 * The reader the settings ask for, answering the `ocr` inference queue: loaded by the first crop and let go when idle
 * (services/model-memory.ts).
 *
 * One place knows which engines there are, so the server and the command-line tools can't disagree about it. Only the
 * one asked for is imported: the others' code is in the build, but not in memory.
 */
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { runtime } from "@/runtime-config";
import { childLogger } from "@/lib/logger";
import { inferenceHandlers } from "@/queue/inference-queue";
import { holdModel, markPresent } from "@/services/model-memory";
import type { OcrInput, OcrOutput } from "@/services/ocr-service";
import type { OcrEngineName } from "@/shared/model-pins";

const log = childLogger("ocr");

/** What a reader does: one crop in, its text out. `debugTag` saves what it was given and what it saw. */
export interface OcrReader {
  recognize(image: Buffer, signal?: AbortSignal, debugTag?: string): Promise<string>;
  /** Gives its memory back; it isn't used after. */
  release?(): Promise<void>;
}

/**
 * Makes the reader `load` gives the one that answers, and says the server can read. It is loaded by the first crop
 * that needs it, not here.
 */
export function serveOcr(name: string, load: () => Promise<OcrReader>): void {
  const reader = holdModel("ocr", { name, load, unload: (loaded) => loaded.release?.() });
  inferenceHandlers.ocr = async (input: unknown, signal: AbortSignal): Promise<OcrOutput> => {
    const { imageBuffer } = input as OcrInput;
    const start = Date.now();
    const tag = env.OCR_DEBUG ? start.toString(36) : undefined;
    const text = await reader.use((loaded) => loaded.recognize(imageBuffer, signal, tag));
    if (tag) log.debug({ tag, text }, `OCR debug — "${text}"`);
    return { text, processingTimeMs: Date.now() - start };
  };
  markPresent("ocr");
  log.info(`${name} ready; it loads on first use.`);
}

let serving: OcrEngineName | null = null;

/**
 * The reader that answers now. It differs from the one chosen in Settings while a newly chosen one downloads: the one
 * before goes on reading until it can take over.
 */
export const ocrEngineServing = (): OcrEngineName | null => (bootState.ocrReady ? serving : null);

/** Readies the engine chosen in Settings, from the folder the settings give; throws when its files aren't there. */
export async function loadOcrEngine(dir: string = env.OCR_MODELS_DIR): Promise<void> {
  const engine = runtime.OCR_ENGINE;
  await readyEngine(engine, dir);
  serving = engine;
}

async function readyEngine(engine: OcrEngineName, dir: string): Promise<void> {
  switch (engine) {
    case "manga-ocr": {
      const { MangaOcr } = await import("@/services/ocr-service");
      MangaOcr.check(dir);
      return serveOcr("manga-ocr", () => MangaOcr.load(dir));
    }
    case "hayai": {
      const { HayaiOcr } = await import("@/services/hayai-ocr-service");
      HayaiOcr.check(dir);
      return serveOcr("Hayai OCR", () => HayaiOcr.load(dir));
    }
    case "baberu": {
      const { BaberuOcr } = await import("@/services/baberu-ocr-service");
      BaberuOcr.check(dir);
      return serveOcr("Baberu OCR", () => BaberuOcr.load(dir));
    }
    case "charspot": {
      const { CharspotOcr } = await import("@/services/charspot-ocr-service");
      CharspotOcr.check(dir);
      return serveOcr("CharSpot OCR", () => CharspotOcr.load(dir));
    }
  }
}
