/**
 * What the dictionary says about the words of a page that a translator is likely to take the wrong way.
 *
 * A language model translated 「でも昨日の筆おろし動画最高やったな〜」 as "yesterday's 'penis-cutting' video": it read 筆 and
 * おろし apart, and knew neither the word nor its third sense, a man losing his virginity. Jitendex knows both. So before a
 * page goes to the language model, its lines are looked up, and every word with a slang, vulgar or hidden sexual
 * sense goes along as a note: the marked senses first, the plain ones after as "also", since the page may well mean those.
 * With the note, the same model wrote "virginity-loss video". DeepL is not told: it did worse with them (services/translator.ts).
 *
 * Words are found as the dictionary has them, not as the tokenizer cuts them: kuromoji splits 筆おろし into 筆 | おろし, so
 * runs of up to {@link MAX_RUN} tokens are tried, longest first, each also with its last token in its dictionary form
 * (抜い → 抜く). The longest run the dictionary has at all is the word, marked or not, so 筆 alone is never looked at
 * inside 筆おろし.
 *
 * Everything here is in memory and takes well under a millisecond a line. Without the tokenizer or the index there are
 * no notes, and a page is translated as it was before there were any.
 */
import { analyzeService, type TokenInfo } from "@/services/analyze-service";
import { dictionaryService, type Inflection, type MarkedEntry } from "@/services/dictionary-service";
import { NOTE_CATEGORIES, type NoteCategory } from "@/shared/dictionary-notes";

/**
 * The most notes a request carries.
 *
 * Measured over the 136 pages this server had translated (1,233 lines, much of it adult): 115 pages got no note, 18 one
 * and 3 two. Six is room for an unusually crude page while staying a few hundred characters, a small part of a
 * language model's page; a page with more than that is one where notes have stopped telling the
 * translator anything it can't see for itself.
 */
export const MAX_NOTES = 6;

/** The most tokens one word is looked for across: 筆|おろし is two, ぶっ|かけ|る three. */
const MAX_RUN = 4;

/** How many plain senses are told after the marked ones: the first are the usual ones. */
const MAX_PLAIN = 3;

/** A sense's English is cut here: some run to a paragraph, and a note is a reminder, not the entry. */
const MAX_GLOSS = 120;

/** What a sense is called in a note. */
const LABELS: Record<NoteCategory, string> = {
  slang: "slang",
  net_slang: "Internet slang",
  manga_slang: "manga slang",
  vulgar: "vulgar",
  x_rated: "X-rated",
  sexual: "sexual",
  colloquial: "colloquial",
  internet: "Internet",
};

/**
 * A common word is told about only when a marked sense is among its first two.
 *
 * JMdict lists a word's senses most-used first, and of the 169 entries Jitendex marks ★ (in everyday use) that have a
 * slang or vulgar sense at all, those whose first such sense comes later are words like 行く (12th of 12: "to get
 * high"), 出る (21st: "to ejaculate"), 落ちる and 玉: a note for them would come with nearly every page, and would
 * suggest a reading the page almost never means. A translator knows the common slang of common words anyway; it is the
 * word it doesn't know (筆おろし is not ★) that it gets wrong.
 */
const COMMON_REACH = 2;

/** A word to tell the translator about. */
export interface DictionaryNote {
  /** As the dictionary writes it. */
  word: string;
  reading: string;
  /** Its marked senses, the dictionary's order: what they are (`labels`) and what they say. */
  marked: { labels: string[]; gloss: string }[];
  /** Some of its other senses, the first ones. */
  plain: string[];
}

/** Where words are looked up; the server's tokenizer and dictionary unless a test says otherwise. */
export interface NoteSource {
  tokenize(text: string): TokenInfo[];
  /** Whether the dictionary has this expression at all. */
  has(expression: string): boolean;
  marked(expression: string): MarkedEntry | null;
}

const serverSource: NoteSource = {
  tokenize: (text) => analyzeService.tokenize(text),
  has: (expression) => dictionaryService.has(expression),
  marked: (expression) => dictionaryService.marked(expression),
};

/** Whether the server's tokenizer and dictionary are both loaded. */
export const notesAvailable = (): boolean => analyzeService.ready && dictionaryService.ready;

const cut = (gloss: string): string => (gloss.length > MAX_GLOSS ? `${gloss.slice(0, MAX_GLOSS - 1).trimEnd()}…` : gloss);

/** The note for an entry, with only the marks that count; null when it isn't worth one. */
function noteOf(word: string, entry: MarkedEntry, categories: ReadonlySet<NoteCategory>): DictionaryNote | null {
  // Colloquial is how everyday words are said, so for a word in everyday use it is no news: みたい, そんな, 痛い, 僕
  const counted = entry.senses.map((sense) => sense.marks.filter((mark) => categories.has(mark) && !(mark === "colloquial" && entry.common)));
  const first = counted.findIndex((marks) => marks.length > 0);
  if (first < 0 || (entry.common && first >= COMMON_REACH)) return null;
  const marked: DictionaryNote["marked"] = [];
  const plain: string[] = [];
  for (const [i, sense] of entry.senses.entries()) {
    const marks = counted[i]!;
    // A sense marked only with what isn't counted is neither: it is left out rather than offered as the plain reading
    if (marks.length > 0) marked.push({ labels: NOTE_CATEGORIES.filter((c) => marks.includes(c)).map((c) => LABELS[c]), gloss: cut(sense.gloss) });
    else if (sense.marks.length === 0 && plain.length < MAX_PLAIN) plain.push(cut(sense.gloss));
  }
  return { word, reading: entry.reading, marked, plain };
}

/** What a token is, as far as inflecting goes: kuromoji's 動詞 and 形容詞. */
const inflectionOfToken = (token: TokenInfo): Inflection | null =>
  token.pos === "動詞" ? "verb" : token.pos === "形容詞" ? "adjective" : null;

/**
 * Whether a verb's 連用形 stands as a noun here, by what follows it. Japanese makes a noun of a verb that way (推す → 推し,
 * "one's favourite"), and the tokenizer still calls it the verb; what tells is the next token. A noun is followed by a
 * case or topic particle (推しの, 推しが, 推しは), the copula (推しだ, 推しです, 推しだった, 推しなの), a noun or a mark, or
 * nothing. The verb goes on into another auxiliary or a verb (やり|ました, 見|た, 漏れ|てる) or a conjunctive particle
 * (見|ながら). The copula is told by its dictionary form: kuromoji takes the だ of 推しだ for the past tense's, but a verb's
 * past is never だ after a 連用形 (遊んだ is 連用タ接続, and 見た is た).
 */
function standsAsNoun(token: TokenInfo, next: TokenInfo | undefined): boolean {
  if (token.pos !== "動詞" || token.conjugation_form !== "連用形") return false;
  if (!next) return true;
  if (next.pos === "助詞") return next.pos_detail !== "接続助詞";
  if (next.pos === "助動詞") return COPULA.has(next.dictionary_form);
  return next.pos === "名詞" || next.pos === "記号";
}

/** The copula, by dictionary form, whatever form it is in: だ (だっ, だろ, な) and です (でし). */
const COPULA = new Set(["だ", "です"]);

/** kuromoji's word classes for a token that is part of the word before it: 非自立 (てる, ちゃう) and 接尾 (回, さん). */
const DEPENDENT = new Set(["非自立", "接尾"]);

/** Something the dictionary has in Japanese: a ｍ in "800ｍ" is the dictionary's "money" (slang) too. */
const JAPANESE = /[ぁ-ゖァ-ヺ㐀-鿿]/;

/**
 * A word of a text as the dictionary has it, and what its entry has to be to be that word. `null` takes any entry: a run
 * of several tokens is a word the tokenizer didn't know, so what it took the parts for says nothing about the whole.
 */
interface Word {
  form: string;
  inflects: Inflection | null | "any";
}

/**
 * The forms a run of tokens may be in the dictionary as: as written, and with its last token in its dictionary form.
 *
 * One token is the word the tokenizer took it for, so its entry has to be that kind of word. Without that, the なっ of
 * なっちゃう is looked up as なる, whose entry by that spelling is the slang "I see" rather than 成る, and the 漏れ of 漏れてる
 * is the Internet slang "me": on the pages this server had translated, those two were most of what was noted at all.
 * A verb's 連用形 that stands as a noun ({@link standsAsNoun}) is a noun as written.
 */
function formsOf(run: readonly TokenInfo[], next: TokenInfo | undefined): Word[] {
  const written = run.map((t) => t.surface).join("");
  const last = run[run.length - 1]!;
  const kind = inflectionOfToken(last);
  const single = standsAsNoun(last, next) ? null : kind;
  const forms: Word[] = [{ form: written, inflects: run.length > 1 ? "any" : single }];
  // Taken back to its dictionary form, it is that kind of word whatever came before it
  if (last.dictionary_form !== last.surface) forms.push({ form: run.slice(0, -1).map((t) => t.surface).join("") + last.dictionary_form, inflects: kind });
  return forms;
}

/** The words of one text, in order, as the dictionary has them: each the longest run of tokens it knows. */
function wordsOf(text: string, source: NoteSource): Word[] {
  const tokens = source.tokenize(text);
  const words: Word[] = [];
  for (let i = 0; i < tokens.length; ) {
    let taken = 1;
    find: for (let length = Math.min(MAX_RUN, tokens.length - i); length >= 1; length--) {
      const run = tokens.slice(i, i + length);
      // A particle or a mark by itself is no word to explain, and no word begins with one: が|ー would be がー, the
      // slang "what about…", and り|ょ (from みりょ…, a line cut off) りょ, "roger"
      if (analyzeService.shouldSkip(run[0]!.pos)) break;
      // Nor is a token that only leans on the one before: the てる of 漏れ|てる is a colloquial "to be ...-ing", and the
      // 回 of a run that isn't a word is a counter
      if (length === 1 && DEPENDENT.has(run[0]!.pos_detail)) break;
      for (const word of formsOf(run, tokens[i + length])) {
        if (!source.has(word.form)) continue;
        if (JAPANESE.test(word.form)) words.push(word);
        taken = length;
        break find;
      }
    }
    i += taken;
  }
  return words;
}

/**
 * The notes for these texts: each word worth one once, in the order the texts give them, at most {@link MAX_NOTES}.
 * When there are more, words in everyday use are the ones left out. Empty without a tokenizer and dictionary, and
 * when no category counts.
 */
export function dictionaryNotes(texts: readonly string[], categories: readonly NoteCategory[], source?: NoteSource): DictionaryNote[] {
  if (categories.length === 0 || (!source && !notesAvailable())) return [];
  const from = source ?? serverSource;
  const counted = new Set(categories);
  const found: { note: DictionaryNote; common: boolean; order: number }[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    if (!text.trim()) continue;
    for (const { form, inflects } of wordsOf(text, from)) {
      if (seen.has(form)) continue;
      const entry = from.marked(form);
      if (!entry || (inflects !== "any" && entry.inflects !== inflects)) continue;
      seen.add(form);
      const note = noteOf(form, entry, counted);
      if (note) found.push({ note, common: entry.common, order: found.length });
    }
  }
  return found
    .toSorted((a, b) => Number(a.common) - Number(b.common))
    .slice(0, MAX_NOTES)
    .toSorted((a, b) => a.order - b.order)
    .map(({ note }) => note);
}

/** The word, and its reading when that isn't the same. */
const named = (note: DictionaryNote): string => (note.reading && note.reading !== note.word ? `${note.word} (${note.reading})` : note.word);

/** Marked senses that are marked alike, together: [labels, their glosses]. */
function byLabels(note: DictionaryNote): [string[], string[]][] {
  const groups = new Map<string, [string[], string[]]>();
  for (const { labels, gloss } of note.marked) {
    const key = labels.join(",");
    const group = groups.get(key) ?? [labels, []];
    group[1].push(gloss);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/**
 * A note as one line, for a language model:
 * `筆おろし (ふでおろし): sexual — man losing his virginity (esp. to an older woman). Also — using a new brush for the first time / doing something for the first time`
 */
export function noteLine(note: DictionaryNote): string {
  const marked = byLabels(note).map(([labels, glosses]) => `${labels.join(", ")} — ${glosses.join(" / ")}`);
  const plain = note.plain.length > 0 ? [`Also — ${note.plain.join(" / ")}`] : [];
  return `${named(note)}: ${[...marked, ...plain].join(". ")}`;
}
