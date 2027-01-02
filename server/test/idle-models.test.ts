/**
 * Models load on first use now, not at boot (services/model-memory.ts). What a client is told must not change with
 * that: a model whose file is there counts as ready while it isn't in memory, or the extension, the desktop app and
 * the Studio would take an idle server for a broken one. A model that fails to load is not ready, and the work that
 * found out says why.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as ort from "onnxruntime-node";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootState } from "@/boot-state";
import { routeHealth } from "@/plugins/route-health";
import { inferenceHandlers } from "@/queue/inference-queue";
import { modelLoaded } from "@/services/model-memory";
import { loadTextSegModel } from "@/services/text-seg-service";
import { detectBubbles, loadBubbleModel } from "@/services/bubble-service";
import { loadTranslateModel } from "@/services/translate-service";
import { serveOcr } from "@/services/ocr-engine";
import { ocrNotReady } from "@/services/page-engines";
import { call, signedIn } from "./harness";
import { heldSetting, holdSetting } from "@/runtime-config";

const dir = mkdtempSync(join(tmpdir(), "idle-models-"));
const saved = { textSeg: Bun.env.TEXT_SEG_MODELS_DIR, bubble: Bun.env.BUBBLE_MODELS_DIR };
const flags = { ...bootState };

beforeEach(() => {
  Bun.env.TEXT_SEG_MODELS_DIR = dir;
  Bun.env.BUBBLE_MODELS_DIR = dir;
  bootState.textSegEnabled = true;
  bootState.bubbleEnabled = true;
  bootState.textSegReady = false;
  bootState.bubbleReady = false;
});
afterEach(() => rmSync(join(dir, "comictextdetector.pt.onnx"), { force: true }));
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    const key = name === "textSeg" ? "TEXT_SEG_MODELS_DIR" : "BUBBLE_MODELS_DIR";
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  }
  Object.assign(bootState, flags);
  bootState.loadFailures.clear();
  rmSync(dir, { recursive: true, force: true });
});

async function health(): Promise<Record<string, unknown>> {
  return (await routeHealth.handle(new Request("http://localhost/health"))).json();
}

describe("a model on disk but not in memory", () => {
  test("counts as ready, and nothing was loaded to say so", async () => {
    // Not a model at all: had boot tried to load it, it would have failed
    writeFileSync(join(dir, "comictextdetector.pt.onnx"), "not a model");
    await loadTextSegModel();
    expect(modelLoaded("text_seg")).toBe(false);
    expect((await health()).text_seg).toBe(true);
  });

  test("a missing file is said at boot, and isn't ready", async () => {
    await expect(loadTextSegModel()).rejects.toThrow(/not found/);
    expect((await health()).text_seg).toBe(false);
  });
});

describe("a model that fails to load on first use", () => {
  test("fails the work with the reason, and stops counting as ready", async () => {
    writeFileSync(join(dir, "comictextdetector.pt.onnx"), "not a model");
    await loadTextSegModel();
    expect((await health()).text_seg).toBe(true);
    const asked = inferenceHandlers["text-seg"]({ imageBuffer: Buffer.alloc(0) }, new AbortController().signal);
    // onnxruntime's own words for a file that isn't a model, not a generic "not loaded"
    await expect(asked).rejects.toThrow(/protobuf|parsing|load model/i);
    expect(modelLoaded("text_seg")).toBe(false);
    expect((await health()).text_seg).toBe(false);
  });

  test("the bubble detector, which is optional, is done without and tried again on the next page", async () => {
    writeFileSync(join(dir, "detector-v4-s_int8.onnx"), "not a model");
    await loadBubbleModel();
    expect((await health()).bubble).toBe(true);
    expect(await detectBubbles(Buffer.alloc(0))).toBeNull();
    expect((await health()).bubble).toBe(false);
    expect(await detectBubbles(Buffer.alloc(0))).toBeNull();
    rmSync(join(dir, "detector-v4-s_int8.onnx"));
  });

  test("two pages asking at once are each done without it, though the second's load starts before the first hears", async () => {
    writeFileSync(join(dir, "detector-v4-s_int8.onnx"), "not a model");
    await loadBubbleModel();
    // Taking turns, the second call's load can be under way when the first learns its own failed: each is judged by
    // what happened to it, not by what the detector is doing by then
    const both = await Promise.all([detectBubbles(Buffer.alloc(0)), detectBubbles(Buffer.alloc(0)), detectBubbles(Buffer.alloc(0))]);
    expect(both).toEqual([null, null, null]);
    rmSync(join(dir, "detector-v4-s_int8.onnx"));
  });
});

describe("the built-in translator", () => {
  // Files that aren't a model: loading them would fail, and say so in the readiness
  const translateDir = mkdtempSync(join(tmpdir(), "idle-translate-"));
  const was = { dir: Bun.env.TRANSLATE_MODELS_DIR, sugoi: heldSetting("SUGOI_URL") };
  const sugoi = Bun.serve({ port: 0, fetch: () => Response.json("translated by Sugoi") });
  afterAll(() => {
    sugoi.stop(true);
    if (was.dir === undefined) delete Bun.env.TRANSLATE_MODELS_DIR;
    else Bun.env.TRANSLATE_MODELS_DIR = was.dir;
    if (was.sugoi === undefined) holdSetting("SUGOI_URL", undefined);
    else holdSetting("SUGOI_URL", was.sugoi);
    rmSync(translateDir, { recursive: true, force: true });
  });

  test("isn't loaded while another engine translates, and is still ready for when it is chosen", async () => {
    for (const file of ["encoder_model.onnx", "decoder_model.onnx", "tokenizer.json"]) writeFileSync(join(translateDir, file), "not a model");
    Bun.env.TRANSLATE_MODELS_DIR = translateDir;
    holdSetting("SUGOI_URL", sugoi.url.href);
    bootState.translateReady = false;
    // Every session onnxruntime is asked to make from these files: none until the built-in model is chosen
    const create = spyOn(ort.InferenceSession, "create");
    const made = (): number => create.mock.calls.filter(([path]) => String(path).startsWith(translateDir)).length;
    try {
      await loadTranslateModel();
      expect((await health()).translate).toBe(true);

      const out = await inferenceHandlers.translate({ texts: ["お前"], engine: "sugoi" }, new AbortController().signal);
      expect(out).toMatchObject({ translations: ["translated by Sugoi"], engine: "sugoi" });
      expect(made()).toBe(0);
      expect(modelLoaded("translate")).toBe(false);
      expect((await health()).translate).toBe(true);

      // Chosen, it is loaded — and these files fail to, which the request is told
      await expect(inferenceHandlers.translate({ texts: ["お前"], engine: "local" }, new AbortController().signal)).rejects.toThrow(/protobuf|parsing|load model/i);
      expect(made()).toBeGreaterThan(0);
      expect((await health()).translate).toBe(false);
      // Settings reports it not ready, but there to choose: choosing it is how an admin has the load tried again
      const { cookie } = await signedIn("admin");
      const settings = await call<{ translate: { ready: boolean; present?: boolean } }>("GET", "/api/settings", undefined, { cookie });
      expect(settings.body.translate).toMatchObject({ ready: false, present: true });
    } finally {
      create.mockRestore();
    }
  });
});

describe("a reader that failed to load", () => {
  test("is reported not ready, yet still sent work, and the next crop that loads it makes it ready again", async () => {
    let broken = true;
    serveOcr("Flaky reader", async () => {
      if (broken) throw new Error("out of memory while loading");
      return { recognize: async () => "読めた" };
    });
    const read = () => inferenceHandlers.ocr({ imageBuffer: Buffer.from("crop") }, new AbortController().signal);
    await expect(read()).rejects.toThrow("out of memory while loading");
    expect((await health()).ocr).toBe(false);
    // What /ocr and the page pipeline check before sending a crop: the files are there, so the crop goes
    expect(ocrNotReady()).toBeNull();

    broken = false;
    expect(await read()).toMatchObject({ text: "読めた" });
    expect((await health()).ocr).toBe(true);
  });
});
