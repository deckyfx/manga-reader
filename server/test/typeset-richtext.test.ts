/**
 * Lettering a translation with markup in it: each run measured and drawn in its own face and size, lines broken across
 * runs, a line as tall as its largest run, and bold or italic made where the font has no such face. Plain text letters
 * as it always did (the other typeset tests pin that).
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { env } from "@/env";
import { loadFonts, rectArea, type TextStyle, Typesetter, typesetBlock } from "@/shared/typeset";
import { FONT_FILES, getTypesetter } from "@/services/typeset-service";

let typesetter: Typesetter;

beforeAll(async () => {
  typesetter = await getTypesetter();
});

const wide = () => rectArea({ x: 0, y: 0, w: 900, h: 300 }, false);
const lay = (text: string, style: TextStyle = {}, area = wide()) => typesetter.layout(text, area, 40, { font_size: 30, ...style });
const said = (text: string, style: TextStyle = {}) => lay(text, style).lines.map((line) => line.text);

describe("markup in the lines", () => {
  test("tags aren't lettered; what isn't a tag is", () => {
    expect(said("[b]Hello[/b] [i]there[/i]")).toEqual(["HELLO THERE"]);
    expect(said("[b]Open [size=10]size")).toEqual(["[B]OPEN [SIZE=10]SIZE"]);
  });

  test("a line's spans say which run each part is in, the space between in the block's own", () => {
    const [line] = lay("[b]Hello[/b] there").lines;
    expect(line.spans).toEqual([{ end: 5, run: 1 }, { end: 11, run: 0 }]);
    expect(lay("Hello there").lines[0].spans).toEqual([{ end: 11, run: 0 }]);
  });

  test("a word in two runs stays one word", () => {
    expect(said("[b]WH[/b]AT now")).toEqual(["WHAT NOW"]);
    const [line] = lay("[b]WH[/b]AT now").lines;
    expect(line.spans).toEqual([{ end: 2, run: 1 }, { end: 8, run: 0 }]);
  });
});

describe("each run in its own face", () => {
  test("a bold run in a regular block is the bold face, wider than the regular", () => {
    const plain = lay("Sometimes", { font: "regular" }).lines[0].width;
    const bold = lay("[b]Sometimes[/b]", { font: "regular" }).lines[0].width;
    const boldFace = lay("Sometimes", { font: "bold" }).lines[0].width;
    expect(bold).toBeGreaterThan(plain);
    expect(bold).toBeCloseTo(boldFace, 6);
  });

  test("an italic run in a regular block is drawn exactly as the italic face draws it", () => {
    const area = wide();
    const marked = lay("[i]Sometimes[/i]", { font: "regular" }, area);
    const italic = lay("Sometimes", { font: "italic" }, area);
    expect(typesetter.paths(marked, area, { font: "regular" })?.d).toBe(typesetter.paths(italic, area, { font: "italic" })?.d);
  });

  test("italic in a bold block slants the bold face, keeping its width", () => {
    const area = wide();
    const plain = lay("Sometimes", {}, area);
    const slanted = lay("[i]Sometimes[/i]", {}, area);
    expect(slanted.lines[0].width).toBeCloseTo(plain.lines[0].width, 6);
    const [a, b] = [typesetter.paths(plain, area), typesetter.paths(slanted, area)];
    expect(b?.d).not.toBe(a?.d);
    // Leaning right: the tops of the letters move right, so the glyphs reach further right than upright ones
    expect(b!.bounds.x2).toBeGreaterThan(a!.bounds.x2);
    expect(b!.bold).toBeUndefined();
  });

  test("bold in a bold block is drawn bolder, in the burn and in what the Studio draws alike", () => {
    const area = wide();
    const plain = lay("Sometimes", {}, area);
    const bolder = lay("[b]Sometimes[/b]", {}, area);
    // Each letter takes its thickening's width more room
    expect(bolder.lines[0].width).toBeGreaterThan(plain.lines[0].width);
    const paths = typesetter.paths(bolder, area);
    expect(paths?.bold).toHaveLength(1);
    expect(paths!.bold![0].width).toBeCloseTo(1.5, 6);
    expect(typesetter.paths(plain, area)?.bold).toBeUndefined();
    const svg = typesetter.renderPatch(bolder, area)!.svg;
    // Outlined wider beneath the fill, and thickened in the fill colour over it
    expect(svg).toContain(`stroke="#ffffff" stroke-width="${paths!.strokeWidth + 1.5}"`);
    expect(svg).toContain(`stroke="#000000" stroke-width="1.5"`);
    expect(typesetter.renderPatch(plain, area)!.svg).not.toContain("stroke=\"#000000\"");
  });
});

describe("runs of another size", () => {
  test("are measured at it", () => {
    const plain = lay("Sometimes").lines[0].width;
    expect(lay("[size=200%]Sometimes[/size]").lines[0].width).toBeCloseTo(plain * 2, 6);
    expect(lay("[size=50%]Sometimes[/size]").lines[0].width).toBeCloseTo(plain / 2, 6);
  });

  test("make their line taller, and only theirs", () => {
    const plain = lay("First\nsecond\nthird").lines.map((line) => line.baseline);
    const big = lay("[size=200%]First[/size]\nsecond\nthird").lines.map((line) => line.baseline);
    const plainGap = plain[2] - plain[1];
    // The gap after the big line is wider; the one between the plain lines is as it was
    expect(big[1] - big[0]).toBeGreaterThan(plainGap + 5);
    expect(big[2] - big[1]).toBeCloseTo(plainGap, 0);
    // Set all as large, every gap would be
    const allBig = lay("[size=200%]First\nsecond\nthird[/size]").lines.map((line) => line.baseline);
    expect(allBig[2] - allBig[1]).toBeCloseTo(plainGap * 2, 0);
  });

  test("share the baseline of the line they are on", () => {
    const area = wide();
    const layout = lay("[size=50%]HI[/size] HI [size=200%]HI[/size]", {}, area);
    expect(layout.lines).toHaveLength(1);
    const paths = typesetter.paths(layout, area)!;
    // The large run reaches as far below the line's baseline as the same letters at that size do on their own line
    const alone = lay("HI", { font_size: 60 }, area);
    const below = typesetter.paths(alone, area)!.bounds.y2 - alone.lines[0].baseline;
    expect(paths.bounds.y2 - layout.lines[0].baseline).toBeCloseTo(below, 3);
    expect(layout.lines[0].baseline - paths.bounds.y1).toBeGreaterThan(30 * 2 * 0.6);
  });

  test("are against the size the fit chooses: text twice as large all through fits at about half the size", () => {
    const area = rectArea({ x: 0, y: 0, w: 300, h: 200 }, false);
    const plain = typesetter.layout("Are you sure about this?", area, 80);
    const doubled = typesetter.layout("[size=200%]Are you sure about this?[/size]", area, 80);
    expect(plain.fits && doubled.fits).toBe(true);
    expect(plain.fontSize).toBeLessThan(80);
    expect(Math.abs(doubled.fontSize * 2 - plain.fontSize)).toBeLessThanOrEqual(2);
  });

  test("are fitted as tall as each line really is, not every line as tall as the largest run", () => {
    // 66 + 33 + 33 pixels of lines: as three rows of 66 they would be 198, and overflow
    const area = rectArea({ x: 0, y: 0, w: 900, h: 150 }, false);
    const style = { font_size: 30 };
    const layout = typesetter.layout("[size=200%]First[/size]\nsecond\nthird", area, 40, style);
    expect(layout.fits).toBe(true);
    expect(layout.lines.map((line) => line.text)).toEqual(["FIRST", "SECOND", "THIRD"]);
    const paths = typesetter.paths(layout, area, style)!;
    expect(paths.bounds.y1).toBeGreaterThanOrEqual(0);
    expect(paths.bounds.y2).toBeLessThanOrEqual(area.bound.h);
    expect(paths.bounds.x1).toBeGreaterThanOrEqual(0);
    expect(paths.bounds.x2).toBeLessThanOrEqual(area.bound.w);
    // And at an automatic size, larger than rows as tall as the largest run would allow
    const auto = typesetter.layout("[size=200%]First[/size]\nsecond\nthird", area, 60);
    expect(auto.fits).toBe(true);
    expect(auto.fontSize).toBeGreaterThan(30);
  });

  test("still fit, the block as large as the largest run lets it be", () => {
    const area = rectArea({ x: 0, y: 0, w: 320, h: 260 }, false);
    const result = typesetBlock(typesetter, { id: 1, text: "[b][size=150%]WHAT![/size][/b]\n...\n[i]You[/i] think I know you?", area, style: {} }, { width: 2000, height: 3000 }, 60);
    expect(result?.layout.fits).toBe(true);
    const paths = result!.paths!;
    expect(paths.bounds.y1).toBeGreaterThanOrEqual(0);
    expect(paths.bounds.y2).toBeLessThanOrEqual(area.bound.h);
    expect(paths.bounds.x1).toBeGreaterThanOrEqual(0);
    expect(paths.bounds.x2).toBeLessThanOrEqual(area.bound.w);
  });
});

describe("what a page checks", () => {
  test("a missing glyph is looked for in the words, not the tags", () => {
    expect(typesetter.undrawable("[b]Hello[/b] [size=150%]there[/size]")).toEqual([]);
  });

  test("a missing glyph is looked for in the face that draws its run", async () => {
    // A family whose bold is a font of symbols alone: a letter it lacks is missing in a bold run, and only there
    const buffers = await loadFonts((name) => Bun.file(FONT_FILES[name]).arrayBuffer());
    const own = Typesetter.fromBuffers(buffers);
    own.addFont("Family-Regular.ttf", buffers.regular);
    own.addFont("Family-Bold.ttf", buffers.symbols);
    const style: TextStyle = { font: "Family-Regular.ttf" };
    expect(own.undrawable("Ab", style)).toEqual([]);
    expect(own.undrawable("[b]Ab[/b]", style)).toEqual(["A", "B"]);
    expect(own.undrawable("[b]Ab[/b]", { ...style, uppercase: false })).toEqual(["A", "b"]);
  });
});

describe("an installed font's family", () => {
  test("a fonts folder that can't be listed still loads the fonts asked for", async () => {
    const previous = Bun.env.FONTS_DIR;
    // A file where the folder should be: listing it fails with something other than "no such folder"
    const file = join(env.DATA_DIR, `fonts-${crypto.randomUUID()}.txt`);
    await Bun.write(file, "not a folder");
    try {
      Bun.env.FONTS_DIR = file;
      const loaded = await getTypesetter(["Nowhere-Regular.ttf"]);
      expect(loaded.hasFont("Nowhere-Regular.ttf")).toBe(false);
    } finally {
      if (previous === undefined) delete Bun.env.FONTS_DIR;
      else Bun.env.FONTS_DIR = previous;
      await rm(file, { force: true });
    }
  });
});

describe("a line break tag in the lettering", () => {
  test("[br] letters exactly as a typed line break", () => {
    const tagged = lay("WHAT![br]YOU THINK I KNOW YOU?");
    const typed = lay("WHAT!\nYOU THINK I KNOW YOU?");
    expect(tagged.lines.map((line) => line.text)).toEqual(typed.lines.map((line) => line.text));
    expect(tagged.lines[0]?.text).toBe("WHAT!");
  });

  test("each [br] counts: two in a row leave a blank line, where typed newlines count as one", () => {
    expect(lay("ONE[br][br]TWO").lines.map((line) => line.text)).toEqual(["ONE", "", "TWO"]);
    expect(lay("ONE[br][br][br]TWO").lines.map((line) => line.text)).toEqual(["ONE", "", "", "TWO"]);
    expect(lay("ONE\n\nTWO").lines.map((line) => line.text)).toEqual(["ONE", "TWO"]);
    // The blank line takes a line's room: the two lines are further apart than with one break
    const one = lay("ONE[br]TWO").lines, two = lay("ONE[br][br]TWO").lines;
    expect(two[2]!.baseline - two[0]!.baseline).toBeGreaterThan(one[1]!.baseline - one[0]!.baseline);
  });

  test("a blank line is kept where a word has to be broken to fit, or the block overflows", () => {
    // Narrow enough that SOMETHING is hyphenated: the fitting that breaks words still leaves the blank line its row
    const narrow = rectArea({ x: 0, y: 0, w: 180, h: 400 }, false);
    const lines = lay("SOMETHING[br][br]TWO", {}, narrow).lines.map((line) => line.text);
    expect(lines.at(-1)).toBe("TWO");
    expect(lines.at(-2)).toBe("");
    // Too short for the blank line: it overflows rather than losing it
    const short = lay("SOMETHING[br][br]TWO", {}, rectArea({ x: 0, y: 0, w: 180, h: 120 }, false));
    expect(short.fits).toBe(false);
    expect(short.lines.slice(-2).map((line) => line.text)).toEqual(["", "TWO"]);
  });

  test("stacked, a blank line is an empty column: the words beside it stand further apart", () => {
    const square = rectArea({ x: 0, y: 0, w: 300, h: 300 }, false);
    const spread = (text: string) => {
      const letters = lay(text, { orientation: "stacked" }, square).lines;
      return letters.at(-1)!.x - letters[0]!.x;
    };
    expect(spread("A[br][br]B")).toBeGreaterThan(spread("A[br]B"));
    // …and not at either end
    expect(spread("[br][br]A[br]B[br][br]")).toBeCloseTo(spread("A[br]B"), 5);
  });

  test("blank lines before the text or after it aren't lettered", () => {
    expect(lay("[br][br]ONE[br][br]").lines.map((line) => line.text)).toEqual(["ONE"]);
  });
});
