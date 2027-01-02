/**
 * A model is loaded on first use and may be loaded again after every idle spell, so a load that fails halfway must give
 * back what it had made by then: nothing else holds it (lib/onnx-options.ts). onnxruntime is stood in for here.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as ort from "onnxruntime-node";
import { createSessions, releasedOnFailure } from "@/lib/onnx-options";
import { CharspotOcr } from "@/services/charspot-ocr-service";
import { HayaiOcr } from "@/services/hayai-ocr-service";
import { MangaInpainter } from "@/services/inpaint-service";

/** Sessions that say whether they were released; files whose name says "broken" can't be made into one. */
function standIn() {
  const released: string[] = [];
  const create = spyOn(ort.InferenceSession, "create").mockImplementation((async (path: string) => {
    await Bun.sleep(path.includes("slow") ? 20 : 0);
    if (path.includes("broken")) throw new Error(`can't load ${path}`);
    return { release: async () => void released.push(path), run: async () => ({}) } as unknown as ort.InferenceSession;
  }) as unknown as typeof ort.InferenceSession.create);
  return { released, create };
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

describe("making several sessions", () => {
  test("all of them, when all can be made", async () => {
    const { released, create } = standIn();
    restore = () => create.mockRestore();
    expect(await createSessions(["a.onnx", "b.onnx"])).toHaveLength(2);
    expect(released).toEqual([]);
  });

  test("none, when one can't: those made are released, the slow ones once they are made", async () => {
    const { released, create } = standIn();
    restore = () => create.mockRestore();
    await expect(createSessions(["a.onnx", "broken.onnx", "slow.onnx"])).rejects.toThrow("can't load broken.onnx");
    expect(released.sort()).toEqual(["a.onnx", "slow.onnx"]);
  });
});

describe("what is built from sessions", () => {
  test("owns them when it is built, and they are released when it can't be", async () => {
    const released: number[] = [];
    const owned = [1, 2].map((n) => ({ release: async () => void released.push(n) }));
    expect(await releasedOnFailure(owned, () => "reader")).toBe("reader");
    expect(released).toEqual([]);
    await expect(releasedOnFailure(owned, () => Promise.reject(new Error("bad vocabulary")))).rejects.toThrow("bad vocabulary");
    expect(released).toEqual([1, 2]);
  });

  test("a Hayai reader whose tokenizer won't parse gives back both its sessions", async () => {
    const { released, create } = standIn();
    const dir = mkdtempSync(join(tmpdir(), "hayai-half-"));
    restore = () => {
      create.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    };
    for (const file of ["hayai_prefill_int4.onnx", "hayai_decode_int8.onnx", "pos_embedding.npy", "tokenizer.json"]) writeFileSync(join(dir, file), "x");
    await expect(HayaiOcr.load(dir)).rejects.toThrow();
    expect(released.map((path) => basename(path)).sort()).toEqual(["hayai_decode_int8.onnx", "hayai_prefill_int4.onnx"]);
  });

  test("a CharSpot reader whose config won't parse gives back its session", async () => {
    const { released, create } = standIn();
    const dir = mkdtempSync(join(tmpdir(), "charspot-half-"));
    restore = () => {
      create.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    };
    for (const file of ["model_fast.onnx", "config.json", "vocab.json"]) writeFileSync(join(dir, file), "x");
    await expect(CharspotOcr.load(dir)).rejects.toThrow();
    expect(released.map((path) => basename(path))).toEqual(["model_fast.onnx"]);
  });
});

describe("a clean given up on before LaMa is needed", () => {
  test("doesn't load LaMa for it", async () => {
    let asked = 0;
    const inpainter = MangaInpainter.using({ use: async (task) => (asked++, task({ run: async () => ({}) } as unknown as ort.InferenceSession)) });
    // Noise: no plain background or smooth shading to fill, so the block is LaMa's
    const [width, height] = [64, 64];
    const rgb = Buffer.from(Array.from({ length: width * height * 3 }, (_, i) => (i * 7919) % 256));
    const mask = new Uint8Array(width * height);
    for (let y = 20; y < 40; y++) for (let x = 20; x < 40; x++) mask[y * width + x] = 1;
    const given = new AbortController();
    given.abort();
    await expect(inpainter.inpaintRgb(rgb, width, height, mask, [{ x: 20, y: 20, w: 20, h: 20 }], given.signal)).rejects.toThrow(/aborted/);
    expect(asked).toBe(0);
  });
});
