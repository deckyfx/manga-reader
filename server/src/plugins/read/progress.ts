/**
 * Reading progress (`/read/api/progress`): where the signed-in account is in each chapter, what it has read through,
 * and when it read what. Everything here is the caller's own — no route takes a user id — and needs a signed-in
 * browser (see `plugins/auth/guard.ts`); a guest's progress stays in their browser.
 *
 * GET  /read/api/progress/continue             per series, the chapter read last, when it stopped short of the end
 * GET  /read/api/progress/history              when what was read, newest first
 * GET  /read/api/progress/series/:id           the account's progress in each chapter of one series
 * PUT  /read/api/progress/chapters/:id         { page, account_id?, tab?, seq? }: the reader is at this page now
 * PUT  /read/api/progress/chapters/:id/finished  { finished, account_id?, tab?, seq? }: mark read or unread by hand
 * POST /read/api/progress/merge                a browser's progress, carried into the account on sign-in
 *
 * Adult series are hidden here exactly as in the rest of the reader: a chapter of one this account doesn't see
 * answers 404, and is left out of every list.
 */
import Elysia, { t } from "elysia";
import { ErrBody } from "@/lib/schemas";
import { MAX_PAGE } from "@/shared/reading";
import { authContext } from "@/plugins/auth/index";
import { IdParam, seesAdult, visibleChapter, visibleSeries } from "@/plugins/read/index";
import { ChapterStore } from "@/stores/library-store";
import { PageStore } from "@/stores/page-store";
import { isoTime, LIST_LIMIT, ProgressStore } from "@/stores/progress-store";
import type { ReadingProgress } from "@/db/schema";

/** The 409 for a save made for another account than the session's. */
export const ACCOUNT_CHANGED = "this save was made for another account than the one signed in";

/** The most entries one merge carries; a browser holding more sends the newest. */
export const MERGE_LIMIT = 2000;

export const ChapterProgressSchema = t.Object({
  chapter_id: t.Integer(),
  /** 1-based page the latest reading got to. */
  page: t.Integer(),
  /** Read to the end at least once (or marked read). */
  finished: t.Boolean(),
  updated_at: t.String(),
});

const ProgressAnswer = t.Object({ progress: t.Nullable(ChapterProgressSchema) });

/** A save's answer: the progress as it stands (none if a late save finds the chapter marked unread), and whether this save's page was applied. */
const SaveAnswer = t.Object({ progress: t.Nullable(ChapterProgressSchema), applied: t.Boolean() });

const ChapterRef = t.Object({
  id: t.Integer(),
  title: t.String(),
  number: t.Nullable(t.String()),
  /** How many pages it has now. */
  pages: t.Integer(),
});

const SeriesRef = t.Object({
  id: t.Integer(),
  title: t.String(),
  /** For the cover address's cache-buster, as the library uses it. */
  updated_at: t.String(),
});

export const ContinueSchema = t.Object({
  series: SeriesRef,
  chapter: ChapterRef,
  progress: ChapterProgressSchema,
});

export const HistorySchema = t.Object({
  id: t.Integer(),
  series: t.Object({ id: t.Integer(), title: t.String() }),
  chapter: ChapterRef,
  page: t.Integer(),
  /** This sitting reached the last page. */
  finished: t.Boolean(),
  started_at: t.String(),
  read_at: t.String(),
});

export const toProgress = (row: ReadingProgress) => ({
  chapter_id: row.chapterId,
  page: row.page,
  finished: row.finished,
  updated_at: isoTime(row.updatedAt),
});

const pagesOf = async (chapterId: number): Promise<number> => (await PageStore.countsByChapter([chapterId])).get(chapterId) ?? 0;

export const progressPlugin = new Elysia({ prefix: "/read/api/progress" })
  .use(authContext)

  .get(
    "/continue",
    async ({ principal, status }) => {
      if (!principal) return status(401, { error: "sign in to keep your place" });
      const list = await ProgressStore.continueReading(principal.user.id, { showAdult: seesAdult(principal) });
      return list.map((entry) => ({
        series: { id: entry.series.id, title: entry.series.title, updated_at: entry.series.updatedAt },
        chapter: { id: entry.chapter.id, title: entry.chapter.title, number: entry.chapter.number, pages: entry.pages },
        progress: toProgress(entry.progress),
      }));
    },
    { response: { 200: t.Array(ContinueSchema), 401: ErrBody } },
  )

  .get(
    "/history",
    async ({ principal, query, status }) => {
      if (!principal) return status(401, { error: "sign in to keep your place" });
      const list = await ProgressStore.history(principal.user.id, { showAdult: seesAdult(principal), limit: query.limit ?? LIST_LIMIT });
      return list.map(({ entry, chapter, series, pages }) => ({
        id: entry.id,
        series,
        chapter: { ...chapter, pages },
        page: entry.page,
        finished: entry.finished,
        started_at: isoTime(entry.startedAt),
        read_at: isoTime(entry.readAt),
      }));
    },
    {
      query: t.Object({ limit: t.Optional(t.Integer({ minimum: 1, maximum: 200 })) }),
      response: { 200: t.Array(HistorySchema), 401: ErrBody },
    },
  )

  .get(
    "/series/:id",
    async ({ params, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to keep your place" });
      if (!(await visibleSeries(params.id, principal))) return status(404, { error: "series not found" });
      const chapterIds = (await ChapterStore.listBySeries(params.id)).map((chapter) => chapter.id);
      const progress = await ProgressStore.forChapters(principal.user.id, chapterIds);
      return [...progress.values()].map(toProgress);
    },
    { params: t.Object({ id: IdParam }), response: { 200: t.Array(ChapterProgressSchema), 401: ErrBody, 404: ErrBody } },
  )

  .put(
    "/chapters/:id",
    async ({ params, body, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to keep your place" });
      // Checked first, and before anything is written: a save meant for one account arriving with another's cookie
      // (somebody switched accounts in another tab) belongs to neither
      if (body.account_id !== undefined && body.account_id !== principal.user.id) {
        return status(409, { error: ACCOUNT_CHANGED });
      }
      if (!(await visibleChapter(params.id, principal))) return status(404, { error: "chapter not found" });
      const pages = await pagesOf(params.id);
      if (pages === 0) return status(409, { error: "this chapter has no pages to be at" });
      const order = body.tab !== undefined && body.seq !== undefined ? { tab: body.tab, seq: body.seq } : undefined;
      const { row, applied } = await ProgressStore.save(principal.user.id, params.id, body.page, pages, new Date(), order);
      return { progress: row ? toProgress(row) : null, applied };
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({
        page: t.Integer({ minimum: 1, maximum: MAX_PAGE }),
        /**
         * The account the reader believes it is signed in as. When it isn't the session's, nothing is written and
         * the answer is 409: the browser's cookie has changed under the page, and the save is for somebody else.
         */
        account_id: t.Optional(IdParam),
        /**
         * The browser tab saving, and how many saves it had sent before this one. Given together, a save older than
         * the last one applied from the same tab is late: its page isn't applied (`applied: false`), and the answer is
         * the progress as it stands. A late save that finished the chapter still marks it read, unless the chapter
         * was marked unread after it.
         */
        tab: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
        seq: t.Optional(t.Integer({ minimum: 0 })),
      }),
      response: { 200: SaveAnswer, 401: ErrBody, 404: ErrBody, 409: ErrBody },
    },
  )

  .put(
    "/chapters/:id/finished",
    async ({ params, body, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to keep your place" });
      // As for a save: a mark meant for one account, arriving with another's cookie, is for neither
      if (body.account_id !== undefined && body.account_id !== principal.user.id) {
        return status(409, { error: ACCOUNT_CHANGED });
      }
      if (!(await visibleChapter(params.id, principal))) return status(404, { error: "chapter not found" });
      const issued = body.tab !== undefined && body.seq !== undefined ? { tab: body.tab, seq: body.seq } : undefined;
      const row = await ProgressStore.setFinished(principal.user.id, params.id, body.finished, await pagesOf(params.id), issued);
      return { progress: row ? toProgress(row) : null };
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({
        finished: t.Boolean(),
        /** The account the page believes is signed in; another session's cookie gets 409 and nothing is written. */
        account_id: t.Optional(IdParam),
        /**
         * The tab marking, and the highest number its saves have been given so far. Marking unread outranks every one
         * of them, including those still on the way.
         */
        tab: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
        seq: t.Optional(t.Integer({ minimum: 0 })),
      }),
      response: { 200: ProgressAnswer, 401: ErrBody, 404: ErrBody, 409: ErrBody },
    },
  )

  .post(
    "/merge",
    async ({ body, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to keep your place" });
      // As for a save: a merge started for one account, arriving with another's cookie, is for neither
      if (body.account_id !== undefined && body.account_id !== principal.user.id) {
        return status(409, { error: ACCOUNT_CHANGED });
      }
      const facts = await ProgressStore.chapterFacts([...new Set(body.entries.map((entry) => entry.chapter_id))]);
      const showAdult = seesAdult(principal);
      // Only chapters that exist, have pages and this account may see: the rest are skipped, not refused, since a
      // browser's storage outlives chapters deleted since
      const pages = new Map<number, number>();
      for (const [id, fact] of facts) if (fact.pages > 0 && (showAdult || !fact.adult)) pages.set(id, fact.pages);
      // Clamped to now before it becomes a Date: a number past what a Date can hold would make an invalid one, and
      // the whole batch would fail on it
      const now = Date.now();
      const merged = await ProgressStore.merge(
        principal.user.id,
        body.entries.map((entry) => ({
          chapterId: entry.chapter_id,
          page: entry.page,
          finished: entry.finished,
          readAt: new Date(Math.min(entry.read_at, now)),
        })),
        pages,
      );
      // Taken: the account now accounts for these, so the browser may forget them. Gone: deleted chapters, which
      // can't come back. The rest (hidden from this account for now, or without pages yet) stay in the browser
      const accepted = [...new Set(body.entries.map((entry) => entry.chapter_id))].filter((id) => pages.has(id));
      const gone = [...new Set(body.entries.map((entry) => entry.chapter_id))].filter((id) => !facts.has(id));
      return { merged, skipped: body.entries.filter((entry) => !pages.has(entry.chapter_id)).length, accepted, gone };
    },
    {
      body: t.Object({
        /** The account the merge was started for; another session's cookie gets 409 and nothing is written. */
        account_id: t.Optional(IdParam),
        entries: t.Array(
          t.Object({
            chapter_id: IdParam,
            page: t.Integer({ minimum: 1, maximum: MAX_PAGE }),
            finished: t.Boolean(),
            /** When the browser saved it, in milliseconds since 1970. */
            read_at: t.Integer({ minimum: 0 }),
          }),
          { maxItems: MERGE_LIMIT },
        ),
      }),
      response: {
        200: t.Object({
          merged: t.Integer(),
          skipped: t.Integer(),
          /** Chapters the account took into account, whether or not they changed it: the browser may forget these. */
          accepted: t.Array(t.Integer()),
          /** Chapters that no longer exist: the browser may forget these too. */
          gone: t.Array(t.Integer()),
        }),
        401: ErrBody,
        409: ErrBody,
      },
    },
  );
