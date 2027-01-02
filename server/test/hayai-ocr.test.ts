/**
 * Hayai's surroundings, against the answers of the author's own Python for the same input: how large a crop is shown,
 * where each patch is, what the two graphs are handed, and how the tokens become text. The weights aren't needed for
 * any of it — the graphs here are made up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ort from "onnxruntime-node";
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { ByteLevelDecoder } from "@/lib/byte-level";
import sharp from "@/lib/sharp";
import { inferenceHandlers } from "@/queue/inference-queue";
import { gridPositions, HayaiOcr, parsePositions, patchGrid, patchTier, type PositionTable } from "@/services/hayai-ocr-service";
import { configuredModels } from "@/services/model-record";
import { loadOcrEngine } from "@/services/ocr-engine";
import { holdSetting, runtime } from "@/runtime-config";
import { readValue, writeValue } from "./settings-values";

describe("how large a crop is shown to the model", () => {
  test("is what the author's code chooses", () => {
    // height, width → patches allowed, rows, columns; from _select_best_max_patches and _naflex_target_size
    const reference = [
      [12, 9, 128, 9, 7], [40, 40, 128, 10, 10], [60, 20, 128, 15, 5], [235, 114, 256, 23, 11], [300, 84, 256, 29, 8],
      [120, 80, 128, 14, 9], [350, 164, 384, 28, 13], [103, 442, 384, 9, 39], [60, 200, 256, 9, 28], [40, 120, 128, 6, 18],
      [600, 500, 384, 21, 18], [900, 100, 384, 54, 6], [1200, 60, 384, 80, 4], [160, 60, 128, 18, 7], [200, 70, 192, 23, 8],
      [260, 90, 256, 26, 9], [150, 150, 384, 19, 19], [100, 230, 256, 10, 23], [180, 90, 192, 19, 10], [800, 400, 384, 27, 14],
    ];
    const ours = reference.map(([height, width]) => {
      const tier = patchTier(height, width);
      const { rows, cols } = patchGrid(height, width, tier);
      return [height, width, tier, rows, cols];
    });
    expect(ours).toEqual(reference);
  });
});

/** The table the reference numbers below were made with: 3×3 places, two values each. */
const positions: PositionTable = {
  side: 3,
  depth: 2,
  values: Float32Array.from({ length: 18 }, (_, i) => ((Math.floor(i / 2) * 7 + 3 * (i % 2)) % 11) / 10),
};

describe("where each patch is", () => {
  test("is resampled as the author's _pos_embed does, smaller one way and larger the other", () => {
    const target = new Float32Array(2 * 5 * 2);
    gridPositions(positions, { rows: 2, cols: 5 }, target);
    const reference = [
      0.375, 0.2625, 0.49, 0.5425, 0.6625, 0.9625, 0.4225, 0.7225, 0.2625, 0.5625,
      0.9375, 0.1375, 0.7775, 0.4175, 0.5375, 0.8375, 0.2975, 0.5975, 0.1375, 0.4375,
    ];
    reference.forEach((value, i) => expect(target[i]).toBeCloseTo(value, 5));
  });

  test("comes from a NumPy file", () => {
    const header = "{'descr': '<f4', 'fortran_order': False, 'shape': (4, 2), }".padEnd(117) + "\n";
    const file = (text: string): ArrayBuffer => {
      const bytes = new Uint8Array(10 + text.length + 32);
      bytes.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0, text.length, 0]);
      bytes.set(new TextEncoder().encode(text), 10);
      bytes.set(new Uint8Array(Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8]).buffer), 10 + text.length);
      return bytes.buffer;
    };
    expect(parsePositions(file(header))).toEqual({ side: 2, depth: 2, values: Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8]) });
    // Anything else would be read as numbers all the same, and the model would read nonsense
    expect(() => parsePositions(file(header.replace("<f4", "<f2")))).toThrow(/Unexpected .npy/);
    expect(() => parsePositions(file(header.replace("False", "True ")))).toThrow(/Unexpected .npy/);
  });
});

/** 鎧 is three bytes (E9 8E A7), split over two tokens here as a real vocabulary may split it. */
const tokenizer = new ByteLevelDecoder({
  model: { type: "BPE", vocab: { "[PAD]": 0, "éİ": 4, "§": 5, "Ġa": 6, "!!": 7, "é": 8 } },
  decoder: { type: "ByteLevel" },
  added_tokens: [{ id: 0, content: "[PAD]", special: true }, { id: 9, content: "<b>", special: false }, { id: 16002, content: "<eos>", special: true }],
});

describe("tokens to text", () => {
  test("joins bytes, not characters", () => {
    expect(tokenizer.decode([4, 5, 7])).toBe("鎧!!");
    expect(tokenizer.decode([6, 9])).toBe(" a<b>");
  });

  test("a special token says nothing, and half a character is marked as one", () => {
    expect(tokenizer.decode([0, 7, 16002])).toBe("!!");
    expect(tokenizer.decode([8])).toBe("�");
  });

  test("another kind of tokenizer is refused rather than misread", () => {
    expect(() => new ByteLevelDecoder({ model: { type: "Unigram", vocab: {} }, decoder: { type: "Metaspace" } })).toThrow(/byte-level/);
  });
});

describe("running the two graphs", () => {
  /** A model that says `script` token by token, and then goes on with its last word. */
  function model(script: number[]): { ocr: HayaiOcr; given: Record<string, ort.Tensor>[] } {
    const given: Record<string, ort.Tensor>[] = [];
    const logits = (token: number): ort.Tensor => {
      const values = new Float32Array(16004);
      values[token] = 1;
      return new ort.Tensor("float32", values, [1, 16004]);
    };
    const cache = (name: string): ort.Tensor => new ort.Tensor("string", [name], [1]);
    const prefill = {
      run: async (feeds: Record<string, ort.Tensor>) => {
        given.push(feeds);
        const seen = feeds.l_vis_arange.dims[0];
        return { logits: logits(script[0]), k_cache: cache("k0"), v_cache: cache("v0"), vis_valid: new ort.Tensor("int64", new BigInt64Array(seen).fill(1n), [1, seen]) };
      },
    };
    const decode = {
      run: async (feeds: Record<string, ort.Tensor>) => {
        given.push(feeds);
        const said = given.length - 1;
        return { logits: logits(script[said] ?? script[script.length - 1]), k_cache_out: cache(`k${said}`), v_cache_out: cache(`v${said}`) };
      },
    };
    return { ocr: new HayaiOcr(prefill, decode, positions, tokenizer), given };
  }
  const numbers = (tensor: ort.Tensor): number[] => Array.from(tensor.data as BigInt64Array, Number);
  const picture = (width: number, height: number): Promise<Buffer> =>
    sharp({ create: { width, height, channels: 3, background: { r: 255, g: 0, b: 51 } } }).png().toBuffer();

  test("the crop goes in as patches, with room to the next eight", async () => {
    const { ocr, given } = model([16002]);
    expect(await ocr.recognize(await picture(9, 12))).toBe("");
    const [feeds] = given;
    // 9 rows of 7 is 63 patches, so one of the 64 is padding
    expect(numbers(feeds.spatial_shapes)).toEqual([9, 7]);
    expect(feeds.pixel_values.dims).toEqual([1, 64, 768]);
    expect(feeds.pos_embeds.dims).toEqual([1, 64, 2]);
    const pixels = feeds.pixel_values.data as Float32Array;
    expect(Array.from(pixels.slice(0, 3), (v) => Math.round(v * 1000) / 1000)).toEqual([1, -1, -0.6]);
    expect(pixels.slice(63 * 768).every((v) => v === 0)).toBe(true);
    // The decoder sees the patches four to one, the odd row and column included
    expect(numbers(feeds.l_vis_arange)).toEqual(Array.from({ length: 5 * 4 }, (_, i) => i));
    expect(numbers(feeds.bos_ids)).toEqual([16001]);
  });

  test("a patch holds its own sixteen rows, left to right", async () => {
    // Red grows along the width and green down the height, so every value says where it came from
    const [width, height] = [112, 144];
    const raw = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set([x, y, 0], (y * width + x) * 3);
    const { ocr, given } = model([16002]);
    await ocr.recognize(await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer());
    const [rows, cols] = numbers(given[0].spatial_shapes);
    // Nearly square, so it is shown as large as they come: 384 patches at most
    expect([rows, cols]).toEqual([22, 17]);
    const pixels = given[0].pixel_values.data as Float32Array;
    const at = (patch: number, y: number, x: number): number[] =>
      [0, 1].map((channel) => ((pixels[patch * 768 + (y * 16 + x) * 3 + channel] + 1) * 255) / 2);
    const shown = { x: width / (cols * 16), y: height / (rows * 16) };
    // Second row, third patch across; its fifth line, tenth pixel
    const [red, green] = at(cols + 2, 5, 10);
    expect(Math.abs(red - ((2 * 16 + 10.5) * shown.x - 0.5))).toBeLessThan(1);
    expect(Math.abs(green - ((16 + 5.5) * shown.y - 0.5))).toBeLessThan(1);
  });

  test("each token is asked for with what the ones before left behind", async () => {
    const { ocr, given } = model([4, 5, 7, 16002]);
    expect(await ocr.recognize(await picture(9, 12))).toBe("鎧!!");
    const steps = given.slice(1);
    expect(steps.map((feeds) => numbers(feeds.input_ids))).toEqual([[4], [5], [7]]);
    expect(steps.map((feeds) => numbers(feeds.position_id))).toEqual([[1], [2], [3]]);
    expect(steps.map((feeds) => feeds.past_attention_mask.dims)).toEqual([[1, 21], [1, 22], [1, 23]]);
    expect(steps.map((feeds) => [feeds.k_cache_in.data, feeds.v_cache_in.data])).toEqual([[["k0"], ["v0"]], [["k1"], ["v1"]], [["k2"], ["v2"]]]);
  });

  test("padding ends a text too, and one that never ends is cut at 128 tokens", async () => {
    expect(await model([7, 16000, 7]).ocr.recognize(await picture(9, 12))).toBe("!!");
    expect(await model([7]).ocr.recognize(await picture(9, 12))).toBe("!!".repeat(128));
  });

  test("a reading nobody waits for any more stops", async () => {
    const { ocr, given } = model([7]);
    await expect(ocr.recognize(await picture(9, 12), AbortSignal.abort())).rejects.toThrow(/aborted/);
    expect(given).toHaveLength(1);
  });
});

describe("choosing the engine", () => {
  const NAMES = ["OCR_ENGINE", "OCR_MODELS_DIR", "OCR_MODEL_REPO", "OCR_MODEL_FILES"];
  const before = Object.fromEntries(NAMES.map((name) => [name, readValue(name)]));
  const state = { ready: bootState.ocrReady, handler: inferenceHandlers.ocr };
  afterEach(() => {
    for (const name of NAMES) {
      const value = before[name];
      if (value === undefined) writeValue(name, undefined);
      else writeValue(name, value);
    }
    bootState.ocrReady = state.ready;
    inferenceHandlers.ocr = state.handler;
  });
  const ocrModel = () => configuredModels()[0];

  test("charspot is the default, whatever isn't an engine", () => {
    for (const name of NAMES) writeValue(name, undefined);
    expect(runtime.OCR_ENGINE).toBe("charspot");
    expect(env.OCR_MODELS_DIR).toEndWith("/models/charspot");
    for (const name of ["", "tesseract", "toString"]) {
      holdSetting("OCR_ENGINE", name);
      expect(runtime.OCR_ENGINE).toBe("charspot");
    }
    // Hayai is kept by a server whose Settings name it
    holdSetting("OCR_ENGINE", "hayai");
    expect(runtime.OCR_ENGINE).toBe("hayai");
    expect(env.OCR_MODELS_DIR).toEndWith("/models/hayai");
  });

  test("the engine is Settings' choice; an expert's repo replaces that engine's files, never the engine", () => {
    for (const name of NAMES) writeValue(name, undefined);
    holdSetting("OCR_ENGINE", "baberu");
    expect(env.OCR_MODELS_DIR).toEndWith("/models/baberu");
    expect(env.OCR_MODEL_REPO).toBe("genshiai-daichi/baberu-ocr");
    // The environment's OCR_ENGINE is not read any more
    Bun.env.OCR_ENGINE = "manga-ocr";
    expect(runtime.OCR_ENGINE).toBe("baberu");
    delete Bun.env.OCR_ENGINE;
    Bun.env.OCR_MODEL_REPO = "somebody/their-baberu";
    expect(runtime.OCR_ENGINE).toBe("baberu");
    expect(env.OCR_MODEL_REPO).toBe("somebody/their-baberu");
  });

  test("hayai brings its own repo, folder and files", () => {
    for (const name of NAMES) writeValue(name, undefined);
    holdSetting("OCR_ENGINE", "hayai");
    expect(ocrModel().area).toBe("ocr (hayai)");
    expect(ocrModel().source).toMatchObject({
      origin: "artsaraiva/hayai-ocr-v2.7-onnx",
      files: ["hayai_prefill_int4.onnx", "hayai_decode_int8.onnx", "pos_embedding.npy", "tokenizer.json"],
    });
    expect(ocrModel().source.dir).toEndWith("/models/hayai");
  });

  test("the engine asked for is the one that is loaded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocr-engine-"));
    try {
      bootState.ocrReady = false;
      for (const [engine, says] of [["hayai", /Hayai OCR model files missing/], ["baberu", /Baberu OCR model files missing/], ["charspot", /CharSpot OCR model files missing/], ["manga-ocr", /OCR model files not found/]] as const) {
        holdSetting("OCR_ENGINE", engine);
        await expect(loadOcrEngine(dir)).rejects.toThrow(says);
      }
      // Nothing loaded, so /health mustn't say it can read
      expect(bootState.ocrReady).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a reader answers the queue, loaded by the first crop", async () => {
    const { serveOcr } = await import("@/services/ocr-engine");
    bootState.ocrReady = false;
    serveOcr("Test", async () => ({ recognize: async (image: Buffer) => `read ${image.length} bytes` }));
    expect(bootState.ocrReady).toBe(true);
    expect(await inferenceHandlers.ocr({ imageBuffer: Buffer.from("abc") }, new AbortController().signal)).toMatchObject({ text: "read 3 bytes" });
  });
});
