/**
 * Checks before publishing (services/page-checks.ts), for one page and for the pages read together. Mounted inside the
 * Studio plugin, so under `/studio/api`, and open to the same contributors.
 *
 * GET    /studio/api/pages/:id/checks              the page's checks, dismissed ones marked
 * PUT    /studio/api/pages/:id/checks/dismissals   let one stand as it was seen, until its block (or what it found) changes
 * DELETE /studio/api/pages/:id/checks/dismissals   show a dismissed one again
 * GET    /studio/api/chapters/:id/checks           every page of a chapter, in reading order
 * GET    /studio/api/workspaces/:id/checks         every page of a workspace, in its order
 */
import Elysia, { t } from "elysia";
import { ErrBody } from "@/lib/schemas";
import { authContext } from "@/plugins/auth/index";
import { checkPage, checkPages } from "@/services/page-checks";
import { CHECK_GROUPS, CHECK_KINDS } from "@/shared/page-checks";
import { CheckStore } from "@/stores/check-store";
import { ChapterStore } from "@/stores/library-store";
import { PageStore } from "@/stores/page-store";
import { WorkspaceStore } from "@/stores/workspace-store";

const CheckIssueSchema = t.Object({
  key: t.String(),
  check: t.UnionEnum(CHECK_KINDS),
  group: t.UnionEnum(CHECK_GROUPS),
  block_id: t.Nullable(t.Integer()),
  message: t.String(),
  fingerprint: t.String(),
  dismissed: t.Boolean(),
});

const PageChecksSchema = t.Object({
  page_id: t.String(),
  pending: t.Boolean(),
  issues: t.Array(CheckIssueSchema),
  open: t.Integer(),
});

const ListedChecksSchema = t.Object({
  pages: t.Array(t.Composite([PageChecksSchema, t.Object({ name: t.Nullable(t.String()), index: t.Integer() })])),
  open: t.Integer(),
});

const PageParams = t.Object({ id: t.String({ pattern: "^[A-Za-z0-9-]+$" }) });
const NumberParams = t.Object({ id: t.Integer({ minimum: 1 }) });

/** Which check on which block: a check's own key (`overflow`, `stage:render`) and the block, null for the page. */
const Target = {
  key: t.String({ pattern: "^[a-z_]+(?::[a-z_]+)?$", maxLength: 64 }),
  block_id: t.Nullable(t.Integer({ minimum: 1 })),
};

/** Whether a key names a check there is. */
const knownCheck = (key: string): boolean => (CHECK_KINDS as readonly string[]).includes(key.split(":")[0] ?? "");

export const checksPlugin = new Elysia()
  // For `principal`; the guard in plugins/auth/guard.ts enforces the role
  .use(authContext)

  .get(
    "/pages/:id/checks",
    async ({ params, status }) => (await checkPage(params.id)) ?? status(404, { error: "page not found" }),
    { params: PageParams, response: { 200: PageChecksSchema, 404: ErrBody } },
  )

  .put(
    "/pages/:id/checks/dismissals",
    async ({ params, body, principal, status }) => {
      if (!knownCheck(body.key)) return status(422, { error: "no such check" });
      if (!(await PageStore.findById(params.id))) return status(404, { error: "page not found" });
      // As it was seen: if the block has changed since, this fingerprint no longer matches and the check stays
      const stood = await CheckStore.dismiss(params.id, { blockIdx: body.block_id ?? 0, checkKey: body.key }, body.fingerprint, principal?.user.id ?? null);
      if (!stood) return status(409, { error: "the stage has changed since this was shown — look at it again" });
      return (await checkPage(params.id)) ?? status(404, { error: "page not found" });
    },
    {
      params: PageParams,
      body: t.Object({ ...Target, fingerprint: t.String({ minLength: 1, maxLength: 64 }) }),
      response: { 200: PageChecksSchema, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .delete(
    "/pages/:id/checks/dismissals",
    async ({ params, body, status }) => {
      if (!(await PageStore.findById(params.id))) return status(404, { error: "page not found" });
      await CheckStore.restore(params.id, { blockIdx: body.block_id ?? 0, checkKey: body.key });
      return (await checkPage(params.id)) ?? status(404, { error: "page not found" });
    },
    { params: PageParams, body: t.Object(Target), response: { 200: PageChecksSchema, 404: ErrBody } },
  )

  .get(
    "/chapters/:id/checks",
    async ({ params, status }) => {
      if (!(await ChapterStore.findById(params.id))) return status(404, { error: "chapter not found" });
      return checkPages(await PageStore.listByChapter(params.id));
    },
    { params: NumberParams, response: { 200: ListedChecksSchema, 404: ErrBody } },
  )

  .get(
    "/workspaces/:id/checks",
    async ({ params, status }) => {
      if (!(await WorkspaceStore.findById(params.id))) return status(404, { error: "workspace not found" });
      return checkPages(await WorkspaceStore.pages(params.id));
    },
    { params: NumberParams, response: { 200: ListedChecksSchema, 404: ErrBody } },
  );
