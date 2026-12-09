/**
 * "Delete and purge": a page, chapter, volume or series removed for good with every page under it — rows, what hangs
 * off them, and the pages' folders — where the plain delete returns pages to the Inbox. Runs on the test run's own
 * DATA_DIR (test/preload.ts), never the server's data.
 */
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { eq, inArray } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, lineReports, pageBlocks, pageStages, pages, readingProgress, reviews, series, seriesTags, volumes } from "@/db/schema";
import { coverFilePath } from "@/services/library-covers";
import * as pageBatch from "@/services/page-batch";
import { CoverStore } from "@/stores/cover-store";
import { pageDir, PageStore } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

let admin = "";
let adminId = 0;
let contributor = "";
beforeAll(async () => {
  ({ cookie: admin, id: adminId } = await signedIn("admin"));
  ({ cookie: contributor } = await signedIn("contributor"));
});

/** Uploads `n` images into a chapter; their ids, in order. */
async function upload(chapterId: number, n: number): Promise<string[]> {
  const form = new FormData();
  for (let i = 0; i < n; i++) form.append("files", new File([await png(`#${(i * 50 + 30).toString(16).padStart(2, "0")}4488`)], `${i}.png`, { type: "image/png" }));
  const res = await call("POST", `/manage/api/chapters/${chapterId}/pages`, form, { cookie: admin });
  expect(res.status).toBe(200);
  return (await PageStore.listByChapter(chapterId)).map((page) => page.id);
}

/** What a page leaves behind that a purge must take: blocks, a stage, a line report. */
async function furnish(pageId: string): Promise<void> {
  await PageStore.writeJob(pageId, { source: "upload", width: 24, height: 32, blocks: [{ id: 1, kind: "text", x: 1, y: 1, w: 5, h: 5, include: true, source_text: "はい", translated_text: "Yes" }] } as never);
  await PageStore.setStage(pageId, "ocr", "fresh");
  db.insert(lineReports).values({ pageId, blockIdx: 0, place: 1, revision: 1, sourceText: "はい", userId: adminId }).run();
}

/**
 * A series with a volume holding one chapter of two pages, and an unsorted chapter of one, with a cover, a review of
 * each and somebody's progress in the first chapter.
 */
async function library() {
  const made = await call("POST", "/manage/api/series", { title: `Purge ${crypto.randomUUID()}`, tags: ["kept-nowhere"] }, { cookie: admin });
  const seriesId: number = made.body.series.id;
  const volume = await call("POST", "/manage/api/volumes", { series_id: seriesId, title: "Volume 1" }, { cookie: admin });
  const volumeId: number = volume.body.volumes[0].id;
  const inVolume = await call("POST", "/manage/api/chapters", { series_id: seriesId, volume_id: volumeId, title: "One" }, { cookie: admin });
  const unsorted = await call("POST", "/manage/api/chapters", { series_id: seriesId, title: "Two" }, { cookie: admin });
  const chapterA: number = inVolume.body.chapter_id;
  const chapterB: number = unsorted.body.chapter_id;
  const pagesA = await upload(chapterA, 2);
  const pagesB = await upload(chapterB, 1);
  for (const id of [...pagesA, ...pagesB]) await furnish(id);
  const form = new FormData();
  form.append("cover", new File([await png("#aa3344", 60, 90)], "cover.png", { type: "image/png" }));
  expect((await call("POST", `/manage/api/series/${seriesId}/covers`, form, { cookie: admin })).status).toBe(200);
  db.insert(reviews).values([{ target: "series", targetId: seriesId, userId: adminId, rating: 4 }, { target: "chapter", targetId: chapterA, userId: adminId, rating: 5 }]).run();
  db.insert(readingProgress).values({ userId: adminId, chapterId: chapterA, page: 2 }).run();
  return { seriesId, volumeId, chapterA, chapterB, pagesA, pagesB, covers: await CoverStore.paths(seriesId) };
}

const pageRows = (ids: readonly string[]) => db.select({ id: pages.id }).from(pages).where(inArray(pages.id, [...ids])).all();
const hanging = (ids: readonly string[]) => ({
  blocks: db.select().from(pageBlocks).where(inArray(pageBlocks.pageId, [...ids])).all().length,
  stages: db.select().from(pageStages).where(inArray(pageStages.pageId, [...ids])).all().length,
  reports: db.select().from(lineReports).where(inArray(lineReports.pageId, [...ids])).all().length,
});
const folders = (ids: readonly string[]) => ids.map((id) => existsSync(pageDir(id)));

describe("purging", () => {
  test("a series removes every page, row and file under it", async () => {
    const lib = await library();
    const all = [...lib.pagesA, ...lib.pagesB];
    expect(folders(all)).toEqual([true, true, true]);
    expect(lib.covers.every((cover) => existsSync(coverFilePath(cover)))).toBe(true);

    const preview = await call("GET", `/manage/api/purge/series/${lib.seriesId}`, undefined, { cookie: admin });
    expect(preview.body).toMatchObject({ kind: "series", pages: 3, chapters: 2, volumes: 1, blocked: null });

    const purged = await call("DELETE", `/manage/api/purge/series/${lib.seriesId}`, undefined, { cookie: admin });
    expect(purged.status).toBe(200);
    expect(purged.body).toEqual({ pages: 3, chapters: 2, volumes: 1, series: 1, folders_left: 0 });

    expect(pageRows(all)).toEqual([]);
    expect(hanging(all)).toEqual({ blocks: 0, stages: 0, reports: 0 });
    expect(folders(all)).toEqual([false, false, false]);
    expect(db.select().from(series).where(eq(series.id, lib.seriesId)).all()).toEqual([]);
    expect(db.select().from(chapters).where(inArray(chapters.id, [lib.chapterA, lib.chapterB])).all()).toEqual([]);
    expect(db.select().from(volumes).where(eq(volumes.id, lib.volumeId)).all()).toEqual([]);
    expect(db.select().from(seriesTags).where(eq(seriesTags.seriesId, lib.seriesId)).all()).toEqual([]);
    expect(db.select().from(readingProgress).where(eq(readingProgress.chapterId, lib.chapterA)).all()).toEqual([]);
    expect(db.select().from(reviews).where(inArray(reviews.targetId, [lib.seriesId, lib.chapterA])).all().filter((r) => (r.target === "series" && r.targetId === lib.seriesId) || (r.target === "chapter" && r.targetId === lib.chapterA))).toEqual([]);
    expect(lib.covers.some((cover) => existsSync(coverFilePath(cover)))).toBe(false);
    // Nothing parked is left for the start-up sweep either
    expect(await PageStore.sweepDeletedPageFolders()).toBe(0);
  });

  test("a volume removes its chapters and their pages, and leaves the rest of the series", async () => {
    const lib = await library();
    const purged = await call("DELETE", `/manage/api/purge/volume/${lib.volumeId}`, undefined, { cookie: admin });
    expect(purged.body).toMatchObject({ pages: 2, chapters: 1, volumes: 1, series: 0 });
    expect(pageRows(lib.pagesA)).toEqual([]);
    expect(folders(lib.pagesA)).toEqual([false, false]);
    expect(db.select().from(volumes).where(eq(volumes.id, lib.volumeId)).all()).toEqual([]);
    expect(db.select().from(chapters).where(eq(chapters.id, lib.chapterA)).all()).toEqual([]);
    expect(db.select().from(readingProgress).where(eq(readingProgress.chapterId, lib.chapterA)).all()).toEqual([]);
    // The other chapter, its page and its folder, and the series, stay
    expect(pageRows(lib.pagesB)).toHaveLength(1);
    expect(folders(lib.pagesB)).toEqual([true]);
    expect(db.select().from(chapters).where(eq(chapters.id, lib.chapterB)).all()).toHaveLength(1);
    expect(db.select().from(series).where(eq(series.id, lib.seriesId)).all()).toHaveLength(1);
  });

  test("a chapter removes its pages and itself, and nothing beside it", async () => {
    const lib = await library();
    const purged = await call("DELETE", `/manage/api/purge/chapter/${lib.chapterA}`, undefined, { cookie: admin });
    expect(purged.body).toMatchObject({ pages: 2, chapters: 1, volumes: 0, series: 0 });
    expect(pageRows(lib.pagesA)).toEqual([]);
    expect(hanging(lib.pagesA)).toEqual({ blocks: 0, stages: 0, reports: 0 });
    expect(folders(lib.pagesA)).toEqual([false, false]);
    expect(db.select().from(chapters).where(eq(chapters.id, lib.chapterA)).all()).toEqual([]);
    expect(db.select().from(reviews).where(eq(reviews.targetId, lib.chapterA)).all().filter((r) => r.target === "chapter")).toEqual([]);
    expect(db.select().from(volumes).where(eq(volumes.id, lib.volumeId)).all()).toHaveLength(1);
    expect(folders(lib.pagesB)).toEqual([true]);
  });

  test("a page removes it and its folder, and leaves its chapter", async () => {
    const lib = await library();
    const [gone, kept] = lib.pagesA as [string, string];
    const preview = await call("GET", `/manage/api/purge/page/${gone}`, undefined, { cookie: admin });
    expect(preview.body).toMatchObject({ kind: "page", pages: 1, chapters: 0, volumes: 0 });
    const purged = await call("DELETE", `/manage/api/purge/page/${gone}`, undefined, { cookie: admin });
    expect(purged.body).toMatchObject({ pages: 1, chapters: 0 });
    expect(pageRows([gone])).toEqual([]);
    expect(hanging([gone])).toEqual({ blocks: 0, stages: 0, reports: 0 });
    expect(folders([gone, kept])).toEqual([false, true]);
    expect(db.select().from(chapters).where(eq(chapters.id, lib.chapterA)).all()).toHaveLength(1);
  });

  test("keeps the copies made from a purged page: a Studio draft, and the same image in another chapter", async () => {
    const lib = await library();
    const source = lib.pagesA[0]!;
    // The same image filed into another series' chapter, and the chapter sent to the Studio as drafts
    const other = await call("POST", "/manage/api/series", { title: `Other ${crypto.randomUUID()}` }, { cookie: admin });
    const otherChapter: number = (await call("POST", "/manage/api/chapters", { series_id: other.body.series.id, title: "Elsewhere" }, { cookie: admin })).body.chapter_id;
    expect((await call("POST", `/manage/api/chapters/${otherChapter}/pages/${source}`, { keep_draft: true }, { cookie: admin })).status).toBe(200);
    const copy = (await PageStore.listByChapter(otherChapter))[0]!.id;
    expect((await call("POST", `/manage/api/chapters/${lib.chapterA}/to-studio`, undefined, { cookie: admin })).status).toBe(200);
    const drafts = db.select({ id: pages.id }).from(pages).where(inArray(pages.originPageId, lib.pagesA)).all().map((row) => row.id);
    expect(drafts.length).toBeGreaterThan(0);
    expect(folders([copy, ...drafts]).every(Boolean)).toBe(true);

    await call("DELETE", `/manage/api/purge/chapter/${lib.chapterA}`, undefined, { cookie: admin });
    expect(folders(lib.pagesA)).toEqual([false, false]);
    // Their own folders, untouched; a draft only forgets where it came from
    expect(folders([copy, ...drafts]).every(Boolean)).toBe(true);
    expect(existsSync(`${pageDir(copy)}/original.png`)).toBe(true);
    expect(pageRows([copy, ...drafts])).toHaveLength(1 + drafts.length);
    expect(db.select({ origin: pages.originPageId }).from(pages).where(inArray(pages.id, drafts)).all().every((row) => row.origin === null)).toBe(true);
  });

  test("is refused while a page is being translated or a run is going, and changes nothing", async () => {
    const lib = await library();
    await PageStore.update(lib.pagesB[0]!, { status: "running" });
    for (const [kind, id] of [["series", lib.seriesId], ["chapter", lib.chapterB], ["page", lib.pagesB[0]]] as const) {
      const refused = await call("DELETE", `/manage/api/purge/${kind}/${id}`, undefined, { cookie: admin });
      expect([kind, refused.status, refused.body.error]).toEqual([kind, 409, expect.stringContaining("still being translated")]);
    }
    expect((await call("GET", `/manage/api/purge/chapter/${lib.chapterB}`, undefined, { cookie: admin })).body.blocked).toContain("still being translated");
    await PageStore.update(lib.pagesB[0]!, { status: "done" });

    // A chapter run between pages has no page running, and is still going
    const going = spyOn(pageBatch, "batchRun").mockImplementation((key) => (key === `chapter:${lib.chapterA}` ? { running: true } as never : null));
    try {
      expect((await call("DELETE", `/manage/api/purge/volume/${lib.volumeId}`, undefined, { cookie: admin })).status).toBe(409);
    } finally {
      going.mockRestore();
    }
    expect(pageRows([...lib.pagesA, ...lib.pagesB])).toHaveLength(3);
    expect(folders([...lib.pagesA, ...lib.pagesB])).toEqual([true, true, true]);
  });

  test("is an admin's, in a browser", async () => {
    const lib = await library();
    for (const method of ["GET", "DELETE"]) {
      expect((await call(method, `/manage/api/purge/chapter/${lib.chapterB}`, undefined, { cookie: contributor })).status).toBe(403);
    }
    expect((await call("DELETE", `/manage/api/purge/chapter/${lib.chapterB}`)).status).toBe(401);
    expect((await call("DELETE", "/manage/api/purge/chapter/999999", undefined, { cookie: admin })).status).toBe(404);
    expect(pageRows(lib.pagesB)).toHaveLength(1);
  });
});

describe("the plain delete", () => {
  test("still returns a deleted series' pages to the Inbox, with their folders", async () => {
    const lib = await library();
    const all = [...lib.pagesA, ...lib.pagesB];
    expect((await call("DELETE", `/manage/api/series/${lib.seriesId}`, undefined, { cookie: contributor })).status).toBe(200);
    expect(db.select({ chapterId: pages.chapterId }).from(pages).where(inArray(pages.id, all)).all()).toEqual(all.map(() => ({ chapterId: null })));
    expect(folders(all)).toEqual([true, true, true]);
  });

  test("still unfiles a chapter's page, and leaves a volume's chapters unsorted", async () => {
    const lib = await library();
    expect((await call("DELETE", `/manage/api/pages/${lib.pagesB[0]}`, undefined, { cookie: contributor })).status).toBe(200);
    expect((await PageStore.findById(lib.pagesB[0]!))?.chapterId).toBeNull();
    expect((await call("DELETE", `/manage/api/volumes/${lib.volumeId}`, undefined, { cookie: contributor })).status).toBe(200);
    expect(db.select({ volumeId: chapters.volumeId }).from(chapters).where(eq(chapters.id, lib.chapterA)).get()).toEqual({ volumeId: null });
    expect(folders([...lib.pagesA, ...lib.pagesB])).toEqual([true, true, true]);
    expect((await call("DELETE", `/manage/api/chapters/${lib.chapterA}`, undefined, { cookie: contributor })).status).toBe(200);
    expect(pageRows(lib.pagesA)).toHaveLength(2);
  });
});
