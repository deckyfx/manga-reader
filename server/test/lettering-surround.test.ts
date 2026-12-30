/**
 * Lettering that isn't in a plain bubble: with an outline of its own over the art, or on a small box. The outline goes
 * with the letters, the box stays, and neither is mistaken for the other. Read from what the inpainter does with a
 * stand-in for LaMa, which paints everything it is asked to redraw in one colour no scene has.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ort from "onnxruntime-node";
import type { Box } from "@/lib/mask";
import { MangaInpainter, type Lettering } from "@/services/inpaint-service";
import { findSurround } from "@/services/lettering-surround";

const W = 240, H = 200;
const REGION: Box = { x: 60, y: 50, w: 120, h: 100 };
type Colour = readonly [number, number, number];
const WHITE: Colour = [255, 255, 255], BLACK: Colour = [0, 0, 0];
/** What the stand-in paints: nothing in any scene is this colour. */
const REDRAWN: Colour = [51, 153, 102];

let inpainter: MangaInpainter;
beforeAll(async () => {
  const model = join(await mkdtemp(join(tmpdir(), "surround-")), "lama.onnx");
  await Bun.write(model, "");
  inpainter = await MangaInpainter.load(model, false);
  const run = async ({ image }: { image: ort.Tensor }) => {
    const plane = image.dims[2]! * image.dims[3]!;
    const data = new Float32Array(3 * plane);
    for (let c = 0; c < 3; c++) data.fill(REDRAWN[c]! / 255, c * plane, (c + 1) * plane);
    return { inpainted: new ort.Tensor("float32", data, image.dims) };
  };
  // LaMa is had through its holder, which hands the stand-in to every clean
  Object.assign(inpainter, { lama: { use: <T>(task: (session: { run: typeof run }) => Promise<T>) => task({ run }) } });
});

/** Dark screentone, as outlined lettering is drawn over: black with white showing through, neither of them for long. */
const tone = (x: number, y: number): Colour => (x % 6 < 4 && y % 6 < 5 ? BLACK : WHITE);

/** Two letters in a row, strokes `t` thick: a ロ and a 二. Their size is 30 pixels, `scale` times. */
function letters(scale = 1): (x: number, y: number) => boolean {
  const t = 6 * scale, size = 30 * scale;
  return (px, py) => {
    const x = px - 75, y = py - 65;
    if (y < 0 || y >= size) return false;
    const edge = y < t || y >= size - t;
    if (x >= 0 && x < size) return edge || x < t || x >= size - t;
    return x >= size + 12 * scale && x < size * 2 + 12 * scale && edge;
  };
}

interface Scene {
  rgb: Buffer;
  strokes: Uint8Array;
  /** Whether a pixel is within `reach` of a stroke. */
  near: (x: number, y: number, reach: number) => boolean;
}

/** A page of `art`, lettered: `paint` may put something between the art and the letters. */
function scene(
  art: (x: number, y: number) => Colour,
  letter: Colour,
  paint: (x: number, y: number, near: Scene["near"]) => Colour | null,
  strokeAt = letters(),
): Scene {
  const strokes = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (strokeAt(x, y)) strokes[y * W + x] = 1;
  const near: Scene["near"] = (x, y, reach) => {
    for (let dy = -reach; dy <= reach; dy++) {
      for (let dx = -reach; dx <= reach; dx++) {
        if (dx * dx + dy * dy <= reach * reach && strokeAt(x + dx, y + dy)) return true;
      }
    }
    return false;
  };
  const rgb = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) rgb.set(strokes[y * W + x] ? letter : paint(x, y, near) ?? art(x, y), (y * W + x) * 3);
  }
  return { rgb, strokes, near };
}

const outlined = (width: number, colour: Colour) => (x: number, y: number, near: Scene["near"]) => (near(x, y, width) ? colour : null);
const at = (rgb: Buffer, x: number, y: number) => [...rgb.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];

async function clean({ rgb, strokes }: Scene, lettering: Partial<Lettering> = {}, mask = strokes) {
  const { rgb: result, methods, redrawn } = await inpainter.inpaintRgb(
    rgb, W, H, mask, [REGION], undefined, {}, { strokes, keep: new Uint8Array(W * H), blocks: 1, ...lettering },
  );
  return { result, method: methods[0], redrawn: redrawn[0] };
}

/** Pixels `test` picks that LaMa didn't redraw. */
function left(result: Buffer, test: (x: number, y: number) => boolean): number {
  let count = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (test(x, y) && at(result, x, y).join() !== REDRAWN.join()) count++;
  return count;
}

describe("an outline", () => {
  test("on a smooth shading still goes with its letters, rather than the shading being filled in round it", async () => {
    // Just wider than the mask's growth: little enough of it is in the ring that the gradient fill would take the
    // block, and leave the rest of the outline standing
    const shading = (x: number, y: number): Colour => [60 + 0.5 * x, 90 + 0.3 * y, 120];
    const page = scene(shading, BLACK, outlined(5.5, WHITE));
    const { result, method } = await clean(page);
    expect(method).toBe("lama");
    expect(left(result, (x, y) => page.near(x, y, 5.5))).toBe(0);
  });

  test("goes with its letters, and the art past it stays as it was", async () => {
    const page = scene(tone, BLACK, outlined(7, WHITE));
    const { result, method } = await clean(page);
    expect(method).toBe("lama");
    expect(left(result, (x, y) => page.near(x, y, 7))).toBe(0);
    let touched = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!page.near(x, y, 12) && at(result, x, y).join() !== at(page.rgb, x, y).join()) touched++;
    expect(touched).toBe(0);
  });

  test("black round white letters, or yellow round red ones of the same brightness, is one too", async () => {
    for (const [letter, colour] of [[WHITE, BLACK], [[220, 40, 40], [40, 130, 40]]] as const) {
      const page = scene(tone, letter, outlined(7, colour));
      const { result } = await clean(page);
      expect(left(result, (x, y) => page.near(x, y, 7))).toBe(0);
    }
  });

  test("round letters in several inks is one too, though their median colour is the outline's", () => {
    // Cyan, magenta and yellow: each far from white on one channel, and their median white
    const inks: Colour[] = [[0, 255, 255], [255, 0, 255], [255, 255, 0]];
    const ink = (x: number) => inks[Math.floor((x - 75) / 24) % 3]!;
    const page = scene(tone, BLACK, outlined(7, WHITE));
    for (let p = 0; p < page.strokes.length; p++) if (page.strokes[p]) page.rgb.set(ink(p % W), p * 3);
    expect(findSurround(page.rgb, W, H, page.strokes, REGION)?.kind).toBe("outline");
  });

  test("may be as wide as large lettering has it, but not round small lettering", () => {
    const wide = scene(tone, BLACK, outlined(13, WHITE), letters(2));
    const region = { x: 60, y: 50, w: 160, h: 100 };
    expect(findSurround(wide.rgb, W, H, wide.strokes, region)?.kind).toBe("outline");
    const small = scene(tone, BLACK, outlined(13, WHITE));
    expect(findSurround(small.rgb, W, H, small.strokes, REGION)?.kind).not.toBe("outline");
  });

  test("is taken to where its edge is, however wide: not to the middle of the widths it could be", () => {
    // Lettering three times the usual size, on a page large enough for it, with outlines up to as wide as it allows
    const [w, h] = [420, 300];
    const strokeAt = letters(3);
    for (const width of [19, 21, 25, 26]) {
      const strokes = new Uint8Array(w * h), ring = new Uint8Array(w * h), rgb = Buffer.alloc(w * h * 3);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (strokeAt(x, y)) strokes[y * w + x] = 1;
      // The outline is every pixel within `width` of a stroke. A pixel's nearest stroke pixel is always on the strokes'
      // edge (one a step nearer would be a stroke too), so a disc round each edge pixel marks the same pixels as a
      // search round every pixel, at a fraction of the cost
      const stroke = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && strokes[y * w + x] === 1;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (!stroke(x, y) || (stroke(x - 1, y) && stroke(x + 1, y) && stroke(x, y - 1) && stroke(x, y + 1))) continue;
          for (let dy = -width; dy <= width; dy++) {
            for (let dx = -width; dx <= width; dx++) {
              const [nx, ny] = [x + dx, y + dy];
              if (dx * dx + dy * dy <= width * width && nx >= 0 && ny >= 0 && nx < w && ny < h && !strokes[ny * w + nx]) ring[ny * w + nx] = 1;
            }
          }
        }
      }
      for (let p = 0; p < w * h; p++) rgb.set(strokes[p] ? BLACK : ring[p] ? WHITE : tone(p % w, Math.floor(p / w)), p * 3);
      const found = findSurround(rgb, w, h, strokes, { x: 60, y: 50, w: 320, h: 130 });
      expect(found?.kind).toBe("outline");
      const taken = new Set(found!.pixels);
      let missed = 0;
      for (let p = 0; p < ring.length; p++) if (ring[p] && !taken.has(p)) missed++;
      expect({ width, missed }).toEqual({ width, missed: 0 });
    }
  });

  test("shows which strokes the detector missed, and leaves a line of the art alone", async () => {
    // A dash in the block with the same outline, and a line of the drawing without one; neither is in the mask
    const dash = (x: number, y: number) => x >= 76 && x < 150 && y >= 122 && y < 126;
    const line = (x: number, y: number) => x >= 168 && x < 171 && y >= 55 && y < 145;
    const byDash = (x: number, y: number) => x >= 69 && x < 157 && y >= 115 && y < 133;
    const page = scene((x, y) => (line(x, y) ? BLACK : tone(x, y)), BLACK, (x, y, near) => {
      if (dash(x, y)) return BLACK;
      return byDash(x, y) || near(x, y, 7) ? WHITE : null;
    });
    const { result } = await clean(page);
    expect(left(result, dash)).toBe(0);
    // The line is as it was, pixel for pixel: neither redrawn nor filled over
    let changed = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (line(x, y) && at(result, x, y).join() !== at(page.rgb, x, y).join()) changed++;
    expect(changed).toBe(0);
  });

  test("is redrawn to its edge though that is further from the block than LaMa is usually shown", async () => {
    // Very large lettering with an outline nearly as wide as it may be, on grained paper, in a block drawn tight round
    // the letters
    const [w, h] = [620, 340];
    const strokeAt = letters(6);
    const strokes = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (strokeAt(x, y)) strokes[y * w + x] = 1;
    // Distance to the letters, a 3–4 chamfer
    const d = Float32Array.from(strokes, (v) => (v ? 0 : 1e9));
    const relax = (p: number, q: number, cost: number) => { if (d[q]! + cost < d[p]!) d[p] = d[q]! + cost; };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (x > 0) relax(p, p - 1, 3);
      if (y > 0) { relax(p, p - w, 3); if (x > 0) relax(p, p - w - 1, 4); if (x < w - 1) relax(p, p - w + 1, 4); }
    }
    for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
      const p = y * w + x;
      if (x < w - 1) relax(p, p + 1, 3);
      if (y < h - 1) { relax(p, p + w, 3); if (x < w - 1) relax(p, p + w + 1, 4); if (x > 0) relax(p, p + w - 1, 4); }
    }
    const ring = (p: number) => !strokes[p] && d[p]! / 3 <= 52;
    const rgb = Buffer.alloc(w * h * 3);
    // Paper with a grain to it, which a flat fill can't stand in for
    const grain = (p: number): Colour => ((p % w) + Math.floor(p / w)) % 2 ? WHITE : [228, 228, 228];
    for (let p = 0; p < strokes.length; p++) rgb.set(strokes[p] ? BLACK : ring(p) ? grain(p) : tone(p % w, Math.floor(p / w)), p * 3);
    const region = { x: 75, y: 65, w: 432, h: 180 };
    const { rgb: result } = await inpainter.inpaintRgb(rgb, w, h, strokes, [region], undefined, {}, { strokes, keep: new Uint8Array(w * h), blocks: 1 });
    let left = 0;
    for (let p = 0; p < strokes.length; p++) if (ring(p) && [...result.subarray(p * 3, p * 3 + 3)].join() !== REDRAWN.join()) left++;
    expect(left).toBe(0);
  });

  test("shows a missed stroke when the outline is thin too, even one read as two pixels wide", () => {
    // Over plain dark art a three-pixel outline is read as two, which leaves no inside to look at
    for (const [width, art] of [[2, tone], [3, tone], [4, tone], [3, () => BLACK], [3, () => [90, 90, 90] as const]] as const) {
      const dash = (x: number, y: number) => x >= 76 && x < 150 && y >= 122 && y < 126;
      const byDash = (x: number, y: number) => x >= 76 - width && x < 150 + width && y >= 122 - width && y < 126 + width;
      const page = scene(art, BLACK, (x, y, near) => (dash(x, y) ? BLACK : byDash(x, y) || near(x, y, width) ? WHITE : null));
      const found = findSurround(page.rgb, W, H, page.strokes, REGION);
      const taken = new Set(found?.kind === "outline" ? found.pixels : []);
      let dashLeft = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (dash(x, y) && !taken.has(y * W + x)) dashLeft++;
      expect({ width, art: art(0, 0), kind: found?.kind, dashLeft }).toEqual({ width, art: art(0, 0), kind: "outline", dashLeft: 0 });
    }
  });

  test("stops at what has to stay", async () => {
    const page = scene(tone, BLACK, outlined(7, WHITE));
    const keep = new Uint8Array(W * H);
    // Above the letters, over their outline: past what the mask's own growth has always taken
    for (let y = 56; y < 61; y++) for (let x = 60; x < 180; x++) keep[y * W + x] = 1;
    const { result } = await clean(page, { keep });
    let changed = 0;
    for (let p = 0; p < keep.length; p++) if (keep[p] && at(result, p % W, Math.floor(p / W)).join() !== at(page.rgb, p % W, Math.floor(p / W)).join()) changed++;
    expect(changed).toBe(0);
  });

  test("is left to whoever painted the area: that is removed as it was painted", async () => {
    const page = scene(tone, BLACK, outlined(7, WHITE));
    const { result } = await clean(page, { blocks: 0 });
    expect(left(result, (x, y) => page.near(x, y, 1))).toBe(0);
    // Past the mask's growth of 4 (a square, so up to six pixels off on a diagonal) nothing is touched: the outline's
    // outer half included
    let changed = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!page.near(x, y, 6) && at(result, x, y).join() !== at(page.rgb, x, y).join()) changed++;
    expect(changed).toBe(0);
  });
});

describe("a box", () => {
  // Its edge is 8 pixels from the letters at the top and 25 at the side, so the ring round the letters reaches over it
  const inBox = (x: number, y: number) => x >= 50 && x < 172 && y >= 57 && y < 108;
  const boxed = () => scene(tone, WHITE, (x, y) => (inBox(x, y) ? BLACK : null));

  test("stays, and its letters are filled with its colour", async () => {
    const page = boxed();
    const { result, method, redrawn } = await clean(page);
    expect([method, redrawn]).toEqual(["flat", false]);
    let wrong = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (at(result, x, y).join() !== (inBox(x, y) ? BLACK : tone(x, y)).join()) wrong++;
    expect(wrong).toBe(0);
  });

  test("doesn't cancel what was painted beside it", async () => {
    const page = boxed();
    const mask = page.strokes.slice();
    for (let y = 120; y < 130; y++) for (let x = 80; x < 90; x++) mask[y * W + x] = 1;
    const painted: Box = { x: 80, y: 120, w: 10, h: 10 };
    const { rgb: result } = await inpainter.inpaintRgb(
      page.rgb, W, H, mask, [REGION, painted], undefined, {}, { strokes: page.strokes, keep: new Uint8Array(W * H), blocks: 1 },
    );
    expect(left(result, (x, y) => x >= 80 && x < 90 && y >= 120 && y < 130)).toBe(0);
  });

  test("keeps its edge where the letters nearly touch it, though LaMa is at work beside it", async () => {
    const tight = (x: number, y: number) => x >= 50 && x < 172 && y >= 62 && y < 108;
    const other: Box = { x: 180, y: 70, w: 30, h: 30 };
    const page = scene(tone, WHITE, (x, y) => (tight(x, y) ? BLACK : null));
    const mask = page.strokes.slice();
    for (let y = 80; y < 90; y++) for (let x = 190; x < 200; x++) mask[y * W + x] = 1;
    const { rgb: result, methods } = await inpainter.inpaintRgb(
      page.rgb, W, H, mask, [REGION, other], undefined, {}, { strokes: page.strokes, keep: new Uint8Array(W * H), blocks: 1 },
    );
    expect(methods).toEqual(["flat", "lama"]);
    // Above the second letter, where LaMa's window for the block beside it reaches: within the mask's growth of four
    const above = Array.from({ length: 12 }, (_, i) => at(result, 135 + i, 61).join());
    expect(above).toEqual(Array.from({ length: 12 }, (_, i) => tone(135 + i, 61).join()));
  });

  test("isn't seen in lettering that is half on white and half on the art", () => {
    // White round the first letter only, as where a line of speech runs from a light patch into the drawing
    const page = scene(tone, [200, 30, 30], (x, y) => (x >= 62 && x < 111 && y >= 52 && y < 112 ? WHITE : null));
    expect(findSurround(page.rgb, W, H, page.strokes, REGION)?.kind).toBeUndefined();
  });
});

test("letters straight on the art have neither, and are cleaned as they always were", async () => {
  const page = scene(tone, [200, 30, 30], () => null);
  expect(findSurround(page.rgb, W, H, page.strokes, REGION)?.kind).toBeUndefined();
  const { rgb: before } = await inpainter.inpaintRgb(page.rgb, W, H, page.strokes, [REGION]);
  expect((await clean(page)).result.equals(before)).toBe(true);
});
