/**
 * A text reader that loops: it writes one character again and again until it runs out of room (measured: a bubble
 * read as 「…「ラブロググググ…」 with 66 グ). Whatever is asked to translate that has to copy it, and a language model,
 * whose answer keys carry the Japanese, looped on it in turn until it ran out of tokens and lost the whole page.
 *
 * Lettering repeats characters too, so the rule is about how long a run is and what it is a run of:
 *
 * - letters (kana, kanji, Latin; never digits, since a long number is a number): ten or more of one. A scream is 「ああああ」 or 「ぎゃああああああ」, four to
 *   eight; ten in a bubble is already rare, and a looping reader writes dozens.
 * - the marks lettering stretches (ー ～ ！ ？ ・ … っ ♡ and the like): twenty or more. 「すごーーーーーーーーい」 and
 *   「・・・・・・」 are drawn on purpose, and a run of them says nothing more at twenty than at three.
 *
 * A run found is cut to three of its character, which still reads as the same emphasis to a translator. Browser-safe.
 */

/** A run of one character the reader repeated: which, and how many times. */
export interface ReaderLoop {
  char: string;
  count: number;
}

/** What a text comes to with its loops cut, and the loops that were. */
export interface CollapsedText {
  text: string;
  loops: ReaderLoop[];
}

/** The fewest letters in a row that are taken for a loop. */
export const LETTER_LOOP = 10;
/** The fewest stretched marks in a row that are taken for a loop. */
export const MARK_LOOP = 20;
/** How many of the character a loop is cut to. */
export const LOOP_KEPT = 3;

/** Marks lettering draws in long runs on purpose: long vowels, tildes, exclamations, dots, small tsu, hearts, dashes. */
const STRETCHED = /[ー〜～~!！?？・･…‥.。、,，っッ♡♥❤☆★\-－―—─]/u;

/** Every run of one character repeated at least as often as {@link LETTER_LOOP}, whatever it is; checked per character after. */
// Digits are left out: a long number (10000000000) is a number, and cutting it would change what it says
const RUN = new RegExp(`([^\\p{White_Space}\\p{Nd}])\\1{${LETTER_LOOP - 1},}`, "gu");

/** The loops in a text, in order, without changing it. */
export function readerLoops(text: string): ReaderLoop[] {
  return collapseReaderLoops(text).loops;
}

/** The text with every loop cut to {@link LOOP_KEPT} of its character, and the loops that were. */
export function collapseReaderLoops(text: string): CollapsedText {
  const loops: ReaderLoop[] = [];
  const collapsed = text.replace(RUN, (run: string, char: string) => {
    // Counted in characters, not UTF-16 units: an emoji or a rare kanji is two of those
    const count = [...run].length;
    if (count < (STRETCHED.test(char) ? MARK_LOOP : LETTER_LOOP)) return run;
    loops.push({ char, count });
    return char.repeat(LOOP_KEPT);
  });
  return { text: loops.length > 0 ? collapsed : text, loops };
}
