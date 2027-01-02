/**
 * Where a page sits in the library, for the Studio to show: the series and chapter it belongs to, and its place in the
 * chapter's reading order. The Studio and Manage work on the same rows, so this is what lets one show the other's half.
 */
import { and, inArray, isNotNull } from "drizzle-orm";
import { db } from "@/db/index";
import { pages as pagesTable, workspaces } from "@/db/schema";
import { ChapterStore, SeriesStore } from "@/stores/library-store";
import { PageStore } from "@/stores/page-store";
import type { Page } from "@/db/schema";

export interface PageLocation {
  series_id: number;
  series_title: string;
  chapter_id: number;
  chapter_title: string;
  chapter_number: string | null;
  /** 1-based position in the chapter's reading order. */
  index: number;
  total: number;
}

/** The location of every filed page in the list, keyed by page id; Inbox pages are simply absent. */
export async function pageLocations(pages: Page[]): Promise<Map<string, PageLocation>> {
  const chapterIds = [...new Set(pages.map((page) => page.chapterId).filter((id): id is number => id !== null))];
  const located = new Map<string, PageLocation>();

  for (const chapterId of chapterIds) {
    const chapter = await ChapterStore.findById(chapterId);
    if (!chapter) continue;
    const series = await SeriesStore.findById(chapter.seriesId);
    if (!series) continue;
    const ordered = await PageStore.listByChapter(chapterId);
    ordered.forEach((page, index) => {
      located.set(page.id, {
        series_id: series.id,
        series_title: series.title,
        chapter_id: chapter.id,
        chapter_title: chapter.title,
        chapter_number: chapter.number,
        index: index + 1,
        total: ordered.length,
      });
    });
  }

  return located;
}

/** The location of one page, or null when it is still in the Inbox. */
export async function pageLocation(page: Page): Promise<PageLocation | null> {
  if (page.chapterId === null) return null;
  return (await pageLocations([page])).get(page.id) ?? null;
}

/** The workspace a page is being worked on in. */
export interface PageWorkspace {
  id: number;
  name: string;
}

/**
 * Where each page of the list is being worked on, keyed by page id: the workspace it is in, or, for a chapter page,
 * the workspace holding a draft of it (sent to the Studio, not published back yet). Pages worked on nowhere are absent.
 */
export async function pageWorkspaces(pages: Page[]): Promise<Map<string, PageWorkspace>> {
  const found = new Map<string, PageWorkspace>();
  if (pages.length === 0) return found;
  const ids = pages.map((page) => page.id);
  // Drafts of these pages sitting in a workspace
  const drafts = await db
    .select({ origin: pagesTable.originPageId, workspaceId: pagesTable.workspaceId })
    .from(pagesTable)
    .where(and(inArray(pagesTable.originPageId, ids), isNotNull(pagesTable.workspaceId)));
  const wanted = new Set<number>();
  for (const page of pages) if (page.workspaceId !== null) wanted.add(page.workspaceId);
  for (const draft of drafts) if (draft.workspaceId !== null) wanted.add(draft.workspaceId);
  if (wanted.size === 0) return found;
  const rows = await db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(inArray(workspaces.id, [...wanted]));
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const draft of drafts) {
    const workspace = draft.workspaceId !== null ? byId.get(draft.workspaceId) : undefined;
    if (draft.origin && workspace) found.set(draft.origin, workspace);
  }
  // A page's own workspace wins over one holding a draft of it
  for (const page of pages) {
    const workspace = page.workspaceId !== null ? byId.get(page.workspaceId) : undefined;
    if (workspace) found.set(page.id, workspace);
  }
  return found;
}
