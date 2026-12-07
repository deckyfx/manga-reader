/**
 * A Komga-compatible API, so Mihon (Android) can read this library through its existing Komga extension and keep
 * chapters for offline reading. Only what the extension and Mihon's Komga tracker call is here, read-only apart from
 * the tracker's "read up to" (see progress.ts).
 *
 * GET  /api/v1/libraries                   the one library
 * POST /api/v1/series/list                 series matching a condition tree and a full-text term, sorted, paged
 * POST /api/v1/books/list                  the same for books (chapters)
 * GET  /api/v1/series/:id                  one series
 * GET  /api/v1/series/:id/books            its books, by number
 * GET  /api/v1/series/:id/thumbnail        its cover art, else its first page, small
 * GET  /api/v1/books/:id                   one book
 * GET  /api/v1/books/:id/pages             its pages
 * GET  /api/v1/books/:id/pages/:number     one page's image (1-based)
 * GET  /api/v1/books/:id/thumbnail         its first page, small
 * GET  /api/v1/readlists, /collections     always empty: the library has neither
 * GET  /api/v1/genres, /tags, /publishers, /authors   what the search filters offer
 * GET  /api/v2/series/:id/read-progress/tachiyomi    the tracker's view of an account's progress
 * PUT  /api/v2/series/:id/read-progress/tachiyomi    the tracker marking books read up to a number
 *
 * Series are series, books are chapters, pages are published pages (catalog.ts). Who may ask is decided in
 * plugins/auth/guard.ts, as everywhere: any account, by a session, an API key (`X-API-Key`, which the extension
 * sends when one is set) or its user name and password over HTTP Basic, which only these routes take. A good
 * password starts a session, as Komga's does, so the extension sends the cookie after its first request.
 */
import Elysia, { t } from "elysia";
import sharp from "@/lib/sharp";
import { ErrBody } from "@/lib/schemas";
import { authContext, signInWithBasic } from "@/plugins/auth/index";
import { IdParam } from "@/plugins/read/index";
import { AUTH_FAILED, type Principal } from "@/services/auth";
import { KomgaCatalog, seriesThumbnailFile, sqliteTime, type CatalogBook, type CatalogSeries } from "@/plugins/komga/catalog";
import {
  authorsOf,
  bookReadStatus,
  LIBRARY_ID,
  LIBRARY_NAME,
  PAGE_MEDIA_TYPE,
  pageOf,
  seriesReadStatus,
  toBookDto,
  toPageDto,
  toReadProgressV2,
  toSeriesDto,
  type AuthorDto,
  type PageWrapperDto,
} from "@/plugins/komga/dto";
import { readingProgress, type ReadState } from "@/plugins/komga/progress";
import { matches, matchesWords, parseSort, searchWords, SearchBody, shuffle, sortBy, type Facts } from "@/plugins/komga/search";

/** Komga's page size when none is asked for. */
const DEFAULT_PAGE_SIZE = 20;

/** Spring's paging parameters, as the extension and Komga's other clients send them. */
const Paging = {
  page: t.Optional(t.Numeric({ minimum: 0, multipleOf: 1 })),
  size: t.Optional(t.Numeric({ minimum: 1, maximum: 2000, multipleOf: 1 })),
  sort: t.Optional(t.String({ maxLength: 100 })),
  unpaged: t.Optional(t.String()),
};

/** The paging a request asked for. */
function paging(query: { page?: number; size?: number; unpaged?: string }): { page: number; size: number; unpaged: boolean } {
  return { page: query.page ?? 0, size: query.size ?? DEFAULT_PAGE_SIZE, unpaged: query.unpaged === "true" };
}

/** A page of results, with each one turned into its DTO only once it is on the page. */
function paged<T, D>(all: readonly T[], query: { page?: number; size?: number; unpaged?: string }, toDto: (item: T) => D): PageWrapperDto<D> {
  const { page, size, unpaged } = paging(query);
  const result = pageOf(all, page, size, unpaged);
  return { ...result, content: result.content.map(toDto) };
}

const emptyPage = <T>(query: { page?: number; size?: number; unpaged?: string }): PageWrapperDto<T> => paged<T, T>([], query, (item) => item);

/** This account's state in every book of these series. */
function statesOf(account: Principal, series: readonly CatalogSeries[]): Promise<Map<number, ReadState>> {
  return readingProgress.states(account.user.id, series.flatMap((entry) => entry.books.map((book) => book.chapter.id)));
}

const seriesFacts = (series: CatalogSeries, states: Map<number, ReadState>): Facts => ({
  libraryId: LIBRARY_ID,
  readStatus: seriesReadStatus(series, states),
  seriesStatus: toSeriesDto(series, states).metadata.status,
  genres: [],
  tags: series.entry.tags,
  publisher: "",
  authors: authorsOf(series.entry),
});

/**
 * A book has its own read state; the rest it takes from its series, as `toBookDto` shows it. The series' part is
 * worked out once per series and request (`cache`): it counts every book of the series, and would otherwise be
 * counted again for each of them.
 */
function bookFacts(series: CatalogSeries, book: CatalogBook, states: Map<number, ReadState>, cache: Map<CatalogSeries, Facts>): Facts {
  let shared = cache.get(series);
  if (!shared) {
    shared = seriesFacts(series, states);
    cache.set(series, shared);
  }
  return { ...shared, readStatus: bookReadStatus(book, states) };
}

/** Series in the order asked for; by title when the order is one this library can't give. */
function sortSeries(list: CatalogSeries[], sortParam: string | undefined): CatalogSeries[] {
  const sort = parseSort(sortParam);
  const descending = sort?.descending ?? false;
  switch (sort?.field) {
    case "random":
      return shuffle(list);
    case "createdDate":
      return sortBy(list, (entry) => sqliteTime(entry.entry.series.createdAt), descending);
    case "lastModifiedDate":
      return sortBy(list, (entry) => entry.modified, descending);
    default:
      // metadata.titleSort, name, relevance (the search here is a match, not a ranking) and anything unknown
      return sortBy(list, (entry) => entry.entry.series.title, descending);
  }
}

type BookEntry = { series: CatalogSeries; book: CatalogBook };

function sortBooks(list: BookEntry[], sortParam: string | undefined): BookEntry[] {
  const sort = parseSort(sortParam);
  const descending = sort?.descending ?? false;
  switch (sort?.field) {
    case "createdDate":
      return sortBy(list, (entry) => sqliteTime(entry.book.chapter.createdAt), descending);
    case "lastModifiedDate":
      return sortBy(list, (entry) => entry.book.modified, descending);
    case "metadata.title":
    case "relevance":
      return sortBy(list, (entry) => entry.book.chapter.title, descending);
    default:
      // Series by title, each one's books in reading order
      return sortBy(sortBy(list, (entry) => entry.book.position, false), (entry) => entry.series.entry.series.title, descending);
  }
}

/** An image resized for a library grid, as Komga's thumbnails are. */
async function thumbnail(file: string): Promise<Response> {
  const bytes = await sharp(file).resize({ width: 300, withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  return new Response(new Uint8Array(bytes), { headers: { "content-type": "image/jpeg", "cache-control": "no-cache" } });
}

const Id = t.Object({ id: IdParam });

export const komgaPlugin = new Elysia({ name: "komga" })
  .use(authContext)
  // HTTP Basic, on these routes only. Runs before the guard's check (a derive is part of the transform, which comes
  // before any handler hook), so a good password is an account by the time the guard asks
  .derive({ as: "local" }, async ({ principal, headers, request, server, cookie }) => {
    if (principal || headers["x-api-key"]) return {};
    const signedIn = await signInWithBasic(headers.authorization, request, server, cookie);
    return signedIn ? { principal: signedIn } : {};
  })
  // The guard has already refused anyone else; this gives the handlers the account as a type, not a maybe
  .resolve({ as: "local" }, ({ principal, status }) => (principal ? { account: principal } : status(401, { error: AUTH_FAILED })))

  .get("/api/v1/libraries", () => [{ id: LIBRARY_ID, name: LIBRARY_NAME, root: "", unavailable: false }])

  .post(
    "/api/v1/series/list",
    async ({ account, body, query }) => {
      const catalog = await KomgaCatalog.load(account);
      const states = await statesOf(account, catalog.series);
      const words = searchWords(body.fullTextSearch);
      const found = catalog.series.filter((series) =>
        (!body.condition || matches(body.condition, seriesFacts(series, states))) &&
        matchesWords([series.entry.series.title, series.entry.series.author ?? "", ...series.entry.tags].join(" "), words),
      );
      return paged(sortSeries(found, query.sort), query, (series) => toSeriesDto(series, states));
    },
    { body: SearchBody, query: t.Object(Paging) },
  )

  .post(
    "/api/v1/books/list",
    async ({ account, body, query }) => {
      const catalog = await KomgaCatalog.load(account);
      const states = await statesOf(account, catalog.series);
      const words = searchWords(body.fullTextSearch);
      const facts = new Map<CatalogSeries, Facts>();
      const found = catalog.books().filter(({ series, book }) =>
        (!body.condition || matches(body.condition, bookFacts(series, book, states, facts))) &&
        matchesWords(`${book.chapter.title} ${series.entry.series.title}`, words),
      );
      return paged(sortBooks(found, query.sort), query, ({ series, book }) => toBookDto(series.entry, book));
    },
    { body: SearchBody, query: t.Object(Paging) },
  )

  // The library has no read lists or collections; an empty page is what Komga answers when there are none
  .get("/api/v1/readlists", ({ query }) => emptyPage(query), {
    query: t.Object({ ...Paging, search: t.Optional(t.String()), library_id: t.Optional(t.String()) }),
  })
  .get("/api/v1/collections", ({ query }) => emptyPage(query), {
    query: t.Object({ ...Paging, search: t.Optional(t.String()), library_id: t.Optional(t.String()) }),
  })

  // What the search filters offer: only what a book this account can read carries, so no choice finds nothing
  .get("/api/v1/genres", () => [] as string[])
  .get("/api/v1/publishers", () => [] as string[])
  .get("/api/v1/tags", async ({ account }) => {
    const catalog = await KomgaCatalog.load(account);
    return [...new Set(catalog.series.flatMap((series) => series.entry.tags))].sort();
  })
  .get("/api/v1/authors", async ({ account }) => {
    const catalog = await KomgaCatalog.load(account);
    const byName = new Map<string, AuthorDto>();
    for (const author of catalog.series.flatMap((series) => authorsOf(series.entry))) byName.set(`${author.role}|${author.name}`, author);
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  })

  .get(
    "/api/v1/series/:id",
    async ({ account, params, status }) => {
      const [series] = (await KomgaCatalog.load(account, params.id)).series;
      if (!series) return status(404, { error: "series not found" });
      return toSeriesDto(series, await statesOf(account, [series]));
    },
    { params: Id },
  )

  .get(
    "/api/v1/series/:id/books",
    async ({ account, params, query, status }) => {
      const [series] = (await KomgaCatalog.load(account, params.id)).series;
      if (!series) return status(404, { error: "series not found" });
      // Every book here is ready and none is deleted: asking for any other kind finds none
      const none = (query.media_status !== undefined && query.media_status !== "READY") || query.deleted === "true";
      const books = none ? [] : [...series.books];
      // Komga lists a series' books by number; the extension sorts them itself anyway
      if (parseSort(query.sort)?.descending) books.reverse();
      return paged(books, query, (book) => toBookDto(series.entry, book));
    },
    {
      params: Id,
      query: t.Object({ ...Paging, media_status: t.Optional(t.String()), deleted: t.Optional(t.String()) }),
    },
  )

  .get(
    "/api/v1/series/:id/thumbnail",
    async ({ account, params, status }) => {
      const [series] = (await KomgaCatalog.load(account, params.id)).series;
      if (!series) return status(404, { error: "series not found" });
      return thumbnail(seriesThumbnailFile(series));
    },
    { params: Id },
  )

  .get(
    "/api/v1/books/:id",
    async ({ account, params, status }) => {
      const found = await KomgaCatalog.findBook(account, params.id);
      if (!found) return status(404, { error: "book not found" });
      return toBookDto(found.entry, found.book);
    },
    // The extension asks for a book standing in for a series with the series' book-list parameters; they change nothing
    { params: Id, query: t.Object({ unpaged: t.Optional(t.String()), media_status: t.Optional(t.String()), deleted: t.Optional(t.String()) }) },
  )

  .get(
    "/api/v1/books/:id/pages",
    async ({ account, params, status }) => {
      const found = await KomgaCatalog.findBook(account, params.id);
      if (!found) return status(404, { error: "book not found" });
      const { pages } = found.book;
      return pages.map((page, i) => toPageDto(page, i, pages.length));
    },
    { params: Id },
  )

  .get(
    "/api/v1/books/:id/pages/:number",
    async ({ account, params, status }) => {
      const found = await KomgaCatalog.findBook(account, params.id);
      if (!found) return status(404, { error: "book not found" });
      const page = found.book.pages[params.number - 1];
      if (!page) return status(404, { error: "page not found" });
      return new Response(Bun.file(page.file), { headers: { "content-type": PAGE_MEDIA_TYPE, "cache-control": "no-cache" } });
    },
    {
      params: t.Object({ id: IdParam, number: t.Integer({ minimum: 1 }) }),
      // `convert=png` is asked for pages in formats a phone can't show; these are PNG already
      query: t.Object({ convert: t.Optional(t.String()), zero_based: t.Optional(t.String()) }),
    },
  )

  .get(
    "/api/v1/books/:id/thumbnail",
    async ({ account, params, status }) => {
      const found = await KomgaCatalog.findBook(account, params.id);
      if (!found) return status(404, { error: "book not found" });
      return thumbnail(found.book.pages[0]!.file);
    },
    { params: Id },
  )

  .get(
    "/api/v2/series/:id/read-progress/tachiyomi",
    async ({ account, params, status }) => {
      const [series] = (await KomgaCatalog.load(account, params.id)).series;
      if (!series) return status(404, { error: "series not found" });
      return toReadProgressV2(series, await statesOf(account, [series]));
    },
    { params: Id },
  )

  .put(
    "/api/v2/series/:id/read-progress/tachiyomi",
    async ({ account, params, body, status }) => {
      const [series] = (await KomgaCatalog.load(account, params.id)).series;
      if (!series) return status(404, { error: "series not found" });
      // As Komga does: every book numbered up to the one given is read, and nothing read is made unread. Mihon held
      // the number as a 32-bit float (1.3 comes back as 1.2999999523162842), so both sides are compared as one;
      // numberSorts keeps the numbers distinct and rising at that precision
      const states = await statesOf(account, [series]);
      const upTo = Math.fround(body.lastBookNumberSortRead);
      const books = series.books
        .filter((book) => Math.fround(book.numberSort) <= upTo && states.get(book.chapter.id) !== "read")
        .map((book) => book.chapter.id);
      if (books.length > 0) await readingProgress.markRead(account.user.id, books);
      return status(204, undefined);
    },
    { params: Id, body: t.Object({ lastBookNumberSortRead: t.Number() }), response: { 204: t.Undefined(), 404: ErrBody } },
  );
