/**
 * What the checks before publishing look for, as far as it can be told from a text alone, and the names the server and
 * the Studio share. The checks that need the page — its lettering, stages and cleaning — are in
 * services/page-checks.ts. Browser-safe.
 */

/** Every check, by the part of the work it is about. */
export const CHECKS = {
  text: ["reader_loop", "untranslated", "japanese", "doubled_word", "interrobang", "inconsistent", "glossary"],
  lettering: ["overflow", "smallest_size", "missing_glyph", "odd_size", "overlap"],
  page: ["stage", "ink_left", "empty_bubble"],
} as const;

export const CHECK_GROUPS = ["text", "lettering", "page"] as const;
export type CheckGroup = (typeof CHECK_GROUPS)[number];
/** Every check, in the order a page lists them. */
export const CHECK_KINDS = [...CHECKS.text, ...CHECKS.lettering, ...CHECKS.page] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

/** The part of the work a check is about. */
export function checkGroup(kind: CheckKind): CheckGroup {
  return CHECK_GROUPS.find((group) => (CHECKS[group] as readonly CheckKind[]).includes(kind)) ?? "page";
}

/** A word the series' notes give one English for: a glossary term, or a character's name. */
export interface Rendering {
  ja: string;
  en: string;
}

/**
 * The renderings a line doesn't follow: the Japanese says the word (spaces ignored) and the English doesn't say what the
 * series' notes give for it (case ignored). Where a listed word is part of a longer listed word said at the same place
 * (社畜 in 社畜ちゃん), only the longer counts there; the shorter still counts wherever it is said by itself.
 */
export function missedRenderings(source: string, translation: string, renderings: readonly Rendering[]): Rendering[] {
  const said = source.replace(/\s+/g, "");
  // Spaces of any kind (a line break where [br] was) count as one space, in the line and in the rendering alike
  const english = translation.toLowerCase().replace(/\s+/g, " ");
  const listed = renderings
    .map((r) => ({ r, word: r.ja.replace(/\s+/g, "") }))
    .filter(({ r, word }) => word !== "" && r.en.trim() !== "");
  /** Where each word is said: the start of every occurrence. */
  const places = (word: string): number[] => {
    const at: number[] = [];
    for (let i = said.indexOf(word); i >= 0; i = said.indexOf(word, i + 1)) at.push(i);
    return at;
  };
  const found = listed.map((entry) => ({ ...entry, at: places(entry.word) })).filter((entry) => entry.at.length > 0);
  const counted = found.filter((entry) => entry.at.some((start) => !found.some((other) =>
    other.word.length > entry.word.length && other.at.some((o) => o <= start && start + entry.word.length <= o + other.word.length))));
  // A rendering is said when it stands as words of its own: "Ann" in "Ann cannot go", not inside "cannot"
  const says = (en: string): boolean => {
    const escaped = en.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(english);
  };
  return counted.map(({ r }) => r).filter((r) => !says(r.en));
}

/**
 * Share of a block's lettering still showing after a clean (`block.clean.ink`, see services/clean-check.ts) past which
 * it is worth a look. The Studio's "ink left" tag uses the same number.
 */
export const INK_LEFT = 0.12;

/** How a clean's methods (`block.clean.method`) read in a sentence; an unknown one is taken for LaMa, as the server records it. */
export const CLEANED_BY: Readonly<Record<string, string>> = {
  flat: "filled with the background colour",
  gradient: "filled with the shading around it",
  lama: "redrawn by LaMa",
};

/**
 * The house order for a question and an exclamation together: `?!`, as the lettering's own tests write it ("HUH?!").
 * `!?` is the same thing typed the other way round, and so is `⁉`. One order throughout a chapter reads as one hand.
 */
export const HOUSE_INTERROBANG = "?!";

/** Letters of the Japanese scripts, and the marks that only appear among them (the long vowel, the repeat mark). */
const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー々〆ヶ]/gu;

/** Japanese characters a translation still holds, each once. Full-width punctuation isn't counted: it is drawn as ASCII. */
export function japaneseLeft(text: string): string[] {
  return [...new Set(text.match(JAPANESE) ?? [])];
}

/** A word, with the apostrophes inside it (`DON'T`). */
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

/**
 * Words people say twice on purpose. Anything said three times or more is taken to be on purpose too, and so is a
 * repeat with a comma, hyphen or dots between (`NO, NO`, `I-I`), which isn't a doubled word at all.
 */
const SAID_TWICE = new Set([
  "ah", "aah", "bang", "blah", "boom", "bye", "chop", "come", "ding", "dong", "eh", "go", "ha", "had", "haha", "heh", "hehe",
  "hey", "hm", "hmm", "ho", "hoho", "huff", "knock", "la", "mm", "more", "no", "now", "oh", "ok", "okay", "pant", "please",
  "quick", "run", "so", "there", "tick", "tock", "tsk", "uh", "ugh", "um", "very", "wait", "yay", "yeah", "yes",
]);

/** Words written twice in a row with only a space between (`THE THE`), each once, as they were typed. */
export function doubledWords(text: string): string[] {
  const words = [...text.normalize("NFKC").matchAll(WORD)].map((m) => ({ word: m[0], lower: m[0].toLowerCase(), at: m.index, end: m.index + m[0].length }));
  const found = new Set<string>();
  const source = text.normalize("NFKC");
  let i = 0;
  while (i < words.length) {
    // The run of the same word with nothing but spacing between each
    let j = i;
    while (j + 1 < words.length && words[j + 1]!.lower === words[i]!.lower && /^\s+$/.test(source.slice(words[j]!.end, words[j + 1]!.at))) j++;
    const word = words[i]!;
    if (j - i === 1 && !SAID_TWICE.has(word.lower) && !/^\p{N}+$/u.test(word.word)) found.add(`${word.word} ${words[j]!.word}`);
    i = j + 1;
  }
  return [...found];
}

/** Runs of `!` and `?` together that start with `!` (`!?`, `!!?`, and `⁉` once read as two marks), each once. */
export function wrongInterrobangs(text: string): string[] {
  const runs = text.normalize("NFKC").match(/[!?]{2,}/g) ?? [];
  return [...new Set(runs.filter((run) => run.startsWith("!") && run.includes("?")))];
}

/** The same run in the house order: the question marks first. */
export function houseInterrobang(run: string): string {
  return run.replace(/[!?]+/g, (marks) => "?".repeat([...marks].filter((m) => m === "?").length) + "!".repeat([...marks].filter((m) => m === "!").length));
}

/** Fewer letters than this in a line, and two translations of it are not worth a check: `え？` is "Huh?" or "What?". */
export const CONSISTENT_MIN_LETTERS = 3;

/**
 * A source line as it is compared with the chapter's others: width and spacing folded, so `ＡＢ　ｃ` and `AB c` are one
 * line. Null for a line too short to count.
 */
export function sourceKey(text: string | null): string | null {
  const folded = (text ?? "").normalize("NFKC").replace(/\s+/gu, "");
  return (folded.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= CONSISTENT_MIN_LETTERS ? folded : null;
}

/** A translation as it is compared: spacing and case folded, since lettering is in capitals anyway. */
export function translationKey(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}
