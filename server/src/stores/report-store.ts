import { and, asc, count, desc, eq, gte, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { db } from "@/db/index";
import { chapters, lineReports, pages, series, users, type LineReport, type LineReportStatus, type NewLineReport } from "@/db/schema";

/** A report with what a contributor needs to find it: the page's chapter and series, and who sent it. */
export interface ReportWithPlace {
  report: LineReport;
  chapterId: number | null;
  chapterTitle: string | null;
  seriesId: number | null;
  seriesTitle: string | null;
  /** Null when the account has gone. */
  username: string | null;
  resolvedByName: string | null;
}

const resolver = alias(users, "resolver");

/** What a list of reports can be narrowed to. */
export interface ReportFilter {
  status?: LineReportStatus;
  pageId?: string;
  chapterId?: number;
}

/** The conditions of a filter, over `line_reports` joined to `pages`. */
function reportConditions(filter: ReportFilter): SQL[] {
  const conditions: SQL[] = [];
  if (filter.status) conditions.push(eq(lineReports.status, filter.status));
  if (filter.pageId) conditions.push(eq(lineReports.pageId, filter.pageId));
  if (filter.chapterId !== undefined) conditions.push(eq(pages.chapterId, filter.chapterId));
  return conditions;
}

/** The reader already has an open report on that line (`line_reports_open_once_idx`). */
export class AlreadyReported extends Error {
  constructor() {
    super("this reader already has an open report on that line");
    this.name = "AlreadyReported";
  }
}

/** Whether a write failed on the one-open-report-per-line index. */
const isAlreadyReported = (err: unknown): boolean =>
  err instanceof Error && /UNIQUE constraint failed: line_reports\./.test(err.message);

export class LineReportStore {
  /** Stores a report; throws {@link AlreadyReported} when the reader has one open on that line already. */
  static async create(entry: NewLineReport): Promise<LineReport> {
    try {
      const [row] = await db.insert(lineReports).values(entry).returning();
      if (!row) throw new Error("the report wasn't stored");
      return row;
    } catch (err) {
      throw isAlreadyReported(err) ? new AlreadyReported() : err;
    }
  }

  /** How many reports this account sent since `since` (SQLite `datetime` text), for the rate limit. */
  static async countSince(userId: number, since: string): Promise<number> {
    const [row] = await db.select({ n: count() }).from(lineReports)
      .where(and(eq(lineReports.userId, userId), gte(lineReports.createdAt, since)));
    return row?.n ?? 0;
  }

  /** This account's open report on one block of a page, if it has one: a line is reported once until it is dealt with. */
  static async openBy(userId: number, pageId: string, blockIdx: number): Promise<LineReport | undefined> {
    return db.select().from(lineReports)
      .where(and(eq(lineReports.userId, userId), eq(lineReports.pageId, pageId), eq(lineReports.blockIdx, blockIdx), eq(lineReports.status, "open")))
      .get();
  }

  static async findById(id: number): Promise<LineReport | undefined> {
    return db.select().from(lineReports).where(eq(lineReports.id, id)).get();
  }

  /**
   * Reports for the Studio, oldest open first within a page's order: by series, chapter, page and line, so a list
   * reads in the order a contributor would fix them.
   *
   * @param filter.status    open or resolved; all when absent
   * @param filter.pageId    one page's
   * @param filter.chapterId one chapter's
   * @param filter.id        just this one
   * @param filter.offset    how many to skip, for the pages after the first
   */
  static async list(filter: ReportFilter & { id?: number; limit: number; offset?: number }): Promise<ReportWithPlace[]> {
    const conditions = reportConditions(filter);
    if (filter.id !== undefined) conditions.push(eq(lineReports.id, filter.id));
    return db
      .select({
        report: lineReports,
        chapterId: chapters.id,
        chapterTitle: chapters.title,
        seriesId: series.id,
        seriesTitle: series.title,
        username: users.username,
        resolvedByName: resolver.username,
      })
      .from(lineReports)
      .innerJoin(pages, eq(pages.id, lineReports.pageId))
      // A page taken out of its chapter keeps its reports; they just have no chapter to show
      .leftJoin(chapters, eq(chapters.id, pages.chapterId))
      .leftJoin(series, eq(series.id, chapters.seriesId))
      .leftJoin(users, eq(users.id, lineReports.userId))
      .leftJoin(resolver, eq(resolver.id, lineReports.resolvedBy))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(
        asc(sql`${series.title} IS NULL`), asc(series.title), asc(chapters.sortOrder), asc(chapters.id),
        asc(pages.sortOrder), asc(pages.id), asc(lineReports.place), desc(lineReports.id),
      )
      .limit(filter.limit)
      .offset(filter.offset ?? 0);
  }

  /** How many reports a filter matches, over every page of the list. */
  static async count(filter: ReportFilter): Promise<number> {
    const conditions = reportConditions(filter);
    const [row] = await db.select({ n: count() }).from(lineReports)
      .innerJoin(pages, eq(pages.id, lineReports.pageId))
      .where(conditions.length > 0 ? and(...conditions) : undefined);
    return row?.n ?? 0;
  }

  /** How many reports are open, for the Studio's link to them. */
  static async openCount(): Promise<number> {
    const [row] = await db.select({ n: count() }).from(lineReports).where(eq(lineReports.status, "open"));
    return row?.n ?? 0;
  }

  /**
   * Marks a report resolved by somebody, or open again (which forgets who resolved it). Throws
   * {@link AlreadyReported} when reopening it would give its reader two open reports on one line; it is then left
   * as it was.
   */
  static async setStatus(id: number, status: LineReportStatus, by: number): Promise<LineReport | undefined> {
    try {
      const [row] = await db.update(lineReports)
        .set(status === "resolved"
          ? { status, resolvedBy: by, resolvedAt: sql`(datetime('now'))` }
          : { status, resolvedBy: null, resolvedAt: null })
        .where(eq(lineReports.id, id))
        .returning();
      return row;
    } catch (err) {
      throw isAlreadyReported(err) ? new AlreadyReported() : err;
    }
  }
}
