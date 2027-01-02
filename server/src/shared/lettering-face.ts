/**
 * One lettering font as the typesetter uses it: which of its glyphs draws each character, how wide that is, and its
 * outline. Measuring and drawing both go through here, so a line is as wide as what ends up on the page — in the burn
 * and in the Studio's preview alike. Browser-safe, like the rest of `shared/`.
 */
import { Path, type Font, type Glyph, type PathCommand } from "opentype.js";

/** What a font does differently from an ordinary one. */
export interface FaceTraits {
  /**
   * The character whose glyph is the plain capital I, in a font that draws `I` with crossbars. Comic fonts do: the
   * barred I is for the pronoun and for initialisms, and every other I is a plain stroke.
   */
  plainI?: string;
  /**
   * Characters the font has a glyph for that isn't that character (a comic font's decorations in ASCII's slots), so
   * they are drawn by the fallback fonts instead.
   */
  borrowed?: string;
}

/**
 * A font that draws what a lettering font can't, and, when `covers` is given, only those characters (so a font meant
 * for a few plain characters doesn't also take over the dashes and quotes the stand-ins write another way).
 */
export type FallbackFont = Font | { font: Font; covers: (char: string) => boolean };

/** A run of letters, with the apostrophes inside it: `I'LL`, `DON'T`. */
const LETTER_RUN = /\p{L}+(?:['’]\p{L}+)*/gu;
/** The pronoun with something contracted onto it, drawn-out endings (`I'MMM`) included. */
const PRONOUN_CONTRACTION = /^I(?:['’](?:M+A*|L{2,}|D|VE+|S))+$/i;
/** A single hyphen between two runs: a stutter or a drawn-out sound. A double one is a dash, and ends the word. */
const STUTTER_HYPHEN = /^[-‐‑]$/;

/**
 * Whether the lone `I` at `index` is the letter of a stuttered or drawn-out word (`I-IT'S`, `KYAI-I-I`) rather than
 * the pronoun. A stutter that leads to the pronoun (`I-I'M`), or nowhere (`I-I`), is the pronoun each time.
 */
function belongsToWord(word: string, runs: readonly { text: string; at: number }[], index: number): boolean {
  for (const step of [1, -1]) {
    for (let i = index + step; i >= 0 && i < runs.length; i += step) {
      const [first, second] = step > 0 ? [runs[i - 1], runs[i]] : [runs[i], runs[i + 1]];
      if (!STUTTER_HYPHEN.test(word.slice(first.at + first.text.length, second.at))) break;
      const { text } = runs[i];
      if (text === "I") continue;
      if (PRONOUN_CONTRACTION.test(text)) break;
      if (step > 0 ? /^I/i.test(text) : /I$/i.test(text)) return true;
      break;
    }
  }
  return false;
}

/**
 * The characters whose glyphs draw `word`, one for one, so the two can be cut at the same place.
 *
 * Only the I changes. It keeps its crossbars standing alone — the pronoun, and the letters of `F.B.I.`, where each is
 * a run of its own — and in the pronoun's contractions. Roman numerals get the plain one (`WORLD WAR II`): the bars
 * are for the pronoun and for abbreviations only. A numeral `I` on its own can't be told from the pronoun, so it keeps
 * them. A lower-case `i` is left as typed: in such a font it already is the plain capital.
 */
export function letterForms(word: string, traits: FaceTraits): string {
  const { plainI } = traits;
  if (plainI === undefined || !word.includes("I")) return word;
  const runs = [...word.matchAll(LETTER_RUN)].map((match) => ({ text: match[0], at: match.index }));
  let forms = "", done = 0;
  for (const [index, { text, at }] of runs.entries()) {
    const barred = PRONOUN_CONTRACTION.test(text) || (text === "I" && !belongsToWord(word, runs, index));
    forms += word.slice(done, at) + (barred ? text : text.replaceAll("I", plainI));
    done = at + text.length;
  }
  return forms + word.slice(done);
}

/** What draws one character: an outline in ems (y up, from the left edge and baseline) and how far it moves the next. */
interface Letter {
  advance: number;
  commands: PathCommand[];
}

interface Extent {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** One glyph of an accent: its size, and how far its middle sits from the accent's (in ems of the letter). */
interface AccentPart {
  char: string;
  scale: number;
  dx?: number;
}

/**
 * Accents, by combining mark, put together from the font's own punctuation: an acute is its raised comma, a macron its
 * hyphen. They have the weight and slant of the letter under them that way, in every face, where an accented letter
 * borrowed from another font stands out in the middle of a name.
 */
const ACCENTS: Record<string, { below?: boolean; parts: AccentPart[] }> = {
  "\u0300": { parts: [{ char: "‘", scale: 0.55 }] }, // grave
  "\u0301": { parts: [{ char: "’", scale: 0.55 }] }, // acute
  "\u0302": { parts: [{ char: "’", scale: 0.5, dx: -0.06 }, { char: "‘", scale: 0.5, dx: 0.06 }] }, // circumflex
  "\u0303": { parts: [{ char: "~", scale: 0.7 }] }, // tilde
  "\u0304": { parts: [{ char: "-", scale: 0.7 }] }, // macron
  "\u0306": { parts: [{ char: "‘", scale: 0.5, dx: -0.06 }, { char: "’", scale: 0.5, dx: 0.06 }] }, // breve, as a caron
  "\u0307": { parts: [{ char: ".", scale: 0.9 }] }, // dot above
  "\u0308": { parts: [{ char: ".", scale: 0.8, dx: -0.14 }, { char: ".", scale: 0.8, dx: 0.14 }] }, // dieresis
  "\u030a": { parts: [{ char: "°", scale: 0.55 }] }, // ring
  "\u030b": { parts: [{ char: "’", scale: 0.5, dx: -0.09 }, { char: "’", scale: 0.5, dx: 0.09 }] }, // double acute
  "\u030c": { parts: [{ char: "‘", scale: 0.5, dx: -0.06 }, { char: "’", scale: 0.5, dx: 0.06 }] }, // caron
  "\u0323": { below: true, parts: [{ char: ".", scale: 0.8 }] }, // dot below
  "\u0326": { below: true, parts: [{ char: ",", scale: 0.6 }] }, // comma below
  "\u0327": { below: true, parts: [{ char: ",", scale: 0.6 }] }, // cedilla
  "\u0328": { below: true, parts: [{ char: ",", scale: 0.6 }] }, // ogonek
};
/** Clear space between a letter and its accent, in ems. */
const ACCENT_GAP = 0.03;
/** An accented capital is drawn this much shorter, so the accent doesn't run into the line above. */
const ACCENTED_HEIGHT = 0.9;
/** How much of a letter's height counts as its top (or foot), for finding where an accent is centred on it. */
const ACCENT_REACH = 0.25;
/** Symbols from a fallback font, against the size at which its capitals would match this font's. */
const SYMBOL_SCALE = 0.95;
/** Space either side of a symbol, in ems. The fallback font sets them in the middle of a full-width square. */
const SYMBOL_BEARING = 0.07;

/**
 * What to write for characters nothing here draws: typographic punctuation (DeepL's em dash, which comics write as two
 * hyphens anyway), the marks Japanese text leaves behind, joined letters, and emoji that are a symbol in another dress.
 */
const STAND_INS: Record<string, string> = {
  "—": "--", "―": "--", "–": "-", "−": "-", "‘": "'", "’": "'", "“": "\"", "”": "\"", "…": "...", "\u3000": " ", "\u00a0": " ",
  "〜": "~", "、": ",", "。": ".", "・": "•", "「": "\"", "」": "\"", "『": "\"", "』": "\"", "‼": "!!", "⁇": "??", "⁈": "?!", "⁉": "!?",
  "ß": "ss", "æ": "ae", "Æ": "AE", "œ": "oe", "Œ": "OE", "ø": "o", "Ø": "O", "ł": "l", "Ł": "L", "đ": "d", "Đ": "D", "ð": "d", "Ð": "D",
  "þ": "th", "Þ": "TH", "ı": "i",
  "❤": "♥", "❣": "♥", "💕": "♥", "💖": "♥", "💗": "♥", "💓": "♥", "💞": "♥", "💘": "♥", "💛": "♥", "💙": "♥", "💜": "♥", "💚": "♥", "🖤": "♥",
  "⭐": "★", "🌟": "★", "✨": "★", "🎵": "♪", "🎶": "♫",
};
/** Full-width forms of ASCII (`！？`) are this far above the characters they widen. */
const FULL_WIDTH = /[\uff01-\uff5e]/;
const FULL_WIDTH_OFFSET = 0xfee0;
/** What may be left out when it can't be drawn: emoji, and marks and joiners that only modify what they follow. */
const DISPENSABLE = /[\p{S}\p{M}\p{Cf}]/u;

/** The commands with every point moved by `point`. */
export function transform(commands: readonly PathCommand[], point: (x: number, y: number) => [number, number]): PathCommand[] {
  return commands.map((c) => {
    if (c.type === "Z") return c;
    const [x, y] = point(c.x, c.y);
    if (c.type === "Q") {
      const [x1, y1] = point(c.x1, c.y1);
      return { type: "Q", x1, y1, x, y };
    }
    if (c.type === "C") {
      const [x1, y1] = point(c.x1, c.y1), [x2, y2] = point(c.x2, c.y2);
      return { type: "C", x1, y1, x2, y2, x, y };
    }
    return { type: c.type, x, y };
  });
}

/**
 * An outline as SVG path data, to a hundredth of a pixel. opentype.js 2.0.0's own rounding went through exponent
 * notation and gave `NaN` for a coordinate a hair over a whole number, where the renderer stops: the rest of the block
 * was missing. 2.0.1 fixed it; this keeps the lettering independent of which one is installed.
 */
export function pathData(path: Path): string {
  const at = (...coordinates: number[]): string => coordinates.map((value) => Math.round(value * 100) / 100).join(" ");
  return path.commands.map((c) => {
    if (c.type === "Z") return "Z";
    if (c.type === "Q") return `Q${at(c.x1, c.y1, c.x, c.y)}`;
    if (c.type === "C") return `C${at(c.x1, c.y1, c.x2, c.y2, c.x, c.y)}`;
    return `${c.type}${at(c.x, c.y)}`;
  }).join("");
}

function extentOf(commands: readonly PathCommand[]): Extent {
  const path = new Path();
  path.commands = [...commands];
  const { x1, y1, x2, y2 } = path.getBoundingBox();
  return { x1, y1, x2, y2 };
}

/** The middle of a letter's top or foot, which on a slanted one isn't the middle of the letter. */
function edgeMiddle(commands: readonly PathCommand[], extent: Extent, below: boolean): number {
  const reach = (extent.y2 - extent.y1) * ACCENT_REACH;
  const xs = commands.flatMap((c) => (c.type !== "Z" && (below ? c.y <= extent.y1 + reach : c.y >= extent.y2 - reach) ? [c.x] : []));
  return (Math.min(...xs) + Math.max(...xs)) / 2;
}

/**
 * A lettering font, and what stands in for the characters it lacks. In order: its own glyph (unless the font's glyph
 * for it is something else: `borrowed`); its own letter with an accent drawn on; the glyph of the first `fallbacks`
 * font that has it (hearts, notes, stars; braces, the caret; kana and kanji). What is left is a character of a script
 * nothing here covers, drawn as the font's empty box so that it is noticed.
 */
export class LetteringFace {
  private readonly letters = new Map<string, Letter | null>();

  private readonly fallbacks: readonly { font: Font; covers?: (char: string) => boolean }[];

  constructor(private readonly font: Font, readonly traits: FaceTraits = {}, fallbacks: FallbackFont | readonly FallbackFont[] = []) {
    const list: readonly FallbackFont[] = Array.isArray(fallbacks) ? fallbacks : [fallbacks as FallbackFont];
    this.fallbacks = list.map((entry) => ("covers" in entry ? entry : { font: entry }));
  }

  /** Whether this character can be drawn, by the font itself or by what stands in for it. */
  has(char: string): boolean {
    return this.letter(char) !== null;
  }

  /**
   * `text` in characters that can be drawn: a missing one is replaced by its stand-in, and an emoji without one is left
   * out. A letter of another script stays, to be drawn as the empty box, since leaving it out would lose words.
   */
  drawable(text: string): string {
    let result = "";
    for (const char of text.normalize("NFC")) {
      const plain = FULL_WIDTH.test(char) ? String.fromCharCode(char.charCodeAt(0) - FULL_WIDTH_OFFSET) : char;
      // Line breaks pass as they are, `[br]`'s line separator among them (see EXACT_BREAK in rich-text.ts)
      if (/[\r\n\u2028]/.test(plain) || this.has(plain)) result += plain;
      else result += STAND_INS[plain] ?? (DISPENSABLE.test(plain) ? "" : plain);
    }
    return result;
  }

  /** Width of `forms` (see {@link letterForms}) at `size`. */
  advance(forms: string, size: number): number {
    let width = 0;
    for (const char of forms) width += this.drawn(char).advance;
    return width * size;
  }

  /** Outline of `forms` (see {@link letterForms}) from a left edge and baseline. */
  path(forms: string, x: number, baseline: number, size: number): Path {
    const path = new Path();
    let pen = x;
    for (const char of forms) {
      const { advance, commands } = this.drawn(char);
      for (const command of transform(commands, (cx, cy) => [pen + cx * size, baseline - cy * size])) path.commands.push(command);
      pen += advance * size;
    }
    return path;
  }

  /** Height of a capital as a share of the font size. */
  get capHeight(): number {
    const os2 = this.font.tables.os2 as { sCapHeight?: number } | undefined;
    return (os2?.sCapHeight || this.font.ascender * 0.7) / this.font.unitsPerEm;
  }

  private drawn(char: string): Letter {
    return this.letter(char) ?? fromGlyph(this.font.glyphs.get(0), this.font);
  }

  private letter(char: string): Letter | null {
    let letter = this.letters.get(char);
    if (letter === undefined) {
      const own = this.traits.borrowed?.includes(char) ? null : ownLetter(this.font, char);
      letter = own ?? this.accented(char) ?? this.symbol(char);
      this.letters.set(char, letter);
    }
    return letter;
  }

  /** An accented letter as its base letter with the accents drawn on. One with a mark unknown here goes without it. */
  private accented(char: string): Letter | null {
    const [plain, ...marks] = char.normalize("NFD");
    if (marks.length === 0) return null;
    // An accented I is never the pronoun, so it stands on the plain one
    const base = ownLetter(this.font, plain === "I" ? this.traits.plainI ?? plain : plain);
    if (!base) return null;
    const accents = marks.flatMap((mark) => ACCENTS[mark] ?? []);
    const squash = accents.some((accent) => !accent.below) ? ACCENTED_HEIGHT : 1;
    const letter = transform(base.commands, (x, y) => [x, y * squash]);
    const commands = [...letter];
    const reached = extentOf(letter);
    const { x1: left, x2: right } = reached;
    for (const { below, parts } of accents) {
      const middle = edgeMiddle(letter, extentOf(letter), below ?? false);
      const drawn = parts.flatMap(({ char: part, scale, dx = 0 }) => {
        const source = ownLetter(this.font, part) ?? this.symbol(part);
        if (!source) return [];
        const e = extentOf(source.commands);
        return transform(source.commands, (x, y) => [middle + dx + (x - (e.x1 + e.x2) / 2) * scale, y * scale]);
      });
      if (drawn.length === 0) continue;
      const e = extentOf(drawn);
      // A mark below is joined to the letter's foot, as a cedilla is; one above stands clear of it
      const rise = below ? reached.y1 - e.y2 + ACCENT_GAP : reached.y2 - e.y1 + ACCENT_GAP;
      commands.push(...transform(drawn, (x, y) => [x, y + rise]));
      if (below) reached.y1 = e.y1 + rise;
      else reached.y2 = e.y2 + rise;
    }
    // An accent sticking out past its letter (Ï, most of all) gets that much more room, or it runs into the next one
    const whole = extentOf(commands);
    const before = Math.max(0, left - whole.x1), after = Math.max(0, whole.x2 - right);
    return { advance: base.advance + before + after, commands: transform(commands, (x, y) => [x + before, y]) };
  }

  /**
   * A character from the first fallback font that has it, sized so that font's capitals would match this one's and
   * level with them.
   */
  private symbol(char: string): Letter | null {
    let symbols: Font | undefined, source: Letter | null = null;
    for (const { font, covers } of this.fallbacks) {
      if (covers && !covers(char)) continue;
      source = ownLetter(font, char);
      if (source) {
        symbols = font;
        break;
      }
    }
    if (!source || !symbols) return null;
    const own = capitalExtent(this.font), theirs = capitalExtent(symbols);
    const scale = ((own.y2 - own.y1) / (theirs.y2 - theirs.y1)) * SYMBOL_SCALE;
    const middle = (own.y1 + own.y2) / 2, theirMiddle = (theirs.y1 + theirs.y2) / 2;
    const e = extentOf(source.commands);
    return {
      advance: (e.x2 - e.x1) * scale + 2 * SYMBOL_BEARING,
      commands: transform(source.commands, (x, y) => [(x - e.x1) * scale + SYMBOL_BEARING, middle + (y - theirMiddle) * scale]),
    };
  }
}

function fromGlyph(glyph: Glyph, font: Font): Letter {
  const em = font.unitsPerEm;
  return { advance: (glyph.advanceWidth ?? 0) / em, commands: transform(glyph.path.commands, (x, y) => [x / em, y / em]) };
}

/**
 * The font's own glyph for a character. One without an outline counts as missing, unless it is a space: Anime Ace has
 * empty glyphs where Ò, Ó, Ô, Õ and the dieresis should be, which would drop the letter out of a name unnoticed.
 */
function ownLetter(font: Font, char: string): Letter | null {
  if (font.charToGlyphIndex(char) === 0) return null;
  const letter = fromGlyph(font.charToGlyph(char), font);
  return letter.commands.length > 0 || /^\s$/.test(char) ? letter : null;
}

/** Where the font's capitals stand, in ems. */
function capitalExtent(font: Font): Extent {
  const capital = ownLetter(font, "H");
  return capital ? extentOf(capital.commands) : { x1: 0, y1: 0, x2: 0.7, y2: 0.7 };
}
