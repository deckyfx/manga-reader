/**
 * The rules that tell one gesture from another, apart from the events that carry them (useReaderGestures.ts), so
 * they are tested directly.
 */
import type { Point } from "./layout";

/** A tap moves less than this, in CSS pixels. */
export const TAP_SLOP = 10;
/** And lasts less than this. */
export const TAP_MS = 350;
/** Two taps this close in time and place are a double tap. */
export const DOUBLE_TAP_MS = 300;
export const DOUBLE_TAP_SLOP = 30;
/** A swipe goes at least this far, mostly sideways, within SWIPE_MS. */
export const SWIPE_DISTANCE = 50;
export const SWIPE_MS = 700;
/** A mouse that has moved this far with its button down is dragging the page. */
export const DRAG_START = TAP_SLOP / 2;

/** A tap that did nothing, kept to see whether the next one makes it a double tap. */
export interface WaitingTap {
  at: Point;
  time: number;
  /** In the middle third of the view, where a double tap zooms. */
  middle: boolean;
}

/**
 * Whether a tap completes a double tap. Both taps must be in the middle third, where a single tap does nothing: a
 * quick tap on a side after one in the middle is that side's own tap, and turns the page.
 */
export function completesDoubleTap(waiting: WaitingTap | null, at: Point, time: number, middle: boolean): boolean {
  if (!waiting || !waiting.middle || !middle) return false;
  return time - waiting.time < DOUBLE_TAP_MS && Math.hypot(at.x - waiting.at.x, at.y - waiting.at.y) < DOUBLE_TAP_SLOP;
}

/** What one finger's stroke was, from where it went and how long it took; null when it was neither. */
export function strokeKind(dx: number, dy: number, took: number, mouse: boolean): "swipe-left" | "swipe-right" | "tap" | null {
  if (!mouse && Math.abs(dx) >= SWIPE_DISTANCE && Math.abs(dx) > 1.5 * Math.abs(dy) && took < SWIPE_MS) {
    return dx > 0 ? "swipe-right" : "swipe-left";
  }
  return Math.hypot(dx, dy) <= TAP_SLOP && took <= TAP_MS ? "tap" : null;
}
