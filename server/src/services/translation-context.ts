/**
 * What a page says around the text being translated.
 *
 * A bubble on its own is often not enough to translate: Japanese leaves the subject out, so who "he" is — or that it
 * is "she", or "I" — was said two bubbles ago, and a line that is all kanji gives away little of what it is about.
 * The page knows, so the pipeline hands it along with every request.
 *
 * It is gathered here, once, and not by an engine: the context is the page's own text, as plain lines in reading
 * order, and what becomes of it is the engine's business. DeepL takes it as one string (see {@link contextAround}),
 * Sugoi and the built-in model have nowhere to put it and ignore it.
 */
import { readingOrder } from "@/lib/mask";
import { readsAsNothing } from "@/services/block-filter";
import type { PageBlock } from "@/services/page-pipeline";

/** The language pages are written in: the server's text readers are both Japanese ones. */
export const PAGE_LANGUAGE = "ja";

/** How much of the page before comes along: enough to carry a conversation over the turn, not to retell the page. */
const PREVIOUS_LINES = 5;

/** The source text around what is being translated, never the translations of it. */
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

/** The context of a page's requests: always the whole page, and for each batch of its blocks, where they stand in it. */
export function pageContext(blocks: readonly PageBlock[], previousBlocks: readonly PageBlock[] = []): (batch: readonly PageBlock[]) => TranslationContext {
  const ordered = inOrder(blocks);
  const page = spokenLines(ordered);
  const previous = spokenLines(inOrder(previousBlocks)).slice(-PREVIOUS_LINES);
  const positions = new Map<number, number>();
  let line = 0;
  for (const b of ordered) {
    positions.set(b.id, line);
    if (!readsAsNothing(b.source_text)) line++;
  }
  return (batch) => ({ page, previous, at: batch.map((b) => positions.get(b.id) ?? 0) });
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
