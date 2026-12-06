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
 * - `base`: per typed field, what it held on the server when the reviewer started typing. Every save sends it, and the
 *   server refuses (409) a field that holds something else now — a canvas edit, a run, a page started over whose new
 *   block took the same number — so typed text kept for a while can never overwrite what its typist didn't see.
 * - a failure keeps its action for Retry. A 409 (the line changed, or the page can't be changed now) keeps the typed
 *   text but not the confirmation: it has to be confirmed again once read again, and saving it over the line's new
 *   text is a choice made looking at that text (Retry with a new base).
 * - a session's edits are its own: `reset` (signing out, or in as somebody else) forgets them, and nothing still out
 *   from before touches the store or the caches when it answers.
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

/** Why a line's last action failed, and the action Retry repeats. */
export interface Failure {
  action: Action;
  message: string;
  /** The line changed on the server (409): Retry saves over its new text only when given that text as the base. */
  conflict: boolean;
}

/** A line's edits, as the view draws them. */
export interface LineEdits {
  pageId: string;
  lineId: number;
  typed: Texts;
  /** A request is out or waiting. */
  busy: boolean;
  failed: Failure | null;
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
  base: Texts;
  next: Action | null;
  sending: boolean;
  failed: Failure | null;
}

const NO_EDITS: ReadonlyMap<string, LineEdits> = new Map();

/** The request an action makes from what is typed, each text with its base; null when it has nothing to say. */
export function requestFor(typed: Texts, base: Texts, action: Action): BlockSave | null {
  const texts: BlockSave = {
    ...(typed.source !== undefined ? { source_text: typed.source, ...(base.source !== undefined ? { base_source_text: base.source } : {}) } : {}),
    ...(typed.translation !== undefined ? { translated_text: typed.translation, ...(base.translation !== undefined ? { base_translated_text: base.translation } : {}) } : {}),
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

/** A field's last save the server took on a line: the base it was sent over, and the text it left there. */
type Acked = Partial<Record<keyof Texts, { from: string | undefined; to: string }>>;

/**
 * Adds typed fields to a line, each keeping the base it was first typed over until the server takes it. A base that is
 * the text this session's own last accepted save replaced becomes the text that save left: a line reopened while its
 * save was out was read before it landed. Any other base stands, so somebody else's edit still answers 409.
 */
function addTyped(line: Line, texts: Texts, base: Texts, acked: Acked | undefined): void {
  for (const field of ["source", "translation"] as const) {
    const value = texts[field];
    if (value === undefined) continue;
    if (line.typed[field] === undefined) {
      const own = acked?.[field];
      line.base[field] = own && own.from === base[field] ? own.to : base[field];
    }
    line.typed[field] = value;
  }
}

/** The edits of every line, for a session. */
export class ScriptEdits<B> {
  private readonly lines = new Map<string, Line>();
  /** Per line, the last save of each field the server took; kept after the line goes idle, until `reset`. */
  private readonly acked = new Map<string, Acked>();
  private snapshot: ReadonlyMap<string, LineEdits> = NO_EDITS;
  private readonly listeners = new Set<() => void>();
  /** Bumped by `reset`: work started before it is from another session, and is ignored when it ends. */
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

  /**
   * What a reviewer did to a line: the fields they changed (only those) with what each held on the server when they
   * started typing, and what they asked for. A newer action replaces one still waiting; text typed after a
   * confirmation that hasn't gone yet makes it a save.
   */
  submit(pageId: string, lineId: number, texts: Texts, base: Texts, action: Action): void {
    const line = this.line(pageId, lineId);
    addTyped(line, texts, base, this.acked.get(key(pageId, lineId)));
    const typedAgain = texts.source !== undefined || texts.translation !== undefined;
    // Taking a confirmation back isn't undone by typing: it goes, with the text
    line.next = action.kind === "save" && line.next?.kind === "unconfirm" ? line.next
      : action.kind === "save" && !typedAgain && line.next ? line.next
      : action;
    line.failed = null;
    this.pump(line);
  }

  /**
   * Keeps typed text that can't be sent now (the page is read-only, or the line is gone), with the reason. Whatever
   * was waiting to be sent for the line waits no more: the text goes only when somebody retries it.
   */
  hold(pageId: string, lineId: number, texts: Texts, base: Texts, reason: string): void {
    const line = this.line(pageId, lineId);
    addTyped(line, texts, base, this.acked.get(key(pageId, lineId)));
    line.next = null;
    line.failed = { action: { kind: "save" }, message: reason, conflict: false };
    this.publish(line);
  }

  /**
   * Repeats the action that failed. After a conflict, `rebase` is the line's text as the reviewer now sees it on the
   * server: saving over it is their choice, and only over that.
   */
  retry(pageId: string, lineId: number, rebase?: Texts): void {
    const line = this.lines.get(key(pageId, lineId));
    if (!line?.failed) return;
    if (line.failed.conflict && rebase) {
      for (const field of ["source", "translation"] as const) {
        if (line.typed[field] !== undefined && rebase[field] !== undefined) line.base[field] = rebase[field];
      }
    }
    line.next = line.failed.action;
    line.failed = null;
    this.pump(line);
  }

  /** Gives up what was typed and what failed; the line shows the server's text again. A request already out goes on. */
  discard(pageId: string, lineId: number): void {
    const line = this.lines.get(key(pageId, lineId));
    if (!line) return;
    line.typed = {};
    line.base = {};
    line.next = null;
    line.failed = null;
    this.publish(line);
  }

  /** Forgets every edit, for a new session; requests still out are ignored when they answer. */
  reset(): void {
    this.epoch++;
    this.lines.clear();
    this.acked.clear();
    this.snapshot = NO_EDITS;
    for (const listener of this.listeners) listener();
  }

  private line(pageId: string, lineId: number): Line {
    const k = key(pageId, lineId);
    let line = this.lines.get(k);
    if (!line) {
      line = { pageId, lineId, typed: {}, base: {}, next: null, sending: false, failed: null };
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
    const body = requestFor(line.typed, line.base, action);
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
        // Accepted: what it carried is the server's now; anything typed since stays typed, over the text just saved
        for (const [field, sent] of [["source", body.source_text], ["translation", body.translated_text]] as const) {
          if (sent === undefined) continue;
          if (line.typed[field] === sent) {
            const acked = this.acked.get(key(line.pageId, line.lineId)) ?? {};
            acked[field] = { from: line.base[field], to: sent };
            this.acked.set(key(line.pageId, line.lineId), acked);
            delete line.typed[field];
            delete line.base[field];
          } else if (line.typed[field] !== undefined) {
            line.base[field] = sent;
          }
        }
        if (line.failed === failedBefore) line.failed = null;
      } catch (error) {
        if (!current()) return;
        const message = error instanceof Error ? error.message : String(error);
        if (transport.isConflict(error)) {
          transport.conflict(line.pageId, message);
          // A confirmation waiting behind this one was of the text before the change: it isn't sent unread
          if (line.next?.kind === "confirm") line.next = null;
          // What was typed is kept, to be saved again once looked at; a confirmation isn't repeated unread
          const typed = line.typed.source !== undefined || line.typed.translation !== undefined;
          if (line.failed === failedBefore) line.failed = typed ? { action: { kind: "save" }, message, conflict: true } : null;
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
    const idle = !line.sending && !line.next && !line.failed && line.typed.source === undefined && line.typed.translation === undefined;
    if (idle) {
      next.delete(k);
      this.lines.delete(k);
    } else {
      next.set(k, { pageId: line.pageId, lineId: line.lineId, typed: { ...line.typed }, busy: line.sending || line.next !== null, failed: line.failed });
    }
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}

const key = (pageId: string, lineId: number): string => `${pageId}:${lineId}`;

/** The session's store, shared by every script view. */
export const scriptEdits = new ScriptEdits<StudioBlock>();
