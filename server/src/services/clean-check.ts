/**
 * How well a clean worked: of the pixels the detector marked as lettering, how many still look like ink afterwards.
 *
 * For each cleaned block, the background is taken from the cleaned image inside the block's box, from the pixels the
 * mask did *not* mark (the bubble around the text); a marked pixel still far from that background is leftover ink. 0
 * means the lettering is gone, 1 means nothing was removed. It measures the clean, not the detector: text the mask
 * missed can't show up here.
 *
 * Used by the regression runner (scripts/regress.ts) to tell a better clean from a worse one, and meant for the
 * self-check after clean that flags blocks with leftover ink.
 */
import sharp from "@/lib/sharp";
import { colourDistance, medianColour } from "@/lib/colour";
import { dilateMask, type Box } from "@/lib/mask";
import type { CleanMethod } from "@/services/inpaint-service";

/**
 * How far a marked pixel may sit from the background and still count as cleaned: the largest difference on any one
 * colour channel (0–255). Colour, not brightness, so red lettering left on a green bubble of the same brightness
 * still counts as ink.
 */
const INK_DELTA = 48;
/**
 * How far round a pixel its colour is averaged where LaMa redrew the art, in pixels. Screentone is black and white dots,
 * none of them near the colour in between, and judged dot by dot a perfect clean on it was mostly ink.
 */
const TONE_REACH = 4;
/** How far from the letters the background of a filled block is taken, in pixels: the box they stand on may end there. */
const NEAR = 8;
/** Fewer unmarked pixels than this in a box, and the whole box's median stands in for the background. */
const MIN_BACKGROUND_PIXELS = 32;

export interface InkReport {
  blockId: number;
  /** Share of the block's marked pixels still inked after the clean, 0–1. */
  ink: number;
  /** How many pixels the mask marked in the block (the weight for averaging blocks). */
  marked: number;
}

/**
 * Leftover ink per block, measured on `cleaned` against `mask` (both files, same size; the mask white where the
 * detector saw lettering).
 *
 * A block's `method` says what to hold it against. Filled letters have the background's colour now, and theirs is the one
 * right beside them. Redrawn ones have to look like the art around, on average: an outline left standing doesn't.
 */
export async function leftoverInk(
  cleaned: string | Buffer,
  mask: string | Buffer,
  blocks: readonly (Box & { id: number; method?: CleanMethod })[],
  /** Which block owns each masked pixel (see blockOwnerMask). Without it, every masked pixel in a box counts. */
  owners?: Int32Array,
): Promise<InkReport[]> {
  const image = await sharp(cleaned).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  // One byte per pixel whatever the mask file holds: greyscale() alone keeps an alpha channel, which would halve the
  // stride the loop below assumes
  const marks = await sharp(mask).removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = image.info;
  if (marks.info.width !== width || marks.info.height !== height) throw new Error("the mask and the cleaned image differ in size");
  if (marks.info.channels !== 1) throw new Error("the mask is not single-channel");

  return blocks.map((block) => {
    // The block by itself, with its own coordinates
    const left = Math.max(0, Math.floor(block.x)), top = Math.max(0, Math.floor(block.y));
    const w = Math.min(width, Math.ceil(block.x + block.w)) - left, h = Math.min(height, Math.ceil(block.y + block.h)) - top;
    if (w <= 0 || h <= 0) return { blockId: block.id, ink: 0, marked: 0 };
    let rgb = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) image.data.copy(rgb, y * w * 3, ((y + top) * width + left) * 3, ((y + top) * width + left + w) * 3);
    if (block.method === "lama") rgb = averaged(rgb, w, h, TONE_REACH);

    const letters = new Uint8Array(w * h);
    const marked: number[] = [];
    let background: number[] = [];
    const everything: number[] = [];
    for (let p = 0; p < w * h; p++) {
      const onPage = (Math.floor(p / w) + top) * width + (p % w) + left;
      if (marks.data[onPage]! > 127) {
        // A neighbour's strokes reaching into this box are neither this block's lettering nor its background
        if (owners && owners[onPage] !== block.id) continue;
        marked.push(p);
        letters[p] = 1;
      } else {
        background.push(p);
      }
      everything.push(p);
    }
    if (marked.length === 0) return { blockId: block.id, ink: 0, marked: 0 };
    if (block.method === "flat") {
      const near = dilateMask(letters, w, h, NEAR);
      const beside = background.filter((p) => near[p]);
      if (beside.length >= MIN_BACKGROUND_PIXELS) background = beside;
    }
    const bg = medianColour(rgb, background.length >= MIN_BACKGROUND_PIXELS ? background : everything);
    const inked = marked.filter((p) => colourDistance(rgb, p, bg) > INK_DELTA).length;
    return { blockId: block.id, ink: inked / marked.length, marked: marked.length };
  });
}

/** The picture with every pixel the average of the square around it. */
function averaged(rgb: Buffer, width: number, height: number, reach: number): Buffer<ArrayBuffer> {
  const out = Buffer.alloc(rgb.length);
  // Sums of everything above and to the left, so that a square is four of them whatever its size
  const sums = new Float64Array((width + 1) * (height + 1));
  for (let c = 0; c < 3; c++) {
    for (let y = 0; y < height; y++) {
      let row = 0;
      for (let x = 0; x < width; x++) {
        row += rgb[(y * width + x) * 3 + c]!;
        sums[(y + 1) * (width + 1) + x + 1] = sums[y * (width + 1) + x + 1]! + row;
      }
    }
    for (let y = 0; y < height; y++) {
      const y0 = Math.max(0, y - reach), y1 = Math.min(height, y + reach + 1);
      for (let x = 0; x < width; x++) {
        const x0 = Math.max(0, x - reach), x1 = Math.min(width, x + reach + 1);
        const sum = sums[y1 * (width + 1) + x1]! - sums[y0 * (width + 1) + x1]! - sums[y1 * (width + 1) + x0]! + sums[y0 * (width + 1) + x0]!;
        out[(y * width + x) * 3 + c] = Math.round(sum / ((y1 - y0) * (x1 - x0)));
      }
    }
  }
  return out;
}

/** Blocks' leftover ink as one number: the share of all their marked pixels still inked. */
export function overallInk(reports: readonly InkReport[]): number {
  const marked = reports.reduce((sum, r) => sum + r.marked, 0);
  return marked === 0 ? 0 : reports.reduce((sum, r) => sum + r.ink * r.marked, 0) / marked;
}
