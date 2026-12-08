/**
 * Finding the bubble under a tap in study mode. Browser-safe and free of React, so it is tested directly.
 *
 * Bubbles are stored in the page's own pixels; the reader draws pages at the fit's size times the zoom, side by side
 * (a page or a spread, right to left in a right-to-left book) or one under another (the long strip), centred while
 * they are smaller than the view. A tap is turned into content coordinates, the page under it found, and the point
 * scaled into that page's pixels.
 */
import { centredOffset, type Flow, type Point, type Size } from "./layout";

/** A box in page pixels, as the server sends it. */
export interface BubbleBox {
  place: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where something sits, in CSS pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Where each page shown sits inside the content, zoomed, in the order of `sizes` (reading order). In a row a right-to-
 * left book puts the first page on the right, and pages of different heights (the original fit) are centred on the
 * tallest; in a column every page is centred across the widest. A page whose size isn't known yet (null) takes no
 * room, as the layout counts it, and no tap can land on it.
 */
export function pageRects(sizes: readonly (Size | null)[], flow: Flow, zoom: number, rtl: boolean): Rect[] {
  const zoomed = sizes.map((size) => ({ width: (size?.width ?? 0) * zoom, height: (size?.height ?? 0) * zoom }));
  if (flow === "column") {
    const widest = Math.max(0, ...zoomed.map((size) => size.width));
    let top = 0;
    return zoomed.map((size) => {
      const rect = { x: (widest - size.width) / 2, y: top, ...size };
      top += size.height;
      return rect;
    });
  }
  const total = zoomed.reduce((sum, size) => sum + size.width, 0);
  const tallest = Math.max(0, ...zoomed.map((size) => size.height));
  let before = 0;
  return zoomed.map((size) => {
    const x = rtl ? total - before - size.width : before;
    before += size.width;
    return { x, y: (tallest - size.height) / 2, ...size };
  });
}

const NOTHING: Size = { width: 0, height: 0 };

/**
 * Where the pages' own box starts in the scrolling content: the corner {@link pageRects} counts from.
 *
 * The pages are centred in the view while they are smaller than it, together with whatever follows them in the same
 * column — the long strip's end of the chapter, `end` — and from 0 once they are not. In that column every item is
 * centred across the widest, so pages narrower than the end move in by half the difference.
 *
 * @param content the pages' size, zoomed
 * @param end     what follows the pages in the strip; nothing in a row
 */
export function contentOrigin(view: Size, content: Size, end: Size = NOTHING): Point {
  const width = Math.max(content.width, end.width);
  return {
    x: centredOffset(view.width, width) + (width - content.width) / 2,
    y: centredOffset(view.height, content.height + end.height),
  };
}

/** A point on the view (from its corner) as a point in the content, given how far the view is scrolled and where the pages start. */
export function viewToContent(at: Point, scroll: Point, origin: Point): Point {
  return { x: scroll.x + at.x - origin.x, y: scroll.y + at.y - origin.y };
}

/** How far outside a box, in CSS pixels, a tap still counts as on it: a finger is not a pointer. */
export const TAP_SLOP = 8;

/**
 * The bubble under a point in the content, and which of the shown pages it is on (an index into `rects`), or null.
 *
 * A point inside several boxes takes the smallest, which is the one drawn on top in practice (a bubble inside a
 * panel-sized caption). A point inside none takes the nearest within `slop` CSS pixels.
 *
 * @param rects  where each shown page is, from {@link pageRects}
 * @param pages  each shown page's size in its own pixels and its bubbles, in the same order; undefined when unknown
 */
export function bubbleAt<B extends BubbleBox>(
  point: Point,
  rects: readonly Rect[],
  pages: readonly ({ width: number; height: number; bubbles: readonly B[] } | undefined)[],
  slop = TAP_SLOP,
): { page: number; bubble: B } | null {
  const k = rects.findIndex((rect) => point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height);
  const rect = rects[k];
  const page = pages[k];
  if (!rect || !page || page.width <= 0 || rect.width <= 0) return null;
  // CSS pixels to the page's own
  const scale = page.width / rect.width;
  const x = (point.x - rect.x) * scale;
  const y = (point.y - rect.y) * scale;
  const reach = slop * scale;
  let best: { bubble: B; distance: number; area: number } | null = null;
  for (const bubble of page.bubbles) {
    const dx = Math.max(bubble.x - x, 0, x - (bubble.x + bubble.w));
    const dy = Math.max(bubble.y - y, 0, y - (bubble.y + bubble.h));
    const distance = Math.hypot(dx, dy);
    if (distance > reach) continue;
    const area = bubble.w * bubble.h;
    if (!best || distance < best.distance || (distance === best.distance && area < best.area)) best = { bubble, distance, area };
  }
  return best ? { page: k, bubble: best.bubble } : null;
}

/** A box's place on its page as percentages, for drawing it over the image whatever size that is shown at. */
export function boxStyle(box: BubbleBox, page: Size): { left: string; top: string; width: string; height: string } {
  const percent = (value: number, of: number) => `${(100 * value) / Math.max(1, of)}%`;
  return { left: percent(box.x, page.width), top: percent(box.y, page.height), width: percent(box.w, page.width), height: percent(box.h, page.height) };
}
