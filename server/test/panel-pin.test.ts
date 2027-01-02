/** Where the lettering panel was dragged to, kept in this browser for every page (client/studio/canvas/panel-pin.ts). */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { areaSpot, clampPanelPin, PANEL_PIN_KEY, readPanelPin, savePanelPin } from "../client/studio/canvas/panel-pin";
import { PANEL_OUTER_HEIGHT, PANEL_WIDTH } from "../client/studio/canvas/config";

/** A Storage that is a Map, so the code under test runs as in a browser. */
class MemoryStorage implements Storage {
  readonly kept = new Map<string, string>();
  get length() { return this.kept.size; }
  clear() { this.kept.clear(); }
  getItem(key: string) { return this.kept.get(key) ?? null; }
  key(index: number) { return [...this.kept.keys()][index] ?? null; }
  removeItem(key: string) { this.kept.delete(key); }
  setItem(key: string, value: string) { this.kept.set(key, value); }
}

const storage = new MemoryStorage();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const useStorage = (value: unknown) => Object.defineProperty(globalThis, "localStorage", { configurable: true, value });
beforeEach(() => {
  storage.clear();
  useStorage(storage);
});
afterAll(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

describe("the kept place", () => {
  test("nothing kept: the panel follows the selection", () => {
    expect(readPanelPin()).toBeNull();
  });

  test("where it was dragged comes back, on any page (one key, not one per page)", () => {
    savePanelPin({ left: 120, top: 40 });
    expect(readPanelPin()).toEqual({ left: 120, top: 40 });
    expect([...storage.kept.keys()]).toEqual([PANEL_PIN_KEY]);
  });

  test("Follow forgets it", () => {
    savePanelPin({ left: 120, top: 40 });
    savePanelPin(null);
    expect(readPanelPin()).toBeNull();
    expect(storage.kept.size).toBe(0);
  });

  test("what isn't a place is ignored rather than trusted", () => {
    for (const saved of ["{not json", "42", "null", '{"left":"1","top":2}', '{"left":1}', '{"left":1e999,"top":2}', "[1,2]"]) {
      storage.setItem(PANEL_PIN_KEY, saved);
      expect(readPanelPin()).toBeNull();
    }
  });

  test("storage that throws reads as nothing kept, and a write doesn't throw", () => {
    useStorage({
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("full"); },
      removeItem: () => { throw new Error("denied"); },
    });
    expect(readPanelPin()).toBeNull();
    expect(() => savePanelPin({ left: 1, top: 2 })).not.toThrow();
    expect(() => savePanelPin(null)).not.toThrow();
  });
});

describe("kept inside the canvas area", () => {
  test("a place that fits is the same object back, so nothing re-renders", () => {
    const pin = { left: 10, top: 10 };
    expect(clampPanelPin(pin, 1000, 800)).toBe(pin);
  });

  test("a place past the right or bottom edge is pulled in so the whole panel shows", () => {
    expect(clampPanelPin({ left: 900, top: 700 }, 1000, 800)).toEqual({ left: 1000 - PANEL_WIDTH, top: 800 - PANEL_OUTER_HEIGHT });
  });

  test("an area smaller than the panel puts it at the corner, never off the left or top", () => {
    expect(clampPanelPin({ left: 50, top: 50 }, 100, 100)).toEqual({ left: 0, top: 0 });
    expect(clampPanelPin({ left: -20, top: -5 }, 1000, 800)).toEqual({ left: 0, top: 0 });
  });
});

describe("the Compare view's window", () => {
  test("a place kept from a wider canvas is shown inside the narrower Compare area, and what is kept is left alone", () => {
    savePanelPin({ left: 900, top: 650 });
    const kept = readPanelPin();
    const spot = areaSpot(kept, { width: 600, height: 700 });
    expect(spot).toEqual({ left: 600 - PANEL_WIDTH, top: 700 - PANEL_OUTER_HEIGHT });
    expect(readPanelPin()).toEqual({ left: 900, top: 650 });
    // A wider area shows it where it was put
    expect(areaSpot(kept, { width: 1400, height: 900 })).toEqual({ left: 900, top: 650 });
  });

  test("nothing kept: the area's top right", () => {
    expect(areaSpot(null, { width: 1000, height: 800 })).toEqual({ left: 1000 - PANEL_WIDTH - 8, top: 8 });
  });
});
