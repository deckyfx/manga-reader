/**
 * The page summary every Studio list shows (the page list, a workspace's pages), shared by the Studio plugins.
 */
import { t } from "elysia";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@/db/schema";
import { hasUnpublishedEdits, publishedFile } from "@/services/page-history";
import { pageDir, STAGE_FILES } from "@/stores/page-store";
import { appliedSfxLevel } from "@/services/page-stages";
import { SFX_LEVELS } from "@/shared/sfx-level";

export const PageLocationSchema = t.Object({
  series_id: t.Integer(),
  series_title: t.String(),
  chapter_id: t.Integer(),
  chapter_title: t.String(),
  chapter_number: t.Nullable(t.String()),
  index: t.Integer(),
  total: t.Integer(),
});

export const PageSummary = t.Object({
  id: t.String(),
  source: t.String(),
  width: t.Integer(),
  height: t.Integer(),
  status: t.String(),
  error: t.Nullable(t.String()),
  /** How its sound effects were cleaned; null when no run has decided that. */
  sfx_level: t.Nullable(t.UnionEnum(SFX_LEVELS)),
  revision: t.Integer(),
  created_at: t.String(),
  updated_at: t.String(),
  has_result: t.Boolean(),
  /** Moves whenever result.png is written (a burn, a rollback, a lock, a draft published over it): its version, for caches. */
  result_seq: t.Integer(),
  /** Published at least once: this is the version readers get. */
  published: t.Boolean(),
  /** The current burn is newer than the last publish, so readers can't see it yet. */
  has_edits: t.Boolean(),
  /** Chapter the page belongs to; null = Inbox. */
  chapter_id: t.Nullable(t.Integer()),
  name: t.Nullable(t.String()),
  /** Studio workspace the page is in; null = loose. */
  workspace_id: t.Nullable(t.Integer()),
  /** For a draft copy of a chapter page: the page it replaces when published. */
  origin_page_id: t.Nullable(t.String()),
  /** Finalized: its working files, stages and blocks were removed, keeping the final image. */
  finalized: t.Boolean(),
  /** Its original is still there, so a finalized page can be redone. */
  raw_kept: t.Boolean(),
  /** Locked: nothing changes it — no run, no edit — until it is unlocked. */
  locked: t.Boolean(),
  /** Series, chapter and reading position, for pages filed into a chapter. */
  location: t.Optional(t.Nullable(PageLocationSchema)),
  /** The workspace it is worked on in: its own, or the one holding a draft of it. The page list only. */
  worked_in: t.Optional(t.Nullable(t.Object({ id: t.Integer(), name: t.String() }))),
});

/** A page row as the Studio lists it (without its location, which callers look up in bulk). */
export function toSummary(page: Page) {
  return {
    id: page.id,
    source: page.source,
    width: page.width,
    height: page.height,
    status: page.status,
    error: page.errorMessage,
    // A pass run from the Studio before there were levels left only its image behind to say so
    sfx_level: appliedSfxLevel(page, existsSync(join(pageDir(page.id), STAGE_FILES.clean_sfx!))),
    revision: page.revision,
    created_at: page.createdAt,
    updated_at: page.updatedAt,
    has_result: existsSync(join(pageDir(page.id), "result.png")),
    result_seq: page.resultSeq,
    // A draft of a chapter page is measured against that page: it is what readers actually get
    published: publishedFile(page.originPageId ?? page.id) !== null,
    // A draft's `publishedSeq` records publishes over its chapter page too, so one rule answers for both
    has_edits: hasUnpublishedEdits(page),
    chapter_id: page.chapterId,
    name: page.name,
    workspace_id: page.workspaceId,
    origin_page_id: page.originPageId,
    finalized: page.finalizedAt !== null,
    raw_kept: !page.rawDeleted,
    locked: page.locked,
  };
}
