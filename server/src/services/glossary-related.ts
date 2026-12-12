/**
 * Glossary entries that *may be* about a text's words although the text doesn't have them as written: 筆下ろし on the page
 * and 筆おろし in the glossary, 惜しい and an entry written おしい, 推してる and an entry for 推す. The language model is told
 * them apart from the entries the text has word for word, as entries that may be relevant: the same reading can be
 * another word (はし is a bridge and chopsticks), and the model is the one that can tell.
 *
 * Found with the tokenizer: a run of up to four of the text's tokens is taken to be an entry's word when it reads the same
 * (in hiragana, so katakana and hiragana spellings meet), or when, with its last token in its dictionary form, it is
 * written the same. Without the tokenizer there are none.
 */
import { analyzeService, type TokenInfo } from "@/services/analyze-service";
import type { GlossaryEntry } from "@/shared/glossary";

/** At most this many: they are guesses, and the exact entries and the dictionary's notes come first. */
export const MAX_RELATED = 8;

/** The longest word looked for, in tokens: kuromoji cuts 筆おろし in two, and a compound in three or four. */
const MAX_RUN = 4;

/** Katakana to hiragana, so ネコ and ねこ read the same. The long-vowel mark stays as it is in both. */
export const hiragana = (text: string): string => text.replace(/[ァ-ヶ]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0x60));

/** Spaces say nothing in Japanese. */
const word = (text: string): string => text.replace(/\s+/g, "");

/** What an entry is found by: how its word reads, and how it is written (as is, and in hiragana). */
interface EntryKeys {
  reading: string;
  written: Set<string>;
}

/** The tokenizer's part, as this file uses it: enough to stand a fake in for it in a test. */
export type Tokenize = (text: string) => Pick<TokenInfo, "surface" | "pos" | "dictionary_form" | "reading">[];

/**
 * Each entry's keys, by its Japanese. Worked out once per entry and kept: an entry changed in the glossary has other
 * Japanese, so it is worked out again, and the keys of entries no longer there are dropped at the next look.
 */
let keysByWord = new Map<string, EntryKeys>();

function keysOf(ja: string, tokenize: Tokenize): EntryKeys {
  const known = keysByWord.get(ja);
  if (known) return known;
  const written = word(ja);
  const keys = { reading: hiragana(tokenize(written).map((token) => token.reading).join("")), written: new Set([written, hiragana(written)]) };
  keysByWord.set(ja, keys);
  return keys;
}

/** For tests: forget every entry's keys. */
export function forgetRelatedKeys(): void {
  keysByWord = new Map();
}

/**
 * The entries of `glossary` that may be about words in `texts` without being written there, in the order the texts have
 * them; `exact` (those the texts have word for word) are never among them. Empty without the tokenizer, or with nothing
 * to look for.
 */
export function relatedGlossary(
  texts: readonly string[],
  glossary: readonly GlossaryEntry[],
  exact: readonly GlossaryEntry[],
  tokenize: Tokenize | null = analyzeService.ready ? (text) => analyzeService.tokenize(text) : null,
): GlossaryEntry[] {
  if (!tokenize) return [];
  const taken = new Set(exact.map((entry) => word(entry.ja)));
  const candidates = glossary.filter((entry) => word(entry.ja) && !taken.has(word(entry.ja)));
  if (candidates.length === 0) return [];

  // Keys for the entries there are now; the rest are dropped
  const kept = new Map<string, EntryKeys>();
  for (const entry of glossary) kept.set(entry.ja, keysOf(entry.ja, tokenize));
  keysByWord = kept;

  const found: GlossaryEntry[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    const tokens = tokenize(word(text));
    for (let start = 0; start < tokens.length; start++) {
      // A word doesn't begin with a particle, an auxiliary or a symbol
      if (analyzeService.shouldSkip(tokens[start]!.pos)) continue;
      for (let end = start + 1; end <= Math.min(tokens.length, start + MAX_RUN); end++) {
        const run = tokens.slice(start, end);
        const reading = hiragana(run.map((token) => token.reading).join(""));
        const last = run[run.length - 1]!;
        const dictionaryForm = run.slice(0, -1).map((token) => token.surface).join("") + last.dictionary_form;
        for (const entry of candidates) {
          if (seen.has(entry.ja)) continue;
          const keys = kept.get(entry.ja)!;
          const readsAlike = keys.reading.length >= 2 && keys.reading === reading;
          const writtenAlike = keys.written.has(dictionaryForm) || keys.written.has(hiragana(dictionaryForm));
          if (readsAlike || writtenAlike) {
            seen.add(entry.ja);
            found.push(entry);
            if (found.length >= MAX_RELATED) return found;
          }
        }
      }
    }
  }
  return found;
}
