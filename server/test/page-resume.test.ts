/**
 * A run over pages that were worked on in the Studio carries on from where each page is: the stages that are out of
 * date, on the blocks the page has. What it must never do by itself is detect a page anew, which replaces the blocks —
 * and with them every text, style and region somebody made by hand.
 *
 * The runs are real ones, through the batch runner, the page jobs and the pipeline. Only what needs a model is stood in
 * for: reading, translating and detecting. Pages are plain white, which cleaning fills without a model and lettering
 * burns on as on any other page.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { bootState } from "@/boot-state";
import { db } from "@/db/index";
import { pageBlocks, pages, pageStages } from "@/db/schema";
import { maskToPng } from "@/lib/mask";
import { withPageLock } from "@/queue/page-queue";
import { awaitsStartOver, batchRun, needsRun, startBatchRun, STARTS_OVER_SOON } from "@/services/page-batch";
import { pageEngines } from "@/services/page-engines";
import { publishPage } from "@/services/page-publish";
import { submitPageJob } from "@/services/page-jobs";
import { recordedSfxLevel } from "@/services/page-stages";
import { PagePipeline } from "@/services/page-pipeline";
import type { SfxLevel } from "@/shared/sfx-level";
import { inpaintModelPath } from "@/services/inpaint-service";
import { textSegModelPath } from "@/services/text-seg-service";
import { runtimeSettings } from "@/stores/settings-store";
import { pageDir, PageStore, STAGE_NAMES, type StageName } from "@/stores/page-store";
import { translationJobs } from "@/stores/translation-job-store";
import { call, png, signedIn } from "./harness";

const WIDTH = 200;
const HEIGHT = 300;

let cookie = "";
const ready = { ocr: bootState.ocrReady, translate: bootState.translateReady };
const madeModels: string[] = [];
const usualSfx = runtimeSettings.sfxLevel;

beforeAll(async () => {
  ({ cookie } = await signedIn("contributor"));
  // A run asks whether the models are there before it starts; nothing here loads them
  for (const path of [textSegModelPath(), inpaintModelPath()]) {
    if (existsSync(path)) continue;
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, "not a model");
    madeModels.push(path);
  }
  bootState.ocrReady = bootState.translateReady = true;
  // What these are about is the other stages; the sound-effect tests ask for the levels they want
  runtimeSettings.sfxLevel = "off";
});

afterAll(async () => {
  // The other test files run in this process, and several rely on nothing being ready
  bootState.ocrReady = ready.ocr;
  bootState.translateReady = ready.translate;
  runtimeSettings.sfxLevel = usualSfx;
  for (const path of madeModels) await rm(path, { force: true });
});

/** The texts given to the translator, in order. */
let translated: string[] = [];
let reads = 0;
let detections = 0;

beforeEach(() => {
  translated = [];
  reads = detections = 0;
  spyOn(pageEngines, "batchSize").mockReturnValue(50);
  spyOn(pageEngines, "ocr").mockImplementation(async () => `読${++reads}`);
  spyOn(pageEngines, "translate").mockImplementation(async (texts) => {
    translated.push(...texts);
    return { texts: texts.map((text) => `machine ${text}`), engine: "test" };
  });
  // As the real one: the page's derived files go, and one new block takes the place of whatever was there
  spyOn(PagePipeline.prototype, "detect").mockImplementation(async function (this: PagePipeline, image, source) {
    detections++;
    if (typeof image !== "string") await Bun.write(this.path("original.png"), image);
    await Bun.write(this.path("mask.png"), await maskToPng(new Uint8Array(WIDTH * HEIGHT), WIDTH, HEIGHT));
    const job = { source, width: WIDTH, height: HEIGHT, blocks: [{ id: 1, kind: "text" as const, x: 10, y: 10, w: 60, h: 60, include: true, source_text: null, translated_text: null }] };
    await this.writeJob(job);
    return { job, grouping: "test", maskCoverage: 0 };
  });
});

/** What a test holds up, and the runs it holds: let go after it, so that one which fails midway leaves nothing behind. */
const gates: (() => void)[] = [];
const heldRuns: (() => Promise<unknown>)[] = [];

/** A promise for a test to hold work up with. */
function newGate() {
  const gate = Promise.withResolvers<void>();
  gates.push(gate.resolve);
  return gate;
}

afterEach(async () => {
  for (const open of gates.splice(0)) open();
  // Before the mocks go: what is left of a run must not meet the real detector
  await Promise.allSettled(heldRuns.splice(0).map((finish) => finish()));
  mock.restore();
});

/** A page uploaded into a workspace and never run. */
async function newPage(colour = "#ffffff"): Promise<string> {
  const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Resume ${crypto.randomUUID()}` }, { cookie });
  const form = new FormData();
  form.append("files", new File([await png(colour, WIDTH, HEIGHT)], "1.png", { type: "image/png" }));
  form.append("start_index", "0");
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
  return upload.body.pages[0]!.id;
}

/**
 * A page that went through the whole pipeline, with nothing done to it by hand: text blocks 1 and 2, machine-translated,
 * and sound effect 3. `sfx`: its sound effects were cleaned too, at that level.
 */
async function finishedPage({ sfx }: { sfx?: SfxLevel } = {}): Promise<string> {
  const id = await newPage();
  const text = (block: number, y: number) =>
    ({ id: block, kind: "text" as const, x: 20, y, w: 120, h: 60, include: true, source_text: `元${block}`, translated_text: `old ${block}`, translation_edited: false });
  PageStore.writeJob(id, {
    source: "upload", width: WIDTH, height: HEIGHT,
    blocks: [text(1, 20), text(2, 110), { id: 3, kind: "sfx", x: 120, y: 220, w: 40, h: 40, include: true, source_text: null, translated_text: null }],
  });
  const image = await png("#ffffff", WIDTH, HEIGHT);
  await Bun.write(join(pageDir(id), "mask.png"), await maskToPng(new Uint8Array(WIDTH * HEIGHT), WIDTH, HEIGHT));
  for (const file of ["clean-text.png", ...(sfx ? ["clean-sfx.png"] : []), "result.png"]) await Bun.write(join(pageDir(id), file), image);
  for (const stage of STAGE_NAMES) if (sfx || stage !== "clean_sfx") await PageStore.setStage(id, stage, "fresh");
  await PageStore.update(id, { status: "done", sfxLevel: sfx ?? null });
  return id;
}

const edit = async (id: string, block: number, fields: Record<string, unknown>) =>
  expect((await call("PATCH", `/studio/api/pages/${id}/blocks/${block}`, fields, { cookie })).status).toBe(200);

/** Runs these pages as "Run all" does (or "Force all"), and gives the finished run. */
async function run(id: string, options: { sfxLevel?: SfxLevel; force?: boolean; publish?: boolean } = {}) {
  const key = `resume:${crypto.randomUUID()}`;
  await startBatchRun(key, async () => [(await PageStore.findById(id))!], { publish: false, ...options });
  for (let i = 0; i < 1000; i++) {
    const state = batchRun(key);
    if (state && !state.running) return state;
    await Bun.sleep(5);
  }
  throw new Error("the run never finished");
}

const block = async (id: string, idx: number) => (await PageStore.readJob(id))!.blocks.find((b) => b.id === idx)!;
const texts = async (id: string) => (await PageStore.readJob(id))!.blocks.filter((b) => b.kind === "text").map((b) => [b.source_text, b.translated_text]);
const statuses = async (id: string) => Object.fromEntries((await PageStore.listStages(id)).map((s) => [s.stage, s.status])) as Partial<Record<StageName, string>>;
const bytes = async (id: string, file: string) => Buffer.from(await Bun.file(join(pageDir(id), file)).arrayBuffer()).toString("base64");

/** What a page edited before the upgrade looks like: the same edits, with nobody recorded as having made them. */
async function forgetAuthors(id: string): Promise<void> {
  await db.update(pageBlocks).set({ sourceEdited: false, translationEdited: null }).where(eq(pageBlocks.pageId, id));
  await db.update(pages).set({ handEdited: false }).where(eq(pages.id, id));
}

describe("a run over an edited page", () => {
  test("burns a corrected translation, and touches nothing else", async () => {
    const id = await finishedPage();
    await edit(id, 1, { translated_text: "By hand", style: { font_size: 14 } });
    const before = { clean: await bytes(id, "clean-text.png"), result: await bytes(id, "result.png") };

    expect(await run(id)).toMatchObject({ done: 1, failed: 0 });

    expect([detections, reads, translated]).toEqual([0, 0, []]);
    expect(await block(id, 1)).toMatchObject({ translated_text: "By hand", style: { font_size: 14 }, render: { lines: expect.any(Array) } });
    expect(await texts(id)).toEqual([["元1", "By hand"], ["元2", "old 2"]]);
    expect(await bytes(id, "clean-text.png")).toBe(before.clean);
    expect(await bytes(id, "result.png")).not.toBe(before.result);
    expect(await statuses(id)).toEqual({ detect: "fresh", ocr: "fresh", translate: "fresh", clean_text: "fresh", render: "fresh" });
    expect(await needsRun((await PageStore.findById(id))!)).toBe(false);
  });

  test("says so as any run does: running, only forwards, and done with the result", async () => {
    const id = await finishedPage();
    await edit(id, 1, { source_text: "直した" });
    await run(id);
    const events = translationJobs.get(id)!.events;
    const progress = events.flatMap((event) => ("progress" in event ? [event.progress] : []));
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(new Set(events.map((event) => event.stage))).toEqual(new Set(["queued", "translating", "typesetting", "done"]));
    expect(events.at(-1)).toMatchObject({ type: "done", result: await bytes(id, "result.png") });
    expect((await PageStore.findById(id))?.status).toBe("done");
  });

  test("translates the block whose text was corrected, and only that one", async () => {
    const id = await finishedPage();
    await edit(id, 2, { source_text: "直した" });
    await run(id);
    expect(translated).toEqual(["直した"]);
    expect(await texts(id)).toEqual([["元1", "old 1"], ["直した", "machine 直した"]]);
    expect((await statuses(id)).translate).toBe("fresh");
  });

  test("reads a drawn region and a moved one, and nobody else's text", async () => {
    const id = await finishedPage();
    expect((await call("POST", `/studio/api/pages/${id}/blocks`, { kind: "text", x: 10, y: 230, w: 60, h: 50 }, { cookie })).status).toBe(200);
    expect((await call("PUT", `/studio/api/pages/${id}/blocks/2`, { x: 20, y: 120, w: 120, h: 60 }, { cookie })).status).toBe(200);
    await run(id);
    expect([detections, reads]).toEqual([0, 2]);
    expect(await texts(id)).toEqual([["元1", "old 1"], ["読1", "machine 読1"], ["読2", "machine 読2"]]);
    expect(await block(id, 2)).toMatchObject({ y: 120 });
    // Read where it is now: the next run has nothing to read
    expect((await block(id, 2)).needs_ocr).toBeUndefined();
  });

  test("a region somebody typed the text of is not read when it moves", async () => {
    const id = await finishedPage();
    await edit(id, 1, { source_text: "手書き" });
    expect((await call("PUT", `/studio/api/pages/${id}/blocks/1`, { x: 25, y: 20, w: 120, h: 60 }, { cookie })).status).toBe(200);
    await run(id);
    expect(reads).toBe(0);
    expect((await texts(id))[0]).toEqual(["手書き", "machine 手書き"]);
  });

  test("a hand-written translation outlives a change of the text under it, and says it needs a look", async () => {
    const id = await finishedPage();
    await edit(id, 1, { translated_text: "By hand" });
    await edit(id, 1, { source_text: "直した" });
    await run(id);
    expect(translated).toEqual([]);
    expect(await block(id, 1)).toMatchObject({ source_text: "直した", translated_text: "By hand", needs_translate: true });
    // It is for a person to settle, so it doesn't keep the page on the list of pages to run
    expect(await needsRun((await PageStore.findById(id))!)).toBe(false);
  });

  test("a block put back into the page is translated, though translating had finished without it", async () => {
    const id = await finishedPage();
    const job = (await PageStore.readJob(id))!;
    Object.assign(job.blocks[1]!, { include: false, translated_text: null });
    PageStore.writeJob(id, job);
    await edit(id, 2, { include: true });
    await run(id);
    expect(translated).toEqual(["元2"]);
  });

  test("keeps regions removed by hand removed, even when none is left", async () => {
    const id = await finishedPage();
    for (const idx of [1, 2, 3]) expect((await call("DELETE", `/studio/api/pages/${id}/blocks/${idx}`, undefined, { cookie })).status).toBe(200);
    expect(await run(id)).toMatchObject({ done: 1, failed: 0 });
    expect(detections).toBe(0);
    expect((await PageStore.readJob(id))!.blocks).toEqual([]);
  });

  test("cleans with the mask that was painted, and keeps it", async () => {
    const id = await finishedPage();
    const painted = Buffer.from(await png("#ffffff", WIDTH, HEIGHT)).toString("base64");
    expect((await call("PUT", `/studio/api/pages/${id}/mask/erase`, { image: painted }, { cookie })).status).toBe(200);
    const clean = spyOn(PagePipeline.prototype, "clean");
    await run(id);
    expect(clean.mock.calls.map(([, kind]) => kind)).toEqual(["text"]);
    expect(existsSync(join(pageDir(id), "mask-erase.png"))).toBe(true);
    expect((await statuses(id)).clean_text).toBe("fresh");
  });
});

describe("a page edited before authorship was recorded", () => {
  test("keeps its edits: what is out of date is all that runs", async () => {
    const id = await finishedPage();
    await edit(id, 1, { translated_text: "By hand", style: { font_size: 14 } });
    await forgetAuthors(id);
    await run(id);
    expect([detections, reads, translated]).toEqual([0, 0, []]);
    expect(await block(id, 1)).toMatchObject({ translated_text: "By hand", style: { font_size: 14 } });
  });

  test("keeps a translation that may have been written after its text was corrected", async () => {
    const id = await finishedPage();
    await edit(id, 1, { source_text: "直した" });
    await edit(id, 1, { translated_text: "By hand" });
    await forgetAuthors(id);
    // Back then, writing the translation left the block asking for one
    await db.update(pageBlocks).set({ needsTranslate: true }).where(eq(pageBlocks.pageId, id));
    await run(id);
    expect(translated).toEqual([]);
    expect(await block(id, 1)).toMatchObject({ translated_text: "By hand", needs_translate: true });
  });

  test("a text corrected since is translated like any other", async () => {
    const id = await finishedPage();
    await forgetAuthors(id);
    await edit(id, 1, { source_text: "直した" });
    await run(id);
    expect(translated).toEqual(["直した"]);
  });
});

describe("sound effects", () => {
  test("a page that had them cleaned has them cleaned again on the new text pass, though the run doesn't ask", async () => {
    const id = await finishedPage({ sfx: "mild" });
    await edit(id, 1, { include: false });
    await run(id);
    expect(existsSync(join(pageDir(id), "clean-sfx.png"))).toBe(true);
    expect(await statuses(id)).toMatchObject({ clean_text: "fresh", clean_sfx: "fresh", render: "fresh" });
    expect((await PageStore.findById(id))?.sfxLevel).toBe("mild");
  });

  test("a page that never had them cleaned gets the pass only when the run asks for it", async () => {
    const id = await finishedPage();
    await edit(id, 1, { translated_text: "By hand" });
    await run(id);
    expect((await statuses(id)).clean_sfx).toBeUndefined();

    await edit(id, 1, { translated_text: "By hand too" });
    await run(id, { sfxLevel: "moderate" });
    expect((await statuses(id)).clean_sfx).toBe("fresh");
    expect(await block(id, 1)).toMatchObject({ translated_text: "By hand too" });
    expect((await PageStore.findById(id))?.sfxLevel).toBe("moderate");
  });

  test("what a run doesn't say is the page's own level, and the server's for a page that never finished", async () => {
    runtimeSettings.sfxLevel = "moderate";
    try {
      const [left, legacy, old, unfinished] = [await finishedPage(), await finishedPage(), await finishedPage(), await finishedPage()];
      await PageStore.update(left, { sfxLevel: "off" });
      // Cleaned before there were levels, when a pass took everything
      await db.update(pages).set({ cleanSfx: true }).where(eq(pages.id, old));
      // `legacy` finished before there were levels, with its effects left alone; `unfinished` never got that far
      await PageStore.update(unfinished, { status: "error" });
      for (const id of [left, legacy, old, unfinished]) {
        await edit(id, 1, { translated_text: "By hand" });
        await run(id);
      }
      const level = async (id: string) => (await PageStore.findById(id))?.sfxLevel;
      expect(await Promise.all([left, legacy, old, unfinished].map(level))).toEqual(["off", "off", "aggressive", "moderate"]);
      expect([(await statuses(left)).clean_sfx, (await statuses(legacy)).clean_sfx, (await statuses(unfinished)).clean_sfx]).toEqual([undefined, undefined, "fresh"]);
    } finally {
      runtimeSettings.sfxLevel = "off";
    }
  });

  test("a page sent again asking for none isn't answered with a result that has them cleaned by a pass from before the levels", async () => {
    const image = Buffer.from(await png("#fefefd", WIDTH, HEIGHT));
    const send = async (sfxLevel: SfxLevel) => {
      const sent = await submitPageJob(async () => image, { source: "upload", sfxLevel, force: false });
      if (!sent.ok) throw new Error(sent.error);
      while (!["done", "error"].includes(translationJobs.get(sent.job_id)!.status)) await Bun.sleep(5);
      return sent;
    };
    const { job_id: id } = await send("aggressive");
    expect((await statuses(id)).clean_sfx).toBe("fresh");
    // As a page whose pass was run from the Studio before there were levels: the stage is all that says so
    await db.update(pages).set({ sfxLevel: null, cleanSfx: false }).where(eq(pages.id, id));
    expect(await send("off")).toMatchObject({ job_id: id, cached: false });
    expect((await PageStore.findById(id))?.sfxLevel).toBe("off");
  });

  test("a pass from before the levels counts as one while its image is there, whether or not a later one failed", async () => {
    const image = Buffer.from(await png("#fefefc", WIDTH, HEIGHT));
    const send = async (sfxLevel: SfxLevel) => {
      const sent = await submitPageJob(async () => image, { source: "upload", sfxLevel, force: false });
      if (!sent.ok) throw new Error(sent.error);
      while (!["done", "error"].includes(translationJobs.get(sent.job_id)!.status)) await Bun.sleep(5);
      return sent;
    };
    // A genuine one: asking for what it did is answered with its result
    const { job_id: id } = await send("aggressive");
    await db.update(pages).set({ sfxLevel: null, cleanSfx: false }).where(eq(pages.id, id));
    expect(await send("aggressive")).toMatchObject({ job_id: id, cached: true });
    // A later one that failed leaves the earlier image, and the result burned from it: still cleaned, so "off" isn't
    // answered with it, and "aggressive" still is
    await db.update(pages).set({ sfxLevel: null, cleanSfx: false }).where(eq(pages.id, id));
    await PageStore.setStage(id, "clean_sfx", "error", "unknown block id");
    expect(await recordedSfxLevel((await PageStore.findById(id))!)).toBe("aggressive");
    expect(await send("aggressive")).toMatchObject({ job_id: id, cached: true });
    expect(await send("off")).toMatchObject({ job_id: id, cached: false });
    // One that failed before it made anything: the result has none cleaned, whatever the stage row says
    await db.update(pages).set({ sfxLevel: null, cleanSfx: false }).where(eq(pages.id, id));
    await rm(join(pageDir(id), "clean-sfx.png"), { force: true });
    await PageStore.setStage(id, "clean_sfx", "error", "unknown block id");
    expect(await send("aggressive")).toMatchObject({ job_id: id, cached: false });
  });

  test("the Studio says how a page's were cleaned, including by a pass run before there were levels", async () => {
    const [legacy, passed] = [await finishedPage(), await finishedPage()];
    // The Studio's own pass, from before there were levels: its image is all that says so
    await Bun.write(join(pageDir(passed), "clean-sfx.png"), await png("#ffffff", WIDTH, HEIGHT));
    const level = async (id: string) => (await call("GET", `/studio/api/pages/${id}`, undefined, { cookie })).body.page.sfx_level;
    expect([await level(legacy), await level(passed)]).toEqual(["off", "aggressive"]);
  });

  test("a chapter or workspace run that names another level picks finished pages up for it, and only those", async () => {
    const [mild, legacy] = [await finishedPage({ sfx: "mild" }), await finishedPage()];
    const page = async (id: string) => (await PageStore.findById(id))!;
    expect([await needsRun(await page(mild)), await needsRun(await page(legacy))]).toEqual([false, false]);
    expect([await needsRun(await page(mild), "mild"), await needsRun(await page(legacy), "off")]).toEqual([false, false]);
    expect([await needsRun(await page(mild), "aggressive"), await needsRun(await page(legacy), "moderate")]).toEqual([true, true]);
  });

  test("a run stopped once the pass is made but before it is recorded still burns it next time", async () => {
    const id = await finishedPage({ sfx: "mild" });
    let stopped = false;
    const markStale = PageStore.markStale.bind(PageStore);
    spyOn(PageStore, "markStale").mockImplementation(async (pageId, stages) => {
      if (!stopped && stages.length === 1 && stages[0] === "render") {
        stopped = true;
        throw new Error("the server stopped");
      }
      return markStale(pageId, stages);
    });
    await run(id, { sfxLevel: "aggressive" });
    const page = (await PageStore.findById(id))!;
    // Either the level was not saved, so the pass is still due, or the burn is out of date
    expect(page.sfxLevel === "aggressive" && (await statuses(id)).render === "fresh").toBe(false);
  });

  test("the Studio's Clean SFX cleans them at a level, unless it is told off", async () => {
    const [pressed, off] = [await finishedPage(), await finishedPage()];
    const clean = async (id: string, body: Record<string, unknown>) =>
      expect((await call("POST", `/studio/api/pages/${id}/run`, { stage: "clean_sfx", ...body }, { cookie })).status).toBe(200);
    await clean(pressed, {});
    await clean(off, { sfx_level: "off" });
    const level = async (id: string) => (await PageStore.findById(id))?.sfxLevel;
    // The server is set to leave them, so the button asks for the ordinary level
    expect([await level(pressed), await level(off)]).toEqual(["moderate", "off"]);
  });

  test("another level cleans them again from the text pass, without detecting or reading anything", async () => {
    const id = await finishedPage({ sfx: "aggressive" });
    expect((await block(id, 3)).include).toBe(true);
    await run(id, { sfxLevel: "off" });
    // There is no ink under the mask of this page, so only "everything" would take it: left, and shown as left
    expect((await block(id, 3)).include).toBe(false);
    expect([detections, reads, (await PageStore.findById(id))?.sfxLevel]).toEqual([0, 0, "off"]);
    expect(await statuses(id)).toMatchObject({ clean_sfx: "fresh", render: "fresh" });
    await run(id, { sfxLevel: "aggressive" });
    expect((await block(id, 3)).include).toBe(true);
  });

  test("what a person decided about one stays at any level", async () => {
    const id = await finishedPage();
    await edit(id, 3, { include: false });
    await run(id, { sfxLevel: "aggressive" });
    expect(await block(id, 3)).toMatchObject({ include: false, include_edited: true });
    await edit(id, 3, { include: true });
    await run(id, { sfxLevel: "off" });
    expect(await block(id, 3)).toMatchObject({ include: true, include_edited: true });
  });

  test("keeping one in is a choice too, though it was in already, and costs no stage", async () => {
    const id = await finishedPage({ sfx: "aggressive" });
    expect([(await block(id, 3)).include, (await block(id, 3)).include_edited ?? false]).toEqual([true, false]);
    const noted: string[] = [];
    const stopNoting = PageStore.onHandEdit((pageId) => noted.push(pageId));
    try {
      await edit(id, 3, { include: true });
      // Work of a person's, which a forced run still listing its pages has to know of, though nothing is out of date
      expect([noted, (await PageStore.findById(id))?.handEdited]).toEqual([[id], true]);
      // The same choice saved again is nothing new
      await db.update(pages).set({ handEdited: false }).where(eq(pages.id, id));
      await edit(id, 3, { include: true });
      expect([noted, (await PageStore.findById(id))?.handEdited]).toEqual([[id], false]);
    } finally {
      stopNoting();
    }
    expect(await block(id, 3)).toMatchObject({ include: true, include_edited: true });
    expect(await statuses(id)).toMatchObject({ clean_sfx: "fresh", render: "fresh" });
    // A level that would leave it, as "off" leaves every one nobody decided, leaves it in
    await run(id, { sfxLevel: "off" });
    expect((await block(id, 3)).include).toBe(true);
    // …and a text saved elsewhere on the page decides nothing about the others
    await edit(id, 1, { translated_text: "By hand" });
    expect((await block(id, 1)).include_edited ?? false).toBe(false);
  });

  test("a choice made before it was recorded is known by not being what the filter makes of the block", async () => {
    const id = await finishedPage();
    await db.update(pageBlocks).set({ include: false, includeEdited: null }).where(eq(pageBlocks.pageId, id));
    await run(id, { sfxLevel: "aggressive" });
    expect((await block(id, 3)).include).toBe(false);
  });
});

describe("a run that stopped part way", () => {
  test("carries on at the stage that failed, without reading the page again", async () => {
    const id = await finishedPage();
    await edit(id, 1, { source_text: "直した" });
    spyOn(pageEngines, "translate").mockImplementationOnce(async () => {
      throw new Error("translator is down");
    });
    expect(await run(id)).toMatchObject({ done: 0, failed: 1, error: "translator is down" });
    expect((await PageStore.findById(id))?.status).toBe("error");
    expect((await statuses(id)).translate).toBe("error");

    expect(await run(id)).toMatchObject({ done: 1, failed: 0 });
    expect([detections, reads, translated]).toEqual([0, 0, ["直した"]]);
    expect(await PageStore.findById(id)).toMatchObject({ status: "done", errorMessage: null });
  });

  test("carries on where a restart cut it off: after detect, with one block read by hand meanwhile", async () => {
    const id = await newPage();
    await run(id);
    expect(detections).toBe(1);
    // As if the server had stopped right after detect
    const job = (await PageStore.readJob(id))!;
    Object.assign(job.blocks[0]!, { source_text: null, translated_text: null });
    PageStore.writeJob(id, job);
    await db.delete(pageStages).where(eq(pageStages.pageId, id));
    await PageStore.setStage(id, "detect", "fresh");
    await PageStore.update(id, { status: "running" });
    await PageStore.failInterrupted();
    await edit(id, 1, { source_text: "手書き" });

    expect(await run(id)).toMatchObject({ done: 1 });
    expect(detections).toBe(1);
    expect(await texts(id)).toEqual([["手書き", "machine 手書き"]]);
    expect(await statuses(id)).toEqual({ detect: "fresh", ocr: "fresh", translate: "fresh", clean_text: "fresh", render: "fresh" });
  });

  test("makes an image that went missing again", async () => {
    const id = await finishedPage();
    await rm(join(pageDir(id), "clean-text.png"));
    await rm(join(pageDir(id), "result.png"));
    expect(await run(id)).toMatchObject({ done: 1 });
    expect(detections).toBe(0);
    expect(existsSync(join(pageDir(id), "result.png"))).toBe(true);
  });

  test("the same image sent again carries on too, unless it is forced", async () => {
    const id = await newPage("#fffffe");
    const image = Buffer.from(await Bun.file(join(pageDir(id), "original.png")).arrayBuffer());
    const send = async (force: boolean, sfxLevel?: SfxLevel) => {
      const sent = await submitPageJob(async () => image, { source: "upload", sfxLevel, force });
      if (!sent.ok) throw new Error(sent.error);
      while (!["done", "error"].includes(translationJobs.get(sent.job_id)!.status)) await Bun.sleep(5);
      return sent.job_id;
    };
    const sent = await send(false);
    await edit(sent, 1, { translated_text: "By hand" });
    await PageStore.update(sent, { status: "error" });
    expect(await send(false)).toBe(sent);
    // Finished, rather than refused for the edits it holds: that would leave them alone too
    expect((await PageStore.findById(sent))?.status).toBe("done");
    expect([detections, (await block(sent, 1)).translated_text]).toEqual([1, "By hand"]);
    expect((await statuses(sent)).render).toBe("fresh");

    // Sound effects can be added to what is there, and left alone again, without starting over. A request that doesn't
    // say gets the page as it is, whatever the server's level has become
    await send(false, "moderate");
    expect((await statuses(sent)).clean_sfx).toBe("fresh");
    runtimeSettings.sfxLevel = "aggressive";
    const again = await submitPageJob(async () => image, { source: "upload", force: false });
    runtimeSettings.sfxLevel = "off";
    expect(again).toMatchObject({ ok: true, cached: true });
    await send(false, "off");
    expect(await PageStore.findById(sent)).toMatchObject({ sfxLevel: "off", status: "done", errorMessage: null });
    expect([detections, (await block(sent, 1)).translated_text]).toEqual([1, "By hand"]);

    expect(await send(true)).toBe(sent);
    expect([detections, (await block(sent, 1)).translated_text]).toEqual([2, "machine 読2"]);
  });
});

describe("starting over", () => {
  test("is what a page that was never run, or whose detection failed, does", async () => {
    const id = await newPage();
    expect(await run(id)).toMatchObject({ done: 1 });
    expect(detections).toBe(1);
    expect(await texts(id)).toEqual([["読1", "machine 読1"]]);

    await PageStore.setStage(id, "detect", "error", "no");
    await run(id);
    expect(detections).toBe(2);
  });

  test("is what a forced run does, and the page then holds nobody's edits", async () => {
    const id = await finishedPage();
    await edit(id, 1, { translated_text: "By hand" });
    expect((await PageStore.findById(id))?.handEdited).toBe(true);
    await run(id, { force: true });
    expect(detections).toBe(1);
    expect(await texts(id)).toEqual([["読1", "machine 読1"]]);
    expect((await PageStore.findById(id))?.handEdited).toBe(false);
  });

  test("is needed when the page must be cleaned and its text mask is gone, but not just to burn it", async () => {
    const id = await finishedPage();
    await rm(join(pageDir(id), "mask.png"));
    await PageStore.setStage(id, "render", "error", "no");
    await run(id);
    expect(detections).toBe(0);

    await rm(join(pageDir(id), "mask.png"), { force: true });
    await PageStore.setStage(id, "clean_text", "error", "no");
    await run(id);
    expect(detections).toBe(1);
  });

  test("is needed when the text mask is gone and a block still has to be read, which can make cleaning due", async () => {
    const id = await finishedPage();
    const job = (await PageStore.readJob(id))!;
    // Read as nothing, so left out of cleaning: a new reading that says something puts it back
    PageStore.writeJob(id, { ...job, blocks: job.blocks.map((b) => (b.id === 1 ? { ...b, source_text: "……", include: false, needs_ocr: true } : b)) });
    await rm(join(pageDir(id), "mask.png"));
    await PageStore.setStage(id, "render", "error", "no");
    expect(await run(id)).toMatchObject({ done: 1, failed: 0 });
    expect(detections).toBe(1);
  });

  test("is refused, not done, when nobody forced it and there are edits to lose", async () => {
    const id = await newPage();
    expect((await call("POST", `/studio/api/pages/${id}/blocks`, { kind: "text", x: 10, y: 10, w: 60, h: 50, translated_text: "Mine" }, { cookie })).status).toBe(200);
    const state = await run(id);
    expect(state).toMatchObject({ done: 0, failed: 1 });
    expect(state.error).toContain("Run again");
    expect([detections, (await block(id, 1)).translated_text]).toEqual([0, "Mine"]);

    expect(await run(id, { force: true })).toMatchObject({ done: 1 });
    expect(detections).toBe(1);
  });
});

describe("pages waiting for a forced run", () => {
  /** A forced run over these pages, held while it detects the first; `finish` lets it go on, and waits for its end. */
  async function heldRun(ids: string[], load = async () => Promise.all(ids.map(async (id) => (await PageStore.findById(id))!))) {
    const key = `held:${crypto.randomUUID()}`;
    const gate = newGate();
    const detecting = Promise.withResolvers<void>();
    const detect = spyOn(PagePipeline.prototype, "detect");
    const original = detect.getMockImplementation()!;
    detect.mockImplementation(async function (this: PagePipeline, image, source) {
      detecting.resolve();
      await gate.promise;
      return original.call(this, image, source);
    });
    const started = startBatchRun(key, load, { publish: false, force: true });
    const finish = async () => {
      gate.resolve();
      await started;
      while (batchRun(key)!.running) await Bun.sleep(5);
      return batchRun(key)!;
    };
    heldRuns.push(finish);
    return { started, detecting: detecting.promise, finish };
  }

  test("can't be worked on until their turn has come and gone", async () => {
    const [first, waiting, other] = [await finishedPage(), await finishedPage(), await finishedPage()];
    const held = await heldRun([first, waiting]);
    await held.detecting;

    const painted = Buffer.from(await png("#ffffff", WIDTH, HEIGHT)).toString("base64");
    const at = `/studio/api/pages/${waiting}`;
    const attempts: [string, string, unknown?][] = [
      ["PATCH", `${at}/blocks/1`, { translated_text: "By hand" }],
      ["POST", `${at}/blocks`, { kind: "text", x: 10, y: 10, w: 20, h: 20 }],
      ["PUT", `${at}/blocks/1`, { x: 10, y: 10, w: 20, h: 20 }],
      ["DELETE", `${at}/blocks/1`],
      ["PUT", `${at}/mask/add`, { image: painted }],
      ["DELETE", `${at}/mask/add`],
      ["POST", `${at}/reclean`, { areas: [{ x: 0, y: 0, w: 9, h: 9 }] }],
      ["PUT", `${at}/cleaned`, { x: 0, y: 0, image: painted, expect: painted }],
      ["PUT", `${at}/retouch`, { x: 0, y: 0, image: painted }],
      ["PATCH", `${at}/tuning`, { mask_dilate: 6 }],
      ["POST", `${at}/run`, { stage: "render" }],
      ["POST", `${at}/place`],
      ["POST", `${at}/rerun`, {}],
      ["POST", `${at}/publish`],
      ["POST", `${at}/rollback`, { revision: 1 }],
      ["DELETE", at],
    ];
    for (const [method, path, body] of attempts) {
      const refused = await call(method, path, body, { cookie });
      expect([method, path, refused.status, refused.body.error]).toEqual([method, path, 409, STARTS_OVER_SOON]);
    }
    const finalize = await call("POST", "/studio/api/pages/finalize", { ids: [waiting] }, { cookie });
    expect(finalize.body.pages[0]).toMatchObject({ ok: false, reason: STARTS_OVER_SOON });
    // Nothing about the page says so: a server restart must leave it as it is
    expect(await PageStore.findById(waiting)).toMatchObject({ status: "done", handEdited: false });
    await edit(other, 1, { translated_text: "By hand" });

    expect(await held.finish()).toMatchObject({ done: 2, failed: 0 });
    for (const id of [first, waiting]) await edit(id, 1, { translated_text: "By hand" });
  });

  test("are let go one by one as they finish", async () => {
    const ids = [await finishedPage(), await finishedPage()];
    const held = await heldRun(ids);
    await held.detecting;
    expect(ids.map(awaitsStartOver)).toEqual([true, true]);
    // Seen from inside the second page's run: the first is free by then
    const seen: boolean[][] = [];
    spyOn(pageEngines, "ocr").mockImplementation(async () => {
      seen.push(ids.map(awaitsStartOver));
      return "読";
    });
    await held.finish();
    expect(seen).toEqual([[true, true], [false, true]]);
    expect(ids.map(awaitsStartOver)).toEqual([false, false]);
  });

  test("are all let go when the run fails on them, or can't even list them", async () => {
    const id = await finishedPage();
    const page = (await PageStore.findById(id))!;
    bootState.ocrReady = false;
    try {
      expect(await run(id, { force: true })).toMatchObject({ failed: 1 });
    } finally {
      bootState.ocrReady = true;
    }
    expect(awaitsStartOver(id)).toBe(false);

    const key = `broken:${crypto.randomUUID()}`;
    let looks = 0;
    // The second look fails, after a first that claimed the page
    await startBatchRun(key, async () => {
      if (looks++ > 0) throw new Error("no list");
      return [page];
    }, { publish: false, force: true, follow: true });
    while (batchRun(key)!.running) await Bun.sleep(5);
    expect([batchRun(key)!.error, awaitsStartOver(id)]).toEqual(["no list", false]);
  });

  test("are let go when the run breaks before their turn", async () => {
    const waiting = (await PageStore.findById(await finishedPage()))!;
    // Nothing in a run is known to throw between two pages; this page does, once the one behind it has been claimed
    const breaks = { ...waiting, get id(): string {
      if (awaitsStartOver(waiting.id)) throw new Error("broken");
      return "breaks";
    } };
    const key = `breaks:${crypto.randomUUID()}`;
    await startBatchRun(key, async () => [breaks, waiting], { publish: false, force: true });
    while (batchRun(key)!.running) await Bun.sleep(5);
    expect([batchRun(key)!.error, detections, awaitsStartOver(waiting.id)]).toEqual(["broken", 0, false]);
  });

  test("an edit let in while the run was still listing its pages is kept", async () => {
    const id = await finishedPage();
    const listed = Promise.withResolvers<void>();
    const go = newGate();
    const held = await heldRun([id], async () => {
      const pages = [(await PageStore.findById(id))!];
      listed.resolve();
      await go.promise;
      return pages;
    });
    await listed.promise;
    await edit(id, 1, { translated_text: "By hand" });
    go.resolve();
    const state = await held.finish();
    expect(state).toMatchObject({ done: 0, failed: 1 });
    expect(state.error).toContain("edited after this run was asked for");
    expect([detections, (await block(id, 1)).translated_text]).toEqual([0, "By hand"]);
    expect((await PageStore.findById(id))?.status).toBe("done");
  });

  test("an edit that already held the page when the run started is kept", async () => {
    const id = await finishedPage();
    const go = newGate();
    // Past its check and not saved yet, as a mask still being decoded is
    const editing = withPageLock(id, async () => {
      await go.promise;
      await PageStore.updateBlock(id, 1, { translatedText: "By hand", translationEdited: true }, ["render"]);
    });
    const held = await heldRun([id]);
    await held.started;
    expect(awaitsStartOver(id)).toBe(true);
    go.resolve();
    await editing;
    expect(await held.finish()).toMatchObject({ done: 0, failed: 1 });
    expect([detections, (await block(id, 1)).translated_text]).toEqual([0, "By hand"]);
  });

  test("an edit noted before the run was asked for, but not over yet, is kept", async () => {
    const id = await finishedPage();
    const noted = Promise.withResolvers<void>();
    const go = newGate();
    // As a painted mask is: noted first, then written
    const editing = withPageLock(id, async () => {
      await PageStore.noteHandEdit(id);
      noted.resolve();
      await go.promise;
      await Bun.write(join(pageDir(id), "mask-add.png"), "painted");
    });
    await noted.promise;
    const held = await heldRun([id]);
    await held.started;
    go.resolve();
    await editing;
    expect(await held.finish()).toMatchObject({ done: 0, failed: 1 });
    expect([detections, existsSync(join(pageDir(id), "mask-add.png"))]).toEqual([0, true]);

    // Over now, so it is part of what the next run is asked to start over; so is one nobody locked the page for
    await PageStore.noteHandEdit(id);
    expect(await run(id, { force: true })).toMatchObject({ done: 1, failed: 0 });
    expect(detections).toBe(1);
  });

  test("a chapter page a draft is being published over when the run is asked for keeps the draft's work", async () => {
    const [origin, draft] = [await finishedPage(), await finishedPage()];
    await PageStore.update(draft, { originPageId: origin });
    await edit(draft, 1, { translated_text: "By hand" });
    await PageStore.setStage(draft, "render", "fresh");
    const copy = PageStore.copyStagesAndBlocks;
    let forced: ReturnType<typeof run> | undefined;
    spyOn(PageStore, "copyStagesAndBlocks").mockImplementation(async (from, to) => {
      forced = run(origin, { force: true });
      // The run has claimed the page and is waiting for it before the copy goes on
      while (!awaitsStartOver(origin)) await Bun.sleep(1);
      await copy.call(PageStore, from, to);
    });
    expect((await call("POST", `/studio/api/pages/${draft}/publish`, undefined, { cookie })).status).toBe(200);
    expect(await forced).toMatchObject({ done: 0, failed: 1 });
    expect([detections, (await block(origin, 1)).translated_text]).toEqual([0, "By hand"]);
  });

  test("a page finalized or deleted before its turn is left out, forced or not", async () => {
    for (const force of [true, false]) {
      for (const [change, error] of [
        [(id: string) => PageStore.markFinalized(id, false), "a page was finalized before its turn came"],
        [(id: string) => PageStore.deletePage(id), "a page was deleted before its turn came"],
      ] as const) {
        const id = await finishedPage();
        await PageStore.setStage(id, "render", "stale");
        const go = newGate();
        // Let in before the run had its list, and done after
        const changing = withPageLock(id, async () => {
          await go.promise;
          await change(id);
        });
        const running = run(id, { force });
        await Bun.sleep(20);
        go.resolve();
        await changing;
        const state = await running;
        expect(state).toMatchObject({ done: 0, failed: 1 });
        expect(state.error).toContain(error);
        expect([detections, awaitsStartOver(id)]).toEqual([0, false]);
        const left = await PageStore.findById(id);
        if (left) expect(left).toMatchObject({ status: "done", finalizedAt: expect.any(String) });
      }
    }
  });

  test("a draft isn't published over a chapter page that is waiting", async () => {
    const [first, origin, draft] = [await finishedPage(), await finishedPage(), await finishedPage()];
    await PageStore.update(draft, { originPageId: origin });
    await edit(draft, 1, { translated_text: "By hand" });
    await PageStore.setStage(draft, "render", "fresh");
    const held = await heldRun([first, origin]);
    await held.detecting;
    const refused = await call("POST", `/studio/api/pages/${draft}/publish`, undefined, { cookie });
    expect([refused.status, refused.body.error]).toEqual([409, "the chapter page is about to start over as part of a run"]);
    await held.finish();
    expect((await call("POST", `/studio/api/pages/${draft}/publish`, undefined, { cookie })).status).toBe(200);
  });

  test("a run that isn't forced holds nobody up", async () => {
    const id = await finishedPage();
    const seen: boolean[] = [];
    await edit(id, 1, { source_text: "直した" });
    spyOn(pageEngines, "translate").mockImplementation(async (texts) => {
      seen.push(awaitsStartOver(id));
      return { texts, engine: "test" };
    });
    await run(id);
    expect(seen).toEqual([false]);
  });
});

describe("publishing what a chapter run finished", () => {
  test("a page somebody publishes as the run ends isn't published again by it", async () => {
    const id = await finishedPage();
    await edit(id, 1, { translated_text: "By hand" });
    const render = PagePipeline.prototype.render;
    let published: Promise<unknown> | undefined;
    spyOn(PagePipeline.prototype, "render").mockImplementation(async function (this: PagePipeline, job) {
      // Waiting for the page since before the run lets go of it, so it gets there first, and takes its time
      published = withPageLock(id, async () => {
        await Bun.sleep(50);
        return publishPage(id);
      });
      return render.call(this, job);
    });
    expect(await run(id, { publish: true })).toMatchObject({ done: 1 });
    await published;
    expect((await PageStore.findById(id))?.revision).toBe(1);
  });

  test("a resumed page is published; one that needed nothing isn't published twice", async () => {
    const id = await finishedPage();
    await edit(id, 1, { translated_text: "By hand" });
    await run(id, { publish: true });
    expect((await PageStore.findById(id))?.revision).toBe(1);
    expect(await bytes(id, "history/1.png")).toBe(await bytes(id, "result.png"));

    // Stopped after its last stage and before it was marked done
    await PageStore.update(id, { status: "error" });
    expect(await run(id, { publish: true })).toMatchObject({ done: 1 });
    expect(await PageStore.findById(id)).toMatchObject({ status: "done", revision: 1 });
  });
});
