import * as ort from "onnxruntime-node";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ByteLevelDecoder, type TokenizerFile } from "@/lib/byte-level";
import { createSessions, releasedOnFailure } from "@/lib/onnx-options";
import { pillowResize } from "@/shared/pillow-resize";

const DEBUG_DIR = "./data/debug/ocr";

// The int4 prefill with the int8 decoder: the pair the conversion was published and scored as (95.3% exact on
// JMangaBench_Read, the same as the author's own files). The fp16 graphs have no fast kernels on a processor.
const PREFILL_FILE = "hayai_prefill_int4.onnx";
const DECODE_FILE = "hayai_decode_int8.onnx";
const POSITIONS_FILE = "pos_embedding.npy";
const TOKENIZER_FILE = "tokenizer.json";

// Everything below mirrors the author's own code for the model: the sizes are chosen as processing_hayai.py does beside
// the weights (JustANormalTinkerer/hayai-ocr-v2.7-supernova at 5289b2cf, Apache-2.0), and the two graphs are run as
// inference_onnx.py runs them.
const PAD = 16000;
const BOS = 16001;
const EOS = 16002;
const PATCH = 16;
const PATCH_VALUES = PATCH * PATCH * 3;
const MIN_PATCHES = 64;
const MAX_SCALE = 4;
/** The graph wants the number of patches to be a multiple of this; the rest is padding. */
const PATCH_MULTIPLE = 8;
const MAX_NEW_TOKENS = 128;

// ── How large the model looks at a crop ──────────────────────────────────────

/** A crop cut into patches: how many down and across. Its pixels are 16 times that. */
export interface PatchGrid {
  rows: number;
  cols: number;
}

/**
 * The largest grid of at most `maxPatches` that keeps the crop's proportions, each side rounded up to a whole patch and
 * the crop enlarged four times at most. A tiny crop is enlarged past that, until it fills `MIN_PATCHES`.
 */
export function patchGrid(height: number, width: number, maxPatches: number): PatchGrid {
  const side = (length: number, scale: number): number => Math.max(1, Math.ceil((length * scale) / PATCH));
  const largest = (low: number, high: number, limit: number): number => {
    while (high - low >= 1e-5) {
      const scale = 0.5 * (low + high);
      if (side(height, scale) * side(width, scale) <= limit) low = scale;
      else high = scale;
    }
    return low;
  };
  let scale = largest(1e-5, MAX_SCALE, maxPatches);
  if (side(height, scale) * side(width, scale) < MIN_PATCHES) scale = largest(scale, 100, Math.min(MIN_PATCHES, maxPatches));
  return { rows: side(height, scale), cols: side(width, scale) };
}

/**
 * How many patches a crop is worth, which is the model's own "auto": a short line reads as well from 128 and costs a
 * third of 384, while a dense block or a long strip needs all it can get. The thresholds are the author's, chosen on
 * the benchmark; they are copied rather than understood, and a test holds them to the original's answers.
 */
export function patchTier(height: number, width: number): number {
  const at = (tier: number): { patches: number; scale: number } => {
    const { rows, cols } = patchGrid(height, width, tier);
    return { patches: rows * cols, scale: Math.min((rows * PATCH) / height, (cols * PATCH) / width) };
  };
  const [p128, p192, p256, p384] = [at(128), at(192), at(256), at(384)];
  // Already as large as it may get: the higher tiers would show the model the same pixels
  if (p128.patches === p384.patches) return 128;

  const aspect = Math.max(height, width) / Math.min(height, width);
  const square = width / height >= 0.77 && width / height <= 1.3;
  const horizontal = width / height > 1.3;
  const vertical = !square && !horizontal;

  if (vertical && p128.scale >= 1.65 && aspect < 3.8) return 128;
  if (horizontal && p128.scale >= 2.35 && aspect < 3.2) return 128;

  if (p384.patches > p256.patches) {
    const { scale } = p256;
    if (scale < 1.28 || (square && scale < 2.2) || (horizontal && scale < 1.45) || (aspect >= 3.8 && scale < 1.75) || (aspect >= 5 && scale < 2.2)) return 384;
  }

  if (p192.patches === p128.patches) return 128;
  if (p256.patches === p192.patches) return 192;
  if (vertical && p192.scale >= 1.55 && aspect < 3.6) return 192;
  if (horizontal && p192.scale >= 1.85 && aspect < 3) return 192;
  return 256;
}

// ── Where each patch is ──────────────────────────────────────────────────────

/** A square table of vectors, one per place, as the model learned it. */
export interface PositionTable {
  side: number;
  depth: number;
  values: Float32Array;
}

/** Reads the one kind of .npy file there is here: a little-endian float32 matrix, rows first. */
export function parsePositions(file: ArrayBuffer): PositionTable {
  const view = new DataView(file);
  if (view.getUint32(0) !== 0x934e554d) throw new Error("Not an .npy file");
  const headerLength = view.getUint16(8, true);
  const header = new TextDecoder("latin1").decode(new Uint8Array(file, 10, headerLength));
  const shape = header.match(/'shape': \((\d+), (\d+)\)/);
  if (view.getUint8(6) !== 1 || !header.includes("'<f4'") || !header.includes("'fortran_order': False") || !shape) {
    throw new Error(`Unexpected .npy layout: ${header.trim()}`);
  }
  const [places, depth] = [Number(shape[1]), Number(shape[2])];
  const side = Math.round(Math.sqrt(places));
  // Copied out, since a Float32Array has to start on a multiple of four and the header promises no such thing
  return { side, depth, values: new Float32Array(file.slice(10 + headerLength, 10 + headerLength + places * depth * 4)) };
}

/** Resampling weights from a table's side to a grid's: a triangle as wide as the reduction, like PyTorch's antialias. */
function axisWeights(to: number, from: number): Float64Array[] {
  const scale = from / to;
  const reach = Math.max(1, scale);
  return Array.from({ length: to }, (_, out) => {
    const centre = scale * (out + 0.5);
    const weights = Float64Array.from({ length: from }, (_, i) => Math.max(0, 1 - Math.abs(i + 0.5 - centre) / reach));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    return weights.map((weight) => weight / Math.max(total, 1e-12));
  });
}

/** The position of every patch of a grid, written row by row into `target`. */
export function gridPositions(table: PositionTable, grid: PatchGrid, target: Float32Array): void {
  const down = axisWeights(grid.rows, table.side);
  const across = axisWeights(grid.cols, table.side);
  const { side, depth, values } = table;
  const sum = new Float64Array(depth);
  for (let row = 0; row < grid.rows; row++) {
    for (let col = 0; col < grid.cols; col++) {
      sum.fill(0);
      for (let y = 0; y < side; y++) {
        for (let x = 0; x < side; x++) {
          const weight = down[row][y] * across[col][x];
          if (weight === 0) continue;
          const from = (y * side + x) * depth;
          for (let d = 0; d < depth; d++) sum[d] += weight * values[from + d];
        }
      }
      target.set(sum, (row * grid.cols + col) * depth);
    }
  }
}

// ── The model ────────────────────────────────────────────────────────────────

/** What is needed of an onnxruntime session, so the decoding can be tested without the weights. */
type Graph = Pick<ort.InferenceSession, "run"> & Partial<Pick<ort.InferenceSession, "release">>;

const int64 = (values: number[], dims: number[]): ort.Tensor => new ort.Tensor("int64", BigInt64Array.from(values.map(BigInt)), dims);

/** The best next token; one crop at a time, so the logits are one row. */
function best(logits: ort.Tensor): number {
  const values = logits.data as Float32Array;
  let index = 0;
  for (let i = 1; i < values.length; i++) if (values[i] > values[index]) index = i;
  return index;
}

/**
 * Hayai OCR v2.7 (Japanese, Chinese, Korean, English): a SigLIP2 encoder that sees the crop in its own proportions, at a
 * size chosen per crop, and a decoder that writes byte-level tokens. The first graph reads the crop and gives the first
 * token; the second gives one more each time, from what the ones before left behind.
 */
export class HayaiOcr {
  /** {@link HayaiOcr.load} is the way in; this takes the parts. */
  constructor(
    private readonly prefill: Graph,
    private readonly decode: Graph,
    private readonly positions: PositionTable,
    private readonly tokens: ByteLevelDecoder,
  ) {}

  /** Throws when a file is missing from `dir`, without loading anything. */
  static check(dir: string): void {
    const missing = [PREFILL_FILE, DECODE_FILE, POSITIONS_FILE, TOKENIZER_FILE].filter((file) => !existsSync(join(dir, file)));
    if (missing.length > 0) throw new Error(`Hayai OCR model files missing in ${dir}: ${missing.join(", ")}`);
  }

  static async load(dir: string): Promise<HayaiOcr> {
    HayaiOcr.check(dir);
    const sessions = await createSessions([PREFILL_FILE, DECODE_FILE].map((file) => join(dir, file)));
    return releasedOnFailure(sessions, async () => {
      const positions = parsePositions(await Bun.file(join(dir, POSITIONS_FILE)).arrayBuffer());
      const tokens = new ByteLevelDecoder((await Bun.file(join(dir, TOKENIZER_FILE)).json()) as TokenizerFile);
      return new HayaiOcr(sessions[0]!, sessions[1]!, positions, tokens);
    });
  }

  /** Gives the sessions' memory back; the reader can't be used after. */
  async release(): Promise<void> {
    await Promise.all([this.prefill, this.decode].map((graph) => graph.release?.()));
  }

  /** The crop as rows of 16×16 patches, each with its place, and the sizes the graph asks to be told. */
  private async preprocess(image: Buffer, debugTag?: string): Promise<Record<string, ort.Tensor>> {
    const sharp = (await import("@/lib/sharp")).default;
    const { data: raw, info } = await sharp(image).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    if (info.channels !== 3) throw new Error(`Expected 3 channels, got ${info.channels}`);
    const grid = patchGrid(info.height, info.width, patchTier(info.height, info.width));
    const { rows, cols } = grid;
    const [width, height] = [cols * PATCH, rows * PATCH];
    const { data } = pillowResize({ data: raw, width: info.width, height: info.height, channels: 3 }, width, height, "bilinear");

    if (debugTag) {
      mkdirSync(DEBUG_DIR, { recursive: true });
      await sharp(image).png().toFile(`${DEBUG_DIR}/${debugTag}_raw.png`);
      await sharp(data, { raw: { width, height, channels: 3 } }).png().toFile(`${DEBUG_DIR}/${debugTag}_${width}x${height}.png`);
    }

    const slots = Math.ceil((rows * cols) / PATCH_MULTIPLE) * PATCH_MULTIPLE;
    const pixels = new Float32Array(slots * PATCH_VALUES);
    let at = 0;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        for (let y = 0; y < PATCH; y++) {
          const line = ((row * PATCH + y) * width + col * PATCH) * 3;
          for (let i = 0; i < PATCH * 3; i++) pixels[at++] = data[line + i] * (2 / 255) - 1;
        }
      }
    }
    const places = new Float32Array(slots * this.positions.depth);
    gridPositions(this.positions, grid, places);

    // The encoder's patches reach the decoder four to one
    const seen = Math.ceil(rows / 2) * Math.ceil(cols / 2);
    return {
      pixel_values: new ort.Tensor("float32", pixels, [1, slots, PATCH_VALUES]),
      pos_embeds: new ort.Tensor("float32", places, [1, slots, this.positions.depth]),
      spatial_shapes: int64([rows, cols], [1, 2]),
      bos_ids: int64([BOS], [1, 1]),
      l_vis_arange: int64(Array.from({ length: seen }, (_, i) => i), [seen]),
    };
  }

  /** Recognise the text in one crop. `debugTag` saves the input and model-view images to data/debug/ocr. */
  async recognize(image: Buffer, signal?: AbortSignal, debugTag?: string): Promise<string> {
    const first = await this.prefill.run(await this.preprocess(image, debugTag));
    let { logits, k_cache: keys, v_cache: values } = first as Record<string, ort.Tensor>;
    const mask = [...Array.from(first.vis_valid.data as BigInt64Array, Number), 1];
    const said: number[] = [];

    for (;;) {
      if (signal?.aborted) throw new Error("Inference aborted (timeout)");
      const next = best(logits);
      if (next === EOS || next === PAD) break;
      said.push(next);
      if (said.length >= MAX_NEW_TOKENS) break;
      const out = await this.decode.run({
        input_ids: int64([next], [1, 1]),
        past_attention_mask: int64(mask, [1, mask.length]),
        position_id: int64([said.length], [1]),
        k_cache_in: keys,
        v_cache_in: values,
      });
      ({ logits, k_cache_out: keys, v_cache_out: values } = out as Record<string, ort.Tensor>);
      mask.push(1);
    }
    return this.tokens.decode(said);
  }
}
