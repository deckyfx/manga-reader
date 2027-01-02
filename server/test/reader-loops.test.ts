/**
 * The reader's loops: a run of one character long enough to be the reader repeating itself, and not the emphasis
 * lettering draws on purpose.
 */
import { describe, expect, test } from "bun:test";
import { collapseReaderLoops, LETTER_LOOP, MARK_LOOP, readerLoops } from "@/shared/reader-loops";

describe("a reader loop", () => {
  test("is cut to three of its character, and said with how long it was", () => {
    const read = `名前が似ている「ラブロ${"グ".repeat(66)}`;
    expect(collapseReaderLoops(read)).toEqual({ text: "名前が似ている「ラブログググ", loops: [{ char: "グ", count: 66 }] });
  });

  test("is found as often as it happens, each by itself", () => {
    expect(collapseReaderLoops(`${"あ".repeat(12)}と${"!".repeat(25)}`)).toEqual({ text: "あああと!!!", loops: [{ char: "あ", count: 12 }, { char: "!", count: 25 }] });
  });

  test("is counted in characters, not in what JavaScript stores them as", () => {
    expect(readerLoops("𠮷".repeat(LETTER_LOOP))).toEqual([{ char: "𠮷", count: LETTER_LOOP }]);
  });

  test("isn't the emphasis lettering draws: a scream, a long vowel, dots, exclamations", () => {
    const lettered = ["ああああ", "ぎゃあああああああ", "ゴゴゴゴゴゴゴゴ", `すご${"ー".repeat(15)}い`, "・・・・・・・・・", "…………", "！！！！！！！！！！", "っっっっっっっっ", "♡♡♡♡♡♡♡♡♡♡♡"];
    for (const text of lettered) expect(collapseReaderLoops(text)).toEqual({ text, loops: [] });
  });

  test("starts at ten of a letter and twenty of a stretched mark", () => {
    expect(readerLoops("あ".repeat(LETTER_LOOP - 1))).toEqual([]);
    expect(readerLoops("あ".repeat(LETTER_LOOP))).toHaveLength(1);
    expect(readerLoops("ー".repeat(MARK_LOOP - 1))).toEqual([]);
    expect(readerLoops("ー".repeat(MARK_LOOP))).toHaveLength(1);
  });

  test("isn't a number: digits are left as they are, full-width ones too", () => {
    expect(collapseReaderLoops("残高は10000000000円").text).toBe("残高は10000000000円");
    expect(readerLoops("１００００００００００")).toEqual([]);
  });

  test("isn't spaces: they are only spacing", () => {
    expect(readerLoops(" ".repeat(40))).toEqual([]);
  });
});
