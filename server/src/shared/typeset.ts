/**
 * Typesetting shared by the server (burning text into the page) and the Studio (live preview while editing), so the
 * preview matches the burned result. Browser-safe: fonts come in as bytes and nothing here touches the file system or
 * sharp. Finding a block's text area needs the cleaned page and the bubble detector, so that stays on the server; the
 * area is stored with the block and reused here.
 */
import { parse } from "opentype.js";
import { hyphenateSync } from "hyphen/en";
import { LetteringFace, letterForms, type FaceTraits } from "./lettering-face";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const FONT_VARIANTS = ["regular", "bold", "italic"] as const;
export type FontVariant = (typeof FONT_VARIANTS)[number];

export const TEXT_ALIGNS = ["left", "center", "right"] as const;
export type TextAlign = (typeof TEXT_ALIGNS)[number];

/** Per-block overrides; every field is optional and falls back to the automatic layout. */
export interface TextStyle {
  /** Anime Ace variant (default: bold). */
  font?: FontVariant;
  /** Fixed size in page pixels; absent means the largest size that fits, capped by the page size. */
  font_size?: number;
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
const MIN_FONT_SIZE = 10;
const STROKE_RATIO = 0.14;
/** Word widths are measured once at this size and scaled (advance width is linear in font size). */
const MEASURE_SIZE = 100;
/** Words shorter than this are never hyphenated; each part keeps at least HYPHEN_MIN_PART letters. */
const HYPHEN_MIN_WORD = 7;
const HYPHEN_MIN_PART = 3;
/** Hyphenate only when it allows a clearly larger font. */
const HYPHEN_GAIN = 1.35;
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
/** ASCII stand-ins for typographic characters, used only when the font lacks the original glyph. */
const GLYPH_FALLBACKS: Record<string, string> = {
  "—": "--",
  "–": "-",
  "‘": "'",
  "’": "'",
  "“": "\"",
  "”": "\"",
  "…": "...",
  "　": " ",
};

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
}

/** Row-wise free span through the interior's centre column, plus its centroid. */
interface AreaGeometry {
  left: Int32Array;
  right: Int32Array;
  cx: number;
  cy: number;
  width: number;
  height: number;
}

/** Everything one layout pass needs, resolved from the style. */
interface LayoutContext {
  face: LetteringFace;
  tokens: Token[];
  widths: number[];
  geometry: AreaGeometry;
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
 * How much larger than the page's typical lettering each emphasised block was drawn originally, by block id. Only
 * blocks on the automatic size take part: a fixed size is somebody's decision and overrides this.
 */
export function emphasisScales(entries: readonly TypesetEntry[]): Map<number, number> {
  const measured = entries.flatMap((e) => {
    if (e.style.font_size !== undefined || !e.source) return [];
    const glyph = sourceGlyphSize(e.source.box, e.source.text);
    return glyph === null ? [] : [{ id: e.id, glyph, chars: [...e.source.text.replace(/\s/g, "")].length }];
  });
  const scales = new Map<number, number>();
  if (measured.length < EMPHASIS_MIN_PEERS) return scales;
  const sorted = measured.map((m) => m.glyph).sort((a, b) => a - b);
  const typical = sorted[Math.floor((sorted.length - 1) / 2)];
  for (const m of measured) {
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

/**
 * The text as wrappable pieces. Line breaks typed into the text are kept: the first word after one starts a new line.
 * Several breaks in a row count as one — a blank line inside a bubble is wasted space, not a paragraph.
 */
function tokenize(text: string, uppercase: boolean, traits: FaceTraits): Token[] {
  const tokens: Token[] = [];
  let broken = false;
  for (const [row, line] of (uppercase ? text.toUpperCase() : text).split(/\r\n|[\r\n]/).entries()) {
    const words = line.split(/[^\S\r\n]+/).filter(Boolean);
    if (words.length === 0) {
      broken ||= row > 0;
      continue;
    }
    for (const [index, word] of words.entries()) {
      // The forms are decided on the whole word: a piece of it no longer shows which I is the pronoun
      const forms = letterForms(word, traits);
      let at = 0;
      word.split(/(?<=\/)/).forEach((part, i) => {
        tokens.push({
          text: part,
          forms: forms.slice(at, at + part.length),
          glue: i > 0,
          startsLine: broken && index === 0 && i === 0,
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
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      sumX += x;
      sumY += y;
      count++;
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
  return { left, right, cx, cy, width: w, height: h };
}

/** Left edge of a line of `width` inside the span [l, r], by alignment. */
function lineX(align: TextAlign, l: number, r: number, width: number): number {
  if (align === "left") return l;
  if (align === "right") return r - width;
  return (l + r) / 2 - width / 2;
}

const safeColor = (value: string | undefined, fallback: string): string => (value && HEX_COLOR.test(value) ? value : fallback);

export class Typesetter {
  constructor(private readonly faces: Record<FontVariant, LetteringFace>) {}

  /** Parses the three Anime Ace variants (regular, bold, italic). */
  static fromBuffers(buffers: Record<FontVariant, ArrayBuffer>): Typesetter {
    const face = (variant: FontVariant): LetteringFace => new LetteringFace(parse(buffers[variant]), FACE_TRAITS[variant]);
    return new Typesetter({ regular: face("regular"), bold: face("bold"), italic: face("italic") });
  }

  private faceFor(style: TextStyle): LetteringFace {
    return this.faces[style.font ?? DEFAULT_FONT] ?? this.faces[DEFAULT_FONT];
  }

  /**
   * Replace characters the font has no glyph for with ASCII look-alikes. Translations often contain
   * typographic punctuation (DeepL's em dash, curly quotes) that comic fonts like Anime Ace lack, which
   * would otherwise render as empty boxes.
   */
  private withAvailableGlyphs(face: LetteringFace, text: string): string {
    let result = "";
    for (const ch of text) {
      const fallback = GLYPH_FALLBACKS[ch];
      result += fallback !== undefined && !face.has(ch) ? fallback : ch;
    }
    return result;
  }

  /**
   * Word-wrapped lines of `text` inside the area's shape. With a fixed `style.font_size` the text is wrapped at that
   * size; otherwise the largest size up to `maxFontSize` that fits is chosen. Each line gets the interior's width at
   * its own height, so text follows oval and cloud bubbles. Breaks after "/" are always allowed; hyphenation only
   * when it buys a clearly larger font (or is needed at a fixed size). A line break typed into `text` is kept.
   */
  layout(text: string, area: TextArea, maxFontSize: number, style: TextStyle = {}): TextLayout {
    const face = this.faceFor(style);
    const tokens = tokenize(this.withAvailableGlyphs(face, text), style.uppercase ?? true, face.traits);
    const geometry = areaGeometry(area);
    if (tokens.length === 0 || !geometry) return { fontSize: 0, lines: [], fits: tokens.length === 0 };

    const ctx: LayoutContext = {
      face,
      tokens,
      widths: tokens.map((t) => face.advance(t.forms, MEASURE_SIZE)),
      geometry,
      lineHeight: style.line_height ?? LINE_HEIGHT,
      align: style.align ?? "center",
    };

    if (style.font_size !== undefined) {
      const size = style.font_size;
      const lines = this.fitAtSize(ctx, size, false) ?? this.fitAtSize(ctx, size, true);
      return lines ? { fontSize: size, lines, fits: true } : { fontSize: size, lines: this.overflowLines(ctx, size), fits: false };
    }

    const best = (hyphenate: boolean): { size: number; lines: LayoutLine[] } | null => {
      for (let size = Math.floor(maxFontSize); size >= MIN_FONT_SIZE; size--) {
        const lines = this.fitAtSize(ctx, size, hyphenate);
        if (lines) return { size, lines };
      }
      return null;
    };
    const plain = best(false);
    const hyphenated = best(true);
    const chosen = hyphenated && (!plain || hyphenated.size >= plain.size * HYPHEN_GAIN) ? hyphenated : plain;
    if (chosen) return { fontSize: chosen.size, lines: chosen.lines, fits: true };
    return { fontSize: MIN_FONT_SIZE, lines: this.overflowLines(ctx, MIN_FONT_SIZE), fits: false };
  }

  /** Text that doesn't fit the shape: wrapped to the area's full width and centred vertically, spilling over. */
  private overflowLines(ctx: LayoutContext, size: number): LayoutLine[] {
    const { face, tokens, widths, geometry, align } = ctx;
    const scale = size / MEASURE_SIZE;
    const space = face.advance(" ", size);
    const rows: { text: string; forms: string; width: number }[] = [];
    for (const [i, token] of tokens.entries()) {
      const width = widths[i] * scale;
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

  private fitAtSize(ctx: LayoutContext, size: number, hyphenate: boolean): LayoutLine[] | null {
    const { face, tokens, widths, geometry: g, align } = ctx;
    const scale = size / MEASURE_SIZE;
    const space = face.advance(" ", size);
    const lineHeight = Math.max(1, Math.round(size * ctx.lineHeight));
    const capPx = face.capHeight * size;
    const maxLines = Math.floor(g.height / lineHeight);

    for (let lineCount = 1; lineCount <= maxLines; lineCount++) {
      const top = Math.round(g.cy - (lineCount * lineHeight) / 2);
      if (top < 0 || top + lineCount * lineHeight > g.height) continue;

      const lines: LayoutLine[] = [];
      let next = 0;
      let carry: Piece | null = null; // remainder of a hyphenated word
      let failed = false;

      for (let i = 0; i < lineCount && (next < tokens.length || carry !== null); i++) {
        let l = 0, r = Number.MAX_SAFE_INTEGER;
        for (let y = top + i * lineHeight; y < top + (i + 1) * lineHeight; y++) {
          l = Math.max(l, g.left[y]);
          r = Math.min(r, g.right[y]);
        }
        const available = r - l;
        if (available <= 0) {
          failed = true;
          break;
        }

        let text = "", forms = "", width = 0;
        while (next < tokens.length || carry !== null) {
          const fromCarry = carry !== null;
          // A break typed into the text ends the line here, however much room is left
          if (!fromCarry && text !== "" && tokens[next].startsLine) break;
          const piece: Piece = carry ?? tokens[next];
          const pieceWidth = fromCarry ? face.advance(piece.forms, size) : widths[next] * scale;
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
          const split: { head: Piece; tail: Piece; width: number } | null = hyphenate ? this.hyphenate(face, piece, available, size) : null;
          if (!split) {
            failed = true;
            break;
          }
          ({ text, forms } = split.head);
          width = split.width;
          carry = split.tail;
          if (!fromCarry) next++;
          break;
        }
        if (failed) break;
        lines.push({ text, forms, width, x: lineX(align, l, r, width), baseline: top + i * lineHeight + (lineHeight + capPx) / 2 });
      }
      if (!failed && next === tokens.length && carry === null && lines.length === lineCount) return lines;
    }
    return null;
  }

  /**
   * Split at the rightmost English hyphenation point (Knuth–Liang patterns) whose "PREFIX-" fits
   * `available`, keeping HYPHEN_MIN_PART letters on each side. Null when no legal break fits.
   */
  private hyphenate(face: LetteringFace, piece: Piece, available: number, size: number): { head: Piece; tail: Piece; width: number } | null {
    const { text: word, forms } = piece;
    if (word.length < HYPHEN_MIN_WORD) return null;
    const breaks: number[] = [];
    let index = 0;
    for (const ch of hyphenateSync(word.toLowerCase())) {
      if (ch === SOFT_HYPHEN) breaks.push(index);
      else index++;
    }
    for (const k of breaks.reverse()) {
      if (k < HYPHEN_MIN_PART || word.length - k < HYPHEN_MIN_PART) continue;
      const head = { text: `${word.slice(0, k)}-`, forms: `${forms.slice(0, k)}-` };
      const width = face.advance(head.forms, size);
      if (width <= available) return { head, tail: { text: word.slice(k), forms: forms.slice(k) }, width };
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
      return path.toPathData(2);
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
  const best = options.bestFontSize ?? entry.style.font_size ?? typesetter.layout(entry.text, entry.area, ceiling, entry.style).fontSize;
  if (best <= 0) return null;
  const target = emphasis === undefined ? pageFontSize : Math.min(ceiling, Math.round(pageFontSize * emphasis));
  const cap = fixed ? maxFontSize : Math.min(target, best);
  const layout = typesetter.layout(entry.text, entry.area, cap, entry.style);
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
    e.style.font_size ?? typesetter.layout(e.text, e.area, ceilingFor(maxFontSize, scales.get(e.id)), e.style).fontSize);
  // Size 0 means the area has no room: it must not drag the page size down to the minimum. Emphasis still counts, as
  // its best fit at the page cap, exactly as before: leaving it out would move the shared size, and so re-letter every
  // other block too. Measured again rather than clamped, since the cap also decides whether hyphenation wins
  const sharedSizes = entries.map((e, i) =>
    scales.has(e.id) ? typesetter.layout(e.text, e.area, maxFontSize, e.style).fontSize : bestSizes[i]);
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
