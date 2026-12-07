/**
 * Saving the latest value after a pause, one save at a time: the rules behind `useDebouncedSave`, without React, so
 * they can be tested with a clock of their own.
 */

/** A value waiting to be saved, with the callbacks it was scheduled with, so it always goes to its original target. */
interface Pending<T> {
  value: T;
  group: string;
  save: (value: T) => Promise<unknown>;
  onError?: (err: unknown) => void;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/** What the queue reports to its owner, and the clock it runs on. */
export interface SaveQueueHooks {
  /** A save started (true) or ended (false). */
  saving: (running: boolean) => void;
  /** The last save failed with this message, or (null) succeeded. */
  error: (message: string | null) => void;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
}

/**
 * Saves the latest value after `delay` ms without changes. The save is registered with `track` as soon as it's
 * scheduled (not when the timer fires), so page actions such as Burn lettering or Publish wait for edits made just
 * before them. Only one save runs at a time: values changed meanwhile are coalesced into one save that starts after
 * it, so an older response can never overwrite a newer value.
 *
 * Values of different groups are never coalesced: a value of another group than the one waiting closes that one, which
 * is then saved as it is, in order, without waiting for the pause. The lettering field's groups are its visits, so a
 * visit's last text is saved as that visit's even when the field is entered again before it went.
 */
export class SaveQueue<T> {
  private pending: Pending<T> | null = null;
  /** Closed groups' values, oldest first, saved before anything scheduled after them. */
  private readonly closed: Pending<T>[] = [];
  private timer: unknown = null;
  private inFlight = false;
  /**
   * The value a flush asked for, while a save was running or closed groups were ahead of it: saved once they are, if
   * it is still the one waiting. Bound to that entry, so a flush of one visit's text never sends the next visit's
   * before its pause (the entry may have been closed meanwhile, and is then saved as a closed group anyway).
   */
  private flushTarget: Pending<T> | null = null;
  /** The promise of the value scheduled last: saves run one at a time, in order, so once it settles every earlier one has. */
  private last: Promise<void> | null = null;

  constructor(private readonly delay: number, private readonly hooks: SaveQueueHooks) {}

  /** Schedules `value` (of `group`) to be saved by `save`, after the pause. */
  schedule(
    value: T,
    save: (value: T) => Promise<unknown>,
    track: (saving: Promise<unknown>) => void,
    { group = "", onError }: { group?: string; onError?: (err: unknown) => void } = {},
  ): void {
    if (this.pending && this.pending.group !== group) {
      this.closed.push(this.pending);
      this.pending = null;
    }
    if (this.pending) {
      this.pending.value = value;
      this.pending.save = save;
      this.pending.onError = onError;
    } else {
      let settle: { resolve: () => void; reject: (err: unknown) => void } = { resolve: () => {}, reject: () => {} };
      const promise = new Promise<void>((resolve, reject) => {
        settle = { resolve, reject };
      });
      this.pending = { value, group, save, onError, ...settle };
      this.last = promise;
      track(promise);
    }
    this.stopTimer();
    this.timer = this.hooks.setTimer(() => this.flush(), this.delay);
    // A closed group doesn't wait for the pause
    this.sendNext(false);
  }

  /** Saves what is waiting now (after the save running, if one is). */
  flush(): void {
    this.sendNext(true);
  }

  /** Sends what is waiting now, and resolves once every value scheduled so far is saved; rejects if the last failed. */
  async settled(): Promise<void> {
    this.flush();
    await this.last;
  }

  private stopTimer(): void {
    if (this.timer !== null) this.hooks.clearTimer(this.timer);
    this.timer = null;
  }

  /** Starts the next save: a closed group's value first, then the one a flush asked for (`withPending`: this one). */
  private sendNext(withPending: boolean): void {
    if (withPending) this.flushTarget = this.pending;
    if (this.inFlight) return;
    const next = this.closed.shift() ?? this.takeFlushTarget();
    if (!next) return;
    const entry = next;
    this.inFlight = true;
    this.hooks.saving(true);
    entry.save(entry.value)
      .then(
        () => {
          this.hooks.error(null);
          entry.resolve();
        },
        (err: unknown) => {
          this.hooks.error(err instanceof Error ? err.message : String(err));
          entry.onError?.(err);
          entry.reject(err);
        },
      )
      .finally(() => {
        this.inFlight = false;
        this.hooks.saving(false);
        if (this.closed.length > 0 || this.flushTarget) this.sendNext(false);
      });
  }

  /** The value a flush asked for, if it is still the one waiting; the flush is used up either way. */
  private takeFlushTarget(): Pending<T> | undefined {
    const target = this.flushTarget;
    this.flushTarget = null;
    if (!target || target !== this.pending) return undefined;
    this.stopTimer();
    this.pending = null;
    return target;
  }
}
