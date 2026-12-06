/**
 * The script view's lines as one list, and the moves and offers made over it: kept apart from the component so they
 * can be tested without one. Pure; nothing here talks to the server.
 */
import type { RememberedTranslation, Script, ScriptLine, ScriptPage, StudioPageDetail } from "../../api";
import { lineKey } from "../../../src/shared/script-line";

/** One line of the script with the page it is on. */
export interface FlatLine {
  /** `<page id>:<block id>`, unique across the script. */
  key: string;
  page: ScriptPage;
  line: ScriptLine;
}

/** How lines are walked through. */
export interface WalkOptions {
  /** Pass over lines left out of cleaning (page numbers, specks, `……`). */
  skipExcluded: boolean;
}

/** The key a line is known by in the view (and in the address, so coming back lands on it). */
export const lineRef = (pageId: string, lineId: number): string => `${pageId}:${lineId}`;

/** Every line of the script, page after page, each page's in reading order. */
export function flattenScript(script: Pick<Script, "pages">): FlatLine[] {
  return script.pages.flatMap((page) => page.lines.map((line) => ({ key: lineRef(page.id, line.id), page, line })));
}

const walkable = (entry: FlatLine, options: WalkOptions): boolean => !options.skipExcluded || entry.line.include;

/** Whether a line is still waiting for somebody: on a page that can be changed, kept in, and not confirmed. */
export const awaitsConfirmation = (entry: FlatLine): boolean =>
  entry.page.read_only === null && entry.line.include && !entry.line.confirmed;

/**
 * The line `step` lines away from `from` (1 down, -1 up), passing over the ones the options skip; `from` itself when
 * there is nowhere to go. From -1 (nothing chosen yet), down is the first line.
 */
export function stepLine(lines: readonly FlatLine[], from: number, step: 1 | -1, options: WalkOptions): number {
  for (let i = from + step; i >= 0 && i < lines.length; i += step) {
    if (walkable(lines[i]!, options)) return i;
  }
  return from;
}

/**
 * The next line waiting for confirmation after `from` in the direction of `step`, going round past the end; null when
 * none is left. The line at `from` is never the answer: it is the one just dealt with.
 */
export function nextAwaiting(lines: readonly FlatLine[], from: number, step: 1 | -1 = 1): number | null {
  const count = lines.length;
  for (let n = 1; n <= count; n++) {
    const i = (((from + step * n) % count) + count) % count;
    if (i === from) break;
    if (awaitsConfirmation(lines[i]!)) return i;
  }
  return null;
}

/** The first line of the page after (1) or before (-1) the one `from` is on; `from` when there is none. */
export function stepPage(lines: readonly FlatLine[], from: number, step: 1 | -1, options: WalkOptions): number {
  const here = lines[from]?.page.id;
  if (step === 1) {
    for (let i = Math.max(from, 0); i < lines.length; i++) {
      if (lines[i]!.page.id !== here && walkable(lines[i]!, options)) return i;
    }
    return from;
  }
  // Back to the first walkable line of the page before this one
  let i = from;
  while (i >= 0 && lines[i]!.page.id === here) i--;
  if (i < 0) return from;
  const previous = lines[i]!.page.id;
  let first = -1;
  for (; i >= 0 && lines[i]!.page.id === previous; i--) if (walkable(lines[i]!, options)) first = i;
  return first >= 0 ? first : from;
}

/** A translation offered for a line, from another line with the same Japanese. */
export interface OfferedTranslation {
  en: string;
  confirmed: boolean;
  /** The page of the script it stands on, or null when it comes from elsewhere in the series. */
  page: number | null;
}

/**
 * What a line could be translated as, going by lines that say the same thing: another line of this script first —
 * a confirmed one before one that isn't, then one read earlier before one read later, then the nearest — and failing
 * that, what the rest of the series said, confirmed first. Null when nothing differs from what the line has now.
 */
export function offeredTranslation(lines: readonly FlatLine[], index: number, remembered: readonly RememberedTranslation[]): OfferedTranslation | null {
  const here = lines[index];
  if (!here) return null;
  const key = lineKey(here.line.source_text);
  if (!key) return null;
  const current = here.line.translated_text?.trim() ?? "";

  const candidates = lines
    .map((entry, i) => ({ entry, i }))
    .filter(({ entry, i }) => i !== index && lineKey(entry.line.source_text) === key && Boolean(entry.line.translated_text?.trim()))
    .sort((a, b) =>
      Number(b.entry.line.confirmed) - Number(a.entry.line.confirmed)
      || Number(a.i > index) - Number(b.i > index)
      || Math.abs(a.i - index) - Math.abs(b.i - index));
  const best = candidates[0];
  if (best) {
    const en = best.entry.line.translated_text!.trim();
    return en === current ? null : { en, confirmed: best.entry.line.confirmed, page: best.entry.page.number };
  }

  const fromSeries = remembered.find((entry) => entry.key === key);
  if (!fromSeries || fromSeries.en === current) return null;
  return { en: fromSeries.en, confirmed: fromSeries.confirmed, page: null };
}

/** How far the script has got. */
export interface ScriptProgress {
  /** Lines kept in, on pages that can be changed: the ones there is something to do about. */
  open: number;
  confirmed: number;
  /** Lines kept in with no translation yet. */
  untranslated: number;
}

export function scriptProgress(lines: readonly FlatLine[]): ScriptProgress {
  let open = 0, confirmed = 0, untranslated = 0;
  for (const { page, line } of lines) {
    if (page.read_only !== null || !line.include) continue;
    open++;
    if (line.confirmed) confirmed++;
    if (!line.translated_text?.trim()) untranslated++;
  }
  return { open, confirmed, untranslated };
}

/** The script with one line changed in place, for showing an edit before the server has answered it. */
export function withLine<S extends Pick<Script, "pages">>(script: S, pageId: string, lineId: number, change: Partial<ScriptLine>): S {
  return {
    ...script,
    pages: script.pages.map((page) => page.id !== pageId ? page : {
      ...page,
      lines: page.lines.map((line) => (line.id === lineId ? { ...line, ...change } : line)),
    }),
  };
}

/**
 * How to show a line's box at `maxWidth` × `maxHeight` at most: the scale, and where the page image goes so only the
 * box shows through. The page is drawn whole and moved, rather than cropped on the server, so one image a page serves
 * every line on it.
 */
export function cropView(box: { x: number; y: number; w: number; h: number }, page: { width: number; height: number }, maxWidth: number, maxHeight: number) {
  const scale = Math.min(maxWidth / box.w, maxHeight / box.h, 2);
  return {
    width: Math.round(box.w * scale),
    height: Math.round(box.h * scale),
    imageWidth: Math.round(page.width * scale),
    imageHeight: Math.round(page.height * scale),
    left: -Math.round(box.x * scale),
    top: -Math.round(box.y * scale),
  };
}

/** The texts typed into a line and not yet accepted by the server. */
export interface LineDraft {
  source: string;
  translation: string;
}

/** What a request to save a line asks for. */
export type SaveIntent = "save" | "confirm" | "unconfirm";

/** The body of a line's save: its texts, its confirmation, and the texts a confirmation approves. */
export interface BlockSave {
  source_text?: string;
  translated_text?: string;
  confirmed?: boolean;
  expected_source_text?: string;
  expected_translated_text?: string;
}

/**
 * What a save of a line sends, or null when there is nothing to send. Typed text that isn't saved yet goes with every
 * request about the line — a save, a confirmation, a confirmation taken back — and goes whole: what the line shows is
 * what is sent, whether or not a field equals what the server holds. Without typed text, a confirmation names the
 * texts it approves as the server holds them (and the line shows them).
 */
export function saveRequest(stored: ScriptLine, typed: LineDraft | undefined, intent: SaveIntent): BlockSave | null {
  const texts: BlockSave = typed ? { source_text: typed.source, translated_text: typed.translation } : {};
  switch (intent) {
    case "save":
      return typed ? texts : null;
    case "confirm":
      if (typed) return { ...texts, confirmed: true };
      return stored.confirmed ? null : { confirmed: true, expected_source_text: stored.source_text ?? "", expected_translated_text: stored.translated_text ?? "" };
    case "unconfirm":
      return typed || stored.confirmed ? { ...texts, confirmed: false } : null;
  }
}

/** Whether a save that was accepted carried exactly the typed text the line has now, so nothing is left unsaved. */
export function settles(typedNow: LineDraft | undefined, sent: BlockSave): boolean {
  return typedNow !== undefined && sent.source_text === typedNow.source && sent.translated_text === typedNow.translation;
}

/** The lines as they are shown: typed text not yet saved in place of the server's, every other line as it was. */
export function withUnsaved(lines: readonly FlatLine[], unsaved: ReadonlyMap<string, LineDraft>): FlatLine[] {
  if (unsaved.size === 0) return lines as FlatLine[];
  return lines.map((entry) => {
    const typed = unsaved.get(entry.key);
    return typed ? { ...entry, line: { ...entry.line, source_text: typed.source, translated_text: typed.translation } } : entry;
  });
}

/** A line of the script as the server last said, if it is still there. */
export function findLine(script: Pick<Script, "pages"> | undefined, pageId: string, lineId: number): ScriptLine | undefined {
  return script?.pages.find((page) => page.id === pageId)?.lines.find((line) => line.id === lineId);
}

/**
 * One save in flight per line: a line's next save starts when its previous one has settled, so answers and failures
 * arrive in the order the saves were made and none is overtaken. Lines don't wait for each other.
 */
export class LineQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly waiting = new Map<string, number>();

  /** Runs `task` after every earlier task of `key`; a task that fails doesn't stop the ones after it. */
  run(key: string, task: () => Promise<void>): Promise<void> {
    this.waiting.set(key, (this.waiting.get(key) ?? 0) + 1);
    const done = (this.tails.get(key) ?? Promise.resolve()).then(task).catch(() => {}).finally(() => {
      const left = (this.waiting.get(key) ?? 1) - 1;
      if (left > 0) this.waiting.set(key, left);
      else {
        this.waiting.delete(key);
        this.tails.delete(key);
      }
    });
    this.tails.set(key, done);
    return done;
  }

  /** Whether a save of this line is going or waiting. */
  busy(key: string): boolean {
    return this.waiting.has(key);
  }
}

/** The fields of a block as the server saved it, for one line of the script; the other lines are left as they are. */
export function withSavedBlock<S extends Pick<Script, "pages">>(script: S, pageId: string, block: StudioPageDetail["blocks"][number]): S {
  return withLine(script, pageId, block.id, {
    x: block.x, y: block.y, w: block.w, h: block.h,
    include: block.include,
    source_text: block.source_text,
    translated_text: block.translated_text,
    needs_translate: block.needs_translate,
    source_edited: block.source_edited,
    translation_edited: block.translation_edited,
    confirmed: block.confirmed,
  });
}
