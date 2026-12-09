/**
 * The server's glossary: who may read and change it, one entry per Japanese, and its files (CSV, and the
 * `[{"name", "message"}]` JSON of GalTransl and LinguaGacha) read back as they were written. What the language model is
 * told of it is in dictionary-notes.test.ts, beside the dictionary's notes it shares a budget with.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { db } from "@/db/index";
import { glossaryTerms } from "@/db/schema";
import { ruleFor } from "@/plugins/auth/guard";
import { csvRows, GLOSSARY_EN_MAX, GLOSSARY_JA_MAX, GLOSSARY_MAX_ENTRIES, GLOSSARY_NOTE_MAX, glossaryCsv, glossaryJson, parseGlossaryCsv, parseGlossaryJson } from "@/shared/glossary";
import { GlossaryStore } from "@/stores/glossary-store";
import { app, call, signedIn } from "./harness";
import { SESSION_COOKIE } from "@/services/auth";

const PATH = "/api/settings/glossary";

// Other files share the database, and a glossary entry left behind would go with their pages
afterEach(() => {
  db.delete(glossaryTerms).run();
});

/** The export as it is downloaded: the file's text and how it is sent. */
async function exported(format: "csv" | "json", cookie: string): Promise<{ status: number; type: string; disposition: string; text: string }> {
  const res = await app.handle(new Request(`http://localhost${PATH}/export?format=${format}`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }));
  return { status: res.status, type: res.headers.get("content-type") ?? "", disposition: res.headers.get("content-disposition") ?? "", text: await res.text() };
}

const entriesOf = (body: { entries: { ja: string; en: string; note: string | null }[] }) => body.entries.map(({ ja, en, note }) => ({ ja, en, note }));

describe("who may", () => {
  test("a contributor reads and exports it; only an admin, in a browser, changes it", async () => {
    const { cookie: admin } = await signedIn("admin");
    const { cookie: contributor } = await signedIn("contributor");
    const { cookie: reader } = await signedIn("reader");
    GlossaryStore.add({ ja: "結界", en: "barrier", note: null });
    const id = GlossaryStore.list()[0]!.id;

    expect((await call("GET", PATH, undefined, { cookie: reader })).status).toBe(403);
    expect((await call("GET", PATH, undefined, { cookie: contributor })).status).toBe(200);
    expect((await exported("csv", contributor)).status).toBe(200);

    for (const [method, path, body] of [
      ["POST", PATH, { ja: "魔王", en: "Demon King" }],
      ["PUT", `${PATH}/${id}`, { ja: "結界", en: "ward" }],
      ["DELETE", `${PATH}/${id}`, undefined],
      ["POST", `${PATH}/import`, { format: "csv", text: "魔王,Demon King" }],
    ] as const) {
      expect([method, path, (await call(method, path, body, { cookie: contributor })).status]).toEqual([method, path, 403]);
    }
    expect(entriesOf((await call("GET", PATH, undefined, { cookie: admin })).body)).toEqual([{ ja: "結界", en: "barrier", note: null }]);

    // A key is a tool's: changing what every series is told wants a person
    expect(ruleFor(PATH, "POST")).toEqual({ needs: "admin", sessionOnly: true });
    expect(ruleFor(`${PATH}/import`, "POST")).toEqual({ needs: "admin", sessionOnly: true });
    expect(ruleFor(`${PATH}/1`, "DELETE")).toEqual({ needs: "admin", sessionOnly: true });
    expect(ruleFor(PATH, "GET")).toEqual({ needs: "contributor", sessionOnly: false });
    expect(ruleFor(`${PATH}/export`)).toEqual({ needs: "contributor", sessionOnly: false });
    // The rule for changes is for this area alone: the settings beside it keep their own
    expect(ruleFor("/api/settings", "PATCH")).toEqual({ needs: "contributor", sessionOnly: false });
  });
});

describe("entries", () => {
  test("are added, found, changed and removed; the same Japanese twice is refused", async () => {
    const { cookie } = await signedIn("admin");
    const added = await call("POST", PATH, { ja: " 結界 ", en: "barrier", note: "a magic wall" }, { cookie });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ ja: "結界", en: "barrier", note: "a magic wall" });
    expect((await call("POST", PATH, { ja: "魔王", en: "Demon King" }, { cookie })).status).toBe(201);

    // Tidied first, so a space doesn't make it another word
    const again = await call("POST", PATH, { ja: "結界  ", en: "ward" }, { cookie });
    expect(again.status).toBe(409);
    expect(again.body.error).toContain("結界");

    const searched = await call("GET", `${PATH}?q=wall`, undefined, { cookie });
    expect(entriesOf(searched.body).map((e) => e.ja)).toEqual(["結界"]);
    expect(searched.body.total).toBe(2);
    // LIKE's own characters are only themselves
    expect((await call("GET", `${PATH}?q=%25`, undefined, { cookie })).body.entries).toEqual([]);

    const devil: number = (await call("GET", `${PATH}?q=Demon`, undefined, { cookie })).body.entries[0].id;
    const renamed = await call("PUT", `${PATH}/${devil}`, { ja: "魔王", en: "Demon Lord", note: "" }, { cookie });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ ja: "魔王", en: "Demon Lord", note: null });
    // Changed into a word the glossary has
    expect((await call("PUT", `${PATH}/${devil}`, { ja: "結界", en: "x" }, { cookie })).status).toBe(409);

    expect((await call("DELETE", `${PATH}/${devil}`, undefined, { cookie })).status).toBe(200);
    expect((await call("DELETE", `${PATH}/${devil}`, undefined, { cookie })).status).toBe(404);
    expect((await call("PUT", `${PATH}/${devil}`, { ja: "魔王", en: "x" }, { cookie })).status).toBe(404);
    expect(entriesOf((await call("GET", PATH, undefined, { cookie })).body).map((e) => e.ja)).toEqual(["結界"]);
  });

  test("are held to their lengths, and to something in each name", async () => {
    const { cookie } = await signedIn("admin");
    expect((await call("POST", PATH, { ja: "あ".repeat(101), en: "x" }, { cookie })).status).toBe(422);
    expect((await call("POST", PATH, { ja: "あ", en: "x".repeat(201) }, { cookie })).status).toBe(422);
    expect((await call("POST", PATH, { ja: "あ", en: "x", note: "n".repeat(301) }, { cookie })).status).toBe(422);
    expect((await call("POST", PATH, { ja: "   ", en: "x" }, { cookie })).status).toBe(422);
    expect((await call("POST", PATH, { ja: "あ", en: " \n " }, { cookie })).status).toBe(422);
    expect(GlossaryStore.count()).toBe(0);
  });
});

describe("files", () => {
  const ENTRIES = [
    { ja: "結界", en: 'Barrier, "the sacred one"', note: "said by priests, never by Kuro" },
    { ja: "魔王", en: "Demon King", note: null },
    { ja: "お兄ちゃん", en: "big bro", note: null },
  ];

  for (const format of ["csv", "json"] as const) {
    test(`${format} reads back as it was written`, async () => {
      const { cookie } = await signedIn("admin");
      for (const entry of ENTRIES) GlossaryStore.add(entry);
      const file = await exported(format, cookie);
      expect(file.type).toContain(format === "csv" ? "text/csv" : "application/json");
      expect(file.disposition).toBe(`attachment; filename="glossary.${format}"`);
      const before = entriesOf((await call("GET", PATH, undefined, { cookie })).body);

      db.delete(glossaryTerms).run();
      const imported = await call("POST", `${PATH}/import`, { format, text: file.text }, { cookie });
      expect(imported.status).toBe(200);
      expect(imported.body).toEqual({ added: 3, replaced: 0, skipped: 0 });
      expect(entriesOf((await call("GET", PATH, undefined, { cookie })).body)).toEqual(before);
    });
  }

  test("the JSON is name and message, with the note beside them only when there is one", async () => {
    const { cookie } = await signedIn("admin");
    for (const entry of ENTRIES.slice(0, 2)) GlossaryStore.add(entry);
    expect(JSON.parse((await exported("json", cookie)).text)).toEqual([
      { name: "結界", message: 'Barrier, "the sacred one"', note: "said by priests, never by Kuro" },
      { name: "魔王", message: "Demon King" },
    ]);
    // As GalTransl and LinguaGacha write it, with keys of their own beside
    expect(parseGlossaryJson(JSON.stringify([{ name: "ダリヤ", message: "Dahlia", src: "x" }]))).toEqual({ entries: [{ ja: "ダリヤ", en: "Dahlia", note: null }] });
  });

  test("the CSV never writes a cell a spreadsheet would run as a formula, and reads back to the same values", async () => {
    const { cookie } = await signedIn("admin");
    const risky = [
      { ja: "式", en: "=HYPERLINK(\"http://x.test\",\"x\")", note: "+1" },
      { ja: "さん", en: "-san", note: "@home" },
      { ja: "引用", en: "'=already quoted", note: "''+twice" },
      { ja: "普通", en: "'tis plain", note: "a-b=c" },
    ];
    for (const entry of risky) GlossaryStore.add(entry);
    const file = (await exported("csv", cookie)).text;
    const cells = csvRows(file).slice(1).flatMap((record) => record.cells);
    // Nothing starts a formula; what isn't one is written as it is
    expect(cells.filter((cell) => /^[=+\-@]/.test(cell))).toEqual([]);
    expect(cells).toContain("'-san");
    expect(cells).toContain("''=already quoted");
    expect(cells).toContain("'tis plain");
    expect(cells).toContain("a-b=c");

    db.delete(glossaryTerms).run();
    expect((await call("POST", `${PATH}/import`, { format: "csv", text: file }, { cookie })).status).toBe(200);
    expect(GlossaryStore.list().map(({ ja, en, note }) => ({ ja, en, note }))).toEqual(risky.toSorted((a, b) => (a.ja < b.ja ? -1 : 1)));
  });

  test("the CSV quotes what it has to, and is read with or without its header", () => {
    const csv = glossaryCsv([ENTRIES[0]!]);
    expect(csv).toBe('japanese,english,note\r\n結界,"Barrier, ""the sacred one""","said by priests, never by Kuro"\r\n');
    // Each record with the line it starts on: past a field that runs over two lines, and a blank one
    expect(csvRows('a,"b\nc",d\n\n"e""f",g')).toEqual([{ line: 1, cells: ["a", "b\nc", "d"] }, { line: 4, cells: ['e"f', "g"] }]);
    expect(parseGlossaryCsv("﻿魔王,Demon King\n結界,barrier,a wall")).toEqual({
      entries: [{ ja: "魔王", en: "Demon King", note: null }, { ja: "結界", en: "barrier", note: "a wall" }],
    });
  });

  test("a quoted field never closed is refused, rather than swallowing the rows after it", async () => {
    const { cookie } = await signedIn("admin");
    GlossaryStore.add({ ja: "結界", en: "barrier", note: null });
    const refused = await call("POST", `${PATH}/import`, { format: "csv", text: '結界,"ward\n魔王,Demon King\n', mode: "replace" }, { cookie });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toContain("line 1: the quote opened here is never closed");
    expect(GlossaryStore.list().map(({ ja, en }) => [ja, en])).toEqual([["結界", "barrier"]]);
    // One that is closed may still run over lines
    expect(parseGlossaryCsv('結界,"a\nwall"\n魔王,Demon King')).toEqual({ entries: [{ ja: "結界", en: "a wall", note: null }, { ja: "魔王", en: "Demon King", note: null }] });
  });

  test("a quote inside a field that isn't quoted, or after one that is, is refused rather than joining rows", async () => {
    const { cookie } = await signedIn("admin");
    GlossaryStore.add({ ja: "結界", en: "barrier", note: null });
    for (const text of ['結界,bar"rier\n魔王,Demon" King\n', '結界,"barrier"x\n']) {
      const refused = await call("POST", `${PATH}/import`, { format: "csv", text, mode: "replace" }, { cookie });
      expect([text, refused.status]).toEqual([text, 422]);
      expect(refused.body.error).toContain("line 1:");
    }
    expect(GlossaryStore.list().map(({ ja, en }) => [ja, en])).toEqual([["結界", "barrier"]]);
    // A field that is quoted from its start may hold quotes, doubled
    expect(parseGlossaryCsv('結界,"say ""barrier"""')).toEqual({ entries: [{ ja: "結界", en: 'say "barrier"', note: null }] });
  });

  test("a header is a row naming the columns, not any row starting with JA", () => {
    expect(parseGlossaryCsv("JA,Japan Agricultural Cooperatives\n魔王,Demon King")).toEqual({
      entries: [{ ja: "JA", en: "Japan Agricultural Cooperatives", note: null }, { ja: "魔王", en: "Demon King", note: null }],
    });
    for (const header of ["japanese,english", "ja,en", "Japanese,English,Note", "ja,en,notes", "ja,en,"]) {
      expect([header, parseGlossaryCsv(`${header}\n魔王,Demon King`)]).toEqual([header, { entries: [{ ja: "魔王", en: "Demon King", note: null }] }]);
    }
    // Two words that name columns, with an entry's third field after them, are an entry
    expect(parseGlossaryCsv("ja,en,Japanese for 'en'\n魔王,Demon King")).toEqual({
      entries: [{ ja: "ja", en: "en", note: "Japanese for 'en'" }, { ja: "魔王", en: "Demon King", note: null }],
    });
  });

  test("a file of far too many rows is refused while it is read, a full glossary and its header aren't", () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => `語${i},x`).join("\n");
    expect(parseGlossaryCsv(rows(GLOSSARY_MAX_ENTRIES + 2))).toEqual({ errors: [`the file has more than ${GLOSSARY_MAX_ENTRIES + 1} records, and a glossary holds ${GLOSSARY_MAX_ENTRIES} entries at most`] });
    expect(parseGlossaryCsv(`japanese,english\n${rows(GLOSSARY_MAX_ENTRIES)}`)).toMatchObject({ entries: expect.any(Array) });
    // The same word over and over: refused for its length before any entry is looked at, not for thousands of repeats
    expect(parseGlossaryJson(JSON.stringify(Array.from({ length: GLOSSARY_MAX_ENTRIES + 1 }, () => ({ name: "語", message: "x" }))))).toEqual({
      errors: [`the file has ${GLOSSARY_MAX_ENTRIES + 1} entries, more than the ${GLOSSARY_MAX_ENTRIES} a glossary may hold`],
    });
  });

  test("only an apostrophe the export would have put before a formula's start is taken off", () => {
    expect(parseGlossaryCsv("さん,'-san\nちゃん,''-chan\n夕方,'tis evening\nだめ,don't")).toEqual({
      entries: [
        // What the export writes for -san
        { ja: "さん", en: "-san", note: null },
        // A hand-written apostrophe before a formula's start is written twice
        { ja: "ちゃん", en: "'-chan", note: null },
        { ja: "夕方", en: "'tis evening", note: null },
        { ja: "だめ", en: "don't", note: null },
      ],
    });
  });

  test("a problem is told by the file's own line, past blank lines and fields over several lines", () => {
    expect(parseGlossaryCsv("japanese,english\n\n魔王,\n")).toEqual({ errors: ["line 3: the English is empty"] });
    expect(parseGlossaryCsv('japanese,english,note\n結界,barrier,"a\nwall"\n魔王,\n')).toEqual({ errors: ["line 4: the English is empty"] });
  });

  test("a full glossary at every limit exports to a file that imports again", async () => {
    const { cookie } = await signedIn("admin");
    // Quotes are what grow most in both formats: doubled in CSV, escaped in JSON
    const full = Array.from({ length: GLOSSARY_MAX_ENTRIES }, (_, i) => ({
      ja: `${i}`.padEnd(GLOSSARY_JA_MAX, "語"),
      en: '"'.repeat(GLOSSARY_EN_MAX),
      note: '"'.repeat(GLOSSARY_NOTE_MAX),
    }));
    for (const format of ["csv", "json"] as const) {
      const text = format === "csv" ? glossaryCsv(full) : glossaryJson(full);
      expect(text.length).toBeGreaterThan(2_000_000);
      const imported = await call("POST", `${PATH}/import`, { format, text }, { cookie });
      expect([format, imported.status, imported.body]).toEqual([format, 200, { added: GLOSSARY_MAX_ENTRIES, replaced: 0, skipped: 0 }]);
      db.delete(glossaryTerms).run();
    }
  });

  test("a file with a bad row, or the same word twice, imports nothing", async () => {
    const { cookie } = await signedIn("admin");
    const twice = await call("POST", `${PATH}/import`, { format: "csv", text: "japanese,english\n魔王,Demon King\n結界,barrier\n魔王,Demon Lord" }, { cookie });
    expect(twice.status).toBe(422);
    expect(twice.body.error).toContain("line 4: 「魔王」 is already on line 2");
    const empty = await call("POST", `${PATH}/import`, { format: "json", text: JSON.stringify([{ name: "結界", message: "barrier" }, { name: "魔王" }]) }, { cookie });
    expect(empty.status).toBe(422);
    expect(empty.body.error).toContain("entry 2");
    expect((await call("POST", `${PATH}/import`, { format: "json", text: "{" }, { cookie })).status).toBe(422);
    expect(GlossaryStore.count()).toBe(0);
  });

  test("a word the glossary has is kept, or given the file's English when asked", async () => {
    const { cookie } = await signedIn("admin");
    GlossaryStore.add({ ja: "結界", en: "barrier", note: "kept" });
    const text = "結界,ward\n魔王,Demon King";
    expect((await call("POST", `${PATH}/import`, { format: "csv", text }, { cookie })).body).toEqual({ added: 1, replaced: 0, skipped: 1 });
    expect(GlossaryStore.list().find((e) => e.ja === "結界")).toMatchObject({ en: "barrier", note: "kept" });
    expect((await call("POST", `${PATH}/import`, { format: "csv", text, mode: "replace" }, { cookie })).body).toEqual({ added: 0, replaced: 2, skipped: 0 });
    expect(GlossaryStore.list().map(({ ja, en, note }) => ({ ja, en, note }))).toEqual([
      { ja: "結界", en: "ward", note: null },
      { ja: "魔王", en: "Demon King", note: null },
    ]);
  });
});

describe("matching a page", () => {
  test("finds the entries a page's lines have, in the order they come, across a line break", () => {
    for (const ja of ["魔王", "結界", "結界師", "勇者"]) GlossaryStore.add({ ja, en: ja, note: null });
    expect(GlossaryStore.matching(["結界師が来た", "魔\n王だ"]).map((e) => e.ja)).toEqual(["結界師", "結界", "魔王"]);
    expect(GlossaryStore.matching(["", "  "])).toEqual([]);
  });
});
