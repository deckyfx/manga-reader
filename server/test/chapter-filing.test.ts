/**
 * What the "File into chapter" dialog works out from a series (client/lib/chapter-filing.ts): volumes with "No volume"
 * last, the volume it opens on, what a search finds, and the numbers a new chapter or volume starts with.
 */
import { describe, expect, test } from "bun:test";
import {
  NO_VOLUME,
  chapterNumbered,
  latestChapter,
  leadingNumber,
  nextNumber,
  openingGroup,
  searchChapters,
  volumeGroups,
  type FilingChapter,
} from "../client/lib/chapter-filing";

let nextId = 1;
/** A chapter; its place in the series' order follows the order chapters are made in here unless given. */
function ch(number: string | null, title: string, sortOrder = nextId): FilingChapter {
  const id = nextId++;
  return { id, number, title, sort_order: sortOrder, pages: 20 };
}

describe("the volume list", () => {
  test("volumes in the series' order, labelled as the reader labels them, then No volume last", () => {
    const groups = volumeGroups(
      [
        { id: 7, number: "1", title: "Spring", chapters: [ch("1", "A")] },
        { id: 3, number: null, title: "Specials", chapters: [] },
      ],
      [ch("9", "Loose")],
    );
    expect(groups.map((group) => [group.key, group.label, group.chapters.length])).toEqual([
      [7, "Volume 1 · Spring", 1],
      [3, "Specials", 0],
      [NO_VOLUME, "No volume", 1],
    ]);
  });

  test("No volume is left out when it is empty and there are volumes, kept when it is all there is", () => {
    expect(volumeGroups([{ id: 1, number: "1", title: "One", chapters: [ch("1", "A")] }], []).map((group) => group.key)).toEqual([1]);
    expect(volumeGroups([], []).map((group) => group.key)).toEqual([NO_VOLUME]);
  });
});

describe("the latest chapter and the volume opened on", () => {
  test("is the highest number, wherever it is in the order, and the dialog opens on its volume", () => {
    const top = ch("12", "Twelve", 1);
    const groups = volumeGroups(
      [
        { id: 1, number: "1", title: "One", chapters: [ch("1", "First")] },
        { id: 2, number: "2", title: "Two", chapters: [top] },
      ],
      [ch("3", "Three"), ch("Extra", "Bonus")],
    );
    expect(latestChapter(groups)).toBe(top);
    expect(openingGroup(groups)).toBe(2);
  });

  test("reads decimals and a number with a letter after it", () => {
    const half = ch("10.5", "Half");
    expect(latestChapter(volumeGroups([], [ch("10", "Ten"), half, ch("9b", "Nine")]))).toBe(half);
  });

  test("of two with one number, the later in the series' order, whichever is listed first", () => {
    const later = ch("5", "Again", 50);
    const earlier = ch("5", "First", 10);
    expect(latestChapter(volumeGroups([], [later, earlier]))).toBe(later);
    expect(latestChapter(volumeGroups([], [earlier, later]))).toBe(later);
  });

  test("is the last in the series' order when no chapter has a number", () => {
    const last = ch(null, "Last", 99);
    const groups = volumeGroups([{ id: 4, number: null, title: "V", chapters: [last] }], [ch(null, "Earlier", 1)]);
    expect(latestChapter(groups)).toBe(last);
    expect(openingGroup(groups)).toBe(4);
  });

  test("a series without chapters opens on its first volume, or on nothing at all", () => {
    expect(latestChapter(volumeGroups([], []))).toBeNull();
    expect(openingGroup(volumeGroups([{ id: 2, number: "1", title: "Empty", chapters: [] }], []))).toBe(2);
    expect(openingGroup([])).toBeNull();
  });
});

describe("a new chapter's number", () => {
  test("is one past the highest, ignoring what isn't a number and rounding a decimal down first", () => {
    expect(nextNumber(["1", "2", "Extra", "12.5", null, "3"])).toBe("13");
    expect(nextNumber([" 7 ", "07"])).toBe("8");
  });

  test("with no number to go by is one past how many there are", () => {
    expect(nextNumber([])).toBe("1");
    expect(nextNumber(["Extra", null])).toBe("3");
  });

  test("only a leading number counts", () => {
    expect([leadingNumber("12-13"), leadingNumber("Vol 2"), leadingNumber(null), leadingNumber("4a")]).toEqual([12, null, null, 4]);
  });
});

describe("the chapter search", () => {
  const c312 = ch("312", "The last stand");
  const c31 = ch("31", "Beach episode");
  const c3120 = ch("3120", "Far future");
  const stand = ch("7", "Stand by me");
  const groups = volumeGroups([{ id: 1, number: "1", title: "One", chapters: [c31, stand] }], [c312, c3120]);
  const found = (query: string) => searchChapters(groups, query).map((hit) => hit.chapter.id);

  test("finds the chapter by its number first, then numbers starting with it, across every volume", () => {
    expect(found("312")).toEqual([c312.id, c3120.id]);
    expect(found("31")).toEqual([c31.id, c312.id, c3120.id]);
  });

  test("reads ch, chapter and # before a number", () => {
    for (const query of ["ch 312", "Ch.312", "chapter 312", "#312", "３１２"]) expect([query, found(query)[0]]).toEqual([query, c312.id]);
  });

  test("finds titles, case and width ignored, those starting with it first", () => {
    expect(found("STAND")).toEqual([stand.id, c312.id]);
    expect(found("ｂｅａｃｈ")).toEqual([c31.id]);
  });

  test("ranks before the series' order: the number itself, a number starting with it, then titles by where they have it", () => {
    const has = ch("1", "The last stand");
    const starts = ch("2", "Stand up");
    const longer = ch("3120", "Far");
    const exact = ch("312", "Near");
    const ordered = volumeGroups([], [has, starts, longer, exact]);
    expect(searchChapters(ordered, "stand").map((hit) => hit.chapter)).toEqual([starts, has]);
    expect(searchChapters(ordered, "312").map((hit) => hit.chapter)).toEqual([exact, longer]);
  });

  test("says which volume each is in, and finds nothing for nothing typed", () => {
    expect(searchChapters(groups, "beach").map((hit) => hit.group.key)).toEqual([1]);
    expect(searchChapters(groups, "future").map((hit) => hit.group.key)).toEqual([NO_VOLUME]);
    expect(found("  ")).toEqual([]);
    expect(found("nothing like it")).toEqual([]);
  });

  test("a chapter already called by a number is found, width and spaces ignored", () => {
    expect(chapterNumbered(groups, " ３１２ ")).toBe(c312);
    expect(chapterNumbered(groups, "313")).toBeNull();
    expect(chapterNumbered(groups, "")).toBeNull();
  });
});
