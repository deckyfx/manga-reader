/**
 * Sends a signed-in reader's place to the server as pages turn, without a request per page: a turn waits for a short
 * pause, and only the page reached by then is sent. Saves go out one after another, so an older page can never
 * land after a newer one and win — the server keeps whichever save it got last.
 *
 * Kept free of React so it can be tested on its own; `hooks/useReadingProgress.ts` drives it from the reader.
 */
export type SendProgress = (chapterId: number, page: number, keepalive: boolean) => Promise<unknown>;

interface Waiting {
  chapterId: number;
  page: number;
}

export class ProgressSaver {
  private waiting: Waiting | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The last place handed to `send`, so opening the same page twice doesn't save twice. */
  private sent: Waiting | null = null;
  private queue: Promise<void> = Promise.resolve();

  /**
   * @param send    saves one place; `keepalive` asks the browser to finish the request after the page has gone
   * @param delay   how long the reader has to stay on a page before it is saved
   * @param onSaved called after each save that succeeded
   */
  constructor(private readonly send: SendProgress, private readonly delay: number, private readonly onSaved?: () => void) {}

  /** The reader is at this page now. A page of another chapter sends the one waiting first, at once. */
  at(chapterId: number, page: number): void {
    if (this.waiting && this.waiting.chapterId !== chapterId) this.flush();
    if (!this.waiting && this.sent?.chapterId === chapterId && this.sent.page === page) return;
    this.waiting = { chapterId, page };
    this.clearTimer();
    this.timer = setTimeout(() => this.flush(), this.delay);
  }

  /**
   * Sends what is waiting now. With `keepalive` the page is going away (hidden, closed): the save goes out at once,
   * beside any still in flight rather than behind them, since there may be no later to wait for.
   */
  flush(keepalive = false): void {
    this.clearTimer();
    const waiting = this.waiting;
    if (!waiting) return;
    this.waiting = null;
    this.sent = waiting;
    if (keepalive) {
      this.send(waiting.chapterId, waiting.page, true).then(() => this.onSaved?.(), () => undefined);
      return;
    }
    // A failed save is let go: the next page turn saves again, and the place is only ever a convenience
    this.queue = this.queue.then(() => this.send(waiting.chapterId, waiting.page, false)).then(() => this.onSaved?.(), () => undefined);
  }

  /** Drops what is waiting without sending it (the reader signed out, or is somebody else now). */
  cancel(): void {
    this.clearTimer();
    this.waiting = null;
    this.sent = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
