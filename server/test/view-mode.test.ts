/** How a list of series is laid out, remembered per page in this browser (client/lib/view-mode.ts). */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readViewMode, saveViewMode } from "../client/lib/view-mode";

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

describe("the remembered layout", () => {
  test("a page nobody chose for yet gets its own default", () => {
    expect(readViewMode("manage", "grid")).toBe("grid");
    expect(readViewMode("read", "cover")).toBe("cover");
  });

  test("what was chosen comes back", () => {
    saveViewMode("read", "list");
    expect(readViewMode("read", "cover")).toBe("list");
  });

  test("each page remembers its own", () => {
    saveViewMode("manage", "list");
    saveViewMode("read", "grid");
    expect(readViewMode("manage", "cover")).toBe("list");
    expect(readViewMode("read", "cover")).toBe("grid");
  });

  test("something stored that is no layout falls back to the default", () => {
    storage.setItem("series-view:read", "mosaic");
    expect(readViewMode("read", "cover")).toBe("cover");
  });

  test("without storage (private mode) the default is read and a choice is dropped without an error", () => {
    const refusing = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
    };
    useStorage(refusing);
    expect(readViewMode("manage", "grid")).toBe("grid");
    expect(() => saveViewMode("manage", "list")).not.toThrow();
  });
});
