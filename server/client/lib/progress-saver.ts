/**
 * Sends a signed-in reader's place to the server as pages turn, without a request per page: a turn waits for a short
 * pause, and only the page reached by then is sent.
 *
 * Order is kept by numbering, not by queueing. Every save this tab sends carries the tab's id and the next number in
 * one count shared by the whole tab, and the server leaves out a save numbered lower than the last one it applied from
 * the same tab (`ProgressStore.save`). So each save goes out the moment it is due — a keepalive save as the tab closes
 * included — and nothing waits behind a slow request, where closing the tab would lose it; and when a slow page 3
 * arrives after page 4, the server knows it is older. Going back to an earlier page is a newer save with a higher
 * number, so it still counts.
 *
 * Each save also notes the session it was made in (`lib/session-epoch.ts`) and is dropped if the session has changed
 * by the time it would be sent: the browser sends whatever cookie it holds then, which could be somebody else's. That
 * covers a switch made in this tab. One made in another tab changes the cookie without this tab knowing, so each save
 * also names the account it was made for, and the server refuses it (409) when the session is another's; a refused
 * save is dropped like any failed one.
 *
 * Kept free of React so it can be tested on its own; `hooks/useReadingProgress.ts` drives it from the reader.
 */
export interface SaveRequest {
  chapterId: number;
  page: number;
  /** The account the page was reached as. */
  accountId: number;
  /** The page is going away: the browser should finish the request after it has gone. */
  keepalive: boolean;
  tab: string;
  seq: number;
}

export type SendProgress = (save: SaveRequest) => Promise<unknown>;

/** This tab's id and how many saves it has numbered, shared by every saver the tab makes. */
export interface TabOrder {
  readonly tab: string;
  seq: number;
}

/**
 * A random id for this page load. Not `crypto.randomUUID()`: that exists only in a secure context, and the server is
 * usually reached over plain http on the local network; `getRandomValues` works in both.
 */
function tabId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** One per page load: a reload is a new tab as far as ordering goes, and starts counting again. */
export const TAB_ORDER: TabOrder = { tab: tabId(), seq: 0 };

/**
 * The tab and the highest number its saves have been given so far, or nothing before its first save. Marking a
 * chapter unread sends this, so the mark outranks every save the tab had sent, arrived or not.
 */
export function issuedOrder(order: TabOrder = TAB_ORDER): { tab: string; seq: number } | undefined {
  return order.seq > 0 ? { tab: order.tab, seq: order.seq - 1 } : undefined;
}

interface Waiting {
  chapterId: number;
  page: number;
  accountId: number;
  /** The session the page was reached in. */
  session: number;
}

export interface SaverOptions {
  /** The session marker now; a save made under another is dropped. */
  session?: () => number;
  order?: TabOrder;
  /** Called after each save that succeeded. */
  onSaved?: () => void;
}

export class ProgressSaver {
  private waiting: Waiting | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The last save sent and not yet answered, with the session it was made in. */
  private unanswered: { request: SaveRequest; session: number } | null = null;
  /** The last place handed to `send`, so opening the same page twice doesn't save twice. */
  private sent: { chapterId: number; page: number } | null = null;
  private readonly session: () => number;
  private readonly order: TabOrder;
  private readonly onSaved?: () => void;

  /**
   * @param send  saves one place
   * @param delay how long the reader has to stay on a page before it is saved
   */
  constructor(private readonly send: SendProgress, private readonly delay: number, options: SaverOptions = {}) {
    this.session = options.session ?? (() => 0);
    this.order = options.order ?? TAB_ORDER;
    this.onSaved = options.onSaved;
  }

  /**
   * The reader, signed in as `accountId`, is at this page now. A page of another chapter sends the one waiting
   * first, at once.
   */
  at(chapterId: number, page: number, accountId: number): void {
    if (this.waiting && this.waiting.chapterId !== chapterId) this.flush();
    if (!this.waiting && this.sent?.chapterId === chapterId && this.sent.page === page) return;
    this.waiting = { chapterId, page, accountId, session: this.session() };
    this.clearTimer();
    this.timer = setTimeout(() => this.flush(), this.delay);
  }

  /**
   * Sends what is waiting now — with `keepalive` when the page is going away (hidden, closed), so the request outlives
   * it. Nothing is sent when the session has changed since the page was reached.
   *
   * Going away with nothing waiting, the last save sent but not yet answered goes again with keepalive: an ordinary
   * request may be cut off with the page. It goes with the same number, so whichever copy lands second is late and
   * changes nothing.
   */
  flush(keepalive = false): void {
    this.clearTimer();
    const waiting = this.waiting;
    if (!waiting) {
      const unanswered = this.unanswered;
      if (keepalive && unanswered && unanswered.session === this.session()) {
        this.unanswered = null;
        this.send({ ...unanswered.request, keepalive: true }).then(() => this.onSaved?.(), () => undefined);
      }
      return;
    }
    this.waiting = null;
    if (waiting.session !== this.session()) return;
    this.sent = { chapterId: waiting.chapterId, page: waiting.page };
    const { chapterId, page, accountId } = waiting;
    const request: SaveRequest = { chapterId, page, accountId, keepalive, tab: this.order.tab, seq: this.order.seq++ };
    const entry = { request, session: waiting.session };
    this.unanswered = entry;
    const answered = () => {
      if (this.unanswered === entry) this.unanswered = null;
    };
    // A failed save is let go: the next page turn saves again, and the place is only ever a convenience
    this.send(request).then(
      () => {
        answered();
        this.onSaved?.();
      },
      answered,
    );
  }

  /** Drops what is waiting without sending it (the reader signed out, or is somebody else now). */
  cancel(): void {
    this.clearTimer();
    this.waiting = null;
    this.sent = null;
    this.unanswered = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
