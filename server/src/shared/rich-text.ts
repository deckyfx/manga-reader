/**
 * Markup a person types into a block's translation, for the lettering only: `[b]…[/b]` bold, `[i]…[/i]` italic and
 * `[size=150%]…[/size]` a size against the block's own (50% to 200%), and `[br]` a line break, the same as one typed
 * (`[br/]` and `[/br]` are read as it too, as people write it). Tags nest. Browser-safe, like the rest of `shared/`.
 *
 * Nothing typed is ever lost: a tag that isn't closed, a close without its open, tags that cross (`[b][i]…[/b][/i]`,
 * all four of them) and a size that isn't a percentage (`[size=10]`) are kept as the characters they are, to be
 * lettered and noticed.
 * Everything that reads the translation as words — readers' bubbles, the translator's context, transcripts, search,
 * the checks — reads it through {@link stripRichText}.
 */

/** How a run of text differs from the block's lettering. */
export interface RunStyle {
  bold: boolean;
  italic: boolean;
  /** Size against the block's size (1 = the same). */
  scale: number;
}

/** A piece of the text lettered one way. */
export interface TextRun extends RunStyle {
  text: string;
}

/** The lettering of the block itself: what text outside every tag is in. */
export const PLAIN_RUN: RunStyle = { bold: false, italic: false, scale: 1 };

/** The sizes a `[size]` tag may ask for, as shares of the block's size. */
export const RUN_SCALE_MIN = 0.5;
export const RUN_SCALE_MAX = 2;

/** The tags, as the editor's hint lists them. */
export const RICH_TEXT_TAGS = ["[b]bold[/b]", "[i]italic[/i]", "[size=150%]larger[/size]", "[br]"] as const;

/** A line break as a tag: `[br]`, `[br/]`, `[/br]`, in any case. Read as the line break it stands for, before anything else. */
const BREAK = /\[(?:br\s*\/?|\/br)\]/gi;

/**
 * What a break tag becomes in the lettered text: the Unicode line separator, not a newline. A newline in the text (from
 * a reader or an engine) is lettered loosely, several in a row as one; a `[br]` was typed on purpose, and each is a
 * break of its own, so two in a row leave a blank line. Plain text (`stripRichText`) has it as a newline again.
 */
export const EXACT_BREAK = "\u2028";

/** The text with every break tag made the line break it stands for. */
const withBreaks = (text: string): string => (text.includes("[") ? text.replace(BREAK, EXACT_BREAK) : text);

/** An open or close tag: `[b]`, `[/i]`, `[size=80%]`. Case doesn't matter; the size is a whole or decimal percentage. */
const TAG = /\[(\/?)(b|i|size)(?:=(\d{1,3}(?:\.\d+)?)%)?\]/gi;

type TagName = "b" | "i" | "size";

interface FoundTag {
  name: TagName;
  close: boolean;
  /** The size asked for, as a share; only on a `[size=…]` open. */
  scale?: number;
  start: number;
  end: number;
}

/**
 * The tags in `text` that pair up properly, each by where it starts. An open tag pairs with the next close of the same
 * name only if nothing opened since is still open: tags must nest. A close that would cut across tags opened inside
 * its own makes them all text — it, its open tag and every tag opened since — so that nothing half-applies. What
 * doesn't pair is text.
 */
function pairedTags(text: string): FoundTag[] {
  const found: FoundTag[] = [];
  for (const match of text.matchAll(TAG)) {
    const name = match[2].toLowerCase() as TagName;
    const close = match[1] === "/";
    const percent = match[3];
    // `[size]` without a value, `[b=5]`, or a value on a close tag: not a tag at all
    if (close ? percent !== undefined : (name === "size") !== (percent !== undefined)) continue;
    const scale = percent === undefined ? undefined : Math.min(RUN_SCALE_MAX, Math.max(RUN_SCALE_MIN, Number(percent) / 100));
    found.push({ name, close, scale, start: match.index, end: match.index + match[0].length });
  }
  const paired: FoundTag[] = [];
  const open: FoundTag[] = [];
  /** Tags made text by a crossing close, by name: their own closes, when they come, are text too. */
  const dead = new Map<TagName, number>();
  for (const tag of found) {
    if (!tag.close) {
      open.push(tag);
      continue;
    }
    // The close of a tag a crossing made text is text as well, rather than closing a tag of its name opened before it
    const deadOnes = dead.get(tag.name) ?? 0;
    if (deadOnes > 0) {
      dead.set(tag.name, deadOnes - 1);
      continue;
    }
    const at = open.findLastIndex((opened) => opened.name === tag.name);
    // A close with nothing of its name open is text
    if (at < 0) continue;
    // One that crosses tags opened inside it is text, and so are they and its own open tag: none of them can pair now
    if (at < open.length - 1) {
      for (const crossed of open.slice(at + 1)) dead.set(crossed.name, (dead.get(crossed.name) ?? 0) + 1);
      open.length = at;
      continue;
    }
    paired.push(open[at], tag);
    open.pop();
  }
  return paired.sort((a, b) => a.start - b.start);
}

/**
 * The text as runs lettered alike, in order, with the tags taken out; neighbouring runs always differ. Plain text is
 * one run in the {@link PLAIN_RUN} style (none for empty text).
 */
export function parseRichText(text: string): TextRun[] {
  text = withBreaks(text);
  const runs: TextRun[] = [];
  const push = (piece: string, style: RunStyle): void => {
    if (piece === "") return;
    const last = runs.at(-1);
    if (last && sameStyle(last, style)) last.text += piece;
    else runs.push({ ...style, text: piece });
  };
  // What is open, innermost last: bold and italic count how deep they are, a size is the innermost one
  let bold = 0, italic = 0;
  const sizes: number[] = [];
  const style = (): RunStyle => ({ bold: bold > 0, italic: italic > 0, scale: sizes.at(-1) ?? 1 });
  let at = 0;
  for (const tag of pairedTags(text)) {
    push(text.slice(at, tag.start), style());
    at = tag.end;
    const step = tag.close ? -1 : 1;
    if (tag.name === "b") bold += step;
    else if (tag.name === "i") italic += step;
    else if (tag.close) sizes.pop();
    else sizes.push(tag.scale ?? 1);
  }
  push(text.slice(at), style());
  return runs;
}

/** The text without its markup: what the lettering says, as words. Text without tags comes back as it is. */
export function stripRichText(text: string): string;
export function stripRichText(text: string | null): string | null;
export function stripRichText(text: string | undefined): string | undefined;
export function stripRichText(text: string | null | undefined): string | null | undefined {
  if (!text || !text.includes("[")) return text;
  return parseRichText(text).map((run) => run.text).join("").replaceAll(EXACT_BREAK, "\n");
}

/** Whether the text has markup that changes how any of it is lettered. */
export function hasRichText(text: string): boolean {
  return text.includes("[") && (pairedTags(text).length > 0 || withBreaks(text) !== text);
}

export const sameStyle = (a: RunStyle, b: RunStyle): boolean => a.bold === b.bold && a.italic === b.italic && a.scale === b.scale;
