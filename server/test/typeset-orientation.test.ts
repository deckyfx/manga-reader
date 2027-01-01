/**
 * Which way lettering runs: horizontal lines, the block turned sideways to read downwards along a narrow box, or
 * upright letters stacked in columns. `auto` (what a page letters with unless told) stays horizontal except in a box
 * too narrow for its words. The burn and the Studio's preview both take it from typesetBlock.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { rectArea, turnedArea, type TextArea, type TextStyle, type Typesetter, typesetBlock, typesetPage } from "@/shared/typeset";
import { getTypesetter } from "@/services/typeset-service";

let typesetter: Typesetter;

beforeAll(async () => {
  typesetter = await getTypesetter();
});

const PAGE = { width: 2000, height: 2400 };
const SENTENCE = "Since I do desk work all day, my shoulders often get stiff";

/** A block lettered as a page letters it, at a shared size of 60. */
const letter = (text: string, area: TextArea, style: TextStyle = {}) => typesetBlock(typesetter, { id: 1, text, area, style }, PAGE, 60)!;

const narrow = () => rectArea({ x: 40, y: 60, w: 110, h: 520 }, false);

describe("sideways", () => {
  test("the turned area is the area a quarter turn about its centre", () => {
    const area = rectArea({ x: 10, y: 20, w: 4, h: 2 }, false);
    area.mask.set([1, 0, 0, 0, 1, 1, 1, 0]);
    const turned = turnedArea(area);
    expect(turned.bound).toEqual({ x: 11, y: 19, w: 2, h: 4 });
    // Its top row is the area's right column, read from the top down
    expect([...turned.mask]).toEqual([0, 0, 0, 1, 0, 1, 1, 1]);
  });

  test("lines run along the box's long side, reading downwards, and stay inside it", () => {
    const area = narrow();
    const result = letter(SENTENCE, area, { orientation: "sideways" });
    expect(result.layout.orientation).toBe("sideways");
    expect(result.layout.fits).toBe(true);
    // Laid out in the turned box, the lines are far longer than the box is wide
    for (const line of result.layout.lines) expect(line.width).toBeGreaterThan(area.bound.w);
    const { bounds } = result.paths!;
    expect(bounds.y2 - bounds.y1).toBeGreaterThan(3 * (bounds.x2 - bounds.x1));
    expect(bounds.x1).toBeGreaterThanOrEqual(0);
    expect(bounds.x2).toBeLessThanOrEqual(area.bound.w);
    expect(bounds.y1).toBeGreaterThanOrEqual(0);
    expect(bounds.y2).toBeLessThanOrEqual(area.bound.h);
    // And larger than the same words set across it
    expect(result.layout.fontSize).toBeGreaterThan(letter(SENTENCE, area, { orientation: "horizontal" }).layout.fontSize * 1.5);
  });

  test("turned clockwise: the first line is on the right, read from the top", () => {
    const area = narrow();
    const layout = typesetter.layout("First line\nsecond line", area, 40, { orientation: "sideways", font_size: 30 });
    const first = typesetter.paths({ ...layout, lines: layout.lines.slice(0, 1) }, area)!;
    const second = typesetter.paths({ ...layout, lines: layout.lines.slice(1) }, area)!;
    expect(first.bounds.x1).toBeGreaterThan(second.bounds.x2);
  });

  test("the patch the burn composites covers the turned lettering", () => {
    const area = narrow();
    const result = letter(SENTENCE, area, { orientation: "sideways" });
    const { patch } = result;
    expect(patch).not.toBeNull();
    expect(patch!.x).toBeLessThanOrEqual(area.bound.x);
    expect(patch!.x + patch!.width).toBeGreaterThanOrEqual(area.bound.x + area.bound.w);
    expect(patch!.height).toBeGreaterThanOrEqual(area.bound.h);
    expect(patch!.width).toBeLessThan(area.bound.h);
  });
});

describe("stacked", () => {
  test("one letter a line, a word a column, the columns left to right", () => {
    const area = rectArea({ x: 0, y: 0, w: 120, h: 600 }, false);
    const { layout } = letter("Office Slave-chan", area, { orientation: "stacked" });
    expect(layout.orientation).toBe("stacked");
    expect(layout.fits).toBe(true);
    expect(layout.lines.map((line) => line.text).join("")).toBe("OFFICESLAVE-CHAN");
    for (const line of layout.lines) expect([...line.text]).toHaveLength(1);
    const centre = (line: { x: number; width: number }) => line.x + line.width / 2;
    const office = layout.lines.slice(0, 6), slave = layout.lines.slice(6);
    // Each word stands in a column of its own, letters centred under one another, reading down
    for (const word of [office, slave]) {
      for (const line of word) expect(centre(line)).toBeCloseTo(centre(word[0]), 0);
      for (let i = 1; i < word.length; i++) expect(word[i].baseline).toBeGreaterThan(word[i - 1].baseline);
    }
    expect(centre(slave[0])).toBeGreaterThan(centre(office[0]));
    // Hung from the same top
    expect(slave[0].baseline).toBeCloseTo(office[0].baseline, 6);
  });

  test("short words share a column, a blank row between them, when they fit", () => {
    const area = rectArea({ x: 0, y: 0, w: 120, h: 900 }, false);
    const { layout } = letter("Go go", area, { orientation: "stacked", font_size: 40 });
    const xs = new Set(layout.lines.map((line) => Math.round(line.x + line.width / 2)));
    expect(xs.size).toBe(1);
    const pitch = layout.lines[1].baseline - layout.lines[0].baseline;
    expect(layout.lines[2].baseline - layout.lines[1].baseline).toBeCloseTo(pitch * 2, 6);
  });
});

describe("auto", () => {
  test("a long sentence in a tall narrow box is stacked: upright letters read more easily than turned ones", () => {
    const chosen = letter(SENTENCE, narrow()).layout;
    expect(chosen.orientation).toBe("stacked");
    // Taken only while it letters nearly as large as sideways would
    expect(chosen.fontSize).toBeGreaterThanOrEqual(0.6 * typesetter.layout(SENTENCE, narrow(), 60, { orientation: "sideways" }).fontSize);
  });

  test("where stacked can't letter the text at all, it is turned sideways", () => {
    const area = rectArea({ x: 0, y: 0, w: 30, h: 300 }, false);
    const text = "Extraordinarily incomprehensible circumstances notwithstanding";
    expect(typesetter.layout(text, area, 60, { orientation: "stacked" }).fits).toBe(false);
    expect(letter(text, area).layout.orientation).toBe("sideways");
  });

  test("a wide box is always horizontal, whatever the text", () => {
    for (const text of [SENTENCE, "Shachiku", "Go"]) {
      expect(letter(text, rectArea({ x: 0, y: 0, w: 520, h: 110 }, false)).layout.orientation).toBe("horizontal");
      expect(letter(text, rectArea({ x: 0, y: 0, w: 300, h: 300 }, false)).layout.orientation).toBe("horizontal");
    }
  });

  test("an ordinary tall bubble keeps its dialogue horizontal", () => {
    const area = rectArea({ x: 0, y: 0, w: 150, h: 400 }, false);
    for (const text of ["Huh?!", "Unbelievable! Extraordinary!", "I-I'm sorry! It's my fault, isn't it?"]) {
      expect([text, letter(text, area).layout.orientation]).toEqual([text, "horizontal"]);
    }
  });

  test("a word, or several, in a very tall, thin box is stacked", () => {
    const area = rectArea({ x: 0, y: 0, w: 60, h: 600 }, false);
    expect(letter("Office", area).layout.orientation).toBe("stacked");
    expect(letter("Office slave chan is working hard", area).layout.orientation).toBe("stacked");
  });

  test("a style's choice is kept, and a page letters blocks with auto unless told", () => {
    expect(letter(SENTENCE, narrow(), { orientation: "horizontal" }).layout.orientation).toBe("horizontal");
    const page = typesetPage(typesetter, [{ id: 7, text: SENTENCE, area: narrow(), style: {} }], PAGE);
    expect(page.blocks[0].layout.orientation).toBe("stacked");
    // The bare layout call, which no page makes, letters across unless told
    expect(typesetter.layout(SENTENCE, narrow(), 60).orientation).toBe("horizontal");
  });
});

describe("auto, on a page", () => {
  test("turns a block by the block alone: the page's shared size (another block's doing) never changes its orientation", () => {
    // A title in a tall narrow box, as 社畜ちゃん's on a page whose other blocks set the shared size
    const areas = [rectArea({ x: 900, y: 100, w: 70, h: 330 }, false), rectArea({ x: 40, y: 60, w: 110, h: 520 }, false), rectArea({ x: 10, y: 10, w: 90, h: 420 }, false)];
    for (const area of areas) {
      const seen = new Set<string>();
      for (let pageSize = 8; pageSize <= 40; pageSize++) {
        seen.add(typesetBlock(typesetter, { id: 1, text: "Shachiku-chan", area, style: {} }, PAGE, pageSize)!.layout.orientation);
      }
      expect(seen.size).toBe(1);
    }
  });
});

describe("stacked line height", () => {
  test("is read against stacked's own spacing: the usual 1.1 is its normal, and more spreads the letters", () => {
    const area = rectArea({ x: 0, y: 0, w: 60, h: 600 }, false);
    const gap = (style: TextStyle) => { const lines = typesetter.layout("GO", area, 60, { orientation: "stacked", font_size: 40, ...style }).lines; return lines[1]!.baseline - lines[0]!.baseline; };
    expect(gap({ line_height: 1.1 })).toBe(gap({}));
    expect(gap({ line_height: 1.32 })).toBeCloseTo(gap({}) * 1.2, 5);
  });
});
