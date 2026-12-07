/**
 * Reading progress per account: where each chapter was left, whether it has been read through, and when it was read.
 *
 * The rule that shapes all of it: the latest reading wins, not the highest page. Somebody reading a chapter again
 * from the start is at page 1, wherever they got to last time, so a save always replaces the page — there is no
 * "max". `finished` is the exception: once a chapter has been read to its end it stays read until somebody marks it
 * unread, so going back to look at one panel doesn't take the mark away.
 *
 * Every function takes the account explicitly and touches only that account's rows; the routes and the Komga-style
 * API alike call these with the caller's own id, and none of them says whether the chapter is visible to that
 * account — that is the caller's check (adult series, see `plugins/read/progress.ts`).
 */
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, readingHistory, readingProgress, readingTabOrder, series, type ReadingHistoryEntry, type ReadingProgress } from "@/db/schema";
import { PageStore } from "@/stores/page-store";

/**
 * Saves further apart than this start a new history entry; closer ones extend the newest. Long enough that a break
 * for tea is still one sitting, short enough that reading a chapter again tomorrow is a second entry.
 */
export const SITTING_GAP_MS = 30 * 60 * 1000;

/** How many entries the continue-reading row and the history list return at most. */
export const LIST_LIMIT = 50;

/**
 * A moment as stored here: SQLite's own `datetime('now')` shape with milliseconds added. Two saves in one second still
 * order correctly, and the text still sorts as time, which is what the indexes and "latest wins" rely on.
 */
export function storedTime(at: Date): string {
  return at.toISOString().replace("T", " ").replace("Z", "");
}

/** The stored shape back to a Date (it is UTC without saying so). */
export function parseStoredTime(value: string): Date {
  return new Date(`${value.replace(" ", "T")}Z`);
}

/** The stored shape as ISO 8601, for answers: a client shouldn't have to know it is UTC. */
export const isoTime = (value: string): string => parseStoredTime(value).toISOString();

/** One chapter somebody is part-way through, for the continue-reading row. */
export interface ContinueEntry {
  progress: ReadingProgress;
  chapter: { id: number; title: string; number: string | null; seriesId: number };
  series: { id: number; title: string; updatedAt: string };
  /** The chapter's page count now, which the saved page is clamped to. */
  pages: number;
}

/** A history entry with what is needed to show and link it. */
export interface HistoryEntry {
  entry: ReadingHistoryEntry;
  chapter: { id: number; title: string; number: string | null };
  series: { id: number; title: string };
  pages: number;
}

/** One chapter's progress carried over from a browser, for {@link ProgressStore.merge}. */
export interface LocalProgress {
  chapterId: number;
  page: number;
  finished: boolean;
  /** When the browser saved it. */
  readAt: Date;
}

/**
 * Where a save stands among one browser tab's saves: the tab, and how many it had made before. A save older than the
 * last one applied from the same tab is not applied (see `ProgressStore.save`).
 */
export interface SaveOrder {
  tab: string;
  seq: number;
}

/** What a save did: the progress afterwards, and whether this save's page was the one applied. */
export interface SaveResult {
  row: ReadingProgress | undefined;
  applied: boolean;
}

/** How long a tab's place in the order is kept: far longer than any request stays in flight. */
export const TAB_ORDER_TTL_MS = 24 * 60 * 60 * 1000;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Puts one reading into the history: it extends the chapter's newest sitting when that ended less than
 * {@link SITTING_GAP_MS} before, keeping when the sitting started, and starts a new one otherwise.
 */
function recordSitting(tx: Tx, userId: number, chapterId: number, page: number, reachedEnd: boolean, at: Date, keepPage = false): void {
  const when = storedTime(at);
  const sitting = tx
    .select()
    .from(readingHistory)
    .where(and(eq(readingHistory.userId, userId), eq(readingHistory.chapterId, chapterId)))
    .orderBy(desc(readingHistory.readAt), desc(readingHistory.id))
    .limit(1)
    .get();
  // A reading from before the newest sitting ended (a merged one) starts its own rather than moving that one back
  const since = sitting ? at.getTime() - parseStoredTime(sitting.readAt).getTime() : -1;
  if (sitting && since >= 0 && since < SITTING_GAP_MS) {
    tx.update(readingHistory)
      .set({ page: keepPage ? sitting.page : page, finished: sitting.finished || reachedEnd, readAt: when })
      .where(eq(readingHistory.id, sitting.id))
      .run();
  } else {
    tx.insert(readingHistory).values({ userId, chapterId, page, finished: reachedEnd, startedAt: when, readAt: when }).run();
  }
}

export class ProgressStore {
  /** This account's progress in one chapter, if it has any. */
  static async get(userId: number, chapterId: number): Promise<ReadingProgress | undefined> {
    return db
      .select()
      .from(readingProgress)
      .where(and(eq(readingProgress.userId, userId), eq(readingProgress.chapterId, chapterId)))
      .get();
  }

  /** This account's progress in each of these chapters (the ones with none are absent). */
  static async forChapters(userId: number, chapterIds: number[]): Promise<Map<number, ReadingProgress>> {
    if (chapterIds.length === 0) return new Map();
    const rows = await db
      .select()
      .from(readingProgress)
      .where(and(eq(readingProgress.userId, userId), inArray(readingProgress.chapterId, chapterIds)));
    return new Map(rows.map((row) => [row.chapterId, row]));
  }

  /**
   * Records that this account is at `page` of a chapter of `pages` pages, now. The page replaces whatever was saved
   * (latest wins); reaching the last page marks the chapter finished, and nothing here unmarks it. The newest
   * history entry for the chapter is extended if it is recent, otherwise a new one is started.
   *
   * With `order`, a save that one tab made before the last one applied from that tab is late: its page isn't applied,
   * so a slow request can't put back a page the reader has already turned past. A later save to a lower page is still
   * applied — it is newer, whatever its page — and so is a save from another tab, or one that doesn't say. A late save
   * that reached the last page still marks the chapter read, since that reading did happen; unless the chapter was
   * marked unread by hand after it, which stays as it was. Tabs whose last save is over a day old are forgotten.
   *
   * A page beyond the end — pages removed since the reader loaded the chapter — counts as the last. Answers with the
   * progress as it stands afterwards (none, when a late save finds the chapter marked unread) and whether this save's
   * page was applied.
   */
  static async save(
    userId: number,
    chapterId: number,
    page: number,
    pages: number,
    at: Date = new Date(),
    order?: SaveOrder,
  ): Promise<SaveResult> {
    const clamped = Math.max(1, pages > 0 ? Math.min(page, pages) : page);
    const reachedEnd = pages > 0 && clamped >= pages;
    const now = storedTime(at);
    return db.transaction((tx) => {
      const before = tx
        .select()
        .from(readingProgress)
        .where(and(eq(readingProgress.userId, userId), eq(readingProgress.chapterId, chapterId)))
        .get();

      if (order) {
        tx.delete(readingTabOrder)
          .where(and(eq(readingTabOrder.userId, userId), lt(readingTabOrder.updatedAt, storedTime(new Date(at.getTime() - TAB_ORDER_TTL_MS)))))
          .run();
        const tab = tx
          .select()
          .from(readingTabOrder)
          .where(and(eq(readingTabOrder.userId, userId), eq(readingTabOrder.chapterId, chapterId), eq(readingTabOrder.tab, order.tab)))
          .get();
        if (tab && tab.seq >= order.seq) {
          // Late. Its page is old news, but if it finished the chapter, that still happened — unless the chapter was
          // marked unread after it (the mark noted how far this tab had got), and then the mark stands
          const outranked = tab.unreadFloor !== null && tab.unreadFloor >= order.seq;
          if (reachedEnd && before && !before.finished && !outranked) {
            const row = tx
              .update(readingProgress)
              .set({ finished: true })
              .where(and(eq(readingProgress.userId, userId), eq(readingProgress.chapterId, chapterId)))
              .returning()
              .get();
            // The finish goes into the history too; the sitting keeps the newer page it is at
            recordSitting(tx, userId, chapterId, clamped, true, at, true);
            return { row, applied: false };
          }
          return { row: before, applied: false };
        }
        tx.insert(readingTabOrder)
          .values({ userId, chapterId, tab: order.tab, seq: order.seq, updatedAt: now })
          .onConflictDoUpdate({
            target: [readingTabOrder.userId, readingTabOrder.chapterId, readingTabOrder.tab],
            set: { seq: order.seq, updatedAt: now },
          })
          .run();
      }

      const set = { page: clamped, finished: reachedEnd || (before?.finished ?? false), updatedAt: now };
      const row = tx
        .insert(readingProgress)
        .values({ userId, chapterId, ...set })
        .onConflictDoUpdate({ target: [readingProgress.userId, readingProgress.chapterId], set })
        .returning()
        .get();
      recordSitting(tx, userId, chapterId, clamped, reachedEnd, at);
      return { row, applied: true };
    });
  }

  /**
   * Marks a chapter read or unread by hand. Read puts the place at the last page, so the chapter leaves the
   * continue-reading row and opens from the start next time; unread forgets the place altogether. Neither is a
   * reading, so neither touches the history. Answers with the progress now (none, after unread).
   *
   * Unread also outranks the saves made before it, so one still in flight can't bring the place back or mark the
   * chapter read again. Each tab's saves up to the highest number it had applied are outranked; for the tab the mark
   * came from, `issued` is the highest number that tab had *sent*, which covers its saves not yet arrived. Another
   * tab's save still in flight can't be ordered against the mark, and is treated as coming after it.
   */
  static async setFinished(
    userId: number,
    chapterId: number,
    finished: boolean,
    pages: number,
    issued?: SaveOrder,
  ): Promise<ReadingProgress | undefined> {
    if (!finished) {
      const now = storedTime(new Date());
      db.transaction((tx) => {
        tx.delete(readingProgress).where(and(eq(readingProgress.userId, userId), eq(readingProgress.chapterId, chapterId))).run();
        tx.update(readingTabOrder)
          .set({ unreadFloor: readingTabOrder.seq })
          .where(and(eq(readingTabOrder.userId, userId), eq(readingTabOrder.chapterId, chapterId)))
          .run();
        if (issued) {
          // The mark's own tab: everything it had sent is older, arrived or not. Raising `seq` makes those late, so
          // their pages aren't applied; the floor keeps them from marking the chapter read
          const floor = sql`max(${readingTabOrder.seq}, ${issued.seq})`;
          tx.insert(readingTabOrder)
            .values({ userId, chapterId, tab: issued.tab, seq: issued.seq, unreadFloor: issued.seq, updatedAt: now })
            .onConflictDoUpdate({
              target: [readingTabOrder.userId, readingTabOrder.chapterId, readingTabOrder.tab],
              set: { seq: floor, unreadFloor: floor, updatedAt: now },
            })
            .run();
        }
      });
      return undefined;
    }
    const now = storedTime(new Date());
    const page = Math.max(1, pages);
    return db
      .insert(readingProgress)
      .values({ userId, chapterId, page, finished: true, updatedAt: now })
      .onConflictDoUpdate({
        target: [readingProgress.userId, readingProgress.chapterId],
        set: { page, finished: true, updatedAt: now },
      })
      .returning()
      .get();
  }

  /**
   * Carries a browser's progress into the account, chapter by chapter, the latest winning: a chapter the account
   * has no place in takes the browser's, and one it has takes the browser's only when the browser read it more
   * recently. Having read it through is kept from either side. Each entry taken also goes into the history at the
   * time the browser read it, under the same sitting rule as a save. A time in the future (a clock that runs fast)
   * counts as now.
   *
   * `pages` is each chapter's page count; entries for chapters missing from it are skipped. Answers with how many
   * entries changed the account.
   */
  static async merge(userId: number, entries: LocalProgress[], pages: Map<number, number>): Promise<number> {
    const now = Date.now();
    let merged = 0;
    db.transaction((tx) => {
      for (const entry of entries) {
        const count = pages.get(entry.chapterId);
        if (count === undefined) continue;
        const page = Math.max(1, count > 0 ? Math.min(entry.page, count) : entry.page);
        const reachedEnd = count > 0 && page >= count;
        const finished = entry.finished || reachedEnd;
        const readAt = new Date(Math.min(entry.readAt.getTime(), now));
        const at = storedTime(readAt);

        const current = tx
          .select()
          .from(readingProgress)
          .where(and(eq(readingProgress.userId, userId), eq(readingProgress.chapterId, entry.chapterId)))
          .get();
        if (current && current.updatedAt >= at) {
          // The account read it more recently; only "read through" carries over
          if (finished && !current.finished) {
            tx.update(readingProgress)
              .set({ finished: true })
              .where(and(eq(readingProgress.userId, userId), eq(readingProgress.chapterId, entry.chapterId)))
              .run();
            // The browser is about to forget this reading, so the history keeps it
            recordSitting(tx, userId, entry.chapterId, page, finished, readAt);
            merged++;
          }
          continue;
        }
        tx.insert(readingProgress)
          .values({ userId, chapterId: entry.chapterId, page, finished, updatedAt: at })
          .onConflictDoUpdate({
            target: [readingProgress.userId, readingProgress.chapterId],
            set: { page, finished: finished || (current?.finished ?? false), updatedAt: at },
          })
          .run();
        recordSitting(tx, userId, entry.chapterId, page, reachedEnd, readAt);
        merged++;
      }
    });
    return merged;
  }

  /**
   * Where to carry on: for each series, the chapter this account read most recently, when that reading stopped short
   * of the chapter's end. A series whose latest chapter was read to the end isn't listed — the latest reading decides,
   * so an older half-read chapter doesn't come back. Most recent first; adult series are left out unless `showAdult`.
   */
  static async continueReading(userId: number, { showAdult = false, limit = LIST_LIMIT } = {}): Promise<ContinueEntry[]> {
    const rows = await db
      .select({
        progress: readingProgress,
        chapter: { id: chapters.id, title: chapters.title, number: chapters.number, seriesId: chapters.seriesId },
        series: { id: series.id, title: series.title, updatedAt: series.updatedAt },
      })
      .from(readingProgress)
      .innerJoin(chapters, eq(chapters.id, readingProgress.chapterId))
      .innerJoin(series, eq(series.id, chapters.seriesId))
      .where(showAdult ? eq(readingProgress.userId, userId) : and(eq(readingProgress.userId, userId), eq(series.adult, false)))
      .orderBy(desc(readingProgress.updatedAt), desc(readingProgress.chapterId));

    // The newest row of each series is the one that counts, whether or not it is part-way
    const latest: typeof rows = [];
    const seen = new Set<number>();
    for (const row of rows) {
      if (seen.has(row.series.id)) continue;
      seen.add(row.series.id);
      latest.push(row);
    }
    const counts = await PageStore.countsByChapter(latest.map((row) => row.chapter.id));
    return latest
      .map((row) => ({ ...row, pages: counts.get(row.chapter.id) ?? 0 }))
      .filter((row) => row.pages > 0 && row.progress.page < row.pages)
      .slice(0, limit);
  }

  /**
   * For each of these chapters that exists: whether its series is adult and how many pages it has. One query for a
   * whole merge, rather than a lookup per entry; chapters that don't exist are absent.
   */
  static async chapterFacts(chapterIds: number[]): Promise<Map<number, { adult: boolean; pages: number }>> {
    if (chapterIds.length === 0) return new Map();
    const rows = await db
      .select({ id: chapters.id, adult: series.adult })
      .from(chapters)
      .innerJoin(series, eq(series.id, chapters.seriesId))
      .where(inArray(chapters.id, chapterIds));
    const counts = await PageStore.countsByChapter(rows.map((row) => row.id));
    return new Map(rows.map((row) => [row.id, { adult: row.adult, pages: counts.get(row.id) ?? 0 }]));
  }

  /** This account's history, newest first; adult series are left out unless `showAdult`. */
  static async history(userId: number, { showAdult = false, limit = LIST_LIMIT } = {}): Promise<HistoryEntry[]> {
    const rows = await db
      .select({
        entry: readingHistory,
        chapter: { id: chapters.id, title: chapters.title, number: chapters.number },
        series: { id: series.id, title: series.title },
      })
      .from(readingHistory)
      .innerJoin(chapters, eq(chapters.id, readingHistory.chapterId))
      .innerJoin(series, eq(series.id, chapters.seriesId))
      .where(showAdult ? eq(readingHistory.userId, userId) : and(eq(readingHistory.userId, userId), eq(series.adult, false)))
      .orderBy(desc(readingHistory.readAt), desc(readingHistory.id))
      .limit(limit);
    const counts = await PageStore.countsByChapter([...new Set(rows.map((row) => row.chapter.id))]);
    return rows.map((row) => ({ ...row, pages: counts.get(row.chapter.id) ?? 0 }));
  }
}
