/**
 * Telling a name from an ordinary word, as far as the text shows it: a hyphen in the middle of somebody's name is the
 * one typesetters are never forgiven. Guessing wrong costs a smaller font; it never changes what is lettered.
 */
import { endsSentence } from "./line-breaks";

/**
 * Japanese romanised (Hepburn): syllables of a consonant and a vowel, or an n. Which vowels follow which consonants is
 * what keeps out English words of the same shape: there is no ti, si or hu in it, so `intimidation` isn't one.
 *
 * A word divides into these in one way only, so one that isn't Japanese is given up on at once: were `nya` also an n and
 * a ya, a long run of them would be tried in every combination. Hence what the lone n may not stand before — any vowel,
 * long ones too, and the y.
 */
const ROMAJI = new RegExp(`^(?:${[
  "(?:[kgmrnpb]|kk|pp)[aiueoāīūēō]", "(?:[tds]|ss|tt)[aeoāēō]", "(?:s|ss|z|ts|f)[uū]", "z[aeoāēō]", "h[aieoāīēō]", "j[aiuoāīūō]",
  "(?:sh|ch|ssh|tch)[aiuoāīūō]", "(?:[kgnhbpmr]|kk|pp)?y[auoāūō]", "wa", "[aiueoāīūēō]", "n(?![aiueoāīūēōy])",
].join("|")})+$`);
const CAPITALISED = /^\p{Lu}[\p{L}'’]*\p{Ll}/u;
const HONORIFIC = /[-‐‑](?:san|kun|chan|sama|dono|senpai|sempai|sensei|tan)(?!\p{L})/iu;
const TRAILED_OFF = /…["'”’)\]]*$/;

/** The letters of a word without what is written around it or contracted onto it. */
const bare = (word: string): string => word.match(/\p{L}+/u)?.[0] ?? "";

/** Whether a capital on `words[index]` is the word's own rather than its sentence's. */
const inSentence = (words: readonly string[], index: number): boolean => index > 0 && !endsSentence(words[index - 1]) && !TRAILED_OFF.test(words[index - 1]);

/**
 * Whether `words[index]` is a name, from the case it was typed in: it has an honorific; or a capital it didn't get by
 * starting a sentence, here or elsewhere in `text`; or it starts one and reads as Japanese. Text typed all in capitals
 * shows only the first and the last of those.
 */
export function isName(words: readonly string[], index: number, text: string): boolean {
  const word = words[index];
  if (HONORIFIC.test(word)) return true;
  const letters = bare(word);
  const shouted = text === text.toUpperCase();
  if (!shouted && !CAPITALISED.test(letters)) return false;
  if (ROMAJI.test(letters.toLowerCase())) return true;
  if (shouted) return false;
  const all = text.trim().split(/\s+/);
  return all.some((other, i) => bare(other) === letters && inSentence(all, i));
}
