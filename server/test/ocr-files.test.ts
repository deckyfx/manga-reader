/**
 * Removing an OCR reader's downloaded files from Settings → Models: who may, which readers can't be removed and why, and
 * that only the reader's own folder goes. The readers' files here are stand-ins (names with a few bytes): readying a
 * reader checks its files are there and loads nothing, and nothing here reads a crop.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { inferenceHandlers } from "@/queue/inference-queue";
import { holdSetting } from "@/runtime-config";
import { ruleFor } from "@/plugins/auth/guard";
import { inTurn } from "@/services/model-parts";
import { loadOcrEngine, ocrEngineHandling } from "@/services/ocr-engine";
import { OCR_ENGINES, type OcrEngineName } from "@/shared/model-pins";
import { call, signedIn } from "./harness";

const folder = (engine: OcrEngineName): string => join(env.DATA_DIR, "models", OCR_ENGINES[engine].folder);

/** Puts stand-ins for a reader's files in its own folder, each `size` bytes, with a record-like extra file; their total. */
function standIn(engine: OcrEngineName, size = 10): number {
  mkdirSync(folder(engine), { recursive: true });
  for (const file of OCR_ENGINES[engine].files) writeFileSync(join(folder(engine), basename(file)), "x".repeat(size));
  writeFileSync(join(folder(engine), ".models.json"), "{}\n");
  return OCR_ENGINES[engine].files.length * size + 3;
}

interface EngineRow {
  id: string;
  downloaded: boolean;
  bytes_on_disk: number;
  removal_blocked: string | null;
}

const was = { handler: inferenceHandlers.ocr, ready: bootState.ocrReady };

beforeEach(() => {
  for (const engine of Object.keys(OCR_ENGINES) as OcrEngineName[]) rmSync(folder(engine), { recursive: true, force: true });
});
afterEach(() => {
  holdSetting("OCR_ENGINE", undefined);
});
afterAll(() => {
  inferenceHandlers.ocr = was.handler;
  bootState.ocrReady = was.ready;
  for (const engine of Object.keys(OCR_ENGINES) as OcrEngineName[]) rmSync(folder(engine), { recursive: true, force: true });
});

const remove = (engine: string, as: { cookie?: string; key?: string }) => call<{ error?: string; ocr_engines?: EngineRow[] }>("DELETE", `/api/settings/models/ocr/${engine}`, undefined, as);

describe("removing a reader's files", () => {
  test("is an admin's, in a browser: the guard's table says so", () => {
    expect(ruleFor("/api/settings/models/ocr/hayai", "DELETE")).toEqual({ needs: "admin", sessionOnly: true });
    expect(ruleFor("/api/settings/models/ocr/hayai/", "DELETE")).toEqual({ needs: "admin", sessionOnly: true });
  });

  test("is refused to a contributor and to an admin's API key, and the files stay", async () => {
    standIn("baberu");
    holdSetting("OCR_ENGINE", "charspot");
    const { cookie: contributor } = await signedIn("contributor");
    expect((await remove("baberu", { cookie: contributor })).status).toBe(403);
    const admin = await signedIn("admin");
    const { body: key } = await call<{ key: string }>("POST", "/auth/api/keys", { name: "a tool" }, { cookie: admin.cookie });
    expect((await remove("baberu", { key: key.key })).status).toBe(403);
    expect(readdirSync(folder("baberu")).length).toBeGreaterThan(0);
  });

  test("names only a reader there is", async () => {
    const { cookie } = await signedIn("admin");
    const refused = await remove("tesseract", { cookie });
    expect(refused.status).toBe(404);
    expect(refused.body.error).toContain("tesseract");
    // Nothing that looks like a path gets anywhere near the disk
    expect((await remove("..%2F..%2Fdb", { cookie })).status).toBe(404);
  });

  test("is refused for the reader chosen in Settings", async () => {
    standIn("baberu");
    holdSetting("OCR_ENGINE", "baberu");
    const { cookie } = await signedIn("admin");
    const refused = await remove("baberu", { cookie });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("Baberu is the reader chosen in Settings: choose another one first.");
    expect(existsSync(join(folder("baberu"), "vision_int4.onnx"))).toBe(true);
  });

  test("is refused for a reader whose folder holds the chosen reader's files (OCR_MODELS_DIR inside it), not for a folder beside it", async () => {
    standIn("hayai");
    standIn("baberu");
    holdSetting("OCR_ENGINE", "charspot");
    const before = Bun.env.OCR_MODELS_DIR;
    Bun.env.OCR_MODELS_DIR = join(folder("hayai"), "charspot");
    try {
      // CharSpot's files there, and CharSpot the reader answering, whatever an earlier test left answering
      mkdirSync(env.OCR_MODELS_DIR, { recursive: true });
      for (const file of OCR_ENGINES.charspot.files) writeFileSync(join(env.OCR_MODELS_DIR, basename(file)), "x");
      await loadOcrEngine();
      expect(ocrEngineHandling()).toBe("charspot");
      const { cookie } = await signedIn("admin");
      const refused = await remove("hayai", { cookie });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe("The chosen reader's files are in Hayai's folder (OCR_MODELS_DIR).");
      expect(existsSync(folder("hayai"))).toBe(true);
      // A folder merely named like the start of another isn't inside it
      expect((await remove("baberu", { cookie })).status).toBe(200);
    } finally {
      if (before === undefined) delete Bun.env.OCR_MODELS_DIR;
      else Bun.env.OCR_MODELS_DIR = before;
    }
  });

  test("is refused while a reader is being downloaded or made ready", async () => {
    standIn("manga-ocr");
    holdSetting("OCR_ENGINE", "charspot");
    const { cookie } = await signedIn("admin");
    let finish: () => void = () => {};
    const change = inTurn("ocr", () => new Promise<void>((resolve) => (finish = resolve)));
    try {
      const refused = await remove("manga-ocr", { cookie });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toContain("downloaded or made ready");
      const listed = await call<{ ocr_engines: EngineRow[] }>("GET", "/api/settings", undefined, { cookie });
      expect(listed.body.ocr_engines.find((row) => row.id === "manga-ocr")?.removal_blocked).toContain("downloaded or made ready");
    } finally {
      finish();
      await change;
    }
    expect(existsSync(folder("manga-ocr"))).toBe(true);
  });

  test("is refused for a reader that still reads until the one chosen takes over", async () => {
    standIn("hayai");
    holdSetting("OCR_ENGINE", "hayai");
    await loadOcrEngine(folder("hayai"));
    expect(ocrEngineHandling()).toBe("hayai");
    // CharSpot chosen, and still on its way: Hayai goes on answering
    holdSetting("OCR_ENGINE", "charspot");
    const { cookie } = await signedIn("admin");
    const refused = await remove("hayai", { cookie });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("still reads");
    expect(existsSync(join(folder("hayai"), "tokenizer.json"))).toBe(true);
  });

  test("lets a replaced reader go and removes its folder alone; the list then says it isn't here", async () => {
    const baberuBytes = standIn("baberu", 25);
    const hayaiBytes = standIn("hayai", 7);
    standIn("charspot");
    // Baberu read once; Hayai took over (its holder remains, unloaded, until removal forgets it)
    holdSetting("OCR_ENGINE", "baberu");
    await loadOcrEngine(folder("baberu"));
    holdSetting("OCR_ENGINE", "hayai");
    await loadOcrEngine(folder("hayai"));
    const { cookie } = await signedIn("admin");

    const before = await call<{ ocr_engines: EngineRow[] }>("GET", "/api/settings", undefined, { cookie });
    const row = (id: string, rows: EngineRow[]) => rows.find((engine) => engine.id === id)!;
    expect(row("baberu", before.body.ocr_engines)).toMatchObject({ downloaded: true, bytes_on_disk: baberuBytes, removal_blocked: null });
    expect(row("hayai", before.body.ocr_engines)).toMatchObject({ downloaded: true, bytes_on_disk: hayaiBytes });
    expect(row("hayai", before.body.ocr_engines).removal_blocked).toContain("is the reader chosen");
    expect(row("manga-ocr", before.body.ocr_engines)).toMatchObject({ downloaded: false, bytes_on_disk: 0 });

    const removed = await remove("baberu", { cookie });
    expect(removed.status).toBe(200);
    expect(existsSync(folder("baberu"))).toBe(false);
    // Its neighbours are untouched, the models folder with them
    expect(readdirSync(folder("hayai")).sort()).toEqual([".models.json", ...OCR_ENGINES.hayai.files.map((file) => basename(file))].sort());
    expect(existsSync(join(folder("charspot"), "model_fast.onnx"))).toBe(true);
    expect(row("baberu", removed.body.ocr_engines!)).toMatchObject({ downloaded: false, bytes_on_disk: 0 });
    // Still Hayai reading
    expect(ocrEngineHandling()).toBe("hayai");

    // Nothing left to remove is no error
    expect((await remove("baberu", { cookie })).status).toBe(200);
  });
});
