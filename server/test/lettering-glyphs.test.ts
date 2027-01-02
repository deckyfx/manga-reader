/**
 * Characters Anime Ace has no glyph for: accented letters are its own letters with an accent drawn on, hearts, notes
 * and stars come from a second font, and the rest is written another way. What is measured is what is drawn.
 */
import { describe, expect, test } from "bun:test";
import { parse, Path, type PathCommand } from "opentype.js";
import { LetteringFace, pathData } from "@/shared/lettering-face";
import { FACE_TRAITS, FONT_VARIANTS, type FontVariant, isAsciiPunctuation, pageMaxFontSize, rectArea, typesetPage } from "@/shared/typeset";
import { FONT_FILES, getTypesetter } from "@/services/typeset-service";

const load = async (name: keyof typeof FONT_FILES) => parse(await Bun.file(FONT_FILES[name]).arrayBuffer());
const faceOf = async (variant: FontVariant) =>
  new LetteringFace(await load(variant), FACE_TRAITS[variant], [await load("symbols"), { font: await load("ascii"), covers: isAsciiPunctuation }]);

/** Where `forms` is drawn at 100 px on baseline 0: y grows downwards, so the top of a letter is negative. */
const drawn = (face: LetteringFace, forms: string) => face.path(forms, 0, 0, 100).getBoundingBox();
const outline = (face: LetteringFace, forms: string) => pathData(face.path(forms, 0, 0, 100));

describe.each([...FONT_VARIANTS])("%s", (variant) => {
  test("what the font has is drawn and measured as the font does", async () => {
    const face = await faceOf(variant), font = await load(variant);
    const points = (commands: PathCommand[]) => commands.flatMap((c) => (c.type === "Z" ? [] : [`${c.type} ${Math.round(c.x * 10)} ${Math.round(c.y * 10)}`]));
    // Contours are closed here and not there, where the outline stroke leaves a notch at each one's start.
    // Off the pixel grid, so that no coordinate sits where a last-digit difference would round the other way
    expect(points(face.path("I KNOW, iT'S 42%!?", 0.013, 0.013, 100).commands)).toEqual(points(font.getPath("I KNOW, iT'S 42%!?", 0.013, 0.013, 100).commands));
    expect(face.advance("I KNOW, iT'S 42%!?", 100)).toBeCloseTo(font.getAdvanceWidth("I KNOW, iT'S 42%!?", 100), 6);
  });

  test("an accented letter is the font's own, a little shorter, with the accent above it", async () => {
    const face = await faceOf(variant);
    for (const [accented, plain] of [["É", "E"], ["È", "E"], ["Ê", "E"], ["Ñ", "N"], ["Ō", "O"], ["Ü", "U"], ["Å", "A"], ["Ǎ", "A"]]) {
      const letter = drawn(face, plain), whole = drawn(face, accented);
      expect([accented, whole.y1 < letter.y1]).toEqual([accented, true]);
      // Its accent doesn't reach the line above, a line being 1.1 of the size
      expect([accented, whole.y1 > -110]).toEqual([accented, true]);
      expect(face.advance(accented, 100)).toBeCloseTo(face.advance(plain, 100), 6);
    }
    expect(drawn(face, "Ç").y2).toBeGreaterThan(drawn(face, "C").y2);
  });

  test("an accented I stands on the plain one, with room for an accent wider than it", async () => {
    const face = await faceOf(variant);
    expect(drawn(face, "Í").x2 - drawn(face, "Í").x1).toBeLessThan(drawn(face, "I").x2 - drawn(face, "I").x1);
    expect(face.advance("Ï", 100)).toBeGreaterThan(face.advance("i", 100));
  });

  test("letters the font has only as empty glyphs are drawn too", async () => {
    const face = await faceOf(variant), font = await load(variant);
    for (const char of "ÒÓÔÕ") {
      expect(font.charToGlyphIndex(char)).toBeGreaterThan(0);
      expect(font.charToGlyph(char).path.commands).toHaveLength(0);
      expect(drawn(face, char).y1).toBeLessThan(drawn(face, "O").y1);
    }
  });

  test("hearts, notes and stars come from the second font, level with the capitals", async () => {
    const face = await faceOf(variant);
    const capital = drawn(face, "H");
    for (const char of "♥♡♪♫♬★☆") {
      expect([char, face.has(char)]).toEqual([char, true]);
      const symbol = drawn(face, char);
      expect([char, Math.abs((symbol.y1 + symbol.y2) / 2 - (capital.y1 + capital.y2) / 2) < 8]).toEqual([char, true]);
      expect([char, symbol.y2 - symbol.y1 > 60 && symbol.y2 - symbol.y1 < 115]).toEqual([char, true]);
      // Measured as wide as it is drawn, with a little air on each side
      expect(symbol.x1).toBeGreaterThan(0);
      expect(symbol.x2).toBeLessThan(face.advance(char, 100));
      expect(face.advance(char, 100) - (symbol.x2 - symbol.x1)).toBeLessThan(20);
    }
  });
});

describe("braces and the caret", () => {
  test.each([...FONT_VARIANTS])("%s: braces are real braces, not Anime Ace's emphasis marks, and the caret is drawn", async (variant) => {
    const face = await faceOf(variant), font = await load(variant);
    const capital = drawn(face, "H");
    for (const char of "{}") {
      // Anime Ace has a glyph in the brace's slot, but it is a fan of short strokes: that one isn't what is drawn
      expect(font.charToGlyphIndex(char)).not.toBe(0);
      // (Contours are closed here and not there: see the first test)
      expect(outline(face, char).replaceAll("Z", "")).not.toBe(pathData(font.getPath(char, 0, 0, 100)).replaceAll("Z", ""));
      // A brace reaches above the capitals' top and below their foot, about as tall as a capital and a bit
      const brace = drawn(face, char);
      expect([char, brace.y2 - brace.y1 > (capital.y2 - capital.y1) * 1.05]).toEqual([char, true]);
      expect(face.drawable(`{A}`)).toBe("{A}");
    }
    // The caret Anime Ace lacks: drawn rather than left out, and above the middle of the capitals
    expect(face.drawable("X^2")).toBe("X^2");
    const caret = drawn(face, "^");
    expect(caret.y2).toBeLessThan((capital.y1 + capital.y2) / 2);
  });

  test("the typesetter borrows only ASCII punctuation: the dashes and quotes are still written as stand-ins", async () => {
    const typesetter = await getTypesetter();
    const area = rectArea({ x: 0, y: 0, w: 3000, h: 300 }, false);
    const said = typesetter.layout("WAIT—NO {A} X^2", area, 60).lines.map((line) => line.text).join(" ");
    // (A line may end after the dash)
    expect(said).toContain("WAIT--");
    expect(said).not.toContain("—");
    expect(said).toContain("{A} X^2");
  });

  test("an installed font draws its own braces", async () => {
    // Comic Neue stands in for an installed font: nothing is borrowed from it, so its glyph is what is drawn
    const font = await load("ascii");
    const face = new LetteringFace(font, {}, [await load("symbols")]);
    // Contours are closed here and not there (see the first test)
    expect(outline(face, "{").replaceAll("Z", "")).toBe(pathData(font.getPath("{", 0, 0, 100)).replaceAll("Z", ""));
  });
});

describe("what nothing has a glyph for", () => {
  test("is written another way where there is one", async () => {
    const face = await faceOf("bold");
    expect(face.drawable("Wait—“what”…　no！？")).toBe("Wait--“what”… no!?");
    expect(face.drawable("「Æon」〜 Straße")).toBe("\"AEon\"~ Strasse");
    expect(face.drawable("Love you❤️ la🎵⭐")).toBe("Love you♥ la♪★");
  });

  test("an emoji is left out, but a letter isn't: losing it would lose words", async () => {
    const face = await faceOf("bold");
    expect(face.drawable("Hi😀!")).toBe("Hi!");
    expect(face.drawable("漢 ok")).toBe("漢 ok");
    expect(outline(face, "漢")).not.toBe("");
  });

  test("an accent typed as its own character joins its letter", async () => {
    const face = await faceOf("bold");
    expect(face.drawable("Café")).toBe("Café");
  });

  test("without a second font, a symbol is left out rather than boxed", async () => {
    const face = new LetteringFace(await load("bold"), FACE_TRAITS.bold);
    expect(face.drawable("Love you♥")).toBe("Love you");
    expect(face.drawable("café")).toBe("café");
  });
});

test("a page with hearts and accents is measured on what is drawn", async () => {
  const typesetter = await getTypesetter();
  const area = rectArea({ x: 0, y: 0, w: 900, h: 300 }, false);
  const { blocks } = typesetPage(typesetter, [{ id: 1, text: "Café Pokémon♥", area, style: {} }], { width: 2000, height: 2000 });
  const [block] = blocks;
  expect(block.layout.fontSize).toBe(pageMaxFontSize(2000));
  expect(block.layout.lines.map((l) => l.text)).toEqual(["CAFÉ POKÉMON♥"]);
  const { bounds } = block.paths!;
  expect(Math.abs(bounds.x2 - bounds.x1 - block.layout.lines[0].width)).toBeLessThan(block.layout.fontSize * 0.2);
  // The letters' middle is the area's: a heart measured narrower than it is drawn would push the line off centre
  expect(Math.abs((bounds.x1 + bounds.x2) / 2 - 450)).toBeLessThan(block.layout.fontSize * 0.1);
});

test("a coordinate a hair over a whole number is still a number: past a NaN, a renderer draws nothing", () => {
  const path = new Path();
  path.commands = [{ type: "M", x: 100.00000000000001, y: 2.0000000000000004 }, { type: "Q", x1: -3.00000000000001, y1: 0.126, x: 7, y: 1e-9 }, { type: "Z" }];
  // opentype.js 2.0.0's own toPathData wrote NaN for these (fixed in 2.0.1); ours must never have to rely on that
  expect(pathData(path)).toBe("M100 2Q-3 0.13 7 0Z");
});
