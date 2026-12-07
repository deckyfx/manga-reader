/**
 * What the script view has done to lines and the server hasn't accepted yet, kept for the whole session rather than
 * by the view: opening the canvas and coming back, or opening the script again, finds the same typed text, the same
 * saves under way and the same failures with their Retry and Discard. Keyed by page and block, so every line has its
 * own, whichever workspace or chapter it was edited from.
 *
 * Per line:
 * - `typed`: the fields a reviewer changed and the server hasn't accepted — only those, so a field nobody touched in
 *   the script is never sent. The line shows them.
 * - `rev`: the block's text revision the typed text was written over. Every request names it, and the server refuses
 *   (409) a block that has moved on, whoever moved it: a canvas edit, a run, a block detection made again. It moves
 *   only by this line's own accepted save, and only when that save was sent from it — an exact identity, so the line
 *   has seen every write in between. Text is never compared to decide it.
 * - one request out at a time; the action after it waits, and a newer action replaces a waiting one (the latest wins).
 *   A confirmation approves both texts at the revision it names.
 * - a failure keeps its action for Retry. A 409 keeps the typed text but not the confirmation: saving it over the
 *   line's new text is a choice made looking at that text (Retry with the revision shown).
 * - a session's edits are its own: `reset` (signing out, or in as somebody else) forgets them and bumps the epoch, and
 *   nothing from before — a submit, a queued action, a late answer — touches the store or the caches.
 *
 * Pure apart from the transport the view connects, so `bun test` can drive it.
 */
import type { ScriptLine, StudioBlock } from "../../api";
import type { BlockSave, FlatLine } from "./lines";

/** Texts a reviewer changed, by field; a field left out wasn't touched. */
export interface Texts {
  source?: string;
  translation?: string;
}

/** What a reviewer asked for: a save of what they typed, a confirmation of the revision they saw, or taking it back. */
export type Action =
  | { kind: "save" }
  | { kind: "unconfirm" }
  | { kind: "confirm"; rev: number };

/** Why a line's last action failed, and the action Retry repeats. */
export interface Failure {
  action: Action;
  message: string;
  /** The line changed on the server (409): Retry saves over its new text only when given that text's revision. */
  conflict: boolean;
}

/** A line's edits, as the view draws them. */
export interface LineEdits {
  pageId: string;
  lineId: number;
  typed: Texts;
  /** The revision the typed text is written over; null while nothing is typed. */
  rev: number | null;
  /** A request is out or waiting. */
  busy: boolean;
  failed: Failure | null;
}

/** How the store reaches the server and the caches; the view connects it. */
export interface Transport<B extends { text_rev: number }> {
  /** Sends a save, resolving with the block as the server saved it. */
  send(pageId: string, lineId: number, body: BlockSave): Promise<B>;
  /** A save was accepted: put the block where the views read it. */
  saved(pageId: string, block: B): Promise<void> | void;
  /** Whether a failure says the line changed or can't be changed now (409). */
  isConflict(error: unknown): boolean;
  /** The line changed: show it as it is now. */
  conflict(pageId: string, message: string): void;
}

interface Line {
  pageId: string;
  lineId: number;
  typed: Texts;
  rev: number | null;
  next: Action | null;
  sending: boolean;
  failed: Failure | null;
}

const NO_EDITS: ReadonlyMap<string, LineEdits> = new Map();

const hasTexts = (typed: Texts): boolean => typed.source !== undefined || typed.translation !== undefined;

/** The request an action makes from what is typed and the revision it is written over; null when it says nothing. */
export function requestFor(typed: Texts, rev: number | null, action: Action): BlockSave | null {
  const texts: BlockSave = {
    ...(typed.source !== undefined ? { source_text: typed.source } : {}),
    ...(typed.translation !== undefined ? { translated_text: typed.translation } : {}),
  };
  const withRev = hasTexts(typed) && rev !== null ? { ...texts, rev } : texts;
  switch (action.kind) {
    case "save":
      return hasTexts(typed) ? withRev : null;
    case "unconfirm":
      return { ...withRev, confirmed: false };
    case "confirm":
      // Typed text is confirmed at the revision it is written over; otherwise the revision the reviewer saw
      return hasTexts(typed) ? { ...withRev, confirmed: true } : { confirmed: true, rev: action.rev };
  }
}

/**
 * A line as it is shown: what was typed in place of the server's text, at the revision it is written over, and
 * confirmed only while the text shown is the text that was confirmed.
 */
export function shownLine(line: ScriptLine, edits: LineEdits | undefined): ScriptLine {
  const typed = edits?.typed;
  if (!typed || !hasTexts(typed)) return line;
  const differs = (typed.source !== undefined && typed.source !== (line.source_text ?? ""))
    || (typed.translation !== undefined && typed.translation !== (line.translated_text ?? ""));
  return {
    ...line,
    source_text: typed.source ?? line.source_text,
    translated_text: typed.translation ?? line.translated_text,
    confirmed: line.confirmed && !differs,
    text_rev: edits?.rev ?? line.text_rev,
  };
}

/** The script's lines as they are shown, each with its edits; a line without any keeps its object. */
export function withEdits(lines: readonly FlatLine[], edits: ReadonlyMap<string, LineEdits>): FlatLine[] {
  if (edits.size === 0) return lines as FlatLine[];
  return lines.map((entry) => {
    const shown = shownLine(entry.line, edits.get(entry.key));
    return shown === entry.line ? entry : { ...entry, line: shown };
  });
}

/** The edits of every line, for a session. */
export class ScriptEdits<B extends { text_rev: number }> {
  private readonly lines = new Map<string, Line>();
  /**
   * Per line, the revisions this session's own accepted saves moved the block between: sent from R, the server
   * answered R'. Nothing else wrote in between, so text read at R is the text at R' with that save applied — which is
   * what a line reopened while the save was out showed. Kept until `reset`.
   */
  private readonly moved = new Map<string, Map<number, number>>();
  private snapshot: ReadonlyMap<string, LineEdits> = NO_EDITS;
  private readonly listeners = new Set<() => void>();
  private epoch = 0;

  constructor(private transport: Transport<B> | null = null) {}

  /** Sets how the store reaches the server; the latest view to connect wins. */
  connect(transport: Transport<B>): void {
    this.transport = transport;
  }

  /** For useSyncExternalStore. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  getSnapshot = (): ReadonlyMap<string, LineEdits> => this.snapshot;

  /** The session's number: an editor opened under one is retired when it changes, and what it submits is ignored. */
  getEpoch = (): number => this.epoch;

  /**
   * What a reviewer did to a line, in session `epoch`: the fields they changed (only those), the revision of the text
   * they started from, and what they asked for. A newer action replaces one still waiting.
   */
  submit(epoch: number, pageId: string, lineId: number, texts: Texts, rev: number, action: Action): void {
    if (epoch !== this.epoch) return;
    const line = this.line(pageId, lineId);
    this.addTyped(line, texts, rev);
    const typedAgain = hasTexts(texts);
    const next = action.kind === "confirm" ? { ...action, rev: this.follow(line, action.rev) } : action;
    // Taking a confirmation back isn't undone by typing: it goes, with the text
    line.next = next.kind === "save" && line.next?.kind === "unconfirm" ? line.next
      : next.kind === "save" && !typedAgain && line.next ? line.next
      : next;
    line.failed = null;
    this.pump(line);
  }

  /**
   * Keeps typed text that can't be sent now (the page is read-only, or the line is gone), with the reason. Whatever
   * was waiting to be sent for the line waits no more: the text goes only when somebody retries it.
   */
  hold(epoch: number, pageId: string, lineId: number, texts: Texts, rev: number, reason: string): void {
    if (epoch !== this.epoch) return;
    const line = this.line(pageId, lineId);
    this.addTyped(line, texts, rev);
    line.next = null;
    line.failed = { action: { kind: "save" }, message: reason, conflict: false };
    this.publish(line);
  }

  /**
   * Repeats the action that failed. After a conflict, `rebase` is the revision of the line's text as the reviewer now
   * sees it on the server: saving over it is their choice, and only over that.
   */
  retry(pageId: string, lineId: number, rebase?: number): void {
    const line = this.lines.get(key(pageId, lineId));
    if (!line?.failed) return;
    if (line.failed.conflict && rebase !== undefined && hasTexts(line.typed)) line.rev = rebase;
    line.next = line.failed.action;
    line.failed = null;
    this.pump(line);
  }

  /** Gives up what was typed and what failed; the line shows the server's text again. A request already out goes on. */
  discard(pageId: string, lineId: number): void {
    const line = this.lines.get(key(pageId, lineId));
    if (!line) return;
    line.typed = {};
    line.rev = null;
    line.next = null;
    line.failed = null;
    this.publish(line);
  }

  /** Forgets every edit, for a new session; nothing from before is acted on when it arrives. */
  reset(): void {
    this.epoch++;
    this.lines.clear();
    this.moved.clear();
    this.snapshot = NO_EDITS;
    for (const listener of this.listeners) listener();
  }

  /** A revision read before this session's own saves of the line landed, carried through them. */
  private follow(line: Line, rev: number): number {
    const chain = this.moved.get(key(line.pageId, line.lineId));
    let current = rev;
    for (let hops = 0; chain?.has(current) && hops < 1000; hops++) current = chain.get(current) ?? current;
    return current;
  }

  /** Adds typed fields; text typed onto a line that had none is written over the revision its typist read. */
  private addTyped(line: Line, texts: Texts, rev: number): void {
    if (!hasTexts(texts)) return;
    if (!hasTexts(line.typed)) line.rev = this.follow(line, rev);
    line.typed = { ...line.typed, ...texts };
  }

  private line(pageId: string, lineId: number): Line {
    const k = key(pageId, lineId);
    let line = this.lines.get(k);
    if (!line) {
      line = { pageId, lineId, typed: {}, rev: null, next: null, sending: false, failed: null };
      this.lines.set(k, line);
    }
    return line;
  }

  /** Sends the line's waiting action if nothing of the line is out. */
  private pump(line: Line): void {
    if (line.sending || !line.next || !this.transport) {
      this.publish(line);
      return;
    }
    // A confirmation waiting behind the line's own save was of the text that save sent: it approves where it landed
    const action = line.next.kind === "confirm" ? { ...line.next, rev: this.follow(line, line.next.rev) } : line.next;
    line.next = null;
    const body = requestFor(line.typed, line.rev, action);
    if (!body) {
      this.pump(line);
      return;
    }
    line.sending = true;
    this.publish(line);
    const transport = this.transport;
    const epoch = this.epoch;
    // A failure recorded while this is out (a hold) is newer than this request, and outlives its answer
    const failedBefore = line.failed;
    const current = () => this.epoch === epoch;
    void (async () => {
      try {
        const block = await transport.send(line.pageId, line.lineId, body);
        if (!current()) return;
        await transport.saved(line.pageId, block);
        if (!current()) return;
        if (body.rev !== undefined) {
          const k = key(line.pageId, line.lineId);
          const chain = this.moved.get(k) ?? new Map<number, number>();
          chain.set(body.rev, block.text_rev);
          this.moved.set(k, chain);
          // Sent from the revision the line holds: the line has seen every write up to the one it made
          if (line.rev === body.rev) line.rev = block.text_rev;
        }
        // Accepted: what it carried is the server's now; anything typed since stays typed
        if (body.source_text !== undefined && line.typed.source === body.source_text) delete line.typed.source;
        if (body.translated_text !== undefined && line.typed.translation === body.translated_text) delete line.typed.translation;
        if (!hasTexts(line.typed)) line.rev = null;
        if (line.failed === failedBefore) line.failed = null;
      } catch (error) {
        if (!current()) return;
        const message = error instanceof Error ? error.message : String(error);
        if (transport.isConflict(error)) {
          transport.conflict(line.pageId, message);
          // A confirmation waiting behind this one was of the text before the change: it isn't sent unread
          if (line.next?.kind === "confirm") line.next = null;
          if (line.failed === failedBefore) line.failed = hasTexts(line.typed) ? { action: { kind: "save" }, message, conflict: true } : null;
        } else if (line.failed === failedBefore) {
          line.failed = { action, message, conflict: false };
        }
      } finally {
        if (current()) {
          line.sending = false;
          this.pump(line);
        }
      }
    })();
  }

  private publish(line: Line): void {
    const next = new Map(this.snapshot);
    const k = key(line.pageId, line.lineId);
    const idle = !line.sending && !line.next && !line.failed && !hasTexts(line.typed);
    if (idle) {
      next.delete(k);
      this.lines.delete(k);
    } else {
      next.set(k, { pageId: line.pageId, lineId: line.lineId, typed: { ...line.typed }, rev: line.rev, busy: line.sending || line.next !== null, failed: line.failed });
    }
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}

const key = (pageId: string, lineId: number): string => `${pageId}:${lineId}`;

/** The session's store, shared by every script view. */
export const scriptEdits = new ScriptEdits<StudioBlock>();
