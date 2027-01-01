/**
 * Asking some of a page's bubbles again: the page's other English goes with the question as settled lines, and a line
 * that says a series' word otherwise than its notes do would be an example for the model to follow over the notes.
 */
import { describe, expect, test } from "bun:test";
import { settledThatAgree } from "@/services/llm-translate";

const line = (place: number, ja: string, en: string) => ({ place, ja, en });

describe("settled lines beside a glossary", () => {
  const renderings = [{ ja: "営業さん", en: "Sales-san" }, { ja: "同期", en: "colleague" }];

  test("a line that says a listed word otherwise is left out; the rest stay", () => {
    const settled = [
      line(1, "営業さんと客先訪問", "Sales Reps and Client Visits"),
      line(2, "今日は晴れ", "It's sunny today"),
      line(3, "営業さんは喋るのが得意", "Sales-san is good at talking"),
      line(4, "同期で集まる", "Getting together as colleagues"),
    ];
    // "colleagues" says "colleague" only inside a longer word, as the glossary check reads it: it is left out too
    expect(settledThatAgree(settled, renderings).map((l) => l.place)).toEqual([2, 3]);
  });

  test("with nothing listed, every line stays", () => {
    const settled = [line(1, "営業さんと客先訪問", "Sales Reps and Client Visits")];
    expect(settledThatAgree(settled, [])).toEqual(settled);
  });
});
