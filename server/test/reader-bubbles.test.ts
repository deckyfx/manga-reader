/**
 * What only this reader can do (docs/PLAN_translation_quality.md §5, R3): each published page's bubbles for study
 * mode, the original beside the translation, "this line is wrong" landing in the Studio, and search in the dialogue.
 *
 * The bubbles are what a publish recorded, never the Studio's working blocks: those change before anybody publishes,
 * and finalizing a page deletes them.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { app, call, png, signedIn } from "./harness";
import { db } from "@/db/index";
import { lineReports } from "@/db/schema";
import { REPORTS_PER_WINDOW } from "@/plugins/manage/reports";
import { SESSION_COOKIE } from "@/services/auth";
import { PRUNE_AFTER_MS } from "@/services/reader-images";
import type { PageBlock } from "@/services/page-pipeline";
import { pageDir, PageStore } from "@/stores/page-store";
import { WorkspaceStore } from "@/stores/workspace-store";

interface Bubble { place: number; x: number; y: number; w: number; h: number; ja: string; en: string | null }
interface ChapterBubbles { pages: { page_id: string; revision: number; bubbles: Bubble[] }[] }
interface SearchReply {
  hits: { series_id: number; chapter_id: number; page_id: string; page_number: number; bubble: Bubble }[];
  more: boolean;
  method: "index" | "scan";
}

/** A text block of the Studio's, as the pipeline stores it. */
const block = (id: number, x: number, y: number, ja: string | null, en: string | null, extra: Partial<PageBlock> = {}): PageBlock =>
  ({ id, kind: "text", x, y, w: 40, h: 60, include: true, source_text: ja, translated_text: en, ...extra });

/** Somebody to make the library with. */
const owner = await signedIn("contributor");
/** Somebody to read it as, with no rights beyond reading: reading needs an account. */
const reading = await signedIn("reader");

/** A series with one chapter of `pages` pages, adult when asked; the pages are uploaded but not translated. */
async function chapterOf(pages = 1, { adult = false, title = `Bubbles ${crypto.randomUUID()}` } = {}) {
  const made = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title, adult }, { cookie: owner.cookie });
  const chapter = await call<{ unsorted: { id: number }[] }>(
    "POST", "/manage/api/chapters", { series_id: made.body.series.id, title: "One" }, { cookie: owner.cookie },
  );
  const chapterId = chapter.body.unsorted[0]!.id;
  const form = new FormData();
  for (let i = 0; i < pages; i++) form.append("files", new File([await png("#ffffff", 300, 400)], `${i + 1}.png`, { type: "image/png" }));
  if (pages > 0) expect((await call("POST", `/manage/api/chapters/${chapterId}/pages`, form, { cookie: owner.cookie })).status).toBe(200);
  const ids = (await PageStore.listByChapter(chapterId)).map((page) => page.id);
  return { seriesId: made.body.series.id, chapterId, pageIds: ids };
}

/** Gives a page these blocks and a translated result (black, where the original is white), and publishes it. */
async function translateAndPublish(pageId: string, blocks: PageBlock[]): Promise<number> {
  PageStore.writeJob(pageId, { source: "upload", width: 300, height: 400, blocks });
  await Bun.write(join(pageDir(pageId), "result.png"), await png("#000000", 300, 400));
  await PageStore.noteResultChanged(pageId);
  await PageStore.setStage(pageId, "render", "fresh");
  const published = await call<{ revision: number }>("POST", `/studio/api/pages/${pageId}/publish`, {}, { cookie: owner.cookie });
  expect(published.status).toBe(200);
  return published.body.revision;
}

const bubblesOf = async (chapterId: number, cookie = reading.cookie) =>
  call<ChapterBubbles>("GET", `/read/api/chapters/${chapterId}/bubbles`, undefined, { cookie });

const search = (q: string, cookie = reading.cookie, seriesId?: number) =>
  call<SearchReply>("GET", `/read/api/search?q=${encodeURIComponent(q)}${seriesId ? `&series_id=${seriesId}` : ""}`, undefined, { cookie });

/** A report, about revision 1 unless said otherwise: what the reader was shown. */
const report = (cookie: string, body: { page_id: string; place: number; revision?: number; note?: string | null }) =>
  call<{ id: number; error?: string }>("POST", "/manage/api/reports", { revision: 1, ...body }, { cookie });

/** Turns the reader's own adult switch on, as the profile page does. */
async function wantsAdult(cookie: string): Promise<void> {
  expect((await call("PATCH", "/auth/api/me", { show_adult: true }, { cookie })).status).toBe(200);
}

/** A unique word, so a search finds this test's lines and nobody else's. */
const word = (): string => `w${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;

describe("a published page's bubbles", () => {
  test("are its included text blocks that say something, in reading order, with box and both texts", async () => {
    const { chapterId, pageIds } = await chapterOf();
    await translateAndPublish(pageIds[0]!, [
      // Read right to left, top to bottom: block 2 (top right) first, then 1 (top left), then 3 (lower down)
      block(1, 20, 10, "左の吹き出し", "The left one"),
      block(2, 200, 12, "右の吹き出し", "The right one"),
      block(3, 100, 200, "下の吹き出し", null),
      block(4, 150, 300, "ドン", "BOOM", { kind: "sfx" }),
      block(5, 10, 350, "12", null, { include: false }),
      block(6, 60, 300, "……", "..."),
    ]);
    const reply = await bubblesOf(chapterId);
    expect(reply.status).toBe(200);
    expect(reply.body.pages).toHaveLength(1);
    expect(reply.body.pages[0]).toMatchObject({ page_id: pageIds[0], revision: 1 });
    expect(reply.body.pages[0]!.bubbles).toEqual([
      { place: 1, x: 200, y: 12, w: 40, h: 60, ja: "右の吹き出し", en: "The right one" },
      { place: 2, x: 20, y: 10, w: 40, h: 60, ja: "左の吹き出し", en: "The left one" },
      { place: 3, x: 100, y: 200, w: 40, h: 60, ja: "下の吹き出し", en: null },
    ]);
  });

  test("are none for a page nobody has published", async () => {
    const { chapterId, pageIds } = await chapterOf(2);
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, "一", "One")]);
    PageStore.writeJob(pageIds[1]!, { source: "upload", width: 300, height: 400, blocks: [block(1, 10, 10, "未公開", "Unpublished")] });
    const reply = await bubblesOf(chapterId);
    expect(reply.body.pages.map((page) => [page.revision, page.bubbles.length])).toEqual([[1, 1], [0, 0]]);
  });

  test("stay what was published while the Studio edits the blocks, and change with the next publish", async () => {
    const { chapterId, pageIds } = await chapterOf();
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, "前", "Before")]);
    PageStore.writeJob(pageIds[0]!, { source: "upload", width: 300, height: 400, blocks: [block(1, 10, 10, "後", "After")] });
    expect((await bubblesOf(chapterId)).body.pages[0]!.bubbles[0]).toMatchObject({ ja: "前", en: "Before" });
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, "後", "After")]);
    expect((await bubblesOf(chapterId)).body.pages[0]).toMatchObject({ revision: 2, bubbles: [{ ja: "後", en: "After" }] });
  });

  test("survive finalizing, which deletes the blocks they came from", async () => {
    const { chapterId, pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "残る", "It stays")]);
    for (const deleteRaw of [false, true]) {
      const done = await call<{ pages: { ok: boolean }[] }>("POST", "/studio/api/pages/finalize", { ids: [pageId], delete_raw: deleteRaw }, { cookie: owner.cookie });
      expect(done.body.pages[0]?.ok).toBe(true);
      expect((await PageStore.readJob(pageId))?.blocks).toEqual([]);
      expect((await bubblesOf(chapterId)).body.pages[0]!.bubbles).toEqual([{ place: 1, x: 10, y: 10, w: 40, h: 60, ja: "残る", en: "It stays" }]);
    }
  });

  test("go back with a rollback, as they were for the revision rolled back to", async () => {
    const { chapterId, pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "一回目", "First")]);
    await translateAndPublish(pageId, [block(1, 10, 10, "二回目", "Second"), block(2, 10, 200, "追加", "Added")]);
    const rolled = await call<{ revision: number }>("POST", `/studio/api/pages/${pageId}/rollback`, { revision: 1 }, { cookie: owner.cookie });
    expect(rolled.body.revision).toBe(3);
    expect((await bubblesOf(chapterId)).body.pages[0]).toMatchObject({ revision: 3, bubbles: [{ place: 1, ja: "一回目", en: "First" }] });
    expect((await bubblesOf(chapterId)).body.pages[0]!.bubbles).toHaveLength(1);
  });

  test("of an adult series are as hidden as the series", async () => {
    const { chapterId, pageIds } = await chapterOf(1, { adult: true });
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, "秘密", "Secret")]);
    expect((await bubblesOf(chapterId)).status).toBe(404);
    const reader = await signedIn("reader");
    expect((await bubblesOf(chapterId, reader.cookie)).status).toBe(404);
    await wantsAdult(reader.cookie);
    expect((await bubblesOf(chapterId, reader.cookie)).body.pages[0]!.bubbles[0]).toMatchObject({ ja: "秘密" });
  });

  test("are refused to a guest, like the pages, and any reader's", async () => {
    const { chapterId, pageIds } = await chapterOf();
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, "誰でも", "Anyone")]);
    expect((await call("GET", `/read/api/chapters/${chapterId}/bubbles`)).status).toBe(401);
    expect((await call("GET", `/read/api/pages/${pageIds[0]}/image`)).status).toBe(401);
    expect((await bubblesOf(chapterId)).status).toBe(200);
  });
});

describe("the original beside the translation", () => {
  const get = (path: string, cookie = reading.cookie): Promise<Response> =>
    app.handle(new Request(`http://localhost${path}`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }));
  /** "dark" for the translated result these tests write, "light" for the white original. */
  const colourOf = async (res: Response): Promise<"dark" | "light"> =>
    (await sharp(Buffer.from(await res.arrayBuffer())).stats()).dominant.r < 128 ? "dark" : "light";

  test("is served on asking, as a PNG or at reading size, while the page itself stays translated", async () => {
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "一", "One")]);
    expect(await colourOf(await get(`/read/api/pages/${pageId}/image`))).toBe("dark");
    const original = await get(`/read/api/pages/${pageId}/image?src=original`);
    expect(original.headers.get("content-type")).toBe("image/png");
    expect(await colourOf(original)).toBe("light");
    const sized = await get(`/read/api/pages/${pageId}/image?src=original&w=full`);
    expect(sized.headers.get("content-type")).toBe("image/webp");
    expect(await colourOf(sized)).toBe("light");
    expect(await colourOf(await get(`/read/api/pages/${pageId}/image?w=full`))).toBe("dark");
  });

  test("keeps its own reading-size images beside the translation's, rather than each replacing the other", async () => {
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "一", "One")]);
    await get(`/read/api/pages/${pageId}/image?w=full`);
    // Old enough that a variant of the same kind made now would remove it
    const dir = join(pageDir(pageId), "reader");
    const long = (Date.now() - PRUNE_AFTER_MS - 5_000) / 1000;
    for (const name of readdirSync(dir)) utimesSync(join(dir, name), long, long);
    await get(`/read/api/pages/${pageId}/image?src=original&w=full`);
    const cached = readdirSync(dir).sort();
    expect(cached).toHaveLength(2);
    expect(cached.some((name) => name.startsWith("original-"))).toBe(true);
    expect(cached.some((name) => name.startsWith("1-"))).toBe(true);
  });

  test("is said to be there, and isn't once a finalize deleted it", async () => {
    const { chapterId, pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "一", "One")]);
    const pageOf = async () => (await call<{ pages: { has_original: boolean }[] }>("GET", `/read/api/chapters/${chapterId}`, undefined, { cookie: reading.cookie })).body.pages[0]!;
    expect((await pageOf()).has_original).toBe(true);
    await call("POST", "/studio/api/pages/finalize", { ids: [pageId], delete_raw: true }, { cookie: owner.cookie });
    expect((await pageOf()).has_original).toBe(false);
    expect((await get(`/read/api/pages/${pageId}/image?src=original`)).status).toBe(404);
  });

  test("is hidden with an adult series, and a Studio draft has none to give", async () => {
    const { pageIds } = await chapterOf(1, { adult: true });
    expect((await get(`/read/api/pages/${pageIds[0]}/image?src=original`)).status).toBe(404);
    const workspace = await WorkspaceStore.create({ name: `Drafts ${crypto.randomUUID()}` });
    const form = new FormData();
    form.append("files", new File([await png()], "1.png", { type: "image/png" }));
    form.append("start_index", "0");
    const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.id}/pages`, form, { cookie: owner.cookie });
    expect((await get(`/read/api/pages/${upload.body.pages[0]!.id}/image?src=original`)).status).toBe(404);
  });
});

describe("this line is wrong", () => {
  test("a signed-in reader reports a bubble, and the Studio lists it on its block with what it said", async () => {
    const { chapterId, pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(7, 20, 10, "左", "Left"), block(3, 200, 10, "右", "Right")]);
    const reader = await signedIn("reader");
    const sent = await report(reader.cookie, { page_id: pageId, place: 2, note: "  should be 'on the left'  " });
    expect(sent.status).toBe(200);

    const listed = await call<{ reports: Record<string, unknown>[]; open: number }>("GET", `/studio/api/reports?page_id=${pageId}`, undefined, { cookie: owner.cookie });
    expect(listed.status).toBe(200);
    expect(listed.body.reports).toHaveLength(1);
    expect(listed.body.reports[0]).toMatchObject({
      id: sent.body.id, page_id: pageId, block: 7, place: 2, revision: 1, ja: "左", en: "Left",
      note: "should be 'on the left'", reported_by: reader.username, status: "open", chapter_id: chapterId,
    });
    expect(listed.body.open).toBeGreaterThanOrEqual(1);
    const byChapter = await call<{ reports: { id: number }[] }>("GET", `/studio/api/reports?chapter_id=${chapterId}`, undefined, { cookie: owner.cookie });
    expect(byChapter.body.reports.map((entry) => entry.id)).toEqual([sent.body.id]);
  });

  test("keeps what the line said when the page is published again", async () => {
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "元", "Old")]);
    const reader = await signedIn("reader");
    expect((await report(reader.cookie, { page_id: pageId, place: 1 })).status).toBe(200);
    await translateAndPublish(pageId, [block(1, 10, 10, "元", "Fixed")]);
    const listed = await call<{ reports: { en: string | null; note: string | null; revision: number }[] }>("GET", `/studio/api/reports?page_id=${pageId}`, undefined, { cookie: owner.cookie });
    expect(listed.body.reports[0]).toMatchObject({ en: "Old", note: null, revision: 1 });
  });

  test("is about the publish the reader saw: one published since is refused, and the line is looked at again", async () => {
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "前", "Before")]);
    await translateAndPublish(pageId, [block(1, 10, 10, "後", "After")]);
    const reader = await signedIn("reader");
    const stale = await report(reader.cookie, { page_id: pageId, place: 1, revision: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain("published again");
    expect((await call<{ reports: unknown[] }>("GET", `/studio/api/reports?page_id=${pageId}`, undefined, { cookie: owner.cookie })).body.reports).toEqual([]);
    expect((await report(reader.cookie, { page_id: pageId, place: 1, revision: 2 })).status).toBe(200);
  });

  test("about a line the next publish removed is told the page changed, not that the line is missing", async () => {
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "残る", "Stays"), block(2, 10, 200, "消える", "Goes")]);
    await translateAndPublish(pageId, [block(1, 10, 10, "残る", "Stays")]);
    const reader = await signedIn("reader");
    const stale = await report(reader.cookie, { page_id: pageId, place: 2, revision: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain("published again");
    // At the revision shown, a place that isn't there is simply not there
    expect((await report(reader.cookie, { page_id: pageId, place: 2, revision: 2 })).status).toBe(404);
  });

  test("published again while the report is on its way is still told the page changed", async () => {
    const { spyOn } = await import("bun:test");
    const { PageBubbleStore } = await import("@/stores/bubble-store");
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "一", "One"), block(2, 10, 200, "二", "Two")]);
    const reader = await signedIn("reader");
    const lookup = spyOn(PageBubbleStore, "currentAt");
    try {
      // The publish lands after the route read the page, before it looks the line up: the lookup sees the new one
      lookup.mockImplementationOnce(async (id, place) => {
        lookup.mockRestore();
        await translateAndPublish(pageId, [block(1, 10, 10, "一", "One"), block(2, 10, 200, "二", "Two, fixed")]);
        return PageBubbleStore.currentAt(id, place);
      });
      expect((await report(reader.cookie, { page_id: pageId, place: 2, revision: 1 })).status).toBe(409);
      // And when the new publish has no such line at all
      const again = spyOn(PageBubbleStore, "currentAt");
      again.mockImplementationOnce(async (id, place) => {
        again.mockRestore();
        await translateAndPublish(pageId, [block(1, 10, 10, "一", "One")]);
        return PageBubbleStore.currentAt(id, place);
      });
      expect((await report(reader.cookie, { page_id: pageId, place: 2, revision: 2 })).status).toBe(409);
    } finally {
      lookup.mockRestore();
    }
    expect((await call<{ reports: unknown[] }>("GET", `/studio/api/reports?page_id=${pageId}`, undefined, { cookie: owner.cookie })).body.reports).toEqual([]);
  });

  test("isn't opened again while its reader has a newer report on the line open", async () => {
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "二度", "Twice")]);
    const reader = await signedIn("reader");
    const first = await report(reader.cookie, { page_id: pageId, place: 1 });
    await call("PATCH", `/studio/api/reports/${first.body.id}`, { status: "resolved" }, { cookie: owner.cookie });
    const second = await report(reader.cookie, { page_id: pageId, place: 1 });
    expect(second.status).toBe(200);
    const reopen = await call<{ error: string }>("PATCH", `/studio/api/reports/${first.body.id}`, { status: "open" }, { cookie: owner.cookie });
    expect(reopen.status).toBe(409);
    const all = await call<{ reports: { id: number; status: string }[] }>("GET", `/studio/api/reports?page_id=${pageId}&status=all`, undefined, { cookie: owner.cookie });
    expect(all.body.reports.map((entry) => [entry.id, entry.status]).sort()).toEqual([[first.body.id, "resolved"], [second.body.id, "open"]].sort());
    // The database says so too, whatever got past the route's own check
    const { LineReportStore, AlreadyReported } = await import("@/stores/report-store");
    const row = (await LineReportStore.findById(second.body.id))!;
    await expect(LineReportStore.create({ ...row, id: undefined })).rejects.toBeInstanceOf(AlreadyReported);
  });

  test("lists a page at a time in the Studio, saying how many there are", async () => {
    const lines = Array.from({ length: 5 }, (_, i) => block(i + 1, 10, 10 + i * 70, `頁${i}`, `Line ${i}`, { h: 50 }));
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, lines);
    const reader = await signedIn("reader");
    for (let place = 1; place <= 5; place++) await report(reader.cookie, { page_id: pageId, place });
    const pageOf = (offset: number) =>
      call<{ reports: { place: number }[]; total: number }>("GET", `/studio/api/reports?page_id=${pageId}&limit=2&offset=${offset}`, undefined, { cookie: owner.cookie });
    const places = [];
    for (const offset of [0, 2, 4]) {
      const reply = await pageOf(offset);
      expect(reply.body.total).toBe(5);
      places.push(...reply.body.reports.map((entry) => entry.place));
    }
    expect(places).toEqual([1, 2, 3, 4, 5]);
    expect((await call("GET", `/studio/api/reports?limit=501`, undefined, { cookie: owner.cookie })).status).toBe(422);
  });

  test("is resolved in the Studio, and then leaves the open list", async () => {
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "直す", "Fix me")]);
    const reader = await signedIn("reader");
    const sent = await report(reader.cookie, { page_id: pageId, place: 1 });
    const resolved = await call<{ status: string; resolved_by: string | null }>("PATCH", `/studio/api/reports/${sent.body.id}`, { status: "resolved" }, { cookie: owner.cookie });
    expect(resolved.body).toMatchObject({ status: "resolved", resolved_by: owner.username });
    expect((await call<{ reports: unknown[] }>("GET", `/studio/api/reports?page_id=${pageId}`, undefined, { cookie: owner.cookie })).body.reports).toEqual([]);
    const all = await call<{ reports: { status: string }[] }>("GET", `/studio/api/reports?page_id=${pageId}&status=all`, undefined, { cookie: owner.cookie });
    expect(all.body.reports.map((entry) => entry.status)).toEqual(["resolved"]);
    // Resolved, the same reader may report the line again
    expect((await report(reader.cookie, { page_id: pageId, place: 1 })).status).toBe(200);
  });

  test("needs an account and a browser; the list and resolving need a contributor", async () => {
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "誰", "Who")]);
    expect((await call("POST", "/manage/api/reports", { page_id: pageId, place: 1, revision: 1 })).status).toBe(401);
    const key = await call<{ key: string }>("POST", "/auth/api/keys", { name: "tool" }, { cookie: owner.cookie });
    expect((await call("POST", "/manage/api/reports", { page_id: pageId, place: 1, revision: 1 }, { key: key.body.key })).status).toBe(403);
    const reader = await signedIn("reader");
    expect((await call("GET", "/studio/api/reports", undefined, { cookie: reader.cookie })).status).toBe(403);
    const sent = await report(reader.cookie, { page_id: pageId, place: 1 });
    expect((await call("PATCH", `/studio/api/reports/${sent.body.id}`, { status: "resolved" }, { cookie: reader.cookie })).status).toBe(403);
  });

  test("is refused for a line that isn't there, a page nobody published, a draft, or a hidden series", async () => {
    const reader = await signedIn("reader");
    const { pageIds } = await chapterOf(2);
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, "ある", "There")]);
    expect((await report(reader.cookie, { page_id: pageIds[0]!, place: 2 })).status).toBe(404);
    expect((await report(reader.cookie, { page_id: pageIds[1]!, place: 1 })).status).toBe(404);
    expect((await report(reader.cookie, { page_id: "no-such-page", place: 1 })).status).toBe(404);

    const adult = await chapterOf(1, { adult: true });
    await translateAndPublish(adult.pageIds[0]!, [block(1, 10, 10, "秘密", "Secret")]);
    expect((await report(reader.cookie, { page_id: adult.pageIds[0]!, place: 1 })).status).toBe(404);
    await wantsAdult(reader.cookie);
    expect((await report(reader.cookie, { page_id: adult.pageIds[0]!, place: 1 })).status).toBe(200);

    // A page taken out of its chapter is a draft again: its last publish is nobody's to report
    await call("DELETE", `/manage/api/pages/${pageIds[0]}`, undefined, { cookie: owner.cookie });
    expect((await report(reader.cookie, { page_id: pageIds[0]!, place: 1 })).status).toBe(404);
  });

  test("is once per line per reader until somebody deals with it", async () => {
    const { pageIds } = await chapterOf();
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, "一度", "Once")]);
    const reader = await signedIn("reader");
    expect((await report(reader.cookie, { page_id: pageIds[0]!, place: 1 })).status).toBe(200);
    expect((await report(reader.cookie, { page_id: pageIds[0]!, place: 1 })).status).toBe(409);
    // Somebody else may say so too
    expect((await report((await signedIn("reader")).cookie, { page_id: pageIds[0]!, place: 1 })).status).toBe(200);
  });

  test("has a short note, and a reader can send only so many in an hour", async () => {
    const lines = Array.from({ length: REPORTS_PER_WINDOW + 1 }, (_, i) => block(i + 1, 10, 10 + i * 15, `行${i}`, `Line ${i}`, { h: 10 }));
    const { pageIds } = await chapterOf();
    await translateAndPublish(pageIds[0]!, lines);
    const reader = await signedIn("reader");
    expect((await report(reader.cookie, { page_id: pageIds[0]!, place: 1, note: "x".repeat(501) })).status).toBe(422);
    for (let place = 1; place <= REPORTS_PER_WINDOW; place++) {
      expect((await report(reader.cookie, { page_id: pageIds[0]!, place })).status).toBe(200);
    }
    const over = await report(reader.cookie, { page_id: pageIds[0]!, place: REPORTS_PER_WINDOW + 1 });
    expect(over.status).toBe(429);
    // The window moves: reports from over an hour ago no longer count
    const { eq } = await import("drizzle-orm");
    await db.update(lineReports).set({ createdAt: "2000-01-01 00:00:00" }).where(eq(lineReports.userId, reader.id));
    expect((await report(reader.cookie, { page_id: pageIds[0]!, place: REPORTS_PER_WINDOW + 1 })).status).toBe(200);
  });

  test("goes with its page when the page is deleted", async () => {
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "消える", "Gone")]);
    const reader = await signedIn("reader");
    const sent = await report(reader.cookie, { page_id: pageId, place: 1 });
    await PageStore.deletePage(pageId);
    const { eq } = await import("drizzle-orm");
    expect(await db.select().from(lineReports).where(eq(lineReports.id, sent.body.id))).toEqual([]);
  });
});

describe("search in the dialogue", () => {
  test("finds Japanese of three characters or more through the index, and English whatever its case", async () => {
    const tag = word();
    const { seriesId, chapterId, pageIds } = await chapterOf(3);
    await translateAndPublish(pageIds[2]!, [block(1, 10, 10, `お前は誰だ${tag}`, `Who are you ${tag}?`)]);
    const japanese = await search(`お前は誰だ${tag}`);
    expect(japanese.body.method).toBe("index");
    expect(japanese.body.hits).toHaveLength(1);
    expect(japanese.body.hits[0]).toMatchObject({
      series_id: seriesId, chapter_id: chapterId, page_id: pageIds[2], page_number: 3, bubble: { place: 1, en: `Who are you ${tag}?` },
    });
    expect((await search(`WHO ARE YOU ${tag.toUpperCase()}`)).body.hits.map((hit) => hit.page_id)).toEqual([pageIds[2]]);
  });

  test("falls back to a plain search for one or two characters, which the trigram index can't take", async () => {
    const { seriesId, pageIds } = await chapterOf();
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, "はい", "Yes"), block(2, 10, 200, "いいえ", "No")]);
    const short = await search("はい", undefined, seriesId);
    expect(short.body.method).toBe("scan");
    expect(short.body.hits.map((hit) => hit.bubble.ja)).toEqual(["はい"]);
    expect((await search("い", undefined, seriesId)).body.hits.map((hit) => hit.bubble.ja)).toEqual(["はい", "いいえ"]);
    // LIKE's wildcards are only characters here
    expect((await search("%", undefined, seriesId)).body.hits).toEqual([]);
    expect((await search("_", undefined, seriesId)).body.hits).toEqual([]);
  });

  test("finds only what readers are served: not an older publish, not unpublished edits, not a draft", async () => {
    const before = word();
    const after = word();
    const unpublished = word();
    const { pageIds } = await chapterOf(2);
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, before, "x")]);
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, after, "x")]);
    PageStore.writeJob(pageIds[1]!, { source: "upload", width: 300, height: 400, blocks: [block(1, 10, 10, unpublished, "x")] });
    expect((await search(before)).body.hits).toEqual([]);
    expect((await search(after)).body.hits).toHaveLength(1);
    expect((await search(unpublished)).body.hits).toEqual([]);

    // A plain Studio draft publishes itself, and its bubbles are recorded — but it is in no chapter, so nobody reads it
    const draftText = word();
    const workspace = await WorkspaceStore.create({ name: `Drafts ${crypto.randomUUID()}` });
    const form = new FormData();
    form.append("files", new File([await png("#ffffff", 300, 400)], "1.png", { type: "image/png" }));
    form.append("start_index", "0");
    const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.id}/pages`, form, { cookie: owner.cookie });
    await translateAndPublish(upload.body.pages[0]!.id, [block(1, 10, 10, draftText, "x")]);
    expect((await search(draftText)).body.hits).toEqual([]);
  });

  test("leaves adult series out unless the reader asked for them", async () => {
    const secret = word();
    const { pageIds } = await chapterOf(1, { adult: true });
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, secret, "x")]);
    expect((await search(secret)).body.hits).toEqual([]);
    const reader = await signedIn("reader");
    expect((await search(secret, reader.cookie)).body.hits).toEqual([]);
    expect((await search(secret.slice(0, 2), reader.cookie)).body.hits.some((hit) => hit.page_id === pageIds[0])).toBe(false);
    await wantsAdult(reader.cookie);
    expect((await search(secret, reader.cookie)).body.hits).toHaveLength(1);
  });

  test("forgets a deleted page's lines", async () => {
    const gone = word();
    const { pageIds } = await chapterOf();
    await translateAndPublish(pageIds[0]!, [block(1, 10, 10, gone, "x")]);
    expect((await search(gone)).body.hits).toHaveLength(1);
    await PageStore.deletePage(pageIds[0]!);
    expect((await search(gone)).body.hits).toEqual([]);
    // The index itself let go of the row, not just the join
    const { Database } = await import("bun:sqlite");
    const raw = new Database(Bun.env.DATABASE_URL!, { readonly: true });
    const left = raw.query("SELECT count(*) AS n FROM page_bubbles_fts WHERE page_bubbles_fts MATCH ?").get(`"${gone}"`) as { n: number };
    raw.close();
    expect(left.n).toBe(0);
  });

  test("says when there are more than it returns, and refuses an empty search", async () => {
    const tag = word();
    const { seriesId, pageIds } = await chapterOf();
    await translateAndPublish(pageIds[0]!, Array.from({ length: 51 }, (_, i) => block(i + 1, 10, i * 7, `${tag} ${i}`, null, { h: 5 })));
    const reply = await search(tag, undefined, seriesId);
    expect(reply.body.hits).toHaveLength(50);
    expect(reply.body.more).toBe(true);
    expect((await search("   ")).status).toBe(422);
  });
});

test("the reader's page list says nothing about a page's blocks or reports", async () => {
  // Readers get bubbles from their own route; the chapter itself stays as it was
  const { chapterId } = await chapterOf();
  const reply = await call<{ pages: Record<string, unknown>[] }>("GET", `/read/api/chapters/${chapterId}`, undefined, { cookie: reading.cookie });
  expect(Object.keys(reply.body.pages[0]!).sort()).toEqual(
    ["chapter_id", "has_edits", "has_original", "has_result", "height", "id", "name", "published", "revision", "sort_order", "status", "updated_at", "width"],
  );
  expect(existsSync(join(pageDir(reply.body.pages[0]!.id as string), "original.png"))).toBe(true);
});

describe("pages published before bubbles were kept", () => {
  test("get them once from their blocks, where the blocks still say what the published image shows", async () => {
    const { eq, inArray } = await import("drizzle-orm");
    const { pageBubbles, serverSettings } = await import("@/db/schema");
    const { backfillBubblesOnce } = await import("@/services/published-bubbles");
    const { chapterId, pageIds } = await chapterOf(5);
    const [kept, edited, finalized, unrendered, noResult] = pageIds as [string, string, string, string, string];
    for (const pageId of pageIds) await translateAndPublish(pageId, [block(1, 10, 10, "昔", "Long ago")]);
    await call("POST", "/studio/api/pages/finalize", { ids: [finalized] }, { cookie: owner.cookie });
    // As a library from before: published, with nothing recorded
    await db.delete(pageBubbles).where(inArray(pageBubbles.pageId, pageIds));
    // Edited since: its blocks no longer say what readers see
    PageStore.writeJob(edited, { source: "upload", width: 300, height: 400, blocks: [block(1, 10, 10, "今", "Now")] });
    await PageStore.markStale(edited, ["render"]);
    // No render on record: nothing says the blocks are what the published image was drawn from
    PageStore.writeJob(unrendered, { source: "upload", width: 300, height: 400, blocks: [block(1, 10, 10, "途中", "Halfway")] });
    await PageStore.clearStages(unrendered);
    // A forced run that failed halfway removes the result too, while the old image stays published
    PageStore.writeJob(noResult, { source: "upload", width: 300, height: 400, blocks: [block(1, 10, 10, "途中", "Halfway")] });
    const { rmSync } = await import("node:fs");
    rmSync(join(pageDir(noResult), "result.png"));
    await db.delete(serverSettings).where(eq(serverSettings.key, "bubble_backfill_at"));

    expect(await backfillBubblesOnce()).toBeGreaterThanOrEqual(1);
    const pages = (await bubblesOf(chapterId)).body.pages;
    expect(pages.map((page) => page.bubbles.map((bubble) => bubble.ja))).toEqual([["昔"], [], [], [], []]);
    expect(pages[0]!.page_id).toBe(kept);
    // Once per server: the next boot leaves them be
    expect(await backfillBubblesOnce()).toBeNull();
  });
});

describe("publishing from Manage", () => {
  /** A published page edited since: a new result, then an edit after it, so the render is stale. */
  async function editedSinceRender(pageId: string): Promise<void> {
    PageStore.writeJob(pageId, { source: "upload", width: 300, height: 400, blocks: [block(1, 10, 10, "編集後", "Edited")] });
    await Bun.write(join(pageDir(pageId), "result.png"), await png("#202020", 300, 400));
    await PageStore.noteResultChanged(pageId);
    await PageStore.setStage(pageId, "render", "stale");
  }

  test("refuses a page whose render an edit made stale, so its image and its bubbles can't disagree", async () => {
    const { chapterId, pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "公開", "Published")]);
    await editedSinceRender(pageId);
    const refused = await call<{ error: string }>("POST", `/manage/api/pages/${pageId}/publish`, undefined, { cookie: owner.cookie });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("re-render");
    expect((await bubblesOf(chapterId)).body.pages[0]).toMatchObject({ revision: 1, bubbles: [{ ja: "公開" }] });
  });

  test("refuses a page being translated at once, rather than waiting for the run and publishing what it made", async () => {
    const { pageIds } = await chapterOf();
    const pageId = pageIds[0]!;
    await translateAndPublish(pageId, [block(1, 10, 10, "一", "One")]);
    await Bun.write(join(pageDir(pageId), "result.png"), await png("#101010", 300, 400));
    await PageStore.noteResultChanged(pageId);
    // A run holds the page's lock for as long as it translates
    const { withPageLock } = await import("@/queue/page-queue");
    let release!: () => void;
    const held = withPageLock(pageId, () => new Promise<void>((resolve) => { release = resolve; }));
    await PageStore.update(pageId, { status: "running" });
    const answer = await Promise.race([
      call<{ error: string }>("POST", `/manage/api/pages/${pageId}/publish`, undefined, { cookie: owner.cookie }),
      Bun.sleep(1500).then(() => "still waiting" as const),
    ]);
    // The run ends with a result that is fit to publish: a request that waited for it would now publish it
    await PageStore.update(pageId, { status: "done" });
    release();
    await held;
    expect(answer).not.toBe("still waiting");
    if (answer === "still waiting") return;
    expect(answer.status).toBe(409);
    expect(answer.body.error).toContain("still being translated");
    expect((await PageStore.findById(pageId))?.revision).toBe(1);
  });

  test("publishes a chapter's fit pages and leaves out, with why, the ones that aren't", async () => {
    const { chapterId, pageIds } = await chapterOf(2);
    const [fit, stale] = pageIds as [string, string];
    await translateAndPublish(fit, [block(1, 10, 10, "一", "One")]);
    await translateAndPublish(stale, [block(1, 10, 10, "二", "Two")]);
    await editedSinceRender(stale);
    // Only the stale one waits: the chapter answers 409, and nothing is published
    const refused = await call<{ error: string }>("POST", `/manage/api/chapters/${chapterId}/publish`, undefined, { cookie: owner.cookie });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("re-render");

    await Bun.write(join(pageDir(fit), "result.png"), await png("#101010", 300, 400));
    await PageStore.noteResultChanged(fit);
    const done = await call<{ published: number; skipped: { page_id: string; reason: string }[] }>(
      "POST", `/manage/api/chapters/${chapterId}/publish`, undefined, { cookie: owner.cookie },
    );
    expect(done.status).toBe(200);
    expect(done.body.published).toBe(1);
    expect(done.body.skipped).toEqual([{ page_id: stale, reason: expect.stringContaining("re-render") }]);
    expect((await bubblesOf(chapterId)).body.pages.map((entry) => entry.revision)).toEqual([2, 1]);
  });

  test("copies a draft whose render is stale into a chapter without publishing it", async () => {
    const { chapterId } = await chapterOf(0);
    const workspace = await WorkspaceStore.create({ name: `Drafts ${crypto.randomUUID()}` });
    const form = new FormData();
    form.append("files", new File([await png("#ffffff", 300, 400)], "1.png", { type: "image/png" }));
    form.append("start_index", "0");
    const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.id}/pages`, form, { cookie: owner.cookie });
    const draft = upload.body.pages[0]!.id;
    PageStore.writeJob(draft, { source: "upload", width: 300, height: 400, blocks: [block(1, 10, 10, "下書き", "Draft")] });
    await Bun.write(join(pageDir(draft), "result.png"), await png("#000000", 300, 400));
    await PageStore.noteResultChanged(draft);
    await PageStore.setStage(draft, "render", "stale");
    expect((await call("POST", `/manage/api/chapters/${chapterId}/pages/${draft}`, {}, { cookie: owner.cookie })).status).toBe(200);
    const [copy] = await PageStore.listByChapter(chapterId);
    expect(copy?.revision).toBe(0);
    expect((await bubblesOf(chapterId)).body.pages[0]!.bubbles).toEqual([]);
  });
});

test("an old revision's bubbles stay while its image does, when pruning the history fails", async () => {
  const { chapterId, pageIds } = await chapterOf();
  const pageId = pageIds[0]!;
  await translateAndPublish(pageId, [block(1, 10, 10, "最初", "First")]);
  // An image the pruning can't remove: a folder where revision 1's file was
  const { rmSync, mkdirSync, writeFileSync } = await import("node:fs");
  const first = join(pageDir(pageId), "history", "1.png");
  rmSync(first);
  mkdirSync(first);
  writeFileSync(join(first, "keep"), "x");
  const { HISTORY_LIMIT } = await import("@/services/page-history");
  for (let i = 0; i < HISTORY_LIMIT; i++) await translateAndPublish(pageId, [block(1, 10, 10, `版${i}`, "x")]);
  const { PageBubbleStore } = await import("@/stores/bubble-store");
  expect((await PageBubbleStore.forRevision(pageId, 1)).map((row) => row.sourceText)).toEqual(["最初"]);
  expect((await bubblesOf(chapterId)).body.pages[0]!.revision).toBe(HISTORY_LIMIT + 1);
  // Once it can go, so do its bubbles, with the image
  rmSync(first, { recursive: true });
  await translateAndPublish(pageId, [block(1, 10, 10, "次", "x")]);
  expect(await PageBubbleStore.forRevision(pageId, 1)).toEqual([]);
  expect(await PageBubbleStore.forRevision(pageId, 2)).toEqual([]);
  expect(await PageBubbleStore.forRevision(pageId, 3)).toHaveLength(1);
});
