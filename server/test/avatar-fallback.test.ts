/**
 * What an account without a picture is drawn as (client/lib/avatar.ts): its initials, on a colour fixed by its id.
 */
import { expect, test } from "bun:test";
import { avatarHue, initials } from "../client/lib/avatar";

test("initials: two words give their first letters, one word its first two", () => {
  expect(initials("Mai Kobayashi")).toBe("MK");
  expect(initials("decky")).toBe("DE");
  expect(initials("decky.fx")).toBe("DF");
  expect(initials("  mai_k  ")).toBe("MK");
  expect(initials("x")).toBe("X");
  expect(initials("")).toBe("?");
});

test("initials don't cut a character in half", () => {
  // Outside the Basic Multilingual Plane, so two UTF-16 units each
  expect(initials("\u{20BB7}\u{20BB7}\u{20BB7}")).toBe("\u{20BB7}\u{20BB7}");
  expect(initials("小林 舞")).toBe("小舞");
});

test("the colour is the id's: the same id always, and neighbouring ids far apart", () => {
  expect(avatarHue(7)).toBe(avatarHue(7));
  for (let id = 1; id < 50; id++) {
    const hue = avatarHue(id);
    expect(hue).toBeGreaterThanOrEqual(0);
    expect(hue).toBeLessThan(360);
    const gap = Math.abs(hue - avatarHue(id + 1));
    expect(Math.min(gap, 360 - gap)).toBeGreaterThan(60);
  }
});
