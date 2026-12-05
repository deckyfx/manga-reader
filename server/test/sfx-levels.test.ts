/**
 * Which sound effects each level cleans, on a page that has one of every kind: on plain white, over screentone, a huge
 * one, and two things the detector takes for lettering that are part of the drawing. LaMa is stood in for.
 */
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "@/lib/sharp";
import { maskToPng } from "@/lib/mask";
import { Elysia, t } from "elysia";
import { requestedSfxLevel, SfxRequest } from "@/lib/sfx-request";
import * as inpaint from "@/services/inpaint-service";
import { fileJobRepository, PagePipeline, type PageJob } from "@/services/page-pipeline";
import { levelTakes } from "@/services/sfx-choice";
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
    return { rgb: filled, methods, redrawn, flat: 0, lama: 0 };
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
