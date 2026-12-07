/**
 * The reader's arithmetic (client/reader/): which pages make a spread, what is fetched ahead, how pages are sized and
 * how a zoom keeps the page under the finger, and how a series' layout is remembered.
 */
import { describe, expect, test } from "bun:test";
import { pageSources } from "../client/reader/page-image";
import {
  canScroll, contentSize, fitPages, loadsEagerly, pageAtScroll, pageTop, READING_LINE, scrollForZoom, STAND_IN_SHAPE, standInShape,
} from "../client/reader/layout";
import { completesDoubleTap, strokeKind } from "../client/reader/gestures";
import { DEFAULT_LAYOUT, parseLayout } from "../client/reader/prefs";
import { pagesToPreload, pairPages, spreadOf, stepFrom } from "../client/reader/spreads";
import { fitsWebp, readerOutputSize, readerSizesFor } from "@/shared/reader-sizes";

const tall = { width: 1100, height: 1600 };
const wide = { width: 2200, height: 1600 };
const chapter = (shapes: string): { width: number; height: number }[] => [...shapes].map((c) => (c === "W" ? wide : tall));

describe("spreads", () => {
  test("with the first page alone, the rest pair from the second", () => {
    expect(pairPages(chapter("PPPPP"), true)).toEqual([[0], [1, 2], [3, 4]]);
    expect(pairPages(chapter("PPPP"), true)).toEqual([[0], [1, 2], [3]]);
  });

  test("with it paired, everything moves along by one", () => {
    expect(pairPages(chapter("PPPPP"), false)).toEqual([[0, 1], [2, 3], [4]]);
  });

  test("a wide page is shown alone, and pairing starts again after it", () => {
    expect(pairPages(chapter("PPPWPP"), true)).toEqual([[0], [1, 2], [3], [4, 5]]);
    // The page before it has nobody to pair with and stands alone, rather than borrowing from the spread
    expect(pairPages(chapter("PPWPP"), true)).toEqual([[0], [1], [2], [3, 4]]);
    expect(pairPages(chapter("WPP"), false)).toEqual([[0], [1, 2]]);
    expect(pairPages(chapter("WPP"), true)).toEqual([[0], [1, 2]]);
  });

  test("a square page pairs: only wider than tall is a spread", () => {
    expect(pairPages([{ width: 1000, height: 1000 }, tall], false)).toEqual([[0, 1]]);
  });

  test("an empty chapter has none, and one page is one", () => {
    expect(pairPages([], true)).toEqual([]);
    expect(pairPages(chapter("P"), false)).toEqual([[0]]);
  });

  test("any page of a spread finds it", () => {
    const spreads = pairPages(chapter("PPPPP"), true);
    expect([0, 1, 2, 3, 4].map((page) => spreadOf(spreads, page))).toEqual([0, 1, 1, 2, 2]);
    expect(spreadOf(spreads, 99)).toBe(0);
  });
});

describe("pages fetched ahead", () => {
  test("the next three after what is on screen, and the one before, nearest first", () => {
    expect(pagesToPreload([4], 20)).toEqual([5, 6, 7, 3]);
    expect(pagesToPreload([3, 4], 20, 4)).toEqual([5, 6, 7, 8, 2]);
  });

  test("not past either end of the chapter", () => {
    expect(pagesToPreload([18], 20)).toEqual([19, 17]);
    expect(pagesToPreload([0], 20)).toEqual([1, 2, 3]);
    expect(pagesToPreload([], 20)).toEqual([]);
  });
});

describe("sizing", () => {
  const view = { width: 1000, height: 800 };

  test("fit height shows the whole page or spread in the view", () => {
    expect(fitPages([tall], "height", view, "row")).toEqual([{ width: 550, height: 800 }]);
    // Two pages are as wide as the view allows at most
    const spread = fitPages([tall, tall], "height", view, "row");
    expect(contentSize(spread, "row")).toEqual({ width: 1000, height: 1000 / (2 * 1100 / 1600) });
  });

  test("fit width fills the width; original is the page's own pixels", () => {
    expect(fitPages([tall], "width", view, "row")[0]!.width).toBeCloseTo(1000);
    expect(fitPages([tall], "original", view, "row")).toEqual([tall]);
  });

  test("a fitted spread's pages share a height, so they line up", () => {
    const sizes = fitPages([tall, { width: 1000, height: 1500 }], "height", view, "row");
    expect(sizes[0]!.height).toBe(sizes[1]!.height);
  });

  test("original size is each page's own pixels, in a spread too: the shorter page isn't enlarged", () => {
    const short = { width: 1000, height: 1500 };
    expect(fitPages([tall, short], "original", view, "row")).toEqual([tall, short]);
    expect(contentSize([tall, short], "row")).toEqual({ width: 2100, height: 1600 });
    expect(fitPages([tall, wide], "original", view, "column")).toEqual([tall, wide]);
  });

  test("in the strip each page is sized by itself", () => {
    const sizes = fitPages([tall, wide], "width", view, "column");
    expect(sizes.map((size) => Math.round(size!.width))).toEqual([1000, 1000]);
    expect(fitPages([tall, wide], "height", view, "column").map((size) => Math.round(size!.height))).toEqual([800, 727]);
    expect(contentSize(sizes, "column").height).toBeCloseTo(sizes[0]!.height + sizes[1]!.height);
  });

  test("a page whose size isn't known gets no made-up box, and takes no room", () => {
    const unknown = { width: 0, height: 0 };
    for (const fit of ["height", "width", "original"] as const) {
      for (const flow of ["row", "column"] as const) {
        expect(fitPages([unknown], fit, view, flow)).toEqual([null]);
      }
    }
    // Beside a known page in a spread, the known one is sized as if it were alone
    expect(fitPages([tall, unknown], "height", view, "row")).toEqual([fitPages([tall], "height", view, "row")[0]!, null]);
    expect(contentSize([{ width: 500, height: 800 }, null], "row")).toEqual({ width: 500, height: 800 });
    expect(contentSize([null, { width: 500, height: 800 }], "column")).toEqual({ width: 500, height: 800 });
  });
});

describe("zooming about a point", () => {
  const view = { width: 400, height: 800 };
  const content = { width: 400, height: 600 };
  /** Where on the unzoomed page a point of the view is, at a zoom and scroll; centred while smaller than the view. */
  const pageAt = (scroll: { x: number; y: number }, at: { x: number; y: number }, zoom: number) => ({
    x: (scroll.x + at.x - Math.max(0, (view.width - content.width * zoom) / 2)) / zoom,
    y: (scroll.y + at.y - Math.max(0, (view.height - content.height * zoom) / 2)) / zoom,
  });

  test("the point under the finger stays under it, zooming in and out", () => {
    const finger = { x: 300, y: 500 };
    const start = { x: 0, y: 0 };
    const zoomed = scrollForZoom(start, finger, view, content, 1, 2.5);
    expect(pageAt(zoomed, finger, 2.5).x).toBeCloseTo(pageAt(start, finger, 1).x);
    expect(pageAt(zoomed, finger, 2.5).y).toBeCloseTo(pageAt(start, finger, 1).y);

    const back = scrollForZoom(zoomed, finger, view, content, 2.5, 1.5);
    expect(pageAt(back, finger, 1.5).x).toBeCloseTo(pageAt(start, finger, 1).x);
    expect(pageAt(back, finger, 1.5).y).toBeCloseTo(pageAt(start, finger, 1).y);
  });

  test("fingers that move as they pinch take the page with them", () => {
    const from = { x: 200, y: 400 };
    const to = { x: 150, y: 420 };
    const scroll = { x: 300, y: 500 };
    const after = scrollForZoom(scroll, from, view, content, 2, 2.2, to);
    expect(pageAt(after, to, 2.2).x).toBeCloseTo(pageAt(scroll, from, 2).x);
    expect(pageAt(after, to, 2.2).y).toBeCloseTo(pageAt(scroll, from, 2).y);
  });
});

describe("where the strip is", () => {
  const at = (heights: number[], top: number, view = 900, end = 100) =>
    pageAtScroll(heights, { top, view, content: heights.reduce((sum, h) => sum + h, 0) + end });

  test("a page counts as reached once its top is at the top of the view", () => {
    const heights = [1000, 1000, 1000];
    expect(at(heights, 0)).toBe(0);
    expect(at(heights, 1000 - READING_LINE - 1)).toBe(0);
    expect(at(heights, 1000)).toBe(1);
    // A position the browser rounded a little short of the page still counts as on it
    expect(at(heights, 998.6)).toBe(1);
  });

  test("a page placed at its top is the page read back, however short the pages", () => {
    const heights = Array.from({ length: 10 }, () => 150);
    for (const index of [0, 1, 2, 3]) expect(at(heights, pageTop(heights, index), 900, 2000)).toBe(index);
  });

  test("scrolled to its very end, the strip is on its last page, though that never reached the line", () => {
    const heights = Array.from({ length: 10 }, () => 150);
    // 1500 of pages and 100 of the chapter's end in a 900 view: it stops at 700, with page 5 at the top
    expect(at(heights, 700)).toBe(9);
    expect(at(heights, 690)).toBe(4);
    // A strip shorter than the view isn't "at its end" by being unscrollable
    expect(at([200, 200], 0)).toBe(0);
  });

  test("where pages start", () => {
    expect(pageTop([1000, 1000, 1000], 2)).toBe(2000);
    expect(pageTop([1000, 1000, 1000], 0)).toBe(0);
  });

  test("whether there is further to scroll", () => {
    expect(canScroll({ top: 0, view: 900, content: 2000 }, -1)).toBe(false);
    expect(canScroll({ top: 0, view: 900, content: 2000 }, 1)).toBe(true);
    expect(canScroll({ top: 1100, view: 900, content: 2000 }, 1)).toBe(false);
    expect(canScroll({ top: 1100, view: 900, content: 2000 }, -1)).toBe(true);
  });
});

describe("a series' layout, as stored", () => {
  test("is read back as written", () => {
    expect(parseLayout(JSON.stringify({ mode: "double", firstAlone: false }))).toEqual({ mode: "double", firstAlone: false });
    expect(parseLayout(JSON.stringify({ mode: "strip", firstAlone: true }))).toEqual({ mode: "strip", firstAlone: true });
  });

  test("anything not understood falls back, part by part", () => {
    expect(parseLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout("not json")).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout(JSON.stringify({ mode: "sideways", firstAlone: false }))).toEqual({ mode: "single", firstAlone: false });
    expect(parseLayout(JSON.stringify({ mode: "double", firstAlone: 0 }))).toEqual({ mode: "double", firstAlone: true });
  });
});

describe("the sizes a page is fetched at", () => {
  test("the widths clearly narrower than the page, then the page's own", () => {
    expect(readerSizesFor(1115, 1600)).toEqual([{ size: "720", width: 720 }, { size: "full", width: 1115 }]);
    expect(readerSizesFor(2400, 3400)).toEqual([
      { size: "720", width: 720 }, { size: "1080", width: 1080 }, { size: "1600", width: 1600 }, { size: "full", width: 2400 },
    ]);
    expect(readerSizesFor(600, 900)).toEqual([{ size: "full", width: 600 }]);
  });

  test("none WebP can't hold: a long strip page comes as stored, or at the widths that fit", () => {
    expect(readerSizesFor(720, 18_000)).toEqual([]);
    expect(readerSizesFor(1600, 20_000)).toEqual([{ size: "720", width: 720 }, { size: "1080", width: 1080 }]);
    // A width close to the page's own stands in for it when the page itself is too tall for WebP
    expect(readerSizesFor(800, 18_000)).toEqual([{ size: "720", width: 720 }]);
    expect(fitsWebp(1600, 20_000, "1080")).toBe(true);
    expect(fitsWebp(1600, 20_000, "1600")).toBe(false);
    expect(fitsWebp(20_000, 1000, "full")).toBe(false);
    expect(readerOutputSize(1600, 20_000, "720")).toEqual({ width: 720, height: 9000 });
    expect(readerOutputSize(600, 900, "1600")).toEqual({ width: 600, height: 900 });
  });

  test("a page whose size isn't known has none", () => {
    expect(readerSizesFor(0, 0)).toEqual([]);
    expect(readerSizesFor(1000, 0)).toEqual([]);
  });

  test("srcset names each with its width, and the address carries the version", () => {
    const sources = pageSources({ id: "p1", width: 2400, height: 3400, revision: 3, updated_at: "2026-12-01 10:00:00" });
    const version = encodeURIComponent("3-2026-12-01 10:00:00");
    expect(sources.src).toBe(`/read/api/pages/p1/image?v=${version}&w=1080`);
    expect(sources.srcSet).toBe([
      `/read/api/pages/p1/image?v=${version}&w=720 720w`,
      `/read/api/pages/p1/image?v=${version}&w=1080 1080w`,
      `/read/api/pages/p1/image?v=${version}&w=1600 1600w`,
      `/read/api/pages/p1/image?v=${version}&w=full 2400w`,
    ].join(", "));
  });

  test("a page whose size isn't known, or that no WebP can hold, gets the stored image alone", () => {
    expect(pageSources({ id: "p1", width: 0, height: 0, revision: 0, updated_at: "x" })).toEqual({ src: "/read/api/pages/p1/image?v=0-x" });
    expect(pageSources({ id: "p1", width: 720, height: 18_000, revision: 0, updated_at: "x" })).toEqual({ src: "/read/api/pages/p1/image?v=0-x" });
  });
});

describe("turning the page", () => {
  const spreads = pairPages(chapter("PPPPP"), true); // [0] [1,2] [3,4]

  test("to the neighbouring spread's first page, and across into the next chapter at either end", () => {
    expect(stepFrom(spreads, 0, 5, 1, false)).toEqual({ page: 2 });
    expect(stepFrom(spreads, 2, 5, 1, false)).toEqual({ page: 4 });
    expect(stepFrom(spreads, 2, 5, -1, false)).toEqual({ page: 1 });
    expect(stepFrom(spreads, 4, 5, 1, false)).toEqual({ chapter: true });
    expect(stepFrom(spreads, 0, 5, -1, false)).toEqual({ chapter: true });
  });

  test("in the strip, a page at a time", () => {
    expect(stepFrom([], 2, 5, 1, true)).toEqual({ page: 4 });
    expect(stepFrom([], 4, 5, 1, true)).toEqual({ chapter: true });
    expect(stepFrom([], 0, 5, -1, true)).toEqual({ chapter: true });
  });

  test("a chapter with no pages (or still loading) steps out of it, without looking for a spread", () => {
    expect(stepFrom([], 0, 0, 1, false)).toEqual({ chapter: true });
    expect(stepFrom([], 0, 0, -1, false)).toEqual({ chapter: true });
  });

  test("from a page past the end, back is the last page that exists", () => {
    expect(stepFrom(spreads, 11, 5, -1, false)).toEqual({ page: 5 });
    expect(stepFrom(spreads, 11, 5, 1, false)).toEqual({ chapter: true });
    expect(stepFrom([], 11, 5, -1, true)).toEqual({ page: 5 });
  });
});

describe("telling gestures apart", () => {
  const middleTap = { at: { x: 205, y: 300 }, time: 1000, middle: true };

  test("two quick taps in the middle are a double tap", () => {
    expect(completesDoubleTap(middleTap, { x: 210, y: 305 }, 1200, true)).toBe(true);
  });

  test("a quick second tap on a side is that side's own tap, however close", () => {
    expect(completesDoubleTap(middleTap, { x: 195, y: 300 }, 1100, false)).toBe(false);
    expect(completesDoubleTap({ ...middleTap, middle: false }, { x: 210, y: 300 }, 1100, true)).toBe(false);
  });

  test("too slow or too far apart is two taps", () => {
    expect(completesDoubleTap(middleTap, { x: 210, y: 300 }, 1400, true)).toBe(false);
    expect(completesDoubleTap(middleTap, { x: 260, y: 300 }, 1100, true)).toBe(false);
    expect(completesDoubleTap(null, { x: 210, y: 300 }, 1100, true)).toBe(false);
  });

  test("a quick sideways stroke is a swipe, for a finger and not a mouse", () => {
    expect(strokeKind(80, 10, 200, false)).toBe("swipe-right");
    expect(strokeKind(-80, 10, 200, false)).toBe("swipe-left");
    expect(strokeKind(80, 10, 200, true)).toBeNull();
    expect(strokeKind(80, 70, 200, false)).toBeNull();
    expect(strokeKind(80, 10, 900, false)).toBeNull();
  });

  test("a press that hardly moves and is let go soon is a tap", () => {
    expect(strokeKind(3, 4, 120, true)).toBe("tap");
    expect(strokeKind(9, 0, 120, false)).toBe("tap");
    expect(strokeKind(12, 0, 120, false)).toBeNull();
    expect(strokeKind(0, 0, 500, false)).toBeNull();
  });
});

describe("strip placement", () => {
  test("every unsized page above the chosen one is fetched now, so the placement waiting on it can be made", () => {
    // Page 9 chosen: pages 1–7 have no size and lie far outside the reading window
    expect(loadsEagerly(2, 9, true, false)).toBe(true);
    expect(loadsEagerly(2, 9, true, true)).toBe(false);
    // Below the window, an unsized page waits until it comes near like any other
    expect(loadsEagerly(20, 9, true, false)).toBe(false);
    expect(loadsEagerly(10, 9, true, true)).toBe(true);
    expect(loadsEagerly(20, 9, false, true)).toBe(true);
  });

  test("a page whose image failed takes the shape of the nearest page with a size, else a portrait page", () => {
    const none = { width: 0, height: 0 };
    expect(standInShape([tall, none, none, wide], 1)).toEqual(tall);
    expect(standInShape([none, none, wide], 1)).toEqual(wide);
    expect(standInShape([none, none], 0)).toEqual(STAND_IN_SHAPE);
  });
});
