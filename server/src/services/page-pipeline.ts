/**
 * Manga page translation pipeline, shared by the `bun run page` CLI and POST /api/translate-page.
 * Every stage reads and writes files in one job directory, so each result can be inspected (and
 * fixed) before the next stage runs:
 *
 *   detect     original.png → mask.png, overlay.png, blocks.json
 *   ocr        crops/<id>.png, source text per text block
 *   translate  translated text per text block
 *   clean      clean-text.png (bubbles, captions)  ·  clean-sfx.png (sound effects, optional)
 *   render     patches/<id>.png, render-overlay.png, result.png
 */
import sharp from "@/lib/sharp";
// Types only, erased at build: the value has to come through the shim (see lib/sharp.ts)
import type { OverlayOptions, Sharp } from "sharp";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { copyFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { blockOwnerMask, labelComponents, maskFromImage, maskToPng, selectBlockMask, type BlockKind, type Box } from "@/lib/mask";
import { textSegModelPath, withTextSegmenter } from "@/services/text-seg-service";
import { detectBubbles } from "@/services/bubble-service";
import { getInpainter, inpaintModelPath, planClean, type CleanMethod, type CleanTuning } from "@/services/inpaint-service";
import type { PageTuning } from "@/shared/page-tuning";
import { leftoverInk } from "@/services/clean-check";
import { getTypesetter, isDarkBackground, separateAreas, textAreaFor, type TextArea } from "@/services/typeset-service";
import { childLogger } from "@/lib/logger";
import { blockExclusion, readsAsNothing } from "@/services/block-filter";
import { joinedShare, levelTakes } from "@/services/sfx-choice";
import type { SfxLevel } from "@/shared/sfx-level";
import { pageContext, type TranslatedLine, type TranslationContext } from "@/services/translation-context";
import type { SeriesNotes } from "@/stores/series-notes-store";
import { mergeSent, sentAnything, type SentNotes } from "@/shared/sent-notes";
import { PartialTranslation, untranslatedMessage } from "@/services/partial-translation";
import { installedFontsIn, rectArea, shiftArea, storedArea, typesetPage, type StoredArea, type TextStyle, type TypesetEntry } from "@/shared/typeset";
import { resolveStyle, type StyleLook } from "@/shared/text-styles";
import { cleanPatch, latestCleaned, RETOUCH_FILE, withRetouch, type CleanPatch } from "@/services/retouch";

export type PageStage = "detecting" | "ocr" | "translating" | "cleaning" | "typesetting";

/**
 * Region outline drawn in the Studio. The block's box (x, y, w, h) always bounds it and is what the stages use for
 * cropping and cleaning; polygon points are in page pixels.
 */
export type BlockShape =
  | { type: "rect" }
  | { type: "ellipse" }
  | { type: "polygon"; points: { x: number; y: number }[] };

export interface PageBlock extends Box {
  id: number;
  kind: BlockKind;
  /** Absent for detector blocks and plain rectangles. */
  shape?: BlockShape;
  /** Whether the clean stages remove this block's lettering. */
  include: boolean;
  /** A person decided that: cleaning sound effects at some level leaves it as it is. Undefined: not known. */
  include_edited?: boolean;
  source_text: string | null;
  translated_text: string | null;
  /** Filled by `render`: the typeset result, kept for review and later manual overrides. */
  render?: { font_size: number; lines: string[]; area: Box; fits: boolean };
  /** Lettering overrides set in the Studio (font, size, colours, alignment, rotation, text box). */
  style?: TextStyle;
  /** The workspace's named style it is lettered in, under `style` (see shared/text-styles.ts). */
  style_id?: number;
  /** That style's look as it was when the page was read; never stored with the block. */
  named_style?: StyleLook;
  /** Filled by `render`: where the text was placed, reused by the Studio's live preview. */
  area?: StoredArea;
  /** Filled by `clean`: how this block was cleaned, and how much of its lettering still shows. */
  clean?: { method: CleanMethod; ink: number };
  /** Changed since the last translation of it (its source text did): set by edits and OCR, cleared by `translate`. */
  needs_translate?: boolean;
  /** Changed since the last render (text, style, shape, cleaning): set by edits, cleared by `render`. */
  needs_render?: boolean;
  /** Moved or reshaped since its text was read: set by edits, cleared by `ocr`. */
  needs_ocr?: boolean;
  /** A person wrote `source_text`: an `ocr` of the whole page leaves it alone. */
  source_edited?: boolean;
  /** A person wrote `translated_text`: a `translate` of the whole page leaves it alone. Undefined: not known. */
  translation_edited?: boolean;
  /**
   * A person confirmed the line in the chapter's script. It vouches for the text as it is, so a reading or a
   * translation that changes the text takes it back.
   */
  confirmed?: boolean;
  /** The revision of its texts as stored (see `page_blocks.text_rev`); the store gives every new text a new one. */
  text_rev?: number;
}

/**
 * Whether this block's text still has to be read: never read, or its region moved since. Never one a person wrote — nor
 * one that may be: a region moved before that was recorded has no `needs_ocr`, so it keeps the text it has until its
 * block is read by id.
 */
export function awaitsReading(b: PageBlock): boolean {
  return b.kind === "text" && !b.source_edited && (b.source_text === null || b.needs_ocr === true);
}

/**
 * Whether this block has something to translate. `include` is one decision, not three: a block left out of cleaning
 * must not be translated or lettered either, or the page ends up with English printed over Japanese nobody removed.
 */
const translatable = (b: PageBlock): boolean => b.kind === "text" && b.include && Boolean(b.source_text?.trim());

/**
 * Whether translating the whole page includes this block. Never one whose translation a person wrote — nor one that may
 * be: a block edited before authorship was recorded can have a new source text *and* a hand-written translation of it,
 * which looks exactly like an outdated machine translation. It keeps what it has and goes on saying it needs
 * translating, for whoever opens the page to decide; asked for by id, either is replaced.
 */
export function translatesWithPage(b: PageBlock): boolean {
  if (!translatable(b)) return false;
  if (!b.translated_text?.trim()) return true;
  return !b.translation_edited && !(b.translation_edited === undefined && b.needs_translate);
}

/**
 * Whether this block still has to be translated: never translated, or its source text changed since. A translation
 * somebody cleared isn't waiting for anything until its source text changes.
 */
export function awaitsTranslation(b: PageBlock): boolean {
  return translatesWithPage(b) && (b.translated_text === null || b.needs_translate === true);
}

/**
 * Whether what happens to this sound effect is a person's choice rather than a level's. Where that wasn't recorded, it is
 * when the block isn't as the filter would have left it; a page older than the filter keeps its blocks that way too.
 */
export const sfxChosen = (b: PageBlock, job: Pick<PageJob, "width" | "height">): boolean =>
  b.include_edited ?? b.include !== (blockExclusion(b.kind, b, job.width, job.height) === null);

export interface PageJob {
  source: string;
  width: number;
  height: number;
  blocks: PageBlock[];
}

export interface ProgressUpdate {
  stage: PageStage;
  message: string;
  /** 0–1 within the stage. */
  fraction: number;
  /** Per-item updates (e.g. "Reading text 3/8"), as opposed to a stage starting or finishing. */
  detail?: boolean;
}

export type ProgressReporter = (update: ProgressUpdate) => void;

/** OCR and translation are injected so the server can route them through its inference queue. */
const log = childLogger("pipeline");

export interface PipelineEngines {
  /** Reads a crop. `stop` given and aborted, it gives up (a page run somebody stopped). */
  ocr(image: Buffer, stop?: AbortSignal): Promise<string>;
  /** Translates several texts at once, answering in the same order; `context` is for engines that can use it. */
  translate(texts: string[], context: TranslationContext, stop?: AbortSignal): Promise<{ texts: string[]; engine: string; notes?: number; told?: SentNotes }>;
  /** How many texts the engine takes in one request: a page is sent in pieces of this size. */
  batchSize(): number;
}

export interface DetectResult {
  job: PageJob;
  grouping: string;
  maskCoverage: number;
}

export interface CleanResult {
  output: string;
  regions: number;
  total: number;
  flat: number;
  gradient: number;
  lama: number;
}

export interface RenderedBlock {
  id: number;
  fontSize: number;
  bestFontSize: number;
  lines: string[];
  fits: boolean;
}

export interface RenderResult {
  input: string;
  pageFontSize: number;
  blocks: RenderedBlock[];
  skipped: number[];
}

/** Mask layers painted in the Studio: pixels to add to, or erase from, the detector's text mask. */
export type MaskLayer = "add" | "erase";

export const MASK_LAYER_FILES: Record<MaskLayer, string> = {
  add: "mask-add.png",
  erase: "mask-erase.png",
};

/**
 * Files produced after `detect`, removed when a page is detected again. The retouch layer goes with them: it was
 * painted over leftovers of this detection's cleaning, which the next one may not leave where it did.
 */
export const DERIVED_OUTPUTS = ["crops", "clean-text.png", "clean-sfx.png", "patches", "render-overlay.png", "result.png", ...Object.values(MASK_LAYER_FILES), RETOUCH_FILE];

/** Model files the pipeline cannot run without (the bubble detector is optional). */
export function missingPipelineModels(): string[] {
  return [textSegModelPath(), inpaintModelPath()].filter((path) => !existsSync(path));
}

/**
 * Upright, opaque page: applies the EXIF orientation (phone photos, some scans) and flattens transparency onto
 * white, since the stages drop alpha and transparent pixels often hide black underneath.
 */
export function normalisePage(image: Sharp): Sharp {
  return image.rotate().flatten({ background: "#ffffff" });
}

/** A page's mask as the clean stages use it (see PagePipeline.effectiveMask). */
export interface MaskLayers {
  /** The detector's mask with what was painted in added and what was erased taken out. */
  mask: Uint8Array;
  /** The detector's mask with what was erased taken out, and nothing painted. */
  detected: Uint8Array;
  /** What was painted in, less what was erased; null when nothing was. */
  added: Uint8Array | null;
  /** What was erased; null when nothing was. */
  erased: Uint8Array | null;
  width: number;
  height: number;
}

/**
 * What a clean of the blocks `selection` includes removes (`target`), what of it is lettering (`strokes`), and what must
 * stay (`keep`). The strokes are the detector's alone: an outline is looked for round letters, and a painted area is
 * removed as it was painted, so a stroke painted over a missed letter doesn't take that letter's outline with it. What
 * was erased, and the lettering of other blocks, is to stay.
 */
export function letteringOf({ mask, detected, erased, width, height }: MaskLayers, selection: readonly PageBlock[]): { target: Uint8Array; strokes: Uint8Array; keep: Uint8Array } {
  const target = selectBlockMask(mask, width, height, selection);
  const strokes = new Uint8Array(target.length);
  const keep = new Uint8Array(target.length);
  for (let i = 0; i < target.length; i++) {
    if (target[i] && detected[i]) strokes[i] = 1;
    if (erased?.[i] || (mask[i] && !target[i])) keep[i] = 1;
  }
  return { target, strokes, keep };
}

/** Bubble covering most of the block, if any. */
/** How much of a block must lie inside a larger one of its kind to be taken for a piece of it. */
const REPEAT_SHARE = 0.9;

/**
 * The blocks without those that repeat another: a block lying (nearly) all inside a larger one of the same kind, or in
 * the very same box as an earlier one. The detector sometimes groups a line twice — whole, and its first part again
 * inside it — and the piece would only take the whole one's room.
 */
export function withoutRepeats<T extends Box & { kind: string }>(blocks: readonly T[]): T[] {
  const size = (b: Box): number => b.w * b.h;
  return blocks.filter((b, i) => !blocks.some((other, j) => {
    if (j === i || other.kind !== b.kind) return false;
    // The larger keeps its place; of two the same size, the earlier
    if (size(other) < size(b) || (size(other) === size(b) && j > i)) return false;
    const ix = Math.max(0, Math.min(b.x + b.w, other.x + other.w) - Math.max(b.x, other.x));
    const iy = Math.max(0, Math.min(b.y + b.h, other.y + other.h) - Math.max(b.y, other.y));
    return ix * iy >= REPEAT_SHARE * size(b);
  }));
}

function matchBubble(block: Box, bubbles: Box[]): Box | null {
  let best: Box | null = null, bestShare = 0.5;
  for (const bubble of bubbles) {
    const ix = Math.max(0, Math.min(block.x + block.w, bubble.x + bubble.w) - Math.max(block.x, bubble.x));
    const iy = Math.max(0, Math.min(block.y + block.h, bubble.y + bubble.h) - Math.max(block.y, bubble.y));
    const share = (ix * iy) / (block.w * block.h);
    if (share >= bestShare) {
      best = bubble;
      bestShare = share;
    }
  }
  return best;
}

/** Where a page's blocks and metadata are stored: blocks.json for the CLI, SQLite for the server. */
export interface JobRepository {
  read(): Promise<PageJob | null>;
  write(job: PageJob): Promise<void>;
  /** result.png was just rewritten, so it holds work nobody has published; the CLI has nothing to publish and skips it. */
  resultChanged?(): Promise<void>;
  /** The page's own thresholds (shared/page-tuning.ts); without it, every default. */
  tuning?(): Promise<PageTuning>;
  /** What the page read before this one says, a line each, for a translator's context; without it, the page stands alone. */
  previousLines?(): Promise<string[]>;
  /** The translated lines of every page read before this one, first page first; without it, there are none. */
  earlierLines?(): Promise<TranslatedLine[][]>;
  /** What is written down about the page's series for its translator; without it, or for a page with no series, nothing. */
  seriesNotes?(): Promise<SeriesNotes | null>;
  /**
   * Keeps what went with the page's latest translation besides its lines (glossary entries, dictionary notes), replacing
   * what the one before kept; null when nothing did. Without it, nothing is kept.
   */
  recordSent?(sent: SentNotes | null): Promise<void>;
}

/** Stores the job as blocks.json inside the job directory. */
export function fileJobRepository(dir: string): JobRepository {
  const path = join(dir, "blocks.json");
  return {
    read: async () => {
      const file = Bun.file(path);
      return (await file.exists()) ? ((await file.json()) as PageJob) : null;
    },
    write: async (job) => {
      await Bun.write(path, JSON.stringify(job, null, 2));
    },
  };
}

export class PagePipeline {
  constructor(
    readonly dir: string,
    private readonly report: ProgressReporter = () => {},
    private readonly repository: JobRepository = fileJobRepository(dir),
  ) {}

  /** The page's threshold overrides, as the cleaning stages take them. */
  private async cleanTuning(): Promise<CleanTuning> {
    const tuning = (await this.repository.tuning?.()) ?? {};
    return { maskDilate: tuning.mask_dilate, flatTolerance: tuning.flat_tolerance, gradientTolerance: tuning.gradient_tolerance };
  }

  /** Path of a file inside the job directory. */
  path(file: string): string {
    return join(this.dir, file);
  }

  /** Blocks and metadata, or null before `detect` has run. */
  readJob(): Promise<PageJob | null> {
    return this.repository.read();
  }

  /** Saves blocks and metadata. */
  writeJob(job: PageJob): Promise<void> {
    return this.repository.write(job);
  }

  /** Text mask and blocks. Text is grouped per bubble when the bubble detector is available. */
  async detect(image: string | Buffer, source: string): Promise<DetectResult> {
    mkdirSync(this.dir, { recursive: true });
    // Later stages pick their input by file existence, so outputs from an earlier run would go stale
    for (const stale of DERIVED_OUTPUTS) rmSync(this.path(stale), { recursive: true, force: true });
    this.report({ stage: "detecting", message: "Detecting bubbles and text…", fraction: 0 });
    await normalisePage(sharp(image)).png().toFile(this.path("original.png"));
    const page = Buffer.from(await Bun.file(this.path("original.png")).arrayBuffer());

    // A page's tuned confidence applies to whichever detector does the grouping; each keeps its own default otherwise
    const confidence = (await this.repository.tuning?.())?.detect_confidence;
    const textBoxes = (await detectBubbles(page, confidence))?.textBoxes;
    const grouping = textBoxes?.length ? `grouped by ${textBoxes.length} bubble-detector text boxes` : "grouped by text-detector boxes";
    const result = await withTextSegmenter((segmenter) => segmenter.segment(page, textBoxes, confidence));

    await Bun.write(this.path("mask.png"), await maskToPng(result.mask, result.width, result.height));
    const job: PageJob = {
      source,
      width: result.width,
      height: result.height,
      // Page numbers, texture specks and slivers of tone start out of cleaning (see block-filter): cleaning is the
      // expensive stage and the one that paints over artwork, so it is the slowest way to be wrong
      // The detector can group the same lettering twice, whole and in part; the copy would only fight it for room
      blocks: withoutRepeats(result.blocks).map((b, i) => ({
        id: i + 1,
        ...b,
        include: blockExclusion(b.kind, b, result.width, result.height) === null,
        include_edited: false,
        source_text: null,
        translated_text: null,
      })),
    };
    await this.writeJob(job);
    await this.renderDetectOverlay(job);

    const textCount = job.blocks.filter((b) => b.kind === "text").length;
    this.report({ stage: "detecting", message: `Found ${textCount} text blocks and ${job.blocks.length - textCount} sound effects`, fraction: 1 });
    const covered = result.mask.reduce((sum, v) => sum + v, 0);
    return { job, grouping, maskCoverage: covered / result.mask.length };
  }

  /** Page with text pixels tinted red and numbered outlines: blue = text, orange = sfx, grey dashed = not cleaned. */
  async renderDetectOverlay(job: PageJob): Promise<void> {
    const { data: rgb, info } = await sharp(this.path("original.png")).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    const { mask } = await maskFromImage(this.path("mask.png"));
    const tinted = Buffer.from(rgb);
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      tinted[i * 3] = Math.round(rgb[i * 3] * 0.4 + 153);
      tinted[i * 3 + 1] = Math.round(rgb[i * 3 + 1] * 0.4);
      tinted[i * 3 + 2] = Math.round(rgb[i * 3 + 2] * 0.4);
    }
    const longSide = Math.max(info.width, info.height);
    const stroke = Math.max(2, Math.round(longSide / 500));
    const font = Math.max(16, Math.round(longSide / 60));
    const shapes = job.blocks.map((b) => {
      const color = !b.include ? "#888888" : b.kind === "text" ? "#0096ff" : "#ff8c00";
      const dash = b.include ? "" : ` stroke-dasharray="${stroke * 4} ${stroke * 3}"`;
      return `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" fill="none" stroke="${color}" stroke-width="${stroke}"${dash}/>` +
        `<text x="${b.x + stroke * 2}" y="${b.y + font}" font-size="${font}" font-family="sans-serif" font-weight="bold" fill="${color}" stroke="#ffffff" stroke-width="${Math.max(2, Math.round(font / 6))}" paint-order="stroke">${b.id}</text>`;
    }).join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${info.width}" height="${info.height}">${shapes}</svg>`;
    await sharp(tinted, { raw: { width: info.width, height: info.height, channels: 3 } })
      .composite([{ input: Buffer.from(svg) }])
      .png()
      .toFile(this.path("overlay.png"));
  }

  /**
   * Crops each text block (or only `blockIds`) from original.png and reads its source text. Text a person wrote is
   * read over only when its block is asked for by id; from then on it is the reader's again.
   */
  async ocr(job: PageJob, readText: PipelineEngines["ocr"], blockIds?: number[]): Promise<void> {
    mkdirSync(this.path("crops"), { recursive: true });
    const targets = job.blocks.filter((b) => b.kind === "text" && (blockIds ? blockIds.includes(b.id) : !b.source_edited));
    this.report({ stage: "ocr", message: `Reading ${targets.length} text blocks…`, fraction: 0 });
    for (const [i, b] of targets.entries()) {
      this.report({ stage: "ocr", message: `Reading text ${i + 1}/${targets.length}`, fraction: i / targets.length, detail: true });
      const crop = await sharp(this.path("original.png")).extract({ left: b.x, top: b.y, width: b.w, height: b.h }).png().toBuffer();
      await Bun.write(this.path(`crops/${b.id}.png`), crop);
      const read = await readText(crop);
      // A new reading needs translating and lettering again; the same reading changes nothing
      const previous = b.source_text;
      const changed = read !== previous;
      if (changed) {
        b.needs_translate = true;
        b.needs_render = true;
        // What was confirmed is not what the page says now
        if (b.confirmed) b.confirmed = false;
        // Outdated by this reading, so a translation of unknown origin counts as the machine's from here on
        b.translation_edited ??= false;
        // A new reading that says nothing at all — no text, or only punctuation, which reads the same in either
        // language — takes the block out of cleaning: painting over artwork to remove nothing costs the artwork.
        // It stays on the page, dashed, for anyone who thinks the reader was wrong.
        //
        // Only on a *new* reading, though. Someone who put such a block back means it, and reading it again to the
        // same nothing is no reason to overrule them.
        if (readsAsNothing(read)) {
          if (b.include) log.info({ block: b.id, read }, "Block reads as nothing: leaving it out of cleaning");
          b.include = false;
        } else if (!b.include && readsAsNothing(previous) && blockExclusion(b.kind, b, job.width, job.height) === null) {
          // It says something now, and what kept it out was the old reading rather than its shape or somebody's
          // decision about a block that did say something. A better crop or another engine earns it its place back.
          log.info({ block: b.id, read }, "Block reads as text after all: putting it back");
          b.include = true;
        }
      }
      b.source_text = read;
      b.source_edited = false;
      b.needs_ocr = false;
    }
    await this.writeJob(job);
    this.report({ stage: "ocr", message: `Read ${targets.length} text blocks`, fraction: 1 });
  }

  /**
   * Translates text blocks with source text (or only `blockIds`); returns the engine used (e.g. "deepl"), or null
   * when there was nothing to translate. A translation a person wrote, or may have, is replaced only when its block is
   * asked for by id (see `translatesWithPage`); from then on it is the translator's again.
   *
   * A page goes in pieces of whatever the engine takes at once. A remote engine spends its time waiting for the
   * answer rather than translating, so a page's blocks sent one at a time cost one wait each — measured at 2.7s of
   * a 5.3s page, with the processor idle throughout. The built-in model takes one text, which leaves this exactly
   * as it was, progress included.
   */
  async translate(job: PageJob, engines: Pick<PipelineEngines, "translate" | "batchSize">, blockIds?: number[]): Promise<string | null> {
    const targets = job.blocks.filter((b) => (blockIds ? translatable(b) && blockIds.includes(b.id) : translatesWithPage(b)));
    this.report({ stage: "translating", message: `Translating ${targets.length} text blocks…`, fraction: 0 });
    let engine: string | null = null;
    // What went along besides the lines, for the stage's message and the page's record: a translation that reads oddly
    // may be one a note led astray
    let sent: SentNotes = { glossary: [], dictionary: [] };
    // The whole page whatever is being translated: one bubble done again needs its neighbours as much as the first time
    const contextOf = pageContext(job.blocks, {
      previous: (await this.repository.previousLines?.()) ?? [],
      earlier: async () => (await this.repository.earlierLines?.()) ?? [],
      notes: async () => (await this.repository.seriesNotes?.()) ?? null,
    });
    const size = Math.max(1, engines.batchSize());
    // Lines an engine left out while translating the rest (services/partial-translation.ts): the rest are kept, and
    // the stage fails naming these, which still wait for a translation, so a run again asks for them alone
    const untranslated: string[] = [];
    let partlyBy: string | null = null;
    // Why the translation of the lines left out ended, when a failure ended it rather than the engine leaving them out
    let partlyBecause: string | undefined;
    /** Keeps what the batches translated so far: the blocks, and what went with them for the page's record. */
    const keep = async (): Promise<void> => {
      await this.writeJob(job);
      // Replaced by every translation that translated something, so what is kept is what went with the latest: nothing,
      // after an engine that takes none
      if (engine) await this.repository.recordSent?.(sentAnything(sent) ? sent : null);
    };
    try {
      for (let from = 0; from < targets.length; from += size) {
        const batch = targets.slice(from, from + size);
        const upto = Math.min(from + batch.length, targets.length);
        this.report({
          stage: "translating",
          message: targets.length === batch.length ? `Translating ${targets.length} text blocks…` : `Translating ${upto}/${targets.length}`,
          fraction: from / targets.length,
          detail: true,
        });
        let out: Awaited<ReturnType<PipelineEngines["translate"]>>;
        let partly: PartialTranslation | null = null;
        try {
          out = await engines.translate(batch.map((b) => b.source_text ?? ""), contextOf(batch, targets.slice(upto)));
        } catch (err) {
          if (!(err instanceof PartialTranslation) || err.translations.length !== batch.length) throw err;
          partly = err;
          out = { texts: err.translations, engine: err.engine ?? "", ...(err.told ? { told: err.told } : {}) };
        }
        // Position is what ties a translation to its block, so anything else is a mismatch rather than a guess
        if (out.texts.length !== batch.length) throw new Error(`the translator answered with ${out.texts.length} translations for ${batch.length} blocks`);
        if (partly) {
          untranslated.push(...partly.missing);
          partlyBy = partly.who;
          partlyBecause ??= partly.because;
        }
        for (const [i, b] of batch.entries()) {
          const translated = out.texts[i] ?? "";
          if (partly && !translated.trim()) {
            // Left out by an engine that translated the others: the block keeps what it had, and still waits for one,
            // so a run again asks for it (and only the blocks like it). Its English is the machine's from here on, as
            // a translation of it would have made it; a person's, asked for by id, stays theirs and says nothing new
            if (b.translation_edited !== true) {
              b.needs_translate = true;
              b.translation_edited = false;
            }
            continue;
          }
          if (translated !== b.translated_text) {
            b.needs_render = true;
            // A confirmation vouched for the old English
            if (b.confirmed) b.confirmed = false;
          }
          b.translated_text = translated;
          b.needs_translate = false;
          b.translation_edited = false;
        }
        // A partial answer that brought nothing back translated nothing: it doesn't replace the notes that went with
        // the page's last translation, which every block still has
        if (!partly || out.texts.some((text) => text.trim())) {
          if (out.engine) engine = out.engine;
          if (out.told) sent = mergeSent(sent, out.told);
        }
      }
    } catch (err) {
      // A later batch failed or was stopped: the batches before it are kept, rather than lost with the run. The failure
      // is what is said, even when keeping them fails too
      await keep().catch((keepErr: unknown) => log.error({ err: keepErr }, "The blocks translated before a failure couldn't be kept"));
      throw err;
    }
    await keep();
    if (partlyBy) throw new Error(untranslatedMessage(partlyBy, untranslated, targets.filter((b) => b.source_text?.trim()).length, partlyBecause));
    const counted = (n: number, one: string, many: string): string => (n > 0 ? `, ${n} ${n === 1 ? one : many}` : "");
    const told = counted(sent.glossary.length, "glossary entry", "glossary entries") + counted(sent.dictionary.length, "dictionary note", "dictionary notes");
    this.report({ stage: "translating", message: `Translated ${targets.length} text blocks${engine ? ` (${engine}${told})` : ""}`, fraction: 1 });
    return engine;
  }

  /**
   * Remove the lettering of included blocks of one kind: "text" reads original.png → clean-text.png,
   * "sfx" reads clean-text.png → clean-sfx.png. Blob ownership is decided against all blocks, so the
   * other kind's pixels are never touched. Returns null when no block of that kind is included (the
   * output is then a copy of the input).
   *
   * A `level` decides first which sound effects are included, but for those a person decided. Without one they are taken
   * as they are.
   *
   * The image is written aside and put in place only once the pass has recorded its self-check, so a pass that fails
   * leaves the one before it as it was: an output that is there is one a pass finished, which is how a page from before
   * the levels shows its sound effects were cleaned.
   */
  async clean(job: PageJob, kind: BlockKind, level?: SfxLevel): Promise<CleanResult | null> {
    const output = kind === "text" ? "clean-text.png" : "clean-sfx.png";
    const staged = this.path(`.incoming-${output}`);
    try {
      const result = await this.cleanInto(job, kind, staged, level);
      await rename(staged, this.path(output));
      return result;
    } finally {
      rmSync(staged, { force: true });
    }
  }

  /** {@link clean}'s pass, writing its image to `staged`. */
  private async cleanInto(job: PageJob, kind: BlockKind, staged: string, level?: SfxLevel): Promise<CleanResult | null> {
    const input = kind === "text" ? "original.png" : "clean-text.png";
    const output = kind === "text" ? "clean-text.png" : "clean-sfx.png";
    const label = kind === "text" ? "bubbles and captions" : "sound effects";
    if (!existsSync(this.path(input))) throw new Error(`${input} not found — clean the text blocks first`);
    // Re-cleaning text makes an earlier sound-effect pass stale
    if (kind === "text") rmSync(this.path("clean-sfx.png"), { force: true });

    if (kind === "sfx" && level) await this.chooseSfx(job, level);
    const regions = job.blocks.filter((b) => b.kind === kind && b.include);
    const total = job.blocks.filter((b) => b.kind === kind).length;
    /**
     * Self-checks this pass makes untrue: blocks of this kind it doesn't clean (they were left out), and — when text
     * is cleaned — every sound effect, since the pass that cleaned them was just thrown away with clean-sfx.png.
     */
    const dropStaleChecks = (): void => {
      for (const block of job.blocks) {
        if ((block.kind === kind && !regions.includes(block)) || (kind === "text" && block.kind === "sfx")) delete block.clean;
      }
    };
    const hasPainted = kind === "text" && existsSync(this.path(MASK_LAYER_FILES.add));
    if (regions.length === 0 && !hasPainted) {
      // Still write the output: later stages choose their input by file existence. The text pass is a PNG of ours already
      if (kind === "sfx") await copyFile(this.path(input), staged);
      else await sharp(this.path(input)).png().toFile(staged);
      dropStaleChecks();
      await this.writeJob(job);
      this.report({ stage: "cleaning", message: `No ${label} to clean`, fraction: 1 });
      return null;
    }
    this.report({ stage: "cleaning", message: `Cleaning ${regions.length} ${label}${hasPainted ? " and painted areas" : ""}…`, fraction: 0 });

    const { data: rgb, info } = await sharp(this.path(input)).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    const layers = await this.effectiveMask();
    const { mask, added, width, height } = layers;
    if (width !== info.width || height !== info.height) throw new Error(`mask.png size does not match ${input}`);
    const { target, strokes, keep } = letteringOf(layers, job.blocks.map((b) => ({ ...b, include: b.kind === kind && b.include })));

    // Painted additions are removed in the text pass wherever they are, even outside any block: the user asked for it
    const paintedRegions: Box[] = [];
    if (kind === "text" && added) {
      for (let i = 0; i < target.length; i++) if (added[i]) target[i] = 1;
      paintedRegions.push(...labelComponents(added, width, height).boxes);
    }

    const inpainter = await getInpainter();
    const { rgb: cleaned, flat, gradient, lama, methods } = await inpainter.inpaintRgb(
      rgb, width, height, target, [...regions, ...paintedRegions], undefined, await this.cleanTuning(), { strokes, keep, blocks: regions.length },
    );
    await sharp(cleaned, { raw: { width, height, channels: 3 } }).png().toFile(staged);

    // The self-check: how each block was cleaned, and how much of its lettering still shows on the page just written.
    // Measured against the mask the clean actually removed, painted additions included
    // Measured against everything this pass removed, with each stroke's owner worked out from the detector's mask
    // alone: painting a stroke between two blocks joins their lettering into one blob, which belongs to neither, and
    // measuring by the joined mask would quietly drop both blocks' strokes
    const measured = regions.map((block, i) => ({ ...block, method: methods[i] }));
    const ink = await leftoverInk(staged, await maskToPng(mask, width, height), measured, await this.strokeOwners(job, width, height));
    dropStaleChecks();
    for (const [i, block] of regions.entries()) {
      block.clean = { method: methods[i] ?? "lama", ink: ink[i]?.ink ?? 0 };
    }
    // The other stages save the job themselves; this one has the self-check to record
    await this.writeJob(job);
    const painted = paintedRegions.length > 0 ? ` and ${paintedRegions.length} painted area${paintedRegions.length === 1 ? "" : "s"}` : "";
    this.report({ stage: "cleaning", message: `Cleaned ${regions.length} ${label}${painted} (${flat} flat fill, ${gradient} gradient fill, ${lama} LaMa)`, fraction: 1 });
    // Painted areas count as cleaned regions too (a page may have nothing but painted areas)
    return { output, regions: regions.length + paintedRegions.length, total: total + paintedRegions.length, flat, gradient, lama };
  }

  /**
   * Includes the sound effects `level` takes and leaves out the others, so that what isn't cleaned shows as that in the
   * Studio and can be switched on there. Measured on the page the pass will read; nothing is redrawn for it.
   */
  private async chooseSfx(job: PageJob, level: SfxLevel): Promise<void> {
    const open = job.blocks.filter((b) => b.kind === "sfx" && !sfxChosen(b, job));
    if (open.length === 0) return;
    for (const b of open) {
      b.include = level !== "off" && blockExclusion("sfx", b, job.width, job.height) === null;
      b.include_edited = false;
    }
    const candidates = open.filter((b) => b.include);
    // Everything, or nothing: no need to look
    if (level === "aggressive" || candidates.length === 0) return;

    const { data: rgb } = await sharp(this.path("clean-text.png")).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    const layers = await this.effectiveMask();
    const { mask, width, height } = layers;
    const tuning = await this.cleanTuning();
    const owners = blockOwnerMask(mask, width, height, job.blocks);
    const { strokes: all } = letteringOf(layers, job.blocks.map((b) => ({ ...b, include: b.kind === "sfx" && b.include })));
    const joined = new Map(candidates.map((block) => [block, joinedShare(rgb, width, height, all, block, { owners, id: block.id })]));
    // Planned as the clean will be done, with the effects somebody chose beside these: their strokes are removed too, and
    // what is round them is part of what a fill near them goes by. So is every effect left out: one that goes changes
    // what the fill of another goes by, so the plan is made again until what it takes is all it can take
    for (let changed = true; changed;) {
      changed = false;
      const regions = job.blocks.filter((b) => b.kind === "sfx" && b.include);
      const { target, strokes, keep } = letteringOf(layers, job.blocks.map((b) => ({ ...b, include: regions.includes(b) })));
      const { redrawn } = planClean(rgb, width, height, target, regions, tuning, { strokes, keep, blocks: regions.length });
      for (const block of candidates) {
        if (!block.include) continue;
        if (levelTakes(level, block, Math.min(width, height), { redrawn: redrawn[regions.indexOf(block)]!, joined: joined.get(block)! })) continue;
        block.include = false;
        changed = true;
      }
    }
  }

  /**
   * Text mask the clean stages remove: the detector's mask.png, plus pixels painted into mask-add.png, minus pixels
   * painted into mask-erase.png. `added` is the painted-in layer minus erasures, `erased` the other one (null when there
   * is none). Layers
   * with a different size than mask.png are refused rather than stretched.
   */
  /**
   * Which block owns each stroke, from the detector's mask alone. Painted additions are left out on purpose: a stroke
   * painted between two blocks would join their lettering into one blob, and whichever block didn't get it would
   * measure as clean. A pixel nobody owns (painted, or a blob no block claims) counts for no block.
   */
  private async strokeOwners(job: PageJob, width: number, height: number): Promise<Int32Array> {
    const detected = await maskFromImage(this.path("mask.png"));
    if (detected.width !== width || detected.height !== height) throw new Error("mask.png size does not match the page");
    return blockOwnerMask(detected.mask, width, height, job.blocks);
  }

  async effectiveMask(): Promise<MaskLayers> {
    const { mask, width, height } = await maskFromImage(this.path("mask.png"));
    // The detector's own, less what was erased: what is lettering before anything painted joins it
    const detected = Uint8Array.from(mask);
    const layer = async (name: MaskLayer): Promise<Uint8Array | null> => {
      const file = this.path(MASK_LAYER_FILES[name]);
      if (!existsSync(file)) return null;
      const decoded = await maskFromImage(file);
      if (decoded.width !== width || decoded.height !== height) throw new Error(`${MASK_LAYER_FILES[name]} size does not match mask.png`);
      return decoded.mask;
    };
    const [add, erase] = await Promise.all([layer("add"), layer("erase")]);
    const added = add ? new Uint8Array(add.length) : null;
    for (let i = 0; i < mask.length; i++) {
      if (add?.[i] && !erase?.[i]) {
        mask[i] = 1;
        if (added) added[i] = 1;
      }
      if (erase?.[i]) mask[i] = detected[i] = 0;
    }
    return { mask, detected, added, erased: erase, width, height };
  }

  /**
   * Re-clean only `areas` of the latest cleaned page (the image render reads: clean-sfx.png when present, otherwise
   * clean-text.png), removing the effective mask inside them — or, with `painted`, the pixels painted there instead
   * (the Studio's remove brush, for what a clean left behind that was never in the mask). Everything outside the areas
   * stays byte-identical, so a missed stroke can be painted and fixed without re-cleaning the page. Block ownership
   * doesn't apply here: the user picked the areas. The result carries what changed, before and after, for undo.
   */
  async recleanAreas(areas: Box[], painted?: Uint8Array): Promise<CleanResult & { patch: CleanPatch | null }> {
    const output = latestCleaned(this.dir);
    if (!existsSync(this.path(output))) throw new Error("No cleaned page yet — clean the text blocks first");
    this.report({ stage: "cleaning", message: `Re-cleaning ${areas.length} area${areas.length === 1 ? "" : "s"}…`, fraction: 0 });

    const { data: rgb, info } = await sharp(this.path(output)).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    const { width, height } = info;
    const mask = painted ?? (await this.effectiveMask()).mask;
    if (mask.length !== width * height) throw new Error(`${painted ? "the painted mask" : "mask.png"} size does not match ${output}`);

    const target = new Uint8Array(width * height);
    // Whole pixels covering each area (callers other than the route may pass fractions), clipped to the page
    const clipped = areas
      .map((a) => {
        const x0 = Math.max(0, Math.floor(a.x));
        const y0 = Math.max(0, Math.floor(a.y));
        const x1 = Math.min(width, Math.ceil(a.x + a.w));
        const y1 = Math.min(height, Math.ceil(a.y + a.h));
        return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      })
      .filter((a) => a.w > 0 && a.h > 0);
    for (const area of clipped) {
      for (let y = area.y; y < area.y + area.h; y++) {
        for (let x = area.x; x < area.x + area.w; x++) {
          const p = y * width + x;
          if (mask[p]) target[p] = 1;
        }
      }
    }

    const before = Buffer.from(rgb);
    const inpainter = await getInpainter();
    const { rgb: cleaned, flat, gradient, lama } = await inpainter.inpaintRgb(rgb, width, height, target, clipped, undefined, await this.cleanTuning());
    await sharp(cleaned, { raw: { width, height, channels: 3 } }).png().toFile(this.path(output));
    this.report({ stage: "cleaning", message: `Re-cleaned ${clipped.length} area${clipped.length === 1 ? "" : "s"} (${flat} flat fill, ${gradient} gradient fill, ${lama} LaMa)`, fraction: 1 });
    const patch = await cleanPatch({ data: before, width, height, channels: 3 }, { data: cleaned, width, height, channels: 3 });
    return { output, regions: clipped.length, total: clipped.length, flat, gradient, lama, patch };
  }

  /**
   * Measures the blocks' leftover ink again on the page as it is now, keeping how each was cleaned. For after a
   * re-clean of a few areas, which fixes what the blocks' own clean left behind.
   */
  async refreshCleanCheck(job: PageJob): Promise<void> {
    const output = latestCleaned(this.dir);
    if (!existsSync(this.path(output))) return;
    const checked = job.blocks.filter((b) => b.clean);
    if (checked.length === 0) return;
    const { mask, width, height } = await this.effectiveMask();
    // Through the same ownership filter the clean used, so a neighbour's strokes inside this block's box aren't
    // counted against it
    const ink = await leftoverInk(this.path(output), await maskToPng(mask, width, height), checked.map((b) => ({ ...b, method: b.clean?.method })), await this.strokeOwners(job, width, height));
    for (const [i, block] of checked.entries()) block.clean = { method: block.clean!.method, ink: ink[i]?.ink ?? 0 };
  }

  /**
   * Finds where each block's lettering may go on the latest cleaned page and stores it on the blocks: a text block's
   * bubble interior (separated from neighbouring interiors), or its own box when it's written on the artwork with no
   * bubble; a sound effect's own box. Returns the page and its pixels for a burn that follows.
   */
  private async findAreas(job: PageJob): Promise<{ input: string; page: Buffer; rgb: Buffer; width: number; height: number; areas: Map<number, TextArea> }> {
    const input = latestCleaned(this.dir);
    if (!existsSync(this.path(input))) throw new Error("No cleaned page yet — clean the text blocks first");
    // What the Studio's clone and restore brushes painted goes over the cleaned page first: the bubbles are found,
    // and the lettering drawn, on the page as it will be read
    const page = await withRetouch(this.dir, Buffer.from(await Bun.file(this.path(input)).arrayBuffer()));
    const { data: rgb, info } = await sharp(page).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    const { width, height } = info;

    // Bubbles are detected again on the cleaned page: without the original lettering the outlines are unambiguous
    const bubbles = job.blocks.some((b) => b.kind === "text") ? (await detectBubbles(page))?.bubbles ?? [] : [];

    const areas = new Map<number, TextArea>();
    const detected: { block: PageBlock; area: TextArea }[] = [];
    for (const b of job.blocks) {
      delete b.area;
      let area: TextArea | null = null;
      if (b.kind === "sfx") area = rectArea(b, isDarkBackground(rgb, width, height, b));
      else if (b.kind === "text") {
        area = textAreaFor(rgb, width, height, b, matchBubble(b, bubbles));
        if (area) detected.push({ block: b, area });
      }
      if (area) areas.set(b.id, area);
    }
    separateAreas(detected);
    for (const b of job.blocks) {
      const area = areas.get(b.id);
      if (area) b.area = storedArea(area);
    }
    return { input, page, rgb, width, height, areas };
  }

  /** Stores every block's text area without burning, so the Studio can preview lettering before any render. */
  async placeText(job: PageJob): Promise<number> {
    const { areas } = await this.findAreas(job);
    await this.writeJob(job);
    return areas.size;
  }

  /** Typeset translations inside each bubble on the latest cleaned page → result.png. */
  async render(job: PageJob): Promise<RenderResult> {
    // Text blocks carry translations; sound-effect regions are re-lettered when given text in the Studio
    const targets = job.blocks.filter((b) => (b.kind === "text" || b.kind === "sfx") && b.include && b.translated_text?.trim());
    this.report({ stage: "typesetting", message: `Typesetting ${targets.length} translations…`, fraction: 0 });

    const { input, page, rgb, width, height, areas } = await this.findAreas(job);
    // A block this run doesn't typeset (skipped, or no translation any more) must not keep an older patch
    for (const b of job.blocks) delete b.render;
    rmSync(this.path("patches"), { recursive: true, force: true });
    mkdirSync(this.path("patches"), { recursive: true });

    const entries: TypesetEntry[] = [];
    const skipped: number[] = [];
    for (const b of targets) {
      // The named style's look, with the block's own fields over it
      const style = resolveStyle(b.named_style, b.style);
      const found = areas.get(b.id);
      // An explicit box wins; otherwise the found area, moved by the block's offset
      const area = style.box
        ? rectArea(style.box, isDarkBackground(rgb, width, height, style.box))
        : found ? shiftArea(found, style.offset) : null;
      // The original lettering is measured for emphasis; a sound-effect region's isn't lettering to keep in proportion
      const source = b.kind === "text" && b.source_text ? { box: { x: b.x, y: b.y, w: b.w, h: b.h }, text: b.source_text } : undefined;
      if (area) entries.push({ id: b.id, text: b.translated_text ?? "", area, style, source });
      else skipped.push(b.id);
    }

    const typesetter = await getTypesetter(installedFontsIn(entries.map((e) => e.style)));
    const typeset = typesetPage(typesetter, entries, { width, height });
    skipped.push(...typeset.skipped);
    const pageFontSize = typeset.pageFontSize;

    const patches: OverlayOptions[] = [];
    const rendered: RenderedBlock[] = [];
    const laidOut: TextArea[] = [];
    for (const result of typeset.blocks) {
      const entry = entries.find((e) => e.id === result.id);
      const b = job.blocks.find((block) => block.id === result.id);
      if (!entry || !b) continue;
      if (!result.patch) {
        skipped.push(b.id);
        continue;
      }
      laidOut.push(entry.area);
      const patch = await sharp(Buffer.from(result.patch.svg)).png().toBuffer();
      await Bun.write(this.path(`patches/${b.id}.png`), patch);
      patches.push({ input: patch, left: result.patch.x, top: result.patch.y });
      const lines = result.layout.lines.map((l) => l.text);
      b.render = { font_size: result.layout.fontSize, lines, area: entry.area.bound, fits: result.layout.fits };
      rendered.push({ id: b.id, fontSize: result.layout.fontSize, bestFontSize: result.bestFontSize, lines, fits: result.layout.fits });
    }

    await sharp(page).composite(patches).png().toFile(this.path("result.png"));
    await this.repository.resultChanged?.();
    // A render covers the whole page, so every block's lettering is now what was burned
    for (const b of job.blocks) b.needs_render = false;
    await this.renderTypesetOverlay(rgb, width, height, laidOut, patches);
    await this.writeJob(job);
    this.report({ stage: "typesetting", message: `Typeset ${rendered.length} translations`, fraction: 1 });
    return { input, pageFontSize, blocks: rendered, skipped };
  }

  /** Where text was allowed (green) and each area's bound, with the patches on top — for reviewing placement. */
  private async renderTypesetOverlay(rgb: Buffer, width: number, height: number, areas: TextArea[], patches: OverlayOptions[]): Promise<void> {
    const tinted = Buffer.from(rgb);
    for (const area of areas) {
      for (let y = 0; y < area.bound.h; y++) {
        // A moved text area can hang off the page: skip what's outside rather than wrapping into other rows
        const py = y + area.bound.y;
        if (py < 0 || py >= height) continue;
        for (let x = 0; x < area.bound.w; x++) {
          const px = x + area.bound.x;
          if (px < 0 || px >= width || !area.mask[y * area.bound.w + x]) continue;
          const p = (py * width + px) * 3;
          tinted[p] = Math.round(tinted[p] * 0.6);
          tinted[p + 1] = Math.round(tinted[p + 1] * 0.6 + 100);
          tinted[p + 2] = Math.round(tinted[p + 2] * 0.6);
        }
      }
    }
    const outlines = areas.map((a) => `<rect x="${a.bound.x}" y="${a.bound.y}" width="${a.bound.w}" height="${a.bound.h}" fill="none" stroke="#00a000" stroke-width="2"/>`).join("");
    await sharp(tinted, { raw: { width, height, channels: 3 } })
      .composite([...patches, { input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${outlines}</svg>`) }])
      .png()
      .toFile(this.path("render-overlay.png"));
  }
}
