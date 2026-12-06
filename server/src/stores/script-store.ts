/**
 * The reads behind a chapter's script: every text block of a set of pages at once, and what the rest of a series
 * already translated. One query each, whatever the number of pages, so a long chapter costs what a short one does.
 */
import { and, eq, inArray, isNotNull, ne, or } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, pageBlocks, pages, workspaces, type PageBlockRow } from "@/db/schema";

/** What the script shows of a block. */
export type ScriptBlockRow = Pick<
  PageBlockRow,
  "pageId" | "idx" | "x" | "y" | "w" | "h" | "include" | "sourceText" | "translatedText" | "needsTranslate" | "sourceEdited" | "translationEdited" | "confirmed" | "textRev"
>;

/** A line translated elsewhere in a series. */
export interface SeriesLineRow {
  pageId: string;
  sourceText: string | null;
  translatedText: string | null;
  confirmed: boolean;
}

export class ScriptStore {
  /** The text blocks of these pages, in no particular order: the caller puts them in reading order. */
  static async textBlocks(pageIds: string[]): Promise<ScriptBlockRow[]> {
    if (pageIds.length === 0) return [];
    return db
      .select({
        pageId: pageBlocks.pageId,
        idx: pageBlocks.idx,
        x: pageBlocks.x,
        y: pageBlocks.y,
        w: pageBlocks.w,
        h: pageBlocks.h,
        include: pageBlocks.include,
        sourceText: pageBlocks.sourceText,
        translatedText: pageBlocks.translatedText,
        needsTranslate: pageBlocks.needsTranslate,
        sourceEdited: pageBlocks.sourceEdited,
        translationEdited: pageBlocks.translationEdited,
        confirmed: pageBlocks.confirmed,
        textRev: pageBlocks.textRev,
      })
      .from(pageBlocks)
      .where(and(inArray(pageBlocks.pageId, pageIds), eq(pageBlocks.kind, "text")));
  }

  /**
   * Every translated text block of a series: the pages filed into its chapters, and the Studio pages being worked on
   * for them (drafts sent to the Studio, workspaces filed into a chapter). Finalized pages kept no blocks, so they say
   * nothing here.
   */
  static async seriesLines(seriesId: number): Promise<SeriesLineRow[]> {
    const seriesChapters = db.select({ id: chapters.id }).from(chapters).where(eq(chapters.seriesId, seriesId));
    const seriesWorkspaces = db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.chapterId, seriesChapters));
    const seriesPages = db
      .select({ id: pages.id })
      .from(pages)
      .where(or(inArray(pages.chapterId, seriesChapters), inArray(pages.workspaceId, seriesWorkspaces)));
    return db
      .select({
        pageId: pageBlocks.pageId,
        sourceText: pageBlocks.sourceText,
        translatedText: pageBlocks.translatedText,
        confirmed: pageBlocks.confirmed,
      })
      .from(pageBlocks)
      .where(and(
        inArray(pageBlocks.pageId, seriesPages),
        eq(pageBlocks.kind, "text"),
        isNotNull(pageBlocks.translatedText),
        ne(pageBlocks.translatedText, ""),
      ));
  }
}
