/**
 * Find and replace in a block's text, as plain text: what the Studio's preview shows and what the server then
 * applies come from these same functions, so a preview can't promise a change the apply makes differently.
 * Browser-safe.
 *
 * The search is always a literal string. A pattern the user writes isn't accepted: a regular expression from a
 * request runs on the server, and a bad one can backtrack for minutes over a chapter's text.
 */

/** How to search: the text sought, its replacement, and the two usual options. */
export interface FindQuery {
  find: string;
  replace: string;
  /** Upper and lower case must match; off, "Ken" finds "KEN" and "ken" too. */
  match_case?: boolean;
  /**
   * Only where the text stands alone: not inside a longer word ("he" doesn't find "the"). A word is a run of letters,
   * digits and underscores in any script, so in Japanese, which doesn't separate its words, this finds a match only
   * where something other than a letter is on either side of it.
   */
  whole_word?: boolean;
}

/** Longest text a block may hold (the same limit as the block edit route). */
export const MAX_BLOCK_TEXT = 2000;

/** Longest text that may be searched for. */
export const MAX_FIND = 200;

/** A match's place in the text: `start` inclusive, `end` exclusive, in UTF-16 code units like String.slice. */
export interface MatchRange {
  start: number;
  end: number;
}

/**
 * Escapes a literal for use in a regular expression built with the `u` flag, outside any character class. Only the
 * syntax characters: the `u` flag refuses an escape of anything else (`\-` is an error there).
 */
const escapeLiteral = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** Letters, digits and the underscore in any script: what a whole word may not touch on either side. */
const WORD = "[\\p{L}\\p{N}\\p{M}_]";

/**
 * The query as a regular expression, built only from the escaped literal: nothing the user typed is ever read as
 * pattern syntax, so the search is linear in the text. Null when there is nothing to search for.
 */
export function queryPattern(query: Omit<FindQuery, "replace">): RegExp | null {
  if (query.find === "") return null;
  const literal = escapeLiteral(query.find);
  const source = query.whole_word ? `(?<!${WORD})${literal}(?!${WORD})` : literal;
  return new RegExp(source, query.match_case ? "gu" : "giu");
}

/** Where the query matches in the text, left to right and never overlapping. */
export function findRanges(text: string, query: Omit<FindQuery, "replace">): MatchRange[] {
  const pattern = queryPattern(query);
  if (!pattern) return [];
  return Array.from(text.matchAll(pattern), (match) => ({ start: match.index, end: match.index + match[0].length }));
}

/**
 * The text with every match replaced, and how many there were. The replacement is inserted as written: `$&` or `$1`
 * in it are not special, since this is a plain-text replace.
 */
export function replaceAllMatches(text: string, query: FindQuery): { text: string; count: number } {
  const pattern = queryPattern(query);
  if (!pattern) return { text, count: 0 };
  let count = 0;
  const replaced = text.replace(pattern, () => {
    count += 1;
    return query.replace;
  });
  return { text: replaced, count };
}

/** A piece of a text, and whether it is a match (or what replaced one). */
export interface Segment {
  text: string;
  hit: boolean;
}

/**
 * The text cut at its matches, before and after the replace, for showing what changes: the pieces between matches
 * are the same on both sides, and each match is the replacement after. Joined, `after` is replaceAllMatches's text.
 */
export function replacementSegments(text: string, query: FindQuery): { before: Segment[]; after: Segment[] } {
  const before: Segment[] = [];
  const after: Segment[] = [];
  let at = 0;
  for (const range of findRanges(text, query)) {
    if (range.start > at) {
      const plain = text.slice(at, range.start);
      before.push({ text: plain, hit: false });
      after.push({ text: plain, hit: false });
    }
    before.push({ text: text.slice(range.start, range.end), hit: true });
    after.push({ text: query.replace, hit: true });
    at = range.end;
  }
  if (at < text.length) {
    const rest = text.slice(at);
    before.push({ text: rest, hit: false });
    after.push({ text: rest, hit: false });
  }
  return { before, after };
}
