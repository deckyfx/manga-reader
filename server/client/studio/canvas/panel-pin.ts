/**
 * Where the block window was dragged to, remembered in this browser for every page (one place, not one per page):
 * the editor remounts for each page, and a window put out of the way on one is wanted out of the way on the next.
 * Left unmoved, it is placed beside the bubble it edits (`windowSpot`).
 * Storage can be missing or full, so a read falls back to following the selection and a write is best effort.
 */
import { PANEL_OUTER_HEIGHT, PANEL_WIDTH } from "./config";

/** The window's top-left corner in the canvas area, in pixels. */
export interface PanelPin {
  left: number;
  top: number;
}

export const PANEL_PIN_KEY = "studio-lettering-panel-pin";

/** The place the panel was last dragged to, or null when it follows the selection (or what was kept isn't a place). */
export function readPanelPin(): PanelPin | null {
  let raw: unknown;
  try {
    raw = JSON.parse(localStorage.getItem(PANEL_PIN_KEY) ?? "null");
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const { left, top } = raw as Record<string, unknown>;
  if (typeof left !== "number" || typeof top !== "number" || !Number.isFinite(left) || !Number.isFinite(top)) return null;
  return { left: Math.max(0, left), top: Math.max(0, top) };
}

/** Keeps the place the panel was dragged to; null (Follow) forgets it. */
export function savePanelPin(pin: PanelPin | null): void {
  try {
    if (pin === null) localStorage.removeItem(PANEL_PIN_KEY);
    else localStorage.setItem(PANEL_PIN_KEY, JSON.stringify({ left: pin.left, top: pin.top }));
  } catch {
    // Not remembered; the panel stays where it was put for this page
  }
}

/**
 * The pin kept inside a canvas area `width` × `height` (it clips): the whole width, and enough of the height that the
 * window's grab bar and first controls stay reachable (it is never taller than the room below its top). The same pin
 * back when it already fits, so a state update can tell nothing moved.
 */
export function clampPanelPin(pin: PanelPin, width: number, height: number): PanelPin {
  const left = Math.min(Math.max(0, pin.left), Math.max(0, width - PANEL_WIDTH));
  const top = Math.min(Math.max(0, pin.top), Math.max(0, height - PANEL_OUTER_HEIGHT));
  return left === pin.left && top === pin.top ? pin : { left, top };
}

/**
 * Where the window sits in an area that places it with no bubble to put it beside (the Compare view): the place it was
 * dragged to, kept inside this area (a place kept from a wider canvas would be off its edge, Follow with it), or else
 * the area's top right. What is kept stays as it was, as on the canvas: the next wider area gets it back.
 */
export function areaSpot(pin: PanelPin | null, area: { width: number; height: number }): PanelPin {
  if (pin) return clampPanelPin(pin, area.width, area.height);
  return { left: Math.max(8, area.width - PANEL_WIDTH - 8), top: 8 };
}

/** A bubble's bounds on screen, in the canvas area's pixels. */
export interface ScreenBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Where the block window goes beside a bubble: on the side with more room (right when they are equal), `gap` pixels
 * from it, level with its middle, and kept inside the canvas area. A bubble with no room on either side is covered
 * rather than the window pushed out of reach.
 */
export function windowSpot(bubble: ScreenBounds, area: { width: number; height: number }, size: { width: number; height: number }, gap = 12): PanelPin {
  const margin = 8;
  const right = area.width - bubble.right >= bubble.left;
  const left = right ? bubble.right + gap : bubble.left - gap - size.width;
  const top = (bubble.top + bubble.bottom) / 2 - size.height / 2;
  const within = (value: number, room: number) => Math.round(Math.min(Math.max(margin, value), Math.max(margin, room - margin)));
  return { left: within(left, area.width - size.width), top: within(top, area.height - size.height) };
}
