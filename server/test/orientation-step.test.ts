/**
 * The editor's orientation shortcut: which orientation comes next, and what it leaves in the block's own style.
 */
import { describe, expect, test } from "bun:test";
import { orientationStep } from "../client/studio/editor/orientation-step";

describe("the orientation shortcut", () => {
  test("turns Auto → Horizontal → Sideways → Stacked → Auto, and back the other way", () => {
    const forward: string[] = [];
    let style: ReturnType<typeof orientationStep>["style"] = null;
    for (let i = 0; i < 4; i++) {
      const next = orientationStep(style, undefined, 1);
      forward.push(next.orientation);
      style = next.style;
    }
    expect(forward).toEqual(["horizontal", "sideways", "stacked", "auto"]);
    expect(orientationStep(null, undefined, -1).orientation).toBe("stacked");
  });

  test("keeps the block's other fields, and leaves Auto unset rather than stored", () => {
    const turned = orientationStep({ font_size: 30, orientation: "stacked" }, undefined, 1);
    expect(turned).toEqual({ orientation: "auto", style: { font_size: 30 } });
    // Nothing else set: back to automatic lettering
    expect(orientationStep({ orientation: "stacked" }, undefined, 1).style).toBeNull();
  });

  test("starts from the named style's orientation, and leaves the block following it when it comes round again", () => {
    const base = { orientation: "sideways" as const };
    const next = orientationStep(null, base, 1);
    expect(next).toEqual({ orientation: "stacked", style: { orientation: "stacked" } });
    // Back to the style's own orientation: the block's override goes, so a change to the style reaches it again
    expect(orientationStep({ orientation: "stacked" }, base, -1)).toEqual({ orientation: "sideways", style: null });
  });
});
