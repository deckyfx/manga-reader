/**
 * The Studio's brushes on the server: the remove brush cleans only what was painted, through the area re-clean, and
 * comes back as a patch the Studio can undo; the clone and restore brushes paint a retouch layer over the cleaned page,
 * which the render draws and cleaning again leaves alone.
 *
 * LaMa is stood in for by the inpainter's own flat fill (as in sfx-levels.test.ts): these pages are plain white, so a
 * fill is what LaMa would be asked for least, and what a test can predict.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "@/lib/sharp";
import { maskToPng } from "@/lib/mask";
import * as inpaint from "@/services/inpaint-service";
import { holdsHandEdits } from "@/services/hand-edits";
import { fileJobRepository, PagePipeline, type PageJob } from "@/services/page-pipeline";
import * as retouch from "@/services/retouch";
import { changedBox, decodedBytes, readRaw, RETOUCH_FILE, undoablePatch, type RawImage } from "@/services/retouch";
import { PageStore, pageDir, type StageName } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

const W = 120;
const H = 90;
const ALL_STAGES: StageName[] = ["ocr", "translate", "clean_text", "clean_sfx", "render"];

/** LaMa, stood in for by the fill the inpainter plans; the model file only has to exist. */
let restoreInpainter: () => void = () => {};
beforeAll(async () => {
  const stand = spyOn(inpaint.MangaInpainter.prototype, "inpaintRgb").mockImplementation(async (rgb, width, height, mask, regions, _signal, tuning, lettering) => {
    const { rgb: filled, methods, redrawn } = inpaint.planClean(rgb, width, height, mask, regions, tuning, lettering);
    return { rgb: filled, methods, redrawn, flat: methods.filter((m) => m === "flat").length, gradient: methods.filter((m) => m === "gradient").length, lama: 0 };
  });
  const model = inpaint.inpaintModelPath();
  const made = !(await Bun.file(model).exists());
  if (made) await Bun.write(model, "not a model");
  restoreInpainter = () => {
    stand.mockRestore();
    if (made) void Bun.file(model).delete();
  };
});
afterAll(() => restoreInpainter());

/** A white page with grey specks (what a clean left behind) at each box. */
async function pageWith(specks: { x: number; y: number; w: number; h: number }[]): Promise<Buffer> {
  const rgb = Buffer.alloc(W * H * 3, 255);
  for (const s of specks) {
    for (let y = s.y; y < s.y + s.h; y++) for (let x = s.x; x < s.x + s.w; x++) rgb.fill(90, (y * W + x) * 3, (y * W + x) * 3 + 3);
  }
  return sharp(rgb, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
}

/** A page-size mask, set inside each box. */
function maskOf(boxes: { x: number; y: number; w: number; h: number }[]): Uint8Array {
  const mask = new Uint8Array(W * H);
  for (const b of boxes) for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) mask[y * W + x] = 1;
  return mask;
}

/** An RGBA patch of one colour (alpha 0 = nothing painted). */
async function rgbaPatch(w: number, h: number, colour: { r: number; g: number; b: number; alpha: number }): Promise<string> {
  const buffer = await sharp({ create: { width: w, height: h, channels: 4, background: colour } }).png().toBuffer();
  return `data:image/png;base64,${buffer.toString("base64")}`;
}

const pixel = (image: RawImage, x: number, y: number): number[] =>
  [...image.data.subarray((y * image.width + x) * image.channels, (y * image.width + x + 1) * image.channels)];

const LEFTOVER = { x: 20, y: 20, w: 6, h: 6 };
const ELSEWHERE = { x: 80, y: 50, w: 6, h: 6 };

describe("the remove brush (area re-clean of painted pixels)", () => {
  test("cleans what was painted inside the area and nothing else: not the text mask there, not a speck outside", async () => {
    const dir = await mkdtemp(join(tmpdir(), "brush-remove-"));
    // The detector's mask covers a speck inside the area that nobody painted: it must stay
    const inMaskOnly = { x: 34, y: 22, w: 4, h: 4 };
    await Bun.write(join(dir, "clean-text.png"), await pageWith([LEFTOVER, inMaskOnly, ELSEWHERE]));
    await Bun.write(join(dir, "mask.png"), await maskToPng(maskOf([inMaskOnly]), W, H));
    const before = await readRaw(join(dir, "clean-text.png"));

    const pipeline = new PagePipeline(dir, () => {}, fileJobRepository(dir));
    const painted = maskOf([{ x: 18, y: 18, w: 10, h: 10 }, { x: 78, y: 48, w: 10, h: 10 }]);
    const { patch } = await pipeline.recleanAreas([{ x: 10, y: 10, w: 32, h: 24 }], painted);
    const after = await readRaw(join(dir, "clean-text.png"));

    expect(pixel(after, 22, 22)).toEqual([255, 255, 255]);
    expect(pixel(after, 35, 23)).toEqual([90, 90, 90]);
    expect(pixel(after, 82, 52)).toEqual([90, 90, 90]);
    // Every changed pixel is inside the area, and the patch is exactly what changed
    const changed = changedBox(before, after)!;
    expect(changed.x >= 10 && changed.y >= 10 && changed.x + changed.w <= 42 && changed.y + changed.h <= 34).toBe(true);
    expect(patch).toMatchObject(changed);
  });

  test("a clean that changes nothing has no patch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "brush-remove-"));
    await Bun.write(join(dir, "clean-text.png"), await pageWith([]));
    const pipeline = new PagePipeline(dir, () => {}, fileJobRepository(dir));
    expect((await pipeline.recleanAreas([{ x: 10, y: 10, w: 20, h: 20 }], maskOf([]))).patch).toBeNull();
  });
});

/** A Studio page of W × H with one text block, every stage fresh; `cleaned` puts a cleaned page in its folder. */
async function studioPage(cookie: string, cleaned = true): Promise<string> {
  const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Brushes ${crypto.randomUUID()}` }, { cookie });
  const form = new FormData();
  form.append("files", new File([await png("#ffffff", W, H)], "1.png", { type: "image/png" }));
  form.append("start_index", "0");
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
  const pageId = upload.body.pages[0]!.id;
  expect((await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", x: 60, y: 10, w: 40, h: 30 }, { cookie })).status).toBe(200);
  if (cleaned) {
    await Bun.write(join(pageDir(pageId), "clean-text.png"), await pageWith([LEFTOVER, ELSEWHERE]));
    await Bun.write(join(pageDir(pageId), "mask.png"), await maskToPng(maskOf([]), W, H));
  }
  for (const stage of ALL_STAGES) await PageStore.setStage(pageId, stage, "fresh");
  await PageStore.update(pageId, { handEdited: false });
  return pageId;
}

async function stale(pageId: string): Promise<string[]> {
  const rows = await PageStore.listStages(pageId);
  return ALL_STAGES.filter((stage) => rows.find((r) => r.stage === stage)?.status === "stale");
}

const paintedMask = async (boxes: { x: number; y: number; w: number; h: number }[], w = W, h = H): Promise<string> =>
  (await maskToPng(boxes.length ? maskOf(boxes) : new Uint8Array(w * h), w, h)).toString("base64");

describe("re-cleaning what was painted, and undoing it", () => {
  test("the route cleans the painted spot, outdates only the render, and answers with the patch", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await studioPage(cookie);
    const file = join(pageDir(pageId), "clean-text.png");
    const before = await readRaw(file);

    const cleaned = await call("POST", `/studio/api/pages/${pageId}/reclean`, { areas: [{ x: 14, y: 14, w: 18, h: 18 }], mask: await paintedMask([{ x: 18, y: 18, w: 10, h: 10 }]) }, { cookie });
    expect(cleaned.status).toBe(200);
    expect(await stale(pageId)).toEqual(["render"]);
    const after = await readRaw(file);
    expect(pixel(after, 22, 22)).toEqual([255, 255, 255]);
    expect(pixel(after, 82, 52)).toEqual([90, 90, 90]);
    expect(cleaned.body.patch).toMatchObject(changedBox(before, after)!);
    expect(cleaned.body.undo_too_large).toBe(false);

    // Undo: the pixels before go back, but only over the pixels the re-clean left
    const { x, y, before: was, after: now } = cleaned.body.patch;
    const undone = await call("PUT", `/studio/api/pages/${pageId}/cleaned`, { x, y, image: was, expect: now }, { cookie });
    expect(undone.status).toBe(200);
    expect((await readRaw(file)).data.equals(before.data)).toBe(true);
    // Twice is refused: the page no longer holds what the re-clean left there
    const again = await call("PUT", `/studio/api/pages/${pageId}/cleaned`, { x, y, image: was, expect: now }, { cookie });
    expect([again.status, again.body.error]).toEqual([409, "the cleaned page has changed there since"]);
    // Redo
    expect((await call("PUT", `/studio/api/pages/${pageId}/cleaned`, { x, y, image: now, expect: was }, { cookie })).status).toBe(200);
    expect((await readRaw(file)).data.equals(after.data)).toBe(true);
  });

  test("a painted mask of the wrong size, or not an image, is refused and changes nothing", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await studioPage(cookie);
    const file = join(pageDir(pageId), "clean-text.png");
    const before = await readRaw(file);
    const areas = [{ x: 14, y: 14, w: 18, h: 18 }];
    const wrongSize = await call("POST", `/studio/api/pages/${pageId}/reclean`, { areas, mask: await paintedMask([], 50, 50) }, { cookie });
    expect([wrongSize.status, wrongSize.body.error]).toEqual([422, `painted mask must be ${W}×${H}, the page size`]);
    const notImage = await call("POST", `/studio/api/pages/${pageId}/reclean`, { areas, mask: Buffer.from("no").toString("base64") }, { cookie });
    expect([notImage.status, notImage.body.error]).toEqual([422, "painted mask must be a valid image"]);
    expect((await readRaw(file)).data.equals(before.data)).toBe(true);
    expect(await stale(pageId)).toEqual([]);
  });

  test("a patch outside the page, or one the other side of which doesn't match, is refused", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await studioPage(cookie);
    const four = await rgbaPatch(4, 4, { r: 255, g: 255, b: 255, alpha: 1 });
    const outside = await call("PUT", `/studio/api/pages/${pageId}/cleaned`, { x: W - 2, y: 0, image: four, expect: four }, { cookie });
    expect([outside.status, outside.body.error]).toEqual([422, "patch extends outside the page"]);
    const sizes = await call("PUT", `/studio/api/pages/${pageId}/cleaned`, { x: 0, y: 0, image: four, expect: await rgbaPatch(3, 3, { r: 255, g: 255, b: 255, alpha: 1 }) }, { cookie });
    expect([sizes.status, sizes.body.error]).toEqual([422, "patch and expect differ in size"]);
    // The speck is grey, not white: the page isn't as `expect` says
    const changed = await call("PUT", `/studio/api/pages/${pageId}/cleaned`, { x: LEFTOVER.x, y: LEFTOVER.y, image: four, expect: four }, { cookie });
    expect(changed.status).toBe(409);
    expect(await stale(pageId)).toEqual([]);
  });

  test("once the pixels are written the change has happened: measuring the ink again may fail, the request doesn't", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await studioPage(cookie);
    const file = join(pageDir(pageId), "clean-text.png");
    const before = await readRaw(file);
    const failing = spyOn(PagePipeline.prototype, "refreshCleanCheck").mockImplementation(async () => {
      throw new Error("ink check broke");
    });
    try {
      const cleaned = await call("POST", `/studio/api/pages/${pageId}/reclean`, { areas: [{ x: 14, y: 14, w: 18, h: 18 }], mask: await paintedMask([{ x: 18, y: 18, w: 10, h: 10 }]) }, { cookie });
      expect(cleaned.status).toBe(200);
      expect(cleaned.body.patch).not.toBeNull();
      await PageStore.setStage(pageId, "render", "fresh");
      const { x, y, before: was, after: now } = cleaned.body.patch;
      const undone = await call("PUT", `/studio/api/pages/${pageId}/cleaned`, { x, y, image: was, expect: now }, { cookie });
      expect(undone.status).toBe(200);
      expect((await readRaw(file)).data.equals(before.data)).toBe(true);
      expect(await stale(pageId)).toEqual(["render"]);
      expect(failing).toHaveBeenCalledTimes(2);
    } finally {
      failing.mockRestore();
    }
  });

  test("the route sends no patch back for a change over the upload limit, and says so", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await studioPage(cookie);
    // The limit is the upload limit, 15 MiB: a page that large is slow to make, so the check is given a small one
    const real = retouch.undoablePatch;
    const limits: number[] = [];
    const small = spyOn(retouch, "undoablePatch").mockImplementation((patch, limit) => {
      limits.push(limit);
      return real(patch, 10);
    });
    try {
      const cleaned = await call("POST", `/studio/api/pages/${pageId}/reclean`, { areas: [{ x: 14, y: 14, w: 18, h: 18 }], mask: await paintedMask([{ x: 18, y: 18, w: 10, h: 10 }]) }, { cookie });
      expect([cleaned.status, cleaned.body.patch, cleaned.body.undo_too_large]).toEqual([200, null, true]);
      expect(limits).toEqual([15 * 1024 * 1024]);
      expect(pixel(await readRaw(join(pageDir(pageId), "clean-text.png")), 22, 22)).toEqual([255, 255, 255]);
    } finally {
      small.mockRestore();
    }
  });

  test("a change too large to send back has no patch, and says why", () => {
    const patch = { x: 0, y: 0, w: 1, h: 1, before: `data:image/png;base64,${Buffer.alloc(30).toString("base64")}`, after: Buffer.alloc(10).toString("base64") };
    expect([decodedBytes(patch.before), decodedBytes(patch.after)]).toEqual([30, 10]);
    expect(undoablePatch(patch, 30)).toEqual({ patch, tooLarge: false });
    expect(undoablePatch(patch, 29)).toEqual({ patch: null, tooLarge: true });
    expect(undoablePatch({ ...patch, before: patch.after, after: patch.before }, 29)).toEqual({ patch: null, tooLarge: true });
    expect(undoablePatch(null, 0)).toEqual({ patch: null, tooLarge: false });
  });

  test("need a cleaned page", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await studioPage(cookie, false);
    const four = await rgbaPatch(4, 4, { r: 255, g: 255, b: 255, alpha: 1 });
    const refused = await call("PUT", `/studio/api/pages/${pageId}/cleaned`, { x: 0, y: 0, image: four, expect: four }, { cookie });
    expect([refused.status, refused.body.error]).toEqual([409, "page has no cleaned image yet"]);
  });
});

describe("the retouch layer (clone and restore brushes)", () => {
  test("a patch is stored, outdates only the render and counts as a hand edit; painting it clear removes the layer", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await studioPage(cookie);
    const file = join(pageDir(pageId), RETOUCH_FILE);
    const painted = await call("PUT", `/studio/api/pages/${pageId}/retouch`, { x: 10, y: 10, image: await rgbaPatch(8, 8, { r: 255, g: 0, b: 0, alpha: 1 }) }, { cookie });
    expect(painted.status).toBe(200);
    expect(await stale(pageId)).toEqual(["render"]);
    const layer = await readRaw(file, true);
    expect([layer.width, layer.height]).toEqual([W, H]);
    expect(pixel(layer, 12, 12)).toEqual([255, 0, 0, 255]);
    expect(pixel(layer, 30, 30)).toEqual([0, 0, 0, 0]);
    expect(await holdsHandEdits((await PageStore.findById(pageId))!)).toBe(true);

    // A second patch replaces only its own box
    await call("PUT", `/studio/api/pages/${pageId}/retouch`, { x: 14, y: 14, image: await rgbaPatch(8, 8, { r: 0, g: 0, b: 255, alpha: 1 }) }, { cookie });
    const both = await readRaw(file, true);
    expect([pixel(both, 11, 11), pixel(both, 16, 16)]).toEqual([[255, 0, 0, 255], [0, 0, 255, 255]]);

    // Undo is painting the box as it was: clear, here, so nothing is left and neither is the file
    await call("PUT", `/studio/api/pages/${pageId}/retouch`, { x: 10, y: 10, image: await rgbaPatch(12, 12, { r: 0, g: 0, b: 0, alpha: 0 }) }, { cookie });
    expect(existsSync(file)).toBe(false);
  });

  test("a layer left from before hand edits were recorded still counts as one, so starting over asks first", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await studioPage(cookie);
    expect(await holdsHandEdits((await PageStore.findById(pageId))!)).toBe(false);
    await Bun.write(join(pageDir(pageId), RETOUCH_FILE), await rgbaPatch(W, H, { r: 255, g: 0, b: 0, alpha: 1 }).then((url) => Buffer.from(url.split(",")[1]!, "base64")));
    expect(await holdsHandEdits((await PageStore.findById(pageId))!)).toBe(true);
  });

  test("a patch outside the page, or not an image, or on a page not cleaned yet, is refused and changes nothing", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await studioPage(cookie);
    const red = await rgbaPatch(8, 8, { r: 255, g: 0, b: 0, alpha: 1 });
    const outside = await call("PUT", `/studio/api/pages/${pageId}/retouch`, { x: W - 4, y: 0, image: red }, { cookie });
    expect([outside.status, outside.body.error]).toEqual([422, "patch extends outside the page"]);
    const notImage = await call("PUT", `/studio/api/pages/${pageId}/retouch`, { x: 0, y: 0, image: Buffer.from("no").toString("base64") }, { cookie });
    expect([notImage.status, notImage.body.error]).toEqual([422, "patch must be a valid image"]);
    const negative = await call("PUT", `/studio/api/pages/${pageId}/retouch`, { x: -1, y: 0, image: red }, { cookie });
    expect(negative.status).toBe(422);
    expect(existsSync(join(pageDir(pageId), RETOUCH_FILE))).toBe(false);
    expect(await stale(pageId)).toEqual([]);

    const bare = await studioPage(cookie, false);
    const refused = await call("PUT", `/studio/api/pages/${bare}/retouch`, { x: 0, y: 0, image: red }, { cookie });
    expect([refused.status, refused.body.error]).toEqual([409, "page has no cleaned image yet"]);
  });

  test("need a contributor, and a page that isn't being translated", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await studioPage(cookie);
    const red = await rgbaPatch(8, 8, { r: 255, g: 0, b: 0, alpha: 1 });
    const reader = await signedIn("reader");
    const routes: [string, string, unknown][] = [
      ["PUT", `/studio/api/pages/${pageId}/retouch`, { x: 0, y: 0, image: red }],
      ["PUT", `/studio/api/pages/${pageId}/cleaned`, { x: 0, y: 0, image: red, expect: red }],
      ["POST", `/studio/api/pages/${pageId}/reclean`, { areas: [{ x: 0, y: 0, w: 9, h: 9 }], mask: await paintedMask([]) }],
    ];
    for (const [method, path, body] of routes) {
      expect([path, (await call(method, path, body, { cookie: reader.cookie })).status]).toEqual([path, 403]);
      expect([path, (await call(method, path, body)).status]).toEqual([path, 401]);
    }
    await PageStore.update(pageId, { status: "running" });
    for (const [method, path, body] of routes) {
      const busy = await call(method, path, body, { cookie });
      expect([path, busy.status, busy.body.error]).toEqual([path, 409, "page is still being translated"]);
    }
    expect(existsSync(join(pageDir(pageId), RETOUCH_FILE))).toBe(false);
  });
});

describe("the render draws the retouch layer, and cleaning again keeps it", () => {
  /** A page folder with an original holding lettering, its mask, one text block and a red retouch square. */
  async function retouchedPage(): Promise<{ dir: string; pipeline: PagePipeline; job: PageJob }> {
    const dir = await mkdtemp(join(tmpdir(), "brush-render-"));
    const lettering = { x: 64, y: 20, w: 10, h: 8 };
    await Bun.write(join(dir, "original.png"), await pageWith([lettering]));
    await Bun.write(join(dir, "mask.png"), await maskToPng(maskOf([lettering]), W, H));
    await Bun.write(join(dir, "clean-text.png"), await pageWith([]));
    const job: PageJob = { source: "test", width: W, height: H, blocks: [{ id: 1, kind: "text", x: 60, y: 16, w: 20, h: 16, include: true, source_text: null, translated_text: null }] };
    const pipeline = new PagePipeline(dir, () => {}, fileJobRepository(dir));
    await pipeline.writeJob(job);
    const red = Buffer.alloc(W * H * 4);
    for (let y = 40; y < 50; y++) for (let x = 10; x < 20; x++) red.set([255, 0, 0, 255], (y * W + x) * 4);
    await sharp(red, { raw: { width: W, height: H, channels: 4 } }).png().toFile(join(dir, RETOUCH_FILE));
    return { dir, pipeline, job };
  }

  /** Renders with no bubble detector or text to letter: the result is the cleaned page as the render sees it. */
  async function rendered(pipeline: PagePipeline, job: PageJob): Promise<RawImage> {
    await pipeline.render(job);
    return readRaw(join(pipeline.dir, "result.png"));
  }

  test("the burn has the retouched pixels over the cleaned page", async () => {
    const { pipeline, job } = await retouchedPage();
    const result = await rendered(pipeline, job);
    expect(pixel(result, 12, 42)).toEqual([255, 0, 0]);
    expect(pixel(result, 30, 42)).toEqual([255, 255, 255]);
  });

  test("cleaning the text again, or re-cleaning an area, leaves the layer, and the next burn still has it", async () => {
    const { dir, pipeline, job } = await retouchedPage();
    const layer = await Bun.file(join(dir, RETOUCH_FILE)).bytes();
    await pipeline.clean(job, "text");
    // The lettering was cleaned: the pass did run
    expect(pixel(await readRaw(join(dir, "clean-text.png")), 66, 22)).toEqual([255, 255, 255]);
    await pipeline.recleanAreas([{ x: 0, y: 0, w: W, h: H }]);
    expect(Buffer.from(await Bun.file(join(dir, RETOUCH_FILE)).bytes()).equals(Buffer.from(layer))).toBe(true);
    expect(pixel(await rendered(pipeline, job), 12, 42)).toEqual([255, 0, 0]);
  });
});
