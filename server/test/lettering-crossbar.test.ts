/**
 * The crossbar I: Anime Ace draws `I` with bars and `i` as the plain capital, and the barred one belongs to the pronoun
 * and to dotted initialisms only. What the line says is unchanged; only the glyphs that draw it are.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { parse } from "opentype.js";
import { letterForms } from "@/shared/lettering-face";
import { FACE_TRAITS, FONT_VARIANTS, rectArea, type TextStyle, Typesetter } from "@/shared/typeset";
import { FONT_FILES } from "@/services/typeset-service";

let typesetter: Typesetter;

beforeAll(async () => {
  const [regular, bold, italic] = await Promise.all(FONT_VARIANTS.map((variant) => Bun.file(FONT_FILES[variant]).arrayBuffer()));
  typesetter = Typesetter.fromBuffers({ regular, bold, italic });
});

const forms = (word: string) => letterForms(word, { plainI: "i" });

describe("which I is barred", () => {
  test.each(["I", "I'M", "I'LL", "I'D", "I'VE", "I’M", "I’LL", "I'D'VE", "I'MMM"])("the pronoun: %s", (word) => {
    expect(forms(word)).toBe(word);
  });

  test.each(["\"I", "(I)", "I,", "I...", "...I", "I?!", "‘I’M", "I--I'LL", "I/WE"])("next to punctuation: %s", (word) => {
    expect(forms(word)).toBe(word);
  });

  test.each(["F.B.I.", "F.B.I", "A.I.", "I.D."])("a dotted initialism: %s", (word) => {
    expect(forms(word)).toBe(word);
  });

  test.each([
    ["THIS", "THiS"], ["IT'S", "iT'S"], ["IF", "iF"], ["KIRITO!", "KiRiTO!"], ["INITIATIVE", "iNiTiATiVE"], ["FBI", "FBi"],
    ["HAWAI'I", "HAWAi'i"],
  ])("any other word has the plain one: %s", (word, expected) => {
    expect(forms(word)).toBe(expected);
  });

  test("a stutter is the pronoun's or the word's, whichever it leads to", () => {
    expect(forms("I-I")).toBe("I-I");
    expect(forms("I-I'M")).toBe("I-I'M");
    expect(forms("I-I-IT'S")).toBe("i-i-iT'S");
    expect(forms("KYAI-I-I!")).toBe("KYAi-i-i!");
    // A dash isn't a stutter: the pronoun was cut off
    expect(forms("I--IT'S")).toBe("I--iT'S");
  });

  test("roman numerals are plain, apart from one that can't be told from the pronoun", () => {
    expect(["II", "III", "IV", "VII", "XIII"].map(forms)).toEqual(["ii", "iii", "iV", "Vii", "Xiii"]);
    expect(forms("I")).toBe("I");
  });

  test("a font that doesn't work that way is left alone", () => {
    expect(letterForms("THIS", {})).toBe("THIS");
  });
});

describe("the bundled fonts", () => {
  test.each([...FONT_VARIANTS])("%s: `I` is barred, and its plain I is a bare stroke as tall as a capital", async (variant) => {
    const font = parse(await Bun.file(FONT_FILES[variant]).arrayBuffer());
    const plainI = FACE_TRAITS[variant].plainI ?? "";
    const barred = font.charToGlyph("I").getBoundingBox(), plain = font.charToGlyph(plainI).getBoundingBox();
    expect(barred.x2 - barred.x1).toBeGreaterThan((plain.x2 - plain.x1) * 1.4);
    // One contour, so no dot over it, and of a capital's height
    expect(font.charToGlyph(plainI).path.commands.filter((c) => c.type === "M")).toHaveLength(1);
    const capital = font.charToGlyph("H").getBoundingBox();
    expect(Math.abs(plain.y2 - capital.y2)).toBeLessThan(font.unitsPerEm * 0.06);
    expect(Math.abs(plain.y1 - capital.y1)).toBeLessThan(font.unitsPerEm * 0.06);
  });
});

describe("laying text out", () => {
  const lay = (text: string, style: TextStyle = {}, w = 900) => typesetter.layout(text, rectArea({ x: 0, y: 0, w, h: 300 }, false), 40, style);

  test("the line still says what it says; only its forms differ, and they are what is measured and drawn", async () => {
    const area = rectArea({ x: 0, y: 0, w: 900, h: 300 }, false);
    const layout = typesetter.layout("This is it", area, 40);
    expect(layout.lines.map((l) => [l.text, l.forms])).toEqual([["THIS IS IT", "THiS iS iT"]]);
    const font = parse(await Bun.file(FONT_FILES.bold).arrayBuffer());
    expect(layout.lines[0].width).toBeCloseTo(font.getAdvanceWidth("THiS iS iT", 40), 3);
    const [line] = layout.lines;
    const expected = font.getPath("THiS iS iT", line.x, line.baseline, 40).getBoundingBox();
    expect(typesetter.paths(layout, area)?.bounds.x2).toBeCloseTo(expected.x2, 3);
  });

  test("text left in the case it was typed in follows the same rule", () => {
    expect(lay("It's what I'm in", { uppercase: false }).lines[0].forms).toBe("it's what I'm in");
  });

  test("a hyphenated word keeps its plain I's on both sides of the break", () => {
    const { lines } = lay("Intimidation", {}, 170);
    expect(lines.map((l) => l.text).join("").replace(/-/g, "")).toBe("INTIMIDATION");
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.forms).toBe(line.text.replaceAll("I", "i"));
  });
});
