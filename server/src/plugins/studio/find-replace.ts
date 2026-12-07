/**
 * Find and replace over the pages of a chapter or a workspace. Mounted inside the Studio plugin, so under `/studio/api`.
 *
 * POST /studio/api/find-replace/preview   every text the search would change, with what it would become
 * POST /studio/api/find-replace/apply     make the changes kept from the preview, as ordinary block edits
 *
 * Both take the pages (`chapter_id` or `workspace_id`) and the search; see services/find-replace.ts.
 */
import Elysia, { t } from "elysia";
import { childLogger } from "@/lib/logger";
import { ErrBody } from "@/lib/schemas";
import { applyReplace, FIND_FIELDS, previewReplace, scopePages, type FindScope } from "@/services/find-replace";
import { MAX_BLOCK_TEXT, MAX_FIND } from "@/shared/find-replace";

const log = childLogger("find-replace");

const FieldSchema = t.UnionEnum([...FIND_FIELDS]);

/** The pages and the search, shared by both routes. */
const SearchBody = {
  /** Exactly one of these: the pages searched. */
  chapter_id: t.Optional(t.Integer({ minimum: 1 })),
  workspace_id: t.Optional(t.Integer({ minimum: 1 })),
  /** Searched for as written: a literal, never a pattern. */
  find: t.String({ minLength: 1, maxLength: MAX_FIND }),
  replace: t.String({ maxLength: MAX_BLOCK_TEXT }),
  match_case: t.Optional(t.Boolean()),
  whole_word: t.Optional(t.Boolean()),
};

/** Which pages the body names, or why it names none. */
function scopeOf(body: { chapter_id?: number; workspace_id?: number }): FindScope | string {
  if ((body.chapter_id === undefined) === (body.workspace_id === undefined)) return "name either a chapter or a workspace";
  return body.chapter_id !== undefined ? { chapterId: body.chapter_id } : { workspaceId: body.workspace_id ?? 0 };
}

const MatchSchema = t.Object({
  page_id: t.String(),
  page_number: t.Integer(),
  page_name: t.Nullable(t.String()),
  block_id: t.Integer(),
  kind: t.String(),
  field: FieldSchema,
  before: t.String(),
  after: t.String(),
  count: t.Integer(),
});

const SkipSchema = t.Object({
  page_id: t.String(),
  page_number: t.Integer(),
  block_id: t.Nullable(t.Integer()),
  field: t.Nullable(FieldSchema),
  reason: t.String(),
});

const ChangeRef = { page_id: t.String(), block_id: t.Integer(), field: FieldSchema };

export const findReplacePlugin = new Elysia()
  .post(
    "/find-replace/preview",
    async ({ body, status }) => {
      const scope = scopeOf(body);
      if (typeof scope === "string") return status(422, { error: scope });
      const pages = await scopePages(scope);
      if (!pages) return status(404, { error: "chapter or workspace not found" });
      return previewReplace(pages, body, body.fields);
    },
    {
      body: t.Object({
        ...SearchBody,
        fields: t.Array(FieldSchema, { minItems: 1, maxItems: 2 }),
      }),
      response: { 200: t.Object({ matches: t.Array(MatchSchema), skipped: t.Array(SkipSchema) }), 404: ErrBody, 422: ErrBody },
    },
  )

  .post(
    "/find-replace/apply",
    async ({ body, status }) => {
      const scope = scopeOf(body);
      if (typeof scope === "string") return status(422, { error: scope });
      const pages = await scopePages(scope);
      if (!pages) return status(404, { error: "chapter or workspace not found" });
      const result = await applyReplace(pages, body, body.changes);
      log.info({ applied: result.applied.length, conflicts: result.conflicts.length }, "find and replace applied");
      return result;
    },
    {
      body: t.Object({
        ...SearchBody,
        /** The previewed changes the person kept, each with the text as it was previewed. */
        changes: t.Array(t.Object({ ...ChangeRef, before: t.String({ maxLength: MAX_BLOCK_TEXT }) }), { minItems: 1, maxItems: 5000 }),
      }),
      response: {
        200: t.Object({
          applied: t.Array(t.Object(ChangeRef)),
          conflicts: t.Array(t.Object({ ...ChangeRef, reason: t.String() })),
        }),
        404: ErrBody,
        422: ErrBody,
      },
    },
  );
