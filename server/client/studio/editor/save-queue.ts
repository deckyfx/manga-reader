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
  /** A flush was asked for while a save was running: save the pending value too when that save ends. */
  private flushAfter = false;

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

  private stopTimer(): void {
    if (this.timer !== null) this.hooks.clearTimer(this.timer);
    this.timer = null;
  }

  /** Starts the next save: a closed group's value first, then (when `withPending`) the one still waiting. */
  private sendNext(withPending: boolean): void {
    if (this.inFlight) {
      if (withPending) this.flushAfter = true;
      return;
    }
    let next = this.closed.shift();
    if (!next && withPending) {
      this.flushAfter = false;
      this.stopTimer();
      next = this.pending ?? undefined;
      this.pending = null;
    }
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
        if (this.closed.length > 0 || this.flushAfter) this.sendNext(this.flushAfter);
      });
  }
}
