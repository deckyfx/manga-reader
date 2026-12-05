/**
 * The leftover-ink measure the regression runner compares cleans by: 0 when the lettering is gone, 1 when it isn't,
 * and in between for a partial clean — whatever colour the bubble is.
 */
import { describe, expect, test } from "bun:test";
import sharp from "@/lib/sharp";
import { leftoverInk, overallInk } from "@/services/clean-check";

const W = 100, H = 100;
const LETTERING = { x: 40, y: 40, w: 20, h: 20 };

/** A page of one grey level, with the lettering square drawn in another (or not at all). */
async function page(background: number | [number, number, number], ink: number | [number, number, number] | null, inkShare = 1): Promise<Buffer> {
  const pixels = Buffer.alloc(W * H * 3);
  const bg = typeof background === "number" ? [background, background, background] : background;
  for (let p = 0; p < W * H; p++) pixels.set(bg, p * 3);
  if (ink !== null) {
    let drawn = 0;
    const total = LETTERING.w * LETTERING.h;
    for (let y = LETTERING.y; y < LETTERING.y + LETTERING.h; y++) {
      for (let x = LETTERING.x; x < LETTERING.x + LETTERING.w; x++) {
        if (drawn++ >= total * inkShare) continue;
        pixels.set(typeof ink === "number" ? [ink, ink, ink] : ink, (y * W + x) * 3);
      }
    }
  }
  return sharp(pixels, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
}

/** The detector's mask: the lettering square. */
async function mask(): Promise<Buffer> {
  const pixels = Buffer.alloc(W * H, 0);
  for (let y = LETTERING.y; y < LETTERING.y + LETTERING.h; y++) pixels.fill(255, y * W + LETTERING.x, y * W + LETTERING.x + LETTERING.w);
  return sharp(pixels, { raw: { width: W, height: H, channels: 1 } }).png().toBuffer();
}

const block = { id: 1, x: 30, y: 30, w: 40, h: 40 };

describe("leftover ink", () => {
  test("a clean that removed the lettering scores 0, one that removed nothing scores 1", async () => {
    expect((await leftoverInk(await page(250, null), await mask(), [block]))[0]).toMatchObject({ ink: 0, marked: 400 });
    expect((await leftoverInk(await page(250, 10), await mask(), [block]))[0]?.ink).toBe(1);
  });

  test("works the same on a dark bubble with white lettering", async () => {
    expect((await leftoverInk(await page(20, 240), await mask(), [block]))[0]?.ink).toBe(1);
    expect((await leftoverInk(await page(20, null), await mask(), [block]))[0]?.ink).toBe(0);
  });

  test("coloured lettering left on a bubble of the same brightness still counts as ink", async () => {
    // Red on green: both about 76 bright, so a brightness comparison would call this clean
    const [report] = await leftoverInk(await page([0, 130, 0], [255, 0, 0]), await mask(), [block]);
    expect(report?.ink).toBe(1);
  });

  test("a partial clean scores in between, and blocks average by how much each had to clean", async () => {
    const [half] = await leftoverInk(await page(250, 10, 0.5), await mask(), [block]);
    expect(half?.ink).toBeCloseTo(0.5, 1);
    expect(overallInk([{ blockId: 1, ink: 1, marked: 300 }, { blockId: 2, ink: 0, marked: 100 }])).toBe(0.75);
  });

  test("a mask saved with an alpha channel reads the same as a plain one", async () => {
    const withAlpha = await sharp(await mask()).ensureAlpha().png().toBuffer();
    expect((await sharp(withAlpha).metadata()).channels).toBe(4);
    expect((await leftoverInk(await page(250, 10), withAlpha, [block]))[0]).toMatchObject({ ink: 1, marked: 400 });
  });

  test("only the block's own strokes count: a neighbour's reaching into its box are ignored", async () => {
    // Two squares of lettering, both left uncleaned; `block` covers the first and overlaps the second
    const both = Buffer.alloc(W * H, 0);
    for (let y = LETTERING.y; y < LETTERING.y + LETTERING.h; y++) both.fill(255, y * W + LETTERING.x, y * W + LETTERING.x + LETTERING.w);
    for (let y = 62; y < 70; y++) both.fill(255, y * W + 62, y * W + 70);
    const marks = await sharp(both, { raw: { width: W, height: H, channels: 1 } }).png().toBuffer();
    const page = Buffer.alloc(W * H * 3, 250);
    for (let p = 0; p < W * H; p++) if (both[p]) page.fill(10, p * 3, p * 3 + 3);
    const inked = await sharp(page, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
    const wide = { id: 1, x: 30, y: 30, w: 45, h: 45 };

    // Owners: the first square is block 1's, the second square belongs to block 2
    const owners = new Int32Array(W * H);
    for (let p = 0; p < W * H; p++) if (both[p]) owners[p] = 1;
    for (let y = 62; y < 70; y++) for (let x = 62; x < 70; x++) owners[y * W + x] = 2;

    const [all] = await leftoverInk(inked, marks, [wide]);
    const [own] = await leftoverInk(inked, marks, [wide], owners);
    expect(all!.marked).toBeGreaterThan(own!.marked);
    expect(own!.marked).toBe(LETTERING.w * LETTERING.h);
  });

  test("a block with nothing marked has nothing to clean", async () => {
    const [empty] = await leftoverInk(await page(250, 10), await mask(), [{ id: 2, x: 0, y: 0, w: 20, h: 20 }]);
    expect(empty).toEqual({ blockId: 2, ink: 0, marked: 0 });
  });
});

describe("how the block was cleaned", () => {
  const W = 200, H = 160;
  const block = { id: 1, x: 50, y: 40, w: 100, h: 80 };
  const letter = (x: number, y: number) => x >= 70 && x < 130 && y >= 60 && y < 100 && x % 12 < 5;
  const image = (colour: (x: number, y: number) => number) =>
    sharp(Buffer.from(Array.from({ length: W * H }, (_, p) => colour(p % W, Math.floor(p / W)))), { raw: { width: W, height: H, channels: 1 } }).png().toBuffer();
  const marks = image((x, y) => (letter(x, y) ? 255 : 0));
  const inkOf = async (cleaned: Promise<Buffer>, method: "flat" | "lama") => (await leftoverInk(await cleaned, await marks, [{ ...block, method }]))[0]!.ink;
  /** Dark screentone: three dots in four. */
  const tone = (x: number, y: number) => (x % 2 && y % 2 ? 255 : 0);

  test("screentone redrawn over the letters is clean, white left in it isn't", async () => {
    expect(await inkOf(image(tone), "lama")).toBe(0);
    // The letters went, and the white of their outline was spread over the place they had
    const smeared = image((x, y) => (x >= 66 && x < 134 && y >= 56 && y < 104 ? 250 : tone(x, y)));
    expect(await inkOf(smeared, "lama")).toBeGreaterThan(0.9);
  });

  test("a stroke a pixel wide left by the redraw is ink, on white or on the tone, though averaged it hardly shows", async () => {
    // The mask is the stroke itself: a line one pixel wide, and one two pixels wide, through the block
    const stroke = (width: number) => (x: number, y: number) => x >= 70 && x < 130 && y >= 80 && y < 80 + width;
    for (const width of [1, 2]) {
      const marked = image((x, y) => (stroke(width)(x, y) ? 255 : 0));
      const ink = async (art: (x: number, y: number) => number) =>
        (await leftoverInk(await image((x, y) => (stroke(width)(x, y) ? 0 : art(x, y))), await marked, [{ ...block, method: "lama" }]))[0]!.ink;
      expect([width, await ink(() => 255), await ink((x, y) => (x % 4 === 0 && y % 4 === 0 ? 0 : 255))]).toEqual([width, 1, 1]);
      // …and gone, it isn't
      const gone = (await leftoverInk(await image(() => 255), await marked, [{ ...block, method: "lama" }]))[0]!.ink;
      expect(gone).toBe(0);
    }
  });

  test("a residual stroke is held against the art right round it, not against a line elsewhere in the block", async () => {
    const stroke = (x: number, y: number) => x >= 70 && x < 130 && y === 80;
    const marked = image((x, y) => (stroke(x, y) ? 255 : 0));
    // A line of the drawing longer than the stroke, far from where the letters were
    const line = (x: number, y: number) => y === 115 && x >= 55 && x < 145;
    const cleaned = image((x, y) => (stroke(x, y) || line(x, y) ? 0 : 255));
    expect((await leftoverInk(await cleaned, await marked, [{ ...block, method: "lama" }]))[0]!.ink).toBe(1);
  });

  test("a neighbour's strokes left on the page don't make a redrawn block's own look inked", async () => {
    const mine = (x: number, y: number) => x >= 70 && x < 130 && y >= 76 && y < 81;
    const theirs = (x: number, y: number) => x >= 70 && x < 130 && y >= 81 && y < 86;
    const marked = image((x, y) => (mine(x, y) || theirs(x, y) ? 255 : 0));
    const owners = Int32Array.from({ length: W * H }, (_, p) => (mine(p % W, Math.floor(p / W)) ? 1 : theirs(p % W, Math.floor(p / W)) ? 2 : 0));
    // Its own cleaned away, the neighbour's still there
    const cleaned = image((x, y) => (theirs(x, y) ? 0 : 255));
    expect((await leftoverInk(await cleaned, await marked, [{ ...block, method: "lama" }], owners))[0]!.ink).toBe(0);
  });

  test("letters filled on a box are held against the box, though more of the block is art", async () => {
    const inBox = (x: number, y: number) => x >= 62 && x < 138 && y >= 52 && y < 108;
    const box = (letters: number) => image((x, y) => (letter(x, y) ? letters : inBox(x, y) ? 20 : 240));
    expect(await inkOf(box(20), "flat")).toBe(0);
    expect(await inkOf(box(250), "flat")).toBe(1);
  });
});
