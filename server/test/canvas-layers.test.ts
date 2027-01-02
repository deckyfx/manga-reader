/**
 * Which of a page's region boxes the Studio's canvas draws and lets somebody grab (client/studio/canvas/layer-sync.ts).
 * The canvas is stood in for by the few calls the sync makes of it; the regions are the real Fabric objects.
 */
import { describe, expect, test } from "bun:test";
import type { Canvas, FabricObject } from "fabric";
import type { StudioBlock } from "../client/api";
import { boxesStatus, hiddenBoxCount, hiddenBoxesLabel, syncLettering, syncRegions, type Entry } from "../client/studio/canvas/layer-sync";

const block = (id: number, kind: "text" | "sfx"): StudioBlock =>
  ({ id, kind, x: id * 10, y: 0, w: 8, h: 8, include: true, shape: null }) as Partial<StudioBlock> as StudioBlock;

function page(): { canvas: Canvas; entries: Map<number, Entry>; blocks: StudioBlock[] } {
  let active: FabricObject | undefined;
  const canvas: Partial<Canvas> = {
    add: () => 0,
    remove: () => [],
    getActiveObject: () => active,
    setActiveObject: (obj: FabricObject) => { active = obj; return true; },
    discardActiveObject: (() => { active = undefined; return true; }) as Canvas["discardActiveObject"],
    requestRenderAll: () => {},
    bringObjectToFront: () => true,
    sendObjectToBack: () => true,
  };
  return { canvas: canvas as Canvas, entries: new Map(), blocks: [block(1, "text"), block(2, "sfx"), block(3, "text")] };
}

const grabbable = (entries: Map<number, Entry>): number[] =>
  [...entries].filter(([, { obj }]) => obj.visible && obj.selectable && obj.evented).map(([id]) => id);
const drawn = (entries: Map<number, Entry>): number[] => [...entries].filter(([, { obj }]) => obj.visible).map(([id]) => id);

describe("region boxes", () => {
  const view = { mode: "regions", disabled: false, selectedId: null, showBoxes: true } as const;

  test("shown, every one is drawn and can be picked; hidden, none is either", () => {
    const { canvas, entries, blocks } = page();
    syncRegions(canvas, entries, blocks, view, new Map());
    expect(grabbable(entries)).toEqual([1, 2, 3]);
    syncRegions(canvas, entries, blocks, { ...view, showBoxes: false }, new Map());
    expect(drawn(entries)).toEqual([]);
    expect([...entries.values()].some(({ obj }) => obj.selectable || obj.evented)).toBe(false);
    syncRegions(canvas, entries, blocks, view, new Map());
    expect(grabbable(entries)).toEqual([1, 2, 3]);
  });

  test("hidden, the region chosen in the list still shows its own, and is the active one", () => {
    const { canvas, entries, blocks } = page();
    syncRegions(canvas, entries, blocks, { ...view, showBoxes: false, selectedId: 2 }, new Map());
    expect(grabbable(entries)).toEqual([2]);
    expect(canvas.getActiveObject()).toBe(entries.get(2)!.obj);
  });

  test("the count of hidden boxes leaves out the one chosen in the list, which shows", () => {
    const { blocks } = page();
    expect(hiddenBoxCount(blocks, null)).toBe(3);
    expect(hiddenBoxCount(blocks, 2)).toBe(2);
    expect(hiddenBoxCount([blocks[0]!], 1)).toBe(0);
    expect([3, 1, 0].map(hiddenBoxesLabel)).toEqual(["3 boxes hidden", "1 box hidden", "No boxes hidden"]);
    expect(boxesStatus(true, 3)).toBe("Region boxes shown");
    expect(boxesStatus(false, 0)).toBe("No boxes hidden");
  });

  test("a region that arrives while they are hidden is hidden too", () => {
    const { canvas, entries, blocks } = page();
    syncRegions(canvas, entries, blocks, { ...view, showBoxes: false }, new Map());
    syncRegions(canvas, entries, [...blocks, block(4, "text")], { ...view, showBoxes: false }, new Map());
    expect(drawn(entries)).toEqual([]);
  });
});

describe("lettering", () => {
  const view = { mode: "lettering", disabled: false, selectedId: null, showBoxes: true, showTextLayer: true } as const;
  const items: Parameters<typeof syncLettering>[2] = [1, 2].map((id) => {
    const box = { x: id * 100, y: 0, w: 80, h: 40 };
    return { id, kind: "text", box, baseBox: box, hasExplicitBox: false, rotation: 0, placed: true, fits: true, emphasis: null, paths: null, fontSize: null };
  });
  type Objects = Parameters<typeof syncLettering>[1];
  const movable = (objects: Objects): number[] => [...objects].filter(([, obj]) => obj.selectable && obj.evented).map(([id]) => id);

  test("stays to be read while the boxes are hidden, but can't be picked or moved by its unseen frame", () => {
    const { canvas } = page();
    const objects: Objects = new Map();
    syncLettering(canvas, objects, items, view);
    expect(movable(objects)).toEqual([1, 2]);
    syncLettering(canvas, objects, items, { ...view, showBoxes: false });
    expect(movable(objects)).toEqual([]);
    expect([...objects.values()].every((obj) => obj.visible && !obj.showFrame)).toBe(true);
  });

  test("hidden, the one chosen in the list shows its frame and can be moved", () => {
    const { canvas } = page();
    const objects: Objects = new Map();
    syncLettering(canvas, objects, items, { ...view, showBoxes: false, selectedId: 2 });
    expect(movable(objects)).toEqual([2]);
    expect(objects.get(2)!.showFrame).toBe(true);
    expect(canvas.getActiveObject()).toBe(objects.get(2)!);
  });
});
