/**
 * Studio workspaces: folders of pages being worked on together (an imported chapter, a batch of uploads, or a chapter
 * sent to the Studio as drafts). A page sits in at most one; deleting a workspace leaves its pages loose.
 */
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, pages, pageStages, series, workspaces, type NewWorkspace, type Page, type Workspace } from "@/db/schema";
import { TextStyleStore } from "@/stores/text-style-store";

/** What a workspace card shows besides the workspace itself. */
export interface WorkspaceCounts {
  pages: number;
  /** Pages rendered, with nothing made stale since. */
  done: number;
  /** Pages not translated yet (imported, never run). */
  idle: number;
  /** Pages with at least one stale stage (edited since, or never run past some stage). */
  stale: number;
  /** Pages whose last run failed. */
  error: number;
  /** Pages queued or running in the pipeline right now. */
  running: number;
  /** First page in workspace order, for the card's thumbnail. */
  firstPageId: string | null;
  /** That page's size: 0 × 0 until its original is stored, so the thumbnail knows when to ask again. */
  firstPageSize: { width: number; height: number } | null;
  /** Where the next upload batch starts (0-based), past every position in use — deletions leave gaps. */
  nextIndex: number;
}

const EMPTY_COUNTS: WorkspaceCounts = { pages: 0, done: 0, idle: 0, stale: 0, error: 0, running: 0, firstPageId: null, firstPageSize: null, nextIndex: 0 };

export class WorkspaceStore {
  static async findById(id: number): Promise<Workspace | undefined> {
    return db.query.workspaces.findFirst({ where: eq(workspaces.id, id) });
  }

  /** Workspaces, most recently touched first; `sourceUrl` narrows to earlier imports of the same chapter. */
  static async list(filter: { sourceUrl?: string } = {}): Promise<Workspace[]> {
    return db
      .select()
      .from(workspaces)
      .where(filter.sourceUrl !== undefined ? eq(workspaces.sourceUrl, filter.sourceUrl) : undefined)
      .orderBy(desc(workspaces.updatedAt), desc(workspaces.id));
  }

  /** The workspace working on this chapter (the newest, if somehow several), for "send again". */
  static async findByChapter(chapterId: number): Promise<Workspace | undefined> {
    return db.query.workspaces.findFirst({ where: eq(workspaces.chapterId, chapterId), orderBy: desc(workspaces.id) });
  }

  /** The chapter pages this workspace already holds drafts of, so sending again only copies what is missing. */
  static async draftOrigins(id: number): Promise<Set<string>> {
    const rows = await db
      .select({ originPageId: pages.originPageId })
      .from(pages)
      .where(and(eq(pages.workspaceId, id), isNotNull(pages.originPageId)));
    return new Set(rows.flatMap((row) => (row.originPageId === null ? [] : [row.originPageId])));
  }

  static async create(data: Pick<NewWorkspace, "name" | "createdBy" | "sourceUrl" | "sourceProvider" | "adult" | "chapterId" | "tagsJson"> & Partial<Pick<NewWorkspace, "seriesId">>): Promise<Workspace> {
    const [row] = await db.insert(workspaces).values(data).returning();
    if (!row) throw new Error("failed to create workspace");
    return row;
  }

  /** Renames it or flips its adult flag. Undefined when it doesn't exist. */
  static async update(id: number, data: Partial<Pick<NewWorkspace, "name" | "adult" | "chapterId" | "seriesId">>): Promise<Workspace | undefined> {
    const [row] = await db
      .update(workspaces)
      .set({ ...data, updatedAt: sql`(datetime('now'))` })
      .where(eq(workspaces.id, id))
      .returning();
    return row;
  }

  /** Marks it as just worked on, so it rises to the top of the list. */
  /**
   * The series each of these workspaces is translated for: the series of the chapter it works on, else the one it was
   * given. Absent for a workspace with neither.
   */
  static async seriesFor(list: readonly Workspace[]): Promise<Map<number, { id: number; title: string }>> {
    const out = new Map<number, { id: number; title: string }>();
    const chapterIds = [...new Set(list.map((w) => w.chapterId).filter((id): id is number => id !== null))];
    const chapterSeries = new Map(chapterIds.length === 0 ? [] : (await db.select({ id: chapters.id, seriesId: chapters.seriesId }).from(chapters).where(inArray(chapters.id, chapterIds))).map((c) => [c.id, c.seriesId]));
    const seriesOf = new Map<number, number>();
    for (const w of list) {
      const id = w.chapterId !== null ? chapterSeries.get(w.chapterId) : w.seriesId;
      if (id !== undefined && id !== null) seriesOf.set(w.id, id);
    }
    const ids = [...new Set(seriesOf.values())];
    const titles = new Map(ids.length === 0 ? [] : (await db.select({ id: series.id, title: series.title }).from(series).where(inArray(series.id, ids))).map((s) => [s.id, s.title]));
    for (const [workspaceId, seriesId] of seriesOf) {
      const title = titles.get(seriesId);
      if (title !== undefined) out.set(workspaceId, { id: seriesId, title });
    }
    return out;
  }

  static async touch(id: number): Promise<void> {
    await db.update(workspaces).set({ updatedAt: sql`(datetime('now'))` }).where(eq(workspaces.id, id));
  }

  /**
   * Deletes the workspace only; its pages fall back to loose (the foreign key sets them null). Its lettering styles go
   * with it, after giving their look to every block lettered in them, so no lettering changes.
   */
  static async delete(id: number): Promise<boolean> {
    return db.transaction((tx) => {
      TextStyleStore.detachWorkspaceIn(tx, id);
      return tx.delete(workspaces).where(eq(workspaces.id, id)).returning({ id: workspaces.id }).all().length > 0;
    });
  }

  /** Its pages in workspace order; the id settles ties, as for chapters. */
  static async pages(id: number): Promise<Page[]> {
    return db.select().from(pages).where(eq(pages.workspaceId, id)).orderBy(asc(pages.sortOrder), asc(pages.createdAt), asc(pages.id));
  }

  /** Which of these positions already hold a page, so a retried upload batch skips them. */
  static async takenPositions(id: number, sortOrders: number[]): Promise<Set<number>> {
    if (sortOrders.length === 0) return new Set();
    const rows = await db
      .select({ sortOrder: pages.sortOrder })
      .from(pages)
      .where(and(eq(pages.workspaceId, id), inArray(pages.sortOrder, sortOrders)));
    return new Set(rows.map((row) => row.sortOrder));
  }

  static async pageCount(id: number): Promise<number> {
    const row = await db.select({ count: sql<number>`count(*)` }).from(pages).where(eq(pages.workspaceId, id)).get();
    return Number(row?.count ?? 0);
  }

  /** Page and progress counts for each of these workspaces (every id is present, empty ones with zeros). */
  static async countsFor(ids: number[]): Promise<Map<number, WorkspaceCounts>> {
    const counts = new Map<number, WorkspaceCounts>(ids.map((id) => [id, { ...EMPTY_COUNTS }]));
    if (ids.length === 0) return counts;
    const staleStage = sql<number>`exists (select 1 from ${pageStages} where ${pageStages.pageId} = ${pages.id} and ${pageStages.status} = 'stale')`;
    const rendered = sql<number>`exists (select 1 from ${pageStages} where ${pageStages.pageId} = ${pages.id} and ${pageStages.stage} = 'render' and ${pageStages.status} = 'fresh')`;
    const rows = await db
      .select({ workspaceId: pages.workspaceId, id: pages.id, width: pages.width, height: pages.height, sortOrder: pages.sortOrder, status: pages.status, stale: staleStage, rendered })
      .from(pages)
      .where(inArray(pages.workspaceId, ids))
      .orderBy(asc(pages.sortOrder), asc(pages.createdAt), asc(pages.id));
    for (const row of rows) {
      const entry = row.workspaceId === null ? undefined : counts.get(row.workspaceId);
      if (!entry) continue;
      entry.pages++;
      if (entry.firstPageId === null) {
        entry.firstPageId = row.id;
        entry.firstPageSize = { width: row.width, height: row.height };
      }
      entry.nextIndex = Math.max(entry.nextIndex, row.sortOrder);
      if (row.status === "queued" || row.status === "running") entry.running++;
      else if (row.status === "error") entry.error++;
      else if (Number(row.stale) === 1) entry.stale++;
      else if (Number(row.rendered) === 1) entry.done++;
      else entry.idle++;
    }
    return counts;
  }
}
