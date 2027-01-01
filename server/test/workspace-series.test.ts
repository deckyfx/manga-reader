/**
 * A workspace's series: given when it is made or later, it is the series its pages are translated for (its notes,
 * characters and glossary) until the workspace works on a chapter, whose series then counts.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { needsRun } from "@/services/page-batch";
import { PageStore } from "@/stores/page-store";
import { SeriesNotesStore } from "@/stores/series-notes-store";
import { WorkspaceStore } from "@/stores/workspace-store";
import { call, png, signedIn } from "./harness";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await signedIn("contributor"));
});

async function newSeries(title = `Series ${crypto.randomUUID()}`): Promise<number> {
  const res = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title }, { cookie });
  expect(res.status).toBeLessThan(300);
  return res.body.series.id;
}

/** A page uploaded into the workspace, after the pages already there; its id. */
async function pageIn(workspaceId: number): Promise<string> {
  const detail = await call<{ workspace: { next_index: number } }>("GET", `/studio/api/workspaces/${workspaceId}`, undefined, { cookie });
  const form = new FormData();
  form.append("files", new File([await png(`#${Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0")}`, 40, 60)], "1.png"));
  form.append("start_index", String(detail.body.workspace.next_index));
  // The answer lists every page of the workspace; the new one is the last
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspaceId}/pages`, form, { cookie });
  return upload.body.pages.at(-1)!.id;
}

describe("a workspace's series", () => {
  test("given when it is made, is told back and is the series its pages are translated for", async () => {
    const seriesId = await newSeries("Shachiku-chan");
    const made = await call<{ id: number; series_id: number | null; series_title: string | null }>("POST", "/studio/api/workspaces", { name: "Chapter 1", series_id: seriesId }, { cookie });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ series_id: seriesId, series_title: "Shachiku-chan" });
    const pageId = await pageIn(made.body.id);
    expect(await SeriesNotesStore.seriesOfPage(pageId)).toBe(seriesId);

    const listed = await call<{ id: number; series_id: number | null }[]>("GET", "/studio/api/workspaces", undefined, { cookie });
    expect(listed.body.find((w) => w.id === made.body.id)?.series_id).toBe(seriesId);
  });

  test("can be given, changed and taken away later; an unknown series is refused", async () => {
    const made = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: "Later" }, { cookie });
    const pageId = await pageIn(made.body.id);
    expect(await SeriesNotesStore.seriesOfPage(pageId)).toBeNull();

    const seriesId = await newSeries();
    const given = await call<{ workspace: { series_id: number | null } }>("PATCH", `/studio/api/workspaces/${made.body.id}`, { series_id: seriesId }, { cookie });
    expect(given.body.workspace.series_id).toBe(seriesId);
    expect(await SeriesNotesStore.seriesOfPage(pageId)).toBe(seriesId);

    expect((await call("PATCH", `/studio/api/workspaces/${made.body.id}`, { series_id: 999999 }, { cookie })).status).toBe(422);
    expect((await call("POST", "/studio/api/workspaces", { name: "x", series_id: 999999 }, { cookie })).status).toBe(422);

    const taken = await call<{ workspace: { series_id: number | null } }>("PATCH", `/studio/api/workspaces/${made.body.id}`, { series_id: null }, { cookie });
    expect(taken.body.workspace.series_id).toBeNull();
  });

  test("gives way to the chapter's once filed, and can't be changed while it works on that chapter", async () => {
    const given = await newSeries();
    const other = await newSeries();
    const chapter = await call<{ chapter_id: number }>("POST", "/manage/api/chapters", { series_id: other, title: "One" }, { cookie });
    const made = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: "To file", series_id: given }, { cookie });
    await pageIn(made.body.id);

    const filed = await call("POST", `/studio/api/workspaces/${made.body.id}/file`, { chapter_id: chapter.body.chapter_id }, { cookie });
    expect(filed.status).toBe(200);
    const detail = await call<{ workspace: { series_id: number | null } }>("GET", `/studio/api/workspaces/${made.body.id}`, undefined, { cookie });
    expect(detail.body.workspace.series_id).toBe(other);
    expect((await WorkspaceStore.findById(made.body.id))?.seriesId).toBe(other);
    expect((await call("PATCH", `/studio/api/workspaces/${made.body.id}`, { series_id: given }, { cookie })).status).toBe(409);
  });

  test("goes when its series is deleted, leaving the workspace", async () => {
    const seriesId = await newSeries();
    const made = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: "Orphan", series_id: seriesId }, { cookie });
    const admin = await signedIn("admin");
    const deleted = await call("DELETE", `/manage/api/series/${seriesId}`, undefined, { cookie: admin.cookie });
    expect(deleted.status).toBeLessThan(300);
    const workspace = await WorkspaceStore.findById(made.body.id);
    expect(workspace).toBeDefined();
    expect(workspace?.seriesId).toBeNull();
  });
});

describe("translating a workspace again", () => {
  /** A page whose one block the machine translated and another a person wrote, its stages fresh. */
  async function translatedPage(workspaceId: number): Promise<string> {
    const pageId = await pageIn(workspaceId);
    PageStore.writeJob(pageId, {
      source: "x", width: 40, height: 60,
      blocks: [
        { id: 1, kind: "text", x: 1, y: 1, w: 10, h: 10, include: true, include_edited: false, source_text: "社畜ちゃん", translated_text: "Company Slave-chan", translation_edited: false },
        { id: 2, kind: "text", x: 20, y: 1, w: 10, h: 10, include: true, include_edited: false, source_text: "先輩", translated_text: "Senpai", translation_edited: true },
      ],
    });
    for (const stage of ["detect", "ocr", "translate", "clean_text", "render"] as const) await PageStore.setStage(pageId, stage, "fresh");
    return pageId;
  }

  test("asks the machine's translations again, not a person's, and leaves a locked page as it is", async () => {
    const made = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: "Again" }, { cookie });
    const pageId = await translatedPage(made.body.id);
    const locked = await translatedPage(made.body.id);
    await PageStore.update(locked, { locked: true });

    const res = await call<{ pages: number; blocks: number }>("POST", `/studio/api/workspaces/${made.body.id}/translate-again`, undefined, { cookie });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ pages: 1, blocks: 1 });
    const job = (await PageStore.readJob(pageId))!;
    expect(job.blocks.find((b) => b.id === 1)?.needs_translate).toBe(true);
    expect(job.blocks.find((b) => b.id === 2)?.needs_translate).toBeUndefined();
    expect((await PageStore.listStages(pageId)).find((s) => s.stage === "translate")?.status).toBe("stale");
    // What a run would do with it: the page is due again
    expect(await needsRun((await PageStore.findById(pageId))!)).toBe(true);
    expect((await PageStore.listStages(locked)).find((s) => s.stage === "translate")?.status).toBe("fresh");
  });

  test("is refused for a workspace that isn't there", async () => {
    expect((await call("POST", "/studio/api/workspaces/999999/translate-again", undefined, { cookie })).status).toBe(404);
  });
});

describe("translating again, and blank Japanese", () => {
  test("a block whose Japanese is only spaces a run would skip (full-width, tabs) isn't counted", async () => {
    const made = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: "Blank" }, { cookie });
    const pageId = await pageIn(made.body.id);
    PageStore.writeJob(pageId, { source: "x", width: 40, height: 60, blocks: [
      { id: 1, kind: "text", x: 1, y: 1, w: 10, h: 10, include: true, include_edited: false, source_text: "\u3000\t", translated_text: "x", translation_edited: false },
    ] });
    expect(PageStore.askTranslationAgain(pageId)).toBe(0);
  });
});
