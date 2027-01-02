/**
 * Studio workspaces: folders of pages worked on together. Mounted inside the Studio plugin, so under `/studio/api`.
 *
 * GET    /studio/api/workspaces               workspaces with page counts, newest first (`?source_url=`: earlier imports of a chapter)
 * POST   /studio/api/workspaces               a new, empty workspace
 * GET    /studio/api/workspaces/:id           a workspace and its pages in order
 * PATCH  /studio/api/workspaces/:id           rename it, or flip its adult flag
 * DELETE /studio/api/workspaces/:id           remove the workspace; its pages stay, loose
 * POST   /studio/api/workspaces/:id/pages     append uploaded images at `start_index` (a retried batch skips pages it already stored)
 * POST   /studio/api/workspaces/:id/translate-again  ask every page's machine translations again (the notes changed); a run does it
 * POST   /studio/api/workspaces/:id/pages/archive  the same for the pages of one zip or tar archive (its top, or its one folder)
 * POST   /studio/api/workspaces/:id/file      move its pages into a chapter, publishing the translated ones
 * POST   /studio/api/workspaces/:id/publish   publish every page holding work readers can't see yet
 * POST   /studio/api/workspaces/:id/run       translate the pages that need it ("Run all"); progress is polled
 * GET    /studio/api/workspaces/:id/run       progress of that run, or how many pages one would translate now
 * POST   /studio/api/workspaces/:id/run/stop  stop that run: the page it is on, and every page after it
 */
import Elysia, { t } from "elysia";
import type { Workspace } from "@/db/schema";
import { childLogger } from "@/lib/logger";
import { ErrBody } from "@/lib/schemas";
import { authContext } from "@/plugins/auth/index";
import { PageSummary, toSummary } from "@/plugins/studio/page-summary";
import { publishBlocker, publishDraft } from "@/services/draft-publish";
import { batchRun, pagesNeedingRun, startBatchRun, stopBatchRun } from "@/services/page-batch";
import { discardPage } from "@/services/page-discard";
import { editBlocker } from "@/services/page-editable";
import { fileWorkspaceIntoChapter } from "@/services/workspace-file";
import { ArchiveRefused, importArchiveIntoWorkspace, importIntoWorkspace, type WorkspaceUpload } from "@/services/workspace-import";
import { importUrlsIntoWorkspace, MAX_URLS_PER_IMPORT, tidyUrls } from "@/services/url-import";
import { withPageLock, withWorkspaceLock } from "@/queue/page-queue";
import { ChapterStore, normaliseTags, SeriesStore } from "@/stores/library-store";
import { PageStore } from "@/stores/page-store";
import { WorkspaceStore, type WorkspaceCounts } from "@/stores/workspace-store";
import { requestedSfxLevel, SfxRequest } from "@/lib/sfx-request";
import type { SfxLevel } from "@/shared/sfx-level";

const log = childLogger("workspaces");

const WorkspaceParams = t.Object({ id: t.Integer({ minimum: 1 }) });

const WorkspaceSummary = t.Object({
  id: t.Integer(),
  name: t.String(),
  /** The chapter it works on (sent to the Studio, or filed into); null for a plain import. */
  chapter_id: t.Nullable(t.Integer()),
  /**
   * The series it is translated for (its pages get that series' notes, characters and glossary): its chapter's, once it
   * works on one, else the one it was given. Null for neither.
   */
  series_id: t.Nullable(t.Integer()),
  series_title: t.Nullable(t.String()),
  created_by: t.Nullable(t.Integer()),
  source_url: t.Nullable(t.String()),
  source_provider: t.Nullable(t.String()),
  adult: t.Boolean(),
  /** The site's tags for what was imported, suggested when a series is made from this workspace. */
  tags: t.Array(t.String()),
  created_at: t.String(),
  updated_at: t.String(),
  pages: t.Integer(),
  done: t.Integer(),
  idle: t.Integer(),
  stale: t.Integer(),
  error: t.Integer(),
  running: t.Integer(),
  first_page_id: t.Nullable(t.String()),
  /** Its size, 0 × 0 until its original is stored: what the cover's address is versioned by. */
  first_page_size: t.Nullable(t.Object({ width: t.Integer(), height: t.Integer() })),
  /** Where the next upload batch should start, so a batch lands after every page already here. */
  next_index: t.Integer(),
});

const WorkspaceDetail = t.Object({ workspace: WorkspaceSummary, pages: t.Array(PageSummary) });

const WorkspaceRun = t.Object({
  workspaceId: t.Integer(),
  running: t.Boolean(),
  total: t.Integer(),
  done: t.Integer(),
  failed: t.Integer(),
  currentPageId: t.Nullable(t.String()),
  startedAt: t.String(),
  finishedAt: t.Nullable(t.String()),
  error: t.Nullable(t.String()),
  /** Somebody stopped it. */
  stopped: t.Boolean(),
  /** How many pages a run would take now; sent with a run that has finished, so Run all knows there is nothing left. */
  pending: t.Optional(t.Integer()),
});

const Skipped = t.Object({ name: t.String(), index: t.Integer(), reason: t.String() });

/** The same, from an address import: it also says which address failed. */
const SkippedUrl = t.Object({ url: t.Nullable(t.String()), name: t.String(), index: t.Integer(), reason: t.String() });

/** One run per workspace at a time. */
const runKey = (id: number): string => `workspace:${id}`;

/** The workspace's pages a run would translate now. */
/**
 * An ordinary run of the workspace (the pages that need it, following new ones), started when a run of picked pages
 * ends with a start request it refused. Under the workspace's lock, as a start from the route is; a workspace gone
 * meanwhile, or a run going again, is left as it is.
 */
async function startFollowingRun(id: number): Promise<void> {
  await withWorkspaceLock(id, async () => {
    if (!(await WorkspaceStore.findById(id))) return;
    await startBatchRun(runKey(id), () => pagesToRun(id, false), { publish: false, force: false, follow: true });
  }).catch((err: unknown) => log.warn({ err, workspaceId: id }, "The run an import asked for during a Re-run couldn't start"));
}

/** The workspace's pages a run would process; with `only`, of those pages alone (the ones picked for it). */
const pagesToRun = async (id: number, force: boolean, sfxLevel?: SfxLevel, only?: ReadonlySet<string>) =>
  pagesNeedingRun((await WorkspaceStore.pages(id)).filter((page) => !only || only.has(page.id)), force, sfxLevel);

/** Stored tags, read back. A value that isn't a list of strings (hand-edited, say) reads as none rather than failing. */
function parseTags(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === "string") : [];
  } catch {
    return [];
  }
}

/** A workspace name: trimmed, and not blank. */
const Name = t.String({ minLength: 1, maxLength: 200 });

function toWorkspace(workspace: Workspace, counts: WorkspaceCounts | undefined, seriesOf?: { id: number; title: string }) {
  const c = counts ?? { pages: 0, done: 0, idle: 0, stale: 0, error: 0, running: 0, firstPageId: null, firstPageSize: null, nextIndex: 0 };
  return {
    id: workspace.id,
    name: workspace.name,
    chapter_id: workspace.chapterId,
    series_id: seriesOf?.id ?? null,
    series_title: seriesOf?.title ?? null,
    created_by: workspace.createdBy,
    source_url: workspace.sourceUrl,
    source_provider: workspace.sourceProvider,
    adult: workspace.adult,
    tags: parseTags(workspace.tagsJson),
    created_at: workspace.createdAt,
    updated_at: workspace.updatedAt,
    pages: c.pages,
    done: c.done,
    idle: c.idle,
    stale: c.stale,
    error: c.error,
    running: c.running,
    first_page_id: c.firstPageId,
    first_page_size: c.firstPageSize,
    next_index: c.nextIndex,
  };
}

/** A workspace with its pages in order, or null when it doesn't exist. */
async function workspaceDetail(id: number) {
  const workspace = await WorkspaceStore.findById(id);
  if (!workspace) return null;
  const [pages, counts, seriesOf] = await Promise.all([WorkspaceStore.pages(id), WorkspaceStore.countsFor([id]), WorkspaceStore.seriesFor([workspace])]);
  return { workspace: toWorkspace(workspace, counts.get(id), seriesOf.get(id)), pages: pages.map((page) => ({ ...toSummary(page), location: null })) };
}

export const workspacesPlugin = new Elysia({ prefix: "/workspaces" })
  // For `principal`; the guard in plugins/auth/guard.ts enforces the role
  .use(authContext)

  .get(
    "/",
    async ({ query }) => {
      const list = await WorkspaceStore.list(query.source_url !== undefined ? { sourceUrl: query.source_url } : {});
      const [counts, seriesOf] = await Promise.all([WorkspaceStore.countsFor(list.map((workspace) => workspace.id)), WorkspaceStore.seriesFor(list)]);
      return list.map((workspace) => toWorkspace(workspace, counts.get(workspace.id), seriesOf.get(workspace.id)));
    },
    {
      query: t.Object({ source_url: t.Optional(t.String({ maxLength: 4096 })) }),
      response: { 200: t.Array(WorkspaceSummary) },
    },
  )

  .post(
    "/",
    async ({ body, principal, status }) => {
      const name = body.name.trim();
      if (!name) return status(422, { error: "give the workspace a name" });
      const given = body.series_id === undefined || body.series_id === null ? null : await SeriesStore.findById(body.series_id);
      if (body.series_id !== undefined && body.series_id !== null && !given) return status(422, { error: "that series doesn't exist" });
      const workspace = await WorkspaceStore.create({
        name,
        createdBy: principal?.user.id ?? null,
        sourceUrl: body.source_url ?? null,
        sourceProvider: body.source_provider ?? null,
        adult: body.adult ?? false,
        tagsJson: JSON.stringify(normaliseTags(body.tags ?? [])),
        seriesId: given?.id ?? null,
      });
      return status(201, toWorkspace(workspace, undefined, given ? { id: given.id, title: given.title } : undefined));
    },
    {
      body: t.Object({
        name: Name,
        /** The page the images came from, so importing it again can offer this workspace. */
        source_url: t.Optional(t.String({ maxLength: 4096 })),
        source_provider: t.Optional(t.String({ maxLength: 64 })),
        adult: t.Optional(t.Boolean()),
        /** The site's own tags, kept as suggestions for a series made from this workspace later. */
        tags: t.Optional(t.Array(t.String({ maxLength: 80 }), { maxItems: 100 })),
        /** The series it is translated for, so its pages get that series' notes, characters and glossary. */
        series_id: t.Optional(t.Nullable(t.Integer({ minimum: 1 }))),
      }),
      response: { 201: WorkspaceSummary, 422: ErrBody },
    },
  )

  .get(
    "/:id",
    async ({ params, status }) => (await workspaceDetail(params.id)) ?? status(404, { error: "workspace not found" }),
    { params: WorkspaceParams, response: { 200: WorkspaceDetail, 404: ErrBody } },
  )

  .patch(
    "/:id",
    async ({ params, body, status }) => {
      const name = body.name?.trim();
      if (name === "") return status(422, { error: "give the workspace a name" });
      // Under the workspace's lock, as filing is: filing can't bind it to a chapter between the check and the write
      const outcome = await withWorkspaceLock(params.id, async () => {
        if (body.series_id !== undefined) {
          const current = await WorkspaceStore.findById(params.id);
          if (!current) return "missing" as const;
          // Working on a chapter, the chapter's series is the one: changing it would say one thing and translate another
          if (current.chapterId !== null) return "bound" as const;
          if (body.series_id !== null && !(await SeriesStore.findById(body.series_id))) return "no series" as const;
        }
        const updated = await WorkspaceStore.update(params.id, {
          ...(name !== undefined ? { name } : {}),
          ...(body.adult !== undefined ? { adult: body.adult } : {}),
          ...(body.series_id !== undefined ? { seriesId: body.series_id } : {}),
        });
        return updated ? "done" as const : "missing" as const;
      });
      if (outcome === "bound") return status(409, { error: "this workspace works on a chapter, and its series is that chapter's" });
      if (outcome === "no series") return status(422, { error: "that series doesn't exist" });
      if (outcome === "missing") return status(404, { error: "workspace not found" });
      return (await workspaceDetail(params.id)) ?? status(404, { error: "workspace not found" });
    },
    {
      params: WorkspaceParams,
      body: t.Object({
        name: t.Optional(Name),
        adult: t.Optional(t.Boolean()),
        /** The series it is translated for; null takes it away. Refused while it works on a chapter (409). */
        series_id: t.Optional(t.Nullable(t.Integer({ minimum: 1 }))),
      }),
      response: { 200: WorkspaceDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .delete(
    "/:id",
    async ({ params, query, status }) => {
      // Under the lock, where a run can neither be going nor start: closing a workspace mid-run would leave the run
      // translating pages that no longer belong to anything
      const outcome = await withWorkspaceLock(params.id, async () => {
        if (batchRun(runKey(params.id))?.running) return "running" as const;
        if (!(await WorkspaceStore.findById(params.id))) return "missing" as const;

        const pages = await WorkspaceStore.pages(params.id);
        let pagesDeleted = 0;
        let pagesKept = query.keep_pages ? pages.length : 0;
        if (!query.keep_pages) {
          // A page still in the pipeline can't go: refuse the whole close rather than leave half a workspace behind
          if (pages.some((page) => page.status === "queued" || page.status === "running")) return "busy" as const;
          for (const page of pages) {
            // A page filed into a chapter is one readers are served: closing the workspace detaches it, never deletes
            // it. Loose pages and drafts belong to the workspace alone, and go with it.
            if (page.chapterId !== null) {
              pagesKept++;
              continue;
            }
            // Checked again under the page's own lock: a single-page rerun can be queued after the check above, and a
            // page that started running since is kept (loose) rather than deleted under its job
            // A page that can't be deleted (it started running, or the disk refused) stays loose rather than failing
            // the close half way: every page is either gone or kept, and the workspace closes either way, so the
            // answer always matches what happened
            const discarded = await withPageLock(page.id, async () => {
              const now = await PageStore.findById(page.id);
              if (!now) return { ok: false as const, error: "already gone" };
              if (now.status === "queued" || now.status === "running") return { ok: false as const, error: "busy" };
              return discardPage(page.id);
            }).catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
            if (discarded.ok) pagesDeleted++;
            else {
              pagesKept++;
              log.warn({ workspaceId: params.id, pageId: page.id, error: discarded.error }, "Closing a workspace kept a page it couldn't delete");
            }
          }
        }
        // Whatever is left falls back to loose (the foreign key clears it): kept pages, or everything with keep_pages
        await WorkspaceStore.delete(params.id);
        return { pagesDeleted, pagesKept };
      });
      if (outcome === "running") return status(409, { error: "this workspace is being translated — wait for the run to finish" });
      if (outcome === "busy") return status(409, { error: "a page is still being translated — wait for it, or keep the pages" });
      if (outcome === "missing") return status(404, { error: "workspace not found" });
      return { deleted: params.id, pages_deleted: outcome.pagesDeleted, pages_kept: outcome.pagesKept };
    },
    {
      params: WorkspaceParams,
      /** Keep the workspace's pages as loose drafts instead of deleting them with it. */
      query: t.Object({ keep_pages: t.Optional(t.Boolean()) }),
      response: {
        200: t.Object({ deleted: t.Integer(), pages_deleted: t.Integer(), pages_kept: t.Integer() }),
        404: ErrBody,
        409: ErrBody,
      },
    },
  )

  .post(
    "/:id/pages",
    async ({ params, body, status }) => {
      if (!(await WorkspaceStore.findById(params.id))) return status(404, { error: "workspace not found" });
      const files = Array.isArray(body.files) ? body.files : [body.files];
      // One file's worth of sources arrives as a plain string: form data can't tell a one-item list from a value
      const sources = body.sources === undefined ? [] : Array.isArray(body.sources) ? body.sources : [body.sources];
      if (body.sources !== undefined && sources.length !== files.length) return status(422, { error: "sources must list one URL per file" });
      const uploads: WorkspaceUpload[] = [];
      for (const [i, file] of files.entries()) {
        const source = sources[i];
        uploads.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), ...(source !== undefined ? { source } : {}) });
      }
      const report = await importIntoWorkspace(params.id, body.start_index, uploads);
      const detail = await workspaceDetail(params.id);
      if (!detail) return status(404, { error: "workspace not found" });
      return { ...detail, imported: report.pages.length, existing: report.existing, skipped: report.skipped };
    },
    {
      params: WorkspaceParams,
      body: t.Object({
        files: t.Files(),
        /** 0-based position of the first file in the workspace. */
        start_index: t.Numeric({ minimum: 0, maximum: 100_000 }),
        /** Each file's source URL, in the same order (a JSON array in the form field). */
        // A list, or — when a batch holds a single file, as a page-at-a-time import always does — one plain string
        sources: t.Optional(t.Union([
          t.Array(t.String({ minLength: 1, maxLength: 4096 }), { maxItems: 500 }),
          t.String({ minLength: 1, maxLength: 4096 }),
        ])),
      }),
      response: {
        200: t.Composite([WorkspaceDetail, t.Object({ imported: t.Integer(), existing: t.Array(t.Integer()), skipped: t.Array(Skipped) })]),
        404: ErrBody,
        422: ErrBody,
      },
    },
    )

  .post(
    "/:id/pages/archive",
    async ({ params, body, status }) => {
      if (!(await WorkspaceStore.findById(params.id))) return status(404, { error: "workspace not found" });
      let report;
      try {
        report = await importArchiveIntoWorkspace(params.id, body.start_index, { name: body.file.name, bytes: new Uint8Array(await body.file.arrayBuffer()) });
      } catch (err) {
        if (err instanceof ArchiveRefused) return status(422, { error: err.message });
        throw err;
      }
      const detail = await workspaceDetail(params.id);
      if (!detail) return status(404, { error: "workspace not found" });
      return { ...detail, imported: report.pages.length, existing: report.existing, skipped: report.skipped, folder: report.folder, left: report.left };
    },
    {
      params: WorkspaceParams,
      body: t.Object({
        /** A zip or tar archive (a tar maybe gzipped): its pages are the images at its top, or in its one folder. */
        file: t.File(),
        /** 0-based position of the archive's first page in the workspace, as for uploaded files. */
        start_index: t.Numeric({ minimum: 0, maximum: 100_000 }),
      }),
      response: {
        200: t.Composite([
          WorkspaceDetail,
          t.Object({
            imported: t.Integer(),
            existing: t.Array(t.Integer()),
            skipped: t.Array(Skipped),
            /** The folder inside the archive its pages came from, when its top held only that folder. */
            folder: t.Nullable(t.String()),
            /** Images in the archive left out: in a folder that wasn't read, beside the pages. */
            left: t.Integer(),
          }),
        ]),
        404: ErrBody,
        422: ErrBody,
      },
    },
  )

  .post(
    "/:id/pages/urls",
    async ({ params, body, status }) => {
      if (!(await WorkspaceStore.findById(params.id))) return status(404, { error: "workspace not found" });
      const urls = tidyUrls(body.urls);
      if (urls.length === 0) return status(422, { error: "give at least one image address" });
      const report = await importUrlsIntoWorkspace(params.id, body.start_index, urls);
      const detail = await workspaceDetail(params.id);
      if (!detail) return status(404, { error: "workspace not found" });
      return { ...detail, imported: report.pages.length, existing: report.existing, skipped: report.skipped };
    },
    {
      params: WorkspaceParams,
      body: t.Object({
        urls: t.Array(t.String({ minLength: 1, maxLength: 4096 }), { maxItems: MAX_URLS_PER_IMPORT }),
        /** 0-based position of the first address in the workspace, as for uploaded files. */
        start_index: t.Integer({ minimum: 0, maximum: 100_000 }),
      }),
      response: {
        200: t.Composite([WorkspaceDetail, t.Object({ imported: t.Integer(), existing: t.Array(t.Integer()), skipped: t.Array(SkippedUrl) })]),
        404: ErrBody,
        422: ErrBody,
      },
    },
  )

  .post(
    "/:id/translate-again",
    async ({ params, status }) => {
      // Under the lock, where a run can neither be going nor start: a run mid-page would translate with what it read
      const outcome = await withWorkspaceLock(params.id, async () => {
        if (batchRun(runKey(params.id))?.running) return "running" as const;
        if (!(await WorkspaceStore.findById(params.id))) return "missing" as const;
        let pages = 0, blocks = 0;
        for (const page of await WorkspaceStore.pages(params.id)) {
          // Only pages that may be worked on now: not running, not locked, not finalized, not about to start over
          const asked = await withPageLock(page.id, async () => {
            const current = await PageStore.findById(page.id);
            return current && !editBlocker(current) ? PageStore.askTranslationAgain(page.id) : 0;
          });
          if (asked > 0) {
            pages++;
            blocks += asked;
          }
        }
        return { pages, blocks };
      });
      if (outcome === "running") return status(409, { error: "this workspace is being translated — wait for the run to finish" });
      if (outcome === "missing") return status(404, { error: "workspace not found" });
      return outcome;
    },
    {
      params: WorkspaceParams,
      response: { 200: t.Object({ pages: t.Integer(), blocks: t.Integer() }), 404: ErrBody, 409: ErrBody },
    },
  )

  .post(
    "/:id/run",
    async ({ params, body, status }) => {
      // Everything decided under the workspace's lock: filing and closing hold it too, so a run can't start on top
      // of either, nor for a workspace that has just gone. Drafts aren't published by a run — that happens when they
      // are filed, or published on purpose.
      const started = await withWorkspaceLock(params.id, async () => {
        if (!(await WorkspaceStore.findById(params.id))) return "missing" as const;
        const sfxLevel = requestedSfxLevel(body);
        // Pages picked for the run (the Studio's "Re-run"): those alone, and none that arrive meanwhile
        const only = body?.page_ids ? new Set(body.page_ids) : undefined;
        return startBatchRun(runKey(params.id), () => pagesToRun(params.id, body?.force ?? false, sfxLevel, only), {
          sfxLevel,
          publish: false,
          force: body?.force ?? false,
          // An import uploads a page at a time while this run is translating: keep picking up new ones as they land
          follow: only === undefined,
          // A run of picked pages doesn't follow: an import that asked for a run meanwhile gets an ordinary one after it
          afterRefused: only === undefined ? undefined : () => void startFollowingRun(params.id),
        });
      });
      if (started === "missing") return status(404, { error: "workspace not found" });
      const state = started;
      if (!state) return status(409, { error: "this workspace is already being translated" });
      return status(202, { ...state, workspaceId: params.id });
    },
    {
      params: WorkspaceParams,
      body: t.Optional(t.Object({
        force: t.Optional(t.Boolean()),
        /** Only these of the workspace's pages (others named are ignored); left out, all of them. */
        page_ids: t.Optional(t.Array(t.String({ maxLength: 64 }), { minItems: 1, maxItems: 5000 })),
        ...SfxRequest,
      })),
      response: { 202: WorkspaceRun, 404: ErrBody, 409: ErrBody },
    },
  )

  .get(
    "/:id/run",
    async ({ params, status }) => {
      if (!(await WorkspaceStore.findById(params.id))) return status(404, { error: "workspace not found" });
      const state = batchRun(runKey(params.id));
      // No run yet, or one that has finished: what one would do now, so the button can show the count (a run going
      // has its own count)
      if (state?.running) return { ...state, workspaceId: params.id };
      if (state) return { ...state, workspaceId: params.id, pending: (await pagesToRun(params.id, false)).length };
      return { workspace_id: params.id, pending: (await pagesToRun(params.id, false)).length };
    },
    {
      params: WorkspaceParams,
      response: { 200: t.Union([WorkspaceRun, t.Object({ workspace_id: t.Integer(), pending: t.Integer() })]), 404: ErrBody },
    },
    )

  .post(
    "/:id/run/stop",
    // Not under the workspace's lock, nor the page's: the run holds the page's for as long as the page runs, and a stop
    // that waited for it would only arrive once there was nothing left to stop
    async ({ params, status }) => {
      if (!(await WorkspaceStore.findById(params.id))) return status(404, { error: "workspace not found" });
      const state = stopBatchRun(runKey(params.id));
      if (!state) return status(409, { error: "this workspace isn't being translated" });
      return { ...state, workspaceId: params.id };
    },
    { params: WorkspaceParams, response: { 200: WorkspaceRun, 404: ErrBody, 409: ErrBody } },
  )

  .post(
    "/:id/file",
    async ({ params, body, status }) => {
      const workspace = await WorkspaceStore.findById(params.id);
      if (!workspace) return status(404, { error: "workspace not found" });
      // Already working on a chapter: its pages belong there (filed, or drafts of it), so filing again would move
      // them out from under it
      if (workspace.chapterId !== null) {
        return status(409, { error: "this workspace already works on a chapter" });
      }
      if (!(await ChapterStore.findById(body.chapter_id))) return status(404, { error: "chapter not found" });
      const result = await fileWorkspaceIntoChapter(params.id, body.chapter_id);
      if (!result.ok) return status(409, { error: result.error });
      const detail = await workspaceDetail(params.id);
      if (!detail) return status(404, { error: "workspace not found" });
      return { ...detail, ...result.report };
    },
    {
      params: WorkspaceParams,
      body: t.Object({ chapter_id: t.Integer({ minimum: 1 }) }),
      response: {
        200: t.Composite([WorkspaceDetail, t.Object({
          filed: t.Integer(),
          published: t.Integer(),
          skipped: t.Array(t.Object({ pageId: t.String(), reason: t.String() })),
        })]),
        404: ErrBody,
        409: ErrBody,
      },
    },
    )

  .post(
    "/:id/publish",
    async ({ params, body, status }) => {
      // The pages the person was warned about, when they were named: one edited since isn't published unseen
      const asked = body?.page_ids ? new Set(body.page_ids) : null;
      // The whole run holds the workspace's lock, in the order filing takes them too (workspace, then page, then the
      // origin a draft publishes over), so closing the workspace can't detach pages halfway through publishing them
      const result = await withWorkspaceLock(params.id, async () => {
        const workspace = await WorkspaceStore.findById(params.id);
        if (!workspace) return null;
        // Publishing a workspace means putting its pages in front of readers, which only a chapter does: an import
        // not yet filed has no chapter, so there is nowhere for them to go
        if (workspace.chapterId === null) return "unbound" as const;
        // A run works outside this lock once it has started, and replaces results as it goes: publishing now would
        // hand readers a page the run is about to redo
        if (batchRun(runKey(params.id))?.running) return "running" as const;
        const pages = (await WorkspaceStore.pages(params.id)).filter((page) => !asked || asked.has(page.id));
        let published = 0;
        const skipped: { pageId: string; reason: string }[] = [];
        for (const page of pages) {
          // Every page is decided under its own lock: an edit finishing between this listing and the lock would
          // otherwise be skipped, and publishing all of them is exactly what was asked for
          const outcome = await withPageLock(page.id, async () => {
            // Re-read inside the lock: an edit landing since the list was taken changes both of these answers
            const current = await PageStore.findById(page.id);
            if (!current) return { ok: false as const, code: 404 as const, error: "the page is gone" };
            if (!toSummary(current).has_edits) return { ok: false as const, code: 409 as const, error: "nothing new to publish" };
            const blocker = publishBlocker(current, await PageStore.listStages(current.id));
            if (blocker) return { ok: false as const, code: 409 as const, error: blocker };
            return publishDraft(current);
          });
          if (outcome.ok) published++;
          // Something that changed under us is not worth reporting as a failure; a real blocker is
          else if (outcome.error !== "nothing new to publish") skipped.push({ pageId: page.id, reason: outcome.error });
        }
        // Read inside the lock as well: a close queued behind this run would otherwise turn a finished publish
        // into a 404
        const detail = await workspaceDetail(params.id);
        return detail ? { ...detail, published, skipped } : null;
      });
      if (!result) return status(404, { error: "workspace not found" });
      if (result === "running") return status(409, { error: "this workspace is being translated — wait for the run to finish" });
      if (result === "unbound") return status(409, { error: "file this workspace into a chapter before publishing it" });
      return result;
    },
    {
      params: WorkspaceParams,
      body: t.Optional(t.Object({
        /** Only these of the workspace's pages, if given (those still with something new); otherwise every one. */
        page_ids: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 64 }))),
      })),
      response: {
        200: t.Composite([WorkspaceDetail, t.Object({
          published: t.Integer(),
          skipped: t.Array(t.Object({ pageId: t.String(), reason: t.String() })),
        })]),
        404: ErrBody,
        409: ErrBody,
      },
    },
  );
