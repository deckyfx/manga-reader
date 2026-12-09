/**
 * "Delete and purge": a page, chapter, volume or series removed for good, with every page under it. The plain delete
 * returns pages to the Inbox (a chapter's or series') or leaves its chapters unsorted (a volume's); a purge removes the
 * pages instead — their rows with what hangs off them, and their folders under `data/jobs/<id>/`.
 *
 * What goes with a page's row is the database's to cascade: stages, blocks, check dismissals, bubbles and line reports.
 * A chapter's takes its reading progress, history and tab order; a series' its tags, cover rows, notes, characters and
 * terms. Reviews point at a series or chapter by id with no foreign key, so they are deleted here, in the same
 * transaction. What is kept: another page that came from a purged one (a Studio draft of a chapter page, or the same
 * image copied into another chapter) has its own folder — copies are copied, never linked — and only loses its
 * `origin_page_id`; a workspace that worked on a purged chapter is kept, no longer tied to it.
 *
 * Order, as in services/page-discard.ts: the folders are parked first under the name the start-up sweep knows, then
 * the rows go in one transaction (the folders come back if it fails), then the parked folders are removed — and any
 * that can't be are swept at the next start, since their rows are gone.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, pages, reviews, series, volumes, type Page } from "@/db/schema";
import { childLogger } from "@/lib/logger";
import { withPageLock } from "@/queue/page-queue";
import { awaitsStartOver, batchRun } from "@/services/page-batch";
import { deleteCover } from "@/services/library-covers";
import { ownFolder, parkPageFolder, removeParkedFolder, restorePageFolder } from "@/services/page-discard";
import { CoverStore } from "@/stores/cover-store";
import { ChapterStore, SeriesStore, VolumeStore } from "@/stores/library-store";
import { PageStore } from "@/stores/page-store";

const log = childLogger("purge");

export const PURGE_KINDS = ["page", "chapter", "volume", "series"] as const;
export type PurgeKind = (typeof PURGE_KINDS)[number];

/** What a purge would remove. */
export interface PurgeScope {
  kind: PurgeKind;
  /** What it is called, for the confirmation. */
  name: string;
  /** The series it is in; null for a page in no chapter. */
  seriesId: number | null;
  pageIds: string[];
  chapterIds: number[];
  volumeIds: number[];
  /** Why it can't be purged now, or null when it can. */
  blocked: string | null;
}

/** Why these pages can't be removed now: one is in the pipeline, about to start over, or in a run that is going. */
function blockerOf(list: readonly Page[], chapterIds: readonly number[]): string | null {
  const busy = list.find((page) => page.status === "queued" || page.status === "running");
  if (busy) return `a page here is still being translated (${busy.name ?? busy.id.slice(-8)}); wait for it, or stop the run`;
  if (list.some((page) => awaitsStartOver(page.id))) return "a page here is about to start over as part of a run";
  if (chapterIds.some((id) => batchRun(`chapter:${id}`)?.running)) return "a chapter here is being run; wait for it to finish";
  const workspaces = new Set(list.flatMap((page) => (page.workspaceId === null ? [] : [page.workspaceId])));
  if ([...workspaces].some((id) => batchRun(`workspace:${id}`)?.running)) return "a workspace these pages are in is being run; wait for it to finish";
  return null;
}

/** What purging this would remove, or null when it doesn't exist. */
export async function purgeScope(kind: PurgeKind, id: string): Promise<PurgeScope | null> {
  let name: string;
  let seriesId: number | null;
  let chapterIds: number[];
  let volumeIds: number[] = [];
  let list: Page[];
  if (kind === "page") {
    const page = await PageStore.findById(id);
    if (!page) return null;
    const chapter = page.chapterId === null ? null : await ChapterStore.findById(page.chapterId);
    name = page.name ?? `page ${page.sortOrder || 1}${chapter ? ` of “${chapter.title}”` : ""}`;
    seriesId = chapter?.seriesId ?? null;
    chapterIds = [];
    list = [page];
  } else {
    const numeric = Number(id);
    if (!Number.isInteger(numeric) || numeric < 1) return null;
    if (kind === "chapter") {
      const chapter = await ChapterStore.findById(numeric);
      if (!chapter) return null;
      name = chapter.title;
      seriesId = chapter.seriesId;
      chapterIds = [chapter.id];
    } else if (kind === "volume") {
      const volume = await VolumeStore.findById(numeric);
      if (!volume) return null;
      name = volume.title;
      seriesId = volume.seriesId;
      volumeIds = [volume.id];
      chapterIds = db.select({ id: chapters.id }).from(chapters).where(eq(chapters.volumeId, volume.id)).all().map((row) => row.id);
    } else {
      const found = await SeriesStore.findById(numeric);
      if (!found) return null;
      name = found.title;
      seriesId = found.id;
      volumeIds = db.select({ id: volumes.id }).from(volumes).where(eq(volumes.seriesId, found.id)).all().map((row) => row.id);
      chapterIds = (await ChapterStore.listBySeries(found.id)).map((chapter) => chapter.id);
    }
    list = await PageStore.listByChapters(chapterIds);
  }
  return { kind, name, seriesId, pageIds: list.map((page) => page.id), chapterIds, volumeIds, blocked: blockerOf(list, chapterIds) };
}

/** Runs `task` holding every one of these pages' locks, taken in one order so two purges can't wait on each other. */
function withPageLocks<T>(ids: readonly string[], task: () => Promise<T>): Promise<T> {
  const [first, ...rest] = [...ids].sort();
  return first === undefined ? task() : withPageLock(first, () => withPageLocks(rest, task));
}

export type PurgeResult =
  | { ok: true; pages: number; chapters: number; volumes: number; series: number; foldersLeft: number }
  | { ok: false; code: 404 | 409; error: string };

/**
 * Purges it: every page under it and their folders, then its chapters, volumes and series as far as it reaches. Holds
 * the pages' locks throughout, and asks again under them whether anything is busy, since a run may have started since.
 */
export async function purge(kind: PurgeKind, id: string): Promise<PurgeResult> {
  const first = await purgeScope(kind, id);
  if (!first) return { ok: false, code: 404, error: `${kind} not found` };
  return withPageLocks(first.pageIds, async (): Promise<PurgeResult> => {
    // A page filed in while the locks were being taken would not be locked: what is purged is what was locked
    const scope = await purgeScope(kind, id);
    if (!scope) return { ok: false, code: 404, error: `${kind} not found` };
    const locked = new Set(first.pageIds);
    if (scope.pageIds.some((pageId) => !locked.has(pageId))) return { ok: false, code: 409, error: "pages were added while this was being purged; try again" };
    if (scope.blocked) return { ok: false, code: 409, error: scope.blocked };
    if (scope.pageIds.some((pageId) => !ownFolder(pageId))) return { ok: false, code: 409, error: "refusing to delete an unexpected path" };

    const covers = kind === "series" && scope.seriesId !== null ? await CoverStore.paths(scope.seriesId) : [];
    const parked: [string, string][] = [];
    try {
      for (const pageId of scope.pageIds) {
        const folder = await parkPageFolder(pageId);
        if (folder) parked.push([pageId, folder]);
      }
      db.transaction((tx) => {
        // Leaves first: pages, then their chapters, volumes and series. Reviews have no key to follow
        if (scope.pageIds.length > 0) tx.delete(pages).where(inArray(pages.id, scope.pageIds)).run();
        if (scope.chapterIds.length > 0) {
          tx.delete(reviews).where(and(eq(reviews.target, "chapter"), inArray(reviews.targetId, scope.chapterIds))).run();
          tx.delete(chapters).where(inArray(chapters.id, scope.chapterIds)).run();
        }
        if (scope.volumeIds.length > 0) tx.delete(volumes).where(inArray(volumes.id, scope.volumeIds)).run();
        if (kind === "series" && scope.seriesId !== null) {
          tx.delete(reviews).where(and(eq(reviews.target, "series"), eq(reviews.targetId, scope.seriesId))).run();
          tx.delete(series).where(eq(series.id, scope.seriesId)).run();
        }
      });
    } catch (err) {
      // Nothing was deleted: every page keeps its folder
      for (const [pageId, folder] of parked) await restorePageFolder(pageId, folder);
      throw err;
    }
    let foldersLeft = 0;
    for (const [pageId, folder] of parked) if (!(await removeParkedFolder(pageId, folder))) foldersLeft++;
    for (const cover of covers) await deleteCover(cover).catch((err: unknown) => log.warn({ err, cover }, "Couldn't remove a purged series' cover"));
    const result = {
      ok: true as const,
      pages: scope.pageIds.length,
      chapters: scope.chapterIds.length,
      volumes: scope.volumeIds.length,
      series: kind === "series" ? 1 : 0,
      foldersLeft,
    };
    log.info({ kind, id, ...result }, "Purged");
    return result;
  });
}
