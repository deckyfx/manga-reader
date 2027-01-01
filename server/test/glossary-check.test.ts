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

describe("renderings as words", () => {
  test("a rendering inside another word isn't said: Ann isn't in cannot", () => {
    const ann = [{ ja: "杏", en: "Ann" }];
    expect(missedRenderings("杏は行けない", "I cannot go.", ann)).toEqual(ann);
    expect(missedRenderings("杏は行けない", "Ann cannot go.", ann)).toEqual([]);
    expect(missedRenderings("杏は行けない", "“Ann!” she cried.", ann)).toEqual([]);
  });

  test("a rendering broken over a line (a typed break, or [br]) is still said", () => {
    const king = [{ ja: "魔王", en: "Demon King" }];
    expect(missedRenderings("魔王だ", "The Demon\nKing is here.", king)).toEqual([]);
    expect(missedRenderings("魔王だ", "The Demon King is here.", king)).toEqual([]);
  });
});

describe("adding one entry to a series' notes", () => {
  let cookie = "";
  beforeAll(async () => {
    ({ cookie } = await signedIn("contributor"));
  });

  test("is added on the server in one go: one already there is told back, replaced when asked, and two at once both stay", async () => {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Entries ${crypto.randomUUID()}` }, { cookie });
    const base = `/manage/api/series/${series.body.series.id}/notes/entry`;
    const added = await call<{ terms: { ja: string; en: string }[] }>("POST", base, { kind: "term", ja: "社畜", en: "corporate slave" }, { cookie });
    expect(added.status).toBe(200);
    expect(added.body.terms).toEqual([expect.objectContaining({ ja: "社畜", en: "corporate slave" })]);

    const clash = await call<{ existing: string }>("POST", base, { kind: "term", ja: "社 畜", en: "wage slave" }, { cookie });
    expect(clash.status).toBe(409);
    expect(clash.body.existing).toBe("corporate slave");
    const replaced = await call<{ terms: { en: string }[] }>("POST", base, { kind: "term", ja: "社畜", en: "wage slave", replace: true }, { cookie });
    expect(replaced.body.terms.map((t) => t.en)).toEqual(["wage slave"]);

    const [a, b] = await Promise.all([
      call("POST", base, { kind: "character", ja: "後輩ちゃん", en: "Kouhai-chan" }, { cookie }),
      call("POST", base, { kind: "character", ja: "先輩ちゃん", en: "Senpai-chan" }, { cookie }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const notes = await call<{ characters: { en_name: string }[] }>("GET", `/manage/api/series/${series.body.series.id}/notes`, undefined, { cookie });
    expect(notes.body.characters.map((c) => c.en_name).sort()).toEqual(["Kouhai-chan", "Senpai-chan"]);

    // Blank once trimmed: refused, and the entry it would have replaced stays
    expect((await call("POST", base, { kind: "term", ja: "社畜", en: "   ", replace: true }, { cookie })).status).toBe(422);
    const kept = await call<{ terms: { en: string }[] }>("GET", `/manage/api/series/${series.body.series.id}/notes`, undefined, { cookie });
    expect(kept.body.terms.map((t) => t.en)).toEqual(["wage slave"]);
  });

  test("replacing a term's English without a note keeps the note it had", async () => {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Noted ${crypto.randomUUID()}` }, { cookie });
    const base = `/manage/api/series/${series.body.series.id}/notes/entry`;
    await call("POST", base, { kind: "term", ja: "社畜", en: "corporate slave", note: "a running joke" }, { cookie });
    const replaced = await call<{ terms: { en: string; note: string | null }[] }>("POST", base, { kind: "term", ja: "社畜", en: "wage slave", replace: true }, { cookie });
    expect(replaced.body.terms).toEqual([expect.objectContaining({ en: "wage slave", note: "a running joke" })]);
  });

  test("is refused past the sheet's own limits, which the whole-sheet save keeps", async () => {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Full ${crypto.randomUUID()}` }, { cookie });
    const id = series.body.series.id;
    const terms = Array.from({ length: 300 }, (_, i) => ({ ja: `語${i}`, en: `w${i}`, note: null }));
    expect((await call("PUT", `/manage/api/series/${id}/notes`, { notes: "", characters: [], terms }, { cookie })).status).toBe(200);
    expect((await call("POST", `/manage/api/series/${id}/notes/entry`, { kind: "term", ja: "語X", en: "x" }, { cookie })).status).toBe(422);
    // Replacing one at the limit is no addition
    expect((await call("POST", `/manage/api/series/${id}/notes/entry`, { kind: "term", ja: "語1", en: "one", replace: true }, { cookie })).status).toBe(200);
  });
});
