/**
 * Where the lettering panel was dragged to, remembered in this browser for every page (one place, not one per page):
 * the editor remounts for each page, and a panel put out of the way on one is wanted out of the way on the next.
 * Storage can be missing or full, so a read falls back to following the selection and a write is best effort.
 */
import { PANEL_OUTER_HEIGHT, PANEL_WIDTH } from "./config";

/** The panel's top-left corner in the canvas area, in pixels. */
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
 * The pin kept fully inside a canvas area `width` × `height` (it clips), so the panel's bottom controls stay
 * reachable; the same pin back when it already fits, so a state update can tell nothing moved.
 */
export function clampPanelPin(pin: PanelPin, width: number, height: number): PanelPin {
  const left = Math.min(Math.max(0, pin.left), Math.max(0, width - PANEL_WIDTH));
  const top = Math.min(Math.max(0, pin.top), Math.max(0, height - PANEL_OUTER_HEIGHT));
  return left === pin.left && top === pin.top ? pin : { left, top };
}
