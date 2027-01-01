/**
 * Locking a page: nothing changes it — no run, no edit — until it is unlocked. One never worked on is made what a run
 * that found nothing leaves, so filing publishes it as it is; one worked on keeps its work. Publishing, deleting and
 * discarding its work still go.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { needsRun } from "@/services/page-batch";
import { submitPageJob } from "@/services/page-jobs";
import { bootState } from "@/boot-state";
import sharp from "@/lib/sharp";
import { normalisePage } from "@/services/page-pipeline";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { inpaintModelPath } from "@/services/inpaint-service";
import { textSegModelPath } from "@/services/text-seg-service";
import { pageDir, PageStore } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await signedIn("contributor"));
});

/** A workspace of `count` imported pages, untranslated; their ids in order. */
async function workspaceOf(count: number): Promise<{ id: number; pages: string[] }> {
  const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Lock ${crypto.randomUUID()}` }, { cookie });
  const form = new FormData();
  for (let i = 0; i < count; i++) form.append("files", new File([await png(`#${(i * 50 + 30).toString(16).padStart(2, "0")}4488`, 40, 60)], `${i + 1}.png`));
  form.append("start_index", "0");
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
  return { id: workspace.body.id, pages: upload.body.pages.map((page) => page.id) };
}

const lock = (pageId: string, locked: boolean) =>
  call<{ page: { locked: boolean; status: string }; blocks: unknown[]; stages: { stage: string; status: string }[] }>(
    "POST", `/studio/api/pages/${pageId}/lock`, { locked }, { cookie },
  );

const bytesOf = async (pageId: string, file: string) => new Uint8Array(await Bun.file(join(pageDir(pageId), file)).arrayBuffer());

describe("locking a page", () => {
  test("leaves it as a run that found nothing would: its original is every image, no blocks, every stage fresh", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    const res = await lock(pageId!, true);
    expect(res.status).toBe(200);
    expect(res.body.page).toMatchObject({ locked: true, status: "done" });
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
    await lock(pages[0]!, true);
    const page = await PageStore.findById(pages[0]!);
    expect(await needsRun(page!, "aggressive")).toBe(false);
    const pending = await call<{ pending: number }>("GET", `/studio/api/workspaces/${id}/run`, undefined, { cookie });
    expect(pending.body.pending).toBe(2);
  });

  test("is published as it is when its workspace is filed into a chapter", async () => {
    const { id, pages } = await workspaceOf(2);
    await lock(pages[0]!, true);
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Locked ${crypto.randomUUID()}` }, { cookie });
    const chapter = await call<{ chapter_id: number }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie });
    const filed = await call<{ filed: number; published: number }>("POST", `/studio/api/workspaces/${id}/file`, { chapter_id: chapter.body.chapter_id }, { cookie });
    expect(filed.status).toBe(200);
    // The locked page has its result; the other, never run, has nothing to publish yet
    expect(filed.body).toMatchObject({ filed: 2, published: 1 });
    expect((await PageStore.findById(pages[0]!))?.revision).toBe(1);
  });

  test("refuses edits and runs, and still lets it be published or deleted", async () => {
    const { pages: [pageId, other] } = await workspaceOf(2);
    await lock(pageId!, true);
    const block = await call<{ error: string }>("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 4, y: 4, w: 20, h: 20, source_text: "あ" }, { cookie });
    expect(block.status).toBe(409);
    expect(block.body.error).toContain("locked");
    expect((await call("POST", `/studio/api/pages/${pageId}/run`, { stage: "render" }, { cookie })).status).toBe(409);
    expect((await call("POST", `/studio/api/pages/${pageId}/rerun`, {}, { cookie })).status).toBe(409);
    expect((await call("POST", `/studio/api/pages/${pageId}/publish`, undefined, { cookie })).status).toBe(200);

    await lock(other!, true);
    expect((await call("DELETE", `/studio/api/pages/${other}`, undefined, { cookie })).status).toBe(200);
  });

  test("keeps the work of a page worked on already, as it is", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    const dir = pageDir(pageId!);
    await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 4, y: 4, w: 20, h: 20, source_text: "あ", translated_text: "a" }, { cookie });
    const result = await png("#ff0000", 40, 60);
    await Bun.write(join(dir, "result.png"), result);
    await PageStore.setStage(pageId!, "render", "stale");

    const res = await lock(pageId!, true);
    expect(res.status).toBe(200);
    expect(res.body.page.locked).toBe(true);
    expect(res.body.blocks).toHaveLength(1);
    expect(res.body.stages).toEqual([expect.objectContaining({ stage: "render", status: "stale" })]);
    expect(await bytesOf(pageId!, "result.png")).toEqual(result);
    // Out of date as it is, and still no run's business
    expect(await needsRun((await PageStore.findById(pageId!))!)).toBe(false);
  });

  test("unlocked, only the lock goes: the page keeps the state it is in, and takes edits again", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    await lock(pageId!, true);
    const res = await lock(pageId!, false);
    expect(res.status).toBe(200);
    expect(res.body.page.locked).toBe(false);
    expect(res.body.stages).toHaveLength(5);
    expect(existsSync(join(pageDir(pageId!), "result.png"))).toBe(true);
    const block = await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 4, y: 4, w: 20, h: 20, source_text: "あ" }, { cookie });
    expect(block.status).toBeLessThan(300);
  });

  test("a lock that fails part-way leaves the page as it was, unlocked", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    // An original nothing can read: the size can't be taken from it
    await Bun.write(join(pageDir(pageId!), "original.png"), "not an image");
    const res = await lock(pageId!, true);
    expect(res.status).toBeGreaterThanOrEqual(400);
    const after = await PageStore.findById(pageId!);
    expect(after?.locked).toBe(false);
    expect(await PageStore.listStages(pageId!)).toEqual([]);
    expect(existsSync(join(pageDir(pageId!), "result.png"))).toBe(false);
  });

  test("a finalized page that kept its original can be unlocked, to be redone", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    await lock(pageId!, true);
    await PageStore.update(pageId!, { finalizedAt: new Date().toISOString() });
    const res = await lock(pageId!, false);
    expect(res.status).toBe(200);
    expect(res.body.page.locked).toBe(false);
  });

  test("is refused for a page that can't be worked on now, and for one that isn't there", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    await PageStore.update(pageId!, { status: "running" });
    expect((await lock(pageId!, true)).status).toBe(409);
    expect((await lock(crypto.randomUUID(), true)).status).toBe(404);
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

    const res = await call<{ page: { locked: boolean; has_result: boolean }; blocks: unknown[]; stages: unknown[] }>("POST", `/studio/api/pages/${pageId}/reset`, undefined, { cookie });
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

  test("ends a lock too, as the way back to the untouched original", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    await lock(pageId!, true);
    const res = await call<{ page: { locked: boolean; has_result: boolean } }>("POST", `/studio/api/pages/${pageId}/reset`, undefined, { cookie });
    expect(res.status).toBe(200);
    expect(res.body.page).toMatchObject({ locked: false, has_result: false });
  });

  test("is refused for a finalized page, whose work is gone already", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    await PageStore.update(pageId!, { finalizedAt: new Date().toISOString() });
    expect((await call("POST", `/studio/api/pages/${pageId}/reset`, undefined, { cookie })).status).toBe(409);
  });
});

describe("locking, with what the page already has", () => {
  test("a page with regions drawn by hand and never run keeps them", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 4, y: 4, w: 20, h: 20, source_text: "あ" }, { cookie });
    const res = await lock(pageId!, true);
    expect(res.status).toBe(200);
    expect(res.body.blocks).toHaveLength(1);
  });

  test("a page reset and locked has its original as something new to publish", async () => {
    const { pages: [pageId] } = await workspaceOf(1);
    const before = (await PageStore.findById(pageId!))!.resultSeq;
    await lock(pageId!, true);
    expect((await PageStore.findById(pageId!))!.resultSeq).toBe(before + 1);
  });

  test("a style's new look leaves a locked page as it is until it is unlocked, then makes its render due", async () => {
    const { id: workspaceId, pages: [pageId] } = await workspaceOf(1);
    await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 4, y: 4, w: 20, h: 20, source_text: "あ", translated_text: "a" }, { cookie });
    const style = await call<{ id: number }>("POST", `/studio/api/workspaces/${workspaceId}/styles`, { name: "Red", style: { fill: "#ff0000" } }, { cookie });
    const job = (await PageStore.readJob(pageId!))!;
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/${job.blocks[0]!.id}`, { style_id: style.body.id }, { cookie });
    await PageStore.setStage(pageId!, "render", "fresh");
    // Burnt as it is: nothing waits for a burn yet, so only the style's new look can make the page due
    const settled = (await PageStore.readJob(pageId!))!;
    PageStore.writeJob(pageId!, { ...settled, blocks: settled.blocks.map((block) => ({ ...block, needs_render: false })) });
    await lock(pageId!, true);

    const changed = await call("PATCH", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`, { style: { fill: "#0000ff" } }, { cookie });
    expect(changed.status).toBe(200);
    expect((await PageStore.readJob(pageId!))!.blocks[0]!.needs_render).toBe(true);
    const render = async () => (await PageStore.listStages(pageId!)).find((s) => s.stage === "render")?.status;
    expect(await render()).toBe("fresh");
    await lock(pageId!, false);
    expect(await render()).toBe("stale");
  });
});

describe("a locked page's image sent again", () => {
  test("gives back its result as it is, even when forced, and starts no run", async () => {
    // An Inbox page, as a first submission of the image makes it: known by the hash of the image as it is stored
    const image = await png(`#${Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0")}`, 40, 60);
    const stored = await normalisePage(sharp(Buffer.from(image))).png().toBuffer();
    const { page } = await PageStore.findOrCreate(new Bun.CryptoHasher("sha256").update(stored).digest("hex"), "upload");
    const pageId = page.id;
    await mkdir(pageDir(pageId), { recursive: true });
    await Bun.write(join(pageDir(pageId), "original.png"), stored);
    await PageStore.update(pageId, { width: 40, height: 60, status: "done" });
    await lock(pageId, true);
    const stagesBefore = await PageStore.listStages(pageId);

    // What both image routes do once the engines are ready (the test server has none loaded): said ready for this call
    const ready = { ocr: bootState.ocrReady, translate: bootState.translateReady };
    bootState.ocrReady = bootState.translateReady = true;
    // A submission asks whether the models are there before anything; nothing here loads them
    const madeModels: string[] = [];
    for (const path of [textSegModelPath(), inpaintModelPath()]) {
      if (existsSync(path)) continue;
      await mkdir(dirname(path), { recursive: true });
      await Bun.write(path, "not a model");
      madeModels.push(path);
    }
    let sent;
    try {
      sent = await submitPageJob(async () => Buffer.from(image), { source: "upload", force: true });
    } finally {
      bootState.ocrReady = ready.ocr;
      bootState.translateReady = ready.translate;
      for (const path of madeModels) await rm(path, { force: true });
    }
    expect(sent).toEqual({ ok: true, job_id: pageId, cached: true });
    const after = await PageStore.findById(pageId);
    expect(after?.locked).toBe(true);
    expect(after?.status).toBe("done");
    expect(await PageStore.listStages(pageId)).toEqual(stagesBefore);
  });
});
