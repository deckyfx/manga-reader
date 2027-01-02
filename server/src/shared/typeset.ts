/**
 * Typesetting shared by the server (burning text into the page) and the Studio (live preview while editing), so the
 * preview matches the burned result. Browser-safe: fonts come in as bytes and nothing here touches the file system or
 * sharp. Finding a block's text area needs the cleaned page and the bubble detector, so that stays on the server; the
 * area is stored with the block and reused here.
 */
import { parse } from "opentype.js";
import { hyphenateSync } from "hyphen/en";
import { chooseMember, faceKindOf, familyOf, type FaceKind } from "./font-family";
import { LetteringFace, letterForms, pathData, transform as movePoints, type FaceTraits, type FallbackFont } from "./lettering-face";
import { LineBreaker, type BlockStyle } from "./line-breaks";
import { isName } from "./name-words";
import { parseRichText, PLAIN_RUN, sameStyle, type RunStyle } from "./rich-text";
import { RunLook } from "./run-look";
import { TextRows, type AreaGeometry, type Frame } from "./text-rows";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const FONT_VARIANTS = ["regular", "bold", "italic"] as const;
export type FontVariant = (typeof FONT_VARIANTS)[number];

/**
 * A font somebody installed by putting its file in the server's fonts folder (`data/fonts`), named by that file. It
 * is lettered as an ordinary font: no crossbar I of its own (see {@link FaceTraits}), and the symbols it lacks come from
 * the same fallback as Anime Ace's.
 */
export type InstalledFont = `${string}.${"ttf" | "otf" | "TTF" | "OTF"}`;
/** What a style's `font` names: an Anime Ace variant, or an installed font. */
export type FontChoice = FontVariant | InstalledFont;
/** An installed font's file name: no folders, no leading dot, a TrueType or OpenType extension. */
export const INSTALLED_FONT_PATTERN = "^[A-Za-z0-9][A-Za-z0-9 _.()+-]{0,118}\\.(ttf|otf|TTF|OTF)$";
const INSTALLED_FONT = new RegExp(INSTALLED_FONT_PATTERN);
export const isInstalledFont = (font: string): font is InstalledFont => INSTALLED_FONT.test(font);
const isVariant = (font: string): font is FontVariant => (FONT_VARIANTS as readonly string[]).includes(font);

/** The installed fonts these styles letter in, each once. */
export function installedFontsIn(styles: readonly TextStyle[]): InstalledFont[] {
  return [...new Set(styles.flatMap((style) => (style.font !== undefined && isInstalledFont(style.font) ? [style.font] : [])))];
}

/**
 * The font files lettering needs: the variants a block can have, the symbols none of them has (♥ ♪ ★), the plain
 * characters a lettering font lacks or draws as something else (`ascii`: Anime Ace's braces are emphasis marks, and it
 * has no caret), and kana and kanji (`japanese`: Japanese left in a bubble, lettered rather than boxed).
 */
export const FONT_NAMES = [...FONT_VARIANTS, "symbols", "ascii", "japanese"] as const;
export type FontName = (typeof FONT_NAMES)[number];

export const TEXT_ALIGNS = ["left", "center", "right"] as const;
export type TextAlign = (typeof TEXT_ALIGNS)[number];

/**
 * Which way lettering runs in its box. `horizontal` is ordinary lines; `sideways` is the whole block turned a quarter
 * turn clockwise, so it reads from top to bottom along the box's long side, as scanlations letter a tall narrow caption
 * or a book's spine; `stacked` is upright letters one under another, a word to a column and the columns left to right,
 * for a short title or sign; `auto` (the default) is horizontal unless the box is so narrow that one of the others does
 * plainly better (see {@link Typesetter.layout}).
 */
export const ORIENTATIONS = ["auto", "horizontal", "sideways", "stacked"] as const;
export type Orientation = (typeof ORIENTATIONS)[number];
/** The orientation a layout came out in: `auto` decides on one of the others. */
export type LaidOrientation = Exclude<Orientation, "auto">;

/** Every font file, read by `load` — from disk by the server, over HTTP by the Studio. */
export async function loadFonts(load: (name: FontName) => Promise<ArrayBuffer>): Promise<Record<FontName, ArrayBuffer>> {
  const [regular, bold, italic, symbols, ascii, japanese] = await Promise.all(FONT_NAMES.map(load));
  return { regular, bold, italic, symbols, ascii, japanese };
}

/** Per-block overrides; every field is optional and falls back to the automatic layout. */
export interface TextStyle {
  /** Anime Ace variant (default: bold), or an installed font; one that isn't loaded letters as the default. */
  font?: FontChoice;
  /** Fixed size in page pixels; absent means the largest size that fits, capped by the page size. */
  font_size?: number;
  /**
   * Size against the page's shared lettering size (1 = the same): a shout larger, a whisper smaller. Replaces the
   * emphasis measured from the original lettering; ignored with a fixed `font_size`.
   */
  scale?: number;
  /** `#rrggbb`; absent means black on light backgrounds, white on dark ones. */
  fill?: string;
  stroke?: string;
  /** Outline width in page pixels (0 = none); absent means 14% of the font size. */
  stroke_width?: number;
  align?: TextAlign;
  /** Line spacing as a multiple of the font size (default 1.1). */
  line_height?: number;
  /** Letter everything in capitals, as comics do (default true). */
  uppercase?: boolean;
  /** Clockwise rotation in degrees around the text box centre. */
  rotation?: number;
  /**
   * Which way the text runs: absent is `auto` for a block on a page (see {@link typesetBlock}). A `sideways` block is
   * turned, and then rotated by `rotation` like any other.
   */
  orientation?: Orientation;
  /** Explicit text box in page pixels, used instead of the detected bubble interior. */
  box?: Box;
  /** Moves the detected area by this many page pixels, keeping its shape; ignored with an explicit box. */
  offset?: { x: number; y: number };
}

/** Where text may be placed: a mask local to `bound` (1 = allowed). */
export interface TextArea {
  bound: Box;
  mask: Uint8Array;
  /** Dark background → light text by default. */
  dark: boolean;
}

/** A text area as stored with a block: the mask run-length encoded (see {@link encodeMask}). */
export interface StoredArea {
  bound: Box;
  dark: boolean;
  mask: number[];
}

/**
 * Where the runs of a line change (see `rich-text.ts`): each span goes on up to `end`, a position in the line's `text`
 * and `forms`, in the look of the layout's `runs[run]`. A plain line is one span in run 0, the block's own lettering.
 */
export interface LineSpan {
  end: number;
  run: number;
}

export interface LayoutLine {
  /** What the line says. */
  text: string;
  /** The same, as the characters whose glyphs draw it (see {@link letterForms}). */
  forms: string;
  spans: LineSpan[];
  /** Left edge and baseline, local to the area's bound. */
  x: number;
  baseline: number;
  width: number;
}

export interface TextLayout {
  fontSize: number;
  /**
   * The largest size the text would have fitted at with the same hyphens, which a better-shaped block may be a little
   * under. This, not `fontSize`, is what a page's shared size is taken from, so that size is given up once.
   */
  largestFit: number;
  lines: LayoutLine[];
  /** False when the text overflowed its area (auto: even at the minimum size; fixed: at the chosen size). */
  fits: boolean;
  /** The looks the lines' spans name, the block's own first: one for plain text. */
  runs: RunStyle[];
  /**
   * Which way the lines run. A sideways layout's lines are placed in the area turned a quarter turn (its width and
   * height swapped, about the same centre), and {@link Typesetter.paths} turns them back.
   */
  orientation: LaidOrientation;
  /** A word had to be broken across lines (at a hyphen added, or between a stacked word's columns). */
  brokenWords: boolean;
}

/** A layout's glyph outlines (local to the area's bound) with the colours to draw them in: stroke first, then fill. */
export interface LetteringPaths {
  d: string;
  fill: string;
  stroke: string;
  strokeWidth: number;
  /** Bounding box of the glyphs (local to the area's bound, stroke not included). */
  bounds: { x1: number; y1: number; x2: number; y2: number };
  /**
   * Runs drawn bolder than their face (see `run-look.ts`): their glyphs again, which are stroked this wide in the fill
   * colour over the fill, and outlined that much wider beneath it. Absent when there are none.
   */
  bold?: { d: string; width: number }[];
}

/** Text rendered as a transparent SVG placed at (x, y) on the page. */
export interface TextPatch {
  x: number;
  y: number;
  width: number;
  height: number;
  svg: string;
}

const DEFAULT_FONT: FontVariant = "bold";
/**
 * ASCII punctuation and symbols (`{ } ^ ~ @`…): what the `ascii` fallback font is for. Never a letter or a digit, which
 * a font lacking them should be seen to lack (the page checks say so) rather than be lettered in another font.
 */
export const isAsciiPunctuation = (char: string): boolean => /^[!-/:-@[-`{-~]$/.test(char);
/**
 * Kana, kanji and the marks that go with them (ー, the iteration, closing and ditto marks, the brackets English has no
 * stand-in for): what the `japanese` fallback font is for. Never the punctuation the stand-ins write the English way
 * (`「」` as quotes, `、` as a comma, `・`, `〜`), which would otherwise be drawn from it, since what a fallback draws
 * is taken before a stand-in; and never Latin.
 */
const JAPANESE = /^[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー゠゛゜〃〆〈〉《》【】〔〕〖〗〘〙〚〛〝〞〟〰〽〒〓※‥ｰﾞﾟ]$/u;
export const isJapaneseScript = (char: string): boolean => JAPANESE.test(char);
/**
 * In all three Anime Ace files `I` has crossbars and `i` is the plain capital, and `{` `}` are emphasis marks (short
 * strokes fanning out), not braces.
 */
const ANIME_ACE: FaceTraits = { plainI: "i", borrowed: "{}" };
/** A font added here says for itself whether its I works that way. */
export const FACE_TRAITS: Record<FontVariant, FaceTraits> = { regular: ANIME_ACE, bold: ANIME_ACE, italic: ANIME_ACE };
const LINE_HEIGHT = 1.1;
/** The smallest size an automatic layout goes down to before it lets the text overflow. */
export const MIN_FONT_SIZE = 10;
const STROKE_RATIO = 0.14;
/** Word widths are measured once at this size and scaled (advance width is linear in font size). */
const MEASURE_SIZE = 100;
/** Words shorter than this are never hyphenated; each part keeps at least HYPHEN_MIN_PART letters. */
const HYPHEN_MIN_WORD = 7;
const HYPHEN_MIN_PART = 3;
/** What a hyphen costs when ways of breaking a word are compared; least at one the word already has. */
const HYPHEN_COST = 0.3;
/** …and more where it strands a stub of a word: `SERI-OUS` reads worse than `UNBE-LIEVABLE`. */
const STUB_COST = 0.4;
const STUB_LETTERS = 3;
/**
 * The share of its size a block may give up to have fewer hyphens, against the size it would have with a break allowed
 * anywhere. Past it the next-worse breaks are used: lettering much smaller than its neighbours' is as plain a fault as
 * a hyphen, and harder to read.
 */
const HYPHEN_SIZE_LOSS = 0.25;
/** Less where the block would end up small anyway: under this many pixels, or this share of the size asked for. */
const SMALL_SIZE_LOSS = 0.2;
const SMALL_SIZE = 14;
const SMALL_SHARE = 0.5;
/**
 * A better-shaped block may be this much smaller than the largest that fits, and each share of the size given up costs
 * this much: a tenth of the size for a block that was plainly ragged, nothing for one that was nearly right.
 */
const SHAPE_SIZE_RANGE = 0.85;
const SIZE_COST = 6;
/** Share of its bounds an area fills, from a round bubble (π/4) to a box. */
const ROUND_FILL = 0.82;
const BOX_FILL = 0.96;
/** Line counts weighed at one size, from the fewest that fit: more than this many extra lines never make a better block. */
const LINE_COUNTS_TRIED = 8;
/**
 * How much breaking words is worth trying, so that a whole chapter pasted into a bubble can't freeze the preview: about
 * this many pieces of text in all for seeing what fits, and for weighing what does. Dialogue is nowhere near either (a
 * 20-word block has every pair of 25 breaks tried, and 60 of them weighed); past them the widest words are broken first.
 */
const SPLIT_BUDGET = 6000;
const WEIGH_BUDGET = 1200;
const LEAST_TRIES = 4;
const SOFT_HYPHEN = "­";
/** How many row heights between a mixed text's largest and smallest runs are tried for it (see mixedRowScales). */
const MIXED_ROW_STEPS = 4;
/** How many sizes, one under another, each of those row heights is tried at before it is given up. */
const MIXED_SIZE_TRIES = 16;
/** Stacked letters sit closer than lines do: a capital is most of a line's height. */
const STACKED_LINE_HEIGHT = 1;
/** Room between stacked columns, as a share of the size. */
const STACKED_COLUMN_GAP = 0.35;
/**
 * When `auto` tries another orientation: the interior is at least this many times as tall as it is wide. A box any
 * wider — every ordinary speech bubble — is always horizontal, whatever the text.
 */
const AUTO_TALL = 2;
/**
 * Another orientation wins only where the horizontal lines are starved: they overflow and it doesn't, or it letters at
 * least AUTO_GAIN times their size — AUTO_GAIN_BROKEN times, when they would break words and it wouldn't. Dialogue in
 * an ordinary tall bubble stays horizontal, as scanlations letter it; only a box too narrow for its words is turned.
 */
const AUTO_GAIN = 2;
const AUTO_GAIN_BROKEN = 1.25;
/**
 * Upright letters read more easily than turned ones, so where `auto` would turn a block sideways it stacks it instead,
 * as long as stacked letters it at this share of the sideways size at least: below that (a long sentence in many thin
 * columns) the letters get too small to be worth it, and sideways is kept.
 */
const AUTO_STACKED_SHARE = 0.6;
/** The automatic size is capped at page height / this, so lettering stays in proportion to the page. */
const PAGE_SIZE_DIVISOR = 40;
/**
 * Emphasis: a block whose original lettering is this much larger than the page's typical lettering keeps that
 * proportion in translation. Measured on 656 blocks: at 1.5 the flagged ones were shouts, titles and screams almost
 * without exception, *except* short texts, where the detector's padding is a large share of the box — hence a
 * stricter ratio below EMPHASIS_SHORT_CHARS characters.
 */
const EMPHASIS_RATIO = 1.5;
const EMPHASIS_RATIO_SHORT = 1.8;
const EMPHASIS_SHORT_CHARS = 5;
/** A page needs this many blocks with source text before "typical lettering" means anything. */
const EMPHASIS_MIN_PEERS = 3;
/** However large the original, emphasis stops at this multiple of the page cap. */
const EMPHASIS_CEILING = 2;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
/** Part of a word or of a line: its letters, the forms that draw them, and the runs they are in. */
interface Piece {
  text: string;
  /** The characters whose glyphs draw it; as long as `text`, so a hyphen cuts both at the same place. */
  forms: string;
  spans: LineSpan[];
}

/** A wrappable piece of text; `glue` pieces join the previous piece without a space (e.g. after "/"). */
interface Token extends Piece {
  glue: boolean;
  /** A line break was typed before this piece: it has to start a line, whatever is left of the one before. */
  startsLine: boolean;
  /** Somebody's name, as far as that can be seen: never hyphenated while there is another way. */
  name: boolean;
  /** Width of its forms at MEASURE_SIZE. */
  width: number;
}

/** Lines that fit: the size they are at, and the largest there was room for. */
interface Arrangement {
  size: number;
  largest: number;
  lines: LayoutLine[];
  /** A word was broken across lines at a hyphen that was added. */
  broken: boolean;
}

/** One place a word may be broken in two. */
interface Split {
  /** Which token, and before which of its characters. */
  index: number;
  at: number;
  /** The word has a hyphen there already. */
  own: boolean;
  /** It breaks somebody's name (not the honorific off it). */
  name: boolean;
  cost: number;
}

/** Everything one layout pass needs, resolved from the style. */
interface LayoutContext {
  /** The block's own face: spaces are measured in it, and lines placed by its capitals. */
  face: LetteringFace;
  /** How each run is drawn, by the index its spans name; the block's own lettering first. */
  looks: RunLook[];
  runs: RunStyle[];
  tokens: Token[];
  geometry: AreaGeometry;
  rows: TextRows;
  lineHeight: number;
  /**
   * The largest run's size against the block's. Rows are this much taller, so every line has room for it; `mixed` says
   * some runs are smaller, and then each line is given only the height of its own largest run once the breaks are found.
   */
  rowScale: number;
  mixed: boolean;
  align: TextAlign;
}

/** The look of a piece of text lettered all alike. */
const plainSpans = (length: number): LineSpan[] => [{ end: length, run: 0 }];

/** The part of a piece from `from` up to `to`, its spans cut to match. */
function slicePiece(piece: Piece, from: number, to = piece.text.length): Piece {
  const spans: LineSpan[] = [];
  let start = 0;
  for (const span of piece.spans) {
    const end = Math.min(span.end, to);
    if (end > Math.max(start, from)) spans.push({ end: end - from, run: span.run });
    start = span.end;
  }
  return { text: piece.text.slice(from, to), forms: piece.forms.slice(from, to), spans };
}

/** A piece with `extra` (a hyphen) after it, in the look of its last letter. */
function extendPiece(piece: Piece, extra: string): Piece {
  const spans = piece.spans.map((span) => ({ ...span }));
  const last = spans.at(-1);
  if (last) last.end += extra.length;
  else spans.push(...plainSpans(extra.length));
  return { text: piece.text + extra, forms: piece.forms + extra, spans };
}

/** Two pieces of a line as one, a space between them when `gap`: the space is in the block's own lettering. */
function joinPieces(first: Piece, second: Piece, gap: boolean): Piece {
  const spans = first.spans.map((span) => ({ ...span }));
  const add = (end: number, run: number): void => {
    const last = spans.at(-1);
    if (last?.run === run) last.end = end;
    else spans.push({ end, run });
  };
  const space = gap ? " " : "";
  if (gap) add(first.text.length + 1, 0);
  const shift = first.text.length + space.length;
  for (const span of second.spans) add(span.end + shift, span.run);
  return { text: first.text + space + second.text, forms: first.forms + space + second.forms, spans };
}

/** Width of a piece at `size`, each run in its own look. */
function measure(looks: readonly RunLook[], piece: Piece, size: number): number {
  let width = 0, start = 0;
  for (const { end, run } of piece.spans) {
    width += looks[run].advance(piece.forms.slice(start, end), size);
    start = end;
  }
  return width;
}

/** The largest size, against the block's, of the runs a line has letters in. A space is never what makes a line tall. */
function lineScale(runs: readonly RunStyle[], line: Pick<LayoutLine, "forms" | "spans">): number {
  let scale = 0, start = 0;
  for (const { end, run } of line.spans) {
    if (line.forms.slice(start, end).trim()) scale = Math.max(scale, runs[run].scale);
    start = end;
  }
  return scale || 1;
}

/**
 * The row heights, against the block's size, that text of runs of these sizes is fitted in: as tall as its largest
 * run first, which always holds it, and then shorter, down to its smallest, since most lines hold no large run. Each
 * fit is kept only when its lines fit as tall as they really are (see {@link Typesetter.compact}).
 */
function mixedRowScales(scales: readonly number[]): number[] {
  const most = scales.reduce((top, scale) => Math.max(top, scale), 0);
  const least = scales.reduce((bottom, scale) => Math.min(bottom, scale), most);
  return Array.from({ length: MIXED_ROW_STEPS + 1 }, (_, step) => most - ((most - least) * step) / MIXED_ROW_STEPS);
}

/** A whole-box area: an explicit text box, or a sound-effect region. */
export function rectArea(box: Box, dark: boolean): TextArea {
  const bound = { x: Math.round(box.x), y: Math.round(box.y), w: Math.max(1, Math.round(box.w)), h: Math.max(1, Math.round(box.h)) };
  return { bound, mask: new Uint8Array(bound.w * bound.h).fill(1), dark };
}

/** Run lengths of a 0/1 mask, alternating and starting with a (possibly empty) run of zeros. */
export function encodeMask(mask: Uint8Array): number[] {
  const runs: number[] = [];
  let value = 0, run = 0;
  for (const v of mask) {
    if ((v ? 1 : 0) === value) {
      run++;
      continue;
    }
    runs.push(run);
    value = 1 - value;
    run = 1;
  }
  runs.push(run);
  return runs;
}

export function decodeMask(runs: readonly number[], length: number): Uint8Array {
  const mask = new Uint8Array(length);
  let i = 0;
  runs.forEach((run, k) => {
    if (k % 2 === 1) mask.fill(1, i, Math.min(length, i + run));
    i += run;
  });
  return mask;
}

/** The same area moved by `offset` (the mask keeps its shape). */
export function shiftArea(area: TextArea, offset?: { x: number; y: number }): TextArea {
  if (!offset || (!offset.x && !offset.y)) return area;
  return { ...area, bound: { ...area.bound, x: area.bound.x + offset.x, y: area.bound.y + offset.y } };
}

/** Largest automatic font size for a page (page height / 40). */
export const pageMaxFontSize = (pageHeight: number): number => Math.round(pageHeight / PAGE_SIZE_DIVISOR);

/**
 * Roughly how large the original lettering is, in page pixels: the largest square glyph that packs the source's
 * characters into the detected box, in columns when the box is taller than wide (vertical Japanese) and in rows
 * otherwise. A tight box gives the glyph size itself; a padded one overstates it, most for short texts.
 * Null when there is nothing to measure.
 */
export function sourceGlyphSize(box: Box, text: string): number | null {
  const chars = [...text.replace(/\s/g, "")].length;
  if (chars === 0 || box.w <= 0 || box.h <= 0) return null;
  const [along, across] = box.h >= box.w ? [box.h, box.w] : [box.w, box.h];
  // Binary search on the glyph size: bigger glyphs need more columns, each as wide as a glyph
  let lo = 1, hi = Math.floor(Math.min(along, across));
  while (lo < hi) {
    const glyph = Math.ceil((lo + hi) / 2);
    const perColumn = Math.floor(along / glyph);
    if (perColumn >= 1 && Math.ceil(chars / perColumn) * glyph <= across) lo = glyph;
    else hi = glyph - 1;
  }
  return lo;
}

/**
 * How much larger than the page's typical lettering each emphasised block was drawn originally, by block id — or the
 * `scale` its style sets, which wins over what the original suggests. Only blocks on the automatic size take part: a
 * fixed size is somebody's decision and overrides this.
 */
export function emphasisScales(entries: readonly TypesetEntry[]): Map<number, number> {
  const scales = new Map<number, number>();
  for (const { id, style } of entries) {
    if (style.font_size === undefined && style.scale !== undefined && style.scale > 0) scales.set(id, style.scale);
  }
  const measured = entries.flatMap((e) => {
    if (e.style.font_size !== undefined || !e.source) return [];
    const glyph = sourceGlyphSize(e.source.box, e.source.text);
    return glyph === null ? [] : [{ id: e.id, glyph, chars: [...e.source.text.replace(/\s/g, "")].length }];
  });
  if (measured.length < EMPHASIS_MIN_PEERS) return scales;
  const sorted = measured.map((m) => m.glyph).sort((a, b) => a - b);
  const typical = sorted[Math.floor((sorted.length - 1) / 2)];
  for (const m of measured) {
    // Still a sample of the page's lettering above, but its size is decided
    if (scales.has(m.id)) continue;
    const ratio = m.glyph / typical;
    if (ratio >= (m.chars < EMPHASIS_SHORT_CHARS ? EMPHASIS_RATIO_SHORT : EMPHASIS_RATIO)) scales.set(m.id, ratio);
  }
  return scales;
}

export function storedArea(area: TextArea): StoredArea {
  return { bound: area.bound, dark: area.dark, mask: encodeMask(area.mask) };
}

export function areaFromStored(stored: StoredArea): TextArea {
  return { bound: stored.bound, dark: stored.dark, mask: decodeMask(stored.mask, stored.bound.w * stored.bound.h) };
}

/** Where a line may end inside a word: after a slash, and after a dash or trailing dots that run on (`WAIT--WHAT`). */
const BREAK_INSIDE = /(?<=\/)|(?<=[\p{L}\p{N}](?:--|\.{2,}|…)["'”’]?)(?=["'“‘]?[\p{L}\p{N}])/u;

/**
 * The words of each line typed into `text`, as typed (`typed`) and as they will be lettered (`words`: in capitals when
 * asked, each with the runs its letters are in). Capitals are made run by run, since a letter's capital may be longer
 * than it (ŉ) and each run has to keep its own.
 */
function typedLines(text: string, spans: readonly LineSpan[], uppercase: boolean): { typed: string[]; words: Piece[]; exactBefore: boolean; exactAfter: boolean }[] {
  const whole: Piece = { text, forms: text, spans: [...spans] };
  let lineStart = 0;
  // What ends each line: a newline, or `[br]`'s line separator (EXACT_BREAK), which is kept exactly
  const ends = [...text.matchAll(/\r\n|[\r\n\u2028]/g)].map((match) => match[0] === "\u2028");
  return text.split(/\r\n|[\r\n\u2028]/).map((line, row) => {
    const found = [...line.matchAll(/\S+/g)];
    const words = found.map((match) => {
      const at = lineStart + match.index;
      const parts = slicePiece(whole, at, at + match[0].length);
      let word = "", start = 0;
      const wordSpans: LineSpan[] = [];
      for (const { end, run } of parts.spans) {
        const piece = parts.text.slice(start, end);
        word += uppercase ? piece.toUpperCase() : piece;
        wordSpans.push({ end: word.length, run });
        start = end;
      }
      return { text: word, forms: word, spans: wordSpans };
    });
    lineStart += line.length + (text.startsWith("\r\n", lineStart + line.length) ? 2 : 1);
    return { typed: found.map((match) => match[0]), words, exactBefore: ends[row - 1] ?? false, exactAfter: ends[row] ?? false };
  });
}

/**
 * The text as wrappable pieces. Line breaks typed into the text are kept: the first word after one starts a new line.
 * Several newlines in a row count as one — a blank line inside a bubble is mostly wasted space, left by a reader or an
 * engine. `[br]` is kept exactly (EXACT_BREAK): an empty line between two of them is a blank line, an empty piece of
 * its own. `spans` say which run each part of `text` is in; a word may be in several.
 */
function tokenize(text: string, spans: readonly LineSpan[], uppercase: boolean, face: LetteringFace, looks: readonly RunLook[]): Token[] {
  const tokens: Token[] = [];
  let broken = false;
  for (const [row, { typed, words, exactBefore, exactAfter }] of typedLines(text, spans, uppercase).entries()) {
    if (words.length === 0) {
      // Between two `[br]`s, after some text: a blank line that was asked for
      if (exactBefore && exactAfter && tokens.length > 0) {
        tokens.push({ text: "", forms: "", spans: [], width: 0, glue: false, startsLine: true, name: false });
        broken = true;
        continue;
      }
      broken ||= row > 0;
      continue;
    }
    for (const [index, word] of words.entries()) {
      // The forms are decided on the whole word: a piece of it no longer shows which I is the pronoun
      const letters: Piece = { ...word, forms: letterForms(word.text, face.traits) };
      // Told from how the words were typed, which capitals hide
      const name = isName(typed, index, text);
      let cut = 0;
      word.text.split(BREAK_INSIDE).forEach((part, i) => {
        const piece = slicePiece(letters, cut, cut + part.length);
        tokens.push({
          ...piece,
          width: measure(looks, piece, MEASURE_SIZE),
          glue: i > 0,
          startsLine: broken && index === 0 && i === 0,
          name,
        });
        cut += part.length;
      });
      broken = false;
    }
    broken = true;
  }
  // A blank line with nothing after it would only push the text up
  while (tokens.length > 0 && tokens.at(-1)!.text === "") tokens.pop();
  return tokens;
}

function areaGeometry(area: TextArea): AreaGeometry | null {
  const { mask } = area;
  const w = area.bound.w, h = area.bound.h;
  let sumX = 0, sumY = 0, count = 0;
  let x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      sumX += x;
      sumY += y;
      count++;
      if (x < x0) x0 = x;
      if (x >= x1) x1 = x + 1;
      if (y < y0) y0 = y;
      if (y >= y1) y1 = y + 1;
    }
  }
  if (count === 0) return null;
  const cx = Math.round(sumX / count), cy = sumY / count;
  const left = new Int32Array(h), right = new Int32Array(h);
  for (let y = 0; y < h; y++) {
    if (!mask[y * w + cx]) {
      left[y] = right[y] = cx;
      continue;
    }
    let l = cx, r = cx + 1;
    while (l > 0 && mask[y * w + l - 1]) l--;
    while (r < w && mask[y * w + r]) r++;
    left[y] = l;
    right[y] = r;
  }
  return { left, right, cx, cy, width: w, height: h, aspect: (x1 - x0) / (y1 - y0), fill: count / ((x1 - x0) * (y1 - y0)) };
}

/** The smallest size a block may be lettered at for the sake of its hyphens, when `freest` is what it could have. */
function smallestInstead(freest: number, asked: number): number {
  const size = freest * (1 - HYPHEN_SIZE_LOSS);
  const small = size < Math.max(SMALL_SIZE, asked * SMALL_SHARE);
  return Math.ceil(small ? freest * (1 - SMALL_SIZE_LOSS) : size);
}

/** How many ways of breaking words a budget allows for a text of this many pieces. */
const tries = (budget: number, pieces: number): number => Math.max(LEAST_TRIES, Math.floor(budget / pieces));

/** The breaks in the widest words, `most` of them at the most, in reading order. */
function widestSplits(splits: Split[], tokens: readonly Token[], most: number): Split[] {
  if (splits.length <= most) return splits;
  const kept = new Set(splits.toSorted((a, b) => tokens[b.index].width - tokens[a.index].width).slice(0, most));
  return splits.filter((split) => kept.has(split));
}

/**
 * Sets of breaks to try, the milder ones first: one hyphen before two, and an ordinary word before a name. Each tier is
 * only made when the ones before it came to nothing, and none is larger than the text's share of SPLIT_BUDGET.
 */
function* hyphenTiers(tokens: readonly Token[]): Generator<Split[][]> {
  const splits = tokens.flatMap((token, index) => wordBreaks(token.text).map(({ at, own }): Split => {
    const letters = (part: string): number => (part.match(/\p{L}/gu) ?? []).length;
    const stub = !own && Math.min(letters(token.text.slice(0, at)), letters(token.text.slice(at))) <= STUB_LETTERS;
    return { index, at, own, name: token.name && !own, cost: own && !token.name ? 0 : HYPHEN_COST + (stub ? STUB_COST : 0) };
  }));
  const most = tries(SPLIT_BUDGET, tokens.length);
  const singles = (from: Split[]): Split[][] => widestSplits(from, tokens, most).map((split) => [split]);
  // n breaks make n(n - 1) / 2 pairs
  const paired = Math.floor((1 + Math.sqrt(1 + 8 * most)) / 2);
  const pairs = (from: Split[]): Split[][] => {
    const kept = widestSplits(from, tokens, paired);
    return kept.flatMap((first, i) => kept.slice(i + 1).map((second) => [first, second]));
  };
  const ordinary = splits.filter((split) => !split.name), names = splits.filter((split) => split.name);
  yield singles(ordinary);
  yield pairs(ordinary);
  if (names.length === 0) return;
  yield singles(names);
  yield pairs(splits).filter((pair) => pair.some((split) => split.name));
}

/** The block with some of its words broken in two. */
interface Variant {
  splits: Split[];
  tokens: Token[];
  breaker: LineBreaker;
}

/** The tiers of {@link hyphenTiers} made into blocks as they are asked for, and kept: they are gone through twice. */
class HyphenTiers {
  private readonly made: Variant[][] = [];
  private readonly coming: Iterator<Split[][]>;

  constructor(tokens: readonly Token[], private readonly make: (splits: Split[]) => Variant) {
    this.coming = hyphenTiers(tokens);
  }

  *all(): Generator<Variant[]> {
    for (let i = 0; ; i++) {
      if (i === this.made.length) {
        const next = this.coming.next();
        if (next.done) return;
        this.made.push(next.value.map(this.make));
      }
      yield this.made[i];
    }
  }
}

/** Points already worked out: the same words come back at every size, and each time a block is dragged. */
const knownPoints = new Map<string, readonly number[]>();
const KNOWN_POINTS_MOST = 2000;

/** English hyphenation points (Knuth–Liang patterns), left to right, keeping HYPHEN_MIN_PART characters on each side. */
function hyphenationPoints(word: string): readonly number[] {
  const known = knownPoints.get(word);
  if (known) return known;
  const points: number[] = [];
  let at = 0;
  for (const ch of hyphenateSync(word.toLowerCase())) {
    if (ch !== SOFT_HYPHEN) at++;
    else if (at >= HYPHEN_MIN_PART && word.length - at >= HYPHEN_MIN_PART) points.push(at);
  }
  if (knownPoints.size >= KNOWN_POINTS_MOST) knownPoints.clear();
  knownPoints.set(word, points);
  return points;
}

/** After a word's own hyphen, between two real words: `HALF-HEARTED`, but not a stutter, which is one word to the reader. */
function ownHyphens(word: string): { at: number; own: boolean }[] {
  return [...word.matchAll(/(?<=(\p{L}{3,}))[-‐‑](?=(\p{L}{3,}))/gu)].flatMap(({ 1: before, 2: after, index }) =>
    after.toLowerCase().startsWith(before.toLowerCase()) ? [] : [{ at: index + 1, own: true }]);
}

/** Where a word may be broken in two, left to right: at its own hyphens, and inside a run of HYPHEN_MIN_WORD letters or more. */
function wordBreaks(word: string): { at: number; own: boolean }[] {
  const breaks = ownHyphens(word);
  for (const { 0: letters, index } of word.matchAll(/\p{L}+/gu)) {
    if (letters.length < HYPHEN_MIN_WORD) continue;
    for (const at of hyphenationPoints(letters)) breaks.push({ at: index + at, own: false });
  }
  return breaks.sort((a, b) => a.at - b.at);
}

/** One of the faces a block's runs may be lettered in, and what it is. */
interface FamilyFace {
  face: LetteringFace;
  kind: FaceKind;
}

/** What each of Anime Ace's files is. */
const VARIANT_KINDS: Record<FontVariant, FaceKind> = {
  regular: { bold: false, italic: false },
  bold: { bold: true, italic: false },
  italic: { bold: false, italic: true },
};

/**
 * The area turned a quarter turn anticlockwise about its centre, width and height swapped: lines laid out in it and
 * turned back clockwise (see {@link Typesetter.paths}) read from top to bottom along the area's long side.
 */
export function turnedArea(area: TextArea): TextArea {
  const { x, y, w, h } = area.bound;
  const mask = new Uint8Array(w * h);
  // Row v of the turned area is column w - 1 - v of the area, read from the top down
  for (let v = 0; v < w; v++) {
    for (let u = 0; u < h; u++) mask[v * h + u] = area.mask[u * w + (w - 1 - v)];
  }
  return { bound: { x: x + (w - h) / 2, y: y + (h - w) / 2, w: h, h: w }, mask, dark: area.dark };
}


/**
 * A letter to stack, with its width at MEASURE_SIZE; a word is its letters, and a typed line break starts a column.
 * Japanese also has how far it is drawn above and below the baseline, as shares of the size (see `stacked`).
 */
type StackedLetter = Piece & { width: number; reach?: { above: number; below: number } };
type StackedWord = StackedLetter[] & { newColumn?: boolean; blank?: boolean };

/** The text's words as letters to stack, in capitals unless the style says otherwise. */
function stackedWords(text: string, spans: readonly LineSpan[], uppercase: boolean, face: LetteringFace, looks: readonly RunLook[]): StackedWord[] {
  const stacked: StackedWord[] = [];
  for (const { words, exactBefore, exactAfter } of typedLines(text, spans, uppercase)) {
    // Between two `[br]`s, after some text: a blank line, which is an empty column here
    if (words.length === 0 && exactBefore && exactAfter && stacked.length > 0) {
      stacked.push(Object.assign([] as StackedLetter[], { newColumn: true, blank: true }));
      continue;
    }
    for (const [index, word] of words.entries()) {
      const letters: Piece = { ...word, forms: letterForms(word.text, face.traits) };
      const column: StackedWord = [];
      let from = 0;
      for (const char of word.text) {
        const letter = slicePiece(letters, from, from + char.length);
        from += char.length;
        column.push({ ...letter, width: measure(looks, letter, MEASURE_SIZE), ...(isJapaneseScript(char) ? { reach: drawnReach(looks, letter) } : {}) });
      }
      // A typed line break starts a column of its own
      if (index === 0 && stacked.length > 0) column.newColumn = true;
      stacked.push(column);
    }
  }
  // A blank column with nothing after it would only push the text aside
  while (stacked.at(-1)?.blank) stacked.pop();
  return stacked;
}

/** How far a letter is drawn above and below the baseline, as shares of the block's size. */
function drawnReach(looks: readonly RunLook[], letter: Piece): { above: number; below: number } {
  const look = looks[letter.spans[0]?.run ?? 0];
  const path = look.path(letter.forms, 0, 0, MEASURE_SIZE);
  if (path.commands.length === 0) return { above: 0, below: 0 };
  const box = path.getBoundingBox();
  return { above: -box.y1 / MEASURE_SIZE, below: box.y2 / MEASURE_SIZE };
}

/**
 * Words in columns of at most `cap` letters, left to right: a word shares the column before it, after a blank row, when
 * both fit, and one longer than a column goes on in the next (`broken`). A blank row is null.
 */
function packColumns(words: readonly StackedWord[], cap: number): { columns: (StackedLetter | null)[][]; broken: boolean } {
  const columns: (StackedLetter | null)[][] = [];
  let broken = false;
  for (const word of words) {
    // A blank line: a column of its own with nothing in it, which takes a column's gap of room
    if (word.blank) {
      columns.push([]);
      continue;
    }
    const column = columns.at(-1);
    if (column && !word.newColumn && column.length + 1 + word.length <= cap) {
      column.push(null, ...word);
      continue;
    }
    for (let i = 0; i < word.length; i += cap) columns.push(word.slice(i, i + cap));
    broken ||= word.length > cap;
  }
  return { columns, broken };
}

/** Left edge of a line of `width` inside the span [l, r], by alignment. */
function lineX(align: TextAlign, l: number, r: number, width: number): number {
  if (align === "left") return l;
  if (align === "right") return r - width;
  return (l + r) / 2 - width / 2;
}

const safeColor = (value: string | undefined, fallback: string): string => (value && HEX_COLOR.test(value) ? value : fallback);

export class Typesetter {
  /** Installed fonts parsed so far, by file name (see {@link addFont}). */
  private readonly installed = new Map<InstalledFont, LetteringFace>();

  /** `fallbacks` draw, in order, what a face can't (see {@link LetteringFace}). */
  constructor(private readonly faces: Record<FontVariant, LetteringFace>, private readonly fallbacks: readonly FallbackFont[]) {}

  /** Parses the three Anime Ace variants (regular, bold, italic) and the fonts that fill in what they lack. */
  static fromBuffers(buffers: Record<FontName, ArrayBuffer>): Typesetter {
    // The second only for ASCII punctuation: the dashes and curly quotes it also has are written as stand-ins, as before.
    // The third only for Japanese, which no lettering font has, so that it is lettered rather than drawn as empty boxes
    const fallbacks: FallbackFont[] = [
      parse(buffers.symbols),
      { font: parse(buffers.ascii), covers: isAsciiPunctuation },
      { font: parse(buffers.japanese), covers: isJapaneseScript },
    ];
    const face = (variant: FontVariant): LetteringFace => new LetteringFace(parse(buffers[variant]), FACE_TRAITS[variant], fallbacks);
    return new Typesetter({ regular: face("regular"), bold: face("bold"), italic: face("italic") }, fallbacks);
  }

  /** Parses an installed font so styles naming it letter in it. Throws when the bytes aren't a font opentype.js reads. */
  addFont(name: InstalledFont, buffer: ArrayBuffer): void {
    this.installed.set(name, new LetteringFace(parse(buffer), {}, this.fallbacks));
  }

  /** Whether this installed font has been added. */
  hasFont(name: InstalledFont): boolean {
    return this.installed.has(name);
  }

  private faceFor(style: TextStyle): LetteringFace {
    const font = style.font ?? DEFAULT_FONT;
    if (isVariant(font)) return this.faces[font];
    // An installed font that isn't loaded (still loading in the Studio, or its file is gone) letters as the default
    return this.installed.get(font) ?? this.faces[DEFAULT_FONT];
  }

  /**
   * The block's face and the faces of its family, which a bold or italic run may be lettered in: Anime Ace's three
   * files, or the installed fonts added that are named as the same family (see `font-family.ts`).
   */
  private family(style: TextStyle): { base: FamilyFace; members: FamilyFace[] } {
    const font = style.font ?? DEFAULT_FONT;
    const own = isVariant(font) ? undefined : this.installed.get(font);
    if (own && !isVariant(font)) {
      const members = familyOf(font, [...this.installed.keys()]).flatMap((name) => {
        const face = this.installed.get(name);
        return face ? [{ face, kind: faceKindOf(name) }] : [];
      });
      return { base: { face: own, kind: faceKindOf(font) }, members };
    }
    // An installed font that isn't loaded letters as the default, as faceFor has it
    const variant = isVariant(font) ? font : DEFAULT_FONT;
    return {
      base: { face: this.faces[variant], kind: VARIANT_KINDS[variant] },
      members: FONT_VARIANTS.map((v) => ({ face: this.faces[v], kind: VARIANT_KINDS[v] })),
    };
  }

  /** How each of these runs is drawn in a block of this style. */
  private looksFor(style: TextStyle, runs: readonly RunStyle[]): RunLook[] {
    const { base, members } = this.family(style);
    return runs.map((run) => {
      const { face, embolden, slant } = chooseMember(members, base, run);
      return new RunLook(face, run.scale, embolden, slant);
    });
  }

  /**
   * The text as the characters that will be drawn (see {@link LetteringFace.drawable}), its markup taken out: the runs
   * it is in, the block's own lettering first, where each starts and ends, and how each is drawn.
   */
  private prepare(text: string, style: TextStyle): { text: string; spans: LineSpan[]; runs: RunStyle[]; looks: RunLook[] } {
    const parsed = parseRichText(text);
    const runs: RunStyle[] = [PLAIN_RUN];
    const pieces = parsed.map(({ text: piece, ...run }) => {
      let index = runs.findIndex((known) => sameStyle(known, run));
      if (index < 0) index = runs.push(run) - 1;
      return { piece, run: index };
    });
    const looks = this.looksFor(style, runs);
    let drawn = "";
    const spans: LineSpan[] = [];
    for (const { piece, run } of pieces) {
      drawn += looks[run].face.drawable(piece);
      const last = spans.at(-1);
      if (last?.run === run) last.end = drawn.length;
      else if (drawn.length > (last?.end ?? 0)) spans.push({ end: drawn.length, run });
    }
    return { text: drawn, spans, runs, looks };
  }

  /**
   * The characters of `text` that would be drawn as the font's empty box: no glyph of the face that draws them — the
   * block's, or the one its run is in (a family's bold may cover less than its regular) — nor anything that stands in
   * for one (see {@link LetteringFace.drawable}). Each once, in the order they come.
   */
  undrawable(text: string, style: TextStyle = {}): string[] {
    const { text: drawn, spans, looks } = this.prepare(text, style);
    const missing = new Set<string>();
    let start = 0;
    for (const { end, run } of spans) {
      const { face } = looks[run];
      const piece = drawn.slice(start, end);
      start = end;
      for (const char of style.uppercase ?? true ? piece.toUpperCase() : piece) if (!/\s/.test(char) && !face.has(char)) missing.add(char);
    }
    return [...missing];
  }

  /**
   * The text laid out in its area, in the orientation the style asks for, horizontal when it asks for none: a block on a
   * page is lettered through {@link typesetBlock}, which makes that `auto`. `auto` is horizontal, except in an interior
   * at least AUTO_TALL times as tall as it is wide, where the text turned sideways is taken instead when the horizontal
   * lines are starved (see AUTO_GAIN) — stacked rather than sideways, when it letters nearly as large (see
   * AUTO_STACKED_SHARE), since upright letters read more easily than turned ones. The burn and the
   * Studio's preview both come here, so they decide alike.
   */
  layout(text: string, area: TextArea, maxFontSize: number, style: TextStyle = {}): TextLayout {
    const orientation = style.orientation ?? "horizontal";
    if (orientation === "horizontal") return this.horizontal(text, area, maxFontSize, style);
    if (orientation === "sideways") return this.horizontal(text, turnedArea(area), maxFontSize, style, "sideways");
    if (orientation === "stacked") return this.stacked(text, area, maxFontSize, style);
    return this.automatic(text, area, maxFontSize, style);
  }

  private automatic(text: string, area: TextArea, maxFontSize: number, style: TextStyle): TextLayout {
    const horizontal = this.horizontal(text, area, maxFontSize, style);
    const geometry = areaGeometry(area);
    if (!geometry || horizontal.lines.length === 0 || geometry.aspect * AUTO_TALL > 1) return horizontal;
    // Already as large as it may be, and whole: nothing else can do better
    const ceiling = style.font_size ?? Math.floor(maxFontSize);
    if (horizontal.fits && !horizontal.brokenWords && horizontal.largestFit >= ceiling) return horizontal;
    const starves = (other: TextLayout): boolean => other.fits && !other.brokenWords && (!horizontal.fits
      || other.fontSize >= horizontal.fontSize * (horizontal.brokenWords ? AUTO_GAIN_BROKEN : AUTO_GAIN));
    const sideways = this.horizontal(text, turnedArea(area), maxFontSize, style, "sideways");
    const stacked = this.stacked(text, area, maxFontSize, style);
    // Stacked wherever a turn is due and it letters well: in place of sideways, or where only stacked relieves the lines
    if (starves(sideways) ? stacked.fits && stacked.fontSize >= sideways.fontSize * AUTO_STACKED_SHARE : starves(stacked)) return stacked;
    return starves(sideways) ? sideways : horizontal;
  }

  /**
   * Word-wrapped lines of `text` inside the area's shape. With a fixed `style.font_size` the text is wrapped at that
   * size; otherwise at the largest up to `maxFontSize` that fits, or a little less where that makes a better-shaped
   * block (see {@link LineBreaker}). Each line gets the interior's width at its own height, so text follows oval and
   * cloud bubbles. Words are hyphenated as little as they can be without the lettering getting much smaller for it
   * (see {@link arrange}), and names last of all. A line break typed into `text` is kept. Runs of another size (see
   * `rich-text.ts`) are measured at it, and lines are made tall enough for the largest of them.
   */
  private horizontal(text: string, area: TextArea, maxFontSize: number, style: TextStyle, orientation: LaidOrientation = "horizontal"): TextLayout {
    const { text: drawn, spans, runs, looks } = this.prepare(text, style);
    const face = looks[0].face;
    const tokens = tokenize(drawn, spans, style.uppercase ?? true, face, looks);
    const geometry = areaGeometry(area);
    const about = { runs, orientation, brokenWords: false };
    if (tokens.length === 0 || !geometry) return { fontSize: 0, largestFit: 0, lines: [], fits: tokens.length === 0, ...about };

    const lineHeight = style.line_height ?? LINE_HEIGHT;
    const scales = tokens.flatMap((token) => token.spans.map((span) => runs[span.run].scale));
    const rowScale = scales.reduce((most, scale) => Math.max(most, scale), 0);
    const mixed = scales.some((scale) => scale !== rowScale);
    const contextAt = (scale: number): LayoutContext => ({
      face, looks, runs, tokens, geometry, lineHeight, mixed, align: style.align ?? "center",
      rows: new TextRows(geometry, lineHeight * scale, MEASURE_SIZE),
      rowScale: scale,
    });
    const ctx = contextAt(rowScale);
    const most = style.font_size ?? Math.floor(maxFontSize);
    const least = style.font_size ?? MIN_FONT_SIZE;

    let best: { found: Arrangement; lines: LayoutLine[] } | null = null;
    for (const scale of mixed ? mixedRowScales(scales) : [rowScale]) {
      const at = scale === rowScale ? ctx : contextAt(scale);
      // Shorter rows than the largest run needs let more lines in than fit as tall as they are: smaller sizes are tried
      // until they do, a few at the most, and never below what is found already
      for (let cap = most, tries = 0; cap >= least && tries < MIXED_SIZE_TRIES && (!best || cap > best.found.size); tries++) {
        const found = this.arrange(at, cap, least);
        if (!found || (best && found.size <= best.found.size)) break;
        // Rows as tall as the largest run always hold the lines, packed closer or not; shorter ones only when the
        // lines, each as tall as its own largest run, turn out to fit
        const packed = mixed ? this.compact(at, found.lines, found.size) : found.lines;
        const lines = packed ?? (scale === rowScale ? found.lines : null);
        if (lines) {
          best = { found, lines };
          break;
        }
        cap = found.size - 1;
      }
      if (best?.found.size === most) break;
    }
    if (best) {
      const { found, lines } = best;
      return { fontSize: found.size, largestFit: found.largest, lines, fits: true, ...about, brokenWords: found.broken };
    }
    return { fontSize: least, largestFit: least, lines: this.overflowLines(ctx, least), fits: false, ...about };
  }

  /**
   * Lines of runs of different sizes, each given the height of its own largest run, and centred again. Null when they
   * don't fit that way: past the interior's top or bottom, or a line wider than the interior where it now sits (a narrow
   * part of a bubble).
   */
  private compact(ctx: LayoutContext, lines: LayoutLine[], size: number): LayoutLine[] | null {
    const { geometry } = ctx;
    const scales = lines.map((line) => lineScale(ctx.runs, line));
    const heights = scales.map((scale) => Math.max(1, Math.round(size * ctx.lineHeight * scale)));
    const total = heights.reduce((sum, height) => sum + height, 0);
    let top = Math.round(geometry.cy - total / 2);
    if (top < 0 || top + total > geometry.height) return null;
    const placed: LayoutLine[] = [];
    for (const [i, line] of lines.entries()) {
      let left = 0, right = geometry.width;
      for (let y = top; y < top + heights[i]; y++) {
        left = Math.max(left, geometry.left[y]);
        right = Math.min(right, geometry.right[y]);
      }
      if (line.width > right - left) return null;
      placed.push({ ...line, x: lineX(ctx.align, left, right, line.width), baseline: top + (heights[i] + ctx.face.capHeight * size * scales[i]) / 2 });
      top += heights[i];
    }
    return placed;
  }

  /**
   * Upright letters one under another: each word a column, or words sharing one with a blank row between them, the
   * columns left to right and hung from the same top. The largest size at which the fewest columns fit is taken; a word
   * taller than the area goes on in the next column (`brokenWords`). A hyphen stays a dash: a vertical stroke would
   * read as an I.
   */
  private stacked(text: string, area: TextArea, maxFontSize: number, style: TextStyle): TextLayout {
    const { text: drawn, spans, runs, looks } = this.prepare(text, style);
    const face = looks[0].face;
    const geometry = areaGeometry(area);
    const words = stackedWords(drawn, spans, style.uppercase ?? true, face, looks);
    const about = { runs, orientation: "stacked" as const };
    if (words.length === 0 || !geometry) return { fontSize: 0, largestFit: 0, lines: [], fits: words.length === 0, ...about, brokenWords: false };

    // A line height is read against each orientation's own normal spacing: the usual one (LINE_HEIGHT) means stacked's
    // own, so the value a style keeps by default (and the editor drops as a default) letters the same either way
    const spacing = STACKED_LINE_HEIGHT * ((style.line_height ?? LINE_HEIGHT) / LINE_HEIGHT);
    const rowScale = words.flat().reduce((most, letter) => Math.max(most, runs[letter.spans[0]?.run ?? 0].scale), 0);
    // Japanese is drawn taller than a capital (its fallback font is sized so its capitals match these), and a row a
    // capital fits in is too short for a kanji: rows run into each other and out of the box while the layout says it
    // fits. So the row is as tall as the tallest Japanese letter needs, measured both ways from the row's middle, where
    // the capitals are centred. Latin letters keep the spacing they were tuned for: their accents are drawn squashed
    const middle = (face.capHeight * rowScale) / 2;
    const reach = words.flat().reduce((most, { reach: r }) => (r ? Math.max(most, 2 * (r.above - middle), 2 * (r.below + middle)) : most), 0);
    const rowUnit = spacing * Math.max(rowScale, reach);
    const rows = new TextRows(geometry, rowUnit, MEASURE_SIZE);
    const align = style.align ?? "center";
    const most = style.font_size ?? Math.floor(maxFontSize);
    const least = style.font_size ?? MIN_FONT_SIZE;

    /** The letters placed at this size, or null when they don't fit. */
    const place = (size: number, force: boolean): { lines: LayoutLine[]; broken: boolean } | null => {
      const lineHeight = Math.max(1, Math.round(size * rowUnit));
      const tallest = Math.max(1, Math.floor(geometry.height / lineHeight));
      for (let cap = tallest; cap >= 1; cap--) {
        const { columns, broken } = packColumns(words, cap);
        const used = columns.reduce((longest, column) => Math.max(longest, column.length), 0);
        const frame = rows.at(size, used);
        const gap = STACKED_COLUMN_GAP * size;
        const widths = columns.map((column) => column.reduce((widest, letter) => Math.max(widest, letter ? letter.width * (size / MEASURE_SIZE) : 0), 0));
        const width = widths.reduce((sum, w) => sum + w, 0) + gap * (columns.length - 1);
        const left = frame ? Math.max(...frame.left) : 0, right = frame ? Math.min(...frame.right) : geometry.width;
        if (!force && (!frame || width > right - left)) continue;
        const top = frame?.top ?? Math.round(geometry.cy - (used * lineHeight) / 2);
        const pitch = frame?.lineHeight ?? lineHeight;
        let x = force && !frame ? geometry.cx - width / 2 : lineX(align, left, right, width);
        const lines: LayoutLine[] = [];
        for (const [c, column] of columns.entries()) {
          for (const [row, letter] of column.entries()) {
            if (!letter) continue;
            const letterWidth = letter.width * (size / MEASURE_SIZE);
            lines.push({
              text: letter.text,
              forms: letter.forms,
              spans: letter.spans,
              width: letterWidth,
              x: x + (widths[c] - letterWidth) / 2,
              baseline: top + row * pitch + (pitch + face.capHeight * size * rowScale) / 2,
            });
          }
          x += widths[c] + gap;
        }
        return { lines, broken };
      }
      return null;
    };
    for (let size = most; size >= least; size--) {
      const found = place(size, false);
      if (found) return { fontSize: size, largestFit: size, lines: found.lines, fits: true, ...about, brokenWords: found.broken };
    }
    const spilled = place(least, true);
    return { fontSize: least, largestFit: least, lines: spilled?.lines ?? [], fits: false, ...about, brokenWords: spilled?.broken ?? false };
  }

  /**
   * The best-looking lines at the sizes allowed, with the mildest breaks that don't cost the block too much of its size
   * (HYPHEN_SIZE_LOSS): no hyphen, then one, then two, then in a name, then wherever it takes. Null when nothing fits.
   */
  private arrange(ctx: LayoutContext, most: number, least: number): Arrangement | null {
    const whole = this.breaker(ctx, ctx.tokens);
    const wholeSize = this.largestFit(ctx, whole, most, least);
    // Only a size above that one is worth looking for: the same one takes no hyphen
    const anywhere = wholeSize === most ? null : this.breakAnywhere(ctx, most, wholeSize === null ? least : wholeSize + 1);
    const tiers = new HyphenTiers(ctx.tokens, (splits) => {
      const tokens = this.splitTokens(ctx, splits);
      return { splits, tokens, breaker: this.breaker(ctx, tokens) };
    });
    const filled = anywhere?.size ?? wholeSize;
    const freest = filled === most ? most : this.largestHyphenated(ctx, tiers, most, filled === null ? least : filled + 1) ?? filled;
    if (freest === null) return this.breakAnywhere(ctx, most, least, true);
    const floor = Math.max(least, smallestInstead(freest, most));
    if (wholeSize !== null && wholeSize >= floor) {
      const found = this.bestShape(ctx, whole, ctx.tokens, wholeSize, floor, wholeSize);
      return found && { ...found, broken: false };
    }

    for (const tier of tiers.all()) {
      let largest = 0;
      const fitting: (Variant & { size: number })[] = [];
      for (const variant of tier) {
        const size = this.largestFit(ctx, variant.breaker, most, Math.max(floor, Math.ceil(largest * SHAPE_SIZE_RANGE)));
        if (size === null) continue;
        fitting.push({ ...variant, size });
        largest = Math.max(largest, size);
      }
      // Too many to weigh them all: the largest are the likeliest
      const weighed = tries(WEIGH_BUDGET, ctx.tokens.length);
      if (fitting.length > weighed) fitting.sort((a, b) => b.size - a.size).length = weighed;
      let best: (Arrangement & { cost: number }) | null = null;
      for (const { splits, tokens, breaker, size } of fitting) {
        const found = this.bestShape(ctx, breaker, tokens, size, floor, largest);
        const cost = splits.reduce((sum, split) => sum + split.cost, found?.cost ?? 0);
        if (found && (!best || cost < best.cost)) best = { ...found, cost, broken: splits.some((split) => !split.own) };
      }
      if (best) return best;
    }
    return anywhere;
  }

  /**
   * The largest size one of the tiers fits at, from `least` up; null when none does. Asked from where filling the lines
   * stops: that breaks a word only where it is too wide for a line of its own, never to use the end of one, so the size
   * it comes to can be well under what the block could have.
   */
  private largestHyphenated(ctx: LayoutContext, tiers: HyphenTiers, most: number, least: number): number | null {
    // Every break there is, to take or leave, and no width for the hyphens: no tier does better, and it is one search
    // against some hundreds
    const highest = this.largestFit(ctx, this.breaker(ctx, this.loosened(ctx)), most, least);
    if (highest === null) return null;
    let largest: number | null = null;
    for (const tier of tiers.all()) {
      for (const { breaker } of tier) {
        largest = this.largestFit(ctx, breaker, highest, largest === null ? least : largest + 1) ?? largest;
        if (largest === highest) return largest;
      }
    }
    return largest;
  }

  /** The block's pieces cut wherever a word may be broken, each part free to stay on the line of the one before. */
  private loosened(ctx: LayoutContext): Token[] {
    return ctx.tokens.flatMap((token) => {
      const cuts = [0, ...wordBreaks(token.text).map(({ at }) => at), token.text.length];
      return cuts.slice(1).map((end, i): Token => {
        const piece = slicePiece(token, cuts[i], end);
        return { ...token, ...piece, width: measure(ctx.looks, piece, MEASURE_SIZE), ...(i > 0 ? { startsLine: false, glue: true } : {}) };
      });
    });
  }

  /** The block's pieces with some of them broken in two. */
  private splitTokens(ctx: LayoutContext, splits: readonly Split[]): Token[] {
    return ctx.tokens.flatMap((token, index) => {
      const here = splits.filter((split) => split.index === index);
      if (here.length === 0) return [token];
      return [...here, null].map((split, i): Token => {
        const cut = slicePiece(token, i === 0 ? 0 : here[i - 1].at, split?.at);
        const piece = split && !split.own ? extendPiece(cut, "-") : cut;
        return { ...token, ...piece, width: measure(ctx.looks, piece, MEASURE_SIZE), ...(i > 0 ? { startsLine: true, glue: false } : {}) };
      });
    });
  }

  private breaker(ctx: LayoutContext, tokens: readonly Token[]): LineBreaker {
    const { face, geometry, align } = ctx;
    const style: BlockStyle = {
      centred: align === "center",
      typed: ctx.tokens.some((token, i) => i > 0 && token.startsLine),
      aspect: geometry.aspect,
      roundness: Math.min(1, Math.max(0, (BOX_FILL - geometry.fill) / (BOX_FILL - ROUND_FILL))),
      lineHeight: ctx.lineHeight * ctx.rowScale * MEASURE_SIZE,
    };
    return new LineBreaker(tokens, face.advance(" ", MEASURE_SIZE), style);
  }

  /** The largest size the text fits at, in any number of lines. */
  private largestFit(ctx: LayoutContext, breaker: LineBreaker, most: number, least: number): number | null {
    for (let size = most; size >= least; size--) {
      for (const frame of ctx.rows.for(size, breaker.count, breaker.inked)) if (breaker.fits(frame.room)) return size;
    }
    return null;
  }

  /** The best-looking lines from `size` down to as small as looks may make them; smaller costs more, against `largest`. */
  private bestShape(
    ctx: LayoutContext, breaker: LineBreaker, tokens: readonly Token[], most: number, least: number, largest: number,
  ): (Omit<Arrangement, "broken"> & { cost: number }) | null {
    let best: { size: number; frame: Frame; ends: number[]; cost: number } | null = null;
    const floor = Math.max(least, Math.ceil(largest * SHAPE_SIZE_RANGE));
    for (let size = most; size >= floor; size--) {
      const smaller = SIZE_COST * (1 - size / largest);
      let tried = 0;
      for (const frame of ctx.rows.for(size, breaker.count, breaker.inked)) {
        const breaks = breaker.best(frame.room);
        if (!breaks) continue;
        if (!best || breaks.cost + smaller < best.cost) best = { size, frame, ends: breaks.ends, cost: breaks.cost + smaller };
        if (++tried === LINE_COUNTS_TRIED) break;
      }
    }
    if (!best) return null;
    const { size, frame, ends, cost } = best;
    const lines = ends.map((end, i): LayoutLine => {
      const start = i === 0 ? 0 : ends[i - 1];
      const piece = tokens.slice(start + 1, end).reduce<Piece>((line, token) => joinPieces(line, token, !token.glue), tokens[start]);
      const width = breaker.width(start, end) * (size / MEASURE_SIZE);
      return this.line(ctx, frame, i, size, piece, width);
    });
    return { size, largest, lines, cost };
  }

  /** A line placed in its row of the frame. */
  private line(ctx: LayoutContext, frame: Frame, row: number, size: number, piece: Piece, width: number): LayoutLine {
    const { top, lineHeight, left, right } = frame;
    return {
      text: piece.text,
      forms: piece.forms,
      spans: piece.spans,
      width,
      x: lineX(ctx.align, left[row], right[row], width),
      baseline: top + row * lineHeight + (lineHeight + ctx.face.capHeight * size * ctx.rowScale) / 2,
    };
  }

  /**
   * The largest size at which lines filled as far as they go will fit, with as many hyphens as it takes. They use every
   * row, unless `spareRow` lets them leave some over and so sit a little high: better than overflowing, if not than much else.
   */
  private breakAnywhere(ctx: LayoutContext, most: number, least: number, spareRow = false): Arrangement | null {
    // Both sides of a hyphen keep HYPHEN_MIN_PART characters, so no word makes more lines than this
    const pieces = ctx.tokens.reduce((sum, { text }) => sum + Math.max(1, Math.floor(text.length / HYPHEN_MIN_PART)), 0);
    const inked = ctx.tokens.reduce((sum, { width }) => sum + width, 0);
    for (let size = most; size >= least; size--) {
      for (const frame of ctx.rows.for(size, pieces + (spareRow ? 1 : 0), inked)) {
        const filled = this.fillLines(ctx, frame, size);
        if (filled && (spareRow || filled.lines.length === frame.left.length)) return { size, largest: size, ...filled };
      }
    }
    return null;
  }

  /** Text that doesn't fit the shape: wrapped to the area's full width and centred vertically, spilling over. */
  private overflowLines(ctx: LayoutContext, size: number): LayoutLine[] {
    const { face, tokens, geometry, align } = ctx;
    const scale = size / MEASURE_SIZE;
    const space = face.advance(" ", size);
    const rows: (Piece & { width: number })[] = [];
    for (const token of tokens) {
      const width = token.width * scale;
      const last = rows.at(-1);
      const gap = token.glue ? 0 : space;
      if (last && !token.startsLine && last.width + gap + width <= geometry.width) {
        rows[rows.length - 1] = { ...joinPieces(last, token, gap !== 0), width: last.width + (gap + width) };
      } else {
        rows.push({ text: token.text, forms: token.forms, spans: token.spans, width });
      }
    }
    const lineHeight = Math.round(size * ctx.lineHeight * ctx.rowScale);
    const capPx = face.capHeight * size * ctx.rowScale;
    const top = geometry.cy - (rows.length * lineHeight) / 2;
    return rows.map((row, i) => ({
      text: row.text,
      forms: row.forms,
      spans: row.spans,
      width: row.width,
      x: lineX(align, 0, geometry.width, row.width),
      baseline: top + i * lineHeight + (lineHeight + capPx) / 2,
    }));
  }

  private fillLines(ctx: LayoutContext, frame: Frame, size: number): { lines: LayoutLine[]; broken: boolean } | null {
    const { looks, tokens } = ctx;
    const scale = size / MEASURE_SIZE;
    const space = ctx.face.advance(" ", size);
    const lines: LayoutLine[] = [];
    let next = 0, broken = false;
    let carry: Piece | null = null; // remainder of a hyphenated word

    for (const row of frame.left.keys()) {
      if (next === tokens.length && carry === null) break;
      const available = frame.right[row] - frame.left[row];
      let line: Piece = { text: "", forms: "", spans: [] }, width = 0;
      // Whether the row has taken a piece: a blank line (`[br][br]`) is an empty piece, and its row is taken all the same
      let used = false;
      while (next < tokens.length || carry !== null) {
        const fromCarry = carry !== null;
        // A break typed into the text ends the line here, however much room is left
        if (!fromCarry && used && tokens[next].startsLine) break;
        const piece: Piece = carry ?? tokens[next];
        const pieceWidth = fromCarry ? measure(looks, piece, size) : tokens[next].width * scale;
        const gap = line.text === "" || (!fromCarry && tokens[next].glue) ? 0 : space;
        if (width + gap + pieceWidth <= available) {
          line = joinPieces(line, piece, gap !== 0);
          width += gap + pieceWidth;
          used = true;
          if (fromCarry) carry = null;
          else next++;
          continue;
        }
        if (line.text !== "") break;
        // The piece alone is wider than the line: hyphenate or give up on this size
        const split: { head: Piece; tail: Piece; width: number; added: boolean } | null = this.hyphenate(looks, piece, available, size);
        if (!split) return null;
        line = split.head;
        width = split.width;
        carry = split.tail;
        broken ||= split.added;
        if (!fromCarry) next++;
        break;
      }
      lines.push(this.line(ctx, frame, row, size, line, width));
    }
    return next === tokens.length && carry === null ? { lines, broken } : null;
  }

  /**
   * Split at the rightmost hyphenation point whose "PREFIX-" fits `available`. Null when none does. Punctuation counts
   * as letters here: the rest of a word already broken (`RAYUKI!`) has to go somewhere. `added` says a hyphen was
   * added, rather than the word broken at its own.
   */
  private hyphenate(
    looks: readonly RunLook[], piece: Piece, available: number, size: number,
  ): { head: Piece; tail: Piece; width: number; added: boolean } | null {
    const word = piece.text;
    const points = word.length < HYPHEN_MIN_WORD ? [] : hyphenationPoints(word).map((at) => ({ at, own: false }));
    for (const { at, own } of [...points, ...ownHyphens(word)].sort((a, b) => b.at - a.at)) {
      const cut = slicePiece(piece, 0, at);
      const head = own ? cut : extendPiece(cut, "-");
      const width = measure(looks, head, size);
      if (width <= available) return { head, tail: slicePiece(piece, at), width, added: !own };
    }
    return null;
  }

  /**
   * The layout's glyph outlines and resolved colours, or null when there is nothing to draw. Each run is drawn in its
   * own look; a sideways layout's lines are turned back into the area (see {@link turnedArea}), so the outlines are
   * always in the area's own coordinates and whoever draws them needs to know nothing of orientation.
   */
  paths(layout: TextLayout, area: TextArea, style: TextStyle = {}): LetteringPaths | null {
    if (layout.lines.length === 0 || layout.fontSize <= 0) return null;
    const looks = this.looksFor(style, layout.runs);
    const { w } = area.bound;
    // A point of the turned area, back in the area: its top edge is the area's right side, read downwards
    const turn = layout.orientation === "sideways" ? (u: number, v: number): [number, number] => [w - v, u] : null;
    const bounds = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
    const bold = new Map<number, string[]>();
    const d = layout.lines.map((line) => {
      const parts: string[] = [];
      let pen = line.x, start = 0;
      for (const { end, run } of line.spans) {
        const look = looks[run];
        const forms = line.forms.slice(start, end);
        start = end;
        const path = look.path(forms, pen, line.baseline, layout.fontSize);
        pen += look.advance(forms, layout.fontSize);
        if (turn) path.commands = movePoints(path.commands, turn);
        const box = path.getBoundingBox();
        if (!box.isEmpty()) {
          bounds.x1 = Math.min(bounds.x1, box.x1);
          bounds.y1 = Math.min(bounds.y1, box.y1);
          bounds.x2 = Math.max(bounds.x2, box.x2);
          bounds.y2 = Math.max(bounds.y2, box.y2);
        }
        const data = pathData(path);
        parts.push(data);
        if (look.embolden && data) {
          const width = look.boldWidth(layout.fontSize);
          bold.set(width, [...(bold.get(width) ?? []), data]);
        }
      }
      return parts.join(" ");
    }).join(" ").trim();
    if (!d || bounds.x1 > bounds.x2) return null;
    return {
      d,
      bounds,
      fill: safeColor(style.fill, area.dark ? "#ffffff" : "#000000"),
      stroke: safeColor(style.stroke, area.dark ? "#000000" : "#ffffff"),
      strokeWidth: Math.max(0, style.stroke_width ?? Math.max(2, Math.round(layout.fontSize * STROKE_RATIO))),
      ...(bold.size > 0 ? { bold: [...bold].map(([width, data]) => ({ d: data.join(" "), width })) } : {}),
    };
  }

  /**
   * Lettering as a transparent SVG patch: outline stroke under the fill for readability, rotated around the area's
   * centre. The patch covers the rotated area plus room for the stroke, clipped to `page` when given; null when it
   * has nothing to draw.
   */
  renderPatch(layout: TextLayout, area: TextArea, style: TextStyle = {}, page?: { width: number; height: number }): TextPatch | null {
    const paths = this.paths(layout, area, style);
    if (!paths) return null;
    const { d, fill, stroke, strokeWidth, bold = [] } = paths;

    const { bound } = area;
    const rotation = normalizeRotation(style.rotation ?? 0);
    const radians = (rotation * Math.PI) / 180;
    // The patch covers the glyphs themselves (text that doesn't fit can spill well past the area), plus the stroke,
    // rotated around the area's centre like the text
    const boldest = bold.reduce((widest, run) => Math.max(widest, run.width), 0);
    const pad = Math.ceil((strokeWidth + boldest) / 2) + 2;
    const local = {
      x1: Math.min(0, paths.bounds.x1) - pad,
      y1: Math.min(0, paths.bounds.y1) - pad,
      x2: Math.max(bound.w, paths.bounds.x2) + pad,
      y2: Math.max(bound.h, paths.bounds.y2) + pad,
    };
    const cos = Math.cos(radians), sin = Math.sin(radians);
    const corners = [[local.x1, local.y1], [local.x2, local.y1], [local.x2, local.y2], [local.x1, local.y2]].map(([lx, ly]) => {
      const rx = lx - bound.w / 2, ry = ly - bound.h / 2;
      return { x: bound.x + bound.w / 2 + rx * cos - ry * sin, y: bound.y + bound.h / 2 + rx * sin + ry * cos };
    });
    let x0 = Math.floor(Math.min(...corners.map((c) => c.x))), y0 = Math.floor(Math.min(...corners.map((c) => c.y)));
    let x1 = Math.ceil(Math.max(...corners.map((c) => c.x))), y1 = Math.ceil(Math.max(...corners.map((c) => c.y)));
    if (page) {
      x0 = Math.max(0, x0);
      y0 = Math.max(0, y0);
      x1 = Math.min(page.width, x1);
      y1 = Math.min(page.height, y1);
    }
    const width = x1 - x0, height = y1 - y0;
    if (width <= 0 || height <= 0) return null;

    const transform = `translate(${bound.x - x0} ${bound.y - y0})${rotation ? ` rotate(${rotation} ${bound.w / 2} ${bound.h / 2})` : ""}`;
    const stroked = (data: string, colour: string, strokeAt: number): string =>
      `<path d="${data}" fill="none" stroke="${colour}" stroke-width="${strokeAt}" stroke-linejoin="round"/>`;
    // Faux bold runs: outlined as much wider as they are thickened, and thickened in the fill colour over the fill
    const outline = strokeWidth > 0
      ? stroked(d, stroke, strokeWidth) + bold.map((run) => stroked(run.d, stroke, strokeWidth + run.width)).join("")
      : "";
    const thickened = bold.map((run) => stroked(run.d, fill, run.width)).join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
      `<g transform="${transform}">${outline}<path d="${d}" fill="${fill}"/>${thickened}</g></svg>`;
    return { x: x0, y: y0, width, height, svg };
  }
}

/** Degrees folded into [-180, 180). */
export function normalizeRotation(degrees: number): number {
  return ((((degrees + 180) % 360) + 360) % 360) - 180;
}

/** One block to letter: its translation, where it goes, and its style. */
export interface TypesetEntry {
  id: number;
  text: string;
  area: TextArea;
  style: TextStyle;
  /** The original lettering — its detected box and text — measured for emphasis. Absent for regions with none. */
  source?: { box: Box; text: string };
}

export interface TypesetBlock {
  id: number;
  layout: TextLayout;
  /** Largest size the block could take on its own (its fixed size when set). */
  bestFontSize: number;
  /** How much larger than the page's lettering the original was, when that made it emphasis; null otherwise. */
  emphasis: number | null;
  paths: LetteringPaths | null;
  patch: TextPatch | null;
}

/** A block as a page letters it: in the orientation its style names, or `auto`. */
const lettered = (entry: TypesetEntry): TypesetEntry =>
  entry.style.orientation === undefined ? { ...entry, style: { ...entry.style, orientation: "auto" } } : entry;

/** The size limit for a block's own best fit: the page cap, or a multiple of it for emphasis. */
const ceilingFor = (maxFontSize: number, emphasis?: number): number =>
  emphasis === undefined ? maxFontSize : Math.round(maxFontSize * EMPHASIS_CEILING);

/**
 * Letters one block given the page's shared size: the block's own best size limits an automatic size, a fixed size
 * is kept. An emphasised block takes the shared size scaled by its `emphasis`, and may pass the page cap to do it
 * (up to EMPHASIS_CEILING times it). Null when the area has no room.
 */
export function typesetBlock(
  typesetter: Typesetter,
  entry: TypesetEntry,
  page: { width: number; height: number },
  pageFontSize: number,
  options: { bestFontSize?: number; emphasis?: number } = {},
): TypesetBlock | null {
  const maxFontSize = pageMaxFontSize(page.height);
  entry = lettered(entry);
  const fixed = entry.style.font_size !== undefined;
  const emphasis = fixed ? undefined : options.emphasis;
  const ceiling = ceilingFor(maxFontSize, emphasis);
  // `auto` decides once, on the block alone, at its own ceiling: asked again at the page's shared size — which any other
  // block's change may move — it could turn this block too, a block nobody touched
  const own = entry.style.orientation === "auto" ? typesetter.layout(entry.text, entry.area, fixed ? maxFontSize : ceiling, entry.style) : null;
  const style = own ? { ...entry.style, orientation: own.orientation } : entry.style;
  const best = options.bestFontSize ?? entry.style.font_size ?? own?.largestFit ?? typesetter.layout(entry.text, entry.area, ceiling, style).largestFit;
  if (best <= 0) return null;
  const target = emphasis === undefined ? pageFontSize : Math.min(ceiling, Math.round(pageFontSize * emphasis));
  // Not limited by `best` as well: how many hyphens a block takes depends on the size asked for, and asked for its own
  // best it would settle for less than that
  const layout = typesetter.layout(entry.text, entry.area, fixed ? maxFontSize : target, style);
  return {
    id: entry.id,
    layout,
    bestFontSize: best,
    emphasis: emphasis ?? null,
    paths: typesetter.paths(layout, entry.area, style),
    patch: typesetter.renderPatch(layout, entry.area, style, page),
  };
}

/**
 * Letters a whole page. Blocks on the automatic size share one page size (the median of their best sizes, capped by
 * the page height), so lettering looks consistent; a block with a fixed size keeps it. A block whose original
 * lettering stood out (see {@link emphasisScales}) keeps that proportion over the shared size instead, leaving
 * the shared size — and so every other block — as it would have been.
 * Blocks whose area has no room are returned in `skipped`.
 */
export function typesetPage(
  typesetter: Typesetter,
  entries: readonly TypesetEntry[],
  page: { width: number; height: number },
): { pageFontSize: number; blocks: TypesetBlock[]; skipped: number[] } {
  const maxFontSize = pageMaxFontSize(page.height);
  entries = entries.map(lettered);
  const scales = emphasisScales(entries);
  const bestSizes = entries.map((e) =>
    e.style.font_size ?? typesetter.layout(e.text, e.area, ceilingFor(maxFontSize, scales.get(e.id)), e.style).largestFit);
  // Size 0 means the area has no room: it must not drag the page size down to the minimum. Emphasis still counts, as
  // its best fit at the page cap, exactly as before: leaving it out would move the shared size, and so re-letter every
  // other block too. Measured again rather than clamped, since the cap also decides whether hyphenation wins
  const sharedSizes = entries.map((e, i) =>
    scales.has(e.id) ? typesetter.layout(e.text, e.area, maxFontSize, e.style).largestFit : bestSizes[i]);
  const autoSizes = entries
    .flatMap((e, i) => (e.style.font_size === undefined && sharedSizes[i] > 0 ? [sharedSizes[i]] : []))
    .sort((a, b) => a - b);
  const pageFontSize = autoSizes[Math.floor((autoSizes.length - 1) / 2)] ?? maxFontSize;

  const blocks: TypesetBlock[] = [];
  const skipped: number[] = [];
  for (const [i, entry] of entries.entries()) {
    const result = typesetBlock(typesetter, entry, page, pageFontSize, { bestFontSize: bestSizes[i], emphasis: scales.get(entry.id) });
    if (result) blocks.push(result);
    else skipped.push(entry.id);
  }
  return { pageFontSize, blocks, skipped };
}
