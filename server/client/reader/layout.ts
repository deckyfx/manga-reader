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

/**
 * Each page's size on screen, before zooming.
 *
 * In a row the pages share one height, so a spread lines up: fit height shows all of it in the view, fit width fills
 * the view's width (and may scroll down), original shows the pages at their own pixels. In a column each page is
 * sized on its own: fit width fills the width, fit height shows the whole page in the view.
 */
export function fitPages(pages: readonly PageShape[], fit: FitMode, view: Size, flow: Flow): Size[] {
  const usable = pages.map((page) => ({ width: Math.max(1, page.width), height: Math.max(1, page.height) }));
  if (flow === "column") {
    return usable.map((page) => {
      const scale = fit === "original" ? 1
        : fit === "width" ? view.width / page.width
        : Math.min(view.width / page.width, view.height / page.height);
      return { width: page.width * scale, height: page.height * scale };
    });
  }
  // Width per unit of height, summed across the spread
  const aspect = usable.reduce((sum, page) => sum + page.width / page.height, 0);
  const height = fit === "original" ? Math.max(...usable.map((page) => page.height))
    : fit === "width" ? view.width / aspect
    : Math.min(view.height, view.width / aspect);
  return usable.map((page) => ({ width: (page.width / page.height) * height, height }));
}

/** The box the pages take together. */
export function contentSize(sizes: readonly Size[], flow: Flow): Size {
  if (flow === "row") {
    return { width: sizes.reduce((sum, size) => sum + size.width, 0), height: Math.max(0, ...sizes.map((size) => size.height)) };
  }
  return { width: Math.max(0, ...sizes.map((size) => size.width)), height: sizes.reduce((sum, size) => sum + size.height, 0) };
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
 * Which page of a column is being read at this scroll position: the one crossing a line a third of the way down the
 * view, so a page counts as reached once it fills most of the screen.
 */
export function pageAtScroll(heights: readonly number[], scrollTop: number, viewHeight: number, offset = 0): number {
  const line = scrollTop + viewHeight / 3 - offset;
  let top = 0;
  for (let i = 0; i < heights.length; i++) {
    top += heights[i]!;
    if (line < top) return i;
  }
  return Math.max(0, heights.length - 1);
}

/** Where a page of a column starts, from the top of the content. */
export const pageTop = (heights: readonly number[], index: number): number =>
  heights.slice(0, Math.max(0, index)).reduce((sum, height) => sum + height, 0);
