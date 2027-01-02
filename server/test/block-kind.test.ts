/**
 * Changing what a block is: the detector took a line for a sound effect, or the other way round. The block leaves one
 * clean pass for the other, is cleaned as the new kind by a person's choice (which no sound-effect level undoes), and a
 * block made text is read and translated. An undo puts back everything the change replaced.
 */
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "@/lib/sharp";
import { maskToPng } from "@/lib/mask";
import * as inpaint from "@/services/inpaint-service";
import { awaitsReading, fileJobRepository, PagePipeline, type PageJob } from "@/services/page-pipeline";
import type { SfxLevel } from "@/shared/sfx-level";
import { PageStore, type StageName } from "@/stores/page-store";
import { undoPatch } from "../client/studio/editor/block-save";
import { call, png, signedIn } from "./harness";

const W = 200, H = 300;
const STAGES: StageName[] = ["ocr", "translate", "clean_text", "clean_sfx", "render"];

interface Block {
  id: number;
  kind: "text" | "sfx";
  include: boolean;
  include_edited: boolean;
  needs_ocr: boolean;
  needs_translate: boolean;
  needs_render: boolean;
  source_text: string | null;
  translated_text: string | null;
  source_edited: boolean;
  translation_edited: boolean;
  text_rev: number;
  clean: { method: string; ink: number } | null;
  style: null;
  style_id: null;
  named_style: null;
}

let cookie = "";
beforeAll(async () => {
  ({ cookie } = await signedIn("contributor"));
});

/** A workspace page with the blocks given (drawn in the Studio), every stage after detection fresh. */
async function pageWith(blocks: Record<string, unknown>[]): Promise<string> {
  const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Kind ${crypto.randomUUID()}` }, { cookie });
  const form = new FormData();
  form.append("files", new File([await png("#ffffff", W, H)], "1.png", { type: "image/png" }));
  form.append("start_index", "0");
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
  const pageId = upload.body.pages[0]!.id;
  for (const block of blocks) expect((await call("POST", `/studio/api/pages/${pageId}/blocks`, block, { cookie })).status).toBe(200);
  for (const stage of STAGES) await PageStore.setStage(pageId, stage, "fresh");
  return pageId;
}

const blockOf = async (pageId: string, id: number): Promise<Block> =>
  (await call<Block>("GET", `/studio/api/pages/${pageId}/blocks/${id}`, undefined, { cookie })).body;

const staleStages = async (pageId: string): Promise<string[]> =>
  (await PageStore.listStages(pageId)).filter((s) => s.status === "stale").map((s) => s.stage).sort();

const patch = (pageId: string, id: number, body: object) =>
  call<{ error?: string }>("PATCH", `/studio/api/pages/${pageId}/blocks/${id}`, body, { cookie });

describe("a sound effect made text", () => {
  test("is cleaned by the text pass, by a person's choice, and read and translated", async () => {
    // Left out by a level, as the detector's sound effects often are
    const pageId = await pageWith([{ kind: "sfx", x: 20, y: 20, w: 80, h: 60, include: false, include_edited: false }]);
    // Its last clean, as the SFX pass left it
    const cleaned = (await PageStore.readJob(pageId))!;
    cleaned.blocks[0]!.clean = { method: "flat", ink: 0.4 };
    PageStore.writeJob(pageId, cleaned);
    const before = await blockOf(pageId, 1);
    expect(before.include_edited).toBe(false);
    expect(before.clean).not.toBeNull();

    const res = await patch(pageId, 1, { kind: "text" });
    expect(res.status).toBe(200);
    const after = await blockOf(pageId, 1);
    expect(after).toMatchObject({ kind: "text", include: true, include_edited: true, needs_ocr: true, needs_render: true, needs_translate: false });
    expect(after.text_rev).toBeGreaterThan(before.text_rev);
    // What the SFX pass made of it no longer says anything about it
    expect(after.clean).toBeNull();
    // It leaves the SFX pass and joins the text pass, which the SFX pass is built on; and it has to be read
    expect(await staleStages(pageId)).toEqual([...STAGES].sort());
    const job = await PageStore.readJob(pageId);
    expect(awaitsReading(job!.blocks[0]!)).toBe(true);
  });

  test("with a text of its own waits for a translation of it, and a text a person wrote isn't read over", async () => {
    const pageId = await pageWith([{ kind: "sfx", x: 20, y: 20, w: 80, h: 60, source_text: "ドン" }]);
    expect((await patch(pageId, 1, { kind: "text" })).status).toBe(200);
    expect(await blockOf(pageId, 1)).toMatchObject({ kind: "text", needs_translate: true, needs_ocr: false, source_text: "ドン" });
  });
});

describe("a text block made a sound effect", () => {
  test("leaves the text pass, keeps its texts, and isn't read or translated again", async () => {
    const pageId = await pageWith([{ kind: "text", x: 20, y: 20, w: 80, h: 60, source_text: "バン", translated_text: "Bang" }]);
    const res = await patch(pageId, 1, { kind: "sfx" });
    expect(res.status).toBe(200);
    expect(await blockOf(pageId, 1)).toMatchObject({ kind: "sfx", include: true, include_edited: true, source_text: "バン", translated_text: "Bang" });
    // Reading and translation lose nothing by a line less
    expect(await staleStages(pageId)).toEqual(["clean_sfx", "clean_text", "render"]);
  });

  test("is left cleaned by a level that cleans no sound effects, as one drawn by hand is", async () => {
    const pageId = await pageWith([
      { kind: "text", x: 20, y: 20, w: 60, h: 60 },
      { kind: "sfx", x: 110, y: 20, w: 60, h: 60 },
    ]);
    // Both as the detector made them: cleaned, and nobody's choice
    for (const id of [1, 2]) expect((await patch(pageId, id, { include: true, include_edited: false })).status).toBe(200);
    expect((await patch(pageId, 1, { kind: "sfx" })).status).toBe(200);

    const job = (await PageStore.readJob(pageId))!;
    const { taken } = await cleanSfx(job, "off");
    // The level took out the detector's effect, so it did run, and left the one made by hand
    expect(taken).toEqual([1]);
  });
});

test("a kind changed and undone is the block it was, either way round", async () => {
  const pageId = await pageWith([{ kind: "text", x: 20, y: 20, w: 80, h: 60 }]);
  // Read by the machine, and cleaned by nobody's choice, as detection leaves a line
  const job = (await PageStore.readJob(pageId))!;
  Object.assign(job.blocks[0]!, { source_text: "ねえ", source_edited: false, needs_ocr: false, include_edited: false });
  PageStore.writeJob(pageId, job);

  const fields = ["kind", "include", "include_edited", "needs_ocr", "needs_translate", "source_text", "translated_text", "source_edited", "translation_edited"] as const;
  // A text block made a sound effect, then that sound effect made text
  for (let round = 0; round < 2; round++) {
    const stored = await blockOf(pageId, 1);
    const change = { kind: stored.kind === "text" ? "sfx" as const : "text" as const };
    expect((await patch(pageId, 1, change)).status).toBe(200);
    expect((await blockOf(pageId, 1)).kind).toBe(change.kind);
    expect((await patch(pageId, 1, undoPatch(stored, change))).status).toBe(200);
    const back = await blockOf(pageId, 1);
    for (const field of fields) expect([field, back[field]]).toEqual([field, stored[field]]);
    // …and made again, for the next round to start from
    expect((await patch(pageId, 1, change)).status).toBe(200);
  }
});

test("a sound effect with a text and no translation, made text and undone, doesn't go on waiting for one", async () => {
  // Read, not translated, and not waiting: translation passes sound effects by
  const pageId = await pageWith([{ kind: "sfx", x: 20, y: 20, w: 80, h: 60, source_text: "ドン" }]);
  const job = (await PageStore.readJob(pageId))!;
  Object.assign(job.blocks[0]!, { needs_translate: false });
  PageStore.writeJob(pageId, job);
  const stored = await blockOf(pageId, 1);
  expect(stored).toMatchObject({ kind: "sfx", source_text: "ドン", translated_text: null, needs_translate: false });

  const change = { kind: "text" as const };
  expect((await patch(pageId, 1, change)).status).toBe(200);
  // As text it has something to translate
  expect((await blockOf(pageId, 1)).needs_translate).toBe(true);
  expect((await patch(pageId, 1, undoPatch(stored, change))).status).toBe(200);
  expect(await blockOf(pageId, 1)).toMatchObject({ kind: "sfx", needs_translate: false });
});

test("whether a block waits for a translation is sent only with its kind", async () => {
  const pageId = await pageWith([{ kind: "sfx", x: 20, y: 20, w: 80, h: 60 }]);
  expect((await patch(pageId, 1, { include: true, needs_translate: false })).status).toBe(422);
});

test("an edit that says nothing of the kind leaves it as it is", async () => {
  const pageId = await pageWith([{ kind: "sfx", x: 20, y: 20, w: 80, h: 60 }]);
  expect((await patch(pageId, 1, { translated_text: "BOOM" })).status).toBe(200);
  expect(await blockOf(pageId, 1)).toMatchObject({ kind: "sfx", translated_text: "BOOM" });
});

describe("a kind change is refused", () => {
  test("on a locked page", async () => {
    const pageId = await pageWith([{ kind: "sfx", x: 20, y: 20, w: 80, h: 60 }]);
    expect((await call("POST", `/studio/api/pages/${pageId}/lock`, { locked: true }, { cookie })).status).toBe(200);
    const res = await patch(pageId, 1, { kind: "text" });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("locked");
  });

  test("for a kind there isn't, or with a text or style, which would be planned for the old kind", async () => {
    const pageId = await pageWith([{ kind: "sfx", x: 20, y: 20, w: 80, h: 60 }]);
    expect((await patch(pageId, 1, { kind: "title" })).status).toBe(422);
    expect((await patch(pageId, 1, { kind: "text", translated_text: "Boom" })).status).toBe(422);
    expect((await patch(pageId, 1, { kind: "text", style: null })).status).toBe(422);
    expect((await blockOf(pageId, 1)).kind).toBe("sfx");
  });
});

/**
 * Runs the SFX pass at `level` on `job` in a folder of its own (a white page, each block's box outlined in the mask),
 * with LaMa stood in for; says which blocks it cleaned.
 */
async function cleanSfx(job: PageJob, level: SfxLevel): Promise<{ taken: number[] }> {
  const folder = await mkdtemp(join(tmpdir(), "block-kind-"));
  const mask = new Uint8Array(W * H);
  for (const b of job.blocks) {
    for (let y = b.y + 10; y < b.y + b.h - 10; y++) for (let x = b.x + 10; x < b.x + b.w - 10; x++) mask[y * W + x] = 1;
  }
  await sharp(Buffer.alloc(W * H * 3, 255), { raw: { width: W, height: H, channels: 3 } }).png().toFile(join(folder, "clean-text.png"));
  await Bun.write(join(folder, "mask.png"), await maskToPng(mask, W, H));
  const stood = spyOn(inpaint.MangaInpainter.prototype, "inpaintRgb").mockImplementation(async (rgb, width, height, m, regions, _signal, tuning, lettering) => {
    const { rgb: filled, methods, redrawn } = inpaint.planClean(rgb, width, height, m, regions, tuning, lettering);
    return { rgb: filled, methods, redrawn, flat: 0, gradient: 0, lama: 0 };
  });
  const model = inpaint.inpaintModelPath();
  const made = !(await Bun.file(model).exists());
  if (made) await Bun.write(model, "not a model");
  try {
    await new PagePipeline(folder, () => {}, fileJobRepository(folder)).clean(job, "sfx", level);
    return { taken: job.blocks.filter((b) => b.kind === "sfx" && b.include).map((b) => b.id) };
  } finally {
    stood.mockRestore();
    if (made) await Bun.file(model).delete();
  }
}
