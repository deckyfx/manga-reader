/** The page editor's unmodified keys: ← / → turn the page, Tab / Shift+Tab step through the bubbles (client/studio/editor/editor-keys.ts). */
import { describe, expect, test } from "bun:test";
import { plainKeyAction, stepBlock, type KeyPress } from "../client/studio/editor/editor-keys";

const press = (key: string, mods: Partial<Omit<KeyPress, "key">> = {}): KeyPress =>
  ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, ...mods });

describe("which key means what", () => {
  test("← / → turn to the previous / next page", () => {
    expect(plainKeyAction(press("ArrowLeft"))).toEqual({ kind: "turn", direction: -1 });
    expect(plainKeyAction(press("ArrowRight"))).toEqual({ kind: "turn", direction: 1 });
  });

  test("with a modifier they are something else's: Ctrl / ⌘ the orientation, Alt the browser's history, Shift nothing", () => {
    for (const mods of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }]) {
      expect(plainKeyAction(press("ArrowLeft", mods))).toBeNull();
      expect(plainKeyAction(press("ArrowRight", mods))).toBeNull();
    }
  });

  test("an arrow held down turns one page, not one per repeat", () => {
    expect(plainKeyAction(press("ArrowRight", { repeat: true }))).toBeNull();
  });

  test("Tab steps forward, Shift+Tab back; with Ctrl, ⌘ or Alt it is the browser's or the system's", () => {
    expect(plainKeyAction(press("Tab"))).toEqual({ kind: "bubble", step: 1 });
    expect(plainKeyAction(press("Tab", { shiftKey: true }))).toEqual({ kind: "bubble", step: -1 });
    for (const mods of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) expect(plainKeyAction(press("Tab", mods))).toBeNull();
  });

  test("other keys are none of these", () => {
    for (const key of ["ArrowUp", "ArrowDown", "a", "Enter", " "]) expect(plainKeyAction(press(key))).toBeNull();
  });
});

describe("the next bubble", () => {
  const order = [7, 3, 9];

  test("steps along the panel's order, wrapping round at either end", () => {
    expect(stepBlock(order, 7, 1)).toBe(3);
    expect(stepBlock(order, 3, 1)).toBe(9);
    expect(stepBlock(order, 9, 1)).toBe(7);
    expect(stepBlock(order, 7, -1)).toBe(9);
    expect(stepBlock(order, 9, -1)).toBe(3);
  });

  test("a block no longer listed starts from the first, or backwards the last", () => {
    expect(stepBlock(order, 42, 1)).toBe(7);
    expect(stepBlock(order, 42, -1)).toBe(9);
    expect(stepBlock(order, null, 1)).toBe(7);
  });

  test("the only block stays selected; with none there is nothing to select", () => {
    expect(stepBlock([5], 5, 1)).toBe(5);
    expect(stepBlock([], 5, 1)).toBeNull();
  });
});
