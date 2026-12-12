import { and, desc, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db/index";
import { regionScans, type NewRegionScan, type RegionScan } from "@/db/schema";

export interface ScanQuery {
  /** Only this account's scans. Anyone who isn't an admin is pinned to their own id. */
  userId?: number;
  /** Matches the source or the translation. */
  search?: string;
  /**
   * Carry on below this row id. Ids rise with time, so this pages the same order the list shows, and a scan
   * arriving mid-read can't shuffle a row onto a page somebody has already been given.
   */
  beforeId?: number;
  limit?: number;
}

const MAX_LIMIT = 200;

/** Which scans a delete takes: these ids, or every one the list's filter matches; either way only `userId`'s when it is given. */
export interface ScanDeletion {
  /** Only this account's. Anyone who isn't an admin is pinned to their own id. */
  userId?: number;
  ids?: readonly number[];
  /** Matches the source or the translation, as the list's search does; with no ids and no search, every scan. */
  search?: string;
}

/** `%` and `_` are wildcards in LIKE: somebody searching for "100%" means the text, not "anything after 100". */
const likePattern = (term: string): string => `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/** The scans whose source or translation has `term` in it, as typed. */
const matching = (term: string): SQL | undefined => or(
  sql`${regionScans.sourceText} LIKE ${likePattern(term)} ESCAPE '\\'`,
  sql`${regionScans.translatedText} LIKE ${likePattern(term)} ESCAPE '\\'`,
);

export class ScanStore {
  /** One scan, as it happened. Failures are the caller's to swallow: a log must never break the scan it records. */
  static async insert(scan: NewRegionScan): Promise<RegionScan> {
    const [row] = await db.insert(regionScans).values(scan).returning();
    return row;
  }

  /**
   * Gives a scan the translation that was asked for after it, as the extension asks: the text first, so it can be shown
   * at once, and its translation in a second request. Only the account's own scan, and only one not translated yet, so
   * a scan's id can't be used to write over somebody else's log or a translation already there. Whether it was given.
   */
  static async fillTranslation(id: number, userId: number, translation: string, engine: string): Promise<boolean> {
    const rows = await db
      .update(regionScans)
      .set({ translatedText: translation, translateEngine: engine })
      .where(and(eq(regionScans.id, id), eq(regionScans.userId, userId), isNull(regionScans.translatedText)))
      .returning({ id: regionScans.id });
    return rows.length > 0;
  }

  /**
   * Newest first, one page at a time. Paging is by (created_at, id) rather than an offset, so rows arriving while
   * somebody reads the list can't push a row onto a page they've already seen.
   */
  static async list(query: ScanQuery = {}): Promise<RegionScan[]> {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), MAX_LIMIT);
    const filters = [
      query.userId !== undefined ? eq(regionScans.userId, query.userId) : undefined,
      query.search ? matching(query.search) : undefined,
      query.beforeId !== undefined ? lt(regionScans.id, query.beforeId) : undefined,
    ].filter((filter) => filter !== undefined);

    return db
      .select()
      .from(regionScans)
      .where(filters.length > 0 ? and(...filters) : undefined)
      .orderBy(desc(regionScans.id))
      .limit(limit);
  }

  /** How many scans the list's filter matches, over every page of it: what a delete of them all would take. */
  static async count(query: Pick<ScanQuery, "userId" | "search"> = {}): Promise<number> {
    const filters = [
      query.userId !== undefined ? eq(regionScans.userId, query.userId) : undefined,
      query.search ? matching(query.search) : undefined,
    ].filter((filter) => filter !== undefined);
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(regionScans)
      .where(filters.length > 0 ? and(...filters) : undefined);
    return row?.n ?? 0;
  }

  /**
   * Deletes scans, and says how many went. Nothing else refers to a scan, so only its own row goes. With `ids`, only
   * those (and only `userId`'s among them); without, every scan the search matches, or every one at all.
   */
  static async delete(which: ScanDeletion): Promise<number> {
    if (which.ids !== undefined && which.ids.length === 0) return 0;
    const filters: SQL[] = [
      which.userId !== undefined ? eq(regionScans.userId, which.userId) : undefined,
      which.ids !== undefined ? inArray(regionScans.id, [...which.ids]) : undefined,
      which.search ? matching(which.search) : undefined,
    ].filter((filter) => filter !== undefined);
    const gone = await db
      .delete(regionScans)
      .where(filters.length > 0 ? and(...filters) : undefined)
      .returning({ id: regionScans.id });
    return gone.length;
  }

  /** Drops scans older than `days`, and returns how many went. Zero days keeps them for ever. */
  static async purgeOlderThan(days: number): Promise<number> {
    if (days <= 0) return 0;
    const result = await db
      .delete(regionScans)
      .where(lt(regionScans.createdAt, sql`datetime('now', ${`-${days} days`})`))
      .returning({ id: regionScans.id });
    return result.length;
  }
}
