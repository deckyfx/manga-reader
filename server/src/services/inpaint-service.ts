/**
 * Manga text removal. Regions on a plain background (speech bubbles, caption boxes) are flat-filled with
 * the background colour, regions on a smooth shading with that shading continued across them; everything else uses LaMa fine-tuned on anime/manga (dreMaz/AnimeMangaInpainting,
 * dynamic-size ONNX export from ogkalu/lama-manga-onnx-dynamic).
 * LaMa inputs `image` float32[1,3,H,W] and `mask` float32[1,1,H,W] in [0,1]; output `inpainted` in [0,1].
 */
import * as ort from "onnxruntime-node";
import sharp from "@/lib/sharp";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { env } from "@/env";
import { inferenceHandlers } from "@/queue/inference-queue";
import { LazyModel } from "@/lib/lazy-model";
import { SESSION_OPTIONS } from "@/lib/onnx-options";
import { holdModel, markPresent } from "@/services/model-memory";
import { colourDistance, medianColour } from "@/lib/colour";
import { dilateMask, type Box } from "@/lib/mask";
import { fitSurface } from "@/lib/surface-fit";
import { findSurround, type Surround } from "@/services/lettering-surround";
import { DEFAULT_FLAT_TOLERANCE, DEFAULT_GRADIENT_TOLERANCE, DEFAULT_MASK_DILATE } from "@/shared/page-tuning";

/** Surrounding pixels fed to LaMa with each region so it can continue the texture. */
const CONTEXT_MARGIN = 48;
/** The network downsamples 3× by 2, so sides must be multiples of 8. */
const STRIDE = 8;
/** Width of the ring around the mask sampled to decide whether a region sits on a plain background. */
const RING = 6;
/** Share of ring pixels that must be background for a flat (or gradient) fill. */
const FLAT_SHARE = 0.9;
const MIN_RING_PIXELS = 50;

/**
 * The page's own cleaning thresholds (see shared/page-tuning.ts), each defaulting when absent: how far text strokes
 * are grown so anti-aliased edges go too, how far (per colour channel, 0–255) from the ring's median colour a pixel
 * may be and still count as background, and how far from a smooth shading fitted to the ring.
 */
export interface CleanTuning {
  maskDilate?: number;
  flatTolerance?: number;
  gradientTolerance?: number;
}

export interface InpaintInput {
  imageBuffer: Buffer;
  /** Binary mask at image resolution of the text pixels to remove (1 = remove). */
  mask: Uint8Array;
  /** Areas to process — typically one per text block. */
  regions: Box[];
}

export interface InpaintOutput {
  /** PNG of the cleaned page. */
  imageBuffer: Buffer;
  processingTimeMs: number;
}

/**
 * What is known of the lettering being removed, for a clean that goes by blocks: with it, an outline drawn round the
 * letters is removed with them, and letters on a small box are filled with the box's colour. Without it (an area
 * somebody painted, or a bare mask) exactly the mask is removed.
 */
export interface Lettering {
  /** The letters themselves, as the detector marked them. */
  strokes: Uint8Array;
  /** Pixels that stay whatever they look like: erased from the mask, or lettering that isn't being cleaned. */
  keep: Uint8Array;
  /** How many of the regions, from the first, are blocks of lettering; the rest are painted areas. */
  blocks: number;
}

/** How a region was cleaned: painted with the background colour, painted with the shading around it, or redrawn by LaMa. */
export type CleanMethod = "flat" | "gradient" | "lama";

export interface InpaintResult {
  rgb: Buffer;
  /** Regions painted with their background colour. */
  flat: number;
  /** Regions painted with the smooth shading around them. */
  gradient: number;
  /** Regions sent to LaMa. */
  lama: number;
  /** How each region given was cleaned, in the order they were given: letters filled on a box count as flat. */
  methods: CleanMethod[];
  /** Whether LaMa had a hand in each region: a filled box can have a letter running over its edge. */
  redrawn: boolean[];
}

function expand(box: Box, margin: number, width: number, height: number): Box {
  const x = Math.max(0, box.x - margin), y = Math.max(0, box.y - margin);
  return { x, y, w: Math.min(width, box.x + box.w + margin) - x, h: Math.min(height, box.y + box.h + margin) - y };
}

/**
 * Union windows that overlap. Cleaning overlapping windows separately cuts text at a window edge and
 * leaves ghost strokes, because the first pass sees only half of each character.
 */
function mergeWindows(windows: Box[]): Box[] {
  const merged = windows.map((w) => ({ ...w }));
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < merged.length; i++) {
      for (let j = i + 1; j < merged.length; j++) {
        const a = merged[i], b = merged[j];
        if (a.x >= b.x + b.w || b.x >= a.x + a.w || a.y >= b.y + b.h || b.y >= a.y + a.h) continue;
        const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
        merged[i] = { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
        merged.splice(j, 1);
        j--;
        changed = true;
      }
    }
  }
  return merged;
}

/**
 * Plain-background fast path: when the ring around the region's mask is near-uniform, paint the masked
 * pixels — and faint anti-aliasing halos in the ring — with the background colour. On flat white LaMa
 * leaves specks and ghost strokes; this is exact and instant. Dark pixels (bubble outlines) are untouched.
 *
 * "Near-uniform" is judged in colour, not brightness: a colour page's two-tone or patterned background can be one
 * brightness and several colours, and filling it with one of them is the wrong clean. Exported for its tests.
 *
 * `box` narrows it to the box the letters stand on (see lettering-surround.ts): the ring may reach over the box's edge,
 * and what is past it is neither background nor filled.
 */
export function flatFill(
  source: Buffer,
  result: Buffer,
  width: number,
  height: number,
  pending: Uint8Array,
  ring: Uint8Array,
  region: Box,
  { maskDilate = DEFAULT_MASK_DILATE, flatTolerance = DEFAULT_FLAT_TOLERANCE }: CleanTuning = {},
  box?: readonly number[],
): boolean {
  const area = expand(region, maskDilate + RING, width, height);
  const within = box && new Set(box);
  const samples: number[] = [];
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) {
      const p = y * width + x;
      if (ring[p] && !pending[p] && (!within || within.has(p))) samples.push(p);
    }
  }
  if (samples.length < MIN_RING_PIXELS) return false;

  const ringColour = medianColour(source, samples);
  const background = samples.filter((p) => colourDistance(source, p, ringColour) <= flatTolerance);
  if (background.length / samples.length < FLAT_SHARE) return false;

  const colour = medianColour(source, background);
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) {
      const p = y * width + x;
      if (within && !within.has(p)) continue;
      if (!pending[p] && !(ring[p] && colourDistance(source, p, ringColour) <= flatTolerance)) continue;
      result[p * 3] = colour[0];
      result[p * 3 + 1] = colour[1];
      result[p * 3 + 2] = colour[2];
      pending[p] = 0;
    }
  }
  return true;
}

/**
 * Smooth-shading fast path, for a region flat fill turned down: when the ring around the region's mask is a smooth
 * shading (a soft gradient behind the lettering), paint the masked pixels — and the faint halos in the ring — with that
 * shading continued across them. LaMa is slow on these and can leave a smear.
 *
 * The shading is a quadratic surface per colour channel fitted to the ring (lib/surface-fit.ts). It is fitted twice:
 * once to the whole ring, then again to the share of it closest to the first fit, so a bubble's outline or a stray
 * line in the ring doesn't bend it. It is taken only when nearly all of the ring is within `gradientTolerance` of it —
 * which screentone is not: its dots sit on either side of any smooth surface, however fine they are, and so does any
 * busy art. `keep` (see Lettering) is left as it is when it is only in the ring: before the fill, such a block went to
 * LaMa, which redraws nothing but the mask. Exported for its tests.
 */
export function gradientFill(
  source: Buffer,
  result: Buffer,
  width: number,
  height: number,
  pending: Uint8Array,
  ring: Uint8Array,
  region: Box,
  { maskDilate = DEFAULT_MASK_DILATE, flatTolerance = DEFAULT_FLAT_TOLERANCE, gradientTolerance = DEFAULT_GRADIENT_TOLERANCE }: CleanTuning = {},
  keep?: Uint8Array,
): boolean {
  if (gradientTolerance <= 0) return false;
  const area = expand(region, maskDilate + RING, width, height);
  const samples: number[] = [];
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) {
      const p = y * width + x;
      if (ring[p] && !pending[p]) samples.push(p);
    }
  }
  if (samples.length < MIN_RING_PIXELS) return false;

  const rough = fitSurface(source, width, samples);
  if (!rough) return false;
  // The ring as the surface sees it, nearest first: refitted on as much as the acceptance below has to hold for
  const nearest = samples
    .map((p) => ({ p, d: rough.distance(source, p) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, Math.ceil(samples.length * FLAT_SHARE))
    .map(({ p }) => p);
  const surface = fitSurface(source, width, nearest);
  if (!surface) return false;
  let smooth = 0;
  for (const p of samples) if (surface.distance(source, p) <= gradientTolerance) smooth++;
  if (smooth / samples.length < FLAT_SHARE) return false;

  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) {
      const p = y * width + x;
      // A halo is anything in the ring close enough to the shading to pass for background, as flat fill has it
      if (!pending[p] && (keep?.[p] || !(ring[p] && surface.distance(source, p) <= flatTolerance))) continue;
      result.set(surface.colour(p), p * 3);
      pending[p] = 0;
    }
  }
  return true;
}

/** A clean up to the point where LaMa is needed: the fills done, and what is left for it. */
export interface CleanPlan extends Pick<InpaintResult, "methods" | "redrawn"> {
  /** The page with the filled letters gone. */
  rgb: Buffer;
  /** The pixels LaMa has to redraw. */
  pending: Uint8Array;
  /** Per region, the box it reaches: the region, and an outline taken with its letters that runs past it. */
  reach: Box[];
}

/**
 * Decides how each region is cleaned, and does what needs no model. Quick enough to ask beforehand what cleaning a
 * region would take.
 */
export function planClean(
  rgb: Buffer,
  width: number,
  height: number,
  mask: Uint8Array,
  regions: readonly Box[],
  tuning: CleanTuning = {},
  lettering?: Lettering,
): CleanPlan {
  const pending = dilateMask(mask, width, height, tuning.maskDilate ?? DEFAULT_MASK_DILATE);
  const ring = dilateMask(pending, width, height, RING);
  const result = Buffer.from(rgb);

  // Flat first, as it is exact; then a smooth shading; LaMa for the rest. What is round the letters is looked for only
  // where the background isn't plain: an outline the colour of the bubble it is in is gone with the fill
  const surrounds: (Surround | null)[] = [];
  const methods: CleanMethod[] = regions.map((region, i) => {
    if (flatFill(rgb, result, width, height, pending, ring, region, tuning)) return "flat";
    const surround = lettering && i < lettering.blocks ? findSurround(rgb, width, height, lettering.strokes, region, lettering.keep) : null;
    surrounds[i] = surround;
    // An outline of their own goes with the letters, which the shading fill can't take: it reaches past the ring, and
    // what of it is in the ring is off the shading
    if (surround?.kind !== "outline" && gradientFill(rgb, result, width, height, pending, ring, region, tuning, lettering?.keep)) return "gradient";
    return "lama";
  });
  // The regions with something left for LaMa
  const redrawn = methods.map((method) => method === "lama");
  const reach = regions.map((region) => ({ ...region }));
  for (const [i, region] of regions.entries()) {
    if (methods[i] !== "lama") continue;
    const surround = surrounds[i];
    if (surround?.kind === "outline") {
      let [x0, y0, x1, y1] = [region.x, region.y, region.x + region.w, region.y + region.h];
      for (const p of surround.pixels) {
        pending[p] = 1;
        const x = p % width, y = Math.floor(p / width);
        [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
      }
      // LaMa is shown the region and what is round it; a wide outline can run further than that
      reach[i] = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    if (surround?.kind !== "box" || !flatFill(rgb, result, width, height, pending, ring, region, tuning, surround.pixels)) continue;
    // The mask's growth over the box's edge: the edge stays as it is, rather than being redrawn. The mask itself is
    // another letter there, or something painted
    for (const p of surround.spare) if (!mask[p]) pending[p] = 0;
    methods[i] = "flat";
    // A letter running over the edge is still LaMa's
    redrawn[i] = !surround.whole;
  }
  return { rgb: result, pending, methods, redrawn, reach };
}

/** What is needed of LaMa's session: running it. The tests stand in for it. */
type LamaGraph = Pick<ort.InferenceSession, "run">;

/** Where LaMa is had from: held in memory while a clean uses it (lib/lazy-model.ts). */
interface LamaSource {
  use<T>(task: (session: LamaGraph) => Promise<T>): Promise<T>;
}

/** LaMa from `modelPath`, loaded when a region first needs it. */
function lamaFrom(modelPath: string): LazyModel<ort.InferenceSession> {
  return new LazyModel({
    name: "LaMa",
    load: () => ort.InferenceSession.create(modelPath, SESSION_OPTIONS),
    unload: (session) => session.release(),
    idleMs: () => 0,
  });
}

export class MangaInpainter {
  private constructor(private readonly lama: LamaSource) {}

  /**
   * An inpainter with a LaMa of its own, kept once loaded. `eager = false` defers loading LaMa until a region actually
   * needs it. The server's own inpainter is {@link getInpainter}'s, whose LaMa is let go when idle.
   */
  static async load(modelPath: string, eager = true): Promise<MangaInpainter> {
    if (!existsSync(modelPath)) throw new Error(`Inpaint model not found at ${modelPath}`);
    const lama = lamaFrom(modelPath);
    if (eager) await lama.use(async () => {});
    return new MangaInpainter(lama);
  }

  /** An inpainter that gets LaMa from `lama`. */
  static using(lama: LamaSource): MangaInpainter {
    return new MangaInpainter(lama);
  }

  /**
   * Remove `mask` pixels (grown slightly) inside `regions`: flat fill on plain backgrounds, the shading continued on
   * smooth ones, LaMa on
   * merged windows elsewhere at native resolution. Unmasked pixels stay byte-identical. `tuning` is the page's own
   * thresholds, where it has any. With `lettering`, what is drawn round the letters is taken into account as well.
   */
  async inpaintRgb(
    rgb: Buffer,
    width: number,
    height: number,
    mask: Uint8Array,
    regions: Box[],
    signal?: AbortSignal,
    tuning: CleanTuning = {},
    lettering?: Lettering,
  ): Promise<InpaintResult> {
    const { rgb: result, pending, methods, redrawn, reach } = planClean(rgb, width, height, mask, regions, tuning, lettering);
    const lamaRegions = reach.filter((_, i) => redrawn[i]);
    const windows = mergeWindows(lamaRegions.map((region) => expand(region, CONTEXT_MARGIN, width, height)));

    // The windows don't overlap (they were merged where they did), so what each is to redraw is known before any is
    // redrawn — and LaMa is only loaded when there is something for it
    const work: { win: Box; padW: number; padH: number; maskPlane: Float32Array }[] = [];
    for (const win of windows) {
      const padW = Math.ceil(win.w / STRIDE) * STRIDE, padH = Math.ceil(win.h / STRIDE) * STRIDE;
      const maskPlane = new Float32Array(padW * padH);
      let masked = 0;
      for (let y = 0; y < win.h; y++) {
        for (let x = 0; x < win.w; x++) {
          if (pending[(y + win.y) * width + x + win.x]) {
            maskPlane[y * padW + x] = 1;
            masked++;
          }
        }
      }
      if (masked > 0) work.push({ win, padW, padH, maskPlane });
    }
    // Given up on already (the queue's deadline passed while the page was decoded): not worth loading LaMa for
    if (work.length > 0 && signal?.aborted) throw new Error("Inference aborted (timeout)");
    if (work.length > 0) await this.lama.use((session) => this.redraw(session, result, width, height, pending, work, signal));
    const count = (method: CleanMethod): number => methods.filter((m) => m === method).length;
    return { rgb: result, flat: count("flat"), gradient: count("gradient"), lama: count("lama"), methods, redrawn };
  }

  /** Has LaMa redraw each window's masked pixels in `result`, and marks them done in `pending`. */
  private async redraw(
    session: LamaGraph,
    result: Buffer,
    width: number,
    height: number,
    pending: Uint8Array,
    work: { win: Box; padW: number; padH: number; maskPlane: Float32Array }[],
    signal?: AbortSignal,
  ): Promise<void> {
    for (const { win, padW, padH, maskPlane } of work) {
      if (signal?.aborted) throw new Error("Inference aborted (timeout)");
      const plane = padW * padH;
      const crop = await sharp(result, { raw: { width, height, channels: 3 } })
        .extract({ left: win.x, top: win.y, width: win.w, height: win.h })
        .extend({ right: padW - win.w, bottom: padH - win.h, extendWith: "mirror" })
        .raw()
        .toBuffer();
      const image = new Float32Array(3 * plane);
      for (let i = 0; i < plane; i++) {
        for (let c = 0; c < 3; c++) image[c * plane + i] = crop[i * 3 + c] / 255;
      }

      const out = (await session.run({
        image: new ort.Tensor("float32", image, [1, 3, padH, padW]),
        mask: new ort.Tensor("float32", maskPlane, [1, 1, padH, padW]),
      })).inpainted.data as Float32Array;

      for (let y = 0; y < win.h; y++) {
        for (let x = 0; x < win.w; x++) {
          if (!maskPlane[y * padW + x]) continue;
          const p = (y + win.y) * width + x + win.x;
          for (let c = 0; c < 3; c++) result[p * 3 + c] = Math.max(0, Math.min(255, Math.round(out[c * plane + y * padW + x] * 255)));
          pending[p] = 0;
        }
      }
    }
  }
}

/** Path of the inpaint model inside INPAINT_MODELS_DIR. */
export function inpaintModelPath(): string {
  return join(env.INPAINT_MODELS_DIR, basename(env.INPAINT_MODEL_FILES[0]));
}

const lama = holdModel("inpaint", {
  // Heavy: one call at a time with the other heavy models, whoever asks (page-queue modelTurn)
  oneAtATime: true,
  name: "LaMa",
  load: () => ort.InferenceSession.create(inpaintModelPath(), SESSION_OPTIONS),
  unload: (session) => session.release(),
});

let sharedInpainter: MangaInpainter | null = null;

/**
 * Process-wide inpainter shared by the inference queue and the page pipeline. LaMa loads when a region first needs it,
 * and is let go when idle; a page cleaned by flat and gradient fills alone never loads it.
 */
export async function getInpainter(): Promise<MangaInpainter> {
  if (!existsSync(inpaintModelPath())) throw new Error(`Inpaint model not found at ${inpaintModelPath()}`);
  sharedInpainter ??= MangaInpainter.using(lama);
  return sharedInpainter;
}

/** Makes the inpainter ready to load LaMa on first need. Nothing is loaded here; a missing file is said now. */
export async function loadInpaintModel(): Promise<void> {
  const inpainter = await getInpainter();
  inferenceHandlers.inpaint = async (input: unknown, signal: AbortSignal): Promise<InpaintOutput> => {
    const { imageBuffer, mask, regions } = input as InpaintInput;
    const start = Date.now();
    const { data, info } = await sharp(imageBuffer).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    if (mask.length !== info.width * info.height) throw new Error("Mask size does not match image");
    const { rgb } = await inpainter.inpaintRgb(data, info.width, info.height, mask, regions, signal);
    const png = await sharp(rgb, { raw: { width: info.width, height: info.height, channels: 3 } }).png().toBuffer();
    return { imageBuffer: png, processingTimeMs: Date.now() - start };
  };
  markPresent("inpaint");
}
