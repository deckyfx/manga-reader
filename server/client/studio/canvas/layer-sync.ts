/**
 * Keeping the page canvas's Fabric objects in step with the page: one region object per block, one floating lettering
 * object per lettered block, and which of them is active. Plain functions over the canvas, called from PageCanvas's
 * effects; split out of PageCanvas.tsx.
 */
import type { Canvas, FabricObject } from "fabric";
import type { BlockGeometry, StudioBlock } from "../../api";
import type { LetteringItem } from "../text/typesetter";
import { LETTERING_COLOR, PICK_COLOR, type EditMode } from "./config";
import { blockGeometry, blockKind, regionKey, regionObject, REGION_COLORS } from "./geometry";
import { LetteringObject, letteringIdOf } from "./lettering-object";
import { mergeAreas, type Area } from "./mask-layers";

/** A block's region on the canvas, and the geometry key it was drawn from (to redraw only what changed). */
export interface Entry {
  obj: FabricObject;
  key: string;
  geometry: BlockGeometry;
}

interface ViewState {
  mode: EditMode;
  disabled: boolean;
  selectedId: number | null;
  /** Hidden boxes are neither drawn nor there to be picked, except the selected block's: somebody chose that one. */
  showBoxes: boolean;
}

/** How many of these blocks' boxes are out of sight while the boxes are hidden: all but the one chosen in the list. */
export const hiddenBoxCount = (blocks: readonly { id: number }[], selectedId: number | null): number =>
  blocks.filter((block) => block.id !== selectedId).length;

/** What the hide-boxes button says while they are hidden, and is called. Zero is said too: it is a change to hear. */
export const hiddenBoxesLabel = (hidden: number): string =>
  `${hidden === 0 ? "No" : hidden} ${hidden === 1 ? "box" : "boxes"} hidden`;

/** What a screen reader hears when the boxes are shown, hidden, or one is chosen while they are hidden. */
export const boxesStatus = (showBoxes: boolean, hidden: number): string =>
  showBoxes ? "Region boxes shown" : hiddenBoxesLabel(hidden);

/** Lettering layer: one floating object per lettered block, interactive in Lettering mode. */
export function syncLettering(
  canvas: Canvas,
  objects: Map<number, LetteringObject>,
  lettering: LetteringItem[],
  { mode, disabled, showTextLayer, selectedId, showBoxes }: ViewState & { showTextLayer: boolean },
): void {
  const seen = new Set<number>();
  for (const item of lettering) {
    seen.add(item.id);
    // Its frame is larger than the words in it, and unseen while the boxes are hidden: a drag meant to pan would move it
    const framed = mode === "lettering" && (showBoxes || item.id === selectedId);
    const interactive = framed && !disabled;
    let obj = objects.get(item.id);
    if (!obj) {
      obj = new LetteringObject(item.id, {
        originX: "center",
        originY: "center",
        objectCaching: false,
        lockScalingFlip: true,
        transparentCorners: false,
        cornerColor: LETTERING_COLOR,
        cornerSize: 9,
        borderColor: LETTERING_COLOR,
        borderDashArray: [6, 4],
      });
      objects.set(item.id, obj);
      canvas.add(obj);
    }
    obj.set({
      left: item.box.x + item.box.w / 2,
      top: item.box.y + item.box.h / 2,
      width: item.box.w,
      height: item.box.h,
      scaleX: 1,
      scaleY: 1,
      angle: item.rotation,
      selectable: interactive,
      evented: interactive,
      hoverCursor: interactive ? "move" : "default",
      visible: showTextLayer,
      // Not placed yet: previewed in the region box until the server finds the bubble area
      opacity: item.placed ? 1 : 0.6,
    });
    obj.showFrame = framed;
    obj.overflow = !item.fits;
    obj.setPaths(item.paths);
    obj.setCoords();
    // Lettering sits above the regions while it's being edited, below them otherwise
    if (mode === "lettering") canvas.bringObjectToFront(obj);
    else canvas.sendObjectToBack(obj);
  }
  for (const [id, obj] of objects) {
    if (seen.has(id)) continue;
    if (canvas.getActiveObject() === obj) canvas.discardActiveObject();
    canvas.remove(obj);
    objects.delete(id);
  }

  const active = canvas.getActiveObject();
  if (mode === "lettering") {
    const target = selectedId !== null ? objects.get(selectedId) : undefined;
    if (target && active !== target && !disabled) canvas.setActiveObject(target);
    else if (!target && active) canvas.discardActiveObject();
  } else if (letteringIdOf(active) !== undefined) {
    canvas.discardActiveObject();
  }
  canvas.requestRenderAll();
}

/** Regions: redraw only blocks whose geometry changed; keep the selection in sync with the panel. */
export function syncRegions(
  canvas: Canvas,
  entries: Map<number, Entry>,
  blocks: StudioBlock[],
  { mode, disabled, selectedId, showBoxes }: ViewState,
  letteringObjects: Map<number, LetteringObject>,
  /** Blocks chosen together: drawn in the pick colour, and shown while the boxes are hidden, like the selected one. */
  picked: readonly number[] = [],
): void {
  const seen = new Set<number>();
  for (const block of blocks) {
    seen.add(block.id);
    const geometry = blockGeometry(block);
    const key = regionKey(geometry, blockKind(block), block.include);
    const existing = entries.get(block.id);
    if (existing && existing.key === key) continue;
    if (existing) canvas.remove(existing.obj);
    const obj = regionObject(block);
    canvas.add(obj);
    entries.set(block.id, { obj, key, geometry });
  }
  for (const [id, entry] of entries) {
    if (seen.has(id)) continue;
    canvas.remove(entry.obj);
    entries.delete(id);
  }
  const regionsInteractive = !disabled && mode === "regions";
  const chosen = new Set(picked);
  const kinds = new Map(blocks.map((block) => [block.id, blockKind(block)]));
  for (const [id, { obj }] of entries) {
    const isPicked = chosen.has(id);
    const visible = showBoxes || id === selectedId || isPicked;
    obj.set({
      visible,
      selectable: visible && regionsInteractive,
      evented: visible && regionsInteractive,
      opacity: mode === "lettering" && !isPicked ? 0.35 : 1,
      stroke: isPicked ? PICK_COLOR : REGION_COLORS[kinds.get(id) ?? "text"].stroke,
      strokeWidth: isPicked ? 3 : 2,
    });
  }

  if (mode === "regions") {
    const target = selectedId !== null ? entries.get(selectedId)?.obj : undefined;
    const active = canvas.getActiveObject();
    if (target && active !== target) canvas.setActiveObject(target);
    else if (!target && active) canvas.discardActiveObject();
  }
  // A region added or redrawn above the lettering must not cover it while the lettering is being edited
  if (mode === "lettering") for (const obj of letteringObjects.values()) canvas.bringObjectToFront(obj);
  canvas.requestRenderAll();
}

/** What Re-clean would clean: the painted spots when there are any, otherwise the selected region's box. */
export function recleanPlan(paintedAreas: Area[], blocks: StudioBlock[], selectedId: number | null): { targets: Area[]; title: string } {
  const selectedBlock = selectedId !== null ? blocks.find((b) => b.id === selectedId) : undefined;
  const targets: Area[] = paintedAreas.length > 0
    ? mergeAreas(paintedAreas)
    : selectedBlock ? [{ x: selectedBlock.x, y: selectedBlock.y, w: selectedBlock.w, h: selectedBlock.h }] : [];
  const title = paintedAreas.length > 0
    ? "Clean the painted spots again on the cleaned page"
    : selectedBlock ? "Clean the selected region again on the cleaned page"
    : "Paint missed text with the brush, or select a region, to clean just that area again";
  return { targets, title };
}
