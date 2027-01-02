/**
 * Asking some of a page's bubbles again: the page's other English goes with the question as settled lines, and a line
 * that says a series' word otherwise than its notes do would be an example for the model to follow over the notes.
 */
import { describe, expect, test } from "bun:test";
import { renderingsFrom, settledThatAgree } from "@/services/llm-translate";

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

  test("a series' own term wins over the server glossary's for the same word, as it does in the question", () => {
    const series = { notes: "", characters: [], terms: [{ ja: "結界", en: "barrier", note: null }] };
    const renderings = renderingsFrom(series, [{ ja: "結 界", en: "ward", note: null }, { ja: "魔王", en: "Demon King", note: null }]);
    expect(renderings).toEqual([{ ja: "結界", en: "barrier" }, { ja: "魔王", en: "Demon King" }]);
    // So a line that follows the series' term stays, though it doesn't say the server's "ward"
    expect(settledThatAgree([line(1, "結界を張った", "I put up a barrier.")], renderings)).toHaveLength(1);
  });

  test("with nothing listed, every line stays", () => {
    const settled = [line(1, "営業さんと客先訪問", "Sales Reps and Client Visits")];
    expect(settledThatAgree(settled, [])).toEqual(settled);
  });
});
