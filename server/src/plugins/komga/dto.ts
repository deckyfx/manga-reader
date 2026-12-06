/**
 * Komga's JSON, as Mihon reads it.
 *
 * The fields are the ones the Komga extension (keiyoushi/extensions-source, src/all/komga, Dto.kt) and Mihon's Komga
 * tracker (mihonapp/mihon, data/track/komga) parse, with the types they parse them as. Both decode with kotlinx
 * serialization, where a field that isn't nullable and has no default must be present — so every one of those is
 * always written, and nullable ones are written as null rather than left out. A few of Komga's other fields that cost
 * nothing (`deleted`, `oneshot`, `readProgress`) are included so the answer reads as Komga's to anything else.
 */
import { sqliteTime, type BookPage, type CatalogBook, type CatalogSeries } from "@/plugins/komga/catalog";
import type { ReadState } from "@/plugins/komga/progress";
import type { SeriesWithCounts } from "@/stores/library-store";

/** The one library: this server has a single library, not one per workspace (workspaces are where work happens). */
export const LIBRARY_ID = "library";
export const LIBRARY_NAME = "Library";

/** Komga's read states. */
export type KomgaReadStatus = "UNREAD" | "IN_PROGRESS" | "READ";

export interface AuthorDto {
  name: string;
  role: string;
}

export interface LibraryDto {
  id: string;
  name: string;
  root: string;
  unavailable: boolean;
}

/** Spring's page of results, which Komga's lists answer with. */
export interface PageWrapperDto<T> {
  content: T[];
  empty: boolean;
  first: boolean;
  last: boolean;
  number: number;
  numberOfElements: number;
  size: number;
  totalElements: number;
  totalPages: number;
}

export interface SeriesMetadataDto {
  status: "ONGOING" | "ENDED" | "HIATUS" | "ABANDONED";
  statusLock: boolean;
  created: string;
  lastModified: string;
  title: string;
  titleLock: boolean;
  titleSort: string;
  titleSortLock: boolean;
  summary: string;
  summaryLock: boolean;
  readingDirection: "LEFT_TO_RIGHT" | "RIGHT_TO_LEFT";
  readingDirectionLock: boolean;
  publisher: string;
  publisherLock: boolean;
  ageRating: number | null;
  ageRatingLock: boolean;
  language: string;
  languageLock: boolean;
  genres: string[];
  genresLock: boolean;
  tags: string[];
  tagsLock: boolean;
  totalBookCount: number | null;
  totalBookCountLock: boolean;
}

export interface BookMetadataAggregationDto {
  authors: AuthorDto[];
  tags: string[];
  releaseDate: string | null;
  summary: string;
  summaryNumber: string;
  created: string;
  lastModified: string;
}

export interface SeriesDto {
  id: string;
  libraryId: string;
  name: string;
  url: string;
  created: string;
  lastModified: string;
  fileLastModified: string;
  booksCount: number;
  booksReadCount: number;
  booksUnreadCount: number;
  booksInProgressCount: number;
  metadata: SeriesMetadataDto;
  booksMetadata: BookMetadataAggregationDto;
  deleted: boolean;
  oneshot: boolean;
}

export interface MediaDto {
  status: "READY";
  mediaType: string;
  pagesCount: number;
  comment: string;
  mediaProfile: "DIVINA";
  epubDivinaCompatible: boolean;
  epubIsKepub: boolean;
}

export interface BookMetadataDto {
  title: string;
  titleLock: boolean;
  summary: string;
  summaryLock: boolean;
  number: string;
  numberLock: boolean;
  numberSort: number;
  numberSortLock: boolean;
  releaseDate: string | null;
  releaseDateLock: boolean;
  authors: AuthorDto[];
  authorsLock: boolean;
  tags: string[];
  tagsLock: boolean;
  isbn: string;
  isbnLock: boolean;
  created: string;
  lastModified: string;
}

export interface BookDto {
  id: string;
  seriesId: string;
  seriesTitle: string;
  libraryId: string;
  name: string;
  url: string;
  number: number;
  created: string;
  lastModified: string;
  fileLastModified: string;
  sizeBytes: number;
  size: string;
  media: MediaDto;
  metadata: BookMetadataDto;
  readProgress: null;
  deleted: boolean;
  fileHash: string;
  oneshot: boolean;
}

export interface PageDto {
  number: number;
  fileName: string;
  mediaType: string;
  width: number;
  height: number;
  sizeBytes: number;
  size: string;
}

/** Mihon's tracker: how far an account is through a series, by book number. */
export interface ReadProgressV2Dto {
  booksCount: number;
  booksReadCount: number;
  booksUnreadCount: number;
  booksInProgressCount: number;
  lastReadContinuousNumberSort: number;
  maxNumberSort: number;
}

/** ISO 8601 with a zone, which is what the extension's date parser accepts. */
export const isoTime = (ms: number): string => new Date(ms).toISOString();

/** A size the way Komga writes one: "820 B", "1.4 KiB", "12.3 MiB". */
export function formatSize(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${units[unit]}`;
}

/** Komga's status for ours; Komga has no "completed", only "ended". */
const STATUS: Record<string, SeriesMetadataDto["status"]> = { ongoing: "ONGOING", completed: "ENDED", hiatus: "HIATUS" };

/** The series' author, as Komga's "writer" — the role the extension shows as the author. */
export const authorsOf = (entry: SeriesWithCounts): AuthorDto[] =>
  entry.series.author?.trim() ? [{ name: entry.series.author.trim(), role: "writer" }] : [];

/** A series' state from its books': read when all are, unread when none is started, in progress otherwise. */
export function seriesReadStatus(series: CatalogSeries, states: Map<number, ReadState>): KomgaReadStatus {
  const counts = readCounts(series, states);
  if (counts.read === series.books.length) return "READ";
  return counts.read === 0 && counts.inProgress === 0 ? "UNREAD" : "IN_PROGRESS";
}

/** One book's state. */
export function bookReadStatus(book: CatalogBook, states: Map<number, ReadState>): KomgaReadStatus {
  const state = states.get(book.chapter.id);
  return state === "read" ? "READ" : state === "in_progress" ? "IN_PROGRESS" : "UNREAD";
}

function readCounts(series: CatalogSeries, states: Map<number, ReadState>): { read: number; inProgress: number } {
  let read = 0;
  let inProgress = 0;
  for (const book of series.books) {
    const state = states.get(book.chapter.id);
    if (state === "read") read++;
    else if (state === "in_progress") inProgress++;
  }
  return { read, inProgress };
}

export function toSeriesDto(series: CatalogSeries, states: Map<number, ReadState>): SeriesDto {
  const row = series.entry.series;
  const created = isoTime(sqliteTime(row.createdAt));
  const modified = isoTime(series.modified);
  const counts = readCounts(series, states);
  return {
    id: String(row.id),
    libraryId: LIBRARY_ID,
    name: row.title,
    url: "",
    created,
    lastModified: modified,
    fileLastModified: modified,
    booksCount: series.books.length,
    booksReadCount: counts.read,
    booksUnreadCount: series.books.length - counts.read - counts.inProgress,
    booksInProgressCount: counts.inProgress,
    metadata: {
      status: STATUS[row.status] ?? "ONGOING",
      statusLock: false,
      created,
      lastModified: modified,
      title: row.title,
      titleLock: false,
      titleSort: row.title,
      titleSortLock: false,
      summary: row.synopsis ?? "",
      summaryLock: false,
      readingDirection: row.readingDirection === "ltr" ? "LEFT_TO_RIGHT" : "RIGHT_TO_LEFT",
      readingDirectionLock: false,
      publisher: "",
      publisherLock: false,
      // Komga's age rating is the nearest thing it has to "adult"
      ageRating: row.adult ? 18 : null,
      ageRatingLock: false,
      language: "",
      languageLock: false,
      genres: [],
      genresLock: false,
      tags: series.entry.tags,
      tagsLock: false,
      totalBookCount: null,
      totalBookCountLock: false,
    },
    booksMetadata: {
      authors: authorsOf(series.entry),
      tags: [],
      releaseDate: null,
      summary: "",
      summaryNumber: "",
      created,
      lastModified: modified,
    },
    deleted: false,
    oneshot: false,
  };
}

export function toBookDto(entry: SeriesWithCounts, book: CatalogBook): BookDto {
  const created = isoTime(sqliteTime(book.chapter.createdAt));
  const modified = isoTime(book.modified);
  return {
    id: String(book.chapter.id),
    seriesId: String(entry.series.id),
    seriesTitle: entry.series.title,
    libraryId: LIBRARY_ID,
    name: book.chapter.title,
    url: "",
    number: book.position,
    created,
    lastModified: modified,
    fileLastModified: modified,
    sizeBytes: book.sizeBytes,
    size: formatSize(book.sizeBytes),
    media: {
      status: "READY",
      // What Komga says of a CBZ: a book of images, which is what a chapter is
      mediaType: "application/zip",
      pagesCount: book.pages.length,
      comment: "",
      mediaProfile: "DIVINA",
      epubDivinaCompatible: false,
      epubIsKepub: false,
    },
    metadata: {
      title: book.chapter.title,
      titleLock: false,
      summary: "",
      summaryLock: false,
      number: book.number,
      numberLock: false,
      numberSort: book.numberSort,
      numberSortLock: false,
      releaseDate: null,
      releaseDateLock: false,
      authors: authorsOf(entry),
      authorsLock: false,
      tags: entry.tags,
      tagsLock: false,
      isbn: "",
      isbnLock: false,
      created,
      lastModified: modified,
    },
    readProgress: null,
    deleted: false,
    fileHash: "",
    oneshot: false,
  };
}

/** Published pages are PNG snapshots (services/page-history.ts). */
export const PAGE_MEDIA_TYPE = "image/png";

export function toPageDto(page: BookPage, index: number, total: number): PageDto {
  const width = String(total).length;
  return {
    number: index + 1,
    fileName: `${String(index + 1).padStart(width, "0")}.png`,
    mediaType: PAGE_MEDIA_TYPE,
    width: page.width,
    height: page.height,
    sizeBytes: page.sizeBytes,
    size: formatSize(page.sizeBytes),
  };
}

/**
 * Mihon's tracker view of a series: the counts, the highest book number, and the number of the last book read
 * without a gap from the first — which is what Komga answers, so reading chapter 5 alone doesn't claim 1–4.
 */
export function toReadProgressV2(series: CatalogSeries, states: Map<number, ReadState>): ReadProgressV2Dto {
  const counts = readCounts(series, states);
  let lastRead = 0;
  for (const book of series.books) {
    if (states.get(book.chapter.id) !== "read") break;
    lastRead = book.numberSort;
  }
  return {
    booksCount: series.books.length,
    booksReadCount: counts.read,
    booksUnreadCount: series.books.length - counts.read - counts.inProgress,
    booksInProgressCount: counts.inProgress,
    lastReadContinuousNumberSort: lastRead,
    maxNumberSort: Math.max(0, ...series.books.map((book) => book.numberSort)),
  };
}

/** One page of a list, as Spring pages it (0-based); `unpaged` returns everything as a single page. */
export function pageOf<T>(all: readonly T[], page: number, size: number, unpaged: boolean): PageWrapperDto<T> {
  if (unpaged) {
    return {
      content: [...all],
      empty: all.length === 0,
      first: true,
      last: true,
      number: 0,
      numberOfElements: all.length,
      size: all.length,
      totalElements: all.length,
      totalPages: all.length === 0 ? 0 : 1,
    };
  }
  const content = all.slice(page * size, page * size + size);
  const totalPages = Math.ceil(all.length / size);
  return {
    content,
    empty: content.length === 0,
    first: page === 0,
    last: page + 1 >= totalPages,
    number: page,
    numberOfElements: content.length,
    size,
    totalElements: all.length,
    totalPages,
  };
}
