/**
 * The series picker's list (client/lib/series-choice.ts): what it offers for what was typed, in what order, and which
 * line Enter takes.
 */
import { describe, expect, test } from "bun:test";
import { foldTitle, initialActive, seriesOptions, stepActive, type SeriesOption } from "../client/lib/series-choice";

const LIST = [
  { id: 1, title: "Masterpiece Theatre" },
  { id: 2, title: "One Piece" },
  { id: 3, title: "Piece of Cake" },
  { id: 4, title: "Blue Lock" },
];

const titles = (options: SeriesOption[]) =>
  options.map((option) => (option.kind === "series" ? option.title : option.kind === "create" ? `+${option.title}` : "-"));

describe("the list", () => {
  test("nothing typed: No series first, then every series by title", () => {
    expect(titles(seriesOptions(LIST, ""))).toEqual(["-", "Blue Lock", "Masterpiece Theatre", "One Piece", "Piece of Cake"]);
    expect(titles(seriesOptions(LIST, "   "))).toEqual(titles(seriesOptions(LIST, "")));
  });

  test("a title starting with what was typed first, then a word starting with it, then the rest that have it", () => {
    expect(titles(seriesOptions(LIST, "piece"))).toEqual(["Piece of Cake", "One Piece", "Masterpiece Theatre", "+piece"]);
  });

  test("case, width and spacing are ignored", () => {
    expect(titles(seriesOptions(LIST, "ＯＮＥ  piece"))).toEqual(["One Piece"]);
    expect(foldTitle("  Ｂlue   LOCK ")).toBe("blue lock");
  });

  test("Create is offered for a title nobody has, by what was typed with its spaces tidied", () => {
    expect(seriesOptions(LIST, "  Kaiju   No. 8 ")).toEqual([{ kind: "create", title: "Kaiju No. 8" }]);
  });

  test("but not for one a series already has, in any case", () => {
    const options = seriesOptions(LIST, "blue lock");
    expect(options).toEqual([{ kind: "series", id: 4, title: "Blue Lock" }]);
  });
});

describe("the active line", () => {
  test("opened without typing, it is the series chosen, or No series", () => {
    const options = seriesOptions(LIST, "");
    expect(initialActive(options, 2, false)).toBe(3);
    expect(initialActive(options, null, false)).toBe(0);
    // Chosen but not listed (the list is still loading, say): the first line
    expect(initialActive(options, 99, false)).toBe(0);
  });

  test("once something is typed, it is the best match, whatever is chosen", () => {
    expect(initialActive(seriesOptions(LIST, "piece"), 2, true)).toBe(0);
    expect(initialActive([], null, true)).toBe(-1);
  });

  test("the arrows move it one line, stopping at either end", () => {
    expect(stepActive(0, 3, 1)).toBe(1);
    expect(stepActive(2, 3, 1)).toBe(2);
    expect(stepActive(0, 3, -1)).toBe(0);
    expect(stepActive(-1, 3, -1)).toBe(2);
    expect(stepActive(-1, 3, 1)).toBe(0);
    expect(stepActive(0, 0, 1)).toBe(-1);
  });
});
