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
import type { LazyModel } from "@/lib/lazy-model";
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
 * that needs it, not here. Returns its holder.
 */
export function serveOcr(name: string, load: () => Promise<OcrReader>): LazyModel<OcrReader> {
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
  return reader;
}

let serving: OcrEngineName | null = null;

/**
 * The holder each engine was last served through. A reader replaced by another keeps its holder here until its last use
 * has ended and it is let go, so removing its files can tell whether it still reads (services/ocr-files.ts).
 */
const holders = new Map<OcrEngineName, LazyModel<OcrReader>>();

/**
 * The engine the OCR handler belongs to, whether or not OCR is switched on now: work already queued still goes to it.
 * Null before any reader was made ready.
 */
export const ocrEngineHandling = (): OcrEngineName | null => serving;

/**
 * Lets an engine's reader go from memory, for its files to be removed: `busy` while it is loading or reading a crop
 * (it is never let go under a use), `released` once nothing of it is held. Only for an engine that no longer answers,
 * so no new use can start on it once this has returned.
 */
export async function releaseOcrEngine(engine: OcrEngineName): Promise<"released" | "busy"> {
  const holder = holders.get(engine);
  if (!holder) return "released";
  if (holder.inUse > 0 || holder.state === "loading") return "busy";
  // release() says false both for "in use" (ruled out above, and nothing runs between) and for "nothing loaded"
  await holder.release();
  if (holder.inUse > 0 || holder.state === "loaded") return "busy";
  holders.delete(engine);
  return "released";
}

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
  holders.set(engine, await holderFor(engine, dir));
}

/** Checks an engine's files in `dir` and serves it from them; throws when they aren't there. */
async function holderFor(engine: OcrEngineName, dir: string): Promise<LazyModel<OcrReader>> {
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
