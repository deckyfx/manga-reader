/**
 * The shape of a block of lettering: whole sets of line breaks are weighed by the rules comic lettering guides agree on,
 * and a little size is given up for a better one. It still has to fit the bubble, and to keep what was typed.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { LineBreaker, type BlockStyle } from "@/shared/line-breaks";
import { isName } from "@/shared/name-words";
import { rectArea, type TextArea, type TextLayout, type Typesetter, typesetBlock, typesetPage } from "@/shared/typeset";
import { getTypesetter } from "@/services/typeset-service";

let typesetter: Typesetter;

beforeAll(async () => {
  typesetter = await getTypesetter();
});

/** The interior of an oval bubble, with the margin kept clear of its outline. */
function bubble(w: number, h: number): TextArea {
  const area = rectArea({ x: 0, y: 0, w, h }, false);
  const margin = Math.max(4, Math.round(Math.min(w, h) * 0.08));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (((x + 0.5 - w / 2) / (w / 2 - margin)) ** 2 + ((y + 0.5 - h / 2) / (h / 2 - margin)) ** 2 > 1) area.mask[y * w + x] = 0;
    }
  }
  return area;
}

const said = (layout: TextLayout): string => layout.lines.map((line) => line.text).join(" | ");

/** Breaks for words as wide as they have letters, in a round bubble with room to spare unless given less. */
function broken(text: string, lines: number, room = 100, style: Partial<BlockStyle> = {}): string | null {
  const words = text.split(" ");
  const pieces = words.map((word) => ({ text: word, glue: false, startsLine: false, width: word.length }));
  const breaker = new LineBreaker(pieces, 1, { centred: true, typed: false, aspect: 1.2, roundness: 1, lineHeight: 1.5, ...style });
  const best = breaker.best(Array.from({ length: lines }, () => room));
  return best && best.ends.map((end, i) => words.slice(i === 0 ? 0 : best.ends[i - 1], end).join(" ")).join(" | ");
}

describe("the outline", () => {
  test("of two lines, the first is the shorter", () => {
    expect(broken("aaaa bbbb cccc", 2)).toBe("aaaa | bbbb cccc");
    expect(broken("aaaaa bbb cccc dddd", 2)).toBe("aaaaa bbb | cccc dddd");
  });

  test("the first and last of three or more are no longer than those between", () => {
    expect(broken("aaaa bbbb cccc dddd", 3)).toBe("aaaa | bbbb cccc | dddd");
    const lengths = broken("aaa bbb ccc ddd eee fff ggg hhh iii jjj", 4)?.split(" | ").map((line) => line.length) ?? [];
    expect(Math.max(lengths[0], lengths[3])).toBeLessThanOrEqual(Math.max(lengths[1], lengths[2]));
  });

  test("the body is nearly flat, not a diamond", () => {
    const lengths = broken(Array.from({ length: 22 }, () => "aaa").join(" "), 6)?.split(" | ").map((line) => line.length) ?? [];
    const body = lengths.slice(1, -1);
    expect(Math.max(...body) - Math.min(...body)).toBeLessThanOrEqual(4);
  });

  test("text set against one side is a paragraph instead: full lines, and what is left on the last", () => {
    expect(broken("aaaa bbbb cccc dddd eeee", 3, 10, { centred: false })).toBe("aaaa bbbb | cccc dddd | eeee");
  });
});

describe("how it reads", () => {
  test("a line ends where a sentence or a clause does, when it can", () => {
    expect(broken("aaaa. bbbb cc dddd", 2)).toBe("aaaa. | bbbb cc dddd");
    expect(broken("aaa bb, cccc dd eee", 2)).toBe("aaa bb, | cccc dd eee");
  });

  test("no word is left behind a full stop or a comma at the end of a line", () => {
    // By width alone these would be "aaaa bb. cc | …" and "aaaa bb, cc | …"
    for (const mark of [".", ",", "!", "..."]) {
      expect(broken(`aaaa bb${mark} cc dddd eeee`, 2)).toBe(`aaaa bb${mark} | cc dddd eeee`);
    }
  });

  test("a title stays with its name, its full stop ending nothing", () => {
    expect(broken("aaaa Mr. Bbb ccccc ddd", 2)).not.toContain("Mr. |");
  });

  test("a mark is never alone on a line, nor first on one after what it belongs to", () => {
    for (const mark of ["!?", "♥", "..."]) {
      expect(broken(`aaaa bbbb ${mark} cccc dddd`, 3)?.split(" | ").some((line) => line.startsWith(mark))).toBe(false);
      expect(broken(`aaaa bbbbbbb ${mark}`, 2)).toBe(`aaaa | bbbbbbb ${mark}`);
    }
  });

  test("a short word isn't left for the last line when another will go with it", () => {
    expect(broken("aaaaa bbbb ccccc ddd eee him", 3)).toEndWith("eee him");
  });
});

/**
 * Each rule on its own: two sets of lines alike in everything it doesn't look at. Which breaks win is every rule at
 * once, and more than one often asks for the same ones.
 */
describe("what each rule costs", () => {
  /** Lines of `word/width` pieces, the width being the word's length when it isn't given. */
  function cost(lines: string[], style: Partial<BlockStyle> = {}): number {
    const ends: number[] = [];
    const pieces = lines.flatMap((line, i) => {
      const words = line.split(" ").map((word) => {
        const [text, width] = word.split("/");
        return { text, glue: false, startsLine: false, width: width ? Number(width) : text.length };
      });
      ends.push((ends[i - 1] ?? 0) + words.length);
      return words;
    });
    return new LineBreaker(pieces, 1, { centred: true, typed: false, aspect: 1.2, roundness: 1, lineHeight: 1.5, ...style }).cost(ends);
  }

  test("the longer of two lines first", () => {
    expect(cost(["aaaa bbbb", "ccc ddd"])).toBeGreaterThan(cost(["ccc ddd", "aaaa bbbb"]) + 0.3);
  });

  test("a first or last line outside the body", () => {
    expect(cost(["aaaa bbbb", "ccc ddd", "eee fff"])).toBeGreaterThan(cost(["ccc ddd", "aaaa bbbb", "eee fff"]) + 0.3);
    expect(cost(["eee fff", "ccc ddd", "aaaa bbbb"])).toBeGreaterThan(cost(["ccc ddd", "aaaa bbbb", "eee fff"]) + 0.3);
  });

  test("a paragraph's short first line, where its last may be short", () => {
    const full = "aaaa bbbb", short = "c d";
    expect(cost([short, full, full], { centred: false })).toBeGreaterThan(cost([full, full, short], { centred: false }) + 0.3);
  });

  test("a break that isn't after punctuation, against one that is", () => {
    expect(cost(["aaa bbb", "ccc ddd"])).toBeGreaterThan(cost(["aaa bb,", "ccc ddd"]));
    expect(cost(["aaa bb,", "ccc ddd"])).toBeGreaterThan(cost(["aaa bb.", "ccc ddd"]));
  });

  test("a word left behind a comma, and more so behind a full stop", () => {
    expect(cost(["aa, bbb", "ccc ddd"])).toBeGreaterThan(cost(["aaa bbb", "ccc ddd"]) + 0.3);
    expect(cost(["aa. bbb", "ccc ddd"])).toBeGreaterThan(cost(["aa, bbb", "ccc ddd"]) + 0.3);
  });

  test("a line opening with the end of what the one before it said", () => {
    expect(cost(["aaa bbb", "cc, ddd"])).toBeGreaterThan(cost(["aaa bbb", "ccc ddd"]));
    expect(cost(["aaa bbb", "cc. ddd"])).toBeGreaterThan(cost(["aaa bbb", "cc, ddd"]));
  });

  test("a mark alone on a line, or first on one", () => {
    expect(cost(["aaa bbb", "!?!?/4", "ccc ddd"])).toBeGreaterThan(cost(["aaa bbb", "cccc", "ccc ddd"]) + 2);
    expect(cost(["aaa bbb", "♥ ccc"])).toBeGreaterThan(cost(["aaa bbb", "c ccc"]) + 1);
  });

  test("a tiny word with a line of the body to itself", () => {
    expect(cost(["aaa bbb", "the/5", "ccc ddd"])).toBeGreaterThan(cost(["aaa bbb", "there/5", "ccc ddd"]) + 0.3);
  });
});

describe("in a bubble", () => {
  test("the block that was ragged isn't", () => {
    // Was IF | YOU | KEEP THIS | UP, YOU'LL | NEVER BE | ABLE TO | BEAT | HIM. at 30
    const layout = typesetter.layout("If you keep this up, you'll never be able to beat him.", bubble(300, 340), 38);
    expect(said(layout)).toBe("IF YOU | KEEP THIS | UP, YOU'LL | NEVER BE | ABLE TO | BEAT HIM.");
    expect(layout.fontSize).toBeGreaterThanOrEqual(27);
    // At a size with room to spare, it breaks after the comma too
    const roomy = typesetter.layout("If you keep this up, you'll never be able to beat him.", bubble(320, 300), 22);
    expect(said(roomy)).toBe("IF YOU | KEEP THIS UP, | YOU'LL NEVER | BE ABLE TO | BEAT HIM.");
    expect(roomy.fontSize).toBe(22);
  });

  test("size isn't given up for nothing: a block that is well shaped at the largest that fits stays there", () => {
    const layout = typesetter.layout("What are you doing here?", bubble(240, 240), 38);
    expect(said(layout)).toBe("WHAT | ARE YOU | DOING | HERE?");
    expect(layout.fontSize).toBe(layout.largestFit);
    // Three lines at 23 would be the neater block here, but not by enough for a seventh of the size
    const narration = typesetter.layout("Ten years ago, the village of Hinamizawa vanished overnight.", rectArea({ x: 0, y: 0, w: 460, h: 120 }, false), 38);
    expect([narration.fontSize, narration.largestFit]).toEqual([27, 27]);
  });

  test("an outline is whole at every size", () => {
    // Some of these put a coordinate a hair over a whole number, which opentype.js writes as NaN
    for (let size = 10; size <= 60; size++) {
      const area = bubble(300, 220);
      expect([size, typesetter.paths(typesetter.layout("Good morning, everyone!", area, size), area)?.d.includes("NaN")]).toEqual([size, false]);
    }
  });

  test("a dash or trailing dots inside a word are somewhere to break", () => {
    expect(said(typesetter.layout("Wait—are you sure?", bubble(170, 220), 30))).toStartWith("WAIT-- | ARE");
    expect(said(typesetter.layout("Well...maybe", bubble(170, 220), 30))).toBe("WELL... | MAYBE");
  });

  test("a narration box takes lines as wide as they come, a bubble stacks the same words", () => {
    // The box is as it is found on a page: with a margin kept clear inside its border, which doesn't make it round
    const box = rectArea({ x: 0, y: 0, w: 500, h: 200 }, false);
    for (let i = 0; i < box.mask.length; i++) {
      const x = i % 500, y = Math.floor(i / 500);
      if (x < 16 || y < 16 || x >= 484 || y >= 184) box.mask[i] = 0;
    }
    expect(typesetter.layout("The next morning", box, 24).lines).toHaveLength(1);
    expect(typesetter.layout("The next morning", bubble(500, 200), 24).lines.length).toBeGreaterThan(1);
  });

  test("typed breaks are kept, and the lines between them aren't broken again for looks", () => {
    // Left to itself this would be a stack; typed, it is the letterer's to decide, however lopsided
    expect(said(typesetter.layout("Hello there my friend\nbye", bubble(500, 300), 24))).toBe("HELLO THERE MY FRIEND | BYE");
  });

  const TEXTS = [
    "If you keep this up, you'll never be able to beat him.", "I-I'm sorry! It's my fault, isn't it?", "Huh?!", "Unbelievable! Extraordinary!",
    "Takahashi-san, I think I left my umbrella at the station.", "Wait—are you telling me he's still alive?", "One\nTwo\nThree four five six",
  ];
  const AREAS = [[90, 110], [140, 160], [150, 400], [240, 240], [320, 180], [420, 400]].flatMap(([w, h]) => [bubble(w, h), rectArea({ x: 0, y: 0, w, h }, false)]);

  /** The smallest bubble can't hold the two longest texts, hyphens and all. */
  const OVERFLOWS = [TEXTS[0], TEXTS[4]].map((text) => ({ text, area: AREAS[0] }));

  /** Whether a pixel is one text may be on. Off the side of the area isn't, whatever the next row of its mask says. */
  const isInside = ({ bound, mask }: TextArea, x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < bound.w && y < bound.h && mask[y * bound.w + x] === 1;

  test("a pixel past the side of an area isn't one of the next row's", () => {
    const area = rectArea({ x: 0, y: 0, w: 10, h: 4 }, false);
    expect([[0, 0], [9, 3], [10, 0], [-1, 1], [0, 4], [0, -1]].map(([x, y]) => isInside(area, x, y))).toEqual([true, true, false, false, false, false]);
  });

  test("text too long for its bubble at the smallest size keeps every word, spilling over evenly, and says so", () => {
    for (const { text, area } of OVERFLOWS) {
      const layout = typesetter.layout(text, area, 60);
      expect([layout.fits, layout.fontSize]).toEqual([false, 10]);
      expect(layout.lines.map((line) => line.text).join(" ")).toBe(text.toUpperCase());
      for (const line of layout.lines) expect(line.x + line.width / 2).toBeCloseTo(area.bound.w / 2, 5);
    }
  });

  test("every line stays inside the shape, at no less than a little under the largest size that fits", () => {
    for (const text of TEXTS) {
      for (const area of AREAS) {
        const layout = typesetter.layout(text, area, 60);
        // There is no size these go at; what is done with them then is below
        if (OVERFLOWS.some((o) => o.text === text && o.area === area)) continue;
        expect([text, area.bound.w, area.bound.h, layout.fits]).toEqual([text, area.bound.w, area.bound.h, true]);
        expect(layout.fontSize).toBeLessThanOrEqual(layout.largestFit);
        expect(layout.fontSize).toBeGreaterThanOrEqual(Math.floor(layout.largestFit * 0.85));
        for (const line of layout.lines) {
          for (const x of [Math.ceil(line.x), Math.floor(line.x + line.width) - 1]) {
            for (const y of [line.baseline, line.baseline - layout.fontSize * 0.7]) {
              expect([text, line.text, x, y, isInside(area, x, Math.round(y))]).toEqual([text, line.text, x, y, true]);
            }
          }
        }
      }
    }
  });

  test("size is given up for looks once: the page's shared size comes from what fitted, and a block is laid out once at it", () => {
    for (const text of TEXTS) {
      for (const area of AREAS) {
        const layout = typesetter.layout(text, area, 60);
        const page = { width: 2400, height: 2400 };
        expect(typesetBlock(typesetter, { id: 1, text, area, style: {} }, page, 60)?.layout).toEqual(layout);
        const { pageFontSize, blocks: [block] } = typesetPage(typesetter, [{ id: 1, text, area, style: {} }], page);
        expect(pageFontSize).toBe(layout.largestFit);
        expect(block.layout).toEqual(typesetter.layout(text, area, layout.largestFit));
      }
    }
  });

  /** Pieces of these widths, with a space of 1 between them unless they are glued. */
  const breakerOf = (widths: number[], glue = false, space = 1): LineBreaker => new LineBreaker(
    widths.map((width, i) => ({ text: "a".repeat(width), glue: glue && i > 0, startsLine: false, width })), space,
    { centred: true, typed: false, aspect: 1, roundness: 1, lineHeight: 1.5 },
  );

  test("room in the last row is used even when the first ones could take everything", () => {
    // Two rows would hold it all, but three is what there is: every row has to get something
    expect(breakerOf([2, 2, 2]).fits([5, 5, 5])).toBe(true);
    expect(breakerOf([2, 2, 2]).fits([5, 5, 1])).toBe(false);
    expect(breakerOf([2, 2, 2]).fits([5, 1])).toBe(false);
  });

  test("text fits past a row too narrow for the word that filling the ones above would leave there", () => {
    // Filled, the first row takes both threes and leaves the eight for a row of three. 3 | 3 | 8 3 goes
    expect(breakerOf([3, 3, 8, 3]).fits([7, 3, 12])).toBe(true);
    expect(breakerOf([3, 3, 8, 3]).fits([7, 3, 11])).toBe(false);
  });

  test("what is said to fit can be broken, and what can't be isn't", () => {
    const rows = [3, 5, 8, 12];
    for (const a of rows) for (const b of rows) for (const c of rows) {
      for (const widths of [[3, 3, 8, 3], [2, 5, 2, 5], [8, 1, 1, 1], [1, 1, 1, 8], [5, 3, 3, 5, 2]]) {
        const breaker = breakerOf(widths);
        expect([widths, a, b, c, breaker.fits([a, b, c])]).toEqual([widths, a, b, c, breaker.best([a, b, c]) !== null]);
      }
    }
  });

  test("glued pieces have no spaces to lose at a break, and are weighed like any others", () => {
    const pieces = ["aa,", "aa", "aa", "aa,"].map((text, i) => ({ text, glue: i > 0, startsLine: false, width: text.length }));
    // A space as wide as two words: taken off for breaks that drop none, there would be no text left to shape
    const breaker = new LineBreaker(pieces, 6, { centred: true, typed: false, aspect: 1.2, roundness: 1, lineHeight: 1.5 });
    expect(breaker.best([100, 100])?.ends).toEqual([1, 4]);
  });

  test("text of no width at all still has its breaks", () => {
    expect(breakerOf([0, 0], true).best([5, 5])?.ends).toEqual([1, 2]);
  });
});

describe("hyphens", () => {
  const hyphens = (layout: TextLayout): number => layout.lines.filter((line, i) => line.text.endsWith("-") && i < layout.lines.length - 1).length;

  test("none when the word fits whole at a size not far off", () => {
    // Was ARE | YOU | SERI- | OUS? at 20
    const layout = typesetter.layout("Are you serious?", bubble(130, 150), 24);
    expect([said(layout), layout.fontSize]).toEqual(["ARE YOU | SERIOUS?", 15]);
  });

  test("but one rather than lettering much smaller than it could be", () => {
    // Whole, the word would fit at 17
    const layout = typesetter.layout("Are you serious?", bubble(150, 170), 38);
    expect([said(layout), layout.fontSize]).toEqual(["ARE | YOU | SERI- | OUS?", 23]);
  });

  test("sooner where the lettering would end up small: there is less of it to give up", () => {
    // Whole, 13 of 17: the share that was worth it at 15 of 20 above
    const layout = typesetter.layout("Are you serious?", bubble(110, 130), 24);
    expect([said(layout), layout.fontSize]).toEqual(["ARE | YOU | SERI- | OUS?", 17]);
  });

  test("looks don't take a block below what its hyphens could: the two losses don't add up", () => {
    // I'M NOT | INTERESTED IN YOUR | ENTERTAINMENT! is the neater block, at 16 of the 24 a hyphen would give
    const layout = typesetter.layout("I'm not interested in your entertainment!", bubble(270, 240), 24);
    expect([said(layout), layout.fontSize]).toEqual(["I'M NOT | INTERESTED | IN YOUR | ENTERTAINMENT!", 18]);
  });

  test("two are weighed against each other, not taken as the lines happen to fill", () => {
    // Filled line by line it would be EXTRAOR- | DINARY
    expect(said(typesetter.layout("Extraordinary circumstances!", bubble(100, 130), 24))).toBe("EXTRA- | ORDINARY | CIRCUM- | STANCES!");
  });

  test("one before two, unless one costs as much", () => {
    // Was UNBE- | LIEV- | ABLE! in both, at 23 and 21
    const wide = typesetter.layout("Unbelievable!", bubble(180, 120), 24);
    expect([said(wide), wide.fontSize]).toEqual(["UNBE- | LIEVABLE!", 21]);
    const narrow = typesetter.layout("Unbelievable!", bubble(130, 160), 24);
    expect([said(narrow), narrow.fontSize]).toEqual(["UNBE- | LIEV- | ABLE!", 21]);
  });

  test("an ordinary word before a name, and a name only rather than lettering much too small", () => {
    // Whole, the first is a little smaller than it could be; the second would be 14 instead of 24
    expect(hyphens(typesetter.layout("Takahashi", bubble(280, 375), 38))).toBe(0);
    expect(hyphens(typesetter.layout("Shirayuki!", bubble(130, 150), 24))).toBe(1);
    const mixed = said(typesetter.layout("Ryuunosuke and Kirigaya are unstoppable", bubble(271, 338), 38));
    expect(mixed).toContain("RYUUNOSUKE");
    expect(mixed).toContain("UNSTOP- | PABLE");
    expect(said(typesetter.layout("Takahashi-san, I think I left my umbrella at the station.", bubble(200, 380), 38))).toStartWith("TAKAHASHI- | SAN,");
  });

  test("at a point that leaves two real halves, when there is a choice", () => {
    // By the outline alone it would be MYS- | TERIOUS
    expect(said(typesetter.layout("Mysterious conversation", bubble(120, 170), 30))).toBe("MYSTE- | RIOUS | CONVER- | SATION");
  });

  test("the fewest hyphens never cost a block more than a quarter of the size any breaks would give it", () => {
    for (const text of ["Unbelievable!", "Are you serious?", "Shirayuki!", "Congratulations, everyone!", "Good morning, Nakamura-kun!", "Half-hearted fool!"]) {
      for (const area of [[90, 120], [110, 160], [130, 150], [150, 190], [180, 120], [230, 300]].map(([w, h]) => bubble(w, h))) {
        const layout = typesetter.layout(text, area, 38);
        // A fixed size takes whatever breaks it needs
        let freest = 38;
        while (freest > layout.largestFit && !typesetter.layout(text, area, 38, { font_size: freest }).fits) freest--;
        expect([text, area.bound.w, layout.fontSize >= Math.ceil(freest * 0.75)]).toEqual([text, area.bound.w, true]);
      }
    }
  });

  test("nor where the break that would do it is at the end of a line another word begins", () => {
    // Whole, each is in three lines: 20 of 30, and 17 of 25. Filling the lines never comes to these breaks
    const box = (w: number, h: number): TextArea => rectArea({ x: 0, y: 0, w, h }, false);
    for (const [text, area] of [["Your long-forgotten promise", box(263, 101)], ["That short-tempered swordsman again", box(242, 116)]] as const) {
      const layout = typesetter.layout(text, area, 38);
      let freest = 38;
      while (!typesetter.layout(text, area, 38, { font_size: freest }).fits) freest--;
      expect([text, layout.fontSize >= Math.ceil(freest * 0.75)]).toEqual([text, true]);
    }
    // Neither does a block settled by its whole words lose a share for its looks on top: 16 of 24
    const wide = typesetter.layout("Your long-forgotten promise", box(310, 55), 24);
    expect(wide.fontSize).toBeGreaterThanOrEqual(18);
  });

  test("a word with a hyphen of its own breaks there, but a stutter doesn't", () => {
    expect(said(typesetter.layout("Half-hearted", bubble(160, 200), 38))).toBe("HALF- | HEARTED");
    expect(said(typesetter.layout("Wha-what?!", bubble(160, 200), 38))).toBe("WHA-WHAT?!");
    // As typed, too, where its two halves differ in case
    expect(said(typesetter.layout("Sor-sorry", rectArea({ x: 0, y: 0, w: 64, h: 200 }, false), 30, { uppercase: false }))).toBe("Sor-sorry");
  });

  test("also where filling the lines wouldn't come to it: the word would fit whole on a line of its own", () => {
    const widthOf = (text: string): number => typesetter.layout(text, rectArea({ x: 0, y: 0, w: 2000, h: 60 }, false), 20, { font_size: 20 }).lines[0].width;
    // Room for two lines, each a little short of two whole words
    const w = Math.ceil(Math.max(widthOf("Aaaaaa abc-"), widthOf("def bbbbbb"))) + 1;
    const layout = typesetter.layout("Aaaaaa abc-def bbbbbb", rectArea({ x: 0, y: 0, w, h: 45 }, false), 20, { font_size: 20 });
    expect([layout.fits, said(layout)]).toEqual([true, "AAAAAA ABC- | DEF BBBBBB"]);
  });

  test("anything rather than overflow: a fixed size that takes two hyphens, or one in a name, gets them", () => {
    const layout = typesetter.layout("Unbelievable!", bubble(120, 190), 38, { font_size: 20 });
    expect(layout.fits).toBe(true);
    expect(hyphens(layout)).toBe(2);
    expect(typesetter.layout("Shirayuki", bubble(130, 190), 38, { font_size: 22 }).fits).toBe(true);
    // Only with the bottom row left empty
    expect(typesetter.layout("Are you serious?", bubble(110, 170), 38, { font_size: 20 }).fits).toBe(true);
  });
});

/** Counted, not timed: what is tried is what a long text or a tall area used to multiply. */
describe("text far longer, or an area far taller, than a bubble's", () => {
  const fitsSpy = spyOn(LineBreaker.prototype, "fits"), bestSpy = spyOn(LineBreaker.prototype, "best");
  const calls = (text: string, w: number, h: number, size: number): { fits: number; best: number; layout: TextLayout } => {
    fitsSpy.mockClear();
    bestSpy.mockClear();
    const layout = typesetter.layout(text, rectArea({ x: 0, y: 0, w, h }, false), size);
    return { fits: fitsSpy.mock.calls.length, best: bestSpy.mock.calls.length, layout };
  };
  afterAll(() => {
    fitsSpy.mockRestore();
    bestSpy.mockRestore();
  });

  /** 78 words, with some seventy places for a hyphen: 2,500 pairs of them. */
  const LONG = "We were walking through the abandoned neighbourhood when somebody mentioned the investigation, and suddenly everything I had remembered about that conversation became extraordinarily important to understand. ".repeat(3);

  test("one word is only ever tried on one line, however many the area has room for", () => {
    const { fits, best, layout } = calls("Huh?!", 300, 4000, 60);
    expect(layout.lines).toHaveLength(1);
    expect(fits).toBe(1);
    // Once for each size its looks may take it down to
    expect(best).toBeLessThanOrEqual(10);
  });

  test("nor is text tried on fewer lines than would hold it, or on many more than it needs", () => {
    const { fits, best, layout } = calls("This is a good deal of text for a thin bubble, so there is a lot of it.", 100, 900, 16);
    expect(layout.lines.length).toBeGreaterThan(6);
    expect(fits).toBeLessThanOrEqual(6);
    // Eight line counts, at each of the sizes its looks may take it down to
    expect(best).toBeLessThanOrEqual(8 * 4);
  });

  test("a long text has the breaks in its widest words tried, not every pair there is", () => {
    const { fits, layout } = calls(LONG, 130, 1200, 38);
    expect(layout.fits).toBe(true);
    expect(fits).toBeLessThan(40_000);
  });

  test("dialogue has every way of breaking it tried, and so fits where a few wouldn't do", () => {
    const layout = typesetter.layout("Extraordinary circumstances!", bubble(130, 60), 24);
    expect([layout.fits, said(layout)]).toEqual([true, "EXTRAORDI- | NARY CIRCUM- | STANCES!"]);
  });
});

describe("recognising a name", () => {
  const names = (text: string): string[] => {
    const words = text.split(" ");
    return words.filter((_, i) => isName(words, i, text));
  };

  test("by its honorific, by a capital in mid-sentence, here or elsewhere, or by reading as Japanese", () => {
    expect(names("Smith-san! Wait!")).toEqual(["Smith-san!"]);
    expect(names("where is Christopher today")).toEqual(["Christopher"]);
    expect(names("Christopher! Where is Christopher?")).toEqual(["Christopher!", "Christopher?"]);
    expect(names("Shirayuki! Kobayashi!")).toEqual(["Shirayuki!", "Kobayashi!"]);
    expect(names("SHIRAYUKI IS UNBELIEVABLE")).toContain("SHIRAYUKI");
  });

  test("romanised Japanese is told whatever the length of its vowels, and wherever its lone n's are", () => {
    for (const name of ["Shinya", "Kenya", "Jun'ichi", "Shin'ō", "Shinnosuke", "Nyanko", "Kon'nichiwa", "Ryūnosuke"]) expect([name, names(`${name}!`)]).toEqual([name, [`${name}!`]]);
  });

  test("a long run of any syllable is given up on at once, not in every way it might divide", () => {
    const onsets = ["", ..."kgmrnpbtdszhjyw", "ts", "f", "sh", "ch", "kk", "pp", "tt", "ss", "ssh", "tch", ...[..."kgnhbpmr"].map((c) => `${c}y`)];
    const started = performance.now();
    // Twenty-two of them took a third of a second when nya was also an n and a ya, and twice that for each one more
    for (const onset of onsets) for (const vowel of "aiueoāīūēō") {
      const word = `${`${onset}${vowel}`.repeat(22)}x`.toUpperCase();
      expect(isName([word], 0, word)).toBe(false);
    }
    expect(performance.now() - started).toBeLessThan(150);
  });

  test("a title doesn't end the sentence its name is in", () => {
    expect(names("ask Dr. Elizabeth about it")).toContain("Elizabeth");
    expect(names("ask (Mrs. Elizabeth) about it")).toContain("Elizabeth)");
    expect(names("that will do. Understanding is all")).toEqual([]);
  });

  test("a capital that only starts a sentence isn't one", () => {
    // However the text is padded, and whatever the sentence before it ended with
    const padded = "  Understanding this is hard";
    expect(isName(["Understanding", "this", "is", "hard"], 0, padded)).toBe(false);
    expect(names("i love you♥ Understanding that… Absolutely")).toEqual([]);
    expect(names("Unbelievable! Intimidation won't work. Absolutely not.")).toEqual([]);
    expect(names("UNBELIEVABLE INTIMIDATION")).toEqual([]);
  });
});
