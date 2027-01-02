/**
 * Only the language model is told the glossaries, the series' notes and the dictionary's notes: the rule the
 * translator keeps and Settings and the series notes tell people about.
 */
import { describe, expect, test } from "bun:test";
import { takesReference, TRANSLATOR_NAMES, type TranslatorEngine } from "@/shared/engine-reference";

describe("takesReference", () => {
  test("the language model takes them", () => {
    expect(takesReference("llm")).toBe(true);
  });

  test("DeepL, Sugoi and the built-in model take none", () => {
    const others: TranslatorEngine[] = ["deepl", "sugoi", "local"];
    expect(others.filter(takesReference)).toEqual([]);
  });

  test("every engine has a name for the notices", () => {
    expect(Object.keys(TRANSLATOR_NAMES).sort()).toEqual(["deepl", "llm", "local", "sugoi"]);
  });
});
