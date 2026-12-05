/**
 * The reader's arithmetic (client/reader/): which pages make a spread, what is fetched ahead, how pages are sized and
 * how a zoom keeps the page under the finger, and how a series' layout is remembered.
 */
import { describe, expect, test } from "bun:test";
import { pageSources } from "../client/reader/page-image";
import { contentSize, fitPages, pageAtScroll, pageTop, scrollForZoom } from "../client/reader/layout";
import { DEFAULT_LAYOUT, parseLayout } from "../client/reader/prefs";
import { pagesToPreload, pairPages, spreadOf } from "../client/reader/spreads";
import { readerSizesFor } from "@/shared/reader-sizes";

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

  test("a spread's pages share a height, so they line up", () => {
    const sizes = fitPages([tall, { width: 1000, height: 1500 }], "height", view, "row");
    expect(sizes[0]!.height).toBe(sizes[1]!.height);
  });

  test("in the strip each page is sized by itself", () => {
    const sizes = fitPages([tall, wide], "width", view, "column");
    expect(sizes.map((size) => Math.round(size.width))).toEqual([1000, 1000]);
    expect(fitPages([tall, wide], "height", view, "column").map((size) => Math.round(size.height))).toEqual([800, 727]);
    expect(contentSize(sizes, "column").height).toBeCloseTo(sizes[0]!.height + sizes[1]!.height);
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
  test("a page counts as reached once it is a third of the way up the view", () => {
    const heights = [1000, 1000, 1000];
    expect(pageAtScroll(heights, 0, 900)).toBe(0);
    expect(pageAtScroll(heights, 699, 900)).toBe(0);
    expect(pageAtScroll(heights, 700, 900)).toBe(1);
    expect(pageAtScroll(heights, 5000, 900)).toBe(2);
    expect(pageTop(heights, 2)).toBe(2000);
    expect(pageTop(heights, 0)).toBe(0);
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
    expect(parseLayout(JSON.stringify({ mode: "double", firstAlone: "yes" }))).toEqual({ mode: "double", firstAlone: true });
  });
});

describe("the sizes a page is fetched at", () => {
  test("the widths clearly narrower than the page, then the page's own", () => {
    expect(readerSizesFor(1115)).toEqual([{ size: "720", width: 720 }, { size: "full", width: 1115 }]);
    expect(readerSizesFor(2400)).toEqual([
      { size: "720", width: 720 }, { size: "1080", width: 1080 }, { size: "1600", width: 1600 }, { size: "full", width: 2400 },
    ]);
    expect(readerSizesFor(600)).toEqual([{ size: "full", width: 600 }]);
  });

  test("srcset names each with its width, and the address carries the version", () => {
    const sources = pageSources({ id: "p1", width: 2400, revision: 3, updated_at: "2026-12-01 10:00:00" });
    const version = encodeURIComponent("3-2026-12-01 10:00:00");
    expect(sources.src).toBe(`/read/api/pages/p1/image?v=${version}&w=1080`);
    expect(sources.srcSet).toBe([
      `/read/api/pages/p1/image?v=${version}&w=720 720w`,
      `/read/api/pages/p1/image?v=${version}&w=1080 1080w`,
      `/read/api/pages/p1/image?v=${version}&w=1600 1600w`,
      `/read/api/pages/p1/image?v=${version}&w=full 2400w`,
    ].join(", "));
  });

  test("a page whose width isn't known gets the stored image alone", () => {
    expect(pageSources({ id: "p1", width: 0, revision: 0, updated_at: "x" })).toEqual({ src: "/read/api/pages/p1/image?v=0-x" });
  });
});
