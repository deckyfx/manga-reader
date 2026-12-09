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
 * What is purged is exactly what was confirmed. The preview hands out a fingerprint of the scope — which pages, chapters
 * and volumes, and where the page stood — and a purge is refused unless the scope still has it: checked once the
 * pages' locks are held, and again inside the transaction that deletes, which nothing can interleave with. A page filed
 * in or moved away meanwhile, by whatever route, makes the purge a 409 that changes nothing.
 *
 * Order, as in services/page-discard.ts: the folders are parked first under the name the start-up sweep knows, then
 * the rows go in one transaction (the folders come back if it fails or the scope moved), then the parked folders are
 * removed — and any that can't be are swept at the next start, since their rows are gone.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, pages, reviews, series, seriesCovers, volumes, type Page } from "@/db/schema";
import { childLogger } from "@/lib/logger";
import { withPageLock } from "@/queue/page-queue";
import { awaitsStartOver, batchRun } from "@/services/page-batch";
import { deleteCover } from "@/services/library-covers";
import { ownFolder, parkPageFolder, removeParkedFolder, restorePageFolder } from "@/services/page-discard";
import type { Tx } from "@/stores/page-store";

const log = childLogger("purge");

export const PURGE_KINDS = ["page", "chapter", "volume", "series"] as const;
export type PurgeKind = (typeof PURGE_KINDS)[number];

/** Where the rows are read from: the database, or a transaction under way. */
type Reader = typeof db | Tx;

/** What a purge would remove, as the rows say now. */
interface ScopeRows {
  name: string;
  /** The series it is in; null for a page in no chapter. */
  seriesId: number | null;
  /** The pages to remove, in reading order. */
  pages: Page[];
  /** The chapters to remove: none for a page, which leaves its chapter. */
  chapterIds: number[];
  volumeIds: number[];
  /** The chapter whose runs reach these pages: theirs, or the page's own. */
  runChapterIds: number[];
}

/** What a purge would remove, and whether it may now. */
export interface PurgeScope {
  kind: PurgeKind;
  name: string;
  seriesId: number | null;
  pageIds: string[];
  chapterIds: number[];
  volumeIds: number[];
  /** Names exactly this scope: a purge sent with it is refused once the scope is any other. */
  fingerprint: string;
  /** Why it can't be purged now, or null when it can. */
  blocked: string | null;
}

/** The rows a purge of this would remove, read from `reader` in one go; null when it doesn't exist. */
function scopeRows(reader: Reader, kind: PurgeKind, id: string): ScopeRows | null {
  if (kind === "page") {
    const page = reader.select().from(pages).where(eq(pages.id, id)).get();
    if (!page) return null;
    const chapter = page.chapterId === null ? undefined : reader.select().from(chapters).where(eq(chapters.id, page.chapterId)).get();
    return {
      name: page.name ?? `page ${page.sortOrder || 1}${chapter ? ` of “${chapter.title}”` : ""}`,
      seriesId: chapter?.seriesId ?? null,
      pages: [page],
      chapterIds: [],
      volumeIds: [],
      runChapterIds: page.chapterId === null ? [] : [page.chapterId],
    };
  }
  const numeric = Number(id);
  if (!Number.isInteger(numeric) || numeric < 1) return null;
  let name: string;
  let seriesId: number;
  let chapterIds: number[];
  let volumeIds: number[] = [];
  if (kind === "chapter") {
    const chapter = reader.select().from(chapters).where(eq(chapters.id, numeric)).get();
    if (!chapter) return null;
    [name, seriesId, chapterIds] = [chapter.title, chapter.seriesId, [chapter.id]];
  } else if (kind === "volume") {
    const volume = reader.select().from(volumes).where(eq(volumes.id, numeric)).get();
    if (!volume) return null;
    [name, seriesId, volumeIds] = [volume.title, volume.seriesId, [volume.id]];
    chapterIds = reader.select({ id: chapters.id }).from(chapters).where(eq(chapters.volumeId, volume.id)).orderBy(asc(chapters.id)).all().map((row) => row.id);
  } else {
    const found = reader.select().from(series).where(eq(series.id, numeric)).get();
    if (!found) return null;
    [name, seriesId] = [found.title, found.id];
    volumeIds = reader.select({ id: volumes.id }).from(volumes).where(eq(volumes.seriesId, found.id)).orderBy(asc(volumes.id)).all().map((row) => row.id);
    chapterIds = reader.select({ id: chapters.id }).from(chapters).where(eq(chapters.seriesId, found.id)).orderBy(asc(chapters.id)).all().map((row) => row.id);
  }
  const list = chapterIds.length === 0 ? [] : reader.select().from(pages).where(inArray(pages.chapterId, chapterIds)).orderBy(asc(pages.chapterId), asc(pages.sortOrder), asc(pages.id)).all();
  return { name, seriesId, pages: list, chapterIds, volumeIds, runChapterIds: chapterIds };
}

/**
 * A short hash of what a purge would remove and where each page stands: the same rows give the same fingerprint, and a
 * page filed in, moved away or moved between chapters, or a chapter moved between volumes, gives another.
 */
function fingerprintOf(kind: PurgeKind, id: string, rows: ScopeRows): string {
  const facts = [
    kind,
    id,
    rows.seriesId,
    rows.chapterIds.join(","),
    rows.volumeIds.join(","),
    rows.pages.map((page) => `${page.id}@${page.chapterId ?? ""}`).sort().join(","),
  ].join("|");
  return new Bun.CryptoHasher("sha256").update(facts).digest("hex").slice(0, 32);
}

/**
 * Why these pages can't be removed now: one is in the pipeline, about to start over, or in a run that is going — over
 * the chapter it is in even when only the page goes, since a run reaches every page of its chapter in turn.
 */
function blockerOf(list: readonly Page[], runChapterIds: readonly number[]): string | null {
  const busy = list.find((page) => page.status === "queued" || page.status === "running");
  if (busy) return `a page here is still being translated (${busy.name ?? busy.id.slice(-8)}); wait for it, or stop the run`;
  if (list.some((page) => awaitsStartOver(page.id))) return "a page here is about to start over as part of a run";
  if (runChapterIds.some((id) => batchRun(`chapter:${id}`)?.running)) return "a chapter here is being run; wait for it to finish";
  const workspaces = new Set(list.flatMap((page) => (page.workspaceId === null ? [] : [page.workspaceId])));
  if ([...workspaces].some((id) => batchRun(`workspace:${id}`)?.running)) return "a workspace these pages are in is being run; wait for it to finish";
  return null;
}

/** What purging this would remove, or null when it doesn't exist. */
export function purgeScope(kind: PurgeKind, id: string): PurgeScope | null {
  const rows = scopeRows(db, kind, id);
  if (!rows) return null;
  return {
    kind,
    name: rows.name,
    seriesId: rows.seriesId,
    pageIds: rows.pages.map((page) => page.id),
    chapterIds: rows.chapterIds,
    volumeIds: rows.volumeIds,
    fingerprint: fingerprintOf(kind, id, rows),
    blocked: blockerOf(rows.pages, rows.runChapterIds),
  };
}

/**
 * The order a purge takes its pages' locks in, the one every path that holds two page locks at once agrees with.
 *
 * Publishing a draft holds the draft's lock and then takes its origin's (services/draft-publish.ts): that pair, a draft
 * and the page it was made from, is the only one taken together anywhere else. Publishes chain, though — one of C holds
 * C and waits for B, one of B holds B and waits for A — so a purge holding A while it waits for C would close a circle
 * even with B nowhere in it. So pages are ranked by their depth in the whole origin chain, followed through pages that
 * aren't being purged as well: a draft is always one deeper than its origin, so deepest first puts every page before
 * all of its ancestors, here or not, and every publish takes its two locks in the same order. Ties go by id.
 *
 * No cap: the chains are read a level at a time, one query per level for every page still being followed, and a cycle,
 * which copying never makes, is cut where it is found rather than followed for ever.
 *
 * A depth goes down when an ancestor is deleted (the foreign key clears the link), but by as much for a draft as for its
 * origin, since what was deleted is above both: a plan made before still takes every such pair in the right order.
 * Purges planned at different times could disagree on unrelated pages, which is why they run one at a time.
 */
export function lockOrder(ids: readonly string[]): string[] {
  const unique = [...new Set(ids)];
  // Every page's origin, for the pages here and everything above them, a level of the chains at a time
  const originOf = new Map<string, string | null>();
  for (let level = unique; level.length > 0; ) {
    const rows = db.select({ id: pages.id, origin: pages.originPageId }).from(pages).where(inArray(pages.id, level)).all();
    const found = new Set<string>();
    for (const row of rows) {
      originOf.set(row.id, row.origin);
      found.add(row.id);
    }
    // A page that is gone ends its chain
    for (const id of level) if (!found.has(id)) originOf.set(id, null);
    level = [...new Set(rows.flatMap((row) => (row.origin !== null && !originOf.has(row.origin) ? [row.origin] : [])))];
  }
  const depth = new Map<string, number>();
  const depthOf = (id: string): number => {
    // Up the chain to a page whose depth is known, or its top; a page met twice is a cycle, cut there
    const chain: string[] = [];
    const onChain = new Set<string>();
    let at: string | null = id;
    while (at !== null && !depth.has(at) && !onChain.has(at)) {
      chain.push(at);
      onChain.add(at);
      at = originOf.get(at) ?? null;
    }
    let next = at !== null && depth.has(at) ? depth.get(at)! + 1 : 0;
    for (let i = chain.length - 1; i >= 0; i--) depth.set(chain[i]!, next++);
    return depth.get(id)!;
  };
  return unique.sort((a, b) => depthOf(b) - depthOf(a) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Runs `task` holding every one of these pages' locks, taken in {@link lockOrder}: one ordered list walked by index,
 * rather than a copy of what is left at every step.
 */
function withPageLocks<T>(ids: readonly string[], task: () => Promise<T>): Promise<T> {
  const ordered = lockOrder(ids);
  const from = (index: number): Promise<T> => (index === ordered.length ? task() : withPageLock(ordered[index]!, () => from(index + 1)));
  return from(0);
}

export type PurgeResult =
  | { ok: true; pages: number; chapters: number; volumes: number; series: number; foldersLeft: number }
  | { ok: false; code: 404 | 409; error: string };

/** Why a purge stopped after the folders were parked: the scope is no longer the one confirmed. */
class ScopeMoved extends Error {}

const CHANGED = "it changed since you confirmed (pages were filed in, moved or removed); look again and confirm what is there now";

/** The purge whose turn it is, and those after it; see {@link oneAtATime}. */
let purgeTurn: Promise<unknown> = Promise.resolve();

/**
 * Runs purges one after another, each planning its lock order only once its turn comes.
 *
 * A purge holds several page locks at once, ordered by where its pages stand in their origin chains ({@link lockOrder}),
 * and that standing can change while it waits: purging an origin clears its drafts' `origin_page_id` (the foreign key
 * does it, taking no lock), so a second purge planned after that orders the same pages the other way round, takes the
 * one the first still waits for, and the two wait on each other for good. Only purges hold more than one page lock in
 * an order they work out; publishing holds a draft's and then its origin's, which every order here agrees with. So with
 * one purge at a time, no two lock plans can cross. A purge is rare and an admin's, so the wait costs nothing.
 */
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const result = purgeTurn.then(task);
  purgeTurn = result.then(() => undefined, () => undefined);
  return result;
}

/**
 * Purges it, if it is still exactly what `fingerprint` names: every page under it and their folders, then its chapters,
 * volumes and series as far as it reaches. Refused at once when something under it is busy, rather than waiting for its
 * lock and deleting the page once the work is done; holds the pages' locks throughout and asks again under them.
 */
export async function purge(kind: PurgeKind, id: string, fingerprint: string): Promise<PurgeResult> {
  const first = purgeScope(kind, id);
  if (!first) return { ok: false, code: 404, error: `${kind} not found` };
  if (first.fingerprint !== fingerprint) return { ok: false, code: 409, error: CHANGED };
  if (first.blocked) return { ok: false, code: 409, error: first.blocked };
  return oneAtATime(() => withPageLocks(first.pageIds, async (): Promise<PurgeResult> => {
    // Work that started, or a page that moved, while the locks were being taken
    const scope = purgeScope(kind, id);
    if (!scope) return { ok: false, code: 404, error: `${kind} not found` };
    if (scope.fingerprint !== fingerprint) return { ok: false, code: 409, error: CHANGED };
    if (scope.blocked) return { ok: false, code: 409, error: scope.blocked };
    if (scope.pageIds.some((pageId) => !ownFolder(pageId))) return { ok: false, code: 409, error: "refusing to delete an unexpected path" };

    // Read in the transaction that deletes their rows: a cover added while the folders were set aside goes too
    let covers: string[] = [];
    const parked: [string, string][] = [];
    try {
      for (const pageId of scope.pageIds) {
        const folder = await parkPageFolder(pageId);
        if (folder) parked.push([pageId, folder]);
      }
      db.transaction((tx) => {
        // The folders took a while: what the rows say now is what counts, and nothing can change it from here to commit
        const now = scopeRows(tx, kind, id);
        if (!now || fingerprintOf(kind, id, now) !== fingerprint) throw new ScopeMoved(CHANGED);
        // A page queued without its lock since: its run will find it gone, so it isn't taken from under it
        const busy = blockerOf(now.pages, now.runChapterIds);
        if (busy) throw new ScopeMoved(busy);
        // Leaves first: pages, then their chapters, volumes and series. Reviews have no key to follow
        if (scope.pageIds.length > 0) tx.delete(pages).where(inArray(pages.id, scope.pageIds)).run();
        if (scope.chapterIds.length > 0) {
          tx.delete(reviews).where(and(eq(reviews.target, "chapter"), inArray(reviews.targetId, scope.chapterIds))).run();
          tx.delete(chapters).where(inArray(chapters.id, scope.chapterIds)).run();
        }
        if (scope.volumeIds.length > 0) tx.delete(volumes).where(inArray(volumes.id, scope.volumeIds)).run();
        if (kind === "series" && scope.seriesId !== null) {
          covers = tx.select({ path: seriesCovers.path }).from(seriesCovers).where(eq(seriesCovers.seriesId, scope.seriesId)).all().map((row) => row.path);
          tx.delete(reviews).where(and(eq(reviews.target, "series"), eq(reviews.targetId, scope.seriesId))).run();
          tx.delete(series).where(eq(series.id, scope.seriesId)).run();
        }
      });
    } catch (err) {
      // Nothing was deleted: every page keeps its folder
      for (const [pageId, folder] of parked) await restorePageFolder(pageId, folder);
      if (err instanceof ScopeMoved) return { ok: false, code: 409, error: err.message };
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
  }));
}
