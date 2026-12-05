/**
 * Studio API: review and edit translated pages, then publish them to open extension tabs.
 *
 * GET   /studio/api/pages                        recent pages
 * POST  /studio/api/pages                        new page from an upload or image URL (progress: /api/translate-page/:id/events)
 * GET   /studio/api/pages/:id                    page, stage state and blocks
 * DELETE /studio/api/pages/:id                   discard the page: its row, stages, blocks and image folder
 * GET   /studio/api/pages/:id/files/:file        a stage image
 * POST  /studio/api/pages/:id/blocks             add a region drawn in the Studio (rect / ellipse / polygon)
 * PUT   /studio/api/pages/:id/blocks/:idx        move / resize / reshape a region
 * DELETE /studio/api/pages/:id/blocks/:idx       remove a region
 * PATCH /studio/api/pages/:id/blocks/:idx        edit source text / translation / include-in-cleaning / lettering style / named style (marks later stages stale)
 * GET   /studio/api/fonts                        the installed fonts a style can use besides Anime Ace
 * GET   /studio/api/fonts/:name                  a lettering font (regular / bold / italic / symbols), for the Studio's live preview
 * GET   /studio/api/fonts/installed/:file        an installed font, for the Studio's live preview
 * GET   /studio/api/fonts/symbols/OFL.txt        the licence the symbol font comes under
 * POST  /studio/api/pages/:id/place              find and store each block's text area (no burn), for the live preview
 * PUT   /studio/api/pages/:id/mask/:layer        save a painted mask layer (add / erase) as a PNG
 * DELETE /studio/api/pages/:id/mask/:layer       clear a painted mask layer
 * POST  /studio/api/pages/:id/reclean            re-clean only some areas of the latest cleaned page
 * POST  /studio/api/pages/:id/run                re-run ocr / translate (all or some blocks), clean_text / clean_sfx, or render
 * PATCH /studio/api/pages/:id/tuning             set or clear the page's threshold overrides (marks what they outdate stale)
 * POST  /studio/api/pages/:id/rerun              run the whole pipeline again from the page's stored original
 * POST  /studio/api/pages/:id/publish            snapshot the result and push it to extension tabs showing the page
 * GET   /studio/api/pages/:id/history            published snapshots, newest first
 * GET   /studio/api/pages/:id/history/:revision  a snapshot image
 * POST  /studio/api/pages/:id/rollback           publish an earlier snapshot again
 *
 * Workspaces live in ./workspaces.ts, and their lettering styles in ./styles.ts.
 *
 * Mutations of one page (edit, run, publish, rollback) run under a per-page lock so their steps never interleave.
 */
import Elysia, { t } from "elysia";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Page, PageStageRow } from "@/db/schema";
import { childLogger } from "@/lib/logger";
import { ErrBody, optionalEnum } from "@/lib/schemas";
import { runExclusiveResult, withPageLock } from "@/queue/page-queue";
import { fetchImage } from "@/services/image-fetch";
import { enginesNotReady, ocrNotReady, pageEngines } from "@/services/page-engines";
import { historyFile, listHistory, restoreResult } from "@/services/page-history";
import { awaitsStartOver, STARTS_OVER_SOON } from "@/services/page-batch";
import { finalizePage, planFinalize } from "@/services/page-finalize";
import { pageLocation, pageLocations } from "@/services/page-location";
import { publishBlocker, publishDraft } from "@/services/draft-publish";
import { discardPage } from "@/services/page-discard";
import { publishPage } from "@/services/page-publish";
import { decodeBase64Image, runStoredPage, submitPageJob } from "@/services/page-jobs";
import { MASK_LAYER_FILES, PagePipeline, sfxChosen, type BlockShape, type PageBlock } from "@/services/page-pipeline";
import { runPageStage, sfxLevelFor, type RunnableStage } from "@/services/page-stages";
import { FONT_FILES, installedFontFile, listInstalledFonts } from "@/services/typeset-service";
import { applyTuning, staleStagesFor, tuningError, type TuningKey } from "@/shared/page-tuning";
import { resolveStyle } from "@/shared/text-styles";
import { FONT_NAMES, INSTALLED_FONT_PATTERN, type TextStyle } from "@/shared/typeset";
import { NamedStyleSchema, StyleSchema, toNamedStyle } from "@/plugins/studio/style-schemas";
import { stylesPlugin } from "@/plugins/studio/styles";
import { TextStyleStore, type NamedStyle } from "@/stores/text-style-store";
import { SYMBOL_FONT_LICENCE } from "@/lib/licences";
import { imageSize, maskFromImage, maskToPng } from "@/lib/mask";
import { pageDir, PageStore, type StageName } from "@/stores/page-store";
import { PageSummary, toSummary } from "@/plugins/studio/page-summary";
import { workspacesPlugin } from "@/plugins/studio/workspaces";
import { requestedSfxLevel, SfxRequest, sfxLevelWhenOn } from "@/lib/sfx-request";

const log = childLogger("studio");

/** Images a page folder may hold; anything else is refused. */
const PAGE_FILES = [
  "original.png", "overlay.png", "mask.png", "mask-add.png", "mask-erase.png",
  "clean-text.png", "clean-sfx.png", "render-overlay.png", "result.png",
] as const;

/** Two lettering styles are the same whatever order their keys were written in (null = automatic). */
function sameStyle(a: TextStyle | null, b: TextStyle | null): boolean {
  const canonical = (value: unknown): unknown =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y)).map(([k, v]) => [k, canonical(v)]))
      : value;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** Largest encoded mask layer accepted (a 1-bit page PNG is far smaller). */
const MAX_MASK_BYTES = 8 * 1024 * 1024;

const AreaSchema = t.Object({
  x: t.Integer({ minimum: 0 }),
  y: t.Integer({ minimum: 0 }),
  w: t.Integer({ minimum: 1 }),
  h: t.Integer({ minimum: 1 }),
});

const IdParam = t.String({ pattern: "^[A-Za-z0-9-]+$" });
const IdParams = t.Object({ id: IdParam });

const BoxSchema = t.Object({ x: t.Number(), y: t.Number(), w: t.Number(), h: t.Number() });

const StoredAreaSchema = t.Object({ bound: BoxSchema, dark: t.Boolean(), mask: t.Array(t.Integer()) });

const PointSchema = t.Object({ x: t.Number(), y: t.Number() });

const ShapeSchema = t.Union([
  t.Object({ type: t.Literal("rect") }),
  t.Object({ type: t.Literal("ellipse") }),
  t.Object({ type: t.Literal("polygon"), points: t.Array(PointSchema, { minItems: 3, maxItems: 500 }) }),
]);

/** Box and optional outline of a region drawn or edited in the Studio, in page pixels. */
const GeometryBody = {
  x: t.Integer({ minimum: 0 }),
  y: t.Integer({ minimum: 0 }),
  w: t.Integer({ minimum: 1 }),
  h: t.Integer({ minimum: 1 }),
  shape: t.Optional(ShapeSchema),
};

/** Stages a block's geometry feeds: text blocks are read, translated and cleaned; sfx blocks are only cleaned. */
const stagesAffectedBy = (kind: string): StageName[] =>
  // The sound-effect pass cleans on top of clean-text.png, so anything that outdates the text pass outdates it too
  kind === "sfx" ? ["clean_sfx", "render"] : ["ocr", "translate", "clean_text", "clean_sfx", "render"];

/** Why a geometry doesn't fit the page (box outside, or polygon points outside the box), or null when it's valid. */
function geometryError(page: Page, geometry: { x: number; y: number; w: number; h: number; shape?: BlockShape }): string | null {
  if (page.width === 0 || page.height === 0) return "page has no detected size yet";
  if (geometry.x + geometry.w > page.width || geometry.y + geometry.h > page.height) return "region extends outside the page";
  if (geometry.shape?.type === "polygon") {
    const points = geometry.shape.points;
    const outside = points.some((p) =>
      p.x < geometry.x - 1 || p.y < geometry.y - 1 || p.x > geometry.x + geometry.w + 1 || p.y > geometry.y + geometry.h + 1);
    if (outside) return "polygon points must lie inside the region's box";
    // All points on one line (or repeated) enclose nothing to crop or clean. The test is "some point is off the
    // line through two distinct points", not the signed shoelace area: a symmetric bow tie has zero signed area
    // but does enclose pixels. Self-intersecting outlines are allowed: stages use the bounding box.
    const first = points[0];
    const second = points.find((p) => p.x !== first.x || p.y !== first.y);
    const offLine = second !== undefined && points.some((p) =>
      (second.x - first.x) * (p.y - first.y) - (second.y - first.y) * (p.x - first.x) !== 0);
    if (!offLine) return "polygon has no area (its points lie on one line)";
  }
  return null;
}

const StageSchema = t.Object({
  stage: t.String(),
  status: t.String(),
  file: t.Nullable(t.String()),
  error: t.Nullable(t.String()),
  updated_at: t.String(),
});

const BlockSchema = t.Object({
  id: t.Integer(),
  kind: t.String(),
  x: t.Number(),
  y: t.Number(),
  w: t.Number(),
  h: t.Number(),
  include: t.Boolean(),
  /** A person decided that, so cleaning sound effects at some level leaves it. */
  include_edited: t.Boolean(),
  source_text: t.Nullable(t.String()),
  translated_text: t.Nullable(t.String()),
  render: t.Nullable(t.Object({ font_size: t.Number(), lines: t.Array(t.String()), area: BoxSchema, fits: t.Boolean() })),
  /** Region outline; null for plain rectangles. */
  shape: t.Nullable(ShapeSchema),
  /** Lettering overrides (over its named style, if it has one); null means automatic, or just the named style. */
  style: t.Nullable(StyleSchema),
  /** The named style it is lettered in (one of the detail's `styles`); null for none. */
  style_id: t.Nullable(t.Integer()),
  /** Where the last render placed the text (run-length mask), for the live preview; null before a render. */
  area: t.Nullable(StoredAreaSchema),
  /**
   * The self-check from the last clean: how this block was cleaned ("flat" fill or "lama"), and how much of its
   * lettering still shows (0–1). Null for a block that hasn't been cleaned.
   */
  clean: t.Nullable(t.Object({ method: t.String(), ink: t.Number() })),
  /** Its source text changed since it was last translated. */
  needs_translate: t.Boolean(),
  /** It changed since the page was last rendered: this block is why the render is out of date. */
  needs_render: t.Boolean(),
  /** A person wrote its source text / its translation: only a run on this very block, or starting the page over, replaces it. */
  source_edited: t.Boolean(),
  translation_edited: t.Boolean(),
});

/** A page's threshold overrides (shared/page-tuning.ts); a key left out is the default. */
const TuningSchema = t.Object({
  flat_tolerance: t.Optional(t.Number()),
  mask_dilate: t.Optional(t.Number()),
  detect_confidence: t.Optional(t.Number()),
});

const PageDetail = t.Object({
  page: PageSummary,
  stages: t.Array(StageSchema),
  blocks: t.Array(BlockSchema),
  tuning: TuningSchema,
  /**
   * The named styles this page can use — its workspace's — and any its blocks use from elsewhere (a page copied from
   * another workspace keeps that one's). Empty for a loose page with none.
   */
  styles: t.Array(NamedStyleSchema),
});

const PublishResult = t.Object({ revision: t.Integer(), notified: t.Integer() });

const FinalizeResult = t.Object({
  pages: t.Array(t.Object({
    id: t.String(),
    ok: t.Boolean(),
    /** Why this page was left as it was; null when it was (or, on a dry run, would be) finalized. */
    reason: t.Nullable(t.String()),
    /** What was (or would be) deleted, relative to the page's folder. */
    files: t.Array(t.String()),
    bytes: t.Integer(),
  })),
  /** Space freed (or that would be) across all of them. */
  bytes: t.Integer(),
});

function toStage(row: PageStageRow) {
  return { stage: row.stage, status: row.status, file: row.file, error: row.errorMessage, updated_at: row.updatedAt };
}

function toBlock({ named_style: _look, ...block }: PageBlock, page: { width: number; height: number }) {
  return {
    ...block,
    render: block.render ?? null,
    shape: block.shape ?? null,
    style: block.style ?? null,
    style_id: block.style_id ?? null,
    area: block.area ?? null,
    clean: block.clean ?? null,
    include_edited: block.kind === "sfx" ? sfxChosen(block, page) : block.include_edited ?? false,
    needs_translate: block.needs_translate ?? false,
    needs_render: block.needs_render ?? false,
    source_edited: block.source_edited ?? false,
    translation_edited: block.translation_edited ?? false,
  };
}

/** Everything the page editor shows, or null when the page doesn't exist. */
async function pageDetail(id: string) {
  const page = await PageStore.findById(id);
  if (!page) return null;
  const [stages, job, location] = await Promise.all([PageStore.listStages(id), PageStore.readJob(id), pageLocation(page)]);
  return {
    page: { ...toSummary(page), location },
    stages: stages.map(toStage),
    blocks: job ? job.blocks.map((block) => toBlock(block, job)) : [],
    tuning: PageStore.tuningOf(page),
    styles: await stylesFor(page.workspaceId, job?.blocks ?? []),
  };
}

/** The workspace's styles, then any of the blocks' from elsewhere, each with how much it letters. */
async function stylesFor(workspaceId: number | null, blocks: readonly PageBlock[]) {
  const own = workspaceId === null ? [] : await TextStyleStore.list(workspaceId);
  const known = new Set(own.map((style) => style.id));
  const elsewhere = await TextStyleStore.byIds([...new Set(blocks.flatMap((b) => (b.style_id === undefined || known.has(b.style_id) ? [] : [b.style_id])))]);
  const styles: NamedStyle[] = [...own, ...elsewhere];
  const usage = await TextStyleStore.usage(styles.map((style) => style.id));
  return styles.map((style) => toNamedStyle(style, usage.get(style.id)));
}

/**
 * Why a block can't be given this named style, or null when it can: the style is the page's workspace's, or the one
 * the block already has (kept by a page copied from elsewhere).
 */
async function namedStyleError(page: Page, styleId: number, current?: number): Promise<{ error: string } | { style: NamedStyle }> {
  const style = await TextStyleStore.findById(styleId);
  if (!style) return { error: "there is no such style" };
  if (style.id !== current && style.workspaceId !== page.workspaceId) {
    return { error: page.workspaceId === null ? "this page isn't in a workspace, so it has no styles" : "that style belongs to another workspace" };
  }
  return { style };
}

/**
 * The page, if it can be worked on now; otherwise why not, as a status and message. Not while it is in the pipeline, nor
 * while a forced run is going to start it over: what is done to it until then would be gone. Nor once it is finalized —
 * its working state is gone — except that one which kept its original may be redone (`redo`), which runs every stage
 * again from that original.
 */
async function editablePage(id: string, { redo = false } = {}): Promise<{ page: Page } | { code: 404 | 409; error: string }> {
  const page = await PageStore.findById(id);
  if (!page) return { code: 404, error: "page not found" };
  if (page.status === "queued" || page.status === "running") return { code: 409, error: "page is still being translated" };
  if (awaitsStartOver(id)) return { code: 409, error: STARTS_OVER_SOON };
  if (page.finalizedAt !== null) {
    if (page.rawDeleted) return { code: 409, error: "this page is finalized without its original, so it can't be changed" };
    if (!redo) return { code: 409, error: "this page is finalized — redo it to work on it again" };
  }
  return { page };
}

export const studioPlugin = new Elysia({ prefix: "/studio/api" })
  .use(workspacesPlugin)
  .use(stylesPlugin)

  .get(
    "/pages",
    async ({ query }) => {
      const pages = await PageStore.listFiltered({
        filed: query.filed ?? "inbox",
        ...(query.chapter_id !== undefined ? { chapterId: query.chapter_id } : {}),
        ...(query.q !== undefined ? { search: query.q } : {}),
      });
      const located = await pageLocations(pages);
      return pages.map((page) => ({ ...toSummary(page), location: located.get(page.id) ?? null }));
    },
    {
      query: t.Object({
        /** Which pages to list: the Inbox (default), the ones inside chapters, or both. */
        filed: optionalEnum(["inbox", "chapter", "all"] as const),
        chapter_id: t.Optional(t.Integer({ minimum: 1 })),
        q: t.Optional(t.String({ maxLength: 200 })),
      }),
      response: { 200: t.Array(PageSummary) },
    },
  )

  .post(
    "/pages",
    async ({ body, status }) => {
      if ((body.image === undefined) === (body.url === undefined)) return status(422, { error: "provide either an image or an image URL" });
      const options = { sfxLevel: requestedSfxLevel(body), force: body.force ?? false };
      const { image, url } = body;
      const result = image !== undefined
        ? await submitPageJob(async () => decodeBase64Image(image), { ...options, source: "upload" })
        : await submitPageJob(() => fetchImage(url ?? ""), { ...options, source: url ?? "" });
      if (result.ok) return status(202, { job_id: result.job_id, cached: result.cached });
      switch (result.code) {
        case 400: return status(400, { error: result.error });
        case 409: return status(409, { error: result.error });
        case 429: return status(429, { error: result.error });
        case 503: return status(503, { error: result.error });
      }
    },
    {
      body: t.Object({
        /** Base64 or data URL of the page image. */
        image: t.Optional(t.String()),
        /** http(s) URL the server downloads the page from. */
        url: t.Optional(t.String({ maxLength: 4096 })),
        ...SfxRequest,
        force: t.Optional(t.Boolean()),
      }),
      response: {
        202: t.Object({ job_id: t.String(), cached: t.Boolean() }),
        400: ErrBody,
        409: ErrBody,
        422: ErrBody,
        429: ErrBody,
        503: ErrBody,
      },
    },
  )

  .get(
    "/pages/:id",
    async ({ params, status }) => (await pageDetail(params.id)) ?? status(404, { error: "page not found" }),
    { params: IdParams, response: { 200: PageDetail, 404: ErrBody } },
  )

  .delete(
    "/pages/:id",
    ({ params, query, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      // Deleting a page that belongs to a chapter takes it out of what people read, so the caller has to mean it
      if (check.page.chapterId !== null && !query.force) {
        return status(409, { error: "this page belongs to a chapter — remove it from the chapter, or delete it with force" });
      }
      const discarded = await discardPage(params.id);
      if (!discarded.ok) return status(409, { error: discarded.error });
      return { deleted: params.id };
    }),
    {
      params: IdParams,
      query: t.Object({ force: t.Optional(t.Boolean()) }),
      response: { 200: t.Object({ deleted: t.String() }), 404: ErrBody, 409: ErrBody },
    },
  )

  .get(
    "/fonts",
    async () => ({ installed: await listInstalledFonts() }),
    {
      response: {
        200: t.Object({
          /** Fonts in the server's fonts folder, by file name: what a style's `font` names. */
          installed: t.Array(t.Object({ file: t.String(), bytes: t.Integer() })),
        }),
      },
    },
  )

  .get(
    "/fonts/installed/:file",
    async ({ params, status }) => {
      const file = await installedFontFile(params.file);
      if (!file) return status(404, { error: "no such font" });
      return new Response(file, {
        headers: { "content-type": params.file.toLowerCase().endsWith(".otf") ? "font/otf" : "font/ttf", "cache-control": "no-cache" },
      });
    },
    { params: t.Object({ file: t.String({ pattern: INSTALLED_FONT_PATTERN }) }), response: { 404: ErrBody } },
  )

  .get(
    "/fonts/:name",
    ({ params }) => new Response(Bun.file(FONT_FILES[params.name]), {
      headers: {
        "content-type": "font/ttf",
        "cache-control": "public, max-age=86400",
        // A browser is handed a copy of the font, and so is told where its licence is
        ...(params.name === "symbols" ? { link: "</studio/api/fonts/symbols/OFL.txt>; rel=\"license\"" } : {}),
      },
    }),
    { params: t.Object({ name: t.UnionEnum([...FONT_NAMES]) }) },
  )

  .get("/fonts/symbols/OFL.txt", () => new Response(SYMBOL_FONT_LICENCE, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" },
  }))

  .get(
    "/pages/:id/files/:file",
    async ({ params, status, set }) => {
      const file = Bun.file(join(pageDir(params.id), params.file));
      if (!(await file.exists())) return status(404, { error: "file not found" });
      set.headers["Cache-Control"] = "no-cache";
      return file;
    },
    { params: t.Object({ id: IdParam, file: t.UnionEnum(PAGE_FILES) }) },
  )

  .patch(
    "/pages/:id/blocks/:idx",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      if (body.source_text === undefined && body.translated_text === undefined && body.include === undefined && body.style === undefined && body.style_id === undefined) {
        return status(422, { error: "nothing to update" });
      }
      const box = body.style?.box;
      if (box && (box.x + box.w > check.page.width || box.y + box.h > check.page.height)) {
        return status(422, { error: "text box extends outside the page" });
      }
      const block = (await PageStore.readJob(params.id))?.blocks.find((b) => b.id === params.idx);
      if (!block) return status(404, { error: "block not found" });
      let named = block.named_style;
      if (body.style_id !== undefined && body.style_id !== null) {
        const found = await namedStyleError(check.page, body.style_id, block.style_id);
        if ("error" in found) return status(422, { error: found.error });
        named = found.style.look;
      } else if (body.style_id === null) named = undefined;
      // A new source text makes its translation stale too; a new translation only needs typesetting again; toggling
      // whether a block is cleaned affects its clean pass (text cleaning also feeds the sfx pass) and the result.
      // The edit and the stale marking commit together.
      // Only what actually changes: saving a field back unchanged (a blur on an untouched box, a re-save of the same
      // style) leaves the stages as they were, instead of asking for a re-render that would produce the same image
      const stale = new Set<StageName>();
      const newSource = body.source_text !== undefined && body.source_text !== (block.source_text ?? "") ? body.source_text : undefined;
      const newTranslation = body.translated_text !== undefined && body.translated_text !== (block.translated_text ?? "") ? body.translated_text : undefined;
      if (newSource !== undefined) stale.add("translate").add("render");
      if (newTranslation !== undefined) stale.add("render");
      // A text somebody typed is theirs, and a run over the whole page leaves it alone; clearing it gives it back to the
      // machine. A hand-written translation stays when the source text under it changes: the block then says it needs
      // translating, and a person decides. One nobody knows the author of counts as the machine's from here on, or
      // correcting the text of an older page would never get it translated again
      const sourceEdited = newSource === undefined ? undefined : newSource.trim() !== "";
      const translationEdited = newTranslation !== undefined
        ? newTranslation.trim() !== ""
        : newSource !== undefined && block.translation_edited === undefined ? false : undefined;
      // An empty style is the automatic layout: stored as none
      const style = body.style === undefined ? undefined : body.style && Object.keys(body.style).length > 0 ? body.style : null;
      // Lettering changes only need the text burned again: what the block is lettered with, its named style's look under
      // its own fields, compared before and after
      const lettering = resolveStyle(named, style === undefined ? block.style : style);
      if (!sameStyle(lettering, resolveStyle(block.named_style, block.style))) stale.add("render");
      // `include` is sent when a person decides, and nothing else sends it: keeping a block in is as much their choice as
      // taking it out, and a level then leaves it either way. Only a change outdates anything
      const includeEdited = body.include !== undefined ? true : undefined;
      if (body.include !== undefined && body.include !== block.include) {
        for (const s of block.kind === "sfx" ? (["clean_sfx", "render"] as const) : (["clean_text", "clean_sfx", "render"] as const)) stale.add(s);
      }
      const fields = { sourceText: body.source_text, translatedText: body.translated_text, include: body.include, includeEdited, style, styleId: body.style_id, sourceEdited, translationEdited };
      if (!(await PageStore.updateBlock(params.id, params.idx, fields, [...stale]))) return status(404, { error: "block not found" });
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: t.Object({ id: IdParam, idx: t.Integer({ minimum: 1 }) }),
      body: t.Object({
        source_text: t.Optional(t.String({ maxLength: 2000 })),
        translated_text: t.Optional(t.String({ maxLength: 2000 })),
        /**
         * Whether the clean pass removes this block's lettering, as a person decided it: whatever it says is recorded as
         * their choice (`include_edited`), which no sound-effect level changes. Leave it out of any other save.
         */
        include: t.Optional(t.Boolean()),
        /** Lettering overrides, replacing the stored ones; null or {} resets to automatic (or to just the named style). */
        style: t.Optional(t.Nullable(StyleSchema)),
        /**
         * The workspace's named style to letter it in, under its own style; null for none. Its overrides are left as
         * they are: send `style` with it to clear them.
         */
        style_id: t.Optional(t.Nullable(t.Integer({ minimum: 1 }))),
      }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .post(
    "/pages/:id/blocks",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const { kind, include, include_edited, source_text, translated_text, source_edited, translation_edited, style, style_id, ...geometry } = body;
      const invalid = geometryError(check.page, geometry);
      if (invalid) return status(422, { error: invalid });
      if (style_id !== undefined && style_id !== null) {
        const found = await namedStyleError(check.page, style_id);
        if ("error" in found) return status(422, { error: found.error });
      }
      if (style?.box && (style.box.x + style.box.w > check.page.width || style.box.y + style.box.h > check.page.height)) {
        return status(422, { error: "text box extends outside the page" });
      }
      // Text and lettering style are stored in the same insert, so restoring a deleted region (undo) is one atomic request
      await PageStore.insertBlock(
        params.id, kind, geometry, include ?? true,
        { includeEdited: include_edited, sourceText: source_text, translatedText: translated_text, style, styleId: style_id, sourceEdited: source_edited, translationEdited: translation_edited },
        stagesAffectedBy(kind),
      );
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: IdParams,
      body: t.Object({
        kind: t.UnionEnum(["text", "sfx"]),
        include: t.Optional(t.Boolean()),
        /** Whether a person decided that; taken to be so when left out. */
        include_edited: t.Optional(t.Boolean()),
        /** Restored with the region (e.g. undoing a delete). */
        source_text: t.Optional(t.Nullable(t.String({ maxLength: 2000 }))),
        translated_text: t.Optional(t.Nullable(t.String({ maxLength: 2000 }))),
        /** Whether a person wrote those texts; taken to be so when left out. */
        source_edited: t.Optional(t.Boolean()),
        translation_edited: t.Optional(t.Boolean()),
        style: t.Optional(t.Nullable(StyleSchema)),
        /** The named style it is lettered in (restored with the region); the page's workspace's. */
        style_id: t.Optional(t.Nullable(t.Integer({ minimum: 1 }))),
        ...GeometryBody,
      }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .put(
    "/pages/:id/blocks/:idx",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const invalid = geometryError(check.page, body);
      if (invalid) return status(422, { error: invalid });
      const block = (await PageStore.readJob(params.id))?.blocks.find((b) => b.id === params.idx);
      if (!block || !(await PageStore.updateBlockGeometry(params.id, params.idx, body, stagesAffectedBy(block.kind)))) {
        return status(404, { error: "block not found" });
      }
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: t.Object({ id: IdParam, idx: t.Integer({ minimum: 1 }) }),
      body: t.Object(GeometryBody),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .delete(
    "/pages/:id/blocks/:idx",
    ({ params, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const block = (await PageStore.readJob(params.id))?.blocks.find((b) => b.id === params.idx);
      // Its lettering is no longer cleaned or typeset; OCR / translate of the remaining blocks is unaffected
      // (the sound-effect pass is built on the text pass, so a text block outdates both)
      const stale: StageName[] = block?.kind === "sfx" ? ["clean_sfx", "render"] : ["clean_text", "clean_sfx", "render"];
      if (!block || !(await PageStore.deleteBlock(params.id, params.idx, stale))) return status(404, { error: "block not found" });
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: t.Object({ id: IdParam, idx: t.Integer({ minimum: 1 }) }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody },
    },
  )

  .post(
    "/pages/:id/run",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const stage: RunnableStage = body.stage;
      if (stage === "ocr" || stage === "translate") {
        // Reading a block again needs only the reader: a translator not installed yet is no reason to refuse it
        const notReady = stage === "ocr" ? ocrNotReady() : enginesNotReady();
        if (notReady) return status(503, { error: notReady });
      }
      // The sound-effect pass reads clean-text.png: running it on an outdated text pass would bake that image in
      if (stage === "clean_sfx") {
        const textPass = (await PageStore.listStages(params.id)).find((s) => s.stage === "clean_text");
        if (textPass && textPass.status !== "fresh") return status(409, { error: "Clean text first: the text pass is out of date" });
      }

      // Pressing "Clean SFX" asks for the pass, so "off" from the page or the server isn't what is wanted. A request that
      // says "off" itself means it: the pass then leaves every effect not somebody's choice
      const asked = requestedSfxLevel(body);
      const level = stage === "clean_sfx" ? await sfxLevelFor(check.page, asked) : undefined;
      const sfxLevel = level === "off" && asked === undefined ? sfxLevelWhenOn() : level;

      try {
        // The page lock keeps edits out while this reads, processes and writes the blocks; the global queue shares the CPU
        await runExclusiveResult(() => {
          const pipeline = new PagePipeline(pageDir(params.id), () => {}, PageStore.repository(params.id));
          return runPageStage(params.id, pipeline, stage, pageEngines, { blockIds: body.block_ids, sfxLevel });
        }, `page ${params.id} ${stage}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error({ err, pageId: params.id, stage }, "Studio run failed");
        await PageStore.setStage(params.id, stage, "error", message).catch(() => {});
        return status(422, { error: message });
      }
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: IdParams,
      body: t.Object({
        stage: t.UnionEnum(["ocr", "translate", "clean_text", "clean_sfx", "render"]),
        /** Only these blocks (ocr / translate); cleaning and render always cover the whole page. */
        block_ids: t.Optional(t.Array(t.Integer({ minimum: 1 }), { minItems: 1, maxItems: 500 })),
        ...SfxRequest,
      }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody, 503: ErrBody },
    },
  )

  .post(
    "/pages/:id/place",
    ({ params, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      try {
        await runExclusiveResult(async () => {
          const job = await PageStore.readJob(params.id);
          if (!job) throw new Error("page has no blocks yet");
          const pipeline = new PagePipeline(pageDir(params.id), () => {}, PageStore.repository(params.id));
          await pipeline.placeText(job);
        }, `page ${params.id} place`);
      } catch (err) {
        // Nothing to place on yet (e.g. not cleaned): the preview simply waits
        return status(409, { error: err instanceof Error ? err.message : String(err) });
      }
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    { params: IdParams, response: { 200: PageDetail, 404: ErrBody, 409: ErrBody } },
  )

  .put(
    "/pages/:id/mask/:layer",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const dir = pageDir(params.id);
      if (!existsSync(join(dir, "mask.png"))) return status(409, { error: "page has no detected text mask yet" });

      // Sizes come from the image headers first: a small compressed PNG can declare huge dimensions, so nothing is
      // decoded until the upload is known to match the detector mask's size
      const expected = await imageSize(join(dir, "mask.png"));
      let bytes: Buffer;
      let declared: { width: number; height: number };
      try {
        bytes = decodeBase64Image(body.image);
        if (bytes.byteLength > MAX_MASK_BYTES) return status(422, { error: "mask layer too large" });
        declared = await imageSize(bytes);
      } catch {
        return status(422, { error: "mask layer must be a valid image" });
      }
      if (declared.width !== expected.width || declared.height !== expected.height) {
        return status(422, { error: `mask layer must be ${expected.width}×${expected.height}, the page size` });
      }
      let decoded: Awaited<ReturnType<typeof maskFromImage>>;
      try {
        decoded = await maskFromImage(bytes);
      } catch {
        return status(422, { error: "mask layer must be a valid image" });
      }

      const file = join(dir, MASK_LAYER_FILES[params.layer]);
      // An empty layer is stored as no file, so an untouched page keeps using the detector mask as-is
      const png = decoded.mask.some((v) => v === 1) ? await maskToPng(decoded.mask, decoded.width, decoded.height) : null;
      // Stale first: if the write fails, the dependent stages are already flagged rather than wrongly fresh
      await PageStore.markStale(params.id, ["clean_text", "clean_sfx", "render"]);
      if (png) {
        await PageStore.noteHandEdit(params.id);
        await Bun.write(file, png);
      } else {
        await rm(file, { force: true });
      }
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: t.Object({ id: IdParam, layer: t.UnionEnum(["add", "erase"]) }),
      /** PNG (base64 or data URL) at page size: white (or any bright pixel) = painted. */
      body: t.Object({ image: t.String({ maxLength: Math.ceil(MAX_MASK_BYTES / 3) * 4 + 64 }) }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .delete(
    "/pages/:id/mask/:layer",
    ({ params, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const file = join(pageDir(params.id), MASK_LAYER_FILES[params.layer]);
      if (existsSync(file)) {
        await PageStore.markStale(params.id, ["clean_text", "clean_sfx", "render"]);
        await rm(file, { force: true });
      }
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: t.Object({ id: IdParam, layer: t.UnionEnum(["add", "erase"]) }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody },
    },
  )

  .post(
    "/pages/:id/reclean",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const { page } = check;
      if (body.areas.some((a) => a.x + a.w > page.width || a.y + a.h > page.height)) {
        return status(422, { error: "an area extends outside the page" });
      }
      try {
        // Only part of a clean pass runs, so the clean stages keep their status; the result needs typesetting again.
        // Marked before the cleaned image is rewritten, so a failure after the write can't leave render looking fresh.
        await PageStore.markStale(params.id, ["render"]);
        await PageStore.noteHandEdit(params.id);
        await runExclusiveResult(async () => {
          const pipeline = new PagePipeline(pageDir(params.id), () => {}, PageStore.repository(params.id));
          await pipeline.recleanAreas(body.areas);
          // The blocks' self-check was measured before this fix: measure it again on the page as it is now
          const job = await pipeline.readJob();
          if (job) {
            await pipeline.refreshCleanCheck(job);
            await pipeline.writeJob(job);
          }
        }, `page ${params.id} re-clean`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error({ err, pageId: params.id }, "Studio re-clean failed");
        return status(422, { error: message });
      }
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: IdParams,
      body: t.Object({ areas: t.Array(AreaSchema, { minItems: 1, maxItems: 50 }) }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .post(
    "/pages/finalize",
    async ({ body }) => {
      const deleteRaw = body.delete_raw ?? false;
      const pages: { id: string; ok: boolean; reason: string | null; files: string[]; bytes: number }[] = [];
      // One page at a time, each under its own lock, read fresh there: a page may have been edited, run or finalized
      // since the list was shown
      for (const id of [...new Set(body.ids)]) {
        const plan = await withPageLock(id, async () => {
          const page = await PageStore.findById(id);
          if (!page) return { ok: false as const, reason: "page not found" };
          return body.dry_run ? planFinalize(page, deleteRaw) : finalizePage(page, deleteRaw);
        });
        pages.push(plan.ok ? { id, ok: true, reason: null, files: plan.files, bytes: plan.bytes } : { id, ok: false, reason: plan.reason, files: [], bytes: 0 });
      }
      return { pages, bytes: pages.reduce((sum, page) => sum + page.bytes, 0) };
    },
    {
      body: t.Object({
        ids: t.Array(IdParam, { minItems: 1, maxItems: 200 }),
        /** Delete the original too: the page becomes read-only for good, and the image is no longer recognised. */
        delete_raw: t.Optional(t.Boolean()),
        /** Report what would be deleted and the space freed, changing nothing. */
        dry_run: t.Optional(t.Boolean()),
      }),
      response: { 200: FinalizeResult },
    },
  )

  .patch(
    "/pages/:id/tuning",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      for (const [key, value] of Object.entries(body) as [TuningKey, number | null | undefined][]) {
        const invalid = value === null || value === undefined ? null : tuningError(key, value);
        if (invalid) return status(422, { error: invalid });
      }
      const before = PageStore.tuningOf(check.page);
      const after = applyTuning(before, body);
      // Only the knobs that moved outdate anything; detector confidence outdates nothing until the page is run again
      await PageStore.setTuning(params.id, after, staleStagesFor(before, after));
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: IdParams,
      body: t.Object({
        flat_tolerance: t.Optional(t.Nullable(t.Number())),
        mask_dilate: t.Optional(t.Nullable(t.Number())),
        detect_confidence: t.Optional(t.Nullable(t.Number())),
      }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .post(
    "/pages/:id/rerun",
    async ({ params, body, status }) => {
      // Admission under the page's lock: it marks the page queued, and a publish holding the lock must finish
      // deciding on the page it read before that happens. The run itself queues behind, outside this lock.
      const check = await withPageLock(params.id, async () => {
        // Running again is also how a finalized page (original kept) is redone
        const editable = await editablePage(params.id, { redo: true });
        if ("code" in editable) return editable;
        const result = await runStoredPage(params.id, {
          source: editable.page.source,
          sfxLevel: requestedSfxLevel(body),
          force: true,
        });
        // Only once the run is really under way: a refused start leaves the page finalized as it was
        if (result.ok && editable.page.finalizedAt !== null) await PageStore.clearFinalized(params.id);
        return { ...editable, result };
      });
      if ("code" in check) return status(check.code, { error: check.error });
      const { result } = check;
      if (!result.ok) return status(result.code === 404 ? 404 : result.code === 400 ? 422 : result.code, { error: result.error });
      return status(202, { job_id: result.job_id });
    },
    {
      params: IdParams,
      body: t.Optional(t.Object(SfxRequest)),
      response: { 202: t.Object({ job_id: t.String() }), 404: ErrBody, 409: ErrBody, 422: ErrBody, 429: ErrBody, 503: ErrBody },
    },
  )

  .post(
    "/pages/:id/publish",
    ({ params, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const blocker = publishBlocker(check.page, await PageStore.listStages(params.id));
      if (blocker) return status(409, { error: blocker });
      // A draft of a chapter page publishes over that page instead of itself
      const outcome = await publishDraft(check.page);
      if (!outcome.ok) return status(outcome.code, { error: outcome.error });
      return { revision: outcome.revision, notified: outcome.notified };
    }),
    { params: IdParams, response: { 200: PublishResult, 404: ErrBody, 409: ErrBody } },
  )

  .get(
    "/pages/:id/history",
    async ({ params, status }) => {
      if (!(await PageStore.findById(params.id))) return status(404, { error: "page not found" });
      return listHistory(params.id);
    },
    {
      params: IdParams,
      response: { 200: t.Array(t.Object({ revision: t.Integer(), published_at: t.String() })), 404: ErrBody },
    },
  )

  .get(
    "/pages/:id/history/:revision",
    async ({ params, status, set }) => {
      const file = Bun.file(historyFile(params.id, params.revision));
      if (!(await file.exists())) return status(404, { error: "revision not found" });
      // A revision's snapshot never changes
      set.headers["Cache-Control"] = "private, max-age=31536000, immutable";
      return file;
    },
    { params: t.Object({ id: IdParam, revision: t.Integer({ minimum: 1 }) }) },
  )

  .post(
    "/pages/:id/rollback",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      if (!(await restoreResult(params.id, body.revision))) return status(404, { error: "revision not found" });
      await PageStore.noteResultChanged(params.id);
      // The restored image no longer matches the blocks: a later re-render would replace it with the current text.
      // Rollback publishes on purpose despite the stale render (the one exception to the publish check).
      await PageStore.markStale(params.id, ["render"]);
      return publishPage(params.id);
    }),
    {
      params: IdParams,
      body: t.Object({ revision: t.Integer({ minimum: 1 }) }),
      response: { 200: PublishResult, 404: ErrBody, 409: ErrBody },
    },
  );
