/**
 * Glossary entries a text may mean without having them as written (services/glossary-related.ts): another spelling, the
 * other kana, a verb in another form. Looked for with kuromoji's own dictionary, which ships in node_modules.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { analyzeService } from "@/services/analyze-service";
import { forgetRelatedKeys, hiragana, MAX_RELATED, relatedGlossary, type Tokenize } from "@/services/glossary-related";
import type { GlossaryEntry } from "@/shared/glossary";
import { mergeSent } from "@/shared/sent-notes";

const before = Bun.env.KUROMOJI_DICT_DIR;
beforeAll(async () => {
  Bun.env.KUROMOJI_DICT_DIR = join(import.meta.dir, "../node_modules/@patdx/kuromoji/dict");
  if (!analyzeService.ready) await analyzeService.load();
});
afterAll(() => {
  if (before === undefined) delete Bun.env.KUROMOJI_DICT_DIR;
  else Bun.env.KUROMOJI_DICT_DIR = before;
});

const entry = (ja: string, en = "x"): GlossaryEntry => ({ ja, en, note: null });
const words = (found: GlossaryEntry[]): string[] => found.map((e) => e.ja);

describe("entries a text may mean", () => {
  test("another spelling of the same word: 筆下ろし on the page, 筆おろし in the glossary, and the other way round", () => {
    expect(words(relatedGlossary(["昨日の筆下ろし動画"], [entry("筆おろし")], []))).toEqual(["筆おろし"]);
    expect(words(relatedGlossary(["でも昨日の筆おろし動画最高やったな〜"], [entry("筆下ろし")], []))).toEqual(["筆下ろし"]);
  });

  test("the same word in the other kana", () => {
    expect(words(relatedGlossary(["ネコがいる"], [entry("ねこ")], []))).toEqual(["ねこ"]);
  });

  test("a verb in another form than the entry's dictionary form", () => {
    expect(words(relatedGlossary(["ずっと推してるよ"], [entry("推す")], []))).toEqual(["推す"]);
  });

  test("an entry the text has word for word is not a maybe as well", () => {
    const fude = entry("筆おろし");
    expect(relatedGlossary(["昨日の筆おろし動画"], [fude], [fude])).toEqual([]);
  });

  test("a word doesn't begin with a particle", () => {
    // が, read alone, is the whole of the entry's reading; it is a particle here, not the word
    expect(relatedGlossary(["猫が好き"], [entry("ガ")], [])).toEqual([]);
  });

  test(`at most ${MAX_RELATED}, in the order the text has them`, () => {
    // A tokenizer that takes each 、-separated word as a token, read as its katakana: the test is about the cap
    const animals = ["いぬ", "ねこ", "うさぎ", "とり", "さる", "うし", "うま", "ひつじ", "ぶた"];
    const katakana = (text: string) => text.replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
    const tokenize: Tokenize = (text) => text.split("、").filter(Boolean).map((surface) => ({ surface, pos: "名詞", dictionary_form: surface, reading: katakana(surface) }));
    // Written in kanji-less katakana in the glossary, in reverse, so the order found is the text's and not the glossary's
    const glossary = [...animals].reverse().map((ja) => entry(katakana(ja)));
    forgetRelatedKeys();
    expect(words(relatedGlossary([animals.join("、")], glossary, [], tokenize))).toEqual(animals.slice(0, MAX_RELATED).map(katakana));
  });

  test("none without the tokenizer, and nothing fails", () => {
    expect(relatedGlossary(["昨日の筆下ろし動画"], [entry("筆おろし")], [], null)).toEqual([]);
  });

  test("katakana is read as hiragana, and the long-vowel mark stays", () => {
    expect(hiragana("ネコ・ラーメン")).toBe("ねこ・らーめん");
  });
});

describe("each entry's reading", () => {
  /** A tokenizer that counts what it is asked to read: one token per text, read as written. */
  const counting = (): { tokenize: Tokenize; asked: string[] } => {
    const asked: string[] = [];
    return {
      asked,
      tokenize: (text) => {
        asked.push(text);
        return [{ surface: text, pos: "名詞", dictionary_form: text, reading: text }];
      },
    };
  };

  test("is worked out once, and again only for an entry that changed", () => {
    forgetRelatedKeys();
    const { tokenize, asked } = counting();
    relatedGlossary(["ねこ"], [entry("いぬ"), entry("とり")], [], tokenize);
    relatedGlossary(["ねこ"], [entry("いぬ"), entry("とり")], [], tokenize);
    // The text twice, each entry once
    expect(asked).toEqual(["いぬ", "とり", "ねこ", "ねこ"]);

    asked.length = 0;
    relatedGlossary(["ねこ"], [entry("いぬ"), entry("さる")], [], tokenize);
    expect(asked).toEqual(["さる", "ねこ"]);
  });

  test("of an entry no longer in the glossary is forgotten", () => {
    forgetRelatedKeys();
    const { tokenize, asked } = counting();
    relatedGlossary(["ねこ"], [entry("いぬ")], [], tokenize);
    relatedGlossary(["ねこ"], [entry("とり")], [], tokenize);
    asked.length = 0;
    // いぬ was dropped when the glossary no longer had it, so it is read again
    relatedGlossary(["ねこ"], [entry("いぬ")], [], tokenize);
    expect(asked).toEqual(["いぬ", "ねこ"]);
  });
});

describe("what several requests sent between them", () => {
  test("lists an entry once: as certain when any request sent it so, as a maybe only when none did", () => {
    const cat = { ja: "猫", en: "cat", note: null };
    const dog = { ja: "犬", en: "dog", note: null };
    const merged = mergeSent({ glossary: [], dictionary: [], related: [cat, dog] }, { glossary: [cat], dictionary: [] });
    expect(merged).toEqual({ glossary: [cat], dictionary: [], related: [dog] });
    expect(mergeSent({ glossary: [cat], dictionary: [] }, { glossary: [], dictionary: [], related: [cat] })).toEqual({ glossary: [cat], dictionary: [] });
  });
});
