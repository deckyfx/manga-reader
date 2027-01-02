import { and, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { randomUUIDv7 } from "bun";
import { existsSync } from "node:fs";
import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { db } from "@/db/index";
import { env } from "@/env";
import { childLogger } from "@/lib/logger";
import { noteEditUnderLock, pagesBeingEdited } from "@/queue/page-queue";
import { CheckStore } from "@/stores/check-store";
import { pageBlocks, pageBubbles, pages, pageStages, textStyles, type NewPage, type Page, type PageBlockRow, type PageStageRow } from "@/db/schema";
import type { BubbleSnapshot } from "@/stores/bubble-store";
import type { BlockShape, JobRepository, PageBlock, PageJob } from "@/services/page-pipeline";
import { pageLines, pageSpokenLines, transcriptLines, transcriptOf, transcriptSpokenLines, type TranscriptLine, type TranslatedLine } from "@/services/translation-context";
import { SeriesNotesStore } from "@/stores/series-notes-store";
import type { StoredArea, TextStyle } from "@/shared/typeset";
import { bakeStyle, lookOf, type StyleLook } from "@/shared/text-styles";
import type { PageTuning } from "@/shared/page-tuning";
import type { SentNotes } from "@/shared/sent-notes";

const log = childLogger("page-store");

/** Rectangles are the default, so only ellipse / polygon outlines are stored. */
const shapeToJson = (shape: BlockShape | undefined): string | null =>
  shape && shape.type !== "rect" ? JSON.stringify(shape) : null;

/** Geometry of a block drawn or reshaped in the Studio. */
export interface BlockGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
  shape?: BlockShape;
}

/** Stage images of every page live in `<PAGE_JOBS_DIR>/<page id>/`. */
export const PAGE_JOBS_DIR = `${env.DATA_DIR}/jobs`;

export const STAGE_NAMES = ["detect", "ocr", "translate", "clean_text", "clean_sfx", "render"] as const;
export type StageName = (typeof STAGE_NAMES)[number];
export type StageStatus = "fresh" | "stale" | "error";

/** Image each stage produces, shown by the Studio's stage viewer. */
export const STAGE_FILES: Record<StageName, string | null> = {
  detect: "overlay.png",
  ocr: null,
  translate: null,
  clean_text: "clean-text.png",
  clean_sfx: "clean-sfx.png",
  render: "result.png",
};

/** Folder holding a page's stage images. */
export const pageDir = (id: string): string => join(PAGE_JOBS_DIR, id);

type RenderInfo = NonNullable<PageBlock["render"]>;

/** A stored block as the pipeline works with it; `looks` has the look of each named style it may be lettered in. */
const blockOfRow = (r: PageBlockRow, looks: ReadonlyMap<number, StyleLook> = new Map()): PageBlock => ({
  id: r.idx,
  kind: r.kind === "sfx" ? "sfx" : "text",
  x: r.x,
  y: r.y,
  w: r.w,
  h: r.h,
  include: r.include,
  ...(r.includeEdited === null ? {} : { include_edited: r.includeEdited }),
  source_text: r.sourceText,
  translated_text: r.translatedText,
  ...(r.renderJson ? { render: JSON.parse(r.renderJson) as RenderInfo } : {}),
  ...(r.shapeJson ? { shape: JSON.parse(r.shapeJson) as BlockShape } : {}),
  ...(r.styleJson ? { style: JSON.parse(r.styleJson) as TextStyle } : {}),
  ...(r.styleId !== null ? { style_id: r.styleId, named_style: looks.get(r.styleId) ?? {} } : {}),
  ...(r.areaJson ? { area: JSON.parse(r.areaJson) as StoredArea } : {}),
  ...(r.cleanJson ? { clean: JSON.parse(r.cleanJson) as PageBlock["clean"] } : {}),
  ...(r.needsTranslate ? { needs_translate: true } : {}),
  ...(r.needsRender ? { needs_render: true } : {}),
  ...(r.needsOcr ? { needs_ocr: true } : {}),
  ...(r.sourceEdited ? { source_edited: true } : {}),
  ...(r.translationEdited === null ? {} : { translation_edited: r.translationEdited }),
  ...(r.confirmed ? { confirmed: true } : {}),
  text_rev: r.textRev,
});

/** A write transaction (bun-sqlite transactions are synchronous). */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Marks stages stale inside a transaction, so a block edit and its invalidation commit or roll back together. */
export function markStaleIn(tx: Tx, pageId: string, stages: readonly StageName[]): void {
  if (stages.length === 0) return;
  tx.update(pageStages)
    .set({ status: "stale", updatedAt: sql`(datetime('now'))` })
    .where(and(eq(pageStages.pageId, pageId), inArray(pageStages.stage, [...stages])))
    .run();
}

/**
 * A new text revision for one of the page's blocks, from the page's counter (`pages.text_seq`), which only goes up: a
 * block made again under an old number can never come back to a revision somebody read before.
 */
function nextTextRev(tx: Tx, pageId: string): number {
  const row = tx.update(pages).set({ textSeq: sql`${pages.textSeq} + 1` }).where(eq(pages.id, pageId)).returning({ seq: pages.textSeq }).get();
  if (!row) throw new Error("page not found");
  return row.seq;
}

/** What a block drawn in the Studio, or put back by an undo, comes with besides its place. */
export interface NewBlockContent {
  includeEdited?: boolean;
  sourceText?: string | null;
  translatedText?: string | null;
  style?: TextStyle | null;
  /** The named style it is lettered in. */
  styleId?: number | null;
  sourceEdited?: boolean;
  translationEdited?: boolean;
}

/** A block to insert: its kind, place, whether it is cleaned, and its content. */
export interface NewBlock {
  kind: PageBlock["kind"];
  geometry: BlockGeometry;
  include: boolean;
  content: NewBlockContent;
}

/** The page's highest block index, 0 when it has none. */
function maxBlockIdx(tx: Tx, pageId: string): number {
  return tx
    .select({ max: sql<number>`coalesce(max(${pageBlocks.idx}), 0)` })
    .from(pageBlocks)
    .where(eq(pageBlocks.pageId, pageId))
    .get()?.max ?? 0;
}

/** Inserts one block under `idx` inside a transaction (see `PageStore.insertBlock`). */
function insertBlockIn(tx: Tx, pageId: string, idx: number, { kind, geometry, include, content }: NewBlock): void {
  tx.insert(pageBlocks)
    .values({
      pageId,
      idx,
      kind,
      x: geometry.x,
      y: geometry.y,
      w: geometry.w,
      h: geometry.h,
      include,
      includeEdited: content.includeEdited ?? true,
      shapeJson: shapeToJson(geometry.shape),
      sourceText: content.sourceText ?? null,
      translatedText: content.translatedText ?? null,
      styleJson: content.style && Object.keys(content.style).length > 0 ? JSON.stringify(content.style) : null,
      styleId: content.styleId ?? null,
      // A new region changes the cleaning and the lettering; it needs translating if it came with text and no
      // translation of it
      needsRender: true,
      needsTranslate: kind === "text" && Boolean(content.sourceText?.trim()) && !content.translatedText?.trim(),
      sourceEdited: Boolean(content.sourceText?.trim()) && (content.sourceEdited ?? true),
      translationEdited: Boolean(content.translatedText?.trim()) && (content.translationEdited ?? true),
      textRev: nextTextRev(tx, pageId),
    })
    .run();
}

/** Whether two texts differ as stored text (null and "" both say nothing). */
const textDiffers = (a: string | null | undefined, b: string | null | undefined): boolean => (a ?? "") !== (b ?? "");

/** How far past its box a block's text area may reach when no bubble bounds it (as `findTextArea` floods). */
const AREA_REACH = 16;

/** The room a block's lettering takes or may take: its found area's bounds, or its box with the reach an area may have. */
function roomOf(row: { x: number; y: number; w: number; h: number; areaJson: string | null }): { x: number; y: number; w: number; h: number } {
  if (row.areaJson) {
    const { bound } = JSON.parse(row.areaJson) as StoredArea;
    return bound;
  }
  return { x: row.x - AREA_REACH, y: row.y - AREA_REACH, w: row.w + 2 * AREA_REACH, h: row.h + 2 * AREA_REACH };
}

/** Whether two rectangles share any pixel. */
function overlaps(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** Told of every edit as it is saved, while they listen: see `PageStore.onHandEdit`. */
const handEditListeners = new Set<(pageId: string) => void>();

/** Records that a person worked on the page, in the transaction that stores what they did. */
function noteHandEditIn(tx: Tx, pageId: string): void {
  noteEditUnderLock(pageId);
  for (const listener of handEditListeners) listener(pageId);
  tx.update(pages).set({ handEdited: true }).where(eq(pages.id, pageId)).run();
}

/** What one block edit stores: see `PageStore.updateBlock`. Undefined leaves a field as it is. */
export interface BlockFields {
  /** Null: not read yet. */
  sourceText?: string | null;
  translatedText?: string;
  include?: boolean;
  includeEdited?: boolean;
  style?: TextStyle | null;
  /** The named style it is lettered in; null for none. */
  styleId?: number | null;
  sourceEdited?: boolean;
  translationEdited?: boolean;
  /** Confirms the line or takes that back. */
  confirmed?: boolean;
  /** Whether the region still has to be read; left out, a source text given by hand (`sourceEdited`) clears it. */
  needsOcr?: boolean;
  /** Overrides what the stale stages and `translationEdited` say about needing a translation. */
  needsTranslate?: boolean;
  /** What the block is now: see `planBlockEdit`, which works out what else a new kind changes. */
  kind?: PageBlock["kind"];
}

/**
 * Writes one block's fields inside a transaction, with the "out of date" flags its stale stages call for. Whether the
 * block was there, and whether this made a new choice about cleaning it, newly confirmed it or chose its named style —
 * a person's work, though it may change nothing.
 */
function updateBlockIn(tx: Tx, pageId: string, idx: number, fields: BlockFields, staleStages: readonly StageName[]): { found: boolean; newChoice: boolean } {
  // The block is out of date for exactly the stages this edit makes stale; a flag already set stays set
  const needsTranslate = fields.needsTranslate ?? (fields.translationEdited ? false : staleStages.includes("translate") ? true : undefined);
  const needsRender = staleStages.includes("render") ? true : undefined;
  const current = tx
    .select({
      includeEdited: pageBlocks.includeEdited, confirmed: pageBlocks.confirmed, sourceText: pageBlocks.sourceText, translatedText: pageBlocks.translatedText,
      styleId: pageBlocks.styleId, kind: pageBlocks.kind,
    })
    .from(pageBlocks)
    .where(and(eq(pageBlocks.pageId, pageId), eq(pageBlocks.idx, idx)))
    .get();
  // A choice about cleaning newly made is a person's work, though it may change nothing yet; so is a line newly
  // confirmed, and a named style newly chosen (one that draws the block the same changes nothing to burn), which a
  // start over would lose
  const newChoice = (fields.includeEdited === true && !current?.includeEdited) || (fields.confirmed === true && current?.confirmed === false)
    || (fields.styleId !== undefined && current !== undefined && fields.styleId !== current.styleId);
  // A block of another kind leaves one clean pass for the other: what the last clean and render made of it was made
  // as the old kind (a sound effect's area is its box, a line's the bubble round it)
  const kindChanged = current !== undefined && fields.kind !== undefined && fields.kind !== current.kind;
  // New text is a new revision of it, whoever wrote it. So is a new kind: a line that became a sound effect is no line
  // of the script any more, and a writer that read it as one is refused rather than writing over it
  const textChanged = current !== undefined
    && ((fields.sourceText !== undefined && textDiffers(fields.sourceText, current.sourceText))
      || (fields.translatedText !== undefined && textDiffers(fields.translatedText, current.translatedText)) || kindChanged);
  const rows = tx
    .update(pageBlocks)
    .set({
      sourceText: fields.sourceText,
      translatedText: fields.translatedText,
      include: fields.include,
      includeEdited: fields.includeEdited,
      needsTranslate,
      needsRender,
      needsOcr: fields.needsOcr ?? (fields.sourceEdited === undefined ? undefined : false),
      sourceEdited: fields.sourceEdited,
      translationEdited: fields.translationEdited,
      confirmed: fields.confirmed,
      textRev: textChanged ? nextTextRev(tx, pageId) : undefined,
      styleJson: fields.style === undefined ? undefined : fields.style === null ? null : JSON.stringify(fields.style),
      styleId: fields.styleId,
      ...(kindChanged ? { kind: fields.kind, renderJson: null, areaJson: null, cleanJson: null } : {}),
      updatedAt: sql`(datetime('now'))`,
    })
    .where(and(eq(pageBlocks.pageId, pageId), eq(pageBlocks.idx, idx)))
    .returning({ idx: pageBlocks.idx })
    .all();
  return { found: rows.length > 0, newChoice };
}

/** Folder name of a deleted page whose cleanup is pending: `<page id>.deleting-<timestamp>`. */
const PARKED_FOLDER = /^[A-Za-z0-9-]+\.deleting-\d+$/;

/** A new finding's id (a stage gone stale or failed, a run failed), made by SQLite for each row it writes. */
const NEW_FINDING = sql`lower(hex(randomblob(8)))`;

/** Pages, their stage state and blocks. SQLite is the source of truth; the page folder only holds images. */
export class PageStore {
  static async list(limit = 100): Promise<Page[]> {
    return db.select().from(pages).orderBy(desc(pages.updatedAt)).limit(limit);
  }

  static async findById(id: string): Promise<Page | undefined> {
    return db.query.pages.findFirst({ where: eq(pages.id, id) });
  }

  /**
   * The Inbox page for an image, created if there is none. Only Inbox pages (no chapter) are reused: the same image
   * filed into chapters keeps its own page per chapter, so edits there are independent.
   *
   * `image_hash` stopped being unique in migration 0006 (an image may appear in several chapters), so two requests for
   * the same new image at the same instant can end up with two drafts. That costs a duplicate draft in the Inbox and
   * nothing more — each is a complete page — so it is left unguarded rather than serialised.
   */
  static async findOrCreate(imageHash: string, source: string): Promise<{ page: Page; created: boolean }> {
    // Loose only: a workspace's page belongs to that workspace, and must not be handed back to the extension
    // A page finalized without its original can't be redone, so it no longer stands for this image: a new one starts
    const inbox = and(eq(pages.imageHash, imageHash), isNull(pages.chapterId), isNull(pages.workspaceId), eq(pages.rawDeleted, false));
    const existing = await db.query.pages.findFirst({ where: inbox, orderBy: desc(pages.createdAt) });
    if (existing) return { page: existing, created: false };
    const [row] = await db.insert(pages).values({ id: randomUUIDv7(), imageHash, source }).returning();
    if (!row) throw new Error("failed to create page");
    return { page: row, created: true };
  }

  /** A page filed straight into a chapter (ZIP or image import); never reuses an existing page. */
  static async createInChapter(imageHash: string, source: string, chapterId: number, sortOrder: number, name: string | null): Promise<Page> {
    const [row] = await db.insert(pages).values({ id: randomUUIDv7(), imageHash, source, chapterId, sortOrder, name }).returning();
    if (!row) throw new Error("failed to create page");
    return row;
  }

  /**
   * A page appended to a Studio workspace at `sortOrder` (its import position); never reuses an existing page.
   * `originPageId` marks it as a draft copy of a chapter page, which it replaces when it is published.
   */
  static async createInWorkspace(
    imageHash: string,
    source: string,
    workspaceId: number,
    sortOrder: number,
    name: string | null,
    originPageId: string | null = null,
  ): Promise<Page> {
    const [row] = await db.insert(pages).values({ id: randomUUIDv7(), imageHash, source, workspaceId, sortOrder, name, originPageId }).returning();
    if (!row) throw new Error("failed to create page");
    return row;
  }

  /**
   * Pages for the Studio's list: the Inbox, the pages inside chapters, or both, newest first. `search` matches the
   * page name and its source. "All" is exactly the other two together, so a workspace's page filed into a chapter,
   * which "chapter" lists, is in "all" too.
   */
  static async listFiltered(options: { filed?: "inbox" | "chapter" | "all"; chapterId?: number; search?: string; limit?: number } = {}): Promise<Page[]> {
    const filters = [];
    if (options.chapterId !== undefined) filters.push(eq(pages.chapterId, options.chapterId));
    // Pages in a workspace are listed with it, not among the loose ones. A chapter-scoped query still returns them:
    // asking for a chapter's pages means all of them, wherever they are being worked on.
    else if (options.filed === "inbox") filters.push(isNull(pages.chapterId), isNull(pages.workspaceId));
    else if (options.filed === "all") filters.push(or(isNull(pages.workspaceId), isNotNull(pages.chapterId))!);
    else if (options.filed === "chapter") filters.push(isNotNull(pages.chapterId));
    const search = options.search?.trim();
    if (search) {
      const like = `%${search.replace(/[%_]/g, (char) => `\\${char}`)}%`;
      filters.push(sql`(${pages.name} LIKE ${like} ESCAPE '\\' OR ${pages.source} LIKE ${like} ESCAPE '\\')`);
    }
    return db
      .select()
      .from(pages)
      .where(filters.length > 0 ? and(...filters) : undefined)
      .orderBy(desc(pages.updatedAt))
      .limit(options.limit ?? 100);
  }

  /**
   * Copies a page's stage state and blocks onto another page, replacing whatever that one had.
   *
   * A finalized page given blocks this way — a draft published over a chapter page that was finalized — now says what
   * they say, so its transcript is made again from them: the pages after it would otherwise go on reading the old one.
   */
  static async copyStagesAndBlocks(fromId: string, toId: string): Promise<void> {
    const [stages, blocks, [source]] = await Promise.all([
      db.select().from(pageStages).where(eq(pageStages.pageId, fromId)),
      db.select().from(pageBlocks).where(eq(pageBlocks.pageId, fromId)),
      db.select({ translationNotesJson: pages.translationNotesJson }).from(pages).where(eq(pages.id, fromId)),
    ]);
    db.transaction((tx) => {
      tx.delete(pageStages).where(eq(pageStages.pageId, toId)).run();
      tx.delete(pageBlocks).where(eq(pageBlocks.pageId, toId)).run();
      for (const stage of stages) {
        tx.insert(pageStages).values({ ...stage, pageId: toId }).run();
      }
      for (const block of blocks) {
        // Revisions are the target page's own: what a reader of it saw at some revision is not this text
        tx.insert(pageBlocks).values({ ...block, pageId: toId, textRev: nextTextRev(tx, toId) }).run();
      }
      // What went with the copied translation goes with it; none clears what the target had from its own
      tx.update(pages).set({ translationNotesJson: source?.translationNotesJson ?? null }).where(eq(pages.id, toId)).run();
      const finalized = tx.select({ at: pages.finalizedAt }).from(pages).where(eq(pages.id, toId)).get()?.at != null;
      if (finalized) tx.update(pages).set({ transcriptJson: JSON.stringify(transcriptOf(blocks.map((r) => blockOfRow(r)))) }).where(eq(pages.id, toId)).run();
    });
  }

  /**
   * Pages of a chapter in reading order. Nothing stops two pages sharing a `sort_order` (appends race, imports
   * number themselves), and `created_at` is only second-precision, so the id settles any tie: the order a reader
   * sees is then always the same one.
   */
  static async listByChapter(chapterId: number): Promise<Page[]> {
    return db.select().from(pages).where(eq(pages.chapterId, chapterId)).orderBy(pages.sortOrder, pages.createdAt, pages.id);
  }

  /** The pages of several chapters at once, each chapter's in the order {@link listByChapter} gives them. */
  static async listByChapters(chapterIds: readonly number[]): Promise<Page[]> {
    if (chapterIds.length === 0) return [];
    return db.select().from(pages).where(inArray(pages.chapterId, [...chapterIds])).orderBy(pages.chapterId, pages.sortOrder, pages.createdAt, pages.id);
  }

  /**
   * The page read just before this one, by the same order as {@link listByChapter}. A loose page has none: the Inbox
   * is in no order anybody reads.
   *
   * The chapter decides when a page is in both, because filing a workspace's page gives it the chapter's numbering.
   */
  static async previousPage(id: string): Promise<Page | undefined> {
    const before = await PageStore.readBefore(id);
    return before && db.select().from(pages).where(before)
      .orderBy(desc(pages.sortOrder), desc(pages.createdAt), desc(pages.id))
      .limit(1)
      .get();
  }

  /** Every page read before this one, by the same order and with the same exceptions as {@link previousPage}: first page first. */
  static async earlierPages(id: string): Promise<Page[]> {
    const before = await PageStore.readBefore(id);
    return before ? db.select().from(pages).where(before).orderBy(pages.sortOrder, pages.createdAt, pages.id) : [];
  }

  /** What picks the pages read before this one; undefined for a page in no order. */
  private static async readBefore(id: string): Promise<SQL | undefined> {
    const page = await PageStore.findById(id);
    if (!page) return undefined;
    const siblings = page.chapterId !== null ? eq(pages.chapterId, page.chapterId)
      : page.workspaceId !== null ? eq(pages.workspaceId, page.workspaceId)
      : null;
    if (!siblings) return undefined;
    return and(siblings, sql`(${pages.sortOrder}, ${pages.createdAt}, ${pages.id}) < (${page.sortOrder}, ${page.createdAt}, ${page.id})`);
  }

  /**
   * Pages not filed into a chapter yet (extension jobs and uploads), newest first. Workspace pages are left out, as
   * in the Studio's list: they are filed with their workspace, not one at a time.
   */
  static async listInbox(): Promise<Page[]> {
    return db.select().from(pages).where(and(isNull(pages.chapterId), isNull(pages.workspaceId))).orderBy(desc(pages.createdAt));
  }

  /**
   * Every page that belongs to a chapter, oldest first and with no limit. Only the publish backfill wants this: it
   * has to consider the whole library once, rather than a page of it.
   */
  static async listAllInChapters(): Promise<Page[]> {
    return db.select().from(pages).where(isNotNull(pages.chapterId)).orderBy(pages.createdAt, pages.id);
  }

  /** How many pages each of these chapters holds. */
  static async countsByChapter(chapterIds: number[]): Promise<Map<number, number>> {
    if (chapterIds.length === 0) return new Map();
    const rows = await db
      .select({ chapterId: pages.chapterId, count: sql<number>`count(*)` })
      .from(pages)
      .where(inArray(pages.chapterId, chapterIds))
      .groupBy(pages.chapterId);
    return new Map(rows.flatMap((r) => (r.chapterId === null ? [] : [[r.chapterId, Number(r.count)] as const])));
  }

  /** Highest sort order in a chapter (0 when empty), so imports append. */
  static async maxSortOrder(chapterId: number): Promise<number> {
    const row = await db
      .select({ max: sql<number>`coalesce(max(${pages.sortOrder}), 0)` })
      .from(pages)
      .where(eq(pages.chapterId, chapterId))
      .get();
    return row?.max ?? 0;
  }

  /** Moves a page into a chapter (null = back to the Inbox), optionally renaming it. False when it doesn't exist. */
  static async filePage(id: string, fields: { chapterId?: number | null; sortOrder?: number; name?: string | null }): Promise<boolean> {
    const rows = await db
      .update(pages)
      .set({ ...fields, updatedAt: sql`(datetime('now'))` })
      .where(eq(pages.id, id))
      .returning({ id: pages.id });
    return rows.length > 0;
  }

  /** Writes a chapter's reading order from the given page ids, in one transaction. */
  static async reorderChapter(chapterId: number, orderedIds: string[]): Promise<void> {
    db.transaction((tx) => {
      orderedIds.forEach((id, index) => {
        tx.update(pages)
          .set({ sortOrder: index + 1, updatedAt: sql`(datetime('now'))` })
          .where(and(eq(pages.id, id), eq(pages.chapterId, chapterId)))
          .run();
      });
    });
  }

  static async update(id: string, data: Partial<Omit<NewPage, "id" | "imageHash" | "runFinding">>): Promise<void> {
    // A failure is the same one while the page stays failed with the same error, keeping its id — none, for one from
    // before there were ids, so a dismissal of it holds; otherwise it is a new one
    const message = data.errorMessage === undefined ? sql`${pages.errorMessage}` : sql`${data.errorMessage}`;
    const runFinding = data.status === undefined ? {}
      : data.status === "error"
        ? { runFinding: sql`CASE WHEN ${pages.status} = 'error' AND ${pages.errorMessage} IS ${message} THEN ${pages.runFinding} ELSE ${NEW_FINDING} END` }
        : { runFinding: null };
    await db.update(pages).set({ ...data, ...runFinding, updatedAt: sql`(datetime('now'))` }).where(eq(pages.id, id));
    // A failed run let stand is over once the page runs again (or is done): the next failure is a new one
    if (data.status !== undefined && data.status !== "error") await CheckStore.forgetStageChecks(id, ["run"]);
  }

  /**
   * Marks pages left queued or running by a previous server process as failed (jobs live in memory, so they
   * can't resume). Call once at boot; returns how many pages were affected.
   */
  static async failInterrupted(): Promise<number> {
    const rows = await db
      .update(pages)
      .set({ status: "error", errorMessage: "Interrupted by a server restart — run the page again", runFinding: NEW_FINDING, updatedAt: sql`(datetime('now'))` })
      .where(inArray(pages.status, ["queued", "running"]))
      .returning({ id: pages.id });
    return rows.length;
  }

  /**
   * Cleans up folders parked by DELETE /studio/api/pages/:id (`<page id>.deleting-<timestamp>`, direct entries of the
   * jobs directory only). A folder whose page row is gone is removed; one whose page row still exists (the server
   * stopped mid-delete) is renamed back so the page keeps its files. Returns how many were removed.
   */
  static async sweepDeletedPageFolders(): Promise<number> {
    let entries: string[];
    try {
      entries = await readdir(PAGE_JOBS_DIR);
    } catch {
      return 0;
    }
    const parked = entries.filter((name) => PARKED_FOLDER.test(name));
    // One folder that can't be handled must not stop the others, or the server from starting; it's retried next start
    const results = await Promise.allSettled(parked.map(async (name): Promise<"removed" | "restored" | "kept"> => {
      const pageId = name.slice(0, name.lastIndexOf(".deleting-"));
      const parkedPath = join(PAGE_JOBS_DIR, name);
      if (await PageStore.findById(pageId)) {
        // The server stopped between moving the folder aside and deleting the row: the page still exists, so its
        // files go back instead of being deleted
        if (existsSync(pageDir(pageId))) {
          log.warn({ folder: name, pageId }, "Parked folder belongs to a page that already has a folder; leaving both for manual review");
          return "kept";
        }
        await rename(parkedPath, pageDir(pageId));
        log.info({ pageId }, "Restored the folder of a page whose deletion didn't finish");
        return "restored";
      }
      await rm(parkedPath, { recursive: true, force: true });
      return "removed";
    }));
    results.forEach((result, i) => {
      if (result.status === "rejected") log.warn({ err: result.reason, folder: parked[i] }, "Couldn't clean up a deleted page's folder; will retry at next start");
    });
    return results.filter((result) => result.status === "fulfilled" && result.value === "removed").length;
  }

  /** Deletes a page row; its stages and blocks go with it (foreign keys cascade). False when it didn't exist. */
  static async deletePage(id: string): Promise<boolean> {
    const rows = await db.delete(pages).where(eq(pages.id, id)).returning({ id: pages.id });
    return rows.length > 0;
  }

  /**
   * Commits a publish: the next revision, this result recorded as the published one, and the bubbles readers get with
   * it — in one transaction, so a page can never be on a new revision with its result still counted as unpublished,
   * or with the text of the revision before.
   */
  static bumpRevision(id: string, bubbles: readonly BubbleSnapshot[]): number {
    return db.transaction((tx) => {
      const row = tx
        .update(pages)
        .set({ revision: sql`${pages.revision} + 1`, publishedSeq: sql`${pages.resultSeq}`, updatedAt: sql`(datetime('now'))` })
        .where(eq(pages.id, id))
        .returning({ revision: pages.revision })
        .get();
      if (!row) throw new Error("page not found");
      // Left over from a publish that never committed its revision; there is nothing else they could be
      tx.delete(pageBubbles).where(and(eq(pageBubbles.pageId, id), eq(pageBubbles.revision, row.revision))).run();
      for (const bubble of bubbles) tx.insert(pageBubbles).values({ ...bubble, pageId: id, revision: row.revision }).run();
      return row.revision;
    });
  }

  /**
   * Finalizes a page's row: flagged, and its blocks and stage state gone with the working files they described — in one
   * transaction, so nothing ever sees a finalized page that still claims to have stages to run.
   *
   * What its blocks said is kept as a transcript first, for the translator's context of the pages after it. A page
   * finalized already (and now losing its original too) has no blocks left to say it, so its transcript stays as it is.
   */
  static markFinalized(id: string, rawDeleted: boolean): void {
    db.transaction((tx) => {
      const finalized = tx.select({ at: pages.finalizedAt }).from(pages).where(eq(pages.id, id)).get()?.at != null;
      const transcript = finalized ? undefined : JSON.stringify(transcriptOf(tx.select().from(pageBlocks).where(eq(pageBlocks.pageId, id)).all().map((r) => blockOfRow(r))));
      tx.update(pages)
        .set({ finalizedAt: sql`(datetime('now'))`, rawDeleted, handEdited: false, transcriptJson: transcript, updatedAt: sql`(datetime('now'))` })
        .where(eq(pages.id, id))
        .run();
      tx.delete(pageBlocks).where(eq(pageBlocks.pageId, id)).run();
      tx.delete(pageStages).where(eq(pageStages.pageId, id)).run();
      // The published bubbles stay — they are what readers study and search, and they can't be rebuilt now — but
      // only the current publish's: the older ones went with the snapshots a rollback would have needed
      tx.delete(pageBubbles)
        .where(and(eq(pageBubbles.pageId, id), sql`${pageBubbles.revision} < (SELECT ${pages.revision} FROM ${pages} WHERE ${pages.id} = ${id})`))
        .run();
    });
  }

  /** A finalized page (original kept) being redone: it is a working page again, and its blocks say what it says. */
  static async clearFinalized(id: string): Promise<void> {
    await db.update(pages).set({ finalizedAt: null, transcriptJson: null, updatedAt: sql`(datetime('now'))` }).where(eq(pages.id, id));
  }

  /**
   * What a page said, for the translator's context of the pages after it: its transcript once it is finalized, and its
   * blocks while it is worked on. Undefined for a finalized page that has no transcript (finalized before one was kept).
   */
  private static async sayings(page: Page): Promise<{ blocks: PageBlock[] } | { transcript: TranscriptLine[] } | undefined> {
    if (page.finalizedAt !== null) return page.transcriptJson ? { transcript: JSON.parse(page.transcriptJson) as TranscriptLine[] } : undefined;
    return { blocks: (await PageStore.readJob(page.id))?.blocks ?? [] };
  }

  /** Pages whose publish state was never recorded: every page of a library from before it was, and none after. */
  static async listUnrecordedPublishState(): Promise<Page[]> {
    return db.select().from(pages).where(isNull(pages.publishedSeq)).all();
  }

  /** result.png changed (rendered, rolled back, copied onto): its content is new until it is published. */
  static async noteResultChanged(id: string): Promise<void> {
    await db.update(pages).set({ resultSeq: sql`${pages.resultSeq} + 1` }).where(eq(pages.id, id));
  }

  /**
   * Records this page's current result as published without a publish of its own: a draft whose work was just
   * published over its chapter page, or a copy made of something already published.
   */
  static async markResultPublished(id: string): Promise<void> {
    await db.update(pages).set({ publishedSeq: sql`${pages.resultSeq}` }).where(eq(pages.id, id));
  }

  // ── Stages ─────────────────────────────────────────────────────────────────

  static async listStages(pageId: string): Promise<PageStageRow[]> {
    return db.select().from(pageStages).where(eq(pageStages.pageId, pageId));
  }

  static async setStage(pageId: string, stage: StageName, status: StageStatus, errorMessage: string | null = null): Promise<void> {
    const values = { status, file: STAGE_FILES[stage], errorMessage, updatedAt: sql`(datetime('now'))` };
    const finding = status === "fresh" ? null : NEW_FINDING;
    // Stale or failed as it already was: the same finding, with its id as it is (none, for one from before there were
    // ids, so a dismissal of it holds); from anything else, a new one
    const kept = status === "fresh" ? null
      : sql`CASE WHEN ${pageStages.status} = ${status} AND ${pageStages.errorMessage} IS ${errorMessage} THEN ${pageStages.finding} ELSE ${NEW_FINDING} END`;
    await db
      .insert(pageStages)
      .values({ pageId, stage, ...values, finding })
      .onConflictDoUpdate({ target: [pageStages.pageId, pageStages.stage], set: { ...values, finding: kept } });
    // A stale or failed stage let stand is over once it is fresh: when it goes stale again, that is a new finding
    if (status === "fresh") await CheckStore.forgetStageChecks(pageId, [stage]);
  }

  /** Marks stages that already ran as stale, e.g. `render` after a translation was edited. */
  static async markStale(pageId: string, stages: StageName[]): Promise<void> {
    await db
      .update(pageStages)
      .set({
        status: "stale",
        finding: sql`CASE WHEN ${pageStages.status} = 'stale' THEN ${pageStages.finding} ELSE ${NEW_FINDING} END`,
        updatedAt: sql`(datetime('now'))`,
      })
      .where(and(eq(pageStages.pageId, pageId), inArray(pageStages.stage, stages)));
  }

  /**
   * Asks for the page's machine translations again — after the series' notes or glossary changed, say: each text block
   * a run translates (included, with Japanese, its English not typed by a person) waits for translation again, and the
   * translate stage goes out of date, so the next run translates them and letters the page anew. How many were asked.
   */
  static askTranslationAgain(pageId: string): number {
    return db.transaction((tx) => {
      // Blank as the pipeline judges it (JavaScript's trim: tabs, line breaks, full-width spaces), so what is counted
      // here is what a run will translate
      const wanted = tx.select({ idx: pageBlocks.idx, sourceText: pageBlocks.sourceText }).from(pageBlocks)
        .where(and(eq(pageBlocks.pageId, pageId), eq(pageBlocks.kind, "text"), eq(pageBlocks.include, true), eq(pageBlocks.translationEdited, false)))
        .all()
        .filter((row) => Boolean(row.sourceText?.trim()))
        .map((row) => row.idx);
      if (wanted.length === 0) return 0;
      tx.update(pageBlocks)
        .set({ needsTranslate: true, updatedAt: sql`(datetime('now'))` })
        .where(and(eq(pageBlocks.pageId, pageId), inArray(pageBlocks.idx, wanted)))
        .run();
      markStaleIn(tx, pageId, ["translate"]);
      return wanted.length;
    });
  }

  /** Records that a person worked on the page, for work that isn't in its blocks (a painted mask, a re-cleaned area). */
  static async noteHandEdit(pageId: string): Promise<void> {
    db.transaction((tx) => noteHandEditIn(tx, pageId));
  }

  /**
   * Calls `listener` with the page of every edit made by hand from now on, starting with those noted already whose maker
   * still holds the page: they end after now, whatever came first. Returns how to stop.
   */
  static onHandEdit(listener: (pageId: string) => void): () => void {
    handEditListeners.add(listener);
    for (const pageId of pagesBeingEdited()) listener(pageId);
    return () => void handEditListeners.delete(listener);
  }

  /** Drops all stage state, before a page is run from scratch. */
  static async clearStages(pageId: string): Promise<void> {
    await db.delete(pageStages).where(eq(pageStages.pageId, pageId));
    await CheckStore.forgetStageChecks(pageId, "all");
  }

  // ── Blocks ─────────────────────────────────────────────────────────────────

  /** The page as the pipeline sees it, or null before `detect` has stored any blocks. */
  static async readJob(pageId: string): Promise<PageJob | null> {
    const page = await PageStore.findById(pageId);
    if (!page || page.width === 0) return null;
    // The blocks and their styles' looks in one transaction: a style deleted between the two reads would leave a block
    // naming it with no look to letter in
    const { rows, looks } = db.transaction((tx) => {
      const rows = tx.select().from(pageBlocks).where(eq(pageBlocks.pageId, pageId)).orderBy(pageBlocks.idx).all();
      const ids = [...new Set(rows.flatMap((r) => (r.styleId === null ? [] : [r.styleId])))];
      const styles = ids.length === 0 ? [] : tx.select({ id: textStyles.id, styleJson: textStyles.styleJson }).from(textStyles).where(inArray(textStyles.id, ids)).all();
      return { rows, looks: new Map(styles.map((style) => [style.id, lookOf(JSON.parse(style.styleJson) as TextStyle)])) };
    });
    return {
      source: page.source,
      width: page.width,
      height: page.height,
      blocks: rows.map((r) => blockOfRow(r, looks)),
    };
  }

  /**
   * Replaces the page's blocks and size in one transaction. A block keeps its text revision only when it is the same
   * block (same number, kind and box) saying the same thing; any other — new text from a run, or a block detection
   * made again — gets a new one.
   */
  static writeJob(pageId: string, job: PageJob): void {
    db.transaction((tx) => {
      tx.update(pages)
        .set({ width: job.width, height: job.height, updatedAt: sql`(datetime('now'))` })
        .where(eq(pages.id, pageId))
        .run();
      const before = new Map(tx.select().from(pageBlocks).where(eq(pageBlocks.pageId, pageId)).all().map((row) => [row.idx, row]));
      const revOf = (b: PageBlock): number => {
        const old = before.get(b.id);
        const same = old !== undefined && old.kind === b.kind && old.x === b.x && old.y === b.y && old.w === b.w && old.h === b.h
          && !textDiffers(old.sourceText, b.source_text) && !textDiffers(old.translatedText, b.translated_text);
        return same ? old.textRev : nextTextRev(tx, pageId);
      };
      const revs = job.blocks.map(revOf);
      tx.delete(pageBlocks).where(eq(pageBlocks.pageId, pageId)).run();
      if (job.blocks.length === 0) return;
      // A style deleted while the job was out (a run holds it for a while) has given its look to its blocks, as it was
      // when the style went. The block keeps what the deletion stored, which may be a look edited since the job read
      // it; only a block the deletion didn't find takes the look it was read with
      const named = [...new Set(job.blocks.flatMap((b) => (b.style_id === undefined ? [] : [b.style_id])))];
      const present = new Set(named.length === 0 ? [] : tx.select({ id: textStyles.id }).from(textStyles).where(inArray(textStyles.id, named)).all().map((r) => r.id));
      const lettering = (b: PageBlock): { styleId: number | null; styleJson: string | null } => {
        if (b.style_id === undefined || present.has(b.style_id)) return { styleId: b.style_id ?? null, styleJson: b.style ? JSON.stringify(b.style) : null };
        const stored = before.get(b.id);
        if (stored && stored.kind === b.kind) return { styleId: stored.styleId, styleJson: stored.styleJson };
        const style = bakeStyle(b.named_style, b.style);
        return { styleId: null, styleJson: style ? JSON.stringify(style) : null };
      };
      tx.insert(pageBlocks)
        .values(job.blocks.map((b, i) => ({
          ...lettering(b),
          pageId,
          idx: b.id,
          kind: b.kind,
          x: b.x,
          y: b.y,
          w: b.w,
          h: b.h,
          include: b.include,
          includeEdited: b.include_edited ?? null,
          sourceText: b.source_text,
          translatedText: b.translated_text,
          renderJson: b.render ? JSON.stringify(b.render) : null,
          shapeJson: shapeToJson(b.shape),
          areaJson: b.area ? JSON.stringify(b.area) : null,
          cleanJson: b.clean ? JSON.stringify(b.clean) : null,
          needsTranslate: b.needs_translate ?? false,
          needsRender: b.needs_render ?? false,
          needsOcr: b.needs_ocr ?? false,
          sourceEdited: b.source_edited ?? false,
          translationEdited: b.translation_edited ?? null,
          confirmed: b.confirmed ?? false,
          textRev: revs[i] ?? 0,
        })))
        .run();
    });
  }

  /**
   * Sets one block's source text, translation, include-in-cleaning flag and/or lettering style (null clears it), and
   * marks `staleStages` stale in the same transaction. False (and nothing marked) when the block doesn't exist.
   *
   * `sourceEdited` / `translationEdited` say who the text belongs to from now on, and are given only with a text that
   * changed. A source text somebody typed needs no reading, and a translation somebody typed needs no translating: it
   * answers the source text as it is now. A changed `include` belongs to a person in the same way.
   *
   * `confirmed` sets or takes back the line's confirmation from the chapter's script; the caller decides it, since only
   * the caller knows whether the text changed. A new confirmation is a person's work, though it outdates nothing.
   */
  static async updateBlock(
    pageId: string,
    idx: number,
    fields: BlockFields,
    staleStages: readonly StageName[] = [],
  ): Promise<boolean> {
    return db.transaction((tx) => {
      const written = updateBlockIn(tx, pageId, idx, fields, staleStages);
      if (!written.found) return false;
      markStaleIn(tx, pageId, staleStages);
      // A field saved back as it was outdates nothing, and is no work to lose
      if (staleStages.length > 0 || written.newChoice) noteHandEditIn(tx, pageId);
      return true;
    });
  }

  /**
   * Several blocks of one page edited at once, as `updateBlock` would edit each (a chapter-wide replace): all of them
   * and the stages they outdate commit together, or nothing does. False, with nothing written, when a block is missing.
   */
  static async updateBlocks(
    pageId: string,
    edits: readonly { idx: number; fields: BlockFields; staleStages: readonly StageName[] }[],
  ): Promise<boolean> {
    return db.transaction((tx) => {
      // Every block is checked before any is written, so a missing one leaves the page as it was
      const present = new Set(tx
        .select({ idx: pageBlocks.idx })
        .from(pageBlocks)
        .where(eq(pageBlocks.pageId, pageId))
        .all()
        .map((row) => row.idx));
      if (edits.some((edit) => !present.has(edit.idx))) return false;
      const stale = new Set<StageName>();
      let handEdit = false;
      for (const edit of edits) {
        const written = updateBlockIn(tx, pageId, edit.idx, edit.fields, edit.staleStages);
        for (const stage of edit.staleStages) stale.add(stage);
        handEdit ||= edit.staleStages.length > 0 || written.newChoice;
      }
      markStaleIn(tx, pageId, [...stale]);
      if (handEdit) noteHandEditIn(tx, pageId);
      return true;
    });
  }

  /**
   * Adds a block drawn in the Studio with the next free index and marks `staleStages` stale, all in one transaction.
   * Text it comes with counts as written by a person, and so does what `include` says, unless the caller knows better
   * (undoing a delete does). Returns
   * the new index. Call under the page lock.
   */
  static async insertBlock(
    pageId: string,
    kind: PageBlock["kind"],
    geometry: BlockGeometry,
    include = true,
    content: NewBlockContent = {},
    staleStages: readonly StageName[] = [],
  ): Promise<number> {
    return db.transaction((tx) => {
      const idx = maxBlockIdx(tx, pageId) + 1;
      insertBlockIn(tx, pageId, idx, { kind, geometry, include, content });
      markStaleIn(tx, pageId, staleStages);
      noteHandEditIn(tx, pageId);
      return idx;
    });
  }

  /**
   * Puts deleted blocks back (undoing a delete of several), all in one transaction. Each goes back under the index it
   * had while that is free, so a block keeps its number through a delete and its undo; one whose index has been
   * taken meanwhile gets a new one above every index the page has or these blocks ask for, so no two of them can
   * end up under one number. Returns their indices, in the order given. Call under the page lock.
   */
  static async restoreBlocks(
    pageId: string,
    blocks: readonly (NewBlock & { idx: number })[],
    staleStages: readonly StageName[] = [],
  ): Promise<number[]> {
    return db.transaction((tx) => {
      const taken = new Set(tx.select({ idx: pageBlocks.idx }).from(pageBlocks).where(eq(pageBlocks.pageId, pageId)).all().map((row) => row.idx));
      let fresh = Math.max(0, ...taken, ...blocks.map((block) => block.idx));
      const indices = blocks.map((block) => {
        const idx = taken.has(block.idx) ? ++fresh : block.idx;
        taken.add(idx);
        insertBlockIn(tx, pageId, idx, block);
        return idx;
      });
      markStaleIn(tx, pageId, staleStages);
      noteHandEditIn(tx, pageId);
      return indices;
    });
  }

  /**
   * Moves / resizes / reshapes a block (its previous render no longer applies) and marks `staleStages` stale in the
   * same transaction. False (and nothing marked) when the block doesn't exist.
   */
  static async updateBlockGeometry(pageId: string, idx: number, geometry: BlockGeometry, staleStages: readonly StageName[] = []): Promise<boolean> {
    return db.transaction((tx) => {
      const rows = tx
        .update(pageBlocks)
        .set({
          x: geometry.x,
          y: geometry.y,
          w: geometry.w,
          h: geometry.h,
          shapeJson: shapeToJson(geometry.shape),
          renderJson: null,
          areaJson: null,
          // Moved or reshaped: its lettering has to be placed and burned again
          needsRender: true,
          // …and, when its text is read from the page at all, read from where it is now
          needsOcr: staleStages.includes("ocr") ? true : undefined,
          updatedAt: sql`(datetime('now'))`,
        })
        .where(and(eq(pageBlocks.pageId, pageId), eq(pageBlocks.idx, idx)))
        .returning({ idx: pageBlocks.idx })
        .all();
      if (rows.length === 0) return false;
      markStaleIn(tx, pageId, staleStages);
      noteHandEditIn(tx, pageId);
      return true;
    });
  }

  /** Removes a block and marks `staleStages` stale in the same transaction. False (and nothing marked) when it doesn't exist. */
  static async deleteBlock(pageId: string, idx: number, staleStages: readonly StageName[] = []): Promise<boolean> {
    return PageStore.deleteBlocks(pageId, [idx], staleStages);
  }

  /**
   * Removes several blocks and marks `staleStages` stale, all in one transaction. False, with nothing removed, when
   * any of them doesn't exist.
   */
  static async deleteBlocks(pageId: string, idxs: readonly number[], staleStages: readonly StageName[] = []): Promise<boolean> {
    return db.transaction((tx) => {
      const wanted = [...new Set(idxs)];
      const rows = tx
        .select({ idx: pageBlocks.idx })
        .from(pageBlocks)
        .where(and(eq(pageBlocks.pageId, pageId), inArray(pageBlocks.idx, wanted)))
        .all();
      if (wanted.length === 0 || rows.length !== wanted.length) return false;
      // The areas of the blocks beside them were found with them there, and cut where they met: found again without them,
      // those blocks get back the room the gone ones took. The Studio finds missing areas again by itself
      const gone = tx.select().from(pageBlocks).where(and(eq(pageBlocks.pageId, pageId), inArray(pageBlocks.idx, wanted))).all().map(roomOf);
      const overlapping = tx.select().from(pageBlocks).where(and(eq(pageBlocks.pageId, pageId), notInArray(pageBlocks.idx, wanted))).all()
        .filter((row) => row.areaJson !== null && gone.some((box) => overlaps(box, roomOf(row))))
        .map((row) => row.idx);
      if (overlapping.length > 0) {
        tx.update(pageBlocks)
          .set({ areaJson: null, renderJson: null, needsRender: true, updatedAt: sql`(datetime('now'))` })
          .where(and(eq(pageBlocks.pageId, pageId), inArray(pageBlocks.idx, overlapping)))
          .run();
      }
      tx.delete(pageBlocks).where(and(eq(pageBlocks.pageId, pageId), inArray(pageBlocks.idx, wanted))).run();
      markStaleIn(tx, pageId, staleStages);
      noteHandEditIn(tx, pageId);
      return true;
    });
  }

  /** Pipeline storage backed by this store, so every stage writes straight to SQLite. */
  static repository(pageId: string): JobRepository {
    return {
      read: () => PageStore.readJob(pageId),
      write: async (job) => PageStore.writeJob(pageId, job),
      resultChanged: () => PageStore.noteResultChanged(pageId),
      tuning: () => PageStore.tuning(pageId),
      previousLines: async () => {
        const previous = await PageStore.previousPage(pageId);
        const said = previous && (await PageStore.sayings(previous));
        if (!said) return [];
        return "transcript" in said ? transcriptSpokenLines(said.transcript) : pageSpokenLines(said.blocks);
      },
      earlierLines: async () => {
        const lines: TranslatedLine[][] = [];
        for (const page of await PageStore.earlierPages(pageId)) {
          const said = await PageStore.sayings(page);
          lines.push(!said ? [] : "transcript" in said ? transcriptLines(said.transcript) : pageLines(said.blocks));
        }
        return lines;
      },
      seriesNotes: async () => {
        const seriesId = await SeriesNotesStore.seriesOfPage(pageId);
        return seriesId === null ? null : SeriesNotesStore.read(seriesId);
      },
      recordSent: (sent) => PageStore.setSentNotes(pageId, sent),
    };
  }

  /** Keeps what went with the page's latest translation besides its lines; null forgets it (see `translationNotesJson`). */
  static async setSentNotes(pageId: string, sent: SentNotes | null): Promise<void> {
    await db.update(pages).set({ translationNotesJson: sent ? JSON.stringify(sent) : null }).where(eq(pages.id, pageId));
  }

  /** What went with the latest translation of a page already read, or null; one kept in another shape reads as none. */
  static sentNotesOf(page: Pick<Page, "translationNotesJson">): SentNotes | null {
    if (!page.translationNotesJson) return null;
    try {
      const sent = JSON.parse(page.translationNotesJson) as Partial<SentNotes> | null;
      if (!sent || !Array.isArray(sent.glossary) || !Array.isArray(sent.dictionary)) return null;
      // Maybes were recorded from when they were sent; a page translated before has none
      return Array.isArray(sent.related) && sent.related.length > 0
        ? { glossary: sent.glossary, dictionary: sent.dictionary, related: sent.related }
        : { glossary: sent.glossary, dictionary: sent.dictionary };
    } catch {
      return null;
    }
  }

  /** The page's threshold overrides; empty (every default) for a page nobody tuned, or one that doesn't exist. */
  static async tuning(pageId: string): Promise<PageTuning> {
    const row = await db.select({ json: pages.tuningJson }).from(pages).where(eq(pages.id, pageId)).get();
    return PageStore.tuningOf({ tuningJson: row?.json ?? null });
  }

  /** The overrides held by a page row already read. */
  static tuningOf(page: Pick<Page, "tuningJson">): PageTuning {
    return page.tuningJson ? (JSON.parse(page.tuningJson) as PageTuning) : {};
  }

  /**
   * Stores the page's overrides — none left stored as null, so a later change of default reaches it — and marks
   * `staleStages` stale, in one transaction. Call under the page lock.
   */
  static async setTuning(pageId: string, tuning: PageTuning, staleStages: readonly StageName[] = []): Promise<void> {
    db.transaction((tx) => {
      tx.update(pages)
        .set({ tuningJson: Object.keys(tuning).length > 0 ? JSON.stringify(tuning) : null, updatedAt: sql`(datetime('now'))` })
        .where(eq(pages.id, pageId))
        .run();
      markStaleIn(tx, pageId, staleStages);
    });
  }
}
