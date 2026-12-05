/**
 * What the Studio's canvas is set to (client/stores/canvas.ts), where two settings depend on each other: hidden region
 * boxes and the tools that draw regions.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readShowBoxes, readWheelMode, SHOW_BOXES_KEY, WHEEL_MODE_KEY, WHEEL_MODES } from "../client/studio/canvas/config";
import { useCanvasStore } from "../client/stores/canvas";

const kept = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const use = (storage: Pick<Storage, "getItem" | "setItem">) =>
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });

beforeEach(() => {
  kept.clear();
  use({ getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, value) });
  useCanvasStore.getState().setShowBoxes(true);
  useCanvasStore.getState().open({});
});
afterAll(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

describe("hiding the region boxes", () => {
  test("is remembered for the next visit, and shown is where it starts", () => {
    kept.clear();
    expect(readShowBoxes()).toBe(true);
    useCanvasStore.getState().setShowBoxes((shown) => !shown);
    expect(kept.get(SHOW_BOXES_KEY)).toBe("0");
    expect(readShowBoxes()).toBe(false);
    useCanvasStore.getState().setShowBoxes(true);
    expect(readShowBoxes()).toBe(true);
  });

  test("puts a drawing tool down, and leaves the brush, which doesn't touch regions", () => {
    for (const tool of ["rect", "ellipse", "polygon"] as const) {
      useCanvasStore.getState().setShowBoxes(true);
      useCanvasStore.getState().setTool(tool);
      useCanvasStore.getState().setShowBoxes(false);
      expect(useCanvasStore.getState().tool).toBe("select");
    }
    useCanvasStore.getState().setTool("brush");
    expect(useCanvasStore.getState()).toMatchObject({ tool: "brush", showBoxes: false });
  });

  test("is undone by choosing a tool that draws regions", () => {
    useCanvasStore.getState().setShowBoxes(false);
    useCanvasStore.getState().setTool("rect");
    expect(useCanvasStore.getState()).toMatchObject({ tool: "rect", showBoxes: true });
    expect(readShowBoxes()).toBe(true);
  });

  test("lasts over opening another page, whose remembered drawing tool then waits", () => {
    useCanvasStore.getState().setShowBoxes(false);
    useCanvasStore.getState().open({ tool: "polygon" });
    expect(useCanvasStore.getState()).toMatchObject({ tool: "select", showBoxes: false });
    useCanvasStore.getState().setShowBoxes(true);
    useCanvasStore.getState().open({ tool: "polygon" });
    expect(useCanvasStore.getState().tool).toBe("polygon");
  });

  test("works without storage, for as long as the visit lasts", () => {
    const refuse = (): never => { throw new Error("private mode"); };
    use({ getItem: refuse, setItem: refuse });
    expect(readShowBoxes()).toBe(true);
    expect(readWheelMode()).toBe("vertical");
    useCanvasStore.getState().setShowBoxes(false);
    expect(useCanvasStore.getState().showBoxes).toBe(false);
  });
});

test("every wheel mode is remembered, and one from another build falls back to scrolling", () => {
  for (const mode of WHEEL_MODES) {
    useCanvasStore.getState().setWheelMode(mode);
    expect(readWheelMode()).toBe(mode);
    // The page a turn opens starts from the same habit
    useCanvasStore.getState().open({});
    expect(useCanvasStore.getState().wheelMode).toBe(mode);
  }
  kept.set(WHEEL_MODE_KEY, "sideways");
  expect(readWheelMode()).toBe("vertical");
});
