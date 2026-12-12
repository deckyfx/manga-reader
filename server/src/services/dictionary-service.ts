import { unzipSync } from "fflate";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { env } from "@/env";
import { childLogger } from "@/lib/logger";
import { kanaToRomaji } from "@/lib/romaji";
import type { NoteCategory } from "@/shared/dictionary-notes";

const log = childLogger("dict");

/** The Jitendex build in DICT_DIR, as published for Yomitan. */
export const JITENDEX_ZIP = "jitendex-yomitan.zip";
/** The index made from it, kept beside it so a load doesn't parse 280,000 entries again. */
export const JITENDEX_INDEX = "jitendex-index.json";
const ZIP_NAME = JITENDEX_ZIP;
const CACHE_NAME = JITENDEX_INDEX;
const MAX_GLOSSES = 6;
/** Jitendex tags priority (common) terms with ★ rather than JMdict's news1/ichi1 codes. */
const COMMON_TAG = "★";

/**
 * What the index cache holds, by number: a cache of another number is built again, whatever the zip. Raise it whenever
 * what is indexed changes. 2: senses with a mark (slang, vulgar, a hidden sexual meaning) kept for translation notes, with
 * how the entry inflects. 3: colloquial, and the Internet field, are marks too.
 */
const INDEX_VERSION = 3;

/**
 * JMdict's codes for the marks a translator is told about, as Jitendex writes them: its misc tags (`misc-info`), and the
 * one field (`field-info`) that is about how people talk now rather than a trade's terms — 生配信, "live stream". The two
 * sets of codes don't overlap.
 */
const MARK_CODES: Record<string, NoteCategory> = {
  sl: "slang", "net-sl": "net_slang", "m-sl": "manga_slang", vulg: "vulgar", X: "x_rated", col: "colloquial", internet: "internet",
};

/** Senses that tell of a time rather than the page's: an archaic sexual sense is no reading of a modern line. */
const PAST_CODES = new Set(["arch", "obs", "hist"]);

/**
 * English that is about sex, for the senses the dictionary doesn't mark (筆おろし's "man losing his virginity").
 *
 * Measured on Jitendex: "erection" is mostly a building's, "virgin" the Virgin Mary's and "prostitute" a historical
 * term's, so those stay out; and "sex" is also what セックス and 性 mean by "(one's) sex; gender", which {@link NOT_SEXUAL}
 * takes back. What is left behind an innocent first sense is nearly all what it looks like.
 */
const SEXUAL = /\b(virginity|deflower\w*|sex|sexual(ly)?|penis|vagina[l]?|masturbat\w*|ejaculat\w*|orgasm\w*|intercourse|fellatio|cunnilingus|porn\w*|nipples?|testicles?|clitoris|semen|genital(s|ia)?|coitus|copulat\w*|make love|jerk(ing)? off)\b/i;
const NOT_SEXUAL = /\b(gender|opposite sex|same-sex)\b/i;

export type DictMode = "local" | "jisho";

export interface Definition {
  word: string;
  reading: string;
  romaji: string;
  is_common: boolean;
  jlpt: string | null;
  glosses: string[];
  /** Same as `glosses`; the browser extension reads this name. */
  meanings: string[];
}

/** A sense of an entry, and what is marked about it. */
export interface MarkedSense {
  /** Its English, the glossary's items joined with "; ". */
  gloss: string;
  /** Empty for a plain sense. */
  marks: NoteCategory[];
}

interface IndexEntry {
  reading: string;
  common: boolean;
  glosses: string[];
  score: number;
  /** Every sense of the entry, in the dictionary's order; only for an entry with a marked one. */
  senses?: MarkedSense[];
  /** How a marked entry inflects, from its deinflection rules; absent for a word that doesn't. */
  inflects?: Inflection;
}

/** What kind of inflecting word an entry is: a verb (v1, v5, vk, vs, vz) or an い adjective. */
export type Inflection = "verb" | "adjective";

/** An entry's inflection, from Yomitan's deinflection rules ("v5", "adj-i", "vs v5", …). */
const inflectionOf = (rules: string): Inflection | undefined =>
  /\bv/.test(rules) ? "verb" : /\badj-i\b/.test(rules) ? "adjective" : undefined;

/** What translation notes are made from: an entry with a marked sense. */
export interface MarkedEntry {
  reading: string;
  /** Jitendex's ★: a word in everyday use. */
  common: boolean;
  senses: MarkedSense[];
  inflects: Inflection | null;
}

interface IndexCache {
  version?: number;
  source: { size: number; mtimeMs: number };
  entries: Record<string, IndexEntry>;
}

/** Yomitan structured-content node — only the fields used for gloss extraction. */
type ContentNode = string | ContentNode[] | { content?: ContentNode; data?: { content?: string; code?: string } } | null | undefined;

/** Yomitan term-bank row: [expression, reading, defTags, rules, score, definitions, sequence, termTags]. */
type TermRow = [string, string, string | null, string, number, ContentNode, number, string | null];

interface JishoResponse {
  data?: {
    is_common?: boolean;
    jlpt?: string[];
    japanese?: { word?: string; reading?: string }[];
    senses?: { english_definitions?: string[] }[];
  }[];
}

function toDefinition(word: string, reading: string, isCommon: boolean, jlpt: string | null, glosses: string[]): Definition {
  return { word, reading, romaji: kanaToRomaji(reading), is_common: isCommon, jlpt, glosses, meanings: glosses };
}

/** Plain text of a node, concatenated (used inside a single glossary item). */
function collectText(node: ContentNode, out: string[]): void {
  if (node == null) return;
  if (typeof node === "string") { out.push(node); return; }
  if (Array.isArray(node)) { for (const child of node) collectText(child, out); return; }
  collectText(node.content, out);
}

/** One gloss per sense: the `<li>` items of each `glossary` list joined with "; ". Skips POS labels and attribution. */
function collectGlossaries(node: ContentNode, out: string[]): void {
  if (node == null || typeof node === "string") return;
  if (Array.isArray(node)) { for (const child of node) collectGlossaries(child, out); return; }
  if (node.data?.content === "glossary") {
    const items = (Array.isArray(node.content) ? node.content : [node.content])
      .map((li) => { const parts: string[] = []; collectText(li, parts); return parts.join("").trim(); })
      .filter(Boolean);
    if (items.length > 0) out.push(items.join("; "));
    return;
  }
  collectGlossaries(node.content, out);
}

/** The misc and field codes (`sl`, `arch`, `internet`, …) inside a node, not looking into examples, nor into `skip` nodes when given. */
function miscCodes(node: ContentNode, skip: string | null, out: string[]): string[] {
  if (node == null || typeof node === "string") return out;
  if (Array.isArray(node)) { for (const child of node) miscCodes(child, skip, out); return out; }
  const kind = node.data?.content;
  if (kind === skip || kind === "extra-info") return out;
  if ((kind === "misc-info" || kind === "field-info") && node.data?.code) out.push(node.data.code);
  miscCodes(node.content, skip, out);
  return out;
}

/** The `sense` nodes inside a node. */
function senseNodes(node: ContentNode, out: ContentNode[]): ContentNode[] {
  if (node == null || typeof node === "string") return out;
  if (Array.isArray(node)) { for (const child of node) senseNodes(child, out); return out; }
  if (node.data?.content === "sense") { out.push(node); return out; }
  senseNodes(node.content, out);
  return out;
}

/**
 * Every sense of an entry with its misc codes. Jitendex puts a sense's codes in the sense, or — for what all of a group's
 * senses share, and for an entry of one sense — in its sense group beside them, so a sense has both.
 */
function collectSenses(node: ContentNode, out: { gloss: string; codes: string[] }[]): void {
  if (node == null || typeof node === "string") return;
  if (Array.isArray(node)) { for (const child of node) collectSenses(child, out); return; }
  if (node.data?.content !== "sense-group") { collectSenses(node.content, out); return; }
  const shared = miscCodes(node.content, "sense", []);
  const senses = senseNodes(node.content, []);
  for (const sense of senses.length > 0 ? senses : [node]) {
    const glosses: string[] = [];
    collectGlossaries(sense, glosses);
    if (glosses.length > 0) out.push({ gloss: glosses.join("; "), codes: [...shared, ...miscCodes(sense, null, [])] });
  }
}

/** The entry's senses with their marks, or undefined when none has one. */
export function markedSenses(definitions: unknown): MarkedSense[] | undefined {
  const found: { gloss: string; codes: string[] }[] = [];
  collectSenses(definitions as ContentNode, found);
  const senses = found.map(({ gloss, codes }, i): MarkedSense => {
    const marks = [...new Set(codes.flatMap((code) => MARK_CODES[code] ?? []))];
    // Only behind another sense: a word that means nothing else is translated as what it is
    if (i > 0 && SEXUAL.test(gloss) && !NOT_SEXUAL.test(gloss) && !codes.some((code) => PAST_CODES.has(code))) marks.push("sexual");
    return { gloss, marks };
  });
  return senses.some((sense) => sense.marks.length > 0) ? senses : undefined;
}

async function fetchJisho(word: string): Promise<Definition | null> {
  try {
    const res = await fetch(`https://jisho.org/api/v1/search/words?keyword=${encodeURIComponent(word)}`, {
      headers: { "User-Agent": "manga-reader" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) { await res.body?.cancel(); return null; }
    const first = ((await res.json()) as JishoResponse).data?.[0];
    if (!first) return null;
    const glosses = (first.senses ?? []).flatMap((s) => s.english_definitions ?? []).slice(0, MAX_GLOSSES);
    if (glosses.length === 0) return null;
    const jp = first.japanese?.[0];
    return toDefinition(jp?.word ?? word, jp?.reading ?? "", first.is_common === true, first.jlpt?.[0] ?? null, glosses);
  } catch (err) {
    log.warn({ err, word }, "Jisho lookup failed");
    return null;
  }
}

/**
 * Builds the index of a Jitendex zip and writes its cache beside it, at `cachePath`, made for that zip as it is now (its
 * size and time), so a load of it finds the cache current. Throws when the zip isn't one: no term banks, or nothing in
 * them. Used by a load that finds no current cache, and by an update, which builds the new zip's before it is swapped in.
 */
export async function indexJitendex(zipPath: string, cachePath: string): Promise<Map<string, IndexEntry>> {
  // The zip as it was before it was read, to compare with after: an update may swap another in meanwhile
  const before = statSync(zipPath);
  const zip = await Bun.file(zipPath).bytes();

  // List term banks without inflating, then inflate one at a time to cap peak memory.
  const names: string[] = [];
  unzipSync(zip, { filter: (f) => { if (/^term_bank_\d+\.json$/.test(f.name)) names.push(f.name); return false; } });
  if (names.length === 0) throw new Error(`No term_bank_*.json files in ${zipPath}`);

  const decoder = new TextDecoder();
  const index = new Map<string, IndexEntry>();
  for (const name of names) {
    const rows = JSON.parse(decoder.decode(unzipSync(zip, { filter: (f) => f.name === name })[name])) as TermRow[];
    for (const [expression, reading, defTags, rules, rawScore, definitions, , termTags] of rows) {
      if (!expression) continue;
      const score = typeof rawScore === "number" ? rawScore : 0;
      const prev = index.get(expression);
      if (prev && prev.score >= score) continue;

      const glosses: string[] = [];
      collectGlossaries(definitions, glosses);
      if (glosses.length === 0) continue;

      const tags = `${defTags ?? ""} ${termTags ?? ""}`.split(" ");
      const senses = markedSenses(definitions);
      const inflects = senses && inflectionOf(rules ?? "");
      index.set(expression, {
        reading, common: tags.includes(COMMON_TAG), glosses: glosses.slice(0, MAX_GLOSSES), score,
        ...(senses ? { senses } : {}), ...(inflects ? { inflects } : {}),
      });
    }
  }
  if (index.size === 0) throw new Error(`No usable entries in ${zipPath}`);
  // The cache is said to be of the zip that was read. When another took its place while it was (an update's swap),
  // which one was read can't be told, so none is written: the entries are still good for now, and the next load
  // builds the cache of the zip that is there
  const after = statSync(zipPath);
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) {
    log.info("The Jitendex zip was replaced while it was indexed; its cache is left for the next load to make");
    return index;
  }
  const cache: IndexCache = { version: INDEX_VERSION, source: { size: before.size, mtimeMs: before.mtimeMs }, entries: Object.fromEntries(index) };
  await Bun.write(cachePath, JSON.stringify(cache));
  return index;
}

/** Offline Jitendex lookups with a Jisho API fallback. The parsed index is cached next to the zip. */
class DictionaryService {
  private index = new Map<string, IndexEntry>();

  async init(): Promise<void> {
    const dir = env.DICT_DIR;
    const zipPath = join(dir, ZIP_NAME);
    const cachePath = join(dir, CACHE_NAME);
    if (!existsSync(zipPath)) throw new Error(`${ZIP_NAME} not found in ${dir}`);
    const { size, mtimeMs } = statSync(zipPath);

    const cacheFile = Bun.file(cachePath);
    if (await cacheFile.exists()) {
      try {
        const cache = (await cacheFile.json()) as IndexCache;
        if (cache.version === INDEX_VERSION && cache.source.size === size && cache.source.mtimeMs === mtimeMs) {
          this.index = new Map(Object.entries(cache.entries));
          log.info(`Loaded ${this.index.size} expressions from index cache.`);
          return;
        }
        log.info(cache.version === INDEX_VERSION ? "Jitendex zip changed — rebuilding index." : "Index cache is of an older build — rebuilding index.");
      } catch (err) {
        log.warn({ err }, "Index cache unreadable — rebuilding");
      }
    }

    const start = Date.now();
    this.index = await indexJitendex(zipPath, cachePath);
    log.info(`Indexed ${this.index.size} expressions in ${Date.now() - start}ms.`);
  }

  /** Lets the index go; {@link init} brings it back (from its cache, which it keeps up to date). */
  unload(): void {
    this.index = new Map();
  }

  /** Whether a local index is loaded. */
  get ready(): boolean {
    return this.index.size > 0;
  }

  /** The entry for exactly this expression when one of its senses is marked; null otherwise, and without an index. */
  marked(expression: string): MarkedEntry | null {
    const hit = this.index.get(expression);
    return hit?.senses ? { reading: hit.reading, common: hit.common, senses: hit.senses, inflects: hit.inflects ?? null } : null;
  }

  /** Whether the local index has this expression at all. */
  has(expression: string): boolean {
    return this.index.has(expression);
  }

  /** Local index first; Jisho when `mode` is "jisho" or no local index is loaded. */
  async lookup(word: string, mode: DictMode): Promise<Definition | null> {
    if (!word.trim()) return null;
    const hit = this.index.get(word);
    if (hit) return toDefinition(word, hit.reading, hit.common, null, hit.glosses);
    if (mode === "jisho" || this.index.size === 0) return fetchJisho(word);
    return null;
  }
}

export const dictionaryService = new DictionaryService();
