/**
 * The markup a person types into a translation for the lettering (`[b]`, `[i]`, `[size=NN%]`): parsed into runs for
 * the typesetter, stripped for everything that reads the translation as words, and never losing a character typed.
 */
import { describe, expect, test } from "bun:test";
import { EXACT_BREAK, hasRichText, parseRichText, PLAIN_RUN, stripRichText } from "@/shared/rich-text";
import { chooseMember, faceKindOf, familyName, familyOf } from "@/shared/font-family";

const run = (text: string, style: Partial<typeof PLAIN_RUN> = {}) => ({ ...PLAIN_RUN, ...style, text });

describe("parsing", () => {
  test("plain text is one plain run, and empty text none", () => {
    expect(parseRichText("Hello there\nfriend")).toEqual([run("Hello there\nfriend")]);
    expect(parseRichText("")).toEqual([]);
  });

  test("tags make runs, and nest", () => {
    expect(parseRichText("[b][size=150%]WHAT![/size][/b]\n...\n[i]You[/i] think I know you?")).toEqual([
      run("WHAT!", { bold: true, scale: 1.5 }),
      run("\n...\n"),
      run("You", { italic: true }),
      run(" think I know you?"),
    ]);
    expect(parseRichText("[b]bold [i]both[/i] bold[/b]")).toEqual([
      run("bold ", { bold: true }),
      run("both", { bold: true, italic: true }),
      run(" bold", { bold: true }),
    ]);
  });

  test("tags are read in either case, and the innermost size counts", () => {
    expect(parseRichText("[B]a[/b][SIZE=80%]b[size=120%]c[/size]d[/Size]")).toEqual([
      run("a", { bold: true }),
      run("b", { scale: 0.8 }),
      run("c", { scale: 1.2 }),
      run("d", { scale: 0.8 }),
    ]);
  });

  test("a size is held between half and twice the block's", () => {
    expect(parseRichText("[size=10%]a[/size]")).toEqual([run("a", { scale: 0.5 })]);
    expect(parseRichText("[size=500%]a[/size]")).toEqual([run("a", { scale: 2 })]);
    expect(parseRichText("[size=125.5%]a[/size]")).toEqual([run("a", { scale: 1.255 })]);
  });

  test("neighbouring runs lettered alike are one", () => {
    expect(parseRichText("[b]a[/b][b]b[/b]")).toEqual([run("ab", { bold: true })]);
    expect(parseRichText("a[i][/i]b")).toEqual([run("ab")]);
  });
});

describe("what isn't markup is kept as typed", () => {
  test("an open tag never closed, or a close never opened", () => {
    expect(parseRichText("[b]Unclosed")).toEqual([run("[b]Unclosed")]);
    expect(parseRichText("Stray[/i] close")).toEqual([run("Stray[/i] close")]);
  });

  test("tags that cross are all kept as text, none of them half applied", () => {
    // [/b] comes while [i] is open: it, its [b] and the [i] opened inside it are text, and so the [/i] has nothing to close
    expect(parseRichText("[b][i]X[/b][/i]")).toEqual([run("[b][i]X[/b][/i]")]);
    expect(stripRichText("[b][i]X[/b][/i]")).toBe("[b][i]X[/b][/i]");
    // Tags round the crossing still pair
    expect(parseRichText("[size=150%][b][i]X[/b][/i][/size]")).toEqual([run("[b][i]X[/b][/i]", { scale: 1.5 })]);
    // Only a close with something of its name open can cross: a stray one leaves the nesting alone
    expect(parseRichText("[b]a[/i]b[/b]")).toEqual([run("a[/i]b", { bold: true })]);
    expect(parseRichText("[b][i]both[/i] bold[/b]")).toEqual([run("both", { bold: true, italic: true }), run(" bold", { bold: true })]);
  });

  test("a size that isn't a percentage, a value on the wrong tag, and brackets that aren't tags", () => {
    expect(parseRichText("[size=10]WHAT![/size]")).toEqual([run("[size=10]WHAT![/size]")]);
    expect(parseRichText("[size]a[/size]")).toEqual([run("[size]a[/size]")]);
    expect(parseRichText("[b=2]a[/b]")).toEqual([run("[b=2]a[/b]")]);
    expect(parseRichText("[Translator's note] and [u]x[/u]")).toEqual([run("[Translator's note] and [u]x[/u]")]);
  });

  test("nothing but tags that paired is ever taken out", () => {
    const tagsOut = (text: string): string => text.replace(/\[\/?(?:b|i|size(?:=[\d.]+%)?)\]/gi, "");
    for (const text of ["[b]a[i]b[/b]c", "[[b]]x[/b]]", "[size=150%][b]a[/size][/b]", "a[/b][b]b", "[i][i]deep[/i][/i]", "[size=9]x[/size]"]) {
      const kept = parseRichText(text).map((r) => r.text).join("");
      // What is left once every tag-like piece is gone is the same: no other character was lost or added
      expect([text, tagsOut(kept)]).toEqual([text, tagsOut(text)]);
    }
    expect(parseRichText("[i][i]deep[/i][/i]")).toEqual([run("deep", { italic: true })]);
  });
});

describe("stripping", () => {
  test("the words without their markup; text without tags as it is", () => {
    expect(stripRichText("[b][size=150%]WHAT![/size][/b]\n[i]You[/i] think so?")).toBe("WHAT!\nYou think so?");
    expect(stripRichText("[b]Unclosed")).toBe("[b]Unclosed");
    expect(stripRichText("Plain text.")).toBe("Plain text.");
    expect(stripRichText(null)).toBeNull();
    expect(stripRichText(undefined)).toBeUndefined();
  });

  test("whether text has markup that letters anything differently", () => {
    expect(hasRichText("[b]x[/b]")).toBe(true);
    expect(hasRichText("[b]x")).toBe(false);
    expect(hasRichText("[note]")).toBe(false);
  });
});

describe("font families", () => {
  test("a family is its name without the style words at the end", () => {
    expect(familyName("WildWords-Regular.ttf")).toBe("wildwords");
    expect(familyName("WildWords-BoldItalic.ttf")).toBe("wildwords");
    expect(familyName("Wild Words Bold.otf")).toBe("wild words");
    // A style word inside the name is part of the name
    expect(familyName("Boldonse.ttf")).toBe("boldonse");
    expect(familyName("Bold.ttf")).toBe("bold");
    expect(faceKindOf("WildWords-BoldItalic.ttf")).toEqual({ bold: true, italic: true });
    expect(faceKindOf("WildWords-Oblique.ttf")).toEqual({ bold: false, italic: true });
    expect(faceKindOf("Boldonse.ttf")).toEqual({ bold: false, italic: false });
    expect(familyOf("WildWords-Regular.ttf", ["WildWords-Bold.ttf", "Other-Bold.ttf", "WildWords-Regular.ttf"]))
      .toEqual(["WildWords-Bold.ttf", "WildWords-Regular.ttf"]);
  });

  const regular = { face: "R", kind: { bold: false, italic: false } };
  const bold = { face: "B", kind: { bold: true, italic: false } };
  const italic = { face: "I", kind: { bold: false, italic: true } };

  test("a face the family has is used; one it hasn't is made from the nearest", () => {
    const all = [regular, bold, italic];
    expect(chooseMember(all, regular, { bold: true, italic: false })).toEqual({ face: "B", embolden: false, slant: false });
    expect(chooseMember(all, regular, { bold: false, italic: true })).toEqual({ face: "I", embolden: false, slant: false });
    // No bold italic: the bold, slanted
    expect(chooseMember(all, regular, { bold: true, italic: true })).toEqual({ face: "B", embolden: false, slant: true });
    // Bold over bold is bolder still; italic over italic changes nothing
    expect(chooseMember(all, bold, { bold: true, italic: false })).toEqual({ face: "B", embolden: true, slant: false });
    expect(chooseMember(all, italic, { bold: false, italic: true })).toEqual({ face: "I", embolden: false, slant: false });
    // A font alone makes both
    expect(chooseMember([regular], regular, { bold: true, italic: true })).toEqual({ face: "R", embolden: true, slant: true });
    // Only an italic beside it: bold is the italic thickened
    expect(chooseMember([regular, italic], regular, { bold: true, italic: true })).toEqual({ face: "I", embolden: true, slant: false });
  });

  test("a plain run is the block's own face, even where the family has another of the same kind", () => {
    const twin = { face: "R2", kind: { bold: false, italic: false } };
    expect(chooseMember([twin, regular], regular, { bold: false, italic: false }).face).toBe("R");
  });
});

describe("a line break as a tag", () => {
  test("[br], [br/] and [/br], in any case, are the line break they stand for: exact for the lettering, a newline as text", () => {
    for (const tag of ["[br]", "[BR/]", "[br /]", "[/br]"]) {
      expect(parseRichText(`A${tag}B`)).toEqual([{ ...PLAIN_RUN, text: `A${EXACT_BREAK}B` }]);
      expect(stripRichText(`A${tag}B`)).toBe("A\nB");
    }
    expect(stripRichText("A[br][br]B")).toBe("A\n\nB");
    expect(hasRichText("A[br]B")).toBe(true);
  });

  test("breaks inside other tags keep their style, and [break] isn't one", () => {
    expect(parseRichText("[b]A[br]B[/b]")).toEqual([{ ...PLAIN_RUN, bold: true, text: `A${EXACT_BREAK}B` }]);
    expect(stripRichText("A[break]B")).toBe("A[break]B");
  });
});

describe("a crossing inside other tags", () => {
  test("the close of a tag the crossing made text stays text, and the outer tag still pairs", () => {
    const text = "[b][i][b]X[/i][/b] tail[/b]";
    expect(stripRichText(text)).toBe("[i][b]X[/i][/b] tail");
    expect(parseRichText(text)).toEqual([{ ...PLAIN_RUN, bold: true, text: "[i][b]X[/i][/b] tail" }]);
  });
});
