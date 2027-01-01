/**
 * The check that a line follows the series' notes: a word the glossary or the character sheet gives an English for,
 * said in the Japanese and not in the translation.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { missedRenderings } from "@/shared/page-checks";
import { PageStore } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

describe("missed renderings", () => {
  const renderings = [{ ja: "社畜ちゃん", en: "Shachiku-chan" }, { ja: "社畜", en: "corporate slave" }, { ja: "先輩ちゃん", en: "Senpai-chan" }];

  test("a word said in the Japanese and not rendered in the English is missed; case doesn't matter", () => {
    expect(missedRenderings("社畜ちゃんは今日も", "Company Slave-chan works", renderings)).toEqual([renderings[0]]);
    expect(missedRenderings("社畜ちゃんは今日も", "SHACHIKU-CHAN works", renderings)).toEqual([]);
  });

  test("a listed word inside a longer listed one counts as the longer", () => {
    // 社畜 is inside 社畜ちゃん: the character's name is what is said, not the common word
    expect(missedRenderings("社畜ちゃん", "Shachiku-chan", renderings)).toEqual([]);
  });

  test("a shorter word said by itself as well still counts there", () => {
    expect(missedRenderings("社畜ちゃんは社畜だ", "Shachiku-chan is a slave", renderings)).toEqual([renderings[1]]);
  });

  test("lengths are compared without spaces, as the words are matched", () => {
    const spaced = [{ ja: "社    畜", en: "corporate slave" }, { ja: "社畜ちゃん", en: "Shachiku-chan" }];
    expect(missedRenderings("社畜ちゃん", "Shachiku-chan", spaced)).toEqual([]);
  });

  test("spaces in the Japanese are ignored, and a word not said is no miss", () => {
    expect(missedRenderings("先輩 ちゃん", "the senior", renderings)).toEqual([renderings[2]]);
    expect(missedRenderings("こんにちは", "Hello", renderings)).toEqual([]);
  });
});

describe("the glossary check on a page", () => {
  let cookie = "";
  beforeAll(async () => {
    ({ cookie } = await signedIn("contributor"));
  });

  test("flags a line that ignores its series' character name, and stops once it follows it", async () => {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Shachiku ${crypto.randomUUID()}` }, { cookie });
    const seriesId = series.body.series.id;
    const saved = await call("PUT", `/manage/api/series/${seriesId}/notes`, {
      notes: "",
      characters: [{ ja_name: "社畜ちゃん", en_name: "Shachiku-chan", pronoun: null, speech: null, first_person: null, calls_others: null, note: null }],
      terms: [],
    }, { cookie });
    expect(saved.status).toBe(200);
    const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: "Ch 1", series_id: seriesId }, { cookie });
    const form = new FormData();
    form.append("files", new File([await png("#ffffff", 200, 200)], "1.png"));
    form.append("start_index", "0");
    const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
    const pageId = upload.body.pages.at(-1)!.id;
    const block = (en: string) => ({ id: 1, kind: "text" as const, x: 10, y: 10, w: 80, h: 40, include: true, include_edited: false, source_text: "社畜ちゃんは働く", translated_text: en, translation_edited: false });

    PageStore.writeJob(pageId, { source: "x", width: 200, height: 200, blocks: [block("Company Slave-chan works")] });
    const flagged = await call<{ issues: { check: string; message: string }[] }>("GET", `/studio/api/pages/${pageId}/checks`, undefined, { cookie });
    const issue = flagged.body.issues.find((i) => i.check === "glossary");
    expect(issue?.message).toContain("Shachiku-chan");

    PageStore.writeJob(pageId, { source: "x", width: 200, height: 200, blocks: [block("Shachiku-chan works")] });
    const clear = await call<{ issues: { check: string }[] }>("GET", `/studio/api/pages/${pageId}/checks`, undefined, { cookie });
    expect(clear.body.issues.some((i) => i.check === "glossary")).toBe(false);
  });
});
