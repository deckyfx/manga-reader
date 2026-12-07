/**
 * Find and replace over a chapter's (or a workspace's) pages, in two steps: a preview lists every block whose text
 * would change and to what, and the apply makes the changes the person kept, as ordinary block edits.
 *
 * The apply is given what each text said when it was previewed and works the replacement out again from the text as it
 * is now. A text that changed meanwhile is left alone and reported, so the apply never writes something the preview
 * didn't show.
 */
import type { Page } from "@/db/schema";
import { childLogger } from "@/lib/logger";
import { withPageLock } from "@/queue/page-queue";
import { planBlockEdit, type BlockEdit } from "@/services/block-edit";
import { editablePage } from "@/services/page-editable";
import type { PageBlock } from "@/services/page-pipeline";
import { MAX_BLOCK_TEXT, replaceAllMatches, type FindQuery } from "@/shared/find-replace";
import { ChapterStore } from "@/stores/library-store";
import { PageStore, type BlockFields, type StageName } from "@/stores/page-store";
import { WorkspaceStore } from "@/stores/workspace-store";

const log = childLogger("find-replace");

/** Which text of a block: its translation (the lettering, for a sound effect) or the source text read from the page. */
export type FindField = "translation" | "source";

export const FIND_FIELDS = ["translation", "source"] as const satisfies readonly FindField[];

/** The pages searched: a chapter's, or a workspace's. */
export type FindScope = { chapterId: number } | { workspaceId: number };

/** One block's text that would change. */
export interface FindMatch {
  page_id: string;
  /** The page's place in the chapter or workspace, from 1. */
  page_number: number;
  page_name: string | null;
  block_id: number;
  kind: string;
  field: FindField;
  before: string;
  after: string;
  /** How many times the text matched. */
  count: number;
}

/** A page, or a block's text, left out of the preview, and why. */
export interface FindSkip {
  page_id: string;
  page_number: number;
  block_id: number | null;
  field: FindField | null;
  reason: string;
}

/** A change the person kept from the preview: which text, and what it said then. */
export interface ReplaceChange {
  page_id: string;
  block_id: number;
  field: FindField;
  before: string;
}

/** A kept change that wasn't made, and why. */
export interface ReplaceConflict {
  page_id: string;
  block_id: number;
  field: FindField;
  reason: string;
}

/** What the apply did: the texts it changed and the ones it left. */
export interface ReplaceResult {
  applied: { page_id: string; block_id: number; field: FindField }[];
  conflicts: ReplaceConflict[];
}

const textOf = (block: PageBlock, field: FindField): string =>
  (field === "translation" ? block.translated_text : block.source_text) ?? "";

const TOO_LONG = `the result would be longer than ${MAX_BLOCK_TEXT} characters`;

/** The scope's pages in reading order, or null when the chapter or workspace doesn't exist. */
export async function scopePages(scope: FindScope): Promise<Page[] | null> {
  if ("chapterId" in scope) {
    if (!(await ChapterStore.findById(scope.chapterId))) return null;
    return PageStore.listByChapter(scope.chapterId);
  }
  if (!(await WorkspaceStore.findById(scope.workspaceId))) return null;
  return WorkspaceStore.pages(scope.workspaceId);
}

/**
 * Every text in these pages the query would change. Pages that can't be edited (finalized, being translated, about to
 * start over) aren't searched, and are listed with the reason.
 */
export async function previewReplace(pages: Page[], query: FindQuery, fields: readonly FindField[]): Promise<{ matches: FindMatch[]; skipped: FindSkip[] }> {
  const matches: FindMatch[] = [];
  const skipped: FindSkip[] = [];
  for (const [index, page] of pages.entries()) {
    const pageNumber = index + 1;
    const check = await editablePage(page.id);
    if ("code" in check) {
      skipped.push({ page_id: page.id, page_number: pageNumber, block_id: null, field: null, reason: check.error });
      continue;
    }
    const blocks = (await PageStore.readJob(page.id))?.blocks ?? [];
    for (const block of blocks) {
      for (const field of fields) {
        const before = textOf(block, field);
        const { text: after, count } = replaceAllMatches(before, query);
        if (count === 0 || after === before) continue;
        if (after.length > MAX_BLOCK_TEXT) {
          skipped.push({ page_id: page.id, page_number: pageNumber, block_id: block.id, field, reason: TOO_LONG });
          continue;
        }
        matches.push({ page_id: page.id, page_number: pageNumber, page_name: page.name, block_id: block.id, kind: block.kind, field, before, after, count });
      }
    }
  }
  return { matches, skipped };
}

/**
 * Makes the kept changes, page by page under each page's lock. A page's changes are stored together, as the block
 * edit route would store each one: the same stages outdated and the same texts marked as written by hand.
 */
export async function applyReplace(pages: Page[], query: FindQuery, changes: readonly ReplaceChange[]): Promise<ReplaceResult> {
  const result: ReplaceResult = { applied: [], conflicts: [] };
  const inScope = new Set(pages.map((page) => page.id));
  const byPage = new Map<string, ReplaceChange[]>();
  const seen = new Set<string>();
  for (const change of changes) {
    // The same text twice would be replaced twice: the second time, on the result of the first
    const key = `${change.page_id}:${change.block_id}:${change.field}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!inScope.has(change.page_id)) {
      result.conflicts.push({ ...pick(change), reason: "the page isn't in this chapter" });
      continue;
    }
    byPage.set(change.page_id, [...(byPage.get(change.page_id) ?? []), change]);
  }

  for (const [pageId, pageChanges] of byPage) {
    // A page that fails is reported with its changes, and the pages before and after it still count: a request that
    // failed as a whole would hide the pages it had already changed from the Studio, which forgets an open page's
    // undo steps only for pages it is told were changed. A page's changes commit together, so a failed one has none.
    try {
      const page = await replaceOnPage(pageId, pageChanges, query);
      result.applied.push(...page.applied);
      result.conflicts.push(...page.conflicts);
    } catch (err) {
      const reason = `couldn't be saved: ${err instanceof Error ? err.message : String(err)}`;
      log.warn({ pageId, err }, "find and replace failed on a page");
      for (const change of pageChanges) result.conflicts.push({ ...pick(change), reason });
    }
  }
  return result;
}

/** The kept changes on one page, under its lock; all of them are stored together, or none is. */
function replaceOnPage(pageId: string, pageChanges: readonly ReplaceChange[], query: FindQuery): Promise<ReplaceResult> {
  return withPageLock(pageId, async () => {
    const out: ReplaceResult = { applied: [], conflicts: [] };
    const check = await editablePage(pageId);
    if ("code" in check) {
      for (const change of pageChanges) out.conflicts.push({ ...pick(change), reason: check.error });
      return out;
    }
    const blocks = (await PageStore.readJob(pageId))?.blocks ?? [];
    const edits = new Map<number, { block: PageBlock; edit: BlockEdit; fields: FindField[] }>();
    for (const change of pageChanges) {
      const block = blocks.find((b) => b.id === change.block_id);
      const conflict = (reason: string) => out.conflicts.push({ ...pick(change), reason });
      if (!block) {
        conflict("the block is gone");
        continue;
      }
      const current = textOf(block, change.field);
      if (current !== change.before) {
        conflict("the text changed after the preview");
        continue;
      }
      const after = replaceAllMatches(current, query).text;
      if (after === current) {
        conflict("the text no longer matches");
        continue;
      }
      if (after.length > MAX_BLOCK_TEXT) {
        conflict(TOO_LONG);
        continue;
      }
      const entry = edits.get(block.id) ?? { block, edit: {}, fields: [] };
      if (change.field === "translation") entry.edit.translated_text = after;
      else entry.edit.source_text = after;
      entry.fields.push(change.field);
      edits.set(block.id, entry);
    }
    if (edits.size === 0) return out;
    const planned: { idx: number; fields: BlockFields; staleStages: StageName[] }[] = [];
    for (const { block, edit } of edits.values()) {
      // A replaced translation doesn't answer a source text the same replace changed
      const { fields, stale } = planBlockEdit(block, edit, { translationAnswersSource: false });
      planned.push({ idx: block.id, fields, staleStages: stale });
    }
    if (!(await PageStore.updateBlocks(pageId, planned))) {
      for (const { block, fields } of edits.values()) {
        for (const field of fields) out.conflicts.push({ page_id: pageId, block_id: block.id, field, reason: "the block is gone" });
      }
      return out;
    }
    for (const { block, fields } of edits.values()) {
      for (const field of fields) out.applied.push({ page_id: pageId, block_id: block.id, field });
    }
    return out;
  });
}

const pick = (change: ReplaceChange) => ({ page_id: change.page_id, block_id: change.block_id, field: change.field });
