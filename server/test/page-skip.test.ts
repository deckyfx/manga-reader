/**
 * Skipping a page: it is made what a run that found nothing leaves, so runs pass it by, filing publishes it as it is,
 * and the editor opens it as a finished page; working on it by hand, or unskipping it, makes it one to translate again.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { needsRun } from "@/services/page-batch";
import { pageDir, PageStore } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await signedIn("contributor"));
});

/** A workspace of `count` imported pages, untranslated; their ids in order. */
async function workspaceOf(count: number): Promise<{ id: number; pages: string[] }> {
  const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Skip ${crypto.randomUUID()}` }, { cookie });
  const form = new FormData();
  for (let i = 0; i < count; i++) form.append("files", new File([await png(`#${(i * 50 + 30).toString(16).padStart(2, "0")}4488`, 40, 60)], `${i + 1}.png`));
  form.append("start_index", "0");
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
  return { id: workspace.body.id, pages: upload.body.pages.map((page) => page.id) };
}

const skip = (pageId: string, skipped: boolean) =>
  call<{ page: { skipped: boolean; status: string }; blocks: unknown[]; stages: { stage: string; status: string }[] }>(
    "POST", `/studio/api/pages/${pageId}/skip`, { skipped }, { cookie },
  );

const bytesOf = async (pageId: string, file: string) => new Uint8Array(await Bun.file(join(pageDir(pageId), file)).arrayBuffer());

describe("skipping a page", () => {
  test("leaves it as a run that found nothing would: its original is every image, no blocks, every stage fresh", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    const res = await skip(pageId!, true);
    expect(res.status).toBe(200);
    expect(res.body.page).toMatchObject({ skipped: true, status: "done" });
    expect(res.body.blocks).toEqual([]);
    expect(Object.fromEntries(res.body.stages.map((stage) => [stage.stage, stage.status]))).toEqual({
      detect: "fresh", ocr: "fresh", translate: "fresh", clean_text: "fresh", render: "fresh",
    });
    const original = await bytesOf(pageId!, "original.png");
    for (const file of ["overlay.png", "clean-text.png", "result.png"]) expect(await bytesOf(pageId!, file)).toEqual(original);
    expect(existsSync(join(pageDir(pageId!), "mask.png"))).toBe(true);
  });

  test("is passed by every run, even one naming a sound-effect level, and left out of what a workspace has to run", async () => {
    const { id, pages } = await workspaceOf(3);
    await skip(pages[0]!, true);
    const page = await PageStore.findById(pages[0]!);
    expect(await needsRun(page!, "aggressive")).toBe(false);
    const pending = await call<{ pending: number }>("GET", `/studio/api/workspaces/${id}/run`, undefined, { cookie });
    expect(pending.body.pending).toBe(2);
  });

  test("is published as it is when its workspace is filed into a chapter", async () => {
    const { id, pages } = await workspaceOf(2);
    await skip(pages[0]!, true);
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Skipped ${crypto.randomUUID()}` }, { cookie });
    const chapter = await call<{ chapter_id: number }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie });
    const filed = await call<{ filed: number; published: number }>("POST", `/studio/api/workspaces/${id}/file`, { chapter_id: chapter.body.chapter_id }, { cookie });
    expect(filed.status).toBe(200);
    // The skipped page has its result; the other, never run, has nothing to publish yet
    expect(filed.body).toMatchObject({ filed: 2, published: 1 });
    expect((await PageStore.findById(pages[0]!))?.revision).toBe(1);
  });

  test("is taken back by working on the page by hand", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    await skip(pageId!, true);
    const added = await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 4, y: 4, w: 20, h: 20, source_text: "あ" }, { cookie });
    expect(added.status).toBeLessThan(300);
    expect((await PageStore.findById(pageId!))?.skipped).toBe(false);
  });

  test("keeps the work of a page worked on already, as it is", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    const dir = pageDir(pageId!);
    await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 4, y: 4, w: 20, h: 20, source_text: "あ", translated_text: "a" }, { cookie });
    const result = await png("#ff0000", 40, 60);
    await Bun.write(join(dir, "result.png"), result);
    await PageStore.setStage(pageId!, "render", "stale");

    const res = await skip(pageId!, true);
    expect(res.status).toBe(200);
    expect(res.body.page.skipped).toBe(true);
    expect(res.body.blocks).toHaveLength(1);
    expect(res.body.stages).toEqual([expect.objectContaining({ stage: "render", status: "stale" })]);
    expect(await bytesOf(pageId!, "result.png")).toEqual(result);
    // Out of date as it is, and still no run's business
    expect(await needsRun((await PageStore.findById(pageId!))!)).toBe(false);
  });

  test("taken back, only the flag goes: the page keeps the state it is in", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    await skip(pageId!, true);
    const res = await skip(pageId!, false);
    expect(res.status).toBe(200);
    expect(res.body.page.skipped).toBe(false);
    expect(res.body.stages).toHaveLength(5);
    expect(existsSync(join(pageDir(pageId!), "result.png"))).toBe(true);
  });

  test("is refused for a page that can't be worked on now, and for one that isn't there", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    await PageStore.update(pageId!, { status: "running" });
    expect((await skip(pageId!, true)).status).toBe(409);
    expect((await skip(crypto.randomUUID(), true)).status).toBe(404);
  });
});

describe("discarding a page's work", () => {
  test("puts it back as imported: its original and nothing made from it, no blocks, no stages", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    const dir = pageDir(pageId!);
    // A page somebody worked on: a block by hand, and the files a run leaves
    await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 4, y: 4, w: 20, h: 20, source_text: "あ", translated_text: "a" }, { cookie });
    for (const file of ["mask.png", "overlay.png", "clean-text.png", "result.png"]) await Bun.write(join(dir, file), await bytesOf(pageId!, "original.png"));
    await PageStore.setStage(pageId!, "render", "fresh");

    const res = await call<{ page: { skipped: boolean; has_result: boolean }; blocks: unknown[]; stages: unknown[] }>("POST", `/studio/api/pages/${pageId}/reset`, undefined, { cookie });
    expect(res.status).toBe(200);
    expect(res.body.blocks).toEqual([]);
    expect(res.body.stages).toEqual([]);
    expect(res.body.page.has_result).toBe(false);
    for (const file of ["mask.png", "overlay.png", "clean-text.png", "result.png"]) expect(existsSync(join(dir, file))).toBe(false);
    expect(existsSync(join(dir, "original.png"))).toBe(true);
    const after = await PageStore.findById(pageId!);
    expect(after?.handEdited).toBe(false);
    expect(await needsRun(after!)).toBe(true);
  });

  test("is refused for a finalized page, whose work is gone already", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    await PageStore.update(pageId!, { finalizedAt: new Date().toISOString() });
    expect((await call("POST", `/studio/api/pages/${pageId}/reset`, undefined, { cookie })).status).toBe(409);
  });
});
