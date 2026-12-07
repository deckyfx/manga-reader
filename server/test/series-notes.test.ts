/**
 * What the people translating a series write down for its translator: notes, a character sheet and a glossary, read
 * and replaced as one. What the language model makes of them is in llm-translate.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { briefTokens } from "@/shared/series-brief";
import { SeriesStore } from "@/stores/library-store";
import { call, signedIn } from "./harness";

interface Notes {
  notes: string;
  characters: { ja_name: string; en_name: string; pronoun: string | null; speech: string | null; first_person: string | null; calls_others: string | null; note: string | null }[];
  terms: { ja: string; en: string; note: string | null }[];
}

const newSeries = async (): Promise<number> => (await SeriesStore.insert({ title: `Notes ${crypto.randomUUID()}` })).id;

const sheet = {
  notes: "  Kuro and Mika are siblings.  ",
  characters: [
    { ja_name: "九郎", en_name: "Kuro", pronoun: "he", first_person: "俺", speech: " rough " },
    { ja_name: "美香", en_name: "Mika", pronoun: null, calls_others: "お兄ちゃん for Kuro", note: "" },
  ],
  terms: [{ ja: "魔王", en: "Demon King" }, { ja: "結界", en: "barrier", note: "never ward" }],
};

describe("a series' notes", () => {
  test("are empty until somebody writes them", async () => {
    const { cookie } = await signedIn("contributor");
    const read = await call<Notes>("GET", `/manage/api/series/${await newSeries()}/notes`, undefined, { cookie });
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ notes: "", characters: [], terms: [] });
  });

  test("are saved whole, in the order written, trimmed, with what was left empty as null", async () => {
    const { cookie } = await signedIn("contributor");
    const id = await newSeries();
    const saved = await call<Notes>("PUT", `/manage/api/series/${id}/notes`, sheet, { cookie });
    expect(saved.status).toBe(200);
    const expected: Notes = {
      notes: "Kuro and Mika are siblings.",
      characters: [
        { ja_name: "九郎", en_name: "Kuro", pronoun: "he", speech: "rough", first_person: "俺", calls_others: null, note: null },
        { ja_name: "美香", en_name: "Mika", pronoun: null, speech: null, first_person: null, calls_others: "お兄ちゃん for Kuro", note: null },
      ],
      terms: [{ ja: "魔王", en: "Demon King", note: null }, { ja: "結界", en: "barrier", note: "never ward" }],
    };
    expect(saved.body).toEqual(expected);
    expect((await call<Notes>("GET", `/manage/api/series/${id}/notes`, undefined, { cookie })).body).toEqual(expected);

    // Saving again replaces all of it: a character taken off the sheet is gone
    const again = await call<Notes>("PUT", `/manage/api/series/${id}/notes`, { notes: "", characters: [sheet.characters[1]], terms: [] }, { cookie });
    expect(again.body.characters.map((c) => c.en_name)).toEqual(["Mika"]);
    expect(again.body.terms).toEqual([]);
  });

  test("belong to their series alone, and go with it", async () => {
    const { cookie } = await signedIn("contributor");
    const [one, two] = [await newSeries(), await newSeries()];
    await call("PUT", `/manage/api/series/${one}/notes`, sheet, { cookie });
    expect((await call<Notes>("GET", `/manage/api/series/${two}/notes`, undefined, { cookie })).body.characters).toEqual([]);
    expect((await call("DELETE", `/manage/api/series/${one}`, undefined, { cookie })).status).toBe(200);
    expect((await call("GET", `/manage/api/series/${one}/notes`, undefined, { cookie })).status).toBe(404);
  });

  test("are a contributor's to read and write: not a reader's, nor anybody signed out's", async () => {
    const id = await newSeries();
    const reader = await signedIn("reader");
    const admin = await signedIn("admin");
    expect((await call("GET", `/manage/api/series/${id}/notes`)).status).toBe(401);
    expect((await call("PUT", `/manage/api/series/${id}/notes`, sheet)).status).toBe(401);
    expect((await call("GET", `/manage/api/series/${id}/notes`, undefined, { cookie: reader.cookie })).status).toBe(403);
    expect((await call("PUT", `/manage/api/series/${id}/notes`, sheet, { cookie: reader.cookie })).status).toBe(403);
    expect((await call("PUT", `/manage/api/series/${id}/notes`, sheet, { cookie: admin.cookie })).status).toBe(200);
    // Nothing the reader is served carries them
    const read = await call<object>("GET", `/read/api/series/${id}`, undefined, { cookie: reader.cookie });
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).not.toContain("siblings");
  });

  test("for a series that doesn't exist are a 404", async () => {
    const { cookie } = await signedIn("contributor");
    expect((await call("GET", "/manage/api/series/999999/notes", undefined, { cookie })).status).toBe(404);
    expect((await call("PUT", "/manage/api/series/999999/notes", sheet, { cookie })).status).toBe(404);
  });

  test("refuse a body that says nothing, or a field that isn't one, and keep what they had", async () => {
    const { cookie } = await signedIn("contributor");
    const id = await newSeries();
    await call("PUT", `/manage/api/series/${id}/notes`, sheet, { cookie });
    const put = (body: unknown) => call("PUT", `/manage/api/series/${id}/notes`, body, { cookie });
    expect((await put({})).status).toBe(422);
    expect((await put({ notes: "x" })).status).toBe(422);
    expect((await put({ ...sheet, characters: [{ ja_name: "九郎", en_name: "Kuro", pronoun: "him" }] })).status).toBe(422);
    expect((await put({ ...sheet, characters: [{ ja_name: "", en_name: "Kuro" }] })).status).toBe(422);
    expect((await put({ ...sheet, characters: [{ en_name: "Kuro" }] })).status).toBe(422);
    expect((await put({ ...sheet, terms: [{ ja: "魔王" }] })).status).toBe(422);
    expect((await put({ ...sheet, notes: "x".repeat(4001) })).status).toBe(422);
    const kept = await call<Notes>("GET", `/manage/api/series/${id}/notes`, undefined, { cookie });
    expect(kept.body.characters.map((c) => c.pronoun)).toEqual(["he", null]);
  });

  test("too long to send with every page are refused whole, and say so", async () => {
    const { cookie } = await signedIn("contributor");
    const id = await newSeries();
    await call("PUT", `/manage/api/series/${id}/notes`, sheet, { cookie });
    // Each field within its own limit, all of them together far over what fits beside a page
    const terms = Array.from({ length: 300 }, (_, i) => ({ ja: `用語${i}`, en: `Term ${i}`, note: "n".repeat(300) }));
    const refused = await call<{ error: string }>("PUT", `/manage/api/series/${id}/notes`, { notes: "", characters: [], terms }, { cookie });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatch(/about [\d,]+ tokens, more than the 3,000/);
    expect((await call<Notes>("GET", `/manage/api/series/${id}/notes`, undefined, { cookie })).body.terms).toHaveLength(2);
    // A glossary of a hundred plain terms is nowhere near it
    const plain = Array.from({ length: 100 }, (_, i) => ({ ja: `用語${i}`, en: `Term ${i}` }));
    expect((await call("PUT", `/manage/api/series/${id}/notes`, { notes: "", characters: [], terms: plain }, { cookie })).status).toBe(200);
  });

  test("are measured as they will be kept: rows with no names cost nothing, however long their notes", async () => {
    const { cookie } = await signedIn("contributor");
    const id = await newSeries();
    const nameless = Array.from({ length: 100 }, () => ({ ja_name: " ", en_name: " ", pronoun: null, speech: null, first_person: null, calls_others: null, note: "n".repeat(300) }));
    const terms = Array.from({ length: 300 }, () => ({ ja: " ", en: " ", note: "n".repeat(300) }));
    const body = { notes: "  ", characters: nameless, terms };
    // The editor's count says the same as the server: nothing
    expect(briefTokens(body)).toBe(briefTokens({ notes: "", characters: [], terms: [] }));
    const saved = await call<Notes>("PUT", `/manage/api/series/${id}/notes`, body, { cookie });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ notes: "", characters: [], terms: [] });
  });

  test("leave a pronoun nobody gave as none, rather than the first on the list", async () => {
    const { cookie } = await signedIn("contributor");
    const id = await newSeries();
    const saved = await call<Notes>("PUT", `/manage/api/series/${id}/notes`, { notes: "", characters: [{ ja_name: "誰か", en_name: "Someone" }], terms: [] }, { cookie });
    expect(saved.status).toBe(200);
    expect(saved.body.characters[0]!.pronoun).toBeNull();
  });
});
