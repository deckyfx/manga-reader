/**
 * The models this process holds, each loaded by its first use and given back when it has been idle for
 * `MODEL_IDLE_MINUTES` (lib/lazy-model.ts). One place makes them, so they all go by the same idle time, hand their
 * memory back to the system the same way, and report the same way.
 *
 * What a model's readiness means changes with this: its files are present (checked at boot, where they are downloaded
 * and verified) and it hasn't failed to load. Not being in memory is no reason to call a model not ready — the
 * extension, the desktop app and the Studio would all take the server for broken between jobs.
 */
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { trimHeap, trimHeapSoon } from "@/lib/heap-trim";
import { LazyModel, type IdleClock } from "@/lib/lazy-model";

/** The parts /health and the settings page report, each of them one model in memory. */
export type ModelPart = "ocr" | "translate" | "inpaint" | "bubble" | "text_seg" | "dictionary";

const READY: Record<ModelPart, (ready: boolean) => void> = {
  ocr: (ready) => (bootState.ocrReady = ready),
  translate: (ready) => (bootState.translateReady = ready),
  inpaint: (ready) => (bootState.inpaintReady = ready),
  bubble: (ready) => (bootState.bubbleReady = ready),
  text_seg: (ready) => (bootState.textSegReady = ready),
  dictionary: (ready) => (bootState.dictionaryReady = ready),
};

const held = new Map<ModelPart, LazyModel<unknown>>();

export interface HoldOptions<T> {
  name: string;
  load: () => Promise<T>;
  unload?: (model: T) => Promise<void> | void;
  /** For the tests. */
  clock?: IdleClock;
}

/**
 * The holder of one part's model. A load that fails says the part isn't ready, so routes that check stop sending work
 * to it, as a model that failed to load at boot used to; one that succeeds says it is.
 *
 * Made again for a part that already has one (an engine switched by a test, say), the old one is let go.
 */
export function holdModel<T>(part: ModelPart, options: HoldOptions<T>): LazyModel<T> {
  const before = held.get(part);
  if (before) void before.release();
  const holder = new LazyModel<T>({
    ...options,
    idleMs: () => env.MODEL_IDLE_MINUTES * 60_000,
    onLoad: (outcome) => READY[part](outcome.ok),
    onUnloaded: () => void trimHeap({ collect: true }),
    // What the work itself allocated and let go is still the process's until it is trimmed
    onQuiet: trimHeapSoon,
  });
  held.set(part, holder as LazyModel<unknown>);
  return holder;
}

/** Says a part is ready to load on use: its files are where they should be. Nothing is loaded. */
export function markPresent(part: ModelPart): void {
  READY[part](true);
}

/** Whether a part's model is in memory now; undefined for a part with nothing to hold (disabled, or never set up). */
export function modelLoaded(part: ModelPart): boolean | undefined {
  const holder = held.get(part);
  return holder ? holder.state === "loaded" : undefined;
}

/** Lets a part's model go now, unless something is using it; whether it was let go. */
export async function releaseModel(part: ModelPart): Promise<boolean> {
  return (await held.get(part)?.release()) ?? false;
}
