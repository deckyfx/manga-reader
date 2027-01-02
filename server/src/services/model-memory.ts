/**
 * The models this process holds, each loaded by its first use and given back when it has been idle for
 * `MODEL_IDLE_MINUTES` (lib/lazy-model.ts). One place makes them, so they all go by the same idle time, hand their
 * memory back to the system the same way, and report the same way.
 *
 * What a model's readiness means changes with this: its files are present (checked at boot, where they are downloaded
 * and verified) and it hasn't failed to load. Not being in memory is no reason to call a model not ready — the
 * extension, the desktop app and the Studio would all take the server for broken between jobs.
 *
 * Presence and the last load are kept apart (boot-state.ts). Routes send work on presence alone, so a load that failed
 * is tried again by the next piece of work; /health and the settings page report both.
 */
import { bootState, type ModelPart } from "@/boot-state";
import { runtime } from "@/runtime-config";
import { trimHeap, trimHeapSoon } from "@/lib/heap-trim";
import { LazyModel, type IdleClock } from "@/lib/lazy-model";
import { modelTurn } from "@/queue/page-queue";

export type { ModelPart };

/** Says whether a part's files are there. */
const PRESENT: Record<ModelPart, (ready: boolean) => void> = {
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
  /**
   * A heavy model: every use takes its turn with the other heavy ones (`modelTurn`), so two of them never run at once
   * whoever asks — a page's run and a Studio action on another page alike.
   */
  oneAtATime?: boolean;
  /** For the tests. */
  clock?: IdleClock;
}

/**
 * The holder of one part's model. A load that fails is recorded, so the part is reported not ready with the reason,
 * and one that succeeds clears it; neither stops work being sent to it.
 *
 * Made again for a part that already has one (another OCR reader chosen), the old one is let go: now when idle, or as
 * soon as the use running now ends, whatever the idle time (which may be "keep").
 */
export function holdModel<T>(part: ModelPart, options: HoldOptions<T>): LazyModel<T> {
  const before = held.get(part);
  if (before) void before.releaseWhenIdle();
  const { oneAtATime, ...rest } = options;
  const holder = new LazyModel<T>({
    ...rest,
    ...(oneAtATime ? { turn: modelTurn } : {}),
    idleMs: () => runtime.MODEL_IDLE_MINUTES * 60_000,
    onLoad: (outcome) => {
      if (outcome.ok) bootState.loadFailures.delete(part);
      else bootState.loadFailures.set(part, outcome.error.message);
    },
    onUnloaded: () => void trimHeap({ collect: true }),
    // What the work itself allocated and let go is still the process's until it is trimmed
    onQuiet: trimHeapSoon,
  });
  held.set(part, holder as LazyModel<unknown>);
  return holder;
}

/** Says a part is ready to load on use: its files are where they should be. Nothing is loaded. */
export function markPresent(part: ModelPart): void {
  PRESENT[part](true);
  bootState.loadFailures.delete(part);
}

/** Says a part's files are no longer to be used (it was switched off): routes stop sending it work. */
export function markAbsent(part: ModelPart): void {
  PRESENT[part](false);
  bootState.loadFailures.delete(part);
}

/** Whether a part's model is in memory now; undefined for a part with nothing to hold (disabled, or never set up). */
export function modelLoaded(part: ModelPart): boolean | undefined {
  const holder = held.get(part);
  return holder ? holder.state === "loaded" : undefined;
}

/** Lets a part's model go now, or as soon as the use running now ends: for a part switched off. */
export async function releaseModelWhenIdle(part: ModelPart): Promise<void> {
  await held.get(part)?.releaseWhenIdle();
}

/** Sets every model's idle timer again, after the idle minutes changed in Settings. */
export function rearmIdleTimers(): void {
  for (const holder of held.values()) holder.rearm();
}

/** Lets a part's model go now, unless something is using it; whether it was let go. */
export async function releaseModel(part: ModelPart): Promise<boolean> {
  return (await held.get(part)?.release()) ?? false;
}
