/**
 * Checks before publishing: each check fires on what it looks for and stays quiet otherwise; a dismissal survives a
 * reload and lapses when its block changes; the chapter and workspace lists; a publish goes ahead with checks open and
 * says how many; and only a contributor may see or dismiss them.
 */
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "@/db/index";
import { pages, pageStages } from "@/db/schema";
import type { PageBlock } from "@/services/page-pipeline";
import * as pageChecks from "@/services/page-checks";
import { chapterLines, findIssues, type CheckInput } from "@/services/page-checks";
import { getTypesetter } from "@/services/typeset-service";
import { doubledWords, houseInterrobang, japaneseLeft, sourceKey, wrongInterrobangs, type CheckKind } from "@/shared/page-checks";
import type { Typesetter } from "@/shared/typeset";
import { pageDir, PageStore } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

let typesetter: Typesetter;
beforeAll(async () => {
  typesetter = await getTypesetter();
});

/** A text block in a roomy box, read and translated, on a 1200×1600 page (so lettering goes up to 40 px). */
function block(id: number, fields: Partial<PageBlock> = {}): PageBlock {
  return { id, kind: "text", x: (id - 1) * 310, y: 0, w: 300, h: 200, include: true, source_text: `テスト${id}番目の文章`, translated_text: "Hello there, friend.", ...fields };
}

const PAGE = { id: "page-under-test", width: 1200, height: 1600, status: "done", errorMessage: null };

/** The checks a page raises, as `block:check` (`page:check` for the page's own). */
function raised(blocks: PageBlock[], extra: Partial<CheckInput> = {}): string[] {
  return findIssues({ page: PAGE, blocks, stages: [], ...extra }, typesetter).map((issue) => `${issue.block_id ?? "page"}:${issue.check}`);
}

/** Only the given check's. */
const only = (check: CheckKind, list: string[]): string[] => list.filter((entry) => entry.endsWith(`:${check}`));

describe("what a text alone says", () => {
  test("Japanese left over, but not the full-width punctuation the lettering draws as ASCII", () => {
    expect(japaneseLeft("Hello です、カタカナ and 漢字ー")).toEqual(["で", "す", "カ", "タ", "ナ", "漢", "字", "ー"]);
    expect(japaneseLeft("What！？ Wait〜 「no」")).toEqual([]);
  });

  test("a word twice with only a space between, but not on purpose", () => {
    expect(doubledWords("I saw the the cat")).toEqual(["the the"]);
    expect(doubledWords("The\nthe end")).toEqual(["The the"]);
    // A stutter, a repeat with a comma, a word said three times, and the words people do say twice
    expect(doubledWords("I-I said no, no. Ha ha ha! No no, wait wait. It had had enough. 1 1")).toEqual([]);
    expect(doubledWords("Kill kill kill!")).toEqual([]);
    expect(doubledWords("Wait, the the and and")).toEqual(["the the", "and and"]);
  });

  test("`!?` where the house writes `?!`, however it was typed", () => {
    expect(wrongInterrobangs("Huh!? What!!? Really?! Eh??!")).toEqual(["!?", "!!?"]);
    expect(wrongInterrobangs("Huh⁉ What！？")).toEqual(["!?"]);
    expect(wrongInterrobangs("Huh?! What?!! No!! Why??")).toEqual([]);
    expect(houseInterrobang("!!?")).toBe("?!!");
  });

  test("lines too short to compare are left out, and width and spacing don't make two lines", () => {
    expect(sourceKey("え？")).toBeNull();
    expect(sourceKey("おはよう　ございます")).toBe(sourceKey("おはようございます"));
    expect(sourceKey("ＡＢＣ")).toBe("ABC");
  });
});

describe("each check on a page", () => {
  test("a page with nothing wrong raises nothing", () => {
    expect(raised([block(1), block(2, { translated_text: "Where are you going?" }), block(3, { translated_text: "Wait for me!" })])).toEqual([]);
  });

  test("a reader loop: one character read dozens of times, said with its count, untranslated or not", () => {
    const looped = `名前が似ている「ラブロ${"グ".repeat(66)}`;
    const issues = findIssues({ page: PAGE, blocks: [block(1, { source_text: looped, translated_text: null })], stages: [] }, typesetter);
    expect(issues.map((issue) => issue.check)).toEqual(["reader_loop", "untranslated"]);
    expect(issues[0]!.message).toBe("The reader repeated 「グ」 66 times: read it again or correct the Japanese");
    // Emphasis as it is lettered is no loop
    expect(only("reader_loop", raised([block(1, { source_text: "ぎゃああああああ！！！ すごーーーーーーーーい・・・・・・" })]))).toEqual([]);
    // The fingerprint says how long the loop is, so one read again to another length is looked at again
    const other = findIssues({ page: PAGE, blocks: [block(1, { source_text: `ラブロ${"グ".repeat(40)}`, translated_text: null })], stages: [] }, typesetter);
    expect(other[0]!.fingerprint).not.toBe(issues[0]!.fingerprint);
  });

  test("no translation: a block in the cleaning with Japanese and nothing in English", () => {
    expect(raised([block(1, { translated_text: null })])).toEqual(["1:untranslated"]);
    expect(raised([block(1, { translated_text: "  " })])).toEqual(["1:untranslated"]);
    // Left out of the cleaning, its Japanese stays on the page and needs nothing
    expect(raised([block(1, { translated_text: null, include: false })])).toEqual([]);
  });

  test("Japanese left in the translation", () => {
    expect(only("japanese", raised([block(1, { translated_text: "Hello さん" })]))).toEqual(["1:japanese"]);
    expect(only("japanese", raised([block(1)]))).toEqual([]);
  });

  test("a doubled word", () => {
    expect(only("doubled_word", raised([block(1, { translated_text: "Give me the the key" })]))).toEqual(["1:doubled_word"]);
    expect(only("doubled_word", raised([block(1, { translated_text: "No, no, give me the key" })]))).toEqual([]);
  });

  test("`!?` for `?!`, on sound-effect lettering too", () => {
    expect(only("interrobang", raised([block(1, { translated_text: "Huh!?" }), block(2, { kind: "sfx", translated_text: "BAM!?" })])))
      .toEqual(["1:interrobang", "2:interrobang"]);
    expect(only("interrobang", raised([block(1, { translated_text: "Huh?!" })]))).toEqual([]);
  });

  test("one line translated two ways in the chapter, each saying where the other is", () => {
    const here = [block(1, { source_text: "おはようございます", translated_text: "Good morning" })];
    const lines = chapterLines([
      { id: "earlier", blocks: [block(4, { source_text: "おはよう ございます", translated_text: "Morning!" })] },
      { id: PAGE.id, blocks: here },
    ]);
    const issues = findIssues({ page: PAGE, blocks: here, stages: [], lines }, typesetter);
    expect(issues.map((issue) => `${issue.block_id}:${issue.check}`)).toEqual(["1:inconsistent"]);
    expect(issues[0]!.message).toContain("“Morning!” (page 1 #4)");

    // The same words in other capitals are the same translation; a short line is never compared
    const same = chapterLines([{ id: "earlier", blocks: [block(4, { source_text: "おはようございます", translated_text: "GOOD MORNING" })] }, { id: PAGE.id, blocks: here }]);
    expect(raised(here, { lines: same })).toEqual([]);
    const short = [block(1, { source_text: "え？", translated_text: "Huh?" }), block(2, { source_text: "え？", translated_text: "What?" })];
    expect(raised(short)).toEqual([]);
  });

  test("overflow: text that doesn't fit even at the smallest size", () => {
    expect(only("overflow", raised([block(1, { w: 60, h: 30 })]))).toEqual(["1:overflow"]);
    // …or at a size set by hand
    expect(only("overflow", raised([block(1, { w: 100, h: 60, style: { font_size: 30 } })]))).toEqual(["1:overflow"]);
    expect(only("overflow", raised([block(1)]))).toEqual([]);
  });

  test("a block is judged in its named style's look, under its own style, as the burn letters it", () => {
    const shout = { style_id: 7, named_style: { font_size: 30 } };
    expect(only("overflow", raised([block(1, { w: 100, h: 60, ...shout })]))).toEqual(["1:overflow"]);
    // Its own size wins over the style's
    expect(only("overflow", raised([block(1, { w: 100, h: 60, ...shout, style: { font_size: 10 } })]))).toEqual([]);
  });

  test("text that only fits at the smallest size", () => {
    expect(raised([block(1, { w: 60, h: 34 })])).toEqual(["1:smallest_size"]);
    expect(raised([block(1, { w: 60, h: 38 })])).toEqual([]);
    // A size somebody set is theirs
    expect(raised([block(1, { w: 300, h: 200, style: { font_size: 10 } })])).toEqual([]);
  });

  test("a character no font draws", () => {
    expect(only("missing_glyph", raised([block(1, { translated_text: "Hello 한 Ж" })]))).toEqual(["1:missing_glyph"]);
    // Hearts and accents are drawn (the symbol font, the face's own punctuation); Japanese has a check of its own
    expect(only("missing_glyph", raised([block(1, { translated_text: "Café ♥ — ★" }), block(2, { translated_text: "Hello です" })]))).toEqual([]);
  });

  test("a size far from the page's usual one, once there are enough blocks to say what usual is", () => {
    const usual = [block(1), block(2, { translated_text: "Where are you going?" }), block(3, { translated_text: "Wait for me!" })];
    const small = block(4, { x: 0, y: 400, w: 140, h: 70, translated_text: "Wait for me, friend!" });
    expect(raised([...usual, small])).toEqual(["4:odd_size"]);
    expect(raised([usual[0]!, small])).toEqual([]);
    const big = block(4, { x: 0, y: 400, w: 900, h: 600, translated_text: "BIG", style: { font_size: 120 } });
    expect(raised([usual[0]!, big])).toEqual([]);
    // Set by hand far above the page's size
    expect(raised([...usual, big])).toEqual(["4:odd_size"]);
  });

  test("two blocks' lettering on top of each other, said on each of them", () => {
    const issues = raised([block(1, { x: 0 }), block(2, { x: 40, translated_text: "Goodbye now." })]);
    expect(only("overlap", issues)).toEqual(["1:overlap", "2:overlap"]);
    expect(only("overlap", raised([block(1), block(2)]))).toEqual([]);
  });

  test("a block running into several is one issue naming them all, whose fingerprint covers every one", () => {
    const blocks = [block(1, { x: 40 }), block(2, { x: 0, translated_text: "Goodbye now." }), block(3, { x: 80, translated_text: "See you later." })];
    const overlaps = (list: PageBlock[]) => findIssues({ page: PAGE, blocks: list, stages: [] }, typesetter).filter((issue) => issue.check === "overlap");
    const first = overlaps(blocks).filter((issue) => issue.block_id === 1);
    expect(first.map((issue) => issue.message)).toEqual(["Its lettering runs into #2's and #3's"]);
    // Another of them changing is a new finding for this block too
    const changed = overlaps([blocks[0]!, blocks[1]!, { ...blocks[2]!, translated_text: "See you much later." }]).find((issue) => issue.block_id === 1)!;
    expect(changed.fingerprint).not.toBe(first[0]!.fingerprint);
  });

  test("lettering placed off the page, which the burn leaves out", () => {
    expect(only("overflow", raised([block(1, { style: { offset: { x: 5000, y: 0 } } })]))).toEqual(["1:overflow"]);
    expect(only("overflow", raised([block(1, { style: { offset: { x: 20, y: 0 } } })]))).toEqual([]);
  });

  test("a stage out of date or failed, and a run that failed", () => {
    const stages = [
      { stage: "translate", status: "fresh", errorMessage: null },
      { stage: "render", status: "stale", errorMessage: null },
      { stage: "clean_sfx", status: "error", errorMessage: "out of memory" },
    ];
    const issues = findIssues({ page: { ...PAGE, status: "error", errorMessage: "boom" }, blocks: [], stages }, typesetter);
    expect(issues.map((issue) => issue.key)).toEqual(["stage:run", "stage:render", "stage:clean_sfx"]);
    expect(issues.every((issue) => issue.block_id === null)).toBe(true);
    expect(issues[2]!.message).toBe("Clean SFX failed: out of memory");
    expect(raised([], { stages: [{ stage: "render", status: "fresh", errorMessage: null }] })).toEqual([]);
  });

  test("lettering the clean left behind, past the same threshold the block list uses", () => {
    expect(raised([block(1, { clean: { method: "flat", ink: 0.3 } })])).toEqual(["1:ink_left"]);
    expect(raised([block(1, { clean: { method: "lama", ink: 0.05 } })])).toEqual([]);
    // Left out of the cleaning, it wasn't cleaned this time
    expect(raised([block(1, { include: false, clean: { method: "flat", ink: 0.3 } })])).toEqual([]);
  });

  test("a bubble cleaned with nothing to letter in it", () => {
    expect(raised([block(1, { source_text: "", translated_text: null, clean: { method: "flat", ink: 0 } })])).toEqual(["1:empty_bubble"]);
    // Not cleaned yet, or lettered by hand after all
    expect(raised([block(1, { source_text: "", translated_text: null })])).toEqual([]);
    expect(raised([block(1, { source_text: "", translated_text: "Hm.", clean: { method: "flat", ink: 0 } })])).toEqual([]);
  });

  test("a check's fingerprint follows the block's content, not where it was measured", () => {
    const before = findIssues({ page: PAGE, blocks: [block(1, { translated_text: "Huh!?" })], stages: [] }, typesetter)[0]!;
    const measured = findIssues({ page: PAGE, blocks: [block(1, { translated_text: "Huh!?", clean: { method: "flat", ink: 0.01 } })], stages: [] }, typesetter)[0]!;
    const edited = findIssues({ page: PAGE, blocks: [block(1, { translated_text: "Huh!? Eh" })], stages: [] }, typesetter)[0]!;
    const restyled = findIssues({ page: PAGE, blocks: [block(1, { translated_text: "Huh!?", style: { align: "left" } })], stages: [] }, typesetter)[0]!;
    expect(measured.fingerprint).toBe(before.fingerprint);
    expect(edited.fingerprint).not.toBe(before.fingerprint);
    expect(restyled.fingerprint).not.toBe(before.fingerprint);
  });
});

/** A Studio page in a new workspace, 1200×1600, with these blocks and nothing run. */
async function workspacePage(cookie: string, blocks: PageBlock[], workspaceId?: number): Promise<{ pageId: string; workspaceId: number }> {
  const id = workspaceId ?? (await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Checks ${crypto.randomUUID()}` }, { cookie })).body.id;
  const form = new FormData();
  // A colour of its own: the same image twice in a workspace is one page
  const colour = `#${Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0")}`;
  form.append("files", new File([await png(colour, 1200, 1600)], "1.png", { type: "image/png" }));
  const next = (await call<{ workspace: { next_index: number } }>("GET", `/studio/api/workspaces/${id}`, undefined, { cookie })).body.workspace.next_index;
  form.append("start_index", String(next));
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${id}/pages`, form, { cookie });
  // The answer lists the whole workspace: the new page is the last
  const pageId = upload.body.pages.at(-1)!.id;
  PageStore.writeJob(pageId, { source: "test", width: 1200, height: 1600, blocks });
  await PageStore.update(pageId, { status: "done" });
  return { pageId, workspaceId: id };
}

interface Issue { key: string; check: string; block_id: number | null; fingerprint: string; dismissed: boolean }
interface Checks { issues: Issue[]; open: number; pending: boolean }

const checksOf = (pageId: string, cookie: string) => call<Checks>("GET", `/studio/api/pages/${pageId}/checks`, undefined, { cookie });

describe("the routes", () => {
  test("a dismissal survives a reload, and lapses once the block changes", async () => {
    const { cookie } = await signedIn("contributor");
    const { pageId } = await workspacePage(cookie, [block(1, { translated_text: "Huh!?" }), block(2, { translated_text: "the the end" })]);
    const first = await checksOf(pageId, cookie);
    expect(first.status).toBe(200);
    expect(first.body.issues.map((issue) => `${issue.block_id}:${issue.key}`)).toEqual(["1:interrobang", "2:doubled_word"]);
    expect(first.body.open).toBe(2);

    const issue = first.body.issues[0]!;
    const dismissed = await call<Checks>("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: issue.key, block_id: issue.block_id, fingerprint: issue.fingerprint }, { cookie });
    expect(dismissed.body.issues.map((i) => i.dismissed)).toEqual([true, false]);
    expect(dismissed.body.open).toBe(1);

    // Asked again, as the Studio does when it opens the page
    expect((await checksOf(pageId, cookie)).body.issues.map((i) => i.dismissed)).toEqual([true, false]);

    // Saved back unchanged, it is the same block; written differently, the check is new
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { translated_text: "Huh!?" }, { cookie });
    expect((await checksOf(pageId, cookie)).body.issues[0]!.dismissed).toBe(true);
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { translated_text: "Huh!? What!?" }, { cookie });
    const after = await checksOf(pageId, cookie);
    expect(after.body.issues.map((i) => [i.key, i.dismissed])).toEqual([["interrobang", false], ["doubled_word", false]]);
    expect(after.body.open).toBe(2);
  });

  test("a dismissed check can be shown again, and only checks there are can be dismissed", async () => {
    const { cookie } = await signedIn("contributor");
    const { pageId } = await workspacePage(cookie, [block(1, { translated_text: "Huh!?" })]);
    const [issue] = (await checksOf(pageId, cookie)).body.issues;
    const target = { key: issue!.key, block_id: issue!.block_id };
    await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { ...target, fingerprint: issue!.fingerprint }, { cookie });
    const restored = await call<Checks>("DELETE", `/studio/api/pages/${pageId}/checks/dismissals`, target, { cookie });
    expect([restored.status, restored.body.open]).toEqual([200, 1]);

    expect((await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: "made_up", block_id: 1, fingerprint: "x" }, { cookie })).status).toBe(422);
    expect((await call("PUT", "/studio/api/pages/no-such-page/checks/dismissals", { ...target, fingerprint: "x" }, { cookie })).status).toBe(404);
    expect((await checksOf("no-such-page", cookie)).status).toBe(404);
  });

  test("a page being translated has nothing to check yet", async () => {
    const { cookie } = await signedIn("contributor");
    const { pageId } = await workspacePage(cookie, [block(1, { translated_text: "Huh!?" })]);
    await PageStore.update(pageId, { status: "running" });
    expect((await checksOf(pageId, cookie)).body).toMatchObject({ pending: true, issues: [], open: 0 });
  });

  test("the workspace and chapter lists, with a line translated two ways across pages", async () => {
    const { cookie } = await signedIn("contributor");
    const line = "おはようございます";
    const first = await workspacePage(cookie, [block(1, { source_text: line, translated_text: "Good morning" })]);
    const second = await workspacePage(cookie, [block(1, { source_text: line, translated_text: "Morning!" }), block(2)], first.workspaceId);

    const listed = await call<{ pages: (Checks & { page_id: string; index: number })[]; open: number }>("GET", `/studio/api/workspaces/${first.workspaceId}/checks`, undefined, { cookie });
    expect(listed.status).toBe(200);
    expect(listed.body.pages.map((page) => [page.page_id, page.index, page.issues.map((i) => i.check)]))
      .toEqual([[first.pageId, 1, ["inconsistent"]], [second.pageId, 2, ["inconsistent"]]]);
    expect(listed.body.open).toBe(2);
    // The page on its own is compared with the rest of its workspace too
    expect((await checksOf(second.pageId, cookie)).body.issues.map((i) => i.check)).toEqual(["inconsistent"]);

    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Checks ${crypto.randomUUID()}` }, { cookie });
    const chapter = await call<{ chapter_id: number }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie });
    const chapterId = chapter.body.chapter_id;
    for (const [i, translation] of ["Good morning", "Morning!"].entries()) {
      const page = await PageStore.createInChapter(`hash-${crypto.randomUUID()}`, "test", chapterId, i + 1, null);
      PageStore.writeJob(page.id, { source: "test", width: 1200, height: 1600, blocks: [block(1, { source_text: line, translated_text: translation })] });
      await PageStore.update(page.id, { status: "done" });
    }
    const chapterChecks = await call<{ open: number }>("GET", `/studio/api/chapters/${chapterId}/checks`, undefined, { cookie });
    expect([chapterChecks.status, chapterChecks.body.open]).toEqual([200, 2]);
    expect((await call("GET", "/studio/api/chapters/999999/checks", undefined, { cookie })).status).toBe(404);

    // A workspace page filed into that chapter is compared with the chapter in the workspace's list, as on its own
    const filed = await workspacePage(cookie, [block(1, { source_text: line, translated_text: "Hello" })]);
    expect((await call<{ open: number }>("GET", `/studio/api/workspaces/${filed.workspaceId}/checks`, undefined, { cookie })).body.open).toBe(0);
    await PageStore.update(filed.pageId, { chapterId, sortOrder: 3 });
    const inWorkspace = await call<{ pages: { issues: Issue[] }[] }>("GET", `/studio/api/workspaces/${filed.workspaceId}/checks`, undefined, { cookie });
    expect(inWorkspace.body.pages.map((page) => page.issues.map((i) => i.check))).toEqual([["inconsistent"]]);
    expect((await checksOf(filed.pageId, cookie)).body.issues.map((i) => i.check)).toEqual(["inconsistent"]);
    expect((await call("GET", "/studio/api/workspaces/999999/checks", undefined, { cookie })).status).toBe(404);
  });

  test("open checks never hold a publish back, and the publish says how many went out with it", async () => {
    const { cookie } = await signedIn("contributor");
    const { pageId } = await workspacePage(cookie, [block(1, { translated_text: "Huh!?" }), block(2, { translated_text: null })]);
    await Bun.write(join(pageDir(pageId), "result.png"), await png("#334455", 1200, 1600));
    await PageStore.noteResultChanged(pageId);
    await PageStore.setStage(pageId, "render", "fresh");

    const published = await call<{ revision: number; open_checks: number }>("POST", `/studio/api/pages/${pageId}/publish`, undefined, { cookie });
    expect(published.status).toBe(200);
    expect(published.body).toMatchObject({ revision: 1, open_checks: 2 });

    // Dismissed ones don't count
    const [issue] = (await checksOf(pageId, cookie)).body.issues;
    await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: issue!.key, block_id: issue!.block_id, fingerprint: issue!.fingerprint }, { cookie });
    await PageStore.noteResultChanged(pageId);
    expect((await call<{ open_checks: number }>("POST", `/studio/api/pages/${pageId}/publish`, undefined, { cookie })).body.open_checks).toBe(1);
  });

  test("a stage let stand while stale shows again when it goes stale after running fresh", async () => {
    const { cookie } = await signedIn("contributor");
    const { pageId } = await workspacePage(cookie, [block(1)]);
    await PageStore.setStage(pageId, "render", "fresh");
    await PageStore.markStale(pageId, ["render"]);
    const [stale] = (await checksOf(pageId, cookie)).body.issues;
    expect(stale!.key).toBe("stage:render");
    await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: stale!.key, block_id: null, fingerprint: stale!.fingerprint }, { cookie });
    expect((await checksOf(pageId, cookie)).body.open).toBe(0);
    // Still stale: still let stand
    await PageStore.markStale(pageId, ["render"]);
    expect((await checksOf(pageId, cookie)).body.open).toBe(0);
    // Burned, then edited again: a new finding
    await PageStore.setStage(pageId, "render", "fresh");
    await PageStore.markStale(pageId, ["render"]);
    expect((await checksOf(pageId, cookie)).body.issues.map((i) => [i.key, i.dismissed])).toEqual([["stage:render", false]]);

    // Dismissed only after it ran fresh (the panel showed it before): refused, so the next stale isn't hidden by it
    const shown = (await checksOf(pageId, cookie)).body.issues[0]!;
    await PageStore.setStage(pageId, "render", "fresh");
    const late = await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: shown.key, block_id: null, fingerprint: shown.fingerprint }, { cookie });
    expect(late.status).toBe(409);
    await PageStore.markStale(pageId, ["render"]);
    expect((await checksOf(pageId, cookie)).body.issues.map((i) => [i.key, i.dismissed])).toEqual([["stage:render", false]]);
    // …nor when it arrives after the stage is stale again: that is another finding than the one shown
    const again = await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: shown.key, block_id: null, fingerprint: shown.fingerprint }, { cookie });
    expect(again.status).toBe(409);
    expect((await checksOf(pageId, cookie)).body.issues.map((i) => [i.key, i.dismissed])).toEqual([["stage:render", false]]);
    // A stage failing twice the same way, though, is the same finding for as long as it stays failed
    await PageStore.setStage(pageId, "clean_sfx", "error", "out of memory");
    const failing = (await checksOf(pageId, cookie)).body.issues.find((i) => i.key === "stage:clean_sfx")!;
    await PageStore.setStage(pageId, "clean_sfx", "error", "out of memory");
    expect((await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: failing.key, block_id: null, fingerprint: failing.fingerprint }, { cookie })).status).toBe(200);
    await PageStore.setStage(pageId, "clean_sfx", "fresh");

    // A failed run let stand is over once the page runs again
    await PageStore.update(pageId, { status: "error", errorMessage: "boom" });
    const failed = (await checksOf(pageId, cookie)).body.issues.find((i) => i.key === "stage:run")!;
    await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: failed.key, block_id: null, fingerprint: failed.fingerprint }, { cookie });
    expect((await checksOf(pageId, cookie)).body.issues.find((i) => i.key === "stage:run")!.dismissed).toBe(true);
    await PageStore.update(pageId, { status: "done" });
    // …and can't be let stand once it is over, nor once the page has failed again the same way: another failure
    const over = await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: failed.key, block_id: null, fingerprint: failed.fingerprint }, { cookie });
    expect(over.status).toBe(409);
    await PageStore.update(pageId, { status: "error", errorMessage: "boom" });
    expect((await checksOf(pageId, cookie)).body.issues.find((i) => i.key === "stage:run")!.dismissed).toBe(false);
    const lateAgain = await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: failed.key, block_id: null, fingerprint: failed.fingerprint }, { cookie });
    expect(lateAgain.status).toBe(409);
    expect((await checksOf(pageId, cookie)).body.issues.find((i) => i.key === "stage:run")!.dismissed).toBe(false);
  });

  test("a stage or run found before there were finding ids, let stand, stays so while it repeats unchanged", async () => {
    const { cookie } = await signedIn("contributor");
    const { pageId } = await workspacePage(cookie, [block(1)]);
    await PageStore.setStage(pageId, "render", "fresh");
    await PageStore.markStale(pageId, ["render"]);
    await PageStore.setStage(pageId, "clean_sfx", "error", "out of memory");
    await PageStore.update(pageId, { status: "error", errorMessage: "boom" });
    // As a database from before the ids has them
    await db.update(pageStages).set({ finding: null }).where(eq(pageStages.pageId, pageId));
    await db.update(pages).set({ runFinding: null }).where(eq(pages.id, pageId));
    for (const issue of (await checksOf(pageId, cookie)).body.issues) {
      expect((await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, { key: issue.key, block_id: null, fingerprint: issue.fingerprint }, { cookie })).status).toBe(200);
    }
    // Edited again, failing again the same way: the same findings, still let stand
    await PageStore.markStale(pageId, ["render"]);
    await PageStore.setStage(pageId, "clean_sfx", "error", "out of memory");
    await PageStore.update(pageId, { status: "error", errorMessage: "boom" });
    const after = (await checksOf(pageId, cookie)).body;
    expect(after.issues.map((i) => [i.key, i.dismissed]).sort()).toEqual([["stage:clean_sfx", true], ["stage:render", true], ["stage:run", true]]);
    expect(after.open).toBe(0);
  });

  test("a publish still succeeds when its checks can't be worked out, with the count unknown", async () => {
    const { cookie } = await signedIn("contributor");
    const { pageId } = await workspacePage(cookie, [block(1, { translated_text: "Huh!?" })]);
    await Bun.write(join(pageDir(pageId), "result.png"), await png("#334455", 1200, 1600));
    await PageStore.noteResultChanged(pageId);
    await PageStore.setStage(pageId, "render", "fresh");
    const failing = spyOn(pageChecks, "checkPage").mockRejectedValueOnce(new Error("no fonts"));
    try {
      const published = await call<{ revision: number; open_checks: number | null }>("POST", `/studio/api/pages/${pageId}/publish`, undefined, { cookie });
      expect([published.status, published.body.revision, published.body.open_checks]).toEqual([200, 1, null]);
      expect(failing).toHaveBeenCalled();
    } finally {
      failing.mockRestore();
    }
  });

  test("checks are a contributor's business: a reader is refused, and so is nobody", async () => {
    const contributor = await signedIn("contributor");
    const { pageId, workspaceId } = await workspacePage(contributor.cookie, [block(1, { translated_text: "Huh!?" })]);
    const [issue] = (await checksOf(pageId, contributor.cookie)).body.issues;
    const dismissal = { key: issue!.key, block_id: issue!.block_id, fingerprint: issue!.fingerprint };
    const reader = await signedIn("reader");
    for (const as of [{ cookie: reader.cookie }, {}]) {
      const expected = as.cookie ? 403 : 401;
      expect((await call("GET", `/studio/api/pages/${pageId}/checks`, undefined, as)).status).toBe(expected);
      expect((await call("GET", `/studio/api/workspaces/${workspaceId}/checks`, undefined, as)).status).toBe(expected);
      expect((await call("PUT", `/studio/api/pages/${pageId}/checks/dismissals`, dismissal, as)).status).toBe(expected);
      expect((await call("DELETE", `/studio/api/pages/${pageId}/checks/dismissals`, { key: dismissal.key, block_id: dismissal.block_id }, as)).status).toBe(expected);
    }
    // Nothing they sent was kept
    expect((await checksOf(pageId, contributor.cookie)).body.open).toBe(1);
  });
});
