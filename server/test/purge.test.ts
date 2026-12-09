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
import * as pageDiscard from "@/services/page-discard";
import { withPageLock } from "@/queue/page-queue";
import { publishDraft } from "@/services/draft-publish";
import { lockOrder } from "@/services/library-purge";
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

/** A purge as the Manage page does it: the preview, then the purge of exactly what it showed. */
async function purgeIt(kind: string, id: string | number) {
  const preview = await call("GET", `/manage/api/purge/${kind}/${id}`, undefined, { cookie: admin });
  expect(preview.status).toBe(200);
  return call("DELETE", `/manage/api/purge/${kind}/${id}?scope=${preview.body.scope}`, undefined, { cookie: admin });
}

/** A promise to settle by hand, for holding a lock while something else is tried. */
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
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

    const purged = await purgeIt("series", lib.seriesId);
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
    const purged = await purgeIt("volume", lib.volumeId);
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
    const purged = await purgeIt("chapter", lib.chapterA);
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
    const purged = await purgeIt("page", gone);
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

    await purgeIt("chapter", lib.chapterA);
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
      const refused = await purgeIt(kind, id!);
      expect([kind, refused.status, refused.body.error]).toEqual([kind, 409, expect.stringContaining("still being translated")]);
    }
    expect((await call("GET", `/manage/api/purge/chapter/${lib.chapterB}`, undefined, { cookie: admin })).body.blocked).toContain("still being translated");
    await PageStore.update(lib.pagesB[0]!, { status: "done" });

    // A chapter run between pages has no page running, and is still going
    const going = spyOn(pageBatch, "batchRun").mockImplementation((key) => (key === `chapter:${lib.chapterA}` ? { running: true } as never : null));
    try {
      expect((await purgeIt("volume", lib.volumeId)).status).toBe(409);
    } finally {
      going.mockRestore();
    }
    expect(pageRows([...lib.pagesA, ...lib.pagesB])).toHaveLength(3);
    expect(folders([...lib.pagesA, ...lib.pagesB])).toEqual([true, true, true]);
  });

  test("purges only what was confirmed: a page filed in since, or another series' preview, refuses it", async () => {
    const lib = await library();
    const shown = (await call("GET", `/manage/api/purge/chapter/${lib.chapterB}`, undefined, { cookie: admin })).body;
    expect(shown.pages).toBe(1);
    // Somebody files another page in while the confirmation is open
    const [, added] = await upload(lib.chapterB, 1);
    const refused = await call("DELETE", `/manage/api/purge/chapter/${lib.chapterB}?scope=${shown.scope}`, undefined, { cookie: admin });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("changed since you confirmed");
    expect(pageRows([...lib.pagesB, added!])).toHaveLength(2);
    expect(folders([...lib.pagesB, added!])).toEqual([true, true]);

    // A page alone, moved to another chapter since: what was confirmed was "this page of that chapter"
    const page = lib.pagesA[0]!;
    const one = (await call("GET", `/manage/api/purge/page/${page}`, undefined, { cookie: admin })).body.scope;
    expect((await call("PUT", `/manage/api/pages/${page}`, { chapter_id: lib.chapterB }, { cookie: admin })).status).toBe(200);
    expect((await call("DELETE", `/manage/api/purge/page/${page}?scope=${one}`, undefined, { cookie: admin })).status).toBe(409);
    expect(pageRows([page])).toHaveLength(1);

    // A confirmation of one series sent for another, as a page changed under the dialog would
    const other = await library();
    const a = (await call("GET", `/manage/api/purge/series/${lib.seriesId}`, undefined, { cookie: admin })).body.scope;
    expect((await call("DELETE", `/manage/api/purge/series/${other.seriesId}?scope=${a}`, undefined, { cookie: admin })).status).toBe(409);
    expect(db.select().from(series).where(eq(series.id, other.seriesId)).all()).toHaveLength(1);
    expect(folders([...other.pagesA, ...other.pagesB]).every(Boolean)).toBe(true);
  });

  test("a page moved out while the folders were set aside stops the purge, and everything is put back", async () => {
    const lib = await library();
    const [moved, stays] = lib.pagesA as [string, string];
    const elsewhere: number = (await call("POST", "/manage/api/chapters", { series_id: lib.seriesId, title: "Elsewhere" }, { cookie: admin })).body.chapter_id;
    const shown = (await call("GET", `/manage/api/purge/chapter/${lib.chapterA}`, undefined, { cookie: admin })).body.scope;
    // Moved by a route that takes no lock, at the worst moment: after the scope was read under the locks, while the
    // folders are being set aside
    const realPark = pageDiscard.parkPageFolder;
    let once = true;
    const park = spyOn(pageDiscard, "parkPageFolder").mockImplementation(async (id: string) => {
      if (once) {
        once = false;
        db.update(pages).set({ chapterId: elsewhere }).where(eq(pages.id, moved)).run();
      }
      return realPark(id);
    });
    try {
      const refused = await call("DELETE", `/manage/api/purge/chapter/${lib.chapterA}?scope=${shown}`, undefined, { cookie: admin });
      expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining("changed since you confirmed")]);
      expect(park).toHaveBeenCalled();
    } finally {
      park.mockRestore();
    }
    // Nothing deleted, every folder back where it was, and the moved page where it went
    expect(pageRows([moved, stays])).toHaveLength(2);
    expect(folders([moved, stays])).toEqual([true, true]);
    expect((await PageStore.findById(moved))?.chapterId).toBe(elsewhere);
    expect(db.select().from(chapters).where(eq(chapters.id, lib.chapterA)).all()).toHaveLength(1);
    expect(await PageStore.sweepDeletedPageFolders()).toBe(0);
  });

  test("a move waits for the page's lock, so it can't slip between a purge's reading and its deleting", async () => {
    const lib = await library();
    const page = lib.pagesB[0]!;
    // Each in turn: held, then let go
    for (const [request, after] of [
      [() => call("PUT", `/manage/api/pages/${page}`, { chapter_id: lib.chapterA }, { cookie: admin }), lib.chapterA],
      [() => call("DELETE", `/manage/api/pages/${page}`, undefined, { cookie: admin }), null],
    ] as const) {
      const before = (await PageStore.findById(page))?.chapterId;
      const held = deferred();
      const holding = withPageLock(page, () => held.promise);
      const sent = request();
      await Bun.sleep(50);
      expect((await PageStore.findById(page))?.chapterId).toBe(before);
      held.release();
      await holding;
      expect((await sent).status).toBe(200);
      expect((await PageStore.findById(page))?.chapterId).toBe(after);
    }
  });

  test("is refused at once while a page is being translated, rather than waiting for it and purging after", async () => {
    const lib = await library();
    const page = lib.pagesB[0]!;
    const { scope } = (await call("GET", `/manage/api/purge/page/${page}`, undefined, { cookie: admin })).body;
    // A translation holds the page's lock until it is done, and the page is running meanwhile
    await PageStore.update(page, { status: "running" });
    const held = deferred();
    const holding = withPageLock(page, () => held.promise);
    try {
      const answer = await Promise.race([
        call("DELETE", `/manage/api/purge/page/${page}?scope=${scope}`, undefined, { cookie: admin }),
        Bun.sleep(1000).then(() => null),
      ]);
      expect(answer?.status).toBe(409);
    } finally {
      await PageStore.update(page, { status: "done" });
      held.release();
      await holding;
    }
    expect(pageRows([page])).toHaveLength(1);
  });

  test("a page alone is refused while its chapter is being run, and its chapter is kept when it goes", async () => {
    const lib = await library();
    const page = lib.pagesA[1]!;
    const going = spyOn(pageBatch, "batchRun").mockImplementation((key) => (key === `chapter:${lib.chapterA}` ? { running: true } as never : null));
    try {
      const refused = await purgeIt("page", page);
      expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining("being run")]);
    } finally {
      going.mockRestore();
    }
    expect((await purgeIt("page", page)).status).toBe(200);
    expect(db.select().from(chapters).where(eq(chapters.id, lib.chapterA)).all()).toHaveLength(1);
  });

  test("takes a draft's lock before its origin's, as publishing does, so a purge and a publish can't wait on each other", async () => {
    const lib = await library();
    const origin = lib.pagesA[0]!;
    // A draft of a chapter page, filed into that same chapter: both are in the purge
    expect((await call("POST", `/manage/api/chapters/${lib.chapterA}/to-studio`, undefined, { cookie: admin })).status).toBe(200);
    const draft = db.select({ id: pages.id }).from(pages).where(eq(pages.originPageId, origin)).get()!.id;
    expect((await call("PUT", `/manage/api/pages/${draft}`, { chapter_id: lib.chapterA }, { cookie: admin })).status).toBe(200);
    // By id alone the origin would be locked first: it was made first
    expect(origin < draft).toBe(true);
    expect(lockOrder([origin, draft])).toEqual([draft, origin]);

    const { scope } = (await call("GET", `/manage/api/purge/chapter/${lib.chapterA}`, undefined, { cookie: admin })).body;
    const gate = deferred();
    // The Studio's publish: the draft's lock, then publishDraft takes the origin's
    const publishing = withPageLock(draft, async () => {
      await gate.promise;
      await publishDraft((await PageStore.findById(draft))!).catch(() => undefined);
    });
    const purging = call("DELETE", `/manage/api/purge/chapter/${lib.chapterA}?scope=${scope}`, undefined, { cookie: admin });
    // The purge takes what locks it can, then the publish goes on
    await Bun.sleep(50);
    gate.release();
    const outcome = await Promise.race([
      Promise.all([publishing, purging]).then(([, purged]) => purged.status),
      Bun.sleep(2000).then(() => "deadlocked"),
    ]);
    expect(outcome).not.toBe("deadlocked");
  });

  test("two purges can't wait on each other when one clears the other's origin link meanwhile", async () => {
    const lib = await library();
    const origin = lib.pagesA[0]!;
    const plain = lib.pagesB[0]!;
    // A draft of a page of chapter A, filed into chapter B beside a page made before it
    expect((await call("POST", `/manage/api/chapters/${lib.chapterA}/to-studio`, undefined, { cookie: admin })).status).toBe(200);
    const draft = db.select({ id: pages.id }).from(pages).where(eq(pages.originPageId, origin)).get()!.id;
    expect((await call("PUT", `/manage/api/pages/${draft}`, { chapter_id: lib.chapterB }, { cookie: admin })).status).toBe(200);
    expect(plain < draft).toBe(true);
    // Planned now, the draft goes first, its origin being above it; once that origin is gone, by id, after the other
    // page. Two purges planned either side of that would cross, but they run one at a time
    expect(lockOrder([plain, draft])).toEqual([draft, plain]);
    const scopeOf = async (kind: string, id: string | number) => (await call("GET", `/manage/api/purge/${kind}/${id}`, undefined, { cookie: admin })).body.scope as string;
    const [chapterScope, originScope] = [await scopeOf("chapter", lib.chapterB), await scopeOf("page", origin)];
    const purgeWith = (kind: string, id: string | number, scope: string) => call("DELETE", `/manage/api/purge/${kind}/${id}?scope=${scope}`, undefined, { cookie: admin });

    // Something holds the draft (a mask save, say) while a purge of chapter B waits for it
    const held = deferred();
    const holding = withPageLock(draft, () => held.promise);
    const first = purgeWith("chapter", lib.chapterB, chapterScope);
    await Bun.sleep(30);
    // The origin is purged, which clears the draft's link to it without its lock; then chapter B is purged again
    const originGone = purgeWith("page", origin, originScope);
    await Bun.sleep(80);
    const second = purgeWith("chapter", lib.chapterB, chapterScope);
    await Bun.sleep(30);
    held.release();
    await holding;
    const settled = await Promise.race([
      Promise.all([first, originGone, second]).then((answers) => answers.map((answer) => answer.status)),
      Bun.sleep(3000).then(() => "deadlocked" as const),
    ]);
    expect(settled).not.toBe("deadlocked");
    // The first purge took chapter B; the second found nothing left to purge
    expect(settled).toEqual([200, 200, 404]);
    expect(pageRows([plain, draft, origin])).toEqual([]);
  });

  test("puts every draft before its origin, however long the chain", async () => {
    // A page and 40 drafts each made from the one before, made in that order, so by id the origins come first
    const chain: string[] = [];
    for (let i = 0; i <= 40; i++) {
      const { page } = await PageStore.findOrCreate(crypto.randomUUID(), "test");
      if (i > 0) db.update(pages).set({ originPageId: chain[i - 1]! }).where(eq(pages.id, page.id)).run();
      chain.push(page.id);
    }
    const unrelated = (await PageStore.findOrCreate(crypto.randomUUID(), "test")).page.id;
    const order = lockOrder([...chain, unrelated].toReversed());
    for (let i = 1; i < chain.length; i++) {
      expect([i, order.indexOf(chain[i]!) < order.indexOf(chain[i - 1]!)]).toEqual([i, true]);
    }
    // Part of a chain: every page before its ancestors here, whatever is missing between. A ← B ← C with only A and C
    // here: C first, though A was made first and B isn't here to rank them by
    expect(lockOrder([chain[0]!, chain[2]!])).toEqual([chain[2]!, chain[0]!]);
    expect(lockOrder([chain[0]!, chain[39]!, chain[40]!])).toEqual([chain[40]!, chain[39]!, chain[0]!]);
    // A cycle, which copying never makes, still gives an order
    db.update(pages).set({ originPageId: chain[2]! }).where(eq(pages.id, chain[1]!)).run();
    db.update(pages).set({ originPageId: chain[1]! }).where(eq(pages.id, chain[2]!)).run();
    expect(lockOrder([chain[1]!, chain[2]!]).toSorted()).toEqual([chain[1]!, chain[2]!].toSorted());
  });

  test("a purge and two chained publishes can't close a circle through a page outside the purge", async () => {
    const lib = await library();
    // A in chapter A; B, a draft of A, filed in chapter B; C, a draft of B, filed back in chapter A. Purging chapter A
    // takes A and C, not B
    const a = lib.pagesA[0]!;
    expect((await call("POST", `/manage/api/chapters/${lib.chapterA}/to-studio`, undefined, { cookie: admin })).status).toBe(200);
    const b = db.select({ id: pages.id }).from(pages).where(eq(pages.originPageId, a)).get()!.id;
    expect((await call("PUT", `/manage/api/pages/${b}`, { chapter_id: lib.chapterB }, { cookie: admin })).status).toBe(200);
    expect((await call("POST", `/manage/api/chapters/${lib.chapterB}/to-studio`, undefined, { cookie: admin })).status).toBe(200);
    const c = db.select({ id: pages.id }).from(pages).where(eq(pages.originPageId, b)).get()!.id;
    expect((await call("PUT", `/manage/api/pages/${c}`, { chapter_id: lib.chapterA }, { cookie: admin })).status).toBe(200);
    // By id, A would be taken before C
    expect(a < c).toBe(true);
    const { scope } = (await call("GET", `/manage/api/purge/chapter/${lib.chapterA}`, undefined, { cookie: admin })).body;

    // Publishing C holds C and then takes B; publishing B holds B and then takes A
    const [goC, goB] = [deferred(), deferred()];
    const publishC = withPageLock(c, async () => {
      await goC.promise;
      await publishDraft((await PageStore.findById(c))!).catch(() => undefined);
    });
    const publishB = withPageLock(b, async () => {
      await goB.promise;
      await publishDraft((await PageStore.findById(b))!).catch(() => undefined);
    });
    const purging = call("DELETE", `/manage/api/purge/chapter/${lib.chapterA}?scope=${scope}`, undefined, { cookie: admin });
    await Bun.sleep(50);
    goB.release();
    await Bun.sleep(30);
    goC.release();
    const outcome = await Promise.race([
      Promise.all([publishB, publishC, purging]).then(() => "settled" as const),
      Bun.sleep(3000).then(() => "deadlocked" as const),
    ]);
    expect(outcome).toBe("settled");
  });

  test("runs one purge at a time", async () => {
    const [one, two] = [await library(), await library()];
    const parked: string[] = [];
    const realPark = pageDiscard.parkPageFolder;
    const park = spyOn(pageDiscard, "parkPageFolder").mockImplementation(async (id: string) => {
      parked.push(id);
      await Bun.sleep(5);
      return realPark(id);
    });
    try {
      const answers = await Promise.all([purgeIt("series", one.seriesId), purgeIt("series", two.seriesId)]);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    } finally {
      park.mockRestore();
    }
    // Every folder of whichever went first set aside before any of the other's: one switch from one to the other
    const ofOne = new Set([...one.pagesA, ...one.pagesB]);
    const whose = parked.map((id) => ofOne.has(id));
    expect(whose.filter((mine, i) => i > 0 && mine !== whose[i - 1])).toHaveLength(1);
    expect(parked).toHaveLength(6);
  });

  test("removes a cover added while the folders were being set aside", async () => {
    const lib = await library();
    const { scope } = (await call("GET", `/manage/api/purge/series/${lib.seriesId}`, undefined, { cookie: admin })).body;
    const realPark = pageDiscard.parkPageFolder;
    let added: string | null = null;
    const park = spyOn(pageDiscard, "parkPageFolder").mockImplementation(async (id: string) => {
      if (added === null) {
        const form = new FormData();
        form.append("cover", new File([await png("#33aa55", 60, 90)], "late.png", { type: "image/png" }));
        expect((await call("POST", `/manage/api/series/${lib.seriesId}/covers`, form, { cookie: admin })).status).toBe(200);
        added = (await CoverStore.paths(lib.seriesId)).find((path) => !lib.covers.includes(path)) ?? "";
      }
      return realPark(id);
    });
    try {
      expect((await call("DELETE", `/manage/api/purge/series/${lib.seriesId}?scope=${scope}`, undefined, { cookie: admin })).status).toBe(200);
    } finally {
      park.mockRestore();
    }
    expect(added).toBeTruthy();
    expect(existsSync(coverFilePath(added!))).toBe(false);
    expect(lib.covers.some((cover) => existsSync(coverFilePath(cover)))).toBe(false);
  });

  test("is an admin's, in a browser", async () => {
    const lib = await library();
    const { scope } = (await call("GET", `/manage/api/purge/chapter/${lib.chapterB}`, undefined, { cookie: admin })).body;
    for (const method of ["GET", "DELETE"]) {
      expect((await call(method, `/manage/api/purge/chapter/${lib.chapterB}?scope=${scope}`, undefined, { cookie: contributor })).status).toBe(403);
    }
    expect((await call("DELETE", `/manage/api/purge/chapter/${lib.chapterB}?scope=${scope}`)).status).toBe(401);
    expect((await call("DELETE", "/manage/api/purge/chapter/999999?scope=x", undefined, { cookie: admin })).status).toBe(404);
    // A purge names what it confirmed, always
    expect((await call("DELETE", `/manage/api/purge/chapter/${lib.chapterB}`, undefined, { cookie: admin })).status).toBe(422);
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
