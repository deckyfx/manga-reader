/**
 * The page canvas's settings and vocabulary: tools and modes, zoom and brush limits, the hints each tool shows, and the
 * actions the toolbar and keyboard ask of the canvas. Split out of PageCanvas.tsx so the component holds behaviour.
 */
import type { RetouchBrush } from "../../api";
import type { RegionKind } from "./geometry";

/** `brush` paints the text mask; `retouch` paints the page itself (remove, clone, restore). */
export type Tool = "select" | "rect" | "ellipse" | "polygon" | "brush" | "retouch";

/** Regions: detection areas and the mask. Lettering: the translated text floating on the page. */
export type EditMode = "regions" | "lettering";

/** What the mouse wheel does without modifiers; Ctrl/Cmd + wheel always zooms, Shift scrolls (or switches direction). */
export const WHEEL_MODES = ["zoom", "vertical", "horizontal", "pages"] as const;
export type WheelMode = (typeof WHEEL_MODES)[number];

/** The tools that draw a new region: they need to see the ones already there. */
export const drawsRegions = (tool: Tool): boolean => tool === "rect" || tool === "ellipse" || tool === "polygon";

/** The tools that paint strokes with a round brush: they paint over regions rather than picking them. */
export const paints = (tool: Tool): boolean => tool === "brush" || tool === "retouch";

export const SHOW_BOXES_KEY = "studio-canvas-show-boxes";

/** Whether the region boxes were left showing; they do unless somebody hid them. */
export function readShowBoxes(): boolean {
  try {
    return localStorage.getItem(SHOW_BOXES_KEY) !== "0";
  } catch {
    return true;
  }
}

export const WHEEL_MODE_KEY = "studio-canvas-wheel-mode";

/** Saved wheel mode; storage can be unavailable (private mode), so fall back to scrolling up/down. */
export function readWheelMode(): WheelMode {
  try {
    const saved = localStorage.getItem(WHEEL_MODE_KEY);
    return WHEEL_MODES.find((mode) => mode === saved) ?? "vertical";
  } catch {
    return "vertical";
  }
}

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;
/** One zoom-button or +/- step: 20% in, or back by the same factor. */
export const ZOOM_STEP = 1.2;
/** Zoom speed per wheel pixel: one ordinary wheel notch (~100px) zooms exactly 10%, about 7 notches to double. */
export const WHEEL_ZOOM_RATE = Math.log(1.1) / 100;
/** Largest wheel delta (pixels) honoured per event, so fast flicks and hi-res wheels don't jump several levels. */
export const WHEEL_MAX_DELTA = 300;
/** Drawn regions smaller than this (page pixels) are treated as accidental clicks. */
export const MIN_REGION = 5;
/** Brush diameter range and default, in page pixels (the mask brush and the retouch brushes share it). */
export const MIN_BRUSH = 2;
export const MAX_BRUSH = 200;
export const DEFAULT_BRUSH = 24;

export const TOOL_HINTS: Record<Tool, string> = {
  select: "Click a region to select, double-click or Enter to edit it, drag to move, handles to resize, Delete to remove, Tab / Shift+Tab the next / previous; drag empty space to pan; Shift- or Ctrl-click adds a region to change several, Shift-drag chooses an area",
  rect: "Drag on empty space to draw a rectangle",
  ellipse: "Drag on empty space to draw an ellipse",
  polygon: "Click to add points; Enter, double-click or the first point to finish; Esc to cancel",
  brush: "Add paints text the detector missed, Erase paints art it caught; X swaps, [ ] resize; then Re-clean",
  retouch: "Remove (J), Clone (S) or Restore (Y) over the cleaned page; [ ] resize",
};

/** Why the retouch brushes can't paint over the background shown. */
export const NOT_CLEANED = "The brushes paint over the cleaned page: clean the page first, or show Cleaned text";

/** The retouch tool's hint for each brush, in place of the tool's own. */
export const RETOUCH_HINTS: Record<RetouchBrush, string> = {
  remove: "Paint over a leftover: only the painted spot is cleaned again when you let go; [ ] resize",
  clone: "Alt+click picks where to copy from, then paint: the copy follows at the same distance; [ ] resize",
  restore: "Paint the original page back over a spot; [ ] resize",
};

/** Instead of the select tool's hint, or Lettering mode's, while the boxes are hidden: nothing on the page can be picked. */
export const HIDDEN_BOXES_HINT = "Region boxes are hidden: H shows them again, choosing one in the list shows its own; drag to pan";

export const LETTERING_HINT = "Drag lettering to move it, handles to resize, the top knob to rotate; double-click or Enter opens the block window; Tab / Shift+Tab the next / previous; Shift- or Ctrl-click or Shift-drag to change several";

/**
 * The block window's width, and the least of its height kept inside the canvas area when it is dragged: it grows with
 * what its tab holds, up to 80% of the window's height, and scrolls past that.
 */
export const PANEL_WIDTH = 440;
export const PANEL_OUTER_HEIGHT = 240;
/** How tall the block window is taken to be when it is placed beside a bubble, before it has been measured. */
export const PANEL_PLACING_HEIGHT = 460;

/** Regions chosen together (amber, distinct from text, sfx and lettering); the side list's cards use the same. */
export const PICK_COLOR = "#fcd34d";

/** Lettering selection colour (violet, distinct from text/sfx regions). */
export const LETTERING_COLOR = "#a78bfa";

/** What each region colour means, shown on the kind buttons. */
export const KIND_HINTS: Record<RegionKind, string> = {
  text: "Text (blue): speech bubbles and captions. Read with OCR, translated, removed by Clean text, lettered with the translation",
  sfx: "Sound effect (orange): drawn sound effects. Not read or translated; removed by Clean SFX when ticked; lettered only if you type new lettering",
};

export const WHEEL_HINTS: Record<WheelMode, string> = {
  zoom: "Wheel zooms, Shift+wheel scrolls",
  vertical: "Wheel scrolls up/down, Shift sideways",
  horizontal: "Wheel scrolls sideways, Shift up/down",
  pages: "Wheel turns pages, Shift+wheel scrolls",
};

/** Actions the keyboard handler and toolbar call into the canvas closure. */
export interface CanvasActions {
  /** Finishes the polygon being drawn; false when none is. */
  finishPolygon: () => boolean;
  cancelDrawing: () => void;
  deleteSelected: () => void;
  fit: () => void;
  /** First view of the page at a remembered zoom. */
  openAt: (scale: number) => void;
  zoomBy: (factor: number) => void;
  /** Sets an exact zoom (1 = 100%), keeping the middle of the view where it is. */
  zoomTo: (value: number) => void;
}

export const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
