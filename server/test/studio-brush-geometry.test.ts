/**
 * The Studio's brush geometry (client/studio/canvas/brush.ts): how far a stroke reaches, and where the clone brush
 * copies from; and that the retouch brush a page was left with is remembered for the next (client/studio/toolset.ts).
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { CloneAim, retouchUnready, strokeBounds } from "../client/studio/canvas/brush";
import { readToolset, saveToolset } from "../client/studio/toolset";
import { useCanvasStore } from "../client/stores/canvas";

const page = { width: 100, height: 80 };

describe("a stroke's bounds", () => {
  test("reach the brush's radius and a little more round the points it went through", () => {
    // Radius 5, plus 2 for anti-aliasing
    expect(strokeBounds({ x: 20, y: 30 }, { x: 40, y: 35 }, 10, page)).toEqual({ x: 13, y: 23, w: 34, h: 19 });
  });

  test("are clipped to the page, and never empty, even for a stroke off it", () => {
    expect(strokeBounds({ x: -5, y: 75 }, { x: 3, y: 90 }, 10, page)).toEqual({ x: 0, y: 68, w: 10, h: 12 });
    expect(strokeBounds({ x: 150, y: 150 }, { x: 160, y: 160 }, 4, page)).toEqual({ x: 99, y: 79, w: 1, h: 1 });
  });

  test("cover a fractional point's whole pixels", () => {
    const area = strokeBounds({ x: 10.6, y: 10.4 }, { x: 10.6, y: 10.4 }, 3, page);
    expect(area).toEqual({ x: 6, y: 6, w: 9, h: 9 });
  });
});

describe("the clone brush's source", () => {
  test("is nothing until picked, so the brush has nothing to copy", () => {
    const aim = new CloneAim();
    expect([aim.ready, aim.start({ x: 10, y: 10 }), aim.marker({ x: 10, y: 10 })]).toEqual([false, null, null]);
  });

  test("keeps the distance the first stroke after picking it set, for every stroke after", () => {
    const aim = new CloneAim();
    aim.pick({ x: 50, y: 20 });
    // Before a stroke the marker sits on the picked point, wherever the brush is
    expect(aim.marker({ x: 0, y: 0 })).toEqual({ x: 50, y: 20 });
    expect(aim.start({ x: 30, y: 60 })).toEqual({ x: 20, y: -40 });
    expect(aim.marker({ x: 35, y: 60 })).toEqual({ x: 55, y: 20 });
    // A second stroke elsewhere copies from the same distance: one continuous piece of the page
    expect(aim.start({ x: 70, y: 70 })).toEqual({ x: 20, y: -40 });
  });

  test("picking again starts over from the new point", () => {
    const aim = new CloneAim();
    aim.pick({ x: 50, y: 20 });
    aim.start({ x: 30, y: 60 });
    aim.pick({ x: 10, y: 10 });
    expect(aim.marker({ x: 99, y: 99 })).toEqual({ x: 10, y: 10 });
    expect(aim.start({ x: 15, y: 10 })).toEqual({ x: -5, y: 0 });
  });

  test("hands out copies: changing what it returned doesn't move it", () => {
    const aim = new CloneAim();
    aim.pick({ x: 1, y: 1 });
    const offset = aim.start({ x: 0, y: 0 })!;
    offset.x = 99;
    expect(aim.start({ x: 0, y: 0 })).toEqual({ x: 1, y: 1 });
  });
});

describe("when a retouch brush may paint", () => {
  const ready = { cleaned: true, original: true, removing: false } as const;

  test("every brush needs the cleaned page shown, and says why when it isn't", () => {
    for (const brush of ["remove", "clone", "restore"] as const) {
      expect(retouchUnready(brush, ready)).toBeNull();
      expect(retouchUnready(brush, { ...ready, cleaned: "Loading the cleaned page…" })).toBe("Loading the cleaned page…");
    }
  });

  test("none starts while a removed spot is being cleaned: its result changes what is copied, and its cleanup would take the new spot", () => {
    for (const brush of ["remove", "clone", "restore"] as const) {
      expect(retouchUnready(brush, { ...ready, removing: true })).toBe("Wait for the spot being cleaned");
    }
  });

  test("restore waits for the original, and can't paint a page that has none", () => {
    expect(retouchUnready("restore", { ...ready, original: undefined })).toBe("Loading the original…");
    expect(retouchUnready("restore", { ...ready, original: false })).toBe("This page has no original to restore from");
    expect(retouchUnready("clone", { ...ready, original: undefined })).toBeNull();
  });
});

describe("the retouch brush in the toolset", () => {
  const kept = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  beforeEach(() => {
    kept.clear();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) },
    });
  });
  afterAll(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  test("is remembered with the tool, and a page opens with it", () => {
    saveToolset("w1", { tool: "retouch", retouchBrush: "clone" });
    const toolset = readToolset("w1");
    expect(toolset).toMatchObject({ tool: "retouch", retouchBrush: "clone" });
    useCanvasStore.getState().open(toolset);
    expect([useCanvasStore.getState().tool, useCanvasStore.getState().retouchBrush]).toEqual(["retouch", "clone"]);
  });

  test("a brush this build doesn't know is dropped, and the page opens on Remove", () => {
    kept.set("studio-toolset:w1", JSON.stringify({ tool: "retouch", retouchBrush: "pencil" }));
    const toolset = readToolset("w1");
    expect(toolset.retouchBrush).toBeUndefined();
    useCanvasStore.getState().open(toolset);
    expect(useCanvasStore.getState().retouchBrush).toBe("remove");
  });
});
