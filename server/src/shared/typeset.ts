/**
 * Typesetting shared by the server (burning text into the page) and the Studio (live preview while editing), so the
 * preview matches the burned result. Browser-safe: fonts come in as bytes and nothing here touches the file system or
 * sharp. Finding a block's text area needs the cleaned page and the bubble detector, so that stays on the server; the
 * area is stored with the block and reused here.
 */
import { parse, type Font } from "opentype.js";
import { hyphenateSync } from "hyphen/en";
import { LetteringFace, letterForms, pathData, type FaceTraits } from "./lettering-face";
import { LineBreaker, type BlockStyle } from "./line-breaks";
import { isName } from "./name-words";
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

/** The font files lettering needs: the variants a block can have, and the symbols none of them has (♥ ♪ ★). */
export const FONT_NAMES = [...FONT_VARIANTS, "symbols"] as const;
export type FontName = (typeof FONT_NAMES)[number];

export const TEXT_ALIGNS = ["left", "center", "right"] as const;
export type TextAlign = (typeof TEXT_ALIGNS)[number];

/** Every font file, read by `load` — from disk by the server, over HTTP by the Studio. */
export async function loadFonts(load: (name: FontName) => Promise<ArrayBuffer>): Promise<Record<FontName, ArrayBuffer>> {
  const [regular, bold, italic, symbols] = await Promise.all([load("regular"), load("bold"), load("italic"), load("symbols")]);
  return { regular, bold, italic, symbols };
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

export interface LayoutLine {
  /** What the line says. */
  text: string;
  /** The same, as the characters whose glyphs draw it (see {@link letterForms}). */
  forms: string;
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
}

/** A layout's glyph outlines (local to the area's bound) with the colours to draw them in: stroke first, then fill. */
export interface LetteringPaths {
  d: string;
  fill: string;
  stroke: string;
  strokeWidth: number;
  /** Bounding box of the glyphs (local to the area's bound, stroke not included). */
  bounds: { x1: number; y1: number; x2: number; y2: number };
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
/** In all three Anime Ace files `I` has crossbars and `i` is the plain capital. */
const ANIME_ACE: FaceTraits = { plainI: "i" };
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
/** Part of a word: its letters, and the forms that draw them. */
type Piece = Pick<Token, "text" | "forms">;

/** A wrappable piece of text; `glue` pieces join the previous piece without a space (e.g. after "/"). */
interface Token {
  text: string;
  /** The characters whose glyphs draw it; as long as `text`, so a hyphen cuts both at the same place. */
  forms: string;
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
  face: LetteringFace;
  tokens: Token[];
  geometry: AreaGeometry;
  rows: TextRows;
  lineHeight: number;
  align: TextAlign;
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
 * The text as wrappable pieces. Line breaks typed into the text are kept: the first word after one starts a new line.
 * Several breaks in a row count as one — a blank line inside a bubble is wasted space, not a paragraph.
 */
function tokenize(text: string, uppercase: boolean, face: LetteringFace): Token[] {
  const tokens: Token[] = [];
  let broken = false;
  for (const [row, line] of text.split(/\r\n|[\r\n]/).entries()) {
    // Told from how the words were typed, which capitals hide
    const typed = line.split(/[^\S\r\n]+/).filter(Boolean);
    const words = uppercase ? typed.map((word) => word.toUpperCase()) : typed;
    if (words.length === 0) {
      broken ||= row > 0;
      continue;
    }
    for (const [index, word] of words.entries()) {
      // The forms are decided on the whole word: a piece of it no longer shows which I is the pronoun
      const forms = letterForms(word, face.traits);
      const name = isName(typed, index, text);
      let at = 0;
      word.split(BREAK_INSIDE).forEach((part, i) => {
        const drawn = forms.slice(at, at + part.length);
        tokens.push({
          text: part,
          forms: drawn,
          width: face.advance(drawn, MEASURE_SIZE),
          glue: i > 0,
          startsLine: broken && index === 0 && i === 0,
          name,
        });
        at += part.length;
      });
      broken = false;
    }
    broken = true;
  }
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

  constructor(private readonly faces: Record<FontVariant, LetteringFace>, private readonly symbols: Font) {}

  /** Parses the three Anime Ace variants (regular, bold, italic) and the font that fills in their symbols. */
  static fromBuffers(buffers: Record<FontName, ArrayBuffer>): Typesetter {
    const symbols = parse(buffers.symbols);
    const face = (variant: FontVariant): LetteringFace => new LetteringFace(parse(buffers[variant]), FACE_TRAITS[variant], symbols);
    return new Typesetter({ regular: face("regular"), bold: face("bold"), italic: face("italic") }, symbols);
  }

  /** Parses an installed font so styles naming it letter in it. Throws when the bytes aren't a font opentype.js reads. */
  addFont(name: InstalledFont, buffer: ArrayBuffer): void {
    this.installed.set(name, new LetteringFace(parse(buffer), {}, this.symbols));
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
   * The characters of `text` that would be drawn as the font's empty box: no glyph of the block's face draws them, nor
   * anything that stands in for one (see {@link LetteringFace.drawable}). Each once, in the order they come.
   */
  undrawable(text: string, style: TextStyle = {}): string[] {
    const face = this.faceFor(style);
    const drawn = face.drawable(text);
    const letters = style.uppercase ?? true ? drawn.toUpperCase() : drawn;
    const missing = new Set<string>();
    for (const char of letters) if (!/\s/.test(char) && !face.has(char)) missing.add(char);
    return [...missing];
  }

  /**
   * Word-wrapped lines of `text` inside the area's shape. With a fixed `style.font_size` the text is wrapped at that
   * size; otherwise at the largest up to `maxFontSize` that fits, or a little less where that makes a better-shaped
   * block (see {@link LineBreaker}). Each line gets the interior's width at its own height, so text follows oval and
   * cloud bubbles. Words are hyphenated as little as they can be without the lettering getting much smaller for it
   * (see {@link arrange}), and names last of all. A line break typed into `text` is kept.
   */
  layout(text: string, area: TextArea, maxFontSize: number, style: TextStyle = {}): TextLayout {
    const face = this.faceFor(style);
    const tokens = tokenize(face.drawable(text), style.uppercase ?? true, face);
    const geometry = areaGeometry(area);
    if (tokens.length === 0 || !geometry) return { fontSize: 0, largestFit: 0, lines: [], fits: tokens.length === 0 };

    const lineHeight = style.line_height ?? LINE_HEIGHT;
    const rows = new TextRows(geometry, lineHeight, MEASURE_SIZE);
    const ctx: LayoutContext = { face, tokens, geometry, rows, lineHeight, align: style.align ?? "center" };
    const most = style.font_size ?? Math.floor(maxFontSize);
    const least = style.font_size ?? MIN_FONT_SIZE;

    const found = this.arrange(ctx, most, least);
    if (found) return { fontSize: found.size, largestFit: found.largest, lines: found.lines, fits: true };
    return { fontSize: least, largestFit: least, lines: this.overflowLines(ctx, least), fits: false };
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
    if (wholeSize !== null && wholeSize >= floor) return this.bestShape(ctx, whole, ctx.tokens, wholeSize, floor, wholeSize);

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
        if (found && (!best || cost < best.cost)) best = { ...found, cost };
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
        const forms = token.forms.slice(cuts[i], end);
        const width = ctx.face.advance(forms, MEASURE_SIZE);
        return { ...token, text: token.text.slice(cuts[i], end), forms, width, ...(i > 0 ? { startsLine: false, glue: true } : {}) };
      });
    });
  }

  /** The block's pieces with some of them broken in two. */
  private splitTokens(ctx: LayoutContext, splits: readonly Split[]): Token[] {
    return ctx.tokens.flatMap((token, index) => {
      const here = splits.filter((split) => split.index === index);
      if (here.length === 0) return [token];
      return [...here, null].map((split, i): Token => {
        const from = i === 0 ? 0 : here[i - 1].at;
        const part = (letters: string): string => letters.slice(from, split?.at) + (split && !split.own ? "-" : "");
        const forms = part(token.forms);
        const width = ctx.face.advance(forms, MEASURE_SIZE);
        return { ...token, text: part(token.text), forms, width, ...(i > 0 ? { startsLine: true, glue: false } : {}) };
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
      lineHeight: ctx.lineHeight * MEASURE_SIZE,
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
  ): (Arrangement & { cost: number }) | null {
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
      const join = (key: "text" | "forms"): string => tokens.slice(start, end).map((t, k) => (k > 0 && !t.glue ? " " : "") + t[key]).join("");
      const width = breaker.width(start, end) * (size / MEASURE_SIZE);
      return this.line(ctx, frame, i, size, { text: join("text"), forms: join("forms") }, width);
    });
    return { size, largest, lines, cost };
  }

  /** A line placed in its row of the frame. */
  private line(ctx: LayoutContext, frame: Frame, row: number, size: number, piece: Piece, width: number): LayoutLine {
    const { top, lineHeight, left, right } = frame;
    return {
      ...piece,
      width,
      x: lineX(ctx.align, left[row], right[row], width),
      baseline: top + row * lineHeight + (lineHeight + ctx.face.capHeight * size) / 2,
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
        const lines = this.fillLines(ctx, frame, size);
        if (lines && (spareRow || lines.length === frame.left.length)) return { size, largest: size, lines };
      }
    }
    return null;
  }

  /** Text that doesn't fit the shape: wrapped to the area's full width and centred vertically, spilling over. */
  private overflowLines(ctx: LayoutContext, size: number): LayoutLine[] {
    const { face, tokens, geometry, align } = ctx;
    const scale = size / MEASURE_SIZE;
    const space = face.advance(" ", size);
    const rows: { text: string; forms: string; width: number }[] = [];
    for (const token of tokens) {
      const width = token.width * scale;
      const last = rows.at(-1);
      const gap = token.glue ? 0 : space;
      if (last && !token.startsLine && last.width + gap + width <= geometry.width) {
        last.text += (gap ? " " : "") + token.text;
        last.forms += (gap ? " " : "") + token.forms;
        last.width += gap + width;
      } else {
        rows.push({ text: token.text, forms: token.forms, width });
      }
    }
    const lineHeight = Math.round(size * ctx.lineHeight);
    const capPx = face.capHeight * size;
    const top = geometry.cy - (rows.length * lineHeight) / 2;
    return rows.map((row, i) => ({
      text: row.text,
      forms: row.forms,
      width: row.width,
      x: lineX(align, 0, geometry.width, row.width),
      baseline: top + i * lineHeight + (lineHeight + capPx) / 2,
    }));
  }

  private fillLines(ctx: LayoutContext, frame: Frame, size: number): LayoutLine[] | null {
    const { face, tokens } = ctx;
    const scale = size / MEASURE_SIZE;
    const space = face.advance(" ", size);
    const lines: LayoutLine[] = [];
    let next = 0;
    let carry: Piece | null = null; // remainder of a hyphenated word

    for (const row of frame.left.keys()) {
      if (next === tokens.length && carry === null) break;
      const available = frame.right[row] - frame.left[row];
      let text = "", forms = "", width = 0;
      while (next < tokens.length || carry !== null) {
        const fromCarry = carry !== null;
        // A break typed into the text ends the line here, however much room is left
        if (!fromCarry && text !== "" && tokens[next].startsLine) break;
        const piece: Piece = carry ?? tokens[next];
        const pieceWidth = fromCarry ? face.advance(piece.forms, size) : tokens[next].width * scale;
        const gap = text === "" || (!fromCarry && tokens[next].glue) ? 0 : space;
        if (width + gap + pieceWidth <= available) {
          text += (gap ? " " : "") + piece.text;
          forms += (gap ? " " : "") + piece.forms;
          width += gap + pieceWidth;
          if (fromCarry) carry = null;
          else next++;
          continue;
        }
        if (text !== "") break;
        // The piece alone is wider than the line: hyphenate or give up on this size
        const split: { head: Piece; tail: Piece; width: number } | null = this.hyphenate(face, piece, available, size);
        if (!split) return null;
        ({ text, forms } = split.head);
        width = split.width;
        carry = split.tail;
        if (!fromCarry) next++;
        break;
      }
      lines.push(this.line(ctx, frame, row, size, { text, forms }, width));
    }
    return next === tokens.length && carry === null ? lines : null;
  }

  /**
   * Split at the rightmost hyphenation point whose "PREFIX-" fits `available`. Null when none does. Punctuation counts
   * as letters here: the rest of a word already broken (`RAYUKI!`) has to go somewhere.
   */
  private hyphenate(face: LetteringFace, piece: Piece, available: number, size: number): { head: Piece; tail: Piece; width: number } | null {
    const { text: word, forms } = piece;
    const points = word.length < HYPHEN_MIN_WORD ? [] : hyphenationPoints(word).map((at) => ({ at, own: false }));
    for (const { at, own } of [...points, ...ownHyphens(word)].sort((a, b) => b.at - a.at)) {
      const hyphen = own ? "" : "-";
      const head = { text: word.slice(0, at) + hyphen, forms: forms.slice(0, at) + hyphen };
      const width = face.advance(head.forms, size);
      if (width <= available) return { head, tail: { text: word.slice(at), forms: forms.slice(at) }, width };
    }
    return null;
  }

  /** The layout's glyph outlines and resolved colours, or null when there is nothing to draw. */
  paths(layout: TextLayout, area: TextArea, style: TextStyle = {}): LetteringPaths | null {
    if (layout.lines.length === 0 || layout.fontSize <= 0) return null;
    const face = this.faceFor(style);
    const bounds = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
    const d = layout.lines.map((line) => {
      const path = face.path(line.forms, line.x, line.baseline, layout.fontSize);
      const box = path.getBoundingBox();
      if (!box.isEmpty()) {
        bounds.x1 = Math.min(bounds.x1, box.x1);
        bounds.y1 = Math.min(bounds.y1, box.y1);
        bounds.x2 = Math.max(bounds.x2, box.x2);
        bounds.y2 = Math.max(bounds.y2, box.y2);
      }
      return pathData(path);
    }).join(" ").trim();
    if (!d || bounds.x1 > bounds.x2) return null;
    return {
      d,
      bounds,
      fill: safeColor(style.fill, area.dark ? "#ffffff" : "#000000"),
      stroke: safeColor(style.stroke, area.dark ? "#000000" : "#ffffff"),
      strokeWidth: Math.max(0, style.stroke_width ?? Math.max(2, Math.round(layout.fontSize * STROKE_RATIO))),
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
    const { d, fill, stroke, strokeWidth } = paths;

    const { bound } = area;
    const rotation = normalizeRotation(style.rotation ?? 0);
    const radians = (rotation * Math.PI) / 180;
    // The patch covers the glyphs themselves (text that doesn't fit can spill well past the area), plus the stroke,
    // rotated around the area's centre like the text
    const pad = Math.ceil(strokeWidth / 2) + 2;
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
    const outline = strokeWidth > 0
      ? `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linejoin="round"/>`
      : "";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
      `<g transform="${transform}">${outline}<path d="${d}" fill="${fill}"/></g></svg>`;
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
  const fixed = entry.style.font_size !== undefined;
  const emphasis = fixed ? undefined : options.emphasis;
  const ceiling = ceilingFor(maxFontSize, emphasis);
  const best = options.bestFontSize ?? entry.style.font_size ?? typesetter.layout(entry.text, entry.area, ceiling, entry.style).largestFit;
  if (best <= 0) return null;
  const target = emphasis === undefined ? pageFontSize : Math.min(ceiling, Math.round(pageFontSize * emphasis));
  // Not limited by `best` as well: how many hyphens a block takes depends on the size asked for, and asked for its own
  // best it would settle for less than that
  const layout = typesetter.layout(entry.text, entry.area, fixed ? maxFontSize : target, entry.style);
  return {
    id: entry.id,
    layout,
    bestFontSize: best,
    emphasis: emphasis ?? null,
    paths: typesetter.paths(layout, entry.area, entry.style),
    patch: typesetter.renderPatch(layout, entry.area, entry.style, page),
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
