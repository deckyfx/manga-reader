/**
 * Studio workspaces: the CRUD routes, and appending uploads in batches the way the extension will (P3 of
 * docs/PLAN_providers_workspaces.md).
 */
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withPageLock } from "@/queue/page-queue";
import * as pageChecks from "@/services/page-checks";
import * as pageJobs from "@/services/page-jobs";
import { pageDir, PageStore } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await signedIn("contributor"));
});

/** A multipart batch of images, as the extension uploads them. */
async function batch(startIndex: number, names: string[], sources?: unknown): Promise<FormData> {
  const form = new FormData();
  for (const [i, name] of names.entries()) {
    const bytes = name.endsWith(".txt") ? new TextEncoder().encode("not an image") : await png(`#${(i * 40 + 20).toString(16).padStart(2, "0")}6699`);
    form.append("files", new File([bytes], name));
  }
  form.append("start_index", String(startIndex));
  if (sources !== undefined) form.append("sources", JSON.stringify(sources));
  return form;
}

async function create(body: Record<string, unknown>): Promise<number> {
  const res = await call<{ id: number }>("POST", "/studio/api/workspaces", body, { cookie });
  expect(res.status).toBe(201);
  return res.body.id;
}

describe("workspaces", () => {
  test("are created, listed, found by source URL and renamed", async () => {
    const url = `https://example.test/series/chapter-${crypto.randomUUID()}`;
    const id = await create({ name: "  Chapter 12  ", source_url: url, source_provider: "generic", adult: false });

    const list = await call<{ id: number; name: string; pages: number }[]>("GET", "/studio/api/workspaces", undefined, { cookie });
    expect(list.body.find((w) => w.id === id)).toMatchObject({ name: "Chapter 12", pages: 0 });

    const bySource = await call<{ id: number }[]>("GET", `/studio/api/workspaces?source_url=${encodeURIComponent(url)}`, undefined, { cookie });
    expect(bySource.body.map((w) => w.id)).toEqual([id]);

    const renamed = await call("PATCH", `/studio/api/workspaces/${id}`, { name: "Ch. 12", adult: true }, { cookie });
    expect(renamed.status).toBe(200);
    expect(renamed.body.workspace).toMatchObject({ name: "Ch. 12", adult: true });
  });

  test("keep an import's tags as suggestions, normalised like series tags", async () => {
    const created = await call<{ id: number; tags: string[] }>(
      "POST", "/studio/api/workspaces",
      { name: "Tagged", tags: ["Parody:Azur Lane", "character:some name", "parody:azur lane "] },
      { cookie },
    );
    // Lower case, trimmed, each once — the same rule series tags follow, so they drop straight into a new series
    expect(created.body.tags).toEqual(["character:some name", "parody:azur lane"]);
    const listed = await call<{ id: number; tags: string[] }[]>("GET", "/studio/api/workspaces", undefined, { cookie });
    expect(listed.body.find((w) => w.id === created.body.id)?.tags).toEqual(["character:some name", "parody:azur lane"]);
  });

  test("need a name, a contributor, and an existing id", async () => {
    expect((await call("POST", "/studio/api/workspaces", { name: "   " }, { cookie })).status).toBe(422);
    const reader = await signedIn("reader");
    expect((await call("POST", "/studio/api/workspaces", { name: "x" }, { cookie: reader.cookie })).status).toBe(403);
    expect((await call("GET", "/studio/api/workspaces/999999", undefined, { cookie })).status).toBe(404);
    expect((await call("POST", "/studio/api/workspaces/999999/pages", await batch(0, ["a.png"]), { cookie })).status).toBe(404);
  });

  test("append uploads in order, and a retried batch adds nothing twice", async () => {
    const id = await create({ name: "Import" });
    const first = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["001.png", "002.png"], ["https://img.test/1.png", "https://img.test/2.png"]), { cookie });
    expect(first.status).toBe(200);
    expect(first.body.imported).toBe(2);
    expect(first.body.pages.map((p: { name: string; source: string }) => [p.name, p.source])).toEqual([["001", "https://img.test/1.png"], ["002", "https://img.test/2.png"]]);

    // The same batch again (a dropped connection): both positions are already filled
    const retry = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["001.png", "002.png"]), { cookie });
    expect(retry.body).toMatchObject({ imported: 0, existing: [0, 1] });

    // Two copies of the next batch at once still store it once
    const [a, b] = await Promise.all([
      call("POST", `/studio/api/workspaces/${id}/pages`, await batch(2, ["003.png", "004.txt"]), { cookie }),
      call("POST", `/studio/api/workspaces/${id}/pages`, await batch(2, ["003.png", "004.txt"]), { cookie }),
    ]);
    expect(a.body.imported + b.body.imported).toBe(1);
    const detail = await call("GET", `/studio/api/workspaces/${id}`, undefined, { cookie });
    expect(detail.body.pages.map((p: { name: string }) => p.name)).toEqual(["001", "002", "003"]);
    expect(detail.body.workspace).toMatchObject({ pages: 3, idle: 3, done: 0 });
    expect(a.body.skipped.concat(b.body.skipped)).toContainEqual({ name: "004.txt", index: 3, reason: "not an image, or it could not be stored" });
  });

  test("append past a gap left by a deleted page", async () => {
    const id = await create({ name: "Gappy" });
    const first = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["1.png", "2.png"]), { cookie });
    const gone: string = first.body.pages[0].id;
    expect((await call("DELETE", `/studio/api/pages/${gone}`, undefined, { cookie })).status).toBe(200);

    // Position 0 is free again, but the next batch belongs after page 2 — the client is told where that is
    const detail = await call("GET", `/studio/api/workspaces/${id}`, undefined, { cookie });
    expect(detail.body.workspace.next_index).toBe(2);
    const added = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(detail.body.workspace.next_index, ["3.png"]), { cookie });
    expect(added.body).toMatchObject({ imported: 1, existing: [] });
    expect(added.body.pages.map((p: { name: string }) => p.name)).toEqual(["2", "3"]);
  });

  test("take a single file with its source, as a page-at-a-time import sends it", async () => {
    const id = await create({ name: "One at a time" });
    // One file and one source: form data sends that source as a plain string, not a one-item list
    const form = new FormData();
    form.append("files", new File([await png("#123456")], "001.png"));
    form.append("start_index", "0");
    form.append("sources", "https://exhentai.test/s/abc/1-1");

    const res = await call("POST", `/studio/api/workspaces/${id}/pages`, form, { cookie });
    expect(res.status).toBe(200);
    expect(res.body.pages[0]).toMatchObject({ source: "https://exhentai.test/s/abc/1-1" });
  });

  test("refuse a sources list that doesn't match the files", async () => {
    const id = await create({ name: "Mismatch" });
    const res = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["a.png", "b.png"], ["only one"]), { cookie });
    expect(res.status).toBe(422);
  });

  test("keep their pages out of the loose list", async () => {
    const id = await create({ name: "Listed apart" });
    const upload = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["only.png"]), { cookie });
    const pageId: string = upload.body.pages[0].id;
    const loose = (await call<{ id: string }[]>("GET", "/studio/api/pages", undefined, { cookie })).body.map((p) => p.id);
    expect(loose).not.toContain(pageId);
  });

  test("take their pages with them when closed, by default", async () => {
    const id = await create({ name: "To close" });
    const upload = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["a.png", "b.png"]), { cookie });
    const pageIds: string[] = upload.body.pages.map((p: { id: string }) => p.id);

    const closed = await call("DELETE", `/studio/api/workspaces/${id}`, undefined, { cookie });
    expect(closed.body).toMatchObject({ pages_deleted: 2, pages_kept: 0 });
    for (const pageId of pageIds) expect((await call("GET", `/studio/api/pages/${pageId}`, undefined, { cookie })).status).toBe(404);
  });

  test("leave their pages loose when asked to keep them", async () => {
    const id = await create({ name: "Keep mine" });
    const upload = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["only.png"]), { cookie });
    const pageId: string = upload.body.pages[0].id;

    const closed = await call("DELETE", `/studio/api/workspaces/${id}?keep_pages=true`, undefined, { cookie });
    expect(closed.body).toMatchObject({ pages_deleted: 0, pages_kept: 1 });
    const page = await call("GET", `/studio/api/pages/${pageId}`, undefined, { cookie });
    expect(page.body.page.workspace_id).toBeNull();
    const loose = (await call<{ id: string }[]>("GET", "/studio/api/pages", undefined, { cookie })).body.map((p) => p.id);
    expect(loose).toContain(pageId);
  });

  test("never delete a page that was filed into a chapter, even when closing takes the rest", async () => {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Close ${crypto.randomUUID()}` }, { cookie });
    const made = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie });
    const id = await create({ name: "Filed then closed" });
    const upload = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["a.png"]), { cookie });
    const pageId: string = upload.body.pages[0].id;
    await call("POST", `/studio/api/workspaces/${id}/file`, { chapter_id: made.body.unsorted[0]!.id }, { cookie });

    const closed = await call("DELETE", `/studio/api/workspaces/${id}`, undefined, { cookie });
    // Readers are served that page as part of the chapter: closing the workspace only detaches it
    expect(closed.body).toMatchObject({ pages_deleted: 0, pages_kept: 1 });
    const page = await call("GET", `/studio/api/pages/${pageId}`, undefined, { cookie });
    expect(page.status).toBe(200);
    expect(page.body.page.chapter_id).toBe(made.body.unsorted[0]!.id);
  });

  test("can't be published until they are filed into a chapter", async () => {
    const id = await create({ name: "Not filed yet" });
    const published = await call("POST", `/studio/api/workspaces/${id}/publish`, undefined, { cookie });
    expect(published.status).toBe(409);
    expect(published.body.error).toContain("file this workspace into a chapter");
  });
});

describe("running a workspace", () => {
  test("reports what a run would do, refuses an unknown workspace, and runs once at a time", async () => {
    expect((await call("GET", "/studio/api/workspaces/999999/run", undefined, { cookie })).status).toBe(404);
    expect((await call("POST", "/studio/api/workspaces/999999/run", {}, { cookie })).status).toBe(404);

    const id = await create({ name: "Run me" });
    expect((await call("GET", `/studio/api/workspaces/${id}/run`, undefined, { cookie })).body).toEqual({ workspace_id: id, pending: 0 });

    await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["001.png", "002.png"]), { cookie });
    // Freshly imported pages have an original and no stages, so both are waiting to be translated
    expect((await call("GET", `/studio/api/workspaces/${id}/run`, undefined, { cookie })).body).toEqual({ workspace_id: id, pending: 2 });

    // Two starts at once are serialised by the workspace lock: the second is refused while the first is going, or
    // starts its own run once that one is over. What must not happen is two runs at once.
    const [a, b] = await Promise.all([
      call("POST", `/studio/api/workspaces/${id}/run`, {}, { cookie }),
      call("POST", `/studio/api/workspaces/${id}/run`, {}, { cookie }),
    ]);
    expect([a.status, b.status].filter((code) => code === 202).length).toBeGreaterThan(0);
    expect([a.status, b.status].every((code) => code === 202 || code === 409)).toBe(true);
    const started = a.status === 202 ? a.body : b.body;
    expect(started).toMatchObject({ workspaceId: id, total: 2 });

    // The models aren't loaded in a test run, so each page is refused and counted; the run still finishes cleanly
    let state = started;
    for (let i = 0; i < 50 && state.running; i++) {
      await Bun.sleep(20);
      state = (await call("GET", `/studio/api/workspaces/${id}/run`, undefined, { cookie })).body;
    }
    expect(state).toMatchObject({ running: false, total: 2, done: 0, failed: 2 });
    expect(state.error).toContain("not ready");
    // A finished run still says what a new one would take, so Run all can tell there's nothing left (here: both)
    expect((await call("GET", `/studio/api/workspaces/${id}/run`, undefined, { cookie })).body).toMatchObject({ running: false, pending: 2 });
  });
});

describe("filing a workspace into a chapter", () => {
  test("moves its pages in order and binds the workspace to the chapter", async () => {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Filed ${crypto.randomUUID()}` }, { cookie });
    const seriesId = series.body.series.id;
    const detail = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: seriesId, title: "Chapter 1" }, { cookie });
    const chapterId = detail.body.unsorted[0]!.id;

    const id = await create({ name: "To file" });
    await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["a.png", "b.png"]), { cookie });

    const filed = await call("POST", `/studio/api/workspaces/${id}/file`, { chapter_id: chapterId }, { cookie });
    expect(filed.status).toBe(200);
    // Nothing is translated yet, so nothing is published: the pages move and wait to be run
    expect(filed.body).toMatchObject({ filed: 2, published: 0, skipped: [] });
    expect(filed.body.workspace.chapter_id).toBe(chapterId);

    // They are the chapter's pages now, in workspace order, and still listed with the workspace
    const inChapter = await call<{ id: string }[]>("GET", `/studio/api/pages?filed=chapter&chapter_id=${chapterId}`, undefined, { cookie });
    expect(inChapter.body.map((p) => p.id).sort()).toEqual(filed.body.pages.map((p: { id: string }) => p.id).sort());
    expect(filed.body.pages.every((p: { chapter_id: number | null }) => p.chapter_id === chapterId)).toBe(true);
  });

  test("publishes a page that is ready, and says why one isn't", async () => {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Ready ${crypto.randomUUID()}` }, { cookie });
    const made = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie });
    const chapterId = made.body.unsorted[0]!.id;
    const id = await create({ name: "Half done" });
    const uploaded = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["ready.png", "raw.png"]), { cookie });
    const readyId: string = uploaded.body.pages[0].id;

    // Stand in for a burn on the first page only; the second has never been run
    await Bun.write(join(pageDir(readyId), "result.png"), await png("#445566"));
    // …and a stale render on it would mean readers get an image that isn't current
    const stalePage: string = uploaded.body.pages[1].id;
    await Bun.write(join(pageDir(stalePage), "result.png"), await png("#665544"));
    await PageStore.setStage(stalePage, "render", "stale");

    const filed = await call("POST", `/studio/api/workspaces/${id}/file`, { chapter_id: chapterId }, { cookie });
    expect(filed.body).toMatchObject({ filed: 2, published: 1 });
    expect(filed.body.skipped[0].reason).toContain("moved, not published");

    const page = await call("GET", `/studio/api/pages/${readyId}`, undefined, { cookie });
    expect(page.body.page).toMatchObject({ revision: 1, published: true, chapter_id: chapterId });
  });

  test("won't file a workspace that already works on a chapter", async () => {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Twice ${crypto.randomUUID()}` }, { cookie });
    const made = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie });
    const chapterId = made.body.unsorted[0]!.id;
    const id = await create({ name: "Filed once" });
    await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["a.png"]), { cookie });

    expect((await call("POST", `/studio/api/workspaces/${id}/file`, { chapter_id: chapterId }, { cookie })).status).toBe(200);
    // Filing again would move its pages out from under the chapter it is bound to
    expect((await call("POST", `/studio/api/workspaces/${id}/file`, { chapter_id: chapterId }, { cookie })).status).toBe(409);
  });

  test("refuse an unknown workspace or chapter", async () => {
    const id = await create({ name: "Nowhere" });
    expect((await call("POST", `/studio/api/workspaces/${id}/file`, { chapter_id: 999999 }, { cookie })).status).toBe(404);
    expect((await call("POST", "/studio/api/workspaces/999999/file", { chapter_id: 1 }, { cookie })).status).toBe(404);
  });
});

describe("sending a chapter to the Studio", () => {
  /** A series with one chapter holding `count` imported pages. */
  async function chapterWithPages(count: number): Promise<{ chapterId: number; pageIds: string[] }> {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Sent ${crypto.randomUUID()}` }, { cookie });
    const detail = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "Chapter 1" }, { cookie });
    const chapterId = detail.body.unsorted[0]!.id;
    const form = new FormData();
    for (let i = 0; i < count; i++) form.append("files", new File([await png(`#${(i + 3).toString(16).repeat(6)}`)], `p${i}.png`));
    await call("POST", `/manage/api/chapters/${chapterId}/pages`, form, { cookie });
    const inChapter = await call<{ id: string }[]>("GET", `/studio/api/pages?filed=chapter&chapter_id=${chapterId}`, undefined, { cookie });
    return { chapterId, pageIds: inChapter.body.map((p) => p.id) };
  }

  test("copies each page as a draft, and sending again only picks up what is missing", async () => {
    const { chapterId, pageIds } = await chapterWithPages(2);

    const sent = await call("POST", `/manage/api/chapters/${chapterId}/to-studio`, undefined, { cookie });
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ copied: 2, existing: 0, skipped: [] });

    const detail = await call("GET", `/studio/api/workspaces/${sent.body.workspace_id}`, undefined, { cookie });
    expect(detail.body.workspace.chapter_id).toBe(chapterId);
    // The drafts are loose copies pointing back at the chapter's pages, which readers still get
    expect(detail.body.pages.map((p: { origin_page_id: string }) => p.origin_page_id).sort()).toEqual([...pageIds].sort());
    expect(detail.body.pages.every((p: { chapter_id: number | null }) => p.chapter_id === null)).toBe(true);

    const again = await call("POST", `/manage/api/chapters/${chapterId}/to-studio`, undefined, { cookie });
    expect(again.body).toMatchObject({ workspace_id: sent.body.workspace_id, copied: 0, existing: 2 });
  });

  test("publishing a draft publishes its chapter page instead", async () => {
    const { chapterId, pageIds } = await chapterWithPages(1);
    const originId = pageIds[0]!;
    const sent = await call("POST", `/manage/api/chapters/${chapterId}/to-studio`, undefined, { cookie });
    const detail = await call("GET", `/studio/api/workspaces/${sent.body.workspace_id}`, undefined, { cookie });
    const draftId: string = detail.body.pages[0].id;

    // Nothing has been rendered, so there is nothing readers could be given yet
    expect((await call("POST", `/studio/api/pages/${draftId}/publish`, undefined, { cookie })).status).toBe(409);

    // Stand in for a burn: the draft now holds a result the chapter page doesn't have
    await mkdir(pageDir(draftId), { recursive: true });
    await Bun.write(join(pageDir(draftId), "result.png"), await png("#112233"));

    // Its open checks are counted on the page that went out, which is compared with its chapter, not the draft — and
    // while that page is still locked, so an edit queued behind the publish isn't counted with it
    const count = pageChecks.checkPage;
    let editRanFirst = null as boolean | null;
    const counted = spyOn(pageChecks, "checkPage").mockImplementation(async (pageId) => {
      let edited = false;
      const edit = withPageLock(originId, async () => { edited = true; });
      await Bun.sleep(5);
      editRanFirst = edited;
      void edit;
      return count(pageId);
    });
    let published;
    try {
      published = await call("POST", `/studio/api/pages/${draftId}/publish`, undefined, { cookie });
      expect(counted.mock.calls.map(([pageId]) => pageId)).toEqual([originId]);
      expect(editRanFirst).toBe(false);
    } finally {
      counted.mockRestore();
    }
    expect(published.status).toBe(200);
    expect(published.body.revision).toBe(1);

    // The chapter page is the one published, and the draft stays in the workspace to edit again
    const origin = await call("GET", `/studio/api/pages/${originId}`, undefined, { cookie });
    expect(origin.body.page).toMatchObject({ revision: 1, published: true, has_result: true });
    const after = await call("GET", `/studio/api/workspaces/${sent.body.workspace_id}`, undefined, { cookie });
    expect(after.body.pages.map((p: { id: string }) => p.id)).toEqual([draftId]);
    // Measured against its origin, the draft has nothing unpublished left
    expect(after.body.pages[0]).toMatchObject({ published: true, has_edits: false });
  });

  test("publishing the pages named publishes only those: one edited since the warning waits", async () => {
    const { chapterId } = await chapterWithPages(2);
    const sent = await call("POST", `/manage/api/chapters/${chapterId}/to-studio`, undefined, { cookie });
    const id = sent.body.workspace_id;
    const detail = await call("GET", `/studio/api/workspaces/${id}`, undefined, { cookie });
    const [first, second]: string[] = detail.body.pages.map((p: { id: string }) => p.id);
    for (const draftId of [first!, second!]) {
      await mkdir(pageDir(draftId), { recursive: true });
      await Bun.write(join(pageDir(draftId), "result.png"), await png("#445566"));
      await PageStore.noteResultChanged(draftId);
    }
    const published = await call("POST", `/studio/api/workspaces/${id}/publish`, { page_ids: [first] }, { cookie });
    expect(published.status).toBe(200);
    expect(published.body).toMatchObject({ published: 1, skipped: [] });
    const pages: { id: string; has_edits: boolean }[] = published.body.pages;
    expect(pages.map((p) => [p.id, p.has_edits])).toEqual([[first, false], [second, true]]);
  });

  test("publish all reports what it published", async () => {
    const { chapterId } = await chapterWithPages(1);
    const sent = await call("POST", `/manage/api/chapters/${chapterId}/to-studio`, undefined, { cookie });
    const id = sent.body.workspace_id;
    // No results anywhere: nothing to publish, and nothing refused either
    expect((await call("POST", `/studio/api/workspaces/${id}/publish`, undefined, { cookie })).body).toMatchObject({ published: 0, skipped: [] });
    expect((await call("POST", "/studio/api/workspaces/999999/publish", undefined, { cookie })).status).toBe(404);
  });
});

describe("an archive's pages", () => {
  /** A form carrying one archive built from `entries`, as the Studio sends a zip or tar. */
  async function archiveForm(entries: Record<string, Uint8Array | string>, startIndex: number, options: Bun.ArchiveOptions | Bun.ZipArchiveOptions = { format: "zip" }, name = "chapter.zip"): Promise<FormData> {
    const bytes = await new Bun.Archive(entries, options).bytes();
    const form = new FormData();
    form.append("file", new File([bytes], name));
    form.append("start_index", String(startIndex));
    return form;
  }

  test("are the images inside its one folder, in name order, and nothing deeper", async () => {
    const id = await create({ name: "Zipped" });
    const form = await archiveForm({
      "Chapter 3/10.png": await png("#aa3366"),
      "Chapter 3/2.png": await png("#33aa66"),
      "Chapter 3/extras/1.png": await png("#3366aa"),
      "Chapter 3/credits.txt": "thanks",
      "__MACOSX/Chapter 3/._2.png": "fork",
    }, 0);
    const res = await call<{ imported: number; folder: string | null; left: number; pages: { name: string }[] }>("POST", `/studio/api/workspaces/${id}/pages/archive`, form, { cookie });
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(2);
    expect(res.body.folder).toBe("Chapter 3");
    expect(res.body.pages.map((page) => page.name)).toEqual(["2", "10"]);
    // Only images are read out of an archive, and only at the levels the rule reads: the text file, the folder deeper
    // and the resource fork never leave it
    expect(res.body.left).toBe(0);

    // The same archive again at the same start is a retry: both positions are held already
    const again = await call<{ imported: number; existing: number[] }>("POST", `/studio/api/workspaces/${id}/pages/archive`, await archiveForm({
      "Chapter 3/10.png": await png("#aa3366"),
      "Chapter 3/2.png": await png("#33aa66"),
    }, 0), { cookie });
    expect(again.body.imported).toBe(0);
    expect(again.body.existing).toEqual([0, 1]);
  });

  test("are read out of a gzipped tar too, from its top", async () => {
    const id = await create({ name: "Tarred" });
    const form = await archiveForm({ "b.png": await png("#123456"), "a.png": await png("#654321"), "sub/c.png": await png("#111111") }, 0, { compress: "gzip" }, "chapter.tar.gz");
    const res = await call<{ imported: number; folder: string | null; pages: { name: string }[] }>("POST", `/studio/api/workspaces/${id}/pages/archive`, form, { cookie });
    expect(res.status).toBe(200);
    expect(res.body.pages.map((page) => page.name)).toEqual(["a", "b"]);
    expect(res.body.folder).toBeNull();
  });

  test("are found when a tar tool wrote ./ before every name", async () => {
    const id = await create({ name: "Dotted" });
    const res = await call<{ imported: number; folder: string | null; pages: { name: string }[] }>("POST", `/studio/api/workspaces/${id}/pages/archive`,
      await archiveForm({ "./2.png": await png("#224466"), "./1.png": await png("#446622") }, 0, {}, "dotted.tar"), { cookie });
    expect(res.status).toBe(200);
    expect(res.body.pages.map((page) => page.name)).toEqual(["1", "2"]);
  });

  test("come from the one folder of images, beside one holding only deeper folders", async () => {
    const id = await create({ name: "One of images" });
    const res = await call<{ folder: string | null; pages: { name: string }[] }>("POST", `/studio/api/workspaces/${id}/pages/archive`,
      await archiveForm({ "a/1.png": await png("#662244"), "b/deep/2.png": await png("#226644") }, 0), { cookie });
    expect(res.status).toBe(200);
    expect(res.body.folder).toBe("a");
    expect(res.body.pages.map((page) => page.name)).toEqual(["1"]);
  });

  test("are refused, with why, when there are none at the levels read or it isn't an archive", async () => {
    const id = await create({ name: "Refused" });
    const twoFolders = await call<{ error: string }>("POST", `/studio/api/workspaces/${id}/pages/archive`, await archiveForm({ "a/1.png": await png("#222222"), "b/1.png": await png("#333333") }, 0), { cookie });
    expect(twoFolders.status).toBe(422);
    expect(twoFolders.body.error).toContain("nothing deeper is read");

    const notArchive = new FormData();
    notArchive.append("file", new File([await png("#444444")], "pages.zip"));
    notArchive.append("start_index", "0");
    const refused = await call<{ error: string }>("POST", `/studio/api/workspaces/${id}/pages/archive`, notArchive, { cookie });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toContain("isn't an archive");
  });
});

describe("the Studio's page list and workspaces", () => {
  type Listed = { id: string; workspace_id: number | null; worked_in: { id: number; name: string } | null };

  test("a workspace's page filed into a chapter is in 'chapter' and 'all', and names its workspace", async () => {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Listed ${crypto.randomUUID()}` }, { cookie });
    const made = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie });
    const chapterId = made.body.unsorted[0]!.id;
    const name = `Filed list ${crypto.randomUUID()}`;
    const id = await create({ name });
    const uploaded = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["a.png"]), { cookie });
    const pageId: string = uploaded.body.pages[0].id;
    // Before filing it is the workspace's only: listed with it, not among the loose pages (the newest page, so the
    // list's limit can't be what leaves it out)
    const before = await call<Listed[]>("GET", "/studio/api/pages?filed=all", undefined, { cookie });
    expect(before.body.some((p) => p.id === pageId)).toBe(false);

    await call("POST", `/studio/api/workspaces/${id}/file`, { chapter_id: chapterId }, { cookie });

    for (const filed of ["chapter", "all"]) {
      const listed = await call<Listed[]>("GET", `/studio/api/pages?filed=${filed}`, undefined, { cookie });
      const page = listed.body.find((p) => p.id === pageId);
      expect(page, `listed under ${filed}`).toBeDefined();
      expect(page!.worked_in).toEqual({ id, name });
    }
    const inbox = await call<Listed[]>("GET", "/studio/api/pages?filed=inbox", undefined, { cookie });
    expect(inbox.body.some((p) => p.id === pageId)).toBe(false);
  });

  test("a chapter page sent to the Studio names the workspace its draft is in", async () => {
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Drafted ${crypto.randomUUID()}` }, { cookie });
    const made = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie });
    const chapterId = made.body.unsorted[0]!.id;
    const form = new FormData();
    form.append("files", new File([await png("#335577")], "p0.png"));
    await call("POST", `/manage/api/chapters/${chapterId}/pages`, form, { cookie });
    const before = await call<Listed[]>("GET", `/studio/api/pages?filed=chapter&chapter_id=${chapterId}`, undefined, { cookie });
    const originId = before.body[0]!.id;
    // Worked on nowhere yet
    expect(before.body[0]!.worked_in).toBeNull();

    const sent = await call("POST", `/manage/api/chapters/${chapterId}/to-studio`, undefined, { cookie });
    const workspace = await call("GET", `/studio/api/workspaces/${sent.body.workspace_id}`, undefined, { cookie });

    const listed = await call<Listed[]>("GET", "/studio/api/pages?filed=chapter", undefined, { cookie });
    const origin = listed.body.find((p) => p.id === originId);
    expect(origin!.workspace_id).toBeNull();
    expect(origin!.worked_in).toEqual({ id: sent.body.workspace_id, name: workspace.body.workspace.name });
  });

  test("a loose Inbox page is worked on nowhere", async () => {
    const { page: made } = await PageStore.findOrCreate(crypto.randomUUID(), "upload");
    const pageId = made.id;
    const inbox = await call<Listed[]>("GET", "/studio/api/pages?filed=inbox", undefined, { cookie });
    const page = inbox.body.find((p) => p.id === pageId);
    expect(page).toBeDefined();
    expect(page!.worked_in).toBeNull();
  });
});

describe("running picked pages again", () => {
  test("a forced run of picked pages runs those alone, not the rest nor pages that arrive meanwhile", async () => {
    const id = await create({ name: `Picked ${crypto.randomUUID()}` });
    const uploaded = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["1.png", "2.png", "3.png"]), { cookie });
    const [first, , third] = uploaded.body.pages.map((p: { id: string }) => p.id) as string[];
    const started = await call("POST", `/studio/api/workspaces/${id}/run`, { force: true, page_ids: [first, third, "not-in-it"] }, { cookie });
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({ workspaceId: id, total: 2 });
    let state = started.body;
    for (let i = 0; i < 50 && state.running; i++) {
      await Bun.sleep(20);
      state = (await call("GET", `/studio/api/workspaces/${id}/run`, undefined, { cookie })).body;
    }
    // The models aren't loaded in a test run, so each is refused and counted: two, not three
    expect(state).toMatchObject({ running: false, total: 2 });
  });

  test("a locked page picked is still left as it is", async () => {
    const id = await create({ name: `Picked locked ${crypto.randomUUID()}` });
    const uploaded = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["1.png", "2.png"]), { cookie });
    const [first, second] = uploaded.body.pages.map((p: { id: string }) => p.id) as string[];
    expect((await call("POST", `/studio/api/pages/${second}/lock`, { locked: true }, { cookie })).status).toBe(200);
    const started = await call("POST", `/studio/api/workspaces/${id}/run`, { force: true, page_ids: [first, second] }, { cookie });
    expect(started.body).toMatchObject({ total: 1 });
  });
});

describe("an import during a Re-run", () => {
  test("a page imported while picked pages run again is run after them, by an ordinary run", async () => {
    const id = await create({ name: `Import during rerun ${crypto.randomUUID()}` });
    const uploaded = await call("POST", `/studio/api/workspaces/${id}/pages`, await batch(0, ["picked.png"]), { cookie });
    const picked: string = uploaded.body.pages[0].id;

    // The picked page's run is held until the import has asked for its own run
    const original = pageJobs.runStoredPage;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ran: string[] = [];
    /** Each run asked for, in order, and whether it was to start the page over from its original. */
    const runs: { pageId: string; force: boolean }[] = [];
    const spy = spyOn(pageJobs, "runStoredPage").mockImplementation(async (pageId, options) => {
      ran.push(pageId);
      runs.push({ pageId, force: options?.force ?? false });
      if (pageId === picked) await held;
      return original(pageId, options);
    });
    try {
      expect((await call("POST", `/studio/api/workspaces/${id}/run`, { force: true, page_ids: [picked] }, { cookie })).status).toBe(202);
      // An import lands a page and asks for a run, as the extension does: refused while the Re-run goes
      const form = new FormData();
      form.append("files", new File([await png("#aa3311")], "imported.png"));
      form.append("start_index", "1");
      const imported = await call("POST", `/studio/api/workspaces/${id}/pages`, form, { cookie });
      // The answer lists the workspace's pages: the imported one is the one that isn't the picked page
      const importedId: string = (imported.body.pages as { id: string }[]).find((p) => p.id !== picked)!.id;
      expect(ran).not.toContain(importedId);
      expect((await call("POST", `/studio/api/workspaces/${id}/run`, {}, { cookie })).status).toBe(409);
      release();
      // The Re-run ends, and an ordinary run takes the imported page
      for (let i = 0; i < 100 && !ran.includes(importedId); i++) await Bun.sleep(20);
      expect(ran).toContain(importedId);
      // The picked page was started over, as asked; the imported one is run by an ordinary run, not started over (the
      // ordinary run may take the picked page again too, since it failed here: that one isn't forced either)
      expect(runs[0]).toEqual({ pageId: picked, force: true });
      expect(runs.filter((r) => r.pageId === importedId)).toEqual([{ pageId: importedId, force: false }]);
      expect(runs.slice(1).every((r) => !r.force)).toBe(true);
    } finally {
      release();
      spy.mockRestore();
    }
  });
});
