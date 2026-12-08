import { and, asc, eq, inArray, notInArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, pageBubbles, pages, series, type PageBubble } from "@/db/schema";

/** One bubble as a publish records it: where it is, which block it came from, and what it says in both languages. */
export interface BubbleSnapshot {
  place: number;
  blockIdx: number;
  x: number;
  y: number;
  w: number;
  h: number;
  sourceText: string;
  translatedText: string | null;
}

/** A line of dialogue a search found, with where to read it. */
export interface BubbleHit {
  bubble: PageBubble;
  pageId: string;
  chapterId: number;
  chapterTitle: string;
  chapterNumber: string | null;
  seriesId: number;
  seriesTitle: string;
}

/**
 * The trigram index matches three characters or more; a shorter query (はい, 誰, ok) can't use it and is a plain
 * substring scan instead. Counted in characters as SQLite counts them, so one kanji is one.
 */
export const TRIGRAM_MIN = 3;

/** Escapes LIKE's wildcards, so a search for `100%` looks for the percent sign. */
const likePattern = (text: string): string => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** A query as one FTS5 phrase: quoted, with its own quotes doubled, so nothing in it is read as FTS syntax. */
const ftsPhrase = (text: string): string => `"${text.replace(/"/g, '""')}"`;

export class PageBubbleStore {
  /** A page's bubbles as of one publish, in reading order. */
  static async forRevision(pageId: string, revision: number): Promise<PageBubble[]> {
    return db.select().from(pageBubbles)
      .where(and(eq(pageBubbles.pageId, pageId), eq(pageBubbles.revision, revision)))
      .orderBy(asc(pageBubbles.place));
  }

  /** The current bubbles of several pages at once, each at the revision readers are served; by page id. */
  static async current(list: readonly { id: string; revision: number }[]): Promise<Map<string, PageBubble[]>> {
    const byPage = new Map<string, PageBubble[]>(list.map((page) => [page.id, []]));
    const published = list.filter((page) => page.revision > 0);
    if (published.length === 0) return byPage;
    const rows = await db.select().from(pageBubbles)
      .innerJoin(pages, and(eq(pages.id, pageBubbles.pageId), eq(pages.revision, pageBubbles.revision)))
      .where(inArray(pageBubbles.pageId, published.map((page) => page.id)))
      .orderBy(asc(pageBubbles.pageId), asc(pageBubbles.place));
    for (const row of rows) byPage.get(row.page_bubbles.pageId)?.push(row.page_bubbles);
    return byPage;
  }

  /** One bubble of the page's current publish, by its place; undefined when that publish has no such bubble. */
  static async currentAt(pageId: string, place: number): Promise<PageBubble | undefined> {
    const row = await db.select({ bubble: pageBubbles }).from(pageBubbles)
      .innerJoin(pages, and(eq(pages.id, pageBubbles.pageId), eq(pages.revision, pageBubbles.revision)))
      .where(and(eq(pageBubbles.pageId, pageId), eq(pageBubbles.place, place)))
      .get();
    return row?.bubble;
  }

  /**
   * Records the bubbles of a publish that has already happened (the backfill); a publish itself records them with its
   * revision, in `PageStore.bumpRevision`.
   */
  static record(pageId: string, revision: number, bubbles: readonly BubbleSnapshot[]): void {
    db.transaction((tx) => {
      tx.delete(pageBubbles).where(and(eq(pageBubbles.pageId, pageId), eq(pageBubbles.revision, revision))).run();
      for (const bubble of bubbles) tx.insert(pageBubbles).values({ ...bubble, pageId, revision }).run();
    });
  }

  /** Whether any publish of this page has bubbles recorded. */
  static async hasAny(pageId: string): Promise<boolean> {
    return (await db.select({ id: pageBubbles.id }).from(pageBubbles).where(eq(pageBubbles.pageId, pageId)).limit(1)).length > 0;
  }

  /**
   * Removes the bubbles of every revision but these: the ones whose images the history still keeps. Nothing when
   * `kept` is empty, which a page that has published can't have — that is a history that couldn't be read.
   */
  static async pruneExcept(pageId: string, kept: readonly number[]): Promise<void> {
    if (kept.length === 0) return;
    await db.delete(pageBubbles).where(and(eq(pageBubbles.pageId, pageId), notInArray(pageBubbles.revision, [...kept])));
  }

  /**
   * Published lines of dialogue containing `text`, in Japanese or English, in reading order across the library.
   *
   * Only the bubbles readers are served count: a page of a chapter, at its current revision. Three characters or
   * more go through the trigram index; fewer are a LIKE over the same rows, which is a scan, but of short text, and
   * the only way to find はい at all.
   *
   * @param options.hideAdult leave out adult series (the caller hasn't asked for them)
   * @param options.seriesId  only this series
   * @param options.limit     at most this many
   */
  static async search(text: string, options: { hideAdult: boolean; seriesId?: number; limit: number }): Promise<BubbleHit[]> {
    const query = text.trim();
    if (query.length === 0) return [];
    const matches: SQL = [...query].length >= TRIGRAM_MIN
      ? inArray(pageBubbles.id, sql`(SELECT rowid FROM page_bubbles_fts WHERE page_bubbles_fts MATCH ${ftsPhrase(query)})`)
      : or(
          sql`${pageBubbles.sourceText} LIKE ${likePattern(query)} ESCAPE '\\'`,
          sql`${pageBubbles.translatedText} LIKE ${likePattern(query)} ESCAPE '\\'`,
        )!;
    const conditions: SQL[] = [matches];
    if (options.hideAdult) conditions.push(eq(series.adult, false));
    if (options.seriesId !== undefined) conditions.push(eq(series.id, options.seriesId));
    const rows = await db
      .select({
        bubble: pageBubbles,
        pageId: pages.id,
        chapterId: chapters.id,
        chapterTitle: chapters.title,
        chapterNumber: chapters.number,
        seriesId: series.id,
        seriesTitle: series.title,
      })
      .from(pageBubbles)
      // The current publish of a page that is in a chapter: an older revision's text, or a draft's, is nobody's to read
      .innerJoin(pages, and(eq(pages.id, pageBubbles.pageId), eq(pages.revision, pageBubbles.revision)))
      .innerJoin(chapters, eq(chapters.id, pages.chapterId))
      .innerJoin(series, eq(series.id, chapters.seriesId))
      .where(and(...conditions))
      .orderBy(asc(series.title), asc(series.id), asc(chapters.sortOrder), asc(chapters.id), asc(pages.sortOrder), asc(pages.createdAt), asc(pages.id), asc(pageBubbles.place))
      .limit(options.limit);
    return rows;
  }
}
