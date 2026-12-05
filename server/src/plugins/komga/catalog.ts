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
  /** 1-based place among the series' books, in reading order. */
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
 * The number each book sorts by. Mihon lists chapters by it and its tracker marks "read up to" by it, so it must rise
 * in reading order. The chapters' own numbers are used when every one is plain and they rise strictly in reading
 * order; otherwise (a "Special", a gap in numbering, chapters filed out of order) every book gets its place instead,
 * so the order Mihon shows is always the order the chapters are read in.
 */
export function numberSorts(numbers: readonly (string | null)[]): number[] {
  const parsed = numbers.map((number) => (number !== null && PLAIN_NUMBER.test(number) ? Number(number) : Number.NaN));
  const rising = parsed.every((value, i) => !Number.isNaN(value) && (i === 0 || value > parsed[i - 1]!));
  return rising ? parsed : numbers.map((_, i) => i + 1);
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

/** The books of one series, from its chapters in reading order and their pages. */
function booksOf(chapters: readonly Chapter[], pagesByChapter: Map<number, Page[]>): CatalogBook[] {
  const readable = chapters
    .map((chapter) => ({ chapter, pages: publishedPages(pagesByChapter.get(chapter.id) ?? []) }))
    .filter((entry) => entry.pages.length > 0);
  const sorts = numberSorts(readable.map((entry) => entry.chapter.number));
  return readable.map(({ chapter, pages }, i) => ({
    chapter,
    position: i + 1,
    numberSort: sorts[i]!,
    number: chapter.number?.trim() || String(i + 1),
    pages,
    sizeBytes: pages.reduce((sum, page) => sum + page.sizeBytes, 0),
    modified: Math.max(sqliteTime(chapter.updatedAt), ...pages.map((page) => page.modified)),
  }));
}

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
      entries = entry && !(hideAdult && entry.series.adult) ? [entry] : [];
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

  /** The series and book a chapter id names, loading only its series; null when this account has no such book. */
  static async findBook(principal: Principal, chapterId: number): Promise<{ series: CatalogSeries; book: CatalogBook } | null> {
    const chapter = await ChapterStore.findById(chapterId);
    if (!chapter) return null;
    const catalog = await KomgaCatalog.load(principal, chapter.seriesId);
    const series = catalog.series[0];
    const book = series?.books.find((candidate) => candidate.chapter.id === chapterId);
    return series && book ? { series, book } : null;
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
