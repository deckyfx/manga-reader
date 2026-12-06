/**
 * What the script view has done to lines and the server hasn't accepted yet, kept for the whole session rather than
 * by the view: opening the canvas and coming back, or opening the script again, finds the same typed text, the same
 * saves under way and the same failures with their Retry and Discard. Keyed by page and block, so every line has its
 * own, whichever workspace or chapter it was edited from.
 *
 * Per line:
 * - `typed`: the fields a reviewer changed and the server hasn't accepted — only those, so a field nobody touched in
 *   the script is never sent and an edit made on the canvas meanwhile stays. The line shows them.
 * - one request out at a time; the action after it waits, and a newer action replaces a waiting one (the latest wins).
 *   A confirmation carries the text the reviewer saw when confirming; text typed after it replaces it with a plain
 *   save, so nothing is confirmed that wasn't read.
 * - a failure keeps its action for Retry. A 409 (the line changed, or the page can't be changed now) keeps the typed
 *   text but not the confirmation: it has to be confirmed again once read again.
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

/** What a reviewer asked for: a save of what they typed, or a confirmation (of the text they saw), or taking it back. */
export type Action =
  | { kind: "save" }
  | { kind: "unconfirm" }
  | { kind: "confirm"; seen: { source: string; translation: string } };

/** A line's edits, as the view draws them. */
export interface LineEdits {
  typed: Texts;
  /** A request is out or waiting. */
  busy: boolean;
  /** Why the last action failed, and the action Retry repeats; null when nothing failed. */
  failed: { action: Action; message: string } | null;
}

/** How the store reaches the server and the caches; the view connects it. */
export interface Transport<B> {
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
  next: Action | null;
  sending: boolean;
  failed: LineEdits["failed"];
}

const NO_EDITS: ReadonlyMap<string, LineEdits> = new Map();

/** The request an action makes from what is typed; null when it has nothing to say. */
export function requestFor(typed: Texts, action: Action): BlockSave | null {
  const texts: BlockSave = {
    ...(typed.source !== undefined ? { source_text: typed.source } : {}),
    ...(typed.translation !== undefined ? { translated_text: typed.translation } : {}),
  };
  const hasTexts = typed.source !== undefined || typed.translation !== undefined;
  switch (action.kind) {
    case "save":
      return hasTexts ? texts : null;
    case "unconfirm":
      return { ...texts, confirmed: false };
    case "confirm": {
      // Superseded: something typed since differs from what was confirmed, so this is a save, to be confirmed again
      const superseded = (typed.source !== undefined && typed.source !== action.seen.source)
        || (typed.translation !== undefined && typed.translation !== action.seen.translation);
      if (superseded) return hasTexts ? texts : null;
      return { ...texts, confirmed: true, expected_source_text: action.seen.source, expected_translated_text: action.seen.translation };
    }
  }
}

/**
 * A line as it is shown: what was typed in place of the server's text, and confirmed only while the text shown is the
 * text that was confirmed.
 */
export function shownLine(line: ScriptLine, edits: LineEdits | undefined): ScriptLine {
  const typed = edits?.typed;
  if (!typed || (typed.source === undefined && typed.translation === undefined)) return line;
  const differs = (typed.source !== undefined && typed.source !== (line.source_text ?? ""))
    || (typed.translation !== undefined && typed.translation !== (line.translated_text ?? ""));
  return {
    ...line,
    source_text: typed.source ?? line.source_text,
    translated_text: typed.translation ?? line.translated_text,
    confirmed: line.confirmed && !differs,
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
export class ScriptEdits<B> {
  private readonly lines = new Map<string, Line>();
  private snapshot: ReadonlyMap<string, LineEdits> = NO_EDITS;
  private readonly listeners = new Set<() => void>();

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

  /**
   * What a reviewer did to a line: the fields they changed (only those), and what they asked for. A newer action
   * replaces one still waiting; text typed after a confirmation that hasn't gone yet makes it a save.
   */
  submit(pageId: string, lineId: number, texts: Texts, action: Action): void {
    const line = this.line(pageId, lineId);
    line.typed = { ...line.typed, ...texts };
    const typedAgain = texts.source !== undefined || texts.translation !== undefined;
    // Taking a confirmation back isn't undone by typing: it goes, with the text
    line.next = action.kind === "save" && line.next?.kind === "unconfirm" ? line.next
      : action.kind === "save" && !typedAgain && line.next ? line.next
      : action;
    line.failed = null;
    this.pump(line);
  }

  /** Keeps typed text that can't be sent now (the page is read-only, or the line is gone), with the reason. */
  hold(pageId: string, lineId: number, texts: Texts, reason: string): void {
    const line = this.line(pageId, lineId);
    line.typed = { ...line.typed, ...texts };
    line.failed = { action: { kind: "save" }, message: reason };
    this.publish(line);
  }

  /** Repeats the action that failed. */
  retry(pageId: string, lineId: number): void {
    const line = this.lines.get(key(pageId, lineId));
    if (!line?.failed) return;
    line.next = line.failed.action;
    line.failed = null;
    this.pump(line);
  }

  /** Gives up what was typed and what failed; the line shows the server's text again. A request already out goes on. */
  discard(pageId: string, lineId: number): void {
    const line = this.lines.get(key(pageId, lineId));
    if (!line) return;
    line.typed = {};
    line.next = null;
    line.failed = null;
    this.publish(line);
  }

  private line(pageId: string, lineId: number): Line {
    const k = key(pageId, lineId);
    let line = this.lines.get(k);
    if (!line) {
      line = { pageId, lineId, typed: {}, next: null, sending: false, failed: null };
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
    const action = line.next;
    line.next = null;
    const body = requestFor(line.typed, action);
    if (!body) {
      this.pump(line);
      return;
    }
    line.sending = true;
    this.publish(line);
    const transport = this.transport;
    void (async () => {
      try {
        const block = await transport.send(line.pageId, line.lineId, body);
        await transport.saved(line.pageId, block);
        // Accepted: what it carried is the server's now; anything typed since stays typed
        if (body.source_text !== undefined && line.typed.source === body.source_text) delete line.typed.source;
        if (body.translated_text !== undefined && line.typed.translation === body.translated_text) delete line.typed.translation;
        line.failed = null;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (transport.isConflict(error)) {
          transport.conflict(line.pageId, message);
          // What was typed is kept, to be saved again; a confirmation isn't repeated unread
          const typed = line.typed.source !== undefined || line.typed.translation !== undefined;
          line.failed = typed ? { action: { kind: "save" }, message } : null;
        } else {
          line.failed = { action, message };
        }
      } finally {
        line.sending = false;
        this.pump(line);
      }
    })();
  }

  private publish(line: Line): void {
    const next = new Map(this.snapshot);
    const k = key(line.pageId, line.lineId);
    const idle = !line.sending && !line.next && !line.failed && line.typed.source === undefined && line.typed.translation === undefined;
    if (idle) {
      next.delete(k);
      this.lines.delete(k);
    } else {
      next.set(k, { typed: { ...line.typed }, busy: line.sending || line.next !== null, failed: line.failed });
    }
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}

const key = (pageId: string, lineId: number): string => `${pageId}:${lineId}`;

/** The session's store, shared by every script view. */
export const scriptEdits = new ScriptEdits<StudioBlock>();
