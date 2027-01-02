/**
 * A model held in memory only while it is wanted: loaded by the first use, kept while anything uses it and for a while
 * after, then given back, and loaded again by the next use.
 *
 * The language model has done this from the start (services/llama-server.ts), in a process of its own. These are the
 * ones inside the server's own process — the onnxruntime sessions and the dictionary — which used to be loaded at boot
 * and held until the server ended, a few hundred megabytes each whether or not anything had been read for days.
 */
import { childLogger } from "@/lib/logger";

const log = childLogger("models");

/** Where a model is: not in memory, on its way in, in memory, or its last load failed. */
export type ModelState = "unloaded" | "loading" | "loaded" | "failed";

/** The clock and timer a holder goes by; a test gives its own, so nobody waits minutes for an idle model. */
export interface IdleClock {
  now(): number;
  /** Calls `run` after `ms`. The timer must not keep the process alive by itself. */
  after(ms: number, run: () => void): { cancel(): void };
}

/** The real clock, with timers that don't keep a command-line run alive. */
export const systemClock: IdleClock = {
  now: () => Date.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms);
    timer.unref();
    return { cancel: () => clearTimeout(timer) };
  },
};

export interface LazyModelOptions<T> {
  /** For the log and the settings page: "Hayai OCR", "LaMa", … */
  name: string;
  load: () => Promise<T>;
  /** Gives back what `load` took: releases its sessions. What isn't released here is left to the garbage collector. */
  unload?: (model: T) => Promise<void> | void;
  /** How long it stays with nothing using it; 0 or less keeps it once loaded. Asked each time, as settings can change. */
  idleMs: () => number;
  /** Told when the model's memory has been let go, so the process can hand it back to the system (lib/heap-trim.ts). */
  onUnloaded?: () => void;
  /** Told when nothing uses it any more, loaded or not. */
  onQuiet?: () => void;
  /** A turn every use waits for first, shared with other models that mustn't run at the same time (page-queue's `modelTurn`). */
  turn?: <R>(work: () => Promise<R>) => Promise<R>;
  /** Told of every load that succeeds or fails, for the readiness the server reports. */
  onLoad?: (outcome: { ok: true } | { ok: false; error: Error }) => void;
  clock?: IdleClock;
}

/**
 * One model, loaded on first use. Concurrent first uses share the one load; a failed load is reported to the use that
 * asked for it, and the next use tries again. It is never released while a use is running: the idle time counts from
 * when the last use ended.
 */
export class LazyModel<T> {
  private model: T | null = null;
  /** The load in progress, which every use arriving meanwhile waits on. */
  private loading: Promise<T> | null = null;
  private users = 0;
  /**
   * Uses waiting for their turn (see `turn`), not yet counted in `users`. They are about to load the model, so it isn't
   * let go under them, and a release asked for meanwhile waits for them to end too.
   */
  private waiting = 0;
  private lastUsed = 0;
  private timer: { cancel(): void } | null = null;
  private failure: Error | null = null;
  /** Asked to go while in use: it goes when the last use ends, whatever the idle time. */
  private unwanted = false;
  private readonly clock: IdleClock;

  constructor(private readonly options: LazyModelOptions<T>) {
    this.clock = options.clock ?? systemClock;
  }

  get name(): string {
    return this.options.name;
  }

  get state(): ModelState {
    if (this.model !== null) return "loaded";
    if (this.loading !== null) return "loading";
    return this.failure ? "failed" : "unloaded";
  }

  /** Why the last load failed, while that is still the latest word on it. */
  get error(): Error | null {
    return this.failure;
  }

  /** How many uses are running now (not those still waiting for their turn). */
  get inUse(): number {
    return this.users;
  }

  /** Runs `task` with the model in memory, loading it when it isn't. */
  async use<R>(task: (model: T) => Promise<R>): Promise<R> {
    const turn = this.options.turn;
    if (!turn) return this.useNow(task);
    // A model that takes turns with others waits for its turn first, and counts as in use only once it has it; until
    // then it counts as waiting, so that a release asked for meanwhile is kept for when it ends
    this.waiting++;
    let waits = true;
    const stopWaiting = () => {
      if (!waits) return;
      waits = false;
      this.waiting--;
    };
    try {
      return await turn(() => {
        // Counted as a user before it stops counting as waiting (useNow counts it before its first await)
        const running = this.useNow(task);
        stopWaiting();
        return running;
      });
    } finally {
      // A turn that never came (the queue refused it) leaves nothing waiting, and maybe a release to honour
      if (waits) {
        stopWaiting();
        if (this.unwanted && this.users === 0 && this.waiting === 0) void this.release();
      }
    }
  }

  private async useNow<R>(task: (model: T) => Promise<R>): Promise<R> {
    this.users++;
    this.timer?.cancel();
    this.timer = null;
    try {
      return await task(await this.acquire());
    } finally {
      this.users--;
      this.lastUsed = this.clock.now();
      if (this.users === 0) {
        // A release asked for while a use waited for its turn waits for that use too
        if (this.unwanted) {
          if (this.waiting === 0) void this.release();
        } else this.scheduleRelease();
        this.options.onQuiet?.();
      }
    }
  }

  /** Lets the model go now, unless something is using it or waiting to. Resolves once it has been let go. */
  async release(): Promise<boolean> {
    if (this.users > 0 || this.waiting > 0) return false;
    this.unwanted = false;
    if (this.model === null) return false;
    const model = this.model;
    this.model = null;
    this.timer?.cancel();
    this.timer = null;
    try {
      await this.options.unload?.(model);
    } catch (err) {
      log.warn({ err }, `${this.name}: releasing it failed`);
    }
    log.info(`${this.name} released from memory`);
    this.options.onUnloaded?.();
    return true;
  }

  /**
   * Lets the model go now, or when the uses running or waiting for their turn now end: for a model switched off, which
   * must not wait for an idle time that may be "never". A use that starts later loads it again, as any would.
   */
  async releaseWhenIdle(): Promise<void> {
    if (this.users > 0 || this.waiting > 0) {
      this.unwanted = true;
      return;
    }
    await this.release();
  }

  /**
   * Sets the idle timer again by the idle time as it is now, counted from the last use: after the setting changed. Kept
   * for good when it is 0, let go at once when it has been idle longer than the new time.
   */
  rearm(): void {
    this.timer?.cancel();
    this.timer = null;
    if (this.users > 0 || this.model === null) return;
    const idle = this.options.idleMs();
    if (idle <= 0) return;
    this.scheduleRelease(Math.max(1, idle - (this.clock.now() - this.lastUsed)));
  }

  /**
   * Lets the model go if it has had nothing to do for the idle time. Called by the holder's own timer; exported for
   * the tests, which move their clock instead of waiting.
   */
  async releaseIfIdle(): Promise<boolean> {
    const idle = this.options.idleMs();
    if (idle <= 0 || this.users > 0 || this.waiting > 0 || this.model === null) return false;
    const waited = this.clock.now() - this.lastUsed;
    if (waited < idle) {
      // Used again since this timer was set, and done with again: wait out the rest
      this.scheduleRelease(idle - waited);
      return false;
    }
    return this.release();
  }

  private acquire(): Promise<T> {
    if (this.model !== null) return Promise.resolve(this.model);
    this.loading ??= this.load();
    return this.loading;
  }

  private async load(): Promise<T> {
    const start = this.clock.now();
    try {
      const model = await this.options.load();
      this.model = model;
      this.failure = null;
      log.info(`${this.name} loaded into memory in ${this.clock.now() - start} ms`);
      this.options.onLoad?.({ ok: true });
      return model;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.failure = error;
      log.error({ err: error }, `${this.name} could not be loaded`);
      this.options.onLoad?.({ ok: false, error });
      throw error;
    } finally {
      this.loading = null;
    }
  }

  private scheduleRelease(ms = this.options.idleMs()): void {
    if (ms <= 0 || this.model === null) return;
    this.timer?.cancel();
    this.timer = this.clock.after(ms, () => {
      this.timer = null;
      this.releaseIfIdle().catch((err: unknown) => log.warn({ err }, `${this.name}: idle release failed`));
    });
  }
}
