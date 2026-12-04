/**
 * One lettering font as the typesetter uses it: which of its glyphs draws each character, how wide that is, and its
 * outline. Measuring and drawing both go through here, so a line is as wide as what ends up on the page — in the burn
 * and in the Studio's preview alike. Browser-safe, like the rest of `shared/`.
 */
import type { Font, Path } from "opentype.js";

/** What a font does differently from an ordinary one. */
export interface FaceTraits {
  /**
   * The character whose glyph is the plain capital I, in a font that draws `I` with crossbars. Comic fonts do: the
   * barred I is for the pronoun and for initialisms, and every other I is a plain stroke.
   */
  plainI?: string;
}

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

export class LetteringFace {
  constructor(readonly font: Font, readonly traits: FaceTraits = {}) {}

  /** Whether the font can draw this character itself. */
  has(char: string): boolean {
    return this.font.charToGlyphIndex(char) !== 0;
  }

  /** Width of `forms` (see {@link letterForms}) at `size`. */
  advance(forms: string, size: number): number {
    return this.font.getAdvanceWidth(forms, size);
  }

  /** Outline of `forms` (see {@link letterForms}) from a left edge and baseline. */
  path(forms: string, x: number, baseline: number, size: number): Path {
    return this.font.getPath(forms, x, baseline, size);
  }

  /** Height of a capital as a share of the font size. */
  get capHeight(): number {
    const os2 = this.font.tables.os2 as { sCapHeight?: number } | undefined;
    return (os2?.sCapHeight || this.font.ascender * 0.7) / this.font.unitsPerEm;
  }
}
