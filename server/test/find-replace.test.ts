/**
 * Find and replace over a chapter: the plain-text matching both the preview and the apply use, and the two routes.
 * What they promise the Studio is that the preview shows exactly what the apply writes, and that what it writes is an
 * ordinary block edit — the same stages outdated and the same texts marked as written by hand.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { findRanges, replaceAllMatches, replacementSegments } from "@/shared/find-replace";
import { PageStore, type StageName } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

const ALL_STAGES: StageName[] = ["ocr", "translate", "clean_text", "clean_sfx", "render"];

describe("matching", () => {
  test("is case-insensitive unless asked, and finds every occurrence", () => {
    expect(replaceAllMatches("Ken? KEN! ken.", { find: "ken", replace: "Kenji" })).toEqual({ text: "Kenji? Kenji! Kenji.", count: 3 });
    expect(replaceAllMatches("Ken? KEN! ken.", { find: "ken", replace: "Kenji", match_case: true })).toEqual({ text: "Ken? KEN! Kenji.", count: 1 });
  });

  test("a whole word doesn't match inside a longer one, in any script", () => {
    expect(replaceAllMatches("he said the hero", { find: "he", replace: "she", whole_word: true }).text).toBe("she said the hero");
    expect(replaceAllMatches("he said the hero", { find: "he", replace: "she" }).text).toBe("she said tshe shero");
    // Accented letters are letters: "é" next to the match keeps it from being a word of its own
    expect(replaceAllMatches("café cafe", { find: "caf", replace: "X", whole_word: true }).count).toBe(0);
    // Japanese doesn't separate its words: only a match with no letter on either side counts as one
    expect(replaceAllMatches("「ケン」ケンジ", { find: "ケン", replace: "健", whole_word: true }).text).toBe("「健」ケンジ");
  });

  test("the search and the replacement are plain text, never pattern syntax", () => {
    expect(replaceAllMatches("a.b axb (?) $1", { find: ".", replace: "!" }).text).toBe("a!b axb (?) $1");
    expect(replaceAllMatches("1+1", { find: "1+1", replace: "$& and $1" }).text).toBe("$& and $1");
    expect(replaceAllMatches("x - y [z]", { find: "- y [z]", replace: "ok" }).text).toBe("x ok");
    expect(findRanges("why?? why??", { find: "??" })).toEqual([{ start: 3, end: 5 }, { start: 9, end: 11 }]);
  });

  test("nothing to find finds nothing", () => {
    expect(replaceAllMatches("text", { find: "", replace: "x" })).toEqual({ text: "text", count: 0 });
    expect(findRanges("text", { find: "" })).toEqual([]);
  });
});

interface Block {
  id: number;
  source_text: string | null;
  translated_text: string | null;
  source_edited: boolean;
  translation_edited: boolean;
  needs_translate: boolean;
  needs_render: boolean;
}

interface Match {
  page_id: string;
  page_number: number;
  block_id: number;
  field: "translation" | "source";
  before: string;
  after: string;
  count: number;
}

interface Preview {
  matches: Match[];
  skipped: { page_id: string; page_number: number; block_id: number | null; field: string | null; reason: string }[];
}

interface Applied {
  applied: { page_id: string; block_id: number; field: string }[];
  conflicts: { page_id: string; block_id: number; field: string; reason: string }[];
}

/**
 * A workspace of three pages, each with two text blocks whose translations and source texts are the machine's (as a
 * run leaves them), every stage fresh.
 */
async function workspace(cookie: string): Promise<{ id: number; pages: string[] }> {
  const made = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Find ${crypto.randomUUID()}` }, { cookie });
  const form = new FormData();
  for (const [i, colour] of ["#ffffff", "#eeeeee", "#dddddd"].entries()) {
    form.append("files", new File([await png(colour, 200, 300)], `${i + 1}.png`, { type: "image/png" }));
  }
  form.append("start_index", "0");
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${made.body.id}/pages`, form, { cookie });
  const pages = upload.body.pages.map((page) => page.id);
  for (const [i, pageId] of pages.entries()) {
    for (const [n, text] of [[1, `Ken runs. page ${i + 1}`], [2, "Kenji waits."]] as const) {
      // Drawn regions count their text as a person's; restored as the machine's, as a run would leave them
      const body = { kind: "text", x: 20, y: n * 100, w: 80, h: 60, source_text: `ケン${n}`, translated_text: text, source_edited: false, translation_edited: false };
      expect((await call("POST", `/studio/api/pages/${pageId}/blocks`, body, { cookie })).status).toBe(200);
    }
    for (const stage of ALL_STAGES) await PageStore.setStage(pageId, stage, "fresh");
  }
  return { id: made.body.id, pages };
}

async function blocks(pageId: string, cookie: string): Promise<Block[]> {
  return (await call<{ blocks: Block[] }>("GET", `/studio/api/pages/${pageId}`, undefined, { cookie })).body.blocks;
}

async function stale(pageId: string): Promise<StageName[]> {
  const rows = await PageStore.listStages(pageId);
  return ALL_STAGES.filter((stage) => rows.find((r) => r.stage === stage)?.status === "stale");
}

const search = { find: "Ken", replace: "Kenta", whole_word: true };

describe("find and replace over a workspace", () => {
  test("the preview lists every text that would change, in page order, and changes nothing", async () => {
    const { cookie } = await signedIn("contributor");
    const { id, pages } = await workspace(cookie);
    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: id, ...search, fields: ["translation"] }, { cookie });
    expect(preview.status).toBe(200);
    expect(preview.body.matches.map((m) => [m.page_number, m.block_id, m.field, m.before, m.after, m.count])).toEqual([
      [1, 1, "translation", "Ken runs. page 1", "Kenta runs. page 1", 1],
      [2, 1, "translation", "Ken runs. page 2", "Kenta runs. page 2", 1],
      [3, 1, "translation", "Ken runs. page 3", "Kenta runs. page 3", 1],
    ]);
    expect(preview.body.skipped).toEqual([]);
    for (const pageId of pages) {
      expect((await blocks(pageId, cookie)).map((b) => b.translated_text)).toEqual(["Ken runs. page " + (pages.indexOf(pageId) + 1), "Kenji waits."]);
      expect(await stale(pageId)).toEqual([]);
    }
  });

  test("the apply writes exactly what the preview showed, for the ticked changes only, as hand edits", async () => {
    const { cookie } = await signedIn("contributor");
    const { id, pages } = await workspace(cookie);
    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: id, ...search, fields: ["translation"] }, { cookie });
    // The second page's match is unticked
    const kept = preview.body.matches.filter((m) => m.page_number !== 2);
    const applied = await call<Applied>("POST", "/studio/api/find-replace/apply", {
      workspace_id: id, ...search, changes: kept.map(({ page_id, block_id, field, before }) => ({ page_id, block_id, field, before })),
    }, { cookie });
    expect(applied.status).toBe(200);
    expect(applied.body.conflicts).toEqual([]);
    expect(applied.body.applied.map((a) => a.page_id)).toEqual([pages[0], pages[2]]);

    for (const match of kept) {
      const block = (await blocks(match.page_id, cookie)).find((b) => b.id === match.block_id)!;
      expect(block.translated_text).toBe(match.after);
      // A replaced translation is somebody's, as typing it would be: Translate all leaves it alone from now on
      expect(block.translation_edited).toBe(true);
      expect(block.needs_render).toBe(true);
      // Only the lettering changes: nothing to read or translate again
      expect(await stale(match.page_id)).toEqual(["render"]);
    }
    // The block that didn't match, and the unticked page, are as they were
    expect((await blocks(pages[0]!, cookie))[1]).toMatchObject({ translated_text: "Kenji waits.", translation_edited: false });
    expect((await blocks(pages[1]!, cookie))[0]).toMatchObject({ translated_text: "Ken runs. page 2", translation_edited: false });
    expect(await stale(pages[1]!)).toEqual([]);
  });

  test("replacing in the source text outdates its translation, as editing it would", async () => {
    const { cookie } = await signedIn("contributor");
    const { id, pages } = await workspace(cookie);
    const query = { find: "ケン1", replace: "健1" };
    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: id, ...query, fields: ["source"] }, { cookie });
    expect(preview.body.matches.map((m) => [m.page_number, m.block_id, m.field, m.after])).toEqual([
      [1, 1, "source", "健1"], [2, 1, "source", "健1"], [3, 1, "source", "健1"],
    ]);
    const first = preview.body.matches[0]!;
    await call("POST", "/studio/api/find-replace/apply", { workspace_id: id, ...query, changes: [first] }, { cookie });
    expect((await blocks(pages[0]!, cookie))[0]).toMatchObject({ source_text: "健1", source_edited: true, needs_translate: true, translation_edited: false });
    expect(await stale(pages[0]!)).toEqual(["translate", "render"]);
  });

  test("a replaced text takes back the line's confirmation and is a new revision of it, as editing it would be", async () => {
    const { cookie } = await signedIn("contributor");
    const { id, pages } = await workspace(cookie);
    const pageId = pages[0]!;
    const read = async () => (await call<{ blocks: (Block & { confirmed: boolean; text_rev: number })[] }>("GET", `/studio/api/pages/${pageId}`, undefined, { cookie })).body.blocks;
    // Both lines confirmed, as the script would
    for (const block of await read()) {
      expect((await call("PATCH", `/studio/api/pages/${pageId}/blocks/${block.id}`, { confirmed: true, rev: block.text_rev }, { cookie })).status).toBe(200);
    }
    const [line, other] = await read();
    expect([line!.confirmed, other!.confirmed]).toEqual([true, true]);

    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: id, ...search, fields: ["translation"] }, { cookie });
    const change = preview.body.matches.find((m) => m.page_id === pageId)!;
    expect((await call("POST", "/studio/api/find-replace/apply", { workspace_id: id, ...search, changes: [change] }, { cookie })).status).toBe(200);

    const [replaced, untouched] = await read();
    // The confirmation approved the old text; the new one is nobody's approved text yet, and a script holding the old
    // revision is refused rather than writing over it
    expect(replaced).toMatchObject({ translated_text: "Kenta runs. page 1", confirmed: false });
    expect(replaced!.text_rev).toBeGreaterThan(line!.text_rev);
    expect((await call("PATCH", `/studio/api/pages/${pageId}/blocks/${line!.id}`, { confirmed: true, rev: line!.text_rev }, { cookie })).status).toBe(409);
    // The line it didn't change keeps its confirmation and its revision
    expect(untouched).toMatchObject({ confirmed: true, text_rev: other!.text_rev });
  });

  test("a replace in both texts of a block still asks for the new source text to be translated", async () => {
    const { cookie } = await signedIn("contributor");
    const { id, pages } = await workspace(cookie);
    // A translation that kept the name as it was read, so one search finds it in both texts of the block
    await call("PATCH", `/studio/api/pages/${pages[0]}/blocks/2`, { translated_text: "ケン2 waits.", translation_edited: false }, { cookie });
    for (const stage of ALL_STAGES) await PageStore.setStage(pages[0]!, stage, "fresh");
    const query = { find: "ケン2", replace: "健二" };
    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: id, ...query, fields: ["translation", "source"] }, { cookie });
    const both = preview.body.matches.filter((m) => m.page_id === pages[0] && m.block_id === 2);
    expect(both.map((m) => m.field)).toEqual(["translation", "source"]);
    const applied = await call<Applied>("POST", "/studio/api/find-replace/apply", { workspace_id: id, ...query, changes: both }, { cookie });
    expect(applied.body.applied).toHaveLength(2);
    // The translation was replaced by the same rule, not written to answer the new source text
    expect((await blocks(pages[0]!, cookie))[1]).toMatchObject({ source_text: "健二", translated_text: "健二 waits.", needs_translate: true, translation_edited: true });
    expect(await stale(pages[0]!)).toEqual(["translate", "render"]);
  });

  test("a text changed after the preview is left alone and reported", async () => {
    const { cookie } = await signedIn("contributor");
    const { id, pages } = await workspace(cookie);
    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: id, ...search, fields: ["translation"] }, { cookie });
    await call("PATCH", `/studio/api/pages/${pages[0]}/blocks/1`, { translated_text: "Ken walks." }, { cookie });
    const applied = await call<Applied>("POST", "/studio/api/find-replace/apply", { workspace_id: id, ...search, changes: preview.body.matches }, { cookie });
    expect(applied.body.conflicts).toEqual([{ page_id: pages[0]!, block_id: 1, field: "translation", reason: "the text changed after the preview" }]);
    expect(applied.body.applied).toHaveLength(2);
    expect((await blocks(pages[0]!, cookie))[0]!.translated_text).toBe("Ken walks.");
  });

  test("a change for a page outside the workspace is refused", async () => {
    const { cookie } = await signedIn("contributor");
    const one = await workspace(cookie);
    const other = await workspace(cookie);
    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: other.id, ...search, fields: ["translation"] }, { cookie });
    const applied = await call<Applied>("POST", "/studio/api/find-replace/apply", { workspace_id: one.id, ...search, changes: preview.body.matches.slice(0, 1) }, { cookie });
    expect(applied.body).toEqual({ applied: [], conflicts: [{ page_id: other.pages[0]!, block_id: 1, field: "translation", reason: "the page isn't in this chapter" }] });
    expect((await blocks(other.pages[0]!, cookie))[0]!.translated_text).toBe("Ken runs. page 1");
  });

  test("a page that fails is reported with its changes, and the pages around it still count", async () => {
    const { cookie } = await signedIn("contributor");
    const { id, pages } = await workspace(cookie);
    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: id, ...search, fields: ["translation"] }, { cookie });
    const original = PageStore.updateBlocks.bind(PageStore);
    const spy = spyOn(PageStore, "updateBlocks").mockImplementation(async (pageId, edits) => {
      if (pageId === pages[1]) throw new Error("disk full");
      return original(pageId, edits);
    });
    try {
      const applied = await call<Applied>("POST", "/studio/api/find-replace/apply", { workspace_id: id, ...search, changes: preview.body.matches }, { cookie });
      expect(applied.status).toBe(200);
      expect(applied.body.applied.map((a) => a.page_id)).toEqual([pages[0]!, pages[2]!]);
      expect(applied.body.conflicts).toEqual([{ page_id: pages[1]!, block_id: 1, field: "translation", reason: "couldn't be saved: disk full" }]);
    } finally {
      spy.mockRestore();
    }
    expect((await blocks(pages[0]!, cookie))[0]!.translated_text).toBe("Kenta runs. page 1");
    expect((await blocks(pages[1]!, cookie))[0]!.translated_text).toBe("Ken runs. page 2");
    expect((await blocks(pages[2]!, cookie))[0]!.translated_text).toBe("Kenta runs. page 3");
  });

  test("a finalized page isn't searched, and a change to it isn't made", async () => {
    const { cookie } = await signedIn("contributor");
    const { id, pages } = await workspace(cookie);
    const before = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: id, ...search, fields: ["translation"] }, { cookie });
    await PageStore.update(pages[1]!, { finalizedAt: new Date().toISOString() });

    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: id, ...search, fields: ["translation"] }, { cookie });
    expect(preview.body.matches.map((m) => m.page_number)).toEqual([1, 3]);
    expect(preview.body.skipped).toEqual([{ page_id: pages[1]!, page_number: 2, block_id: null, field: null, reason: "this page is finalized — redo it to work on it again" }]);

    // A preview made before it was finalized doesn't get round that
    const applied = await call<Applied>("POST", "/studio/api/find-replace/apply", { workspace_id: id, ...search, changes: before.body.matches }, { cookie });
    expect(applied.body.conflicts.map((c) => [c.page_id, c.reason])).toEqual([[pages[1]!, "this page is finalized — redo it to work on it again"]]);
    expect((await PageStore.readJob(pages[1]!))!.blocks[0]!.translated_text).toBe("Ken runs. page 2");
  });

  test("a result longer than a block may hold is left out of the preview, and refused by the apply", async () => {
    const { cookie } = await signedIn("contributor");
    const { id } = await workspace(cookie);
    const long = { find: "Kenji", replace: "x".repeat(2000) };
    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { workspace_id: id, ...long, fields: ["translation"] }, { cookie });
    expect(preview.body.matches).toEqual([]);
    expect(preview.body.skipped.map((s) => [s.page_number, s.block_id, s.reason])).toEqual([
      [1, 2, "the result would be longer than 2000 characters"],
      [2, 2, "the result would be longer than 2000 characters"],
      [3, 2, "the result would be longer than 2000 characters"],
    ]);
  });
});

describe("find and replace over a chapter", () => {
  test("searches the chapter's pages in its reading order", async () => {
    const { cookie } = await signedIn("contributor");
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Find ${crypto.randomUUID()}` }, { cookie });
    const chapter = await call<{ chapter_id: number }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie });
    const form = new FormData();
    form.append("files", new File([await png("#ffffff", 200, 300)], "1.png", { type: "image/png" }));
    form.append("files", new File([await png("#eeeeee", 200, 300)], "2.png", { type: "image/png" }));
    await call("POST", `/manage/api/chapters/${chapter.body.chapter_id}/pages`, form, { cookie });
    const pages = await PageStore.listByChapter(chapter.body.chapter_id);
    for (const page of pages) {
      await call("POST", `/studio/api/pages/${page.id}/blocks`, { kind: "text", x: 10, y: 10, w: 50, h: 50, translated_text: "Hey, Ken." }, { cookie });
    }
    const preview = await call<Preview>("POST", "/studio/api/find-replace/preview", { chapter_id: chapter.body.chapter_id, ...search, fields: ["translation"] }, { cookie });
    expect(preview.body.matches.map((m) => [m.page_id, m.page_number, m.after])).toEqual([
      [pages[0]!.id, 1, "Hey, Kenta."],
      [pages[1]!.id, 2, "Hey, Kenta."],
    ]);
  });
});

describe("who may find and replace", () => {
  test("a contributor; not a reader, and not somebody signed out", async () => {
    const { cookie } = await signedIn("contributor");
    const { id, pages } = await workspace(cookie);
    const reader = await signedIn("reader");
    const preview = { workspace_id: id, ...search, fields: ["translation"] };
    const apply = { workspace_id: id, ...search, changes: [{ page_id: pages[0], block_id: 1, field: "translation", before: "Ken runs. page 1" }] };
    expect((await call("POST", "/studio/api/find-replace/preview", preview, { cookie: reader.cookie })).status).toBe(403);
    expect((await call("POST", "/studio/api/find-replace/apply", apply, { cookie: reader.cookie })).status).toBe(403);
    expect((await call("POST", "/studio/api/find-replace/preview", preview)).status).toBe(401);
    expect((await call("POST", "/studio/api/find-replace/apply", apply)).status).toBe(401);
    expect((await blocks(pages[0]!, cookie))[0]!.translated_text).toBe("Ken runs. page 1");
  });

  test("the pages are named once, and must exist", async () => {
    const { cookie } = await signedIn("contributor");
    const { id } = await workspace(cookie);
    const both = await call("POST", "/studio/api/find-replace/preview", { workspace_id: id, chapter_id: 1, ...search, fields: ["translation"] }, { cookie });
    expect([both.status, both.body.error]).toEqual([422, "name either a chapter or a workspace"]);
    const neither = await call("POST", "/studio/api/find-replace/preview", { ...search, fields: ["translation"] }, { cookie });
    expect(neither.status).toBe(422);
    const missing = await call("POST", "/studio/api/find-replace/preview", { workspace_id: 999999, ...search, fields: ["translation"] }, { cookie });
    expect(missing.status).toBe(404);
    const empty = await call("POST", "/studio/api/find-replace/preview", { workspace_id: id, find: "", replace: "x", fields: ["translation"] }, { cookie });
    expect(empty.status).toBe(422);
  });
});

describe("editing a block's text with its author given", () => {
  test("an undo gives a machine's translation back to the machine", async () => {
    const { cookie } = await signedIn("contributor");
    const { pages } = await workspace(cookie);
    const pageId = pages[0]!;
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { translated_text: "Mine." }, { cookie });
    expect((await blocks(pageId, cookie))[0]).toMatchObject({ translated_text: "Mine.", translation_edited: true });
    const undone = await call<{ blocks: Block[] }>("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { translated_text: "Ken runs. page 1", translation_edited: false }, { cookie });
    expect(undone.status).toBe(200);
    expect(undone.body.blocks[0]).toMatchObject({ translated_text: "Ken runs. page 1", translation_edited: false });
    // Undone source text goes back to the reading's too
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { source_text: "直した" }, { cookie });
    const back = await call<{ blocks: Block[] }>("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { source_text: "ケン1", source_edited: false }, { cookie });
    expect(back.body.blocks[0]).toMatchObject({ source_text: "ケン1", source_edited: false });
  });

  test("an author without the text is refused", async () => {
    const { cookie } = await signedIn("contributor");
    const { pages } = await workspace(cookie);
    const refused = await call("PATCH", `/studio/api/pages/${pages[0]}/blocks/1`, { translation_edited: false, include: true }, { cookie });
    expect([refused.status, refused.body.error]).toEqual([422, "who wrote a text can only be said along with that text"]);
    expect(await stale(pages[0]!)).toEqual([]);
  });
});

describe("showing a replacement", () => {
  test("the pieces after the replace join into exactly the replaced text", () => {
    const query = { find: "ken", replace: "Kenta", whole_word: true };
    for (const text of ["Ken? KEN! kenji ken", "ken", "nothing here", ""]) {
      const { before, after } = replacementSegments(text, query);
      expect(before.map((s) => s.text).join("")).toBe(text);
      expect(after.map((s) => s.text).join("")).toBe(replaceAllMatches(text, query).text);
    }
    expect(replacementSegments("a Ken b", query)).toEqual({
      before: [{ text: "a ", hit: false }, { text: "Ken", hit: true }, { text: " b", hit: false }],
      after: [{ text: "a ", hit: false }, { text: "Kenta", hit: true }, { text: " b", hit: false }],
    });
  });
});
