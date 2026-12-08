/**
 * Study mode's arithmetic (client/reader/bubbles.ts): which bubble a tap lands on, whatever the zoom, scroll and
 * layout — one page centred in the view, a right-to-left or left-to-right spread, the long strip — and which image a
 * page is drawn from when the reader asks for the originals.
 */
import { describe, expect, test } from "bun:test";
import { bubbleAt, boxStyle, contentOrigin, pageRects, viewToContent, type BubbleBox } from "../client/reader/bubbles";
import { fitPages, contentSize, type Flow, type Size } from "../client/reader/layout";
import { drawsOriginal, pageSources } from "../client/reader/page-image";

/** A page of 1000 × 1500 page pixels with bubbles. */
const page = (bubbles: BubbleBox[], size: Size = { width: 1000, height: 1500 }) => ({ ...size, bubbles });
const box = (place: number, x: number, y: number, w = 100, h = 200): BubbleBox => ({ place, x, y, w, h });

/**
 * What the view does with a tap: the pages laid out by the reader's own fit, zoomed and scrolled, then the bubble
 * under the point. `at` is relative to the view's corner.
 */
function tap(
  at: { x: number; y: number },
  pages: ReturnType<typeof page>[],
  options: { view: Size; flow: Flow; zoom?: number; rtl?: boolean; scroll?: { x: number; y: number }; fit?: "height" | "width" | "original"; end?: Size },
) {
  const { view, flow, zoom = 1, rtl = false, scroll = { x: 0, y: 0 }, fit = "height", end } = options;
  const sizes = fitPages(pages, fit, view, flow);
  const content = contentSize(sizes, flow);
  const point = viewToContent(at, scroll, contentOrigin(view, { width: content.width * zoom, height: content.height * zoom }, end));
  return bubbleAt(point, pageRects(sizes, flow, zoom, rtl), pages);
}

describe("a tap on one page", () => {
  // Fit height in a 1000 × 600 view: the page is drawn 400 × 600, centred, so it starts 300 px in
  const view = { width: 1000, height: 600 };
  const one = [page([box(1, 500, 300), box(2, 100, 1000)])];

  test("finds the bubble under it, through the centring and the fit's scale", () => {
    // Bubble 1 is page x 500–600, y 300–500: on screen x 300 + 200–240, y 120–200
    expect(tap({ x: 520, y: 150 }, one, { view, flow: "row" })).toMatchObject({ page: 0, bubble: { place: 1 } });
    expect(tap({ x: 345, y: 420 }, one, { view, flow: "row" })).toMatchObject({ page: 0, bubble: { place: 2 } });
  });

  test("finds nothing on bare page or off the page", () => {
    expect(tap({ x: 650, y: 500 }, one, { view, flow: "row" })).toBeNull();
    expect(tap({ x: 100, y: 150 }, one, { view, flow: "row" })).toBeNull();
  });

  test("lets a finger miss by a little, and not by more", () => {
    // Bubble 1's right edge is at screen x 540: 6 px past it is a hit, 20 px isn't
    expect(tap({ x: 546, y: 150 }, one, { view, flow: "row" })).toMatchObject({ bubble: { place: 1 } });
    expect(tap({ x: 560, y: 150 }, one, { view, flow: "row" })).toBeNull();
  });

  test("still finds it zoomed in and scrolled", () => {
    // At zoom 2.5 the page is 1000 × 1500 on screen: page pixels are screen pixels, offset by the scroll only
    const scroll = { x: 400, y: 200 };
    expect(tap({ x: 150, y: 150 }, one, { view, flow: "row", zoom: 2.5, scroll })).toMatchObject({ bubble: { place: 1 } });
    expect(tap({ x: 150, y: 250 }, one, { view, flow: "row", zoom: 2.5, scroll })).toMatchObject({ bubble: { place: 1 } });
    // Page y 550, 50 page pixels below the bubble: unzoomed that was 20 screen pixels, zoomed it is 50 — still a miss
    expect(tap({ x: 150, y: 350 }, one, { view, flow: "row", zoom: 2.5, scroll })).toBeNull();
  });

  test("takes the smallest of boxes inside one another", () => {
    const nested = [page([box(1, 0, 0, 1000, 1500), box(2, 400, 400, 200, 200)])];
    // Screen (500, 200) is page (500, 500), inside both
    expect(tap({ x: 500, y: 200 }, nested, { view, flow: "row" })).toMatchObject({ bubble: { place: 2 } });
    expect(tap({ x: 320, y: 30 }, nested, { view, flow: "row" })).toMatchObject({ bubble: { place: 1 } });
  });
});

describe("a tap on a spread", () => {
  // Two 1000 × 1500 pages fit height in a 1000 × 600 view: each 400 × 600, the pair 800 wide, starting 100 px in
  const view = { width: 1000, height: 600 };
  const first = page([box(1, 0, 0, 1000, 1500)]);
  const second = page([box(1, 0, 0, 1000, 1500)]);

  test("right to left, the first page is the one on the right", () => {
    expect(tap({ x: 700, y: 300 }, [first, second], { view, flow: "row", rtl: true })).toMatchObject({ page: 0 });
    expect(tap({ x: 300, y: 300 }, [first, second], { view, flow: "row", rtl: true })).toMatchObject({ page: 1 });
  });

  test("left to right, the first page is the one on the left", () => {
    expect(tap({ x: 300, y: 300 }, [first, second], { view, flow: "row" })).toMatchObject({ page: 0 });
    expect(tap({ x: 700, y: 300 }, [first, second], { view, flow: "row" })).toMatchObject({ page: 1 });
  });

  test("finds a shorter page's bubbles where it is drawn, centred on the taller one beside it", () => {
    // The original fit keeps each page's own pixels: 800 × 1200 beside 800 × 1600 in a 2000 × 2000 view. The row is
    // 1600 × 1600 from (200, 200); the shorter page is drawn 200 px lower, from y 400
    const short = page([box(1, 0, 0, 100, 100)], { width: 800, height: 1200 });
    const tall = page([], { width: 800, height: 1600 });
    const big = { width: 2000, height: 2000 };
    expect(tap({ x: 250, y: 450 }, [short, tall], { view: big, flow: "row", fit: "original" })).toMatchObject({ page: 0, bubble: { place: 1 } });
    // Where it would be if the row started every page at the top: no bubble there
    expect(tap({ x: 250, y: 250 }, [short, tall], { view: big, flow: "row", fit: "original" })).toBeNull();
  });

  test("maps the point into the page it lands on, not the spread", () => {
    const left = page([box(1, 0, 0, 100, 100)]);
    const right = page([box(7, 900, 0, 100, 100)]);
    // Right to left: `left` is read first and drawn on the right; its top-left corner is at screen x 500
    expect(tap({ x: 510, y: 10 }, [left, right], { view, flow: "row", rtl: true })).toMatchObject({ page: 0, bubble: { place: 1 } });
    // `right`'s bubble is at the far right of the page drawn on the left: screen x 100 + 360–400
    expect(tap({ x: 490, y: 10 }, [left, right], { view, flow: "row", rtl: true })).toMatchObject({ page: 1, bubble: { place: 7 } });
  });
});

describe("a tap in the long strip", () => {
  // Fit width in a 500 × 800 view: a 1000 × 1500 page is 500 × 750; a narrower 500 × 1500 page is 500 × 1500
  const view = { width: 500, height: 800 };

  test("finds the page by how far the strip is scrolled", () => {
    const pages = [page([box(1, 0, 0, 1000, 1500)]), page([box(2, 0, 0, 1000, 1500)]), page([box(3, 0, 0, 1000, 1500)])];
    expect(tap({ x: 250, y: 100 }, pages, { view, flow: "column", fit: "width" })).toMatchObject({ page: 0, bubble: { place: 1 } });
    expect(tap({ x: 250, y: 100 }, pages, { view, flow: "column", fit: "width", scroll: { x: 0, y: 700 } })).toMatchObject({ page: 1, bubble: { place: 2 } });
    expect(tap({ x: 250, y: 100 }, pages, { view, flow: "column", fit: "width", scroll: { x: 0, y: 1500 } })).toMatchObject({ page: 2, bubble: { place: 3 } });
  });

  test("counts the end of the chapter when the strip is centred in the view", () => {
    // One page 500 × 750 (fit width) and a 100 px end in a 500 × 1000 view: the two together are 850 tall, centred
    // from y 75. Leaving the end out would put the page at 125
    const pages = [page([box(1, 0, 0, 1000, 60)])];
    const end = { width: 200, height: 100 };
    expect(tap({ x: 250, y: 90 }, pages, { view: { width: 500, height: 1000 }, flow: "column", fit: "width", end })).toMatchObject({ bubble: { place: 1 } });
    expect(tap({ x: 250, y: 90 }, pages, { view: { width: 500, height: 1000 }, flow: "column", fit: "width" })).toBeNull();
    // Taller than the view with the end, though the pages alone fit: they start at the top
    expect(contentOrigin({ width: 500, height: 800 }, { width: 500, height: 750 }, end)).toEqual({ x: 0, y: 0 });
    // An end wider than the pages widens the column, and the pages are centred in it
    expect(contentOrigin({ width: 1000, height: 800 }, { width: 300, height: 2000 }, { width: 500, height: 100 })).toEqual({ x: 350, y: 0 });
  });

  test("centres a page narrower than the widest, as the strip draws it", () => {
    // Fit height: the 1000 × 1500 page is 533 × 800 and the 500 × 1500 one 267 × 800, centred under it
    const pages = [page([], { width: 1000, height: 1500 }), page([box(1, 0, 0, 100, 100)], { width: 500, height: 1500 })];
    const wide = { width: 1000, height: 800 };
    const sizes = fitPages(pages, "height", wide, "column");
    const rects = pageRects(sizes, "column", 1, false);
    expect(rects[1]!.x).toBeCloseTo((sizes[0]!.width - sizes[1]!.width) / 2);
    // The second page's top-left bubble, scrolled down to it: the content is narrower than the view, so it is centred too
    const offset = (wide.width - sizes[0]!.width) / 2 + rects[1]!.x;
    expect(tap({ x: offset + 5, y: 5 }, pages, { view: wide, flow: "column", scroll: { x: 0, y: 800 } })).toMatchObject({ page: 1, bubble: { place: 1 } });
  });
});

test("a box is drawn as percentages of its page, so it follows any zoom", () => {
  expect(boxStyle(box(1, 250, 300, 100, 150), { width: 1000, height: 1500 })).toEqual({ left: "25%", top: "20%", width: "10%", height: "10%" });
});

describe("the originals", () => {
  const sized = { id: "p1", width: 1100, height: 1600, revision: 3, updated_at: "x" };

  test("are drawn only for a translated page whose original is still kept", () => {
    expect(drawsOriginal({ has_result: true, has_original: true }, true)).toBe(true);
    expect(drawsOriginal({ has_result: true, has_original: true }, false)).toBe(false);
    // Already the original: nothing to switch to
    expect(drawsOriginal({ has_result: false, has_original: true }, true)).toBe(false);
    // Deleted by a finalize: the translation rather than nothing
    expect(drawsOriginal({ has_result: true, has_original: false }, true)).toBe(false);
  });

  test("are asked for at every reading size", () => {
    const original = pageSources(sized, true);
    expect(original.src).toContain("src=original");
    expect(original.srcSet!.split(", ").every((entry) => entry.includes("src=original&w="))).toBe(true);
    expect(pageSources(sized).src).not.toContain("src=original");
  });
});
