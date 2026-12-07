/**
 * The library as the Komga API shows it: series that have something to read, their chapters as books, and each
 * book's published pages.
 *
 * Only published pages exist here. The web reader falls back to a page's original while it has never been published;
 * an app that downloads chapters for offline reading would keep that fallback long after the translation is
 * published, so it is given only what is finished. A chapter with no published page is not a book, and a series
 * with no book is left out. Adult series are left out for an account that hasn't asked for them, exactly as in the
 * reader.
 */
import { statSync } from "node:fs";
import type { Chapter, Page } from "@/db/schema";
import { publishedFile } from "@/services/page-history";
import type { Principal } from "@/services/auth";
import { coverFilePath } from "@/services/library-covers";
import { seesAdult } from "@/plugins/read/index";
import { ChapterStore, SeriesStore, type SeriesWithCounts } from "@/stores/library-store";
import { PageStore } from "@/stores/page-store";

/** One published page of a book. */
export interface BookPage {
  pageId: string;
  /** The published snapshot readers are served. */
  file: string;
  sizeBytes: number;
  /** When it was published (the snapshot's file time), in milliseconds. */
  modified: number;
  width: number;
  height: number;
}

/** A chapter with at least one published page. */
export interface CatalogBook {
  chapter: Chapter;
  /** 1-based place among all the series' chapters (readable or not), in reading order. */
  position: number;
  /** What Komga sorts books by and Mihon numbers chapters by; see {@link numberSorts}. */
  numberSort: number;
  /** The number as shown: the chapter's own, else its place. */
  number: string;
  pages: BookPage[];
  sizeBytes: number;
  /** The latest of the chapter's own change and its newest published page, in milliseconds. */
  modified: number;
}

/** A series with its books. */
export interface CatalogSeries {
  entry: SeriesWithCounts;
  books: CatalogBook[];
  /** The latest of the series' own change and its books', in milliseconds: what "latest updates" goes by. */
  modified: number;
}

/** A chapter number Komga would sort by: digits with an optional decimal part ("12", "12.5"). */
const PLAIN_NUMBER = /^\s*\d+(\.\d+)?\s*$/;

/**
 * The number each chapter of a series sorts by, from all of its chapters in reading order. Mihon lists chapters by it
 * and its tracker marks "read up to" by it, so it must rise in reading order, survive Mihon reading it as a 32-bit
 * float (`Float` in the extension's DTO), and not change when another chapter becomes readable — a number Mihon kept
 * from yesterday must still name the same chapter today.
 *
 * The chapters' own numbers are used when every chapter has a plain, finite one and they rise strictly in reading
 * order even as floats; otherwise (a "Special", a gap in numbering, chapters filed out of order, two that a float
 * can't tell apart) every chapter gets its place. Every chapter counts, published or not, so publishing one changes
 * no other's number. What still renumbers is an edit to the series' chapters themselves: one inserted or moved
 * before others, or a number changed so the series falls back to places.
 */
export function numberSorts(numbers: readonly (string | null)[]): number[] {
  const parsed = numbers.map((number) => (number !== null && PLAIN_NUMBER.test(number) ? Number(number) : Number.NaN));
  const rising = parsed.every((value, i) => Number.isFinite(value) && (i === 0 || Math.fround(value) > Math.fround(parsed[i - 1]!)));
  return rising ? parsed : numbers.map((_, i) => i + 1);
}

/** Where each chapter of a series stands: its place, the number it sorts by and the number shown, by chapter id. */
function numbering(chapters: readonly Chapter[]): Map<number, Pick<CatalogBook, "position" | "numberSort" | "number">> {
  const sorts = numberSorts(chapters.map((chapter) => chapter.number));
  return new Map(chapters.map((chapter, i) => [chapter.id, { position: i + 1, numberSort: sorts[i]!, number: chapter.number?.trim() || String(i + 1) }]));
}

/** SQLite's `datetime('now')` ("2026-12-06 10:20:30", UTC) in milliseconds. */
export function sqliteTime(value: string): number {
  const iso = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(" ", "T")}Z` : value;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? 0 : time;
}

/** The published pages of a chapter, in reading order. */
function publishedPages(pages: readonly Page[]): BookPage[] {
  const published: BookPage[] = [];
  for (const page of pages) {
    const file = publishedFile(page.id);
    if (!file) continue;
    try {
      const stats = statSync(file);
      published.push({ pageId: page.id, file, sizeBytes: stats.size, modified: stats.mtimeMs, width: page.width, height: page.height });
    } catch {
      // Removed between finding it and reading its size: a page that is gone, as far as this answer goes
    }
  }
  return published;
}

/** A chapter as a book, or null when it has no published page. */
function bookOf(chapter: Chapter, place: Pick<CatalogBook, "position" | "numberSort" | "number">, pages: readonly Page[]): CatalogBook | null {
  const published = publishedPages(pages);
  if (published.length === 0) return null;
  return {
    chapter,
    ...place,
    pages: published,
    sizeBytes: published.reduce((sum, page) => sum + page.sizeBytes, 0),
    modified: Math.max(sqliteTime(chapter.updatedAt), ...published.map((page) => page.modified)),
  };
}

/** The books of one series, from all its chapters in reading order and their pages. */
function booksOf(chapters: readonly Chapter[], pagesByChapter: Map<number, Page[]>): CatalogBook[] {
  const places = numbering(chapters);
  return chapters.flatMap((chapter) => bookOf(chapter, places.get(chapter.id)!, pagesByChapter.get(chapter.id) ?? []) ?? []);
}

/** Whether this account sees the series: adult ones only for an account that asked for them. */
const visibleTo = (principal: Principal, entry: SeriesWithCounts): boolean => !entry.series.adult || seesAdult(principal);

/** What one request sees of the library. Built per request: it is the account's view, and the files can change. */
export class KomgaCatalog {
  private constructor(readonly series: CatalogSeries[]) {}

  /**
   * The library as this account sees it, or just one series of it. A series the account can't see, or one with
   * nothing published, is simply not there.
   */
  static async load(principal: Principal, seriesId?: number): Promise<KomgaCatalog> {
    const hideAdult = !seesAdult(principal);
    let entries: SeriesWithCounts[];
    if (seriesId === undefined) {
      entries = await SeriesStore.list({ hideAdult });
    } else {
      const entry = await SeriesStore.withCounts(seriesId);
      entries = entry && visibleTo(principal, entry) ? [entry] : [];
    }

    const chapters = await ChapterStore.listBySeriesIds(entries.map((entry) => entry.series.id));
    const pages = await PageStore.listByChapters(chapters.map((chapter) => chapter.id));
    const pagesByChapter = new Map<number, Page[]>();
    for (const page of pages) {
      if (page.chapterId === null) continue;
      pagesByChapter.set(page.chapterId, [...(pagesByChapter.get(page.chapterId) ?? []), page]);
    }
    const chaptersBySeries = new Map<number, Chapter[]>();
    for (const chapter of chapters) chaptersBySeries.set(chapter.seriesId, [...(chaptersBySeries.get(chapter.seriesId) ?? []), chapter]);

    const series: CatalogSeries[] = [];
    for (const entry of entries) {
      const books = booksOf(chaptersBySeries.get(entry.series.id) ?? [], pagesByChapter);
      if (books.length === 0) continue;
      series.push({ entry, books, modified: Math.max(sqliteTime(entry.series.updatedAt), ...books.map((book) => book.modified)) });
    }
    return new KomgaCatalog(series);
  }

  /**
   * The book a chapter id names, with its series, or null when this account has no such book. Reads only that
   * chapter's pages: the series' other chapters are needed for the numbering, which takes no files.
   */
  static async findBook(principal: Principal, chapterId: number): Promise<{ entry: SeriesWithCounts; book: CatalogBook } | null> {
    const chapter = await ChapterStore.findById(chapterId);
    if (!chapter) return null;
    const entry = await SeriesStore.withCounts(chapter.seriesId);
    if (!entry || !visibleTo(principal, entry)) return null;
    const places = numbering(await ChapterStore.listBySeries(chapter.seriesId));
    const place = places.get(chapterId);
    const book = place ? bookOf(chapter, place, await PageStore.listByChapter(chapterId)) : null;
    return book ? { entry, book } : null;
  }

  /** Every book of every series, with its series. */
  books(): { series: CatalogSeries; book: CatalogBook }[] {
    return this.series.flatMap((series) => series.books.map((book) => ({ series, book })));
  }
}

/**
 * The image a series is shown by: its cover art (the pinned one, else the newest), else the first page of its first
 * book. Never an unpublished page, unlike the reader's cover, which may fall back to an original.
 */
export function seriesThumbnailFile(series: CatalogSeries): string {
  if (series.entry.coverArt) {
    const art = coverFilePath(series.entry.coverArt);
    try {
      if (statSync(art).isFile()) return art;
    } catch {
      // A cover row whose file has gone: fall through to the first page, as the reader does
    }
  }
  // A catalog series always has a book, and a book always has a page
  return series.books[0]!.pages[0]!.file;
}
