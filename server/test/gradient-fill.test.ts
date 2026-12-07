/**
 * The inpainter's smooth-shading fast path: lettering on a soft gradient is painted with the gradient continued across
 * it, where flat fill turns it down — and screentone or busy art never is, since a smooth surface fits neither. Then the
 * self-check, which records "gradient" and holds such a block against the shading round it.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "@/lib/sharp";
import { dilateMask, maskToPng } from "@/lib/mask";
import { leftoverInk } from "@/services/clean-check";
import * as inpaint from "@/services/inpaint-service";
import { flatFill, gradientFill, planClean } from "@/services/inpaint-service";
import { fileJobRepository, PagePipeline, type PageJob } from "@/services/page-pipeline";
import type { PageTuning } from "@/shared/page-tuning";

const W = 120, H = 120;
const REGION = { x: 30, y: 30, w: 60, h: 60 };
type Colour = [number, number, number];

/**
 * A soft shading, steep enough that no one colour passes for it (about 70 levels of red across the ring flat fill
 * samples), and curved, as a vignette is.
 */
const shading = (x: number, y: number): Colour => [120 + x, 230 - 0.6 * y, 170 + 0.4 * x - 0.3 * y + 0.004 * (x - 60) ** 2];

/** Letter strokes in the region: four bars, each 4 pixels wide. */
const lettering = (x: number, y: number): boolean =>
  x >= REGION.x + 8 && x < REGION.x + REGION.w - 8 && y >= REGION.y + 8 && y < REGION.y + REGION.h - 8 && (x - REGION.x) % 12 < 4;

/** A page from `background(x, y)` with dark lettering in the region, and the lettering's mask. */
function page(background: (x: number, y: number) => Colour) {
  const rgb = Buffer.alloc(W * H * 3);
  const mask = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      const ink = lettering(x, y);
      if (ink) mask[p] = 1;
      rgb.set(ink ? [15, 15, 15] : background(x, y).map((v) => Math.max(0, Math.min(255, Math.round(v)))), p * 3);
    }
  }
  return { rgb, mask };
}

/** What flatFill and gradientFill are given inside planClean: the grown mask, and the ring round it. */
function scene(background: (x: number, y: number) => Colour) {
  const { rgb, mask } = page(background);
  const pending = dilateMask(mask, W, H, 4);
  return { source: rgb, result: Buffer.from(rgb), pending, ring: dilateMask(pending, W, H, 6), mask };
}

/** The largest difference on any channel, over the lettering, between `rgb` and the background drawn without it. */
function worstError(rgb: Buffer, background: (x: number, y: number) => Colour): number {
  let worst = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!lettering(x, y)) continue;
      const want = background(x, y);
      for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(rgb[(y * W + x) * 3 + c]! - want[c]!));
    }
  }
  return worst;
}

/** Fine screentone over the shading: a checkerboard 12 levels either side of it. */
const toned = (x: number, y: number): Colour => shading(x, y).map((v) => v + ((x + y) % 2 === 0 ? 12 : -12)) as Colour;
/** Black dots on white, 2 pixels in every 4: the usual tone. */
const dots = (x: number, y: number): Colour => (x % 4 < 2 && y % 4 < 2 ? [0, 0, 0] : [255, 255, 255]);
/** Busy art: a grey noise that stays the same between runs. */
const busy = (x: number, y: number): Colour => {
  const v = 128 + 90 * Math.sin(x * 12.9898 + y * 78.233) * Math.cos(x * 3.1 - y * 1.7);
  return [v, v, v];
};

describe("gradient fill", () => {
  test("paints lettering on a soft shading with the shading, where flat fill turns it down", () => {
    const flat = scene(shading);
    expect(flatFill(flat.source, flat.result, W, H, flat.pending, flat.ring, REGION)).toBe(false);

    const { source, result, pending, ring } = scene(shading);
    expect(gradientFill(source, result, W, H, pending, ring, REGION)).toBe(true);
    expect(worstError(result, shading)).toBeLessThanOrEqual(2);
    // Nothing is left for LaMa
    expect(pending.some(Boolean)).toBe(false);
  });

  test("a stray line through the ring doesn't bend the shading", () => {
    // A dark line two pixels wide just above the lettering: a few percent of the ring, far off the shading
    const lined = (x: number, y: number): Colour => (y === REGION.y + 2 || y === REGION.y + 3 ? [20, 20, 20] : shading(x, y));
    const { source, result, pending, ring } = scene(lined);
    expect(gradientFill(source, result, W, H, pending, ring, REGION)).toBe(true);
    expect(worstError(result, shading)).toBeLessThanOrEqual(2);
  });

  test("leaves what was erased from the mask as it is when only the ring reaches it", () => {
    // A faint mark just above the lettering, within flat fill's tolerance of the shading: a halo, unless it is kept
    const marked = (x: number, y: number) => y === REGION.y + 1 && x >= REGION.x + 10 && x <= REGION.x + 30;
    const faint = (x: number, y: number): Colour => shading(x, y).map((v) => v + (marked(x, y) ? 15 : 0)) as Colour;
    const at = (rgb: Buffer, x: number, y: number) => [...rgb.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
    const x = REGION.x + 20, y = REGION.y + 1;

    const halo = scene(faint);
    expect(gradientFill(halo.source, halo.result, W, H, halo.pending, halo.ring, REGION)).toBe(true);
    expect(at(halo.result, x, y)).not.toEqual(at(halo.source, x, y));

    const kept = scene(faint);
    const keep = new Uint8Array(W * H);
    for (let p = 0; p < keep.length; p++) if (marked(p % W, Math.floor(p / W))) keep[p] = 1;
    expect(gradientFill(kept.source, kept.result, W, H, kept.pending, kept.ring, REGION, {}, keep)).toBe(true);
    for (let p = 0; p < keep.length; p++) if (keep[p]) expect(at(kept.result, p % W, Math.floor(p / W))).toEqual(at(kept.source, p % W, Math.floor(p / W)));
    expect(worstError(kept.result, shading)).toBeLessThanOrEqual(2);

    // And as planClean passes it on
    const planned = planClean(kept.source, W, H, kept.mask, [REGION], {}, { strokes: kept.mask, keep, blocks: 1 });
    expect(planned.methods).toEqual(["gradient"]);
    for (let p = 0; p < keep.length; p++) if (keep[p]) expect(at(planned.rgb, p % W, Math.floor(p / W))).toEqual(at(kept.source, p % W, Math.floor(p / W)));
  });

  test("screentone is not a gradient: fine tone over the shading, and black dots on white", () => {
    for (const background of [toned, dots]) {
      const { source, result, pending, ring } = scene(background);
      expect(gradientFill(source, result, W, H, pending, ring, REGION)).toBe(false);
      // Untouched, for LaMa
      expect(result.equals(source)).toBe(true);
    }
  });

  test("busy art is not a gradient", () => {
    const { source, result, pending, ring } = scene(busy);
    expect(gradientFill(source, result, W, H, pending, ring, REGION)).toBe(false);
  });

  test("a raised tolerance takes the fine tone, and 0 turns the fill off", () => {
    const loose = scene(toned);
    expect(gradientFill(loose.source, loose.result, W, H, loose.pending, loose.ring, REGION, { gradientTolerance: 16 })).toBe(true);
    const off = scene(shading);
    expect(gradientFill(off.source, off.result, W, H, off.pending, off.ring, REGION, { gradientTolerance: 0 })).toBe(false);
  });
});

describe("the order of the methods", () => {
  const methodFor = (background: (x: number, y: number) => Colour, tuning = {}) => {
    const { rgb, mask } = page(background);
    const { methods, redrawn } = planClean(rgb, W, H, mask, [REGION], tuning);
    return { method: methods[0], redrawn: redrawn[0] };
  };

  test("a plain background still goes flat, a shading goes gradient, tone and art go to LaMa", () => {
    expect(methodFor(() => [250, 250, 250])).toEqual({ method: "flat", redrawn: false });
    expect(methodFor(shading)).toEqual({ method: "gradient", redrawn: false });
    expect(methodFor(toned)).toEqual({ method: "lama", redrawn: true });
    expect(methodFor(dots)).toEqual({ method: "lama", redrawn: true });
    expect(methodFor(busy)).toEqual({ method: "lama", redrawn: true });
    expect(methodFor(shading, { gradientTolerance: 0 })).toEqual({ method: "lama", redrawn: true });
  });
});

describe("the self-check", () => {
  // A shading steeper than the ink threshold across the block: its own median is no measure of it
  const steep = (x: number, y: number): Colour => [Math.max(0, 3 * x - 60), Math.max(0, 3 * x - 60), 200 - y];
  const box = { id: 1, ...REGION };

  async function images(cleaned: boolean) {
    const rgb = Buffer.alloc(W * H * 3), marks = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (lettering(x, y)) marks[y * W + x] = 1;
        rgb.set(lettering(x, y) && !cleaned ? [15, 15, 15] : steep(x, y).map(Math.round), (y * W + x) * 3);
      }
    }
    return { image: await sharp(rgb, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer(), mask: await maskToPng(marks, W, H) };
  }

  test("holds a gradient-filled block against the shading round it, not against one colour", async () => {
    const clean = await images(true);
    expect((await leftoverInk(clean.image, clean.mask, [{ ...box, method: "gradient" }]))[0]?.ink).toBe(0);
    // Held against the median, a perfect fill of the same shading reads as ink left
    expect((await leftoverInk(clean.image, clean.mask, [{ ...box, method: "flat" }]))[0]?.ink).toBeGreaterThan(0.2);
    const inked = await images(false);
    expect((await leftoverInk(inked.image, inked.mask, [{ ...box, method: "gradient" }]))[0]?.ink).toBeGreaterThan(0.9);
  });

  test("holds a fill against what it could write: where the shading would pass white, white", async () => {
    // A dome brighter than white in the middle, where the letters were: the fill wrote 255 there
    const dome = (x: number, y: number) => 330 - 0.05 * ((x - 60) ** 2 + (y - 60) ** 2);
    const disc = (x: number, y: number) => (x - 60) ** 2 + (y - 60) ** 2 < 40 ** 2;
    const rgb = Buffer.alloc(W * H * 3), marks = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (disc(x, y)) marks[y * W + x] = 1;
        rgb.fill(Math.max(0, Math.min(255, Math.round(dome(x, y)))), (y * W + x) * 3, (y * W + x) * 3 + 3);
      }
    }
    const image = await sharp(rgb, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
    const ink = await leftoverInk(image, await maskToPng(marks, W, H), [{ id: 1, x: 10, y: 10, w: 100, h: 100, method: "gradient" }]);
    expect(ink[0]?.ink).toBe(0);
  });

  /** Cleans the text of a page with a plain bubble and a shaded one, and returns the blocks' self-checks. */
  async function cleanPage(tuning: PageTuning, redraw: boolean) {
    const folder = await mkdtemp(join(tmpdir(), "gradient-fill-"));
    // The shading on the left half, plain white on the right; one block in each
    const { rgb: left, mask: leftMask } = page(shading);
    const rgb = Buffer.alloc(2 * W * H * 3, 250), mask = new Uint8Array(2 * W * H);
    for (let y = 0; y < H; y++) {
      left.copy(rgb, y * 2 * W * 3, y * W * 3, (y + 1) * W * 3);
      mask.set(leftMask.subarray(y * W, (y + 1) * W), y * 2 * W);
      for (let x = 0; x < W; x++) {
        if (!lettering(x, y)) continue;
        mask[y * 2 * W + W + x] = 1;
        rgb.fill(15, (y * 2 * W + W + x) * 3, (y * 2 * W + W + x) * 3 + 3);
      }
    }
    await sharp(rgb, { raw: { width: 2 * W, height: H, channels: 3 } }).png().toFile(join(folder, "original.png"));
    await Bun.write(join(folder, "mask.png"), await maskToPng(mask, 2 * W, H));
    const job: PageJob = {
      source: "test", width: 2 * W, height: H,
      blocks: [
        { id: 1, kind: "text", ...REGION, include: true, source_text: null, translated_text: null },
        { id: 2, kind: "text", ...REGION, x: REGION.x + W, include: true, source_text: null, translated_text: null },
      ],
    };
    // Nothing here needs LaMa unless the gradient fill is off, so a file standing in for the model is enough; with it
    // off, the redraw is stood in for
    const stand = redraw
      ? spyOn(inpaint.MangaInpainter.prototype, "inpaintRgb").mockImplementation(async (source, width, height, m, regions, _signal, t, l) => {
          const { rgb: filled, methods, redrawn } = planClean(source, width, height, m, regions, t, l);
          return { rgb: filled, methods, redrawn, flat: 0, gradient: 0, lama: 0 };
        })
      : null;
    const model = inpaint.inpaintModelPath();
    const made = !(await Bun.file(model).exists());
    if (made) await Bun.write(model, "not a model");
    try {
      const result = await new PagePipeline(folder, () => {}, { ...fileJobRepository(folder), tuning: async () => tuning }).clean(job, "text");
      return { result, checks: job.blocks.map((b) => b.clean) };
    } finally {
      stand?.mockRestore();
      if (made) await Bun.file(model).delete();
    }
  }

  test("records \"gradient\" for a block on a shading, beside \"flat\" for one on white", async () => {
    const { result, checks } = await cleanPage({}, false);
    expect(checks.map((c) => c?.method)).toEqual(["gradient", "flat"]);
    for (const check of checks) expect(check!.ink).toBeLessThan(0.02);
    expect(result).toMatchObject({ flat: 1, gradient: 1, lama: 0 });
  });

  test("takes the page's own gradient tolerance: 0 sends the shading to LaMa", async () => {
    const { checks } = await cleanPage({ gradient_tolerance: 0 }, true);
    expect(checks.map((c) => c?.method)).toEqual(["lama", "flat"]);
  });
});
