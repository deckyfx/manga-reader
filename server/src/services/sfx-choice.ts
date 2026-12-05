/**
 * Which of a page's sound effects a level takes.
 *
 * The detector marks what looks like lettering, and outside the bubbles that is often the drawing: on the pages this was
 * measured on, about a third of its sound effects weren't any. Size doesn't tell them apart, and neither does the
 * background. What does is that lettering stands by itself, while the line of a finger goes on into the hand.
 */
import { colourDistance, medianColour } from "@/lib/colour";
import { dilateMask, labelComponents, type Box } from "@/lib/mask";
import type { SfxLevel } from "@/shared/sfx-level";

/** How far past the block a line is followed, in pixels. */
const REACH = 60;
/** The letters' own edge: pixels this near to the mask aren't a line going on. */
const EDGE = 3;
/** How far from its surroundings' colour a marked pixel is when it is ink, and from the ink's own when it still is. */
const INK_CONTRAST = 80;
const INK_TOLERANCE = 70;
/** Share of the ink its median colour has to match for the effect to be in one colour. */
const ONE_INK = 0.5;
/** Colours an effect is looked at in at most, and the share of its ink each further one has to match. */
const MAX_INKS = 4;
const MIN_INK_SHARE = 0.1;
/** …and beside one that is most of it: past a soft edge's share. */
const SECOND_INK_SHARE = 0.25;
/** A line goes on when at least this much of it, against what the mask has of it, is outside. */
const GOES_ON = 0.15;
/**
 * Share of an effect's ink that may belong to lines going on. Of 430 found on real pages, nearly all below this were
 * lettering, crossed by a line of the art here and there, and nearly all above 0.95 were the art.
 */
const MAX_JOINED = 0.5;
/**
 * The largest effect redrawn by default: the root of its box's area, as a share of the page's shorter side. Past it LaMa
 * has too little of the art left to go by, and what is this large is often a title anyway.
 */
const MAX_REDRAWN = 0.3;

/**
 * How much of the ink marked in `region` is part of something larger, 0–1. `strokes` are marked pixels; with `owner`,
 * only those `owners` gives to block `id` are the region's own, otherwise all of them. 1 when there is no ink to speak
 * of: nothing says that it is lettering then.
 */
export function joinedShare(
  rgb: Buffer, pageWidth: number, pageHeight: number, strokes: Uint8Array, region: Box, owner?: { owners: Int32Array; id: number },
): number {
  const left = Math.max(0, region.x - REACH), top = Math.max(0, region.y - REACH);
  const width = Math.min(pageWidth, region.x + region.w + REACH) - left;
  const height = Math.min(pageHeight, region.y + region.h + REACH) - top;
  const onPage = (p: number): number => (Math.floor(p / width) + top) * pageWidth + (p % width) + left;
  // Only the window is looked at, so only the window is sorted out by owner
  const own = new Uint8Array(width * height);
  for (let p = 0; p < own.length; p++) {
    const q = onPage(p);
    own[p] = strokes[q] && (!owner || owner.owners[q] === owner.id) ? 1 : 0;
  }

  const edge = dilateMask(own, width, height, 1), near = dilateMask(own, width, height, 4);
  const beside: number[] = [], marked: number[] = [], markedHere: number[] = [];
  for (let p = 0; p < own.length; p++) if (near[p] && !edge[p]) beside.push(onPage(p));
  const around = medianColour(rgb, beside);
  for (let p = 0; p < own.length; p++) {
    if (!own[p] || colourDistance(rgb, onPage(p), around) <= INK_CONTRAST) continue;
    marked.push(onPage(p));
    markedHere.push(p);
  }
  if (marked.length === 0) return 1;

  const colours = inkColours(rgb, marked);
  // Each pixel is the ink nearest to it, if any is near enough, and each ink's lines are followed by themselves
  const ink = new Uint8Array(own.length);
  for (let p = 0; p < ink.length; p++) {
    let best = INK_TOLERANCE + 1;
    for (const [i, colour] of colours.entries()) {
      const d = colourDistance(rgb, onPage(p), colour);
      if (d < best) [best, ink[p]] = [d, i + 1];
    }
  }
  const letters = dilateMask(own, width, height, EDGE);
  // Ink no colour was found for is still the effect's: it counts, as nothing known to go on
  let all = markedHere.filter((p) => ink[p] === 0).length, joined = 0;
  for (let i = 1; i <= colours.length; i++) {
    const { labels, boxes } = labelComponents(ink.map((v) => (v === i ? 1 : 0)), width, height);
    const inside = new Uint32Array(boxes.length + 1), outside = new Uint32Array(boxes.length + 1);
    for (let p = 0; p < labels.length; p++) {
      const line = labels[p]!;
      if (line === 0) continue;
      if (own[p]) inside[line]!++;
      else if (!letters[p]) outside[line]!++;
    }
    for (let line = 1; line <= boxes.length; line++) {
      all += inside[line]!;
      if (outside[line]! > inside[line]! * GOES_ON) joined += inside[line]!;
    }
  }
  return all === 0 ? 1 : joined / all;
}

/**
 * The colours the ink of an effect is in. Usually one, the median of it, with another only where a good part of the ink
 * is in that: the soft edge of black letters is grey, and no ink of its own. When the median matches too little of the
 * ink, the effect is in several — red and blue letters have a magenta median that is neither — and each is taken from
 * the ink itself, the pixel nearest to the median of what no colour found yet matches.
 */
function inkColours(rgb: Buffer, marked: readonly number[]): (readonly number[])[] {
  const first = medianColour(rgb, marked);
  const matched = marked.filter((p) => colourDistance(rgb, p, first) <= INK_TOLERANCE).length;
  const colours: (readonly number[])[] = [];
  let left = marked;
  // A median that is ink is the first colour; the rest have to be enough of it to be one
  if (matched >= marked.length * ONE_INK) {
    colours.push(first);
    left = marked.filter((p) => colourDistance(rgb, p, first) > INK_TOLERANCE);
  }
  const share = colours.length > 0 ? SECOND_INK_SHARE : MIN_INK_SHARE;
  while (left.length >= Math.max(1, marked.length * share) && colours.length < MAX_INKS) {
    const middle = medianColour(rgb, left);
    let nearest = left[0]!;
    for (const p of left) if (colourDistance(rgb, p, middle) < colourDistance(rgb, nearest, middle)) nearest = p;
    const colour = [rgb[nearest * 3]!, rgb[nearest * 3 + 1]!, rgb[nearest * 3 + 2]!];
    colours.push(colour);
    left = left.filter((p) => colourDistance(rgb, p, colour) > INK_TOLERANCE);
  }
  return colours;
}

/** What is known of a sound effect before anything is cleaned. */
export interface SfxMeasure {
  /** Whether LaMa would have to redraw anything (see planClean in inpaint-service.ts). */
  redrawn: boolean;
  /** See {@link joinedShare}. */
  joined: number;
}

/** Whether a level cleans this effect of a page `scale` pixels on its shorter side. */
export function levelTakes(level: SfxLevel, block: Box, scale: number, { redrawn, joined }: SfxMeasure): boolean {
  switch (level) {
    case "off": return false;
    case "aggressive": return true;
    case "mild": return !redrawn && joined < MAX_JOINED;
    case "moderate": return joined < MAX_JOINED && (!redrawn || Math.sqrt(block.w * block.h) <= scale * MAX_REDRAWN);
  }
}
