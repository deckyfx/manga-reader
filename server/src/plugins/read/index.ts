/**
 * Reader API (`/read/api`): everything a reader needs, read-only. Creating and changing anything lives in
 * `/manage/api`, so the two areas stay apart (and can later be gated separately). The one exception is a reader's
 * own place in what they read, under `/read/api/progress` (see `progress.ts`), which needs an account.
 *
 * GET /read/api/series             the library, filtered by title, tags and status; sorted by title or recency
 * GET /read/api/series/tags        every tag in use, with how many series carry it
 * GET /read/api/series/:id         one series with its volumes, their chapters, and any unsorted chapters
 * GET /read/api/series/:id/cover   the series cover (pinned, else newest, else its first page)
 * GET /read/api/series/:id/covers  every cover of the series
 * GET /read/api/series/:id/covers/:coverId  one of them
 * GET /read/api/chapters/:id       one chapter with its pages, in reading order
 * GET /read/api/series/:id/reviews what readers made of it, with the average
 * GET /read/api/chapters/:id/reviews  the same for one chapter
 * GET /read/api/pages/:id/image    a page image: the published result, else the original; `?w=` for a WebP that wide,
 *                                  `?src=original` for the page as it was before it was translated
 * GET /read/api/chapters/:id/bubbles  each page's published bubbles: box, reading order, Japanese and English
 * GET /read/api/search             published dialogue containing some text, in either language
 */
import Elysia, { t } from "elysia";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ErrBody } from "@/lib/schemas";
import { authContext, AvatarSchema } from "@/plugins/auth/index";
import { avatarUrls } from "@/services/avatars";
import { coverFilePath } from "@/services/library-covers";
import { CoverStore } from "@/stores/cover-store";
import { ReviewStore } from "@/stores/review-store";
import { hasUnpublishedEdits, publishedFile } from "@/services/page-history";
import { ChapterStore, SeriesStore, SERIES_STATUSES, VolumeStore, type SeriesWithCounts } from "@/stores/library-store";
import { pageDir, PageStore } from "@/stores/page-store";
import type { Chapter, Page, ReviewTarget, Series, Volume } from "@/db/schema";
import { hasRole, type Principal } from "@/services/auth";
import { readerImage } from "@/services/reader-images";
import { isReaderSize, READER_SIZES } from "@/shared/reader-sizes";
import { PageBubbleStore, TRIGRAM_MIN, type BubbleHit } from "@/stores/bubble-store";
import type { PageBubble } from "@/db/schema";

export const READING_DIRECTIONS = ["rtl", "ltr"] as const;

export const IdParam = t.Integer({ minimum: 1 });
export const PageIdParam = t.String({ pattern: "^[A-Za-z0-9-]+$" });

export const RatingSchema = t.Object({
  /** Mean rating to one decimal place, or null when nobody has rated it. */
  average: t.Nullable(t.Number()),
  count: t.Integer(),
});

export const SeriesSchema = t.Object({
  id: t.Integer(),
  title: t.String(),
  synopsis: t.Nullable(t.String()),
  author: t.Nullable(t.String()),
  status: t.String(),
  reading_direction: t.UnionEnum([...READING_DIRECTIONS]),
  tags: t.Array(t.String()),
  chapters: t.Integer(),
  volumes: t.Integer(),
  /** True when a cover image can be fetched (uploaded, or a first page to fall back on). */
  has_cover: t.Boolean(),
  /** What readers made of it: the mean rating and how many gave one. */
  rating: RatingSchema,
  /** Adult work: shown only to accounts that asked for it. */
  adult: t.Boolean(),
  created_at: t.String(),
  updated_at: t.String(),
});

export const ReviewSchema = t.Object({
  id: t.Integer(),
  username: t.String(),
  display_name: t.Nullable(t.String()),
  /** The author's id, which the client's initials are coloured by. */
  user_id: t.Integer(),
  /** The author's picture, for a signed-in reader; a guest can't fetch pictures, so it is given initials (null). */
  avatar: AvatarSchema,
  rating: t.Integer(),
  body: t.Nullable(t.String()),
  /** Whether this is the reader's own, so the page can offer to change or remove it. */
  mine: t.Boolean(),
  created_at: t.String(),
  updated_at: t.String(),
});

/** Everything a page needs to show what people made of something: the average, and the reviews themselves. */
export const ReviewPage = t.Object({
  rating: RatingSchema,
  reviews: t.Array(ReviewSchema),
});

/** One piece of a series' cover art. */
export const CoverSchema = t.Object({
  id: t.Integer(),
  label: t.Nullable(t.String()),
  /** The one being shown right now: the pinned cover, or the newest when nothing is pinned. */
  current: t.Boolean(),
  /** Whether somebody chose this one, as opposed to it simply being the newest. */
  pinned: t.Boolean(),
  created_at: t.String(),
});

export const VolumeSchema = t.Object({
  id: t.Integer(),
  series_id: t.Integer(),
  title: t.String(),
  number: t.Nullable(t.String()),
  sort_order: t.Integer(),
  created_at: t.String(),
  updated_at: t.String(),
});

export const ChapterSchema = t.Object({
  id: t.Integer(),
  series_id: t.Integer(),
  volume_id: t.Nullable(t.Integer()),
  title: t.String(),
  number: t.Nullable(t.String()),
  sort_order: t.Integer(),
  pages: t.Integer(),
  created_at: t.String(),
  updated_at: t.String(),
});

export const ReadPageSchema = t.Object({
  id: t.String(),
  chapter_id: t.Nullable(t.Integer()),
  name: t.Nullable(t.String()),
  sort_order: t.Integer(),
  status: t.String(),
  width: t.Integer(),
  height: t.Integer(),
  /** A translated image is what the reader gets for this page, rather than the original. */
  has_result: t.Boolean(),
  /** The page has been published at least once: readers are served that snapshot. */
  published: t.Boolean(),
  /** result.png holds work newer than the last publish — the Studio has edits readers can't see yet. */
  has_edits: t.Boolean(),
  /** The untranslated page is still kept, so a reader can switch to it (`?src=original`). */
  has_original: t.Boolean(),
  revision: t.Integer(),
  updated_at: t.String(),
});

const VolumeWithChapters = t.Composite([VolumeSchema, t.Object({ chapters: t.Array(ChapterSchema) })]);

export const SeriesDetail = t.Object({
  series: SeriesSchema,
  volumes: t.Array(VolumeWithChapters),
  /** Chapters that aren't in a volume. */
  unsorted: t.Array(ChapterSchema),
});

export const ChapterDetail = t.Object({
  chapter: ChapterSchema,
  series: SeriesSchema,
  /** The series' chapters in order, so the reader can step into the next one. */
  siblings: t.Array(ChapterSchema),
  pages: t.Array(ReadPageSchema),
});

/** Where a page's original image is kept, while it is. */
const originalPath = (pageId: string): string => join(pageDir(pageId), "original.png");

/** What the reader is actually served for this page: a translation, or the original (or nothing at all). */
export const hasResult = (page: Page): boolean => {
  const file = pageImagePath(page.id);
  return file !== null && file !== originalPath(page.id);
};

/** One bubble as a reader gets it: the box in the page's own pixels, its place in reading order and both texts. */
export const BubbleSchema = t.Object({
  place: t.Integer(),
  x: t.Integer(),
  y: t.Integer(),
  w: t.Integer(),
  h: t.Integer(),
  ja: t.String(),
  en: t.Nullable(t.String()),
});

export const ChapterBubbles = t.Object({
  pages: t.Array(t.Object({
    page_id: t.String(),
    /** The publish these are of; 0 for a page nobody has published, which has none. */
    revision: t.Integer(),
    bubbles: t.Array(BubbleSchema),
  })),
});

const toBubble = (row: PageBubble) => ({
  place: row.place, x: row.x, y: row.y, w: row.w, h: row.h, ja: row.sourceText, en: row.translatedText,
});

/** How many hits a search returns at most. */
export const SEARCH_LIMIT = 50;

export const SearchResult = t.Object({
  hits: t.Array(t.Object({
    series_id: t.Integer(),
    series_title: t.String(),
    chapter_id: t.Integer(),
    chapter_title: t.String(),
    chapter_number: t.Nullable(t.String()),
    page_id: t.String(),
    /** The page's number in its chapter, from 1, as the reader's address has it. */
    page_number: t.Integer(),
    bubble: BubbleSchema,
  })),
  /** There were more than these; a narrower search finds the rest. */
  more: t.Boolean(),
  /** "index" for three characters or more, "scan" for a shorter search, which can't use the trigram index. */
  method: t.UnionEnum(["index", "scan"]),
});

/** Search hits with each page's number in its chapter, which the reader's address needs. */
async function withPageNumbers(hits: readonly BubbleHit[]) {
  const chapterIds = [...new Set(hits.map((hit) => hit.chapterId))];
  const numbers = new Map<string, number>();
  for (const chapterId of chapterIds) {
    (await PageStore.listByChapter(chapterId)).forEach((page, i) => numbers.set(page.id, i + 1));
  }
  return hits.map((hit) => ({
    series_id: hit.seriesId,
    series_title: hit.seriesTitle,
    chapter_id: hit.chapterId,
    chapter_title: hit.chapterTitle,
    chapter_number: hit.chapterNumber,
    page_id: hit.pageId,
    page_number: numbers.get(hit.pageId) ?? 1,
    bubble: toBubble(hit.bubble),
  }));
}

export const toPage = (page: Page) => ({
  id: page.id,
  chapter_id: page.chapterId,
  name: page.name,
  sort_order: page.sortOrder,
  status: page.status,
  width: page.width,
  height: page.height,
  has_result: hasResult(page),
  published: publishedFile(page.id) !== null,
  has_edits: hasUnpublishedEdits(page),
  has_original: existsSync(originalPath(page.id)),
  revision: page.revision,
  updated_at: page.updatedAt,
});

export const toVolume = (volume: Volume) => ({
  id: volume.id,
  series_id: volume.seriesId,
  title: volume.title,
  number: volume.number,
  sort_order: volume.sortOrder,
  created_at: volume.createdAt,
  updated_at: volume.updatedAt,
});

export const toChapter = (chapter: Chapter, pages: number) => ({
  id: chapter.id,
  series_id: chapter.seriesId,
  volume_id: chapter.volumeId,
  title: chapter.title,
  number: chapter.number,
  sort_order: chapter.sortOrder,
  pages,
  created_at: chapter.createdAt,
  updated_at: chapter.updatedAt,
});

/**
 * The file the cover route would serve: the series' cover art — the pinned one, else the newest — and failing that
 * the first page of its first chapter. A cover row whose file has gone falls through to the page, so a half-deleted
 * cover leaves a series looking bare rather than broken.
 */
export function coverFile(entry: SeriesWithCounts): string | null {
  const art = entry.coverArt ? coverFilePath(entry.coverArt) : null;
  if (art && existsSync(art)) return art;
  return entry.firstPageId ? pageImagePath(entry.firstPageId) : null;
}

export const toSeries = (entry: SeriesWithCounts) => ({
  id: entry.series.id,
  title: entry.series.title,
  synopsis: entry.series.synopsis,
  author: entry.series.author,
  status: entry.series.status,
  reading_direction: entry.series.readingDirection === "ltr" ? ("ltr" as const) : ("rtl" as const),
  tags: entry.tags,
  chapters: entry.chapters,
  volumes: entry.volumes,
  has_cover: coverFile(entry) !== null,
  rating: entry.rating,
  adult: entry.series.adult,
  created_at: entry.series.createdAt,
  updated_at: entry.series.updatedAt,
});

/**
 * Every cover of a series, newest first, as both areas return them. `current` is the one a reader is being shown,
 * which is the pinned cover when there is one and the newest otherwise — so the gallery and the cover route can
 * never disagree about which is on display.
 */
export async function coverList(seriesId: number) {
  const [entry, covers] = await Promise.all([SeriesStore.withCounts(seriesId), CoverStore.list(seriesId)]);
  return covers.map((cover) => ({
    id: cover.id,
    label: cover.label,
    current: cover.path === entry?.coverArt,
    pinned: entry?.series.coverId === cover.id,
    created_at: cover.createdAt,
  }));
}

/**
 * The reviews of one thing with their average, as both areas return them. `viewerId` marks the reader's own review,
 * so the page can offer to change or remove it without a second request.
 */
export async function reviewPage(target: ReviewTarget, targetId: number, viewerId?: number) {
  const [list, rating] = await Promise.all([
    ReviewStore.list(target, targetId),
    ReviewStore.summary(target, targetId),
  ]);
  return {
    rating,
    reviews: list.map(({ review, username, displayName, avatar }) => ({
      id: review.id,
      username,
      display_name: displayName,
      user_id: review.userId,
      avatar: viewerId === undefined ? null : avatarUrls(avatar),
      rating: review.rating,
      body: review.body,
      mine: review.userId === viewerId,
      created_at: review.createdAt,
      updated_at: review.updatedAt,
    })),
  };
}

/** One series with its tags, counts and cover state, as both areas return it. */
export async function seriesSummary(id: number): Promise<ReturnType<typeof toSeries> | null> {
  const entry = await SeriesStore.withCounts(id);
  return entry ? toSeries(entry) : null;
}

/** A series with its volumes, the chapters in each, and the chapters not in any volume. */
export async function seriesDetail(id: number) {
  const summary = await seriesSummary(id);
  if (!summary) return null;
  const [volumeRows, chapterRows] = await Promise.all([VolumeStore.listBySeries(id), ChapterStore.listBySeries(id)]);
  const counts = await PageStore.countsByChapter(chapterRows.map((chapter) => chapter.id));
  const chaptersOf = (volumeId: number | null) =>
    chapterRows.filter((chapter) => chapter.volumeId === volumeId).map((chapter) => toChapter(chapter, counts.get(chapter.id) ?? 0));
  return {
    series: summary,
    volumes: volumeRows.map((volume) => ({ ...toVolume(volume), chapters: chaptersOf(volume.id) })),
    unsorted: chaptersOf(null),
  };
}

/** One chapter with its pages and the series' chapter list (for next / previous chapter). */
export async function chapterDetail(id: number) {
  const chapter = await ChapterStore.findById(id);
  if (!chapter) return null;
  const summary = await seriesSummary(chapter.seriesId);
  if (!summary) return null;
  const [pages, siblings] = await Promise.all([PageStore.listByChapter(id), ChapterStore.listBySeries(chapter.seriesId)]);
  const counts = await PageStore.countsByChapter(siblings.map((sibling) => sibling.id));
  return {
    chapter: toChapter(chapter, pages.length),
    series: summary,
    siblings: siblings.map((sibling) => toChapter(sibling, counts.get(sibling.id) ?? 0)),
    pages: pages.map(toPage),
  };
}

/**
 * The image a reader gets: the newest published snapshot, else the original it was imported from. A burnt
 * `result.png` is deliberately not offered — work reaches readers by being published and no other way, so editing a
 * page in the Studio changes nothing for them until somebody publishes it.
 *
 * Pages burnt before publishing existed were once served from their burn here. `services/publish-backfill.ts`
 * publishes those once, at boot and from the admin area, so this no longer has to guess.
 */
export function pageImagePath(pageId: string): string | null {
  const published = publishedFile(pageId);
  if (published) return published;
  const original = originalPath(pageId);
  return existsSync(original) ? original : null;
}

/**
 * Whether this caller sees adult series. Only a signed-in account that has asked for them: a guest never does, and
 * neither does somebody who simply hasn't turned it on.
 */
export const seesAdult = (principal: Principal | null | undefined, library = false): boolean =>
  principal?.user.showAdult === true || (library && principal != null && hasRole(principal.user, "contributor"));

/**
 * `?library=true`: the caller is working on the library (Manage, the Studio's File dialog), not reading it. A
 * contributor then sees adult series whatever their own reading preference — they file into them and edit them, and a
 * series they just made adult must not vanish from under them. A reader asking the same gets nothing extra.
 */
const LibraryQuery = t.Object({
  library: t.Optional(t.String()),
  /** Cache-buster the client adds to image addresses (a revision or a timestamp); not read. */
  v: t.Optional(t.String()),
});
const asLibrary = (query: { library?: string } | undefined): boolean => query?.library === "true";

/**
 * The series, unless it is adult and this caller doesn't see those — then nothing, and the route answers 404.
 *
 * 404 rather than 403 on purpose: 403 would confirm the series exists, which is the one thing hiding it is meant to
 * avoid. Somebody who can't see it should get the same answer as for a series that was never there.
 */
export async function visibleSeries(id: number, principal: Principal | null | undefined, library = false): Promise<Series | undefined> {
  const row = await SeriesStore.findById(id);
  if (!row) return undefined;
  return row.adult && !seesAdult(principal, library) ? undefined : row;
}

/** A chapter of a hidden series is hidden with it. */
export async function visibleChapter(id: number, principal: Principal | null | undefined, library = false): Promise<Chapter | undefined> {
  const chapter = await ChapterStore.findById(id);
  if (!chapter) return undefined;
  return (await visibleSeries(chapter.seriesId, principal, library)) ? chapter : undefined;
}

export const readPlugin = new Elysia({ prefix: "/read/api" })
  // Every caller here is signed in (the guard's table). `principal` marks a reader's own review, and decides whether
  // adult series exist as far as this caller is concerned
  .use(authContext)

  .get(
    "/series",
    async ({ query, principal }) => {
      const list = await SeriesStore.list({
        hideAdult: !seesAdult(principal, asLibrary(query)),
        search: query.q,
        withTags: query.tags?.split(",").filter(Boolean),
        withoutTags: query.exclude?.split(",").filter(Boolean),
        hasChapters: query.has_chapters === "true",
        status: SERIES_STATUSES.find((status) => status === query.status),
        sort: query.sort === "recent" ? "recent" : "title",
      });
      return list.map(toSeries);
    },
    {
      query: t.Object({
        q: t.Optional(t.String({ maxLength: 200 })),
        /** Comma-separated; a series must carry all of them. */
        tags: t.Optional(t.String({ maxLength: 500 })),
        /** Comma-separated; a series carrying any of them is left out. */
        exclude: t.Optional(t.String({ maxLength: 500 })),
        has_chapters: t.Optional(t.String()),
        status: t.Optional(t.String()),
        sort: t.Optional(t.String()),
        library: t.Optional(t.String()),
      }),
      response: { 200: t.Array(SeriesSchema) },
    },
  )

  .get("/series/tags", ({ principal }) => SeriesStore.allTags({ hideAdult: !seesAdult(principal) }), {
    response: { 200: t.Array(t.Object({ tag: t.String(), count: t.Integer() })) },
  })

  .get(
    "/series/:id",
    async ({ params, query, principal, status }) => {
      if (!(await visibleSeries(params.id, principal, asLibrary(query)))) return status(404, { error: "series not found" });
      return (await seriesDetail(params.id)) ?? status(404, { error: "series not found" });
    },
    { params: t.Object({ id: IdParam }), query: LibraryQuery, response: { 200: SeriesDetail, 404: ErrBody } },
  )

  .get(
    "/series/:id/cover",
    async ({ params, query, principal, status }) => {
      if (!(await visibleSeries(params.id, principal, asLibrary(query)))) return status(404, { error: "series not found" });
      const entry = await SeriesStore.withCounts(params.id);
      if (!entry) return status(404, { error: "series not found" });
      // The uploaded cover, else the first page of the first chapter
      const file = coverFile(entry);
      if (!file) return status(404, { error: "this series has no cover yet" });
      return new Response(Bun.file(file), { headers: { "content-type": "image/png", "cache-control": "no-cache" } });
    },
    { params: t.Object({ id: IdParam }), query: LibraryQuery },
  )

  .get(
    "/series/:id/covers",
    async ({ params, query, principal, status }) => {
      if (!(await visibleSeries(params.id, principal, asLibrary(query)))) return status(404, { error: "series not found" });
      return coverList(params.id);
    },
    { params: t.Object({ id: IdParam }), query: LibraryQuery, response: { 200: t.Array(CoverSchema), 404: ErrBody } },
  )

  .get(
    "/series/:id/covers/:coverId",
    async ({ params, query, principal, status }) => {
      if (!(await visibleSeries(params.id, principal, asLibrary(query)))) return status(404, { error: "no such cover" });
      const cover = await CoverStore.find(params.id, params.coverId);
      if (!cover) return status(404, { error: "no such cover" });
      const file = coverFilePath(cover.path);
      if (!existsSync(file)) return status(404, { error: "that cover's image is missing" });
      return new Response(Bun.file(file), { headers: { "content-type": "image/png", "cache-control": "no-cache" } });
    },
    { params: t.Object({ id: IdParam, coverId: IdParam }), query: LibraryQuery },
  )

  .get(
    "/series/:id/reviews",
    async ({ params, principal, status }) => {
      if (!(await visibleSeries(params.id, principal))) return status(404, { error: "series not found" });
      return reviewPage("series", params.id, principal?.user.id);
    },
    { params: t.Object({ id: IdParam }), response: { 200: ReviewPage, 404: ErrBody } },
  )

  .get(
    "/chapters/:id/reviews",
    async ({ params, principal, status }) => {
      if (!(await visibleChapter(params.id, principal))) return status(404, { error: "chapter not found" });
      return reviewPage("chapter", params.id, principal?.user.id);
    },
    { params: t.Object({ id: IdParam }), response: { 200: ReviewPage, 404: ErrBody } },
  )

  .get(
    "/chapters/:id",
    async ({ params, query, principal, status }) => {
      if (!(await visibleChapter(params.id, principal, asLibrary(query)))) return status(404, { error: "chapter not found" });
      return (await chapterDetail(params.id)) ?? status(404, { error: "chapter not found" });
    },
    { params: t.Object({ id: IdParam }), query: LibraryQuery, response: { 200: ChapterDetail, 404: ErrBody } },
  )

  .get(
    "/chapters/:id/bubbles",
    async ({ params, query, principal, status }) => {
      if (!(await visibleChapter(params.id, principal, asLibrary(query)))) return status(404, { error: "chapter not found" });
      const list = await PageStore.listByChapter(params.id);
      const bubbles = await PageBubbleStore.current(list);
      return {
        pages: list.map((page) => ({
          page_id: page.id,
          revision: page.revision,
          bubbles: (bubbles.get(page.id) ?? []).map(toBubble),
        })),
      };
    },
    { params: t.Object({ id: IdParam }), query: LibraryQuery, response: { 200: ChapterBubbles, 404: ErrBody } },
  )

  .get(
    "/search",
    async ({ query, principal, status }) => {
      const text = query.q.trim();
      if (text.length === 0) return status(422, { error: "say what to look for" });
      if (query.series_id !== undefined && !(await visibleSeries(query.series_id, principal))) {
        return status(404, { error: "series not found" });
      }
      const found = await PageBubbleStore.search(text, {
        hideAdult: !seesAdult(principal),
        seriesId: query.series_id,
        limit: SEARCH_LIMIT + 1,
      });
      return {
        hits: await withPageNumbers(found.slice(0, SEARCH_LIMIT)),
        more: found.length > SEARCH_LIMIT,
        method: [...text].length >= TRIGRAM_MIN ? ("index" as const) : ("scan" as const),
      };
    },
    {
      query: t.Object({
        q: t.String({ maxLength: 100 }),
        series_id: t.Optional(t.Integer({ minimum: 1 })),
      }),
      response: { 200: SearchResult, 404: ErrBody, 422: ErrBody },
    },
  )

  .get(
    "/pages/:id/image",
    async ({ params, query, principal, request, status }) => {
      const page = await PageStore.findById(params.id);
      if (!page) return status(404, { error: "page not found" });
      // A page of a hidden series is hidden with it. Without this the id — which the reader hands out freely — would
      // answer differently for a series somebody can't see, which is exactly what hiding it is meant to prevent
      if (page.chapterId !== null && !(await visibleChapter(page.chapterId, principal, asLibrary(query)))) {
        return status(404, { error: "page not found" });
      }
      // Sized images and originals are for reading, so only pages of a chapter have them; the Studio's drafts are seen
      // in the Studio
      const original = query.src === "original";
      if ((query.w !== undefined || original) && page.chapterId === null) return status(404, { error: "page not found" });
      const file = original ? (existsSync(originalPath(params.id)) ? originalPath(params.id) : null) : pageImagePath(params.id);
      if (!file) return status(404, { error: original ? "this page's original isn't kept" : "this page has no image yet" });
      if (query.w === undefined || !isReaderSize(query.w)) {
        return new Response(Bun.file(file), { headers: { "content-type": "image/png", "cache-control": "no-cache" } });
      }
      const image = await readerImage(params.id, file, query.w);
      // `private`: whether a page may be seen depends on who asks (adult series), so no shared cache may keep it.
      // `no-cache` with an ETag: a browser keeps the image and asks each time whether it still holds, which costs a
      // round trip and no bytes, and can't go wrong when the page is published again
      const headers = { etag: image.etag, "cache-control": "private, no-cache" };
      if (request.headers.get("if-none-match")?.split(",").some((tag) => tag.trim() === image.etag)) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(Bun.file(image.file), { headers: { ...headers, "content-type": image.type } });
    },
    {
      params: t.Object({ id: PageIdParam }),
      query: t.Composite([
        LibraryQuery,
        t.Object({
          /**
           * A WebP this wide (never wider than the page), or the page's own width; absent, the PNG as it is stored, as
           * it is too for a page past what WebP can hold (see `fitsWebp`, which the reader's srcset follows). A
           * pattern rather than an enum: Elysia fills an absent enum with its first value, which would turn every plain
           * request into a sized one.
           */
          w: t.Optional(t.String({ pattern: `^(${READER_SIZES.join("|")})$` })),
          /** `original`: the page before it was translated, for comparing; absent, what readers are served. */
          src: t.Optional(t.String({ pattern: "^original$" })),
        }),
      ]),
    },
  );
