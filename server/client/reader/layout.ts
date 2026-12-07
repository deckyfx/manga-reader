/**
 * Where pages go on screen and how zooming moves them. Browser-safe and free of React, so it is tested directly.
 *
 * Pages are laid out in CSS pixels at the size the fit asks for, then multiplied by the zoom. Zooming changes their
 * real size rather than putting a transform on them, so a zoomed page scrolls like any other content (scroll bars,
 * the wheel, a finger's fling) and the browser picks a sharper image for it from `srcset`.
 */
import type { PageShape } from "./spreads";

/** How a page is sized in the reader. */
export type FitMode = "height" | "width" | "original";

/** Side by side (a page or a spread) or one under another (the long strip). */
export type Flow = "row" | "column";

export interface Size {
  width: number;
  height: number;
}

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 5;
/** How far a double tap zooms in. */
export const TAP_ZOOM = 2.5;

export const clampZoom = (zoom: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

/** Whether a page's size is known. A page is stored at 0 × 0 until its size has been read. */
export const hasSize = (page: PageShape): boolean => page.width > 0 && page.height > 0;

/** The shape given to a page whose image failed and no page of the chapter has a size: an ordinary portrait page. */
export const STAND_IN_SHAPE: Size = { width: 1000, height: 1414 };

/**
 * The shape to lay out a page whose image failed to load, so the pages below it can still be placed: that of the
 * nearest page with a size (pages of a chapter are mostly alike), else an ordinary portrait page.
 */
export function standInShape(shapes: readonly PageShape[], index: number): Size {
  for (let distance = 1; distance < shapes.length; distance++) {
    for (const at of [index - distance, index + distance]) {
      const shape = shapes[at];
      if (shape && hasSize(shape)) return { width: shape.width, height: shape.height };
    }
  }
  return STAND_IN_SHAPE;
}

/**
 * Whether the strip fetches a page now rather than as it comes near: the page being read and the next few, and every
 * page above the chosen one whose size isn't known — where the chosen page starts waits on those, and a lazy image
 * far from the view would never be fetched. Outside the strip, what is shown is fetched.
 */
export const loadsEagerly = (index: number, pageIndex: number, strip: boolean, sized: boolean): boolean =>
  !strip || (index >= pageIndex - 1 && index <= pageIndex + 3) || (!sized && index < pageIndex);

/**
 * Each page's size on screen, before zooming; null for a page whose size isn't known, which is drawn at the image's
 * own size once it has loaded rather than in a box made up for it.
 *
 * In a row the pages of a spread share one height when fitted, so they line up: fit height shows all of it in the
 * view, fit width fills the view's width (and may scroll down). Original size is each page's own pixels, the shorter
 * page of a spread centred against the taller. In a column each page is sized on its own: fit width fills the width,
 * fit height shows the whole page in the view, original is its own pixels.
 */
export function fitPages(pages: readonly PageShape[], fit: FitMode, view: Size, flow: Flow): (Size | null)[] {
  const own = (page: PageShape): Size => ({ width: page.width, height: page.height });
  if (fit === "original") return pages.map((page) => (hasSize(page) ? own(page) : null));
  if (flow === "column") {
    return pages.map((page) => {
      if (!hasSize(page)) return null;
      const scale = fit === "width" ? view.width / page.width : Math.min(view.width / page.width, view.height / page.height);
      return { width: page.width * scale, height: page.height * scale };
    });
  }
  // Width per unit of height, summed across the pages of the spread whose size is known
  const aspect = pages.filter(hasSize).reduce((sum, page) => sum + page.width / page.height, 0);
  if (aspect === 0) return pages.map(() => null);
  const height = fit === "width" ? view.width / aspect : Math.min(view.height, view.width / aspect);
  return pages.map((page) => (hasSize(page) ? { width: (page.width / page.height) * height, height } : null));
}

/** The box the pages take together; a page without a size takes none. */
export function contentSize(sizes: readonly (Size | null)[], flow: Flow): Size {
  const known = sizes.filter((size): size is Size => size !== null);
  if (flow === "row") {
    return { width: known.reduce((sum, size) => sum + size.width, 0), height: Math.max(0, ...known.map((size) => size.height)) };
  }
  return { width: Math.max(0, ...known.map((size) => size.width)), height: known.reduce((sum, size) => sum + size.height, 0) };
}

/** Content smaller than the view sits in its middle; this is how far in it starts along one axis. */
export const centredOffset = (view: number, content: number): number => Math.max(0, (view - content) / 2);

export interface Point {
  x: number;
  y: number;
}

/**
 * Where to scroll so that zooming from `from` to `to` keeps the point of the page under `focus` (relative to the
 * view's corner) under the finger — at `moved` when the fingers have also moved, so a pinch pans as it zooms.
 *
 * `content` is the unzoomed content's size; the zoomed content is that times the zoom, centred while it is smaller
 * than the view. The answer may be out of range: the browser clamps a scroll position by itself.
 */
export function scrollForZoom(scroll: Point, focus: Point, view: Size, content: Size, from: number, to: number, moved: Point = focus): Point {
  const axis = (scrolled: number, at: number, now: number, viewLength: number, contentLength: number): number => {
    const before = centredOffset(viewLength, contentLength * from);
    const after = centredOffset(viewLength, contentLength * to);
    // The focus in unzoomed content coordinates, then back out at the new zoom
    const inContent = (scrolled + at - before) / from;
    return inContent * to + after - now;
  };
  return {
    x: axis(scroll.x, focus.x, moved.x, view.width, content.width),
    y: axis(scroll.y, focus.y, moved.y, view.height, content.height),
  };
}

/**
 * The line in the strip that decides which page is being read: just below the top of the view. A page chosen from
 * outside is placed with its top there (`pageTop`), so the page placed is the page read back; the few pixels allow for
 * a scroll position the browser rounds.
 */
export const READING_LINE = 4;

/** Where a page of a column starts, from the top of the content. */
export const pageTop = (heights: readonly number[], index: number): number =>
  heights.slice(0, Math.max(0, index)).reduce((sum, height) => sum + height, 0);

/**
 * Which page of a column is being read at this scroll position: the one crossing the reading line, or the last page
 * once the strip is scrolled to its very end — which, the chapter's end being shown below it, can stop short of
 * bringing a short last page up to the line.
 */
export function pageAtScroll(heights: readonly number[], scroll: { top: number; view: number; content: number }, offset = 0): number {
  if (heights.length === 0) return 0;
  if (scroll.content > scroll.view + 1 && scroll.top + scroll.view >= scroll.content - 1) return heights.length - 1;
  const line = scroll.top + READING_LINE - offset;
  let top = 0;
  for (let i = 0; i < heights.length; i++) {
    top += heights[i]!;
    if (line < top) return i;
  }
  return heights.length - 1;
}

/** Whether a scroller has room to move further up (-1) or down (1). */
export const canScroll = (scroll: { top: number; view: number; content: number }, direction: 1 | -1): boolean =>
  direction < 0 ? scroll.top > 1 : scroll.top + scroll.view < scroll.content - 1;
