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
 * How much of the ink marked in `region` is part of something larger, 0–1. `strokes` are the region's own marked pixels.
 * 1 when there is no ink to speak of: nothing says that it is lettering then.
 */
export function joinedShare(rgb: Buffer, pageWidth: number, pageHeight: number, strokes: Uint8Array, region: Box): number {
  const left = Math.max(0, region.x - REACH), top = Math.max(0, region.y - REACH);
  const width = Math.min(pageWidth, region.x + region.w + REACH) - left;
  const height = Math.min(pageHeight, region.y + region.h + REACH) - top;
  const onPage = (p: number): number => (Math.floor(p / width) + top) * pageWidth + (p % width) + left;
  const own = new Uint8Array(width * height);
  for (let p = 0; p < own.length; p++) own[p] = strokes[onPage(p)]!;

  const edge = dilateMask(own, width, height, 1), near = dilateMask(own, width, height, 4);
  const beside: number[] = [], marked: number[] = [];
  for (let p = 0; p < own.length; p++) if (near[p] && !edge[p]) beside.push(onPage(p));
  const around = medianColour(rgb, beside);
  for (let p = 0; p < own.length; p++) if (own[p] && colourDistance(rgb, onPage(p), around) > INK_CONTRAST) marked.push(onPage(p));
  if (marked.length === 0) return 1;

  const inkColour = medianColour(rgb, marked);
  const ink = new Uint8Array(own.length);
  for (let p = 0; p < ink.length; p++) if (colourDistance(rgb, onPage(p), inkColour) <= INK_TOLERANCE) ink[p] = 1;
  const { labels, boxes } = labelComponents(ink, width, height);
  const letters = dilateMask(own, width, height, EDGE);
  const inside = new Uint32Array(boxes.length + 1), outside = new Uint32Array(boxes.length + 1);
  for (let p = 0; p < labels.length; p++) {
    const line = labels[p]!;
    if (line === 0) continue;
    if (own[p]) inside[line]!++;
    else if (!letters[p]) outside[line]!++;
  }
  let all = 0, joined = 0;
  for (let line = 1; line <= boxes.length; line++) {
    all += inside[line]!;
    if (outside[line]! > inside[line]! * GOES_ON) joined += inside[line]!;
  }
  return all === 0 ? 1 : joined / all;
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
