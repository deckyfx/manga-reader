/**
 * Which sound effects each level cleans, on a page that has one of every kind: on plain white, over screentone, a huge
 * one, and two things the detector takes for lettering that are part of the drawing. LaMa is stood in for.
 */
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "@/lib/sharp";
import { maskToPng, type Box } from "@/lib/mask";
import { Elysia, t } from "elysia";
import { requestedSfxLevel, SfxRequest } from "@/lib/sfx-request";
import * as inpaint from "@/services/inpaint-service";
import { fileJobRepository, PagePipeline, type PageJob } from "@/services/page-pipeline";
import { joinedShare, levelTakes } from "@/services/sfx-choice";
import { SFX_LEVELS, type SfxLevel } from "@/shared/sfx-level";
import { runtimeSettings } from "@/stores/settings-store";

const W = 600, H = 800;

/** Letter-like strokes: a frame `size` across and `t` thick, with its top left corner at x, y. */
const frame = (left: number, top: number, size: number, t: number) => (x: number, y: number) =>
  x >= left && x < left + size && y >= top && y < top + size && (x < left + t || x >= left + size - t || y < top + t || y >= top + size - t);

// Every block is 10 pixels larger all round than its strokes
const effects = {
  plain: { at: frame(40, 40, 60, 10), box: { x: 30, y: 30, w: 80, h: 80 } },
  overTone: { at: frame(340, 40, 60, 10), box: { x: 330, y: 30, w: 80, h: 80 } },
  huge: { at: frame(330, 320, 240, 24), box: { x: 320, y: 310, w: 260, h: 260 } },
  // The end of a line that comes from the left edge of the page: on white, so nothing would have to be redrawn
  line: { at: (x: number, y: number) => x >= 60 && x < 110 && y >= 300 && y < 310, box: { x: 50, y: 290, w: 70, h: 30 } },
  // …and over the tone
  toneLine: { at: (x: number, y: number) => x >= 500 && x < 510 && y >= 60 && y < 120, box: { x: 490, y: 50, w: 30, h: 80 } },
};
const names = Object.keys(effects) as (keyof typeof effects)[];
const drawnOn = (x: number, y: number) => (y >= 300 && y < 310 && x < 60) || (x >= 500 && x < 510 && y >= 120 && y < 260);

let folder = "";
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "sfx-levels-"));
  const page = Buffer.alloc(W * H * 3, 255);
  const mask = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const lettering = names.some((name) => effects[name].at(x, y));
      if (lettering) mask[y * W + x] = 1;
      const tone = x >= 300 && x % 6 < 3 && y % 6 < 3;
      if (lettering || drawnOn(x, y)) page.fill(0, (y * W + x) * 3, (y * W + x) * 3 + 3);
      else if (tone) page.fill(150, (y * W + x) * 3, (y * W + x) * 3 + 3);
    }
  }
  await sharp(page, { raw: { width: W, height: H, channels: 3 } }).png().toFile(join(folder, "clean-text.png"));
  await Bun.write(join(folder, "mask.png"), await maskToPng(mask, W, H));
});

/** Cleans the sound effects at `level` and says which were, with the page's bytes after it. */
async function clean(level: SfxLevel | undefined, decided: Partial<Record<keyof typeof effects, boolean>> = {}) {
  // The fills are real, and nothing is redrawn
  const asked = spyOn(inpaint.MangaInpainter.prototype, "inpaintRgb").mockImplementation(async (rgb, width, height, mask, regions, _signal, tuning, lettering) => {
    const { rgb: filled, methods, redrawn } = inpaint.planClean(rgb, width, height, mask, regions, tuning, lettering);
    return { rgb: filled, methods, redrawn, flat: 0, gradient: 0, lama: 0 };
  });
  const model = inpaint.inpaintModelPath();
  const made = !(await Bun.file(model).exists());
  if (made) await Bun.write(model, "not a model");
  try {
    const job: PageJob = {
      source: "test", width: W, height: H,
      blocks: names.map((name, i) => ({
        id: i + 1, kind: "sfx", ...effects[name].box, source_text: null, translated_text: null,
        include: decided[name] ?? true, include_edited: name in decided,
      })),
    };
    await new PagePipeline(folder, () => {}, fileJobRepository(folder)).clean(job, "sfx", level);
    return { taken: names.filter((_, i) => job.blocks[i]!.include), job, calls: asked.mock.calls.length };
  } finally {
    asked.mockRestore();
    if (made) await Bun.file(model).delete();
  }
}

describe("a level", () => {
  test("takes more of what costs more", async () => {
    expect((await clean("off")).taken).toEqual([]);
    expect((await clean("mild")).taken).toEqual(["plain"]);
    expect((await clean("moderate")).taken).toEqual(["plain", "overTone"]);
    expect((await clean("aggressive")).taken).toEqual(names);
  });

  test("leaves what somebody decided, and says who decided the rest", async () => {
    const mild = await clean("mild", { plain: false, huge: true });
    expect(mild.taken).toEqual(["huge"]);
    expect(mild.job.blocks.map((b) => b.include_edited)).toEqual([true, false, true, false, false]);
    expect((await clean("off", { line: true })).taken).toEqual(["line"]);
  });

  test("can go up again after it went down", async () => {
    const { job } = await clean("mild");
    const again = await clean("aggressive", Object.fromEntries(names.flatMap((name, i) => (job.blocks[i]!.include_edited ? [[name, job.blocks[i]!.include]] : []))));
    expect(again.taken).toEqual(names);
  });

  test("left out takes the blocks as they are", async () => {
    expect((await clean(undefined, { plain: false })).taken).toEqual(names.slice(1));
  });

  test("with nothing to take is a copy of the text pass, and asks the inpainter nothing", async () => {
    expect((await clean("off")).calls).toBe(0);
    const [before, after] = await Promise.all(["clean-text.png", "clean-sfx.png"].map((file) => Bun.file(join(folder, file)).bytes()));
    expect(Buffer.from(after!).equals(Buffer.from(before!))).toBe(true);
  });
});

test("every level takes what the one below it takes", () => {
  for (const redrawn of [false, true]) {
    for (const joined of [0, 0.4, 0.6, 1]) {
      for (const side of [30, 170, 200]) {
        const taken = SFX_LEVELS.map((level) => levelTakes(level, { x: 0, y: 0, w: side, h: side }, 600, { redrawn, joined }));
        expect([...taken].sort((a, b) => Number(a) - Number(b))).toEqual(taken);
      }
    }
  }
});

test("a client from before the levels says yes or no", () => {
  const usual = runtimeSettings.sfxLevel;
  try {
    runtimeSettings.sfxLevel = "mild";
    expect([requestedSfxLevel({ clean_sfx: true }), requestedSfxLevel({ clean_sfx: false }), requestedSfxLevel({}), requestedSfxLevel(undefined)])
      .toEqual(["mild", "off", undefined, undefined]);
    // Yes means yes, though the server leaves them alone by itself
    runtimeSettings.sfxLevel = "off";
    expect(requestedSfxLevel({ clean_sfx: true })).toBe("moderate");
    expect(requestedSfxLevel({ clean_sfx: false, sfx_level: "aggressive" })).toBe("aggressive");
  } finally {
    runtimeSettings.sfxLevel = usual;
  }
});

test("a request that names no level reaches the route naming none, not the first level there is", async () => {
  const route = new Elysia().post("/", ({ body }) => requestedSfxLevel(body) ?? "none", { body: t.Object(SfxRequest) });
  const ask = async (body: object) =>
    (await route.handle(new Request("http://localhost/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }))).text();
  expect([await ask({}), await ask({ sfx_level: "mild" }), await ask({ clean_sfx: false })]).toEqual(["none", "mild", "off"]);
});

/** A page of its own in a folder of its own, cleaned with fills done and nothing redrawn; what the inpainter was asked. */
async function cleanPage(
  width: number, height: number, draw: (x: number, y: number) => { ink?: boolean; grey?: number; painted?: boolean },
  blocks: PageJob["blocks"], kind: "text" | "sfx", level?: SfxLevel,
) {
  const dir = await mkdtemp(join(tmpdir(), "sfx-page-"));
  const page = Buffer.alloc(width * height * 3, 255);
  const mask = new Uint8Array(width * height), painted = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x, at = draw(x, y);
      if (at.ink) mask[p] = 1;
      if (at.painted) painted[p] = 1;
      if (at.ink || at.painted) page.fill(0, p * 3, p * 3 + 3);
      else if (at.grey !== undefined) page.fill(at.grey, p * 3, p * 3 + 3);
    }
  }
  const image = sharp(page, { raw: { width, height, channels: 3 } }).png();
  await image.clone().toFile(join(dir, kind === "text" ? "original.png" : "clean-text.png"));
  await Bun.write(join(dir, "mask.png"), await maskToPng(mask, width, height));
  if (painted.some(Boolean)) await Bun.write(join(dir, "mask-add.png"), await maskToPng(painted, width, height));
  const asked: Parameters<inpaint.MangaInpainter["inpaintRgb"]>[] = [];
  const stand = spyOn(inpaint.MangaInpainter.prototype, "inpaintRgb").mockImplementation(async (...args) => {
    asked.push(args);
    const [rgb, w, h, m, regions, , tuning, lettering] = args;
    const { rgb: filled, methods, redrawn } = inpaint.planClean(rgb, w, h, m, regions, tuning, lettering);
    return { rgb: filled, methods, redrawn, flat: 0, gradient: 0, lama: 0 };
  });
  const model = inpaint.inpaintModelPath();
  const made = !(await Bun.file(model).exists());
  if (made) await Bun.write(model, "not a model");
  try {
    const job: PageJob = { source: "test", width, height, blocks };
    await new PagePipeline(dir, () => {}, fileJobRepository(dir)).clean(job, kind, level);
    return { job, asked };
  } finally {
    stand.mockRestore();
    if (made) await Bun.file(model).delete();
  }
}

test("mild takes only effects the clean then fills, with the effects somebody chose beside them", async () => {
  // A plain one, and one somebody chose on the art right beside it: the clean removes both, and the art round the chosen
  // one is in what a fill of the plain one goes by
  const auto = (x: number, y: number) => x >= 125 && x < 135 && y >= 125 && y < 135;
  const chosen = (x: number, y: number) => x >= 162 && x < 166 && y >= 100 && y < 160;
  const art = (x: number, y: number) => x >= 152 && x < 202 && y >= 80 && y < 180;
  const effect = (id: number, box: Box, decided: boolean) =>
    ({ id, kind: "sfx" as const, ...box, source_text: null, translated_text: null, include: true, include_edited: decided });
  const { job } = await cleanPage(600, 600, (x, y) => (auto(x, y) || chosen(x, y) ? { ink: true } : art(x, y) ? { grey: x % 2 ? 90 : 200 } : {}),
    [effect(1, { x: 100, y: 100, w: 60, h: 60 }, false), effect(2, { x: 160, y: 95, w: 8, h: 70 }, true)], "sfx", "mild");
  const taken = job.blocks.filter((b) => b.include && !b.include_edited);
  for (const block of taken) expect(block.clean?.method).toBe("flat");
  expect(job.blocks[1]!.include).toBe(true);
});

test("what is painted over a missed letter is removed as painted: an outline is looked for round the detector's letters only", async () => {
  const letter = (x: number, y: number) => x >= 40 && x < 60 && y >= 40 && y < 60;
  const missed = (x: number, y: number) => x >= 70 && x < 80 && y >= 40 && y < 60;
  const block = { id: 1, kind: "text" as const, x: 30, y: 30, w: 60, h: 40, source_text: "字", translated_text: null, include: true };
  const { asked } = await cleanPage(120, 100, (x, y) => (letter(x, y) ? { ink: true } : missed(x, y) ? { painted: true } : {}), [block], "text");
  const [, w, , target, , , , lettering] = asked[0]!;
  const at = (mask: Uint8Array, x: number, y: number) => mask[y * w + x];
  // Both are removed; only the detector's is lettering
  expect([at(target, 45, 45), at(target, 75, 45)]).toEqual([1, 1]);
  expect([at(lettering!.strokes, 45, 45), at(lettering!.strokes, 75, 45)]).toEqual([1, 0]);
});

test("whose an effect's strokes are is asked of its own window only, with a neighbour's left out", () => {
  const [w, h] = [300, 200];
  const rgb = Buffer.alloc(w * h * 3, 255);
  const strokes = new Uint8Array(w * h);
  const owners = new Int32Array(w * h);
  // Block 1's letter stands alone; block 2's line, which it is crossed by, runs on far past both
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const mine = x >= 100 && x < 110 && y >= 90 && y < 110;
      const line = y >= 98 && y < 102 && x >= 112 && x < 140;
      if (mine || line || (y >= 98 && y < 102 && x >= 140)) rgb.fill(0, p * 3, p * 3 + 3);
      if (mine) [strokes[p], owners[p]] = [1, 1];
      if (line) [strokes[p], owners[p]] = [1, 2];
    }
  }
  const region = { x: 95, y: 85, w: 50, h: 30 };
  expect(joinedShare(rgb, w, h, strokes, region, { owners, id: 1 })).toBe(0);
  expect(joinedShare(rgb, w, h, strokes, region)).toBeGreaterThan(0);
});

test("an effect in two inks is looked at in each: standing alone it is lettering, and a line of one going on is the art", () => {
  const [w, h] = [300, 200];
  const red = [220, 30, 30], blue = [30, 30, 220];
  const region = { x: 90, y: 80, w: 70, h: 40 };
  const share = (redRunsOn: boolean) => {
    const rgb = Buffer.alloc(w * h * 3, 255);
    const strokes = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        const r = x >= 100 && x < 115 && y >= 90 && y < 110, b = x >= 130 && x < 145 && y >= 90 && y < 110;
        if (r || b) strokes[p] = 1;
        if (r || (redRunsOn && y >= 95 && y < 100 && x < 100)) rgb.set(red, p * 3);
        else if (b) rgb.set(blue, p * 3);
      }
    }
    return joinedShare(rgb, w, h, strokes, region);
  };
  expect(share(false)).toBe(0);
  expect(share(true)).toBeCloseTo(0.5, 1);
});

test("ink of a second colour counts though the first is most of it: a line of the first going on is only its share", () => {
  const [w, h] = [300, 200];
  const red = [220, 30, 30], blue = [30, 30, 220];
  /** 600 pixels of red, which runs on to the page's edge, and `blueRows` rows of 20 blue standing alone. */
  const share = (blueRows: number) => {
    const rgb = Buffer.alloc(w * h * 3, 255);
    const strokes = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        const r = x >= 100 && x < 120 && y >= 90 && y < 120, b = x >= 130 && x < 150 && y >= 90 && y < 90 + blueRows;
        if (r || b) strokes[p] = 1;
        if (r || (y >= 100 && y < 105 && x < 100)) rgb.set(red, p * 3);
        else if (b) rgb.set(blue, p * 3);
      }
    }
    return joinedShare(rgb, w, h, strokes, { x: 90, y: 80, w: 70, h: 50 });
  };
  // Blue a colour of its own…
  expect(share(20)).toBeCloseTo(0.6, 1);
  // …and too little for that, still part of what the effect is
  expect(share(5)).toBeCloseTo(600 / 700, 1);
});

test("mild plans again when it leaves one out: what that one's ink does to a fill beside it is part of the clean", async () => {
  // A plain mark, and right beside it a line of the art the detector took for an effect, which mild leaves. Removed, the
  // line was no part of what the mark's fill goes by; left, it is
  const mark = (x: number, y: number) => x >= 125 && x < 135 && y >= 125 && y < 135;
  const line = (x: number, y: number) => x >= 140 && x < 144 && y >= 100 && y < 400;
  const lineMarked = (x: number, y: number) => line(x, y) && y < 190;
  const effect = (id: number, box: Box) => ({ id, kind: "sfx" as const, ...box, source_text: null, translated_text: null, include: true, include_edited: false });
  const { job } = await cleanPage(600, 600, (x, y) => (mark(x, y) || lineMarked(x, y) ? { ink: true } : line(x, y) ? { grey: 0 } : {}),
    [effect(1, { x: 100, y: 100, w: 60, h: 60 }), effect(2, { x: 138, y: 98, w: 8, h: 94 })], "sfx", "mild");
  expect(job.blocks[1]!.include).toBe(false);
  for (const block of job.blocks.filter((b) => b.include)) expect(block.clean?.method).toBe("flat");
});

test("a pass that fails leaves no image of its own, and the one before it as it was", async () => {
  // Its image is how a page from before the levels shows its effects were cleaned: one a failed pass left would vouch
  // for a clean that never finished
  const dir = await mkdtemp(join(tmpdir(), "sfx-failed-"));
  const page = sharp(Buffer.alloc(40 * 30 * 3, 255), { raw: { width: 40, height: 30, channels: 3 } }).png();
  await page.clone().toFile(join(dir, "clean-text.png"));
  await Bun.write(join(dir, "mask.png"), await maskToPng(new Uint8Array(40 * 30), 40, 30));
  const failing = { ...fileJobRepository(dir), write: async () => { throw new Error("disk full"); } };
  const pass = () => new PagePipeline(dir, () => {}, failing).clean({ source: "test", width: 40, height: 30, blocks: [] }, "sfx", "aggressive");
  const output = join(dir, "clean-sfx.png");

  await expect(pass()).rejects.toThrow("disk full");
  expect(await Bun.file(output).exists()).toBe(false);

  await Bun.write(output, "the pass before");
  await expect(pass()).rejects.toThrow("disk full");
  expect(await Bun.file(output).text()).toBe("the pass before");
  expect((await readdir(dir)).sort()).toEqual(["clean-sfx.png", "clean-text.png", "mask.png"]);
});
