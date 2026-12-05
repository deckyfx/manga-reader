/**
 * How much wheel is one page (client/studio/canvas/page-turner.ts): one notch or one flick, however many events it
 * arrives as.
 */
import { describe, expect, test } from "bun:test";
import { PageTurner, TURN_DISTANCE, WHEEL_REST_MS } from "../client/studio/canvas/page-turner";

/** Feeds a stream of events `gap` ms apart and collects the turns it made. */
function stream(turner: PageTurner, distances: number[], { from = 0, gap = 16, ready = true } = {}): number[] {
  return distances.map((distance, i) => turner.feed(distance, from + i * gap, ready)).filter((turn) => turn !== 0);
}
/** A trackpad flick: it speeds up under the fingers, then runs on by itself, ever slower. */
const flick = [2, 8, 20, 45, 60, ...Array.from({ length: 60 }, (_, i) => Math.max(1, Math.round(55 * 0.93 ** i)))];

describe("one gesture is one page", () => {
  test("a notch turns one page, down to the next and up to the one before", () => {
    expect(stream(new PageTurner(), [100])).toEqual([1]);
    expect(stream(new PageTurner(), [-100])).toEqual([-1]);
  });

  test("a flick with its run-on turns one, and so does a spin of several notches", () => {
    expect(stream(new PageTurner(), flick)).toEqual([1]);
    expect(stream(new PageTurner(), flick.map((d) => -d))).toEqual([-1]);
    expect(stream(new PageTurner(), [100, 100, 100, 100, 100], { gap: 60 })).toEqual([1]);
  });

  test("once the wheel has rested the next notch turns again", () => {
    const turner = new PageTurner();
    expect(stream(turner, [100, 100, 100], { gap: WHEEL_REST_MS + 50 })).toEqual([1, 1, 1]);
    expect(stream(new PageTurner(), [100, 100], { gap: WHEEL_REST_MS })).toEqual([1, 1]);
    expect(stream(new PageTurner(), [100, 100], { gap: WHEEL_REST_MS - 1 })).toEqual([1]);
  });

  test("going back the other way needn't wait for a rest", () => {
    expect(stream(new PageTurner(), [100, -100])).toEqual([1, -1]);
  });

  test("fingers resting on a trackpad add up to nothing", () => {
    expect(stream(new PageTurner(), [3, 2, 4, 3])).toEqual([]);
    // Not over time either: what was there before a rest is forgotten
    expect(stream(new PageTurner(), [TURN_DISTANCE - 1, TURN_DISTANCE - 1], { gap: WHEEL_REST_MS + 50 })).toEqual([]);
  });
});

describe("while the next page is loading", () => {
  test("the rest of the flick, seen by nobody but the window, doesn't turn the page that then opens", () => {
    const turner = new PageTurner();
    const at = (i: number): number => i * 16;
    expect(flick.slice(0, 10).map((d, i) => turner.feed(d, at(i), true)).filter((t) => t !== 0)).toEqual([1]);
    // No view for 400 ms, longer than a rest: only the window hears the wheel going on
    for (let i = 10; i < 35; i++) turner.seen(at(i));
    expect(flick.slice(35).map((d, i) => turner.feed(d, at(35 + i), true)).filter((t) => t !== 0)).toEqual([]);
  });

  test("a new flick turns nothing until the page has appeared, nor when it appears under the flick", () => {
    const turner = new PageTurner();
    expect(stream(turner, [100, 100], { ready: false })).toEqual([]);
    expect(stream(turner, [100, 100], { from: 32 })).toEqual([]);
    expect(stream(turner, [100], { from: 32 + WHEEL_REST_MS * 2 })).toEqual([1]);
  });

  test("an event the window has seen and the view then takes counts once", () => {
    const turner = new PageTurner();
    const turns = [30, 30].map((distance, i) => {
      turner.seen(i * 16);
      return turner.feed(distance, i * 16, true);
    });
    expect(turns).toEqual([0, 1]);
  });
});
