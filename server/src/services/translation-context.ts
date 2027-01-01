/**
 * What a page says around the text being translated.
 *
 * A bubble on its own is often not enough to translate: Japanese leaves the subject out, so who "he" is — or that it
 * is "she", or "I" — was said two bubbles ago, and a line that is all kanji gives away little of what it is about.
 * The page knows, so the pipeline hands it along with every request.
 *
 * It is gathered here, once, and not by an engine: the context is the page's own text, as plain lines in reading
 * order, and what becomes of it is the engine's business. DeepL takes it as one string (see {@link contextAround}),
 * Sugoi and the built-in model have nowhere to put it and ignore it. A language model is told more: what was already
 * translated, on this page and the ones before it, and how (services/llm-translate.ts).
 */
import { readingOrder } from "@/lib/mask";
import { readsAsNothing } from "@/services/block-filter";
import type { PageBlock } from "@/services/page-pipeline";
import type { SeriesNotes } from "@/stores/series-notes-store";
import type { DictionaryNote } from "@/services/translation-notes";
import type { GlossaryEntry } from "@/shared/glossary";
import { stripRichText } from "@/shared/rich-text";

/** The language pages are written in: the server's text readers are both Japanese ones. */
export const PAGE_LANGUAGE = "ja";

/** How much of the page before comes along: enough to carry a conversation over the turn, not to retell the page. */
const PREVIOUS_LINES = 5;

/** A line that has its translation: what it says, and the English it ended up with, whoever wrote that. */
export interface TranslatedLine {
  /** Where it stands among the page's blocks in reading order, from 1. */
  place: number;
  ja: string;
  en: string;
}

/**
 * A line of a finalized page, kept when its blocks go (`pages.transcript_json`): what a block it was taken to say
 * something with said, and the English it ended up with — empty when it had none that counts. Enough for the pages
 * after it to read it as they would read its blocks.
 */
export interface TranscriptLine {
  /** Where it stood among the page's blocks in reading order, from 1, as a {@link TranslatedLine}'s place. */
  place: number;
  ja: string;
  en: string;
}

/** What has been translated already, for an engine that goes on from it rather than starting over with every page. */
export interface TranslatedStory {
  /** The place of each text being translated, in the order they were given, counted as a {@link TranslatedLine}'s is. */
  places: number[];
  /** The page's other lines that are translated already and stay as they are. */
  settled: TranslatedLine[];
  /** The translated lines of the pages before this one, first page first. Read only when an engine asks. */
  earlier: () => Promise<TranslatedLine[][]>;
  /** What the people translating the page's series wrote down for it; null for a page with no series. Read only when an engine asks. */
  notes: () => Promise<SeriesNotes | null>;
}

/** What the page says around the texts being translated. */
export interface TranslationContext {
  /** Everything the page says, in reading order, the texts being translated included. */
  page: string[];
  /** The last lines of the page before it, in reading order; empty when there is none, or nobody has read it. */
  previous: string[];
  /**
   * Where in `page` each of the texts being translated stands, in the order they were given. Their own words can't
   * say: a page has more than one はい on it. A text that is not among the lines stands where it would have been, which
   * is the index of the line after it.
   */
  at: number[];
  story?: TranslatedStory;
  /**
   * What the dictionary says about the slang, vulgar and sexual words of the texts being translated. Put in by the
   * translator for the language model, the one engine told it (services/translator.ts), not by the page.
   */
  dictionary?: DictionaryNote[];
  /** The server glossary's entries for words of the texts being translated; put in by the translator, like `dictionary`. */
  glossary?: GlossaryEntry[];
  /**
   * The glossary's entries for words the texts may have in another spelling or form (services/glossary-related.ts):
   * told as maybes. Put in by the translator, like `dictionary`.
   */
  related?: GlossaryEntry[];
}

/**
 * The blocks the page is taken to say something with, in reading order.
 *
 * A block left out of cleaning is a page number, a speck or something somebody decided against, so it says nothing
 * here either. Sorted rather than taken as stored, because a region drawn in the Studio is numbered after the
 * detector's whatever its place on the page.
 */
const inOrder = (blocks: readonly PageBlock[]): PageBlock[] => blocks.filter((b) => b.kind === "text" && b.include).sort(readingOrder);

/** What ordered blocks say, a line each; `……` tells a translator nothing, and is no line. */
const spokenLines = (ordered: readonly PageBlock[]): string[] =>
  ordered.filter((b) => !readsAsNothing(b.source_text)).map((b) => (b.source_text ?? "").trim());

/**
 * The English of a block as words, for a translator or a transcript: without the lettering's markup, which would be
 * read as part of the line (and copied into the next one).
 */
const englishOf = (b: PageBlock): string | undefined => stripRichText(b.translated_text)?.trim();

/**
 * The lines of ordered blocks that are translated, as they stand now. One whose source text changed since isn't: its
 * English is of something the page no longer says.
 */
const translatedLines = (ordered: readonly PageBlock[]): TranslatedLine[] =>
  ordered.flatMap((b, i) => {
    const ja = b.source_text?.trim();
    const en = englishOf(b);
    return ja && en && !b.needs_translate ? [{ place: i + 1, ja, en }] : [];
  });

/** What a page's translated lines are, for the pages after it. */
export const pageLines = (blocks: readonly PageBlock[]): TranslatedLine[] => translatedLines(inOrder(blocks));

/** What a page says, a line each in reading order, for the page after it. */
export const pageSpokenLines = (blocks: readonly PageBlock[]): string[] => spokenLines(inOrder(blocks));

/**
 * What to keep of a page that is being finalized: every block it is taken to say something with, in reading order,
 * with the English that counts as its translation (as {@link pageLines} decides). Read back by {@link transcriptLines}
 * and {@link transcriptSpokenLines}, which give what {@link pageLines} and {@link pageSpokenLines} gave of the blocks.
 */
export const transcriptOf = (blocks: readonly PageBlock[]): TranscriptLine[] =>
  inOrder(blocks).flatMap((b, i) => {
    const ja = b.source_text?.trim();
    return ja ? [{ place: i + 1, ja, en: (!b.needs_translate && englishOf(b)) || "" }] : [];
  });

/** A finalized page's translated lines, for the pages after it. */
export const transcriptLines = (transcript: readonly TranscriptLine[]): TranslatedLine[] => transcript.filter((line) => line.en);

/** What a finalized page says, a line each in reading order, for the page after it. */
export const transcriptSpokenLines = (transcript: readonly TranscriptLine[]): string[] =>
  transcript.filter((line) => !readsAsNothing(line.ja)).map((line) => line.ja);

/** What the page before says, what the pages before have been translated as, and what is written down about the series. */
export interface PageSurroundings {
  /** The lines of the page read just before, in reading order. */
  previous?: readonly string[];
  earlier?: () => Promise<TranslatedLine[][]>;
  notes?: () => Promise<SeriesNotes | null>;
}

/**
 * The context of a page's requests: always the whole page, and for each batch of its blocks, where they stand in it.
 *
 * `later` are the blocks the same run has yet to translate: the English they have now is on its way out, so it settles
 * nothing. Blocks are read when a batch is asked about, which is how the second batch finds what the first one wrote.
 */
export function pageContext(
  blocks: readonly PageBlock[],
  { previous: before = [], earlier = async () => [], notes = async () => null }: PageSurroundings = {},
): (batch: readonly PageBlock[], later?: readonly PageBlock[]) => TranslationContext {
  const ordered = inOrder(blocks);
  const page = spokenLines(ordered);
  const previous = before.slice(-PREVIOUS_LINES);
  const positions = new Map<number, number>();
  let line = 0;
  for (const b of ordered) {
    positions.set(b.id, line);
    if (!readsAsNothing(b.source_text)) line++;
  }
  const places = new Map(ordered.map((b, i) => [b.id, i + 1]));
  return (batch, later = []) => {
    const work = new Set([...batch, ...later].map((b) => b.id));
    return {
      page,
      previous,
      at: batch.map((b) => positions.get(b.id) ?? 0),
      story: {
        places: batch.map((b) => places.get(b.id) ?? ordered.length + 1),
        settled: translatedLines(ordered.map((b) => (work.has(b.id) ? { ...b, translated_text: null } : b))),
        earlier,
        notes,
      },
    };
  };
}

/**
 * The context as one text of at most `limit` characters, a line each, for an engine that takes it that way.
 *
 * An ordinary page fits whole. A webtoon strip may not, and then it is the lines nearest any of the texts being
 * translated that are kept: cutting from either end would leave a bubble at the other with none of its neighbours.
 */
export function contextAround(context: TranslationContext, limit: number): string {
  const lines = [...context.previous, ...context.page];
  const positions = context.at.map((at) => context.previous.length + at);
  const distances = lines.map((_, i) => Math.min(...positions.map((at) => Math.abs(at - i))));

  // Outwards from each text at once. The sort is stable, so of two lines equally far away the earlier one goes first:
  // what was said before explains a line more often than what comes after
  const kept = new Set<number>();
  let length = 0;
  for (const i of lines.map((_, index) => index).sort((a, b) => distances[a]! - distances[b]!)) {
    length += lines[i]!.length + (kept.size > 0 ? 1 : 0);
    if (length > limit) break;
    kept.add(i);
  }
  return lines.filter((_, i) => kept.has(i)).join("\n");
}
