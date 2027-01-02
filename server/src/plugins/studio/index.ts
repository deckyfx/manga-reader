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
 * GET   /studio/api/pages/:id/blocks/:idx        one block as stored (what an undo puts back is read through it)
 * POST  /studio/api/pages/:id/blocks/delete      remove several regions at once, answering with them as they were
 * POST  /studio/api/pages/:id/blocks/restore     put deleted regions back, under their own indices while those are free
 * PATCH /studio/api/pages/:id/blocks/:idx        edit source text / translation / include-in-cleaning / lettering style / named style (marks later stages stale)
 * POST  /studio/api/pages/:id/blocks/edit        the same edit on several blocks at once, all or none, answering with them as they were, confirm a line
 * GET   /studio/api/fonts                        the installed fonts a style can use besides Anime Ace
 * GET   /studio/api/fonts/:name                  a lettering font (regular / bold / italic / symbols / ascii / japanese), for the Studio's live preview
 * GET   /studio/api/fonts/installed/:file        an installed font, for the Studio's live preview
 * GET   /studio/api/fonts/symbols/OFL.txt        the licence the symbol font comes under (likewise ascii/, japanese/)
 * POST  /studio/api/pages/:id/place              find and store each block's text area (no burn), for the live preview
 * PUT   /studio/api/pages/:id/mask/:layer        save a painted mask layer (add / erase) as a PNG
 * DELETE /studio/api/pages/:id/mask/:layer       clear a painted mask layer
 * POST  /studio/api/pages/:id/reclean            re-clean only some areas of the latest cleaned page (or only what was painted there)
 * PUT   /studio/api/pages/:id/cleaned            put a patch back into the latest cleaned page (undo / redo of a re-clean)
 * PUT   /studio/api/pages/:id/retouch            paint a patch into the retouch layer drawn over the cleaned page
 * POST  /studio/api/pages/:id/run                re-run ocr / translate (all or some blocks), clean_text / clean_sfx, or render
 * PATCH /studio/api/pages/:id/tuning             set or clear the page's threshold overrides (marks what they outdate stale)
 * POST  /studio/api/pages/:id/rerun              run the whole pipeline again from the page's stored original
 * POST  /studio/api/pages/:id/stop               stop the page's run, queued or going (it ends "Stopped")
 * POST  /studio/api/pages/:id/publish            snapshot the result and push it to extension tabs showing the page (open checks don't stop it)
 * GET   /studio/api/pages/:id/history            published snapshots, newest first
 * GET   /studio/api/pages/:id/history/:revision  a snapshot image
 * POST  /studio/api/pages/:id/rollback           publish an earlier snapshot again
 *
 * Workspaces live in ./workspaces.ts and their lettering styles in ./styles.ts, find and replace over a chapter in
 * ./find-replace.ts, a chapter's script (every line in reading order) in ./script.ts, and the checks before publishing
 * in ./checks.ts.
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
import { runBeside, withPageLock } from "@/queue/page-queue";
import { fetchImage } from "@/services/image-fetch";
import { enginesNotReady, ocrNotReady, pageEngines } from "@/services/page-engines";
import { historyFile, listHistory, restoreResult } from "@/services/page-history";
import { finalizePage, planFinalize } from "@/services/page-finalize";
import { pageLocation, pageLocations, pageWorkspaces } from "@/services/page-location";
import { publishBlocker, publishDraft } from "@/services/draft-publish";
import { discardPage } from "@/services/page-discard";
import { publishPage } from "@/services/page-publish";
import { decodeBase64Image, MAX_IMAGE_BYTES, runStoredPage, stopPageRun, submitPageJob } from "@/services/page-jobs";
import { MASK_LAYER_FILES, PagePipeline, sfxChosen, type BlockShape, type PageBlock } from "@/services/page-pipeline";
import { runPageStage, sfxLevelFor, type RunnableStage } from "@/services/page-stages";
import { lockPage, resetPage, unlockPage } from "@/services/page-lock";
import { BUNDLED_FONTS, FONT_FILES, installedFontFile, isBundledFont, listInstalledFonts } from "@/services/typeset-service";
import { applyTuning, staleStagesFor, tuningError, type TuningKey } from "@/shared/page-tuning";
import { bakeStyle, type StyleLook } from "@/shared/text-styles";
import { FONT_NAMES, INSTALLED_FONT_PATTERN, type TextStyle } from "@/shared/typeset";
import { LookSchema, NamedStyleSchema, StyleSchema, toNamedStyle } from "@/plugins/studio/style-schemas";
import { stylesPlugin } from "@/plugins/studio/styles";
import { TextStyleStore, type NamedStyle } from "@/stores/text-style-store";
import { ASCII_FONT_LICENCE, JAPANESE_FONT_LICENCE, SYMBOL_FONT_LICENCE } from "@/lib/licences";
import { imageSize, maskFromImage, maskToPng } from "@/lib/mask";
import { pageDir, PageStore, type BlockFields, type StageName } from "@/stores/page-store";
import { planBlockEdit } from "@/services/block-edit";
import { MAX_BLOCKS_AT_ONCE } from "@/shared/block-batch";
import { editablePage } from "@/services/page-editable";
import { cropRaw, insidePage, latestCleaned, pasteRaw, readRaw, RETOUCH_FILE, undoablePatch, writeRetouch } from "@/services/retouch";
import sharp from "@/lib/sharp";
import { PageSummary, toSummary } from "@/plugins/studio/page-summary";
import { ImageVersionsSchema, pageImageVersions } from "@/plugins/studio/image-versions";
import { workspacesPlugin } from "@/plugins/studio/workspaces";
import { reportsPlugin } from "@/plugins/studio/reports";
import { findReplacePlugin } from "@/plugins/studio/find-replace";
import { checksPlugin } from "@/plugins/studio/checks";
import { scriptPlugin } from "@/plugins/studio/script";
import { requestedSfxLevel, SfxRequest, sfxLevelWhenOn } from "@/lib/sfx-request";

const log = childLogger("studio");

/** Images a page folder may hold; anything else is refused. */
const PAGE_FILES = [
  "original.png", "overlay.png", "mask.png", "mask-add.png", "mask-erase.png",
  "clean-text.png", "clean-sfx.png", RETOUCH_FILE, "render-overlay.png", "result.png",
] as const;

/** The bundled fonts under the OFL, each served with a link to its licence (at `/fonts/<name>/OFL.txt`). */
const FALLBACK_FONT_LICENCES: ReadonlySet<string> = new Set(["symbols", "ascii", "japanese"]);

/** Largest encoded mask layer accepted (a 1-bit page PNG is far smaller). */
const MAX_MASK_BYTES = 8 * 1024 * 1024;

/** Largest encoded patch of the retouch layer or the cleaned page accepted: as large as a page upload may be. */
const MAX_PATCH_BYTES = MAX_IMAGE_BYTES;

/** A body field holding a PNG (base64 or data URL) of at most `bytes` decoded. */
const ImageField = (bytes: number) => t.String({ maxLength: Math.ceil(bytes / 3) * 4 + 64 });

/**
 * A painted mask sent by the Studio (PNG, base64 or data URL; bright pixels = painted), checked to be `expected`'s
 * size. Sizes come from the image header first: a small compressed PNG can declare huge dimensions, so nothing is
 * decoded until the upload is known to match. Returns why it was refused instead, as a 422 message.
 */
async function readPaintedMask(image: string, expected: { width: number; height: number }, what: string): Promise<{ mask: Uint8Array } | { error: string }> {
  let bytes: Buffer;
  let declared: { width: number; height: number };
  try {
    bytes = decodeBase64Image(image);
    if (bytes.byteLength > MAX_MASK_BYTES) return { error: `${what} too large` };
    declared = await imageSize(bytes);
  } catch {
    return { error: `${what} must be a valid image` };
  }
  if (declared.width !== expected.width || declared.height !== expected.height) {
    return { error: `${what} must be ${expected.width}×${expected.height}, the page size` };
  }
  try {
    return { mask: (await maskFromImage(bytes)).mask };
  } catch {
    return { error: `${what} must be a valid image` };
  }
}

/**
 * A patch sent by the Studio (PNG, base64 or data URL) to be put at `at`, checked to lie inside the page from its
 * header before anything is decoded. Returns the encoded patch and its size, or why it was refused as a 422 message.
 */
async function readPatch(image: string, at: { x: number; y: number }, page: { width: number; height: number }): Promise<{ bytes: Buffer; width: number; height: number } | { error: string }> {
  let bytes: Buffer;
  let size: { width: number; height: number };
  try {
    bytes = decodeBase64Image(image);
    if (bytes.byteLength > MAX_PATCH_BYTES) return { error: "patch too large" };
    size = await imageSize(bytes);
  } catch {
    return { error: "patch must be a valid image" };
  }
  if (!insidePage({ ...at, w: size.width, h: size.height }, page)) return { error: "patch extends outside the page" };
  return { bytes, ...size };
}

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
  /** That style's look as the block was read; null without one. What a deleted block's undo keeps if the style goes. */
  named_style: t.Nullable(LookSchema),
  /** Where the last render placed the text (run-length mask), for the live preview; null before a render. */
  area: t.Nullable(StoredAreaSchema),
  /**
   * The self-check from the last clean: how this block was cleaned ("flat" fill, "gradient" fill or "lama"), and how
   * much of its lettering still shows (0–1). Null for a block that hasn't been cleaned.
   */
  clean: t.Nullable(t.Object({ method: t.String(), ink: t.Number() })),
  /** Its source text changed since it was last translated. */
  needs_translate: t.Boolean(),
  /** It changed since the page was last rendered: this block is why the render is out of date. */
  needs_render: t.Boolean(),
  /** Moved or reshaped since its text was read, so a reading of the page reads it again. */
  needs_ocr: t.Boolean(),
  /** A person wrote its source text / its translation: only a run on this very block, or starting the page over, replaces it. */
  source_edited: t.Boolean(),
  translation_edited: t.Boolean(),
  /** A person confirmed this line in the chapter's script; a change to its text takes that back. */
  confirmed: t.Boolean(),
  /** The revision of its texts; a writer names the one it read (see `rev` on PATCH). */
  text_rev: t.Integer(),
});

/** A page's threshold overrides (shared/page-tuning.ts); a key left out is the default. */
const TuningSchema = t.Object({
  flat_tolerance: t.Optional(t.Number()),
  gradient_tolerance: t.Optional(t.Number()),
  mask_dilate: t.Optional(t.Number()),
  detect_confidence: t.Optional(t.Number()),
});

/** What went with the page's latest translation by the language model besides its lines (shared/sent-notes.ts). */
const SentNotesSchema = t.Object({
  glossary: t.Array(t.Object({ ja: t.String(), en: t.String(), note: t.Nullable(t.String()) })),
  dictionary: t.Array(t.Object({
    word: t.String(),
    reading: t.String(),
    marked: t.Array(t.Object({ labels: t.Array(t.String()), gloss: t.String() })),
    plain: t.Array(t.String()),
  })),
  /** Entries sent as maybes, for words the page may have in another spelling or form; absent when none went. */
  related: t.Optional(t.Array(t.Object({ ja: t.String(), en: t.String(), note: t.Nullable(t.String()) }))),
});

const PageDetail = t.Object({
  page: PageSummary,
  stages: t.Array(StageSchema),
  blocks: t.Array(BlockSchema),
  tuning: TuningSchema,
  /** Null when its latest translation sent none: by an engine that takes none, or with nothing to tell. */
  translation_notes: t.Nullable(SentNotesSchema),
  /**
   * The named styles this page can use — its workspace's — and any its blocks use from elsewhere (a page copied from
   * another workspace keeps that one's). Empty for a loose page with none.
   */
  styles: t.Array(NamedStyleSchema),
  /**
   * Each page image's version but the result's (which is `page.result_seq`), from the file itself: it changes when the
   * file is written and only then, so the editor reloads an image exactly when it changed, whoever changed it.
   */
  image_versions: ImageVersionsSchema,
});

/** What a re-clean changed on the cleaned page: the box, and its pixels before and after (PNG data URLs). */
const CleanPatchSchema = t.Object({
  x: t.Integer(),
  y: t.Integer(),
  w: t.Integer(),
  h: t.Integer(),
  before: t.String(),
  after: t.String(),
});

/**
 * The page after a re-clean, with what it changed for undoing it through PUT …/cleaned: null when nothing did, or when
 * the change is too large to send back (`undo_too_large`), so the Studio records no undo that would be refused.
 */
const RecleanResult = t.Object({ ...PageDetail.properties, patch: t.Nullable(CleanPatchSchema), undo_too_large: t.Boolean() });

/**
 * Measures the blocks' leftover ink again on the cleaned page as it is now, after part of it was changed. Bookkeeping
 * for a change that has already happened: a failure is logged, not reported, since the request did what it asked.
 * The render was marked stale before the change, so nothing here can leave it looking fresh.
 */
async function refreshInk(pageId: string, label: string): Promise<void> {
  try {
    await runBeside(async () => {
      const pipeline = new PagePipeline(pageDir(pageId), () => {}, PageStore.repository(pageId));
      const job = await pipeline.readJob();
      if (job) {
        await pipeline.refreshCleanCheck(job);
        await pipeline.writeJob(job);
      }
    }, `page ${pageId} ${label}`);
  } catch (err) {
    log.warn({ err, pageId }, `Leftover ink not measured again after a ${label}`);
  }
}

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

function toBlock(block: PageBlock, page: { width: number; height: number }) {
  return {
    ...block,
    render: block.render ?? null,
    shape: block.shape ?? null,
    style: block.style ?? null,
    style_id: block.style_id ?? null,
    named_style: block.style_id === undefined ? null : block.named_style ?? null,
    area: block.area ?? null,
    clean: block.clean ?? null,
    include_edited: block.kind === "sfx" ? sfxChosen(block, page) : block.include_edited ?? false,
    needs_translate: block.needs_translate ?? false,
    needs_render: block.needs_render ?? false,
    needs_ocr: block.needs_ocr ?? false,
    source_edited: block.source_edited ?? false,
    translation_edited: block.translation_edited ?? false,
    confirmed: block.confirmed ?? false,
    text_rev: block.text_rev ?? 0,
  };
}

/** Everything the page editor shows, or null when the page doesn't exist. */
async function pageDetail(id: string) {
  const page = await PageStore.findById(id);
  if (!page) return null;
  const [stages, job, location, imageVersions] = await Promise.all([
    PageStore.listStages(id), PageStore.readJob(id), pageLocation(page), pageImageVersions(id),
  ]);
  return {
    page: { ...toSummary(page), location },
    stages: stages.map(toStage),
    blocks: job ? job.blocks.map((block) => toBlock(block, job)) : [],
    tuning: PageStore.tuningOf(page),
    translation_notes: PageStore.sentNotesOf(page),
    styles: await stylesFor(page.workspaceId, job?.blocks ?? []),
    image_versions: imageVersions,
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
 * The named style a block on this page may be given — the page's workspace's, or the one the block already has (kept by
 * a page copied from elsewhere) — or why it may not.
 */
async function styleForBlock(page: Page, styleId: number, current?: number): Promise<{ error: string } | { style: NamedStyle }> {
  const style = await TextStyleStore.findById(styleId);
  if (!style) return { error: "there is no such style" };
  if (style.id !== current && style.workspaceId !== page.workspaceId) {
    return { error: page.workspaceId === null ? "this page isn't in a workspace, so it has no styles" : "that style belongs to another workspace" };
  }
  return { style };
}

/**
 * The look of the named style an edit gives the block, for planning it (see `planBlockEdit`), or why the block may not
 * have it. Nothing to look up when the edit names none, or takes it off.
 */
async function namedLookForEdit(page: Page, block: PageBlock, styleId: number | null | undefined): Promise<{ error: string } | { look?: StyleLook }> {
  if (styleId === undefined || styleId === null) return {};
  const found = await styleForBlock(page, styleId, block.style_id);
  return "error" in found ? found : { look: found.style.look };
}

/** An edit of a block's text, cleaning choice or style, as PATCH .../blocks/:idx and the batch edit take it. */
const BlockEditBody = {
  /** Null puts back a source text that was never read (an undo of typing one); it then counts as nobody's. */
  source_text: t.Optional(t.Nullable(t.String({ maxLength: 2000 }))),
  translated_text: t.Optional(t.String({ maxLength: 2000 })),
  /**
   * Whether the clean pass removes this block's lettering, as a person decided it: whatever it says is recorded as
   * their choice (`include_edited`), which no sound-effect level changes. Leave it out of any other save.
   */
  include: t.Optional(t.Boolean()),
  /** Whether `include` is a person's choice; taken to be so when left out. An undo sends it. Only alongside `include`. */
  include_edited: t.Optional(t.Boolean()),
  /** Lettering overrides, replacing the stored ones; null or {} resets to automatic (or to just the named style). */
  style: t.Optional(t.Nullable(StyleSchema)),
  /**
   * The workspace's named style to letter it in, under its own style; null for none. Its overrides are left as they
   * are: send `style` with it to clear them.
   */
  style_id: t.Optional(t.Nullable(t.Integer({ minimum: 1 }))),
  /**
   * Drops the block's own look fields and keeps where its text sits (offset, box, rotation), as the block has them when
   * the edit is made: what choosing a style does, without reading the block first. Not with `style`.
   */
  clear_look: t.Optional(t.Boolean()),
  /**
   * Whether a person wrote the text sent with this edit; taken to be so (when it isn't empty) when left out. An undo
   * sends it to give a machine's text back to the machine, and it is stored even when the text is the same. Only
   * alongside that text.
   */
  source_edited: t.Optional(t.Boolean()),
  translation_edited: t.Optional(t.Boolean()),
  /** Whether the region still has to be read, as an undo puts it back. Only alongside `source_text`. */
  needs_ocr: t.Optional(t.Boolean()),
  /**
   * Confirm the line (true) or take that back (false), as the chapter's script does. Sent with a new text it
   * confirms that text; a text changed without it takes back an earlier confirmation.
   */
  confirmed: t.Optional(t.Boolean()),
  /**
   * The block's text revision (`text_rev`) its sender read. Given, the request is refused (409) when the block
   * holds another revision now. Required with `confirmed: true`, which approves both texts at that revision.
   * The canvas sends none, and writes over whatever is there.
   */
  rev: t.Optional(t.Integer({ minimum: 0 })),
  /**
   * Makes it a text block or a sound effect (the detector took one for the other): it leaves one clean pass for the
   * other, is cleaned as the new kind by a person's choice, and a block made text is read and translated. Only with
   * `include`, `include_edited`, `needs_ocr` and `needs_translate`, which an undo sends to put back what the change
   * replaced. Not `t.UnionEnum`, whose default Elysia would fill into every edit that says nothing of the kind.
   */
  kind: optionalEnum(["text", "sfx"] as const),
  /** Whether the block waits for a translation, as an undo of a kind change puts it back. Only alongside `kind`. */
  needs_translate: t.Optional(t.Boolean()),
};

/** Why an edit of `block` can't be made as sent, or null when it can. */
function editRefusal(
  page: Page,
  block: PageBlock | undefined,
  body: {
    source_text?: string | null; translated_text?: string; include?: boolean; include_edited?: boolean; style?: TextStyle | null;
    style_id?: number | null; clear_look?: boolean; source_edited?: boolean; translation_edited?: boolean; needs_ocr?: boolean; confirmed?: boolean; rev?: number;
    kind?: "text" | "sfx"; needs_translate?: boolean;
  },
): { code: 404 | 409 | 422; error: string } | null {
  if (body.source_text === undefined && body.translated_text === undefined && body.include === undefined && body.style === undefined
    && body.style_id === undefined && !body.clear_look && body.confirmed === undefined && body.kind === undefined) {
    return { code: 422, error: "nothing to update" };
  }
  // A new kind decides what is cleaned and read by itself: texts, styles or a confirmation sent with it would be planned
  // for the block as the old kind
  if (body.kind !== undefined && (body.source_text !== undefined || body.translated_text !== undefined || body.style !== undefined
    || body.style_id !== undefined || body.clear_look || body.confirmed !== undefined)) {
    return { code: 422, error: "a block's kind is changed by itself, with only whether it is cleaned and read" };
  }
  if (body.clear_look && body.style !== undefined) return { code: 422, error: "a style is either sent or its look cleared, not both" };
  if ((body.source_edited !== undefined && body.source_text === undefined) || (body.translation_edited !== undefined && body.translated_text === undefined)) {
    return { code: 422, error: "who wrote a text can only be said along with that text" };
  }
  if (body.needs_ocr !== undefined && body.source_text === undefined && body.kind === undefined) {
    return { code: 422, error: "whether to read a region again goes with its source text or its kind" };
  }
  if (body.include_edited !== undefined && body.include === undefined) return { code: 422, error: "whose choice the cleaning is goes with that choice" };
  if (body.needs_translate !== undefined && body.kind === undefined) return { code: 422, error: "whether a block waits for a translation goes with its kind" };
  const box = body.style?.box;
  if (box && (box.x + box.w > page.width || box.y + box.h > page.height)) return { code: 422, error: "text box extends outside the page" };
  if (!block) return { code: 404, error: "block not found" };
  // A writer that names the text revision it read (the script always does) is refused when the block has moved on
  // since — an edit on the canvas, a run, a block detection made again — rather than overwriting text it never
  // saw. A confirmation names it always: it approves both texts exactly as they were at that revision
  if (body.confirmed === true && body.rev === undefined) return { code: 422, error: "a confirmation says which text revision it approves (rev)" };
  if (body.rev !== undefined && body.rev !== (block.text_rev ?? 0)) return { code: 409, error: "this line changed since it was read — look at it again" };
  return null;
}

export const studioPlugin = new Elysia({ prefix: "/studio/api" })
  .use(workspacesPlugin)
  .use(reportsPlugin)
  .use(stylesPlugin)
  .use(findReplacePlugin)
  .use(checksPlugin)
  .use(scriptPlugin)

  .get(
    "/pages",
    async ({ query }) => {
      const pages = await PageStore.listFiltered({
        filed: query.filed ?? "inbox",
        ...(query.chapter_id !== undefined ? { chapterId: query.chapter_id } : {}),
        ...(query.q !== undefined ? { search: query.q } : {}),
      });
      const [located, workedIn] = await Promise.all([pageLocations(pages), pageWorkspaces(pages)]);
      return pages.map((page) => ({ ...toSummary(page), location: located.get(page.id) ?? null, worked_in: workedIn.get(page.id) ?? null }));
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
      const check = await editablePage(params.id, { allowLocked: true });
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
          /**
           * Fonts a style can choose besides Anime Ace, by file name (what a style's `font` names): the server's fonts
           * folder's, and those that come with the server (`bundled`; Comic Neue).
           */
          installed: t.Array(t.Object({ file: t.String(), bytes: t.Integer(), bundled: t.Boolean() })),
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
        headers: {
          "content-type": params.file.toLowerCase().endsWith(".otf") ? "font/otf" : "font/ttf",
          "cache-control": "no-cache",
          // One that comes with the server is handed on with its licence, as the fallbacks are
          ...(isBundledFont(params.file) && file.name === BUNDLED_FONTS[params.file] ? { link: `</studio/api/fonts/ascii/OFL.txt>; rel="license"` } : {}),
        },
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
        ...(FALLBACK_FONT_LICENCES.has(params.name) ? { link: `</studio/api/fonts/${params.name}/OFL.txt>; rel="license"` } : {}),
      },
    }),
    { params: t.Object({ name: t.UnionEnum([...FONT_NAMES]) }) },
  )

  .get("/fonts/symbols/OFL.txt", () => new Response(SYMBOL_FONT_LICENCE, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" },
  }))
  .get("/fonts/ascii/OFL.txt", () => new Response(ASCII_FONT_LICENCE, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" },
  }))
  .get("/fonts/japanese/OFL.txt", () => new Response(JAPANESE_FONT_LICENCE, {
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
      const block = (await PageStore.readJob(params.id))?.blocks.find((b) => b.id === params.idx);
      const refused = editRefusal(check.page, block, body);
      if (refused) return status(refused.code, { error: refused.error });
      if (!block) return status(404, { error: "block not found" });
      const named = await namedLookForEdit(check.page, block, body.style_id);
      if ("error" in named) return status(422, { error: named.error });
      // The edit and the stale marking commit together
      const { fields, stale } = planBlockEdit(block, body, { namedLook: named.look });
      if (!(await PageStore.updateBlock(params.id, params.idx, fields, stale))) return status(404, { error: "block not found" });
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: t.Object({ id: IdParam, idx: t.Integer({ minimum: 1 }) }),
      body: t.Object(BlockEditBody),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .post(
    "/pages/:id/blocks/edit",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const job = await PageStore.readJob(params.id);
      if (!job) return status(404, { error: "block not found" });
      // Each edit is planned from the block as stored, so a block named twice would have its second edit planned
      // without the first (a confirmation on one and a new text on the other would store that text as confirmed)
      const named = body.edits.map((edit) => edit.idx);
      const twice = named.find((idx, i) => named.indexOf(idx) !== i);
      if (twice !== undefined) return status(422, { error: `#${twice}: one edit per block` });
      const planned: { idx: number; fields: BlockFields; staleStages: StageName[] }[] = [];
      const before: PageBlock[] = [];
      for (const { idx, ...edit } of body.edits) {
        const block = job.blocks.find((b) => b.id === idx);
        const refused = editRefusal(check.page, block, edit);
        if (refused) return status(refused.code, { error: `#${idx}: ${refused.error}` });
        if (!block) return status(404, { error: `#${idx}: block not found` });
        const look = await namedLookForEdit(check.page, block, edit.style_id);
        if ("error" in look) return status(422, { error: `#${idx}: ${look.error}` });
        const { fields, stale } = planBlockEdit(block, edit, { namedLook: look.look });
        planned.push({ idx, fields, staleStages: stale });
        before.push(block);
      }
      if (!(await PageStore.updateBlocks(params.id, planned))) return status(404, { error: "block not found" });
      const page = await pageDetail(params.id);
      if (!page) return status(404, { error: "page not found" });
      // Each block as it was just before, read under the lock and in the order the edits came: what an undo puts back
      return { page, before: before.map((block) => toBlock(block, job)) };
    }),
    {
      params: IdParams,
      body: t.Object({
        /** One edit per block, as PATCH .../blocks/:idx takes it; all of them are made, or none is. */
        edits: t.Array(t.Object({ idx: t.Integer({ minimum: 1 }), ...BlockEditBody }), { minItems: 1, maxItems: MAX_BLOCKS_AT_ONCE }),
      }),
      response: { 200: t.Object({ page: PageDetail, before: t.Array(BlockSchema) }), 404: ErrBody, 409: ErrBody, 422: ErrBody },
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
        const found = await styleForBlock(check.page, style_id);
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

  .get(
    "/pages/:id/blocks/:idx",
    async ({ params, status }) => {
      const job = await PageStore.readJob(params.id);
      const block = job?.blocks.find((b) => b.id === params.idx);
      return job && block ? toBlock(block, job) : status(404, { error: "block not found" });
    },
    { params: t.Object({ id: IdParam, idx: t.Integer({ minimum: 1 }) }), response: { 200: BlockSchema, 404: ErrBody } },
  )

  .post(
    "/pages/:id/blocks/delete",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const job = await PageStore.readJob(params.id);
      const wanted = new Set(body.ids);
      const deleted = (job?.blocks ?? []).filter((b) => wanted.has(b.id));
      if (!job || deleted.length !== wanted.size) return status(404, { error: "block not found" });
      const stale = new Set<StageName>();
      for (const block of deleted) for (const stage of block.kind === "sfx" ? ["clean_sfx", "render"] as const : ["clean_text", "clean_sfx", "render"] as const) stale.add(stage);
      if (!(await PageStore.deleteBlocks(params.id, [...wanted], [...stale]))) return status(404, { error: "block not found" });
      const page = await pageDetail(params.id);
      if (!page) return status(404, { error: "page not found" });
      // Each block as it was when it went, read under the lock: what an undo puts back is what was deleted, including
      // an edit saved a moment before that the client's copy of the page may not show yet
      return { page, deleted: deleted.map((block) => toBlock(block, job)) };
    }),
    {
      params: IdParams,
      body: t.Object({ ids: t.Array(t.Integer({ minimum: 1 }), { minItems: 1, maxItems: MAX_BLOCKS_AT_ONCE }) }),
      response: { 200: t.Object({ page: PageDetail, deleted: t.Array(BlockSchema) }), 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .post(
    "/pages/:id/blocks/restore",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const geometryOf = (block: (typeof body.blocks)[number]) =>
        ({ x: block.x, y: block.y, w: block.w, h: block.h, ...(block.shape ? { shape: block.shape } : {}) });
      for (const block of body.blocks) {
        const invalid = geometryError(check.page, geometryOf(block));
        if (invalid) return status(422, { error: `#${block.idx}: ${invalid}` });
        const box = block.style?.box;
        if (box && (box.x + box.w > check.page.width || box.y + box.h > check.page.height)) {
          return status(422, { error: `#${block.idx}: text box extends outside the page` });
        }
      }
      // A block comes back in its named style while the page can still use it; one deleted since, or another
      // workspace's (a copied page's), gives the block the look it had instead, as deleting it would have
      const looks = new Map<number, NamedStyle>();
      for (const style of await TextStyleStore.byIds(body.blocks.flatMap((block) => (block.style_id ? [block.style_id] : [])))) looks.set(style.id, style);
      const lettering = (block: (typeof body.blocks)[number]): { style: TextStyle | null; styleId: number | null } => {
        if (!block.style_id) return { style: block.style, styleId: null };
        const style = looks.get(block.style_id);
        if (style && style.workspaceId === check.page.workspaceId) return { style: block.style, styleId: style.id };
        // The look it had when it was deleted; the style's own only for a client that didn't send it
        return { style: bakeStyle(block.named_style ?? style?.look, block.style), styleId: null };
      };
      const ids = await PageStore.restoreBlocks(
        params.id,
        body.blocks.map((block) => ({
          idx: block.idx,
          kind: block.kind,
          geometry: geometryOf(block),
          include: block.include,
          content: {
            includeEdited: block.include_edited,
            sourceText: block.source_text,
            translatedText: block.translated_text,
            ...lettering(block),
            sourceEdited: block.source_edited,
            translationEdited: block.translation_edited,
          },
        })),
        [...new Set(body.blocks.flatMap((block) => stagesAffectedBy(block.kind)))],
      );
      const page = await pageDetail(params.id);
      return page ? { page, ids } : status(404, { error: "page not found" });
    }),
    {
      params: IdParams,
      body: t.Object({
        /** Deleted blocks as the delete answered with them; each goes back under its own index while that is free. */
        blocks: t.Array(t.Object({
          idx: t.Integer({ minimum: 1 }),
          kind: t.UnionEnum(["text", "sfx"]),
          include: t.Boolean(),
          include_edited: t.Boolean(),
          source_text: t.Nullable(t.String({ maxLength: 2000 })),
          translated_text: t.Nullable(t.String({ maxLength: 2000 })),
          source_edited: t.Boolean(),
          translation_edited: t.Boolean(),
          style: t.Nullable(StyleSchema),
          /** Its named style, and that style's look when it was deleted: kept when the style can't be named again. */
          style_id: t.Optional(t.Nullable(t.Integer({ minimum: 1 }))),
          named_style: t.Optional(t.Nullable(LookSchema)),
          ...GeometryBody,
        }), { minItems: 1, maxItems: MAX_BLOCKS_AT_ONCE }),
      }),
      response: { 200: t.Object({ page: PageDetail, ids: t.Array(t.Integer()) }), 404: ErrBody, 409: ErrBody, 422: ErrBody },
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
        // The page lock keeps edits out (and waits for the page's own run) while this reads, processes and writes the
        // blocks; it doesn't wait for other pages' runs (runBeside), and the heavy models take their turns call by call
        await runBeside(() => {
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
        await runBeside(async () => {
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

      const { width, height } = await imageSize(join(dir, "mask.png"));
      const read = await readPaintedMask(body.image, { width, height }, "mask layer");
      if ("error" in read) return status(422, { error: read.error });

      const file = join(dir, MASK_LAYER_FILES[params.layer]);
      // An empty layer is stored as no file, so an untouched page keeps using the detector mask as-is
      const png = read.mask.some((v) => v === 1) ? await maskToPng(read.mask, width, height) : null;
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
      body: t.Object({ image: ImageField(MAX_MASK_BYTES) }),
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
      let painted: Uint8Array | undefined;
      if (body.mask !== undefined) {
        const read = await readPaintedMask(body.mask, page, "painted mask");
        if ("error" in read) return status(422, { error: read.error });
        painted = read.mask;
      }
      let patch: Awaited<ReturnType<PagePipeline["recleanAreas"]>>["patch"];
      try {
        // Only part of a clean pass runs, so the clean stages keep their status; the result needs typesetting again.
        // Marked before the cleaned image is rewritten, so a failure after the write can't leave render looking fresh.
        await PageStore.markStale(params.id, ["render"]);
        await PageStore.noteHandEdit(params.id);
        patch = await runBeside(async () => {
          const pipeline = new PagePipeline(pageDir(params.id), () => {}, PageStore.repository(params.id));
          return (await pipeline.recleanAreas(body.areas, painted)).patch;
        }, `page ${params.id} re-clean`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error({ err, pageId: params.id }, "Studio re-clean failed");
        return status(422, { error: message });
      }
      // The blocks' self-check was measured before this fix: measure it again on the page as it is now
      await refreshInk(params.id, "re-clean");
      const detail = await pageDetail(params.id);
      const undo = undoablePatch(patch, MAX_PATCH_BYTES);
      return detail ? { ...detail, patch: undo.patch, undo_too_large: undo.tooLarge } : status(404, { error: "page not found" });
    }),
    {
      params: IdParams,
      body: t.Object({
        areas: t.Array(AreaSchema, { minItems: 1, maxItems: 50 }),
        /**
         * Page-size PNG (base64 or data URL), bright pixels = painted: only those are cleaned inside the areas, instead
         * of the text mask. The remove brush sends what was painted over a leftover.
         */
        mask: t.Optional(ImageField(MAX_MASK_BYTES)),
      }),
      response: { 200: RecleanResult, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .put(
    "/pages/:id/cleaned",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const dir = pageDir(params.id);
      const output = latestCleaned(dir);
      if (!existsSync(join(dir, output))) return status(409, { error: "page has no cleaned image yet" });
      const at = { x: body.x, y: body.y };
      const patch = await readPatch(body.image, at, check.page);
      if ("error" in patch) return status(422, { error: patch.error });
      const expected = await readPatch(body.expect, at, check.page);
      if ("error" in expected) return status(422, { error: expected.error });
      if (expected.width !== patch.width || expected.height !== patch.height) return status(422, { error: "patch and expect differ in size" });

      const box = { ...at, w: patch.width, h: patch.height };
      const page = await readRaw(join(dir, output));
      let pixels: Buffer, now: Buffer;
      try {
        pixels = (await readRaw(patch.bytes)).data;
        now = (await readRaw(expected.bytes)).data;
      } catch {
        return status(422, { error: "patch must be a valid image" });
      }
      // The page must still be as the patch found it: after a clean of the whole page, or another change over this
      // spot, putting old pixels back would paste a piece of an earlier page into the new one
      if (!cropRaw(page, box).equals(now)) return status(409, { error: "the cleaned page has changed there since" });

      await PageStore.markStale(params.id, ["render"]);
      await PageStore.noteHandEdit(params.id);
      pasteRaw(page, box, pixels);
      await sharp(page.data, { raw: { width: page.width, height: page.height, channels: 3 } }).png().toFile(join(dir, output));
      // From here the undo has happened: as after a re-clean, the blocks' leftover ink is measured on the page as it is now
      await refreshInk(params.id, "cleaned patch");
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: IdParams,
      body: t.Object({
        x: t.Integer({ minimum: 0 }),
        y: t.Integer({ minimum: 0 }),
        /** The pixels to put there (PNG, base64 or data URL)… */
        image: ImageField(MAX_PATCH_BYTES),
        /** …and the pixels that must be there now, the same size: the other side of the re-clean's patch. */
        expect: ImageField(MAX_PATCH_BYTES),
      }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .put(
    "/pages/:id/retouch",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id);
      if ("code" in check) return status(check.code, { error: check.error });
      const dir = pageDir(params.id);
      // The layer is drawn over the cleaned page: without one, it would be painted over nothing the render reads
      if (!existsSync(join(dir, latestCleaned(dir)))) return status(409, { error: "page has no cleaned image yet" });
      const at = { x: body.x, y: body.y };
      const patch = await readPatch(body.image, at, check.page);
      if ("error" in patch) return status(422, { error: patch.error });
      // Stale first: if the write fails, the render is already flagged rather than wrongly fresh
      await PageStore.markStale(params.id, ["render"]);
      try {
        if (await writeRetouch(dir, check.page, at, patch.bytes)) await PageStore.noteHandEdit(params.id);
      } catch {
        return status(422, { error: "patch must be a valid image" });
      }
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: IdParams,
      body: t.Object({
        x: t.Integer({ minimum: 0 }),
        y: t.Integer({ minimum: 0 }),
        /**
         * The layer's pixels inside the patch's box (PNG with transparency, base64 or data URL); they replace what the
         * layer held there, so transparent pixels take earlier strokes off.
         */
        image: ImageField(MAX_PATCH_BYTES),
      }),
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
        gradient_tolerance: t.Optional(t.Nullable(t.Number())),
        mask_dilate: t.Optional(t.Nullable(t.Number())),
        detect_confidence: t.Optional(t.Nullable(t.Number())),
      }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .post(
    "/pages/:id/lock",
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const outcome = body.locked ? await lockPage(params.id) : await unlockPage(params.id);
      if ("code" in outcome) return status(outcome.code, { error: outcome.error });
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    {
      params: IdParams,
      body: t.Object({
        /** True: nothing changes the page until it is unlocked (one never worked on is finished as its original). */
        locked: t.Boolean(),
      }),
      response: { 200: PageDetail, 404: ErrBody, 409: ErrBody },
    },
  )

  .post(
    "/pages/:id/reset",
    ({ params, status }) => withPageLock(params.id, async () => {
      const outcome = await resetPage(params.id);
      if ("code" in outcome) return status(outcome.code, { error: outcome.error });
      return (await pageDetail(params.id)) ?? status(404, { error: "page not found" });
    }),
    { params: IdParams, response: { 200: PageDetail, 404: ErrBody, 409: ErrBody } },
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
    "/pages/:id/stop",
    // Not under the page's lock: its run holds it for as long as it runs, and a stop that waited for it would only
    // arrive once there was nothing left to stop. Stopping changes nothing a run hadn't finished
    async ({ params, status }) => {
      if (!(await PageStore.findById(params.id))) return status(404, { error: "page not found" });
      if (!stopPageRun(params.id)) return status(409, { error: "this page isn't being translated" });
      return status(202, { stopped: true });
    },
    { params: IdParams, response: { 202: t.Object({ stopped: t.Boolean() }), 404: ErrBody, 409: ErrBody } },
  )

  .post(
    "/pages/:id/publish",
    ({ params, status }) => withPageLock(params.id, async () => {
      const check = await editablePage(params.id, { allowLocked: true });
      if ("code" in check) return status(check.code, { error: check.error });
      const blocker = publishBlocker(check.page, await PageStore.listStages(params.id));
      if (blocker) return status(409, { error: blocker });
      // A draft of a chapter page publishes over that page instead of itself
      // Open checks never hold a publish back: the Studio warns before, and this says what went out with it
      const outcome = await publishDraft(check.page, { countChecks: true });
      if ("code" in outcome) return status(outcome.code, { error: outcome.error });
      return { revision: outcome.revision, notified: outcome.notified, open_checks: outcome.openChecks ?? null };
    }),
    {
      params: IdParams,
      response: {
        200: t.Composite([PublishResult, t.Object({ /** Checks nobody dismissed on the page as it was published; null when they couldn't be worked out. */ open_checks: t.Nullable(t.Integer()) })]),
        404: ErrBody,
        409: ErrBody,
      },
    },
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
      return publishPage(params.id, { bubblesOf: body.revision });
    }),
    {
      params: IdParams,
      body: t.Object({ revision: t.Integer({ minimum: 1 }) }),
      response: { 200: PublishResult, 404: ErrBody, 409: ErrBody },
    },
  );
