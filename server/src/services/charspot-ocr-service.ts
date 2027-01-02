import * as ort from "onnxruntime-node";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createSessions, releasedOnFailure } from "@/lib/onnx-options";
import { pillowResize, type RawPixels } from "@/shared/pillow-resize";

const DEBUG_DIR = "./data/debug/ocr";

// The cascade graph: it reads a reduced image first and the full one only when it is unsure. On the author's
// benchmarks it is 1.8–2.6 times as fast on a processor as model.onnx, and its exact match is a little higher, not
// lower (96.82 / 93.88 against 96.69 / 93.77); model.onnx is the author's choice for a GPU, which this server doesn't
// run readers on. Both take and give the same tensors, but the name is fixed here, as Hayai's are: only this one is
// downloaded.
const MODEL_FILE = "model_fast.onnx";
const CONFIG_FILE = "config.json";
const VOCAB_FILE = "vocab.json";

// Everything below mirrors the author's own code for the model: manga_ocr_charspot/core.py and backends/onnx.py of
// github.com/muscgab/manga-ocr-charspot at e2b0f7fa6d76e6b02e5d48156fe5992fba986410 (package 2.2.2, Apache-2.0).
// Detection, the suppression of overlapping boxes, classification, the voicing-mark head, dropping rejected boxes and
// the reading order (greedy, or a beam search when greedy isn't provably best) all happen inside the ONNX graph; what
// is left to the caller is the resize and padding before it (`preprocess`) and joining the characters after it
// (`result`), which are what is ported here.
const CELL = 16;
/** The grid is searched in 14-pixel steps and then scaled to 16, as `pad_grid` does. */
const SEARCH_CELL = 14;
const SEARCH_STEPS = 60;
/** Runs of ! and ? the model writes as one character, after the vocabulary's own (core.COMBOS). */
const COMBOS = [
  ...["!", "?"].flatMap((a) => ["!", "?"].map((b) => a + b)),
  ...["!", "?"].flatMap((a) => ["!", "?"].flatMap((b) => ["!", "?"].map((c) => a + b + c))),
];

// ── How large the model looks at a crop ──────────────────────────────────────

/** The grid a crop is padded to, in 16-pixel cells, and the scale its pixels are resized by to fit inside it. */
export interface CharspotGrid {
  scale: number;
  rows: number;
  cols: number;
}

/**
 * The largest scale at which the crop fits `budget` cells, found by halving as `pad_grid` does: sixty times, in
 * 14-pixel cells, the scale then enlarged to the 16-pixel cells the model takes.
 */
export function charspotGrid(height: number, width: number, budget: number): CharspotGrid {
  let [low, high] = [1e-4, 1000];
  for (let step = 0; step < SEARCH_STEPS; step++) {
    const middle = (low + high) / 2;
    if (Math.ceil((height * middle) / SEARCH_CELL) * Math.ceil((width * middle) / SEARCH_CELL) <= budget) low = middle;
    else high = middle;
  }
  return {
    scale: (low * CELL) / SEARCH_CELL,
    rows: Math.ceil((height * low) / SEARCH_CELL),
    cols: Math.ceil((width * low) / SEARCH_CELL),
  };
}

/** Python's `round`: a half goes to the even neighbour, where `Math.round` would always go up. */
function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const rest = value - floor;
  if (rest !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

/** What the model is shown: the padded crop as planes of red, green and blue, and the size the crop was resized to. */
export interface CharspotInput {
  /** Channels first, each `height` rows of `width` bytes, 0–255 as the pixels are. */
  planes: Uint8Array;
  width: number;
  height: number;
  /** The crop's size after the resize; the rest, to the right and below, is padding. */
  resized: { width: number; height: number };
}

/**
 * The median of each channel's border, as NumPy takes it: the top row, the bottom row, the left column and the right
 * column (the corners counted twice), the two middle values averaged, the average's fraction dropped as `astype(uint8)`
 * drops it.
 */
function borderMedian(rgb: RawPixels): number[] {
  const { data, width, height } = rgb;
  const histograms = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const count = (x: number, y: number): void => {
    const at = (y * width + x) * 3;
    for (let c = 0; c < 3; c++) histograms[c]![data[at + c]!]!++;
  };
  for (let x = 0; x < width; x++) {
    count(x, 0);
    count(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    count(0, y);
    count(width - 1, y);
  }
  const total = 2 * (width + height);
  /** The value at a position of the sorted border. */
  const nth = (histogram: Uint32Array, position: number): number => {
    let seen = 0;
    for (let value = 0; value < 256; value++) {
      seen += histogram[value]!;
      if (seen > position) return value;
    }
    return 255;
  };
  // There are always an even number of border pixels, since each side is counted once from each end
  return histograms.map((histogram) => Math.floor((nth(histogram, total / 2 - 1) + nth(histogram, total / 2)) / 2));
}

/**
 * The crop as the model takes it (`core.preprocess`): resized with Pillow's bicubic, proportions kept, to fit a grid of
 * at most `budget` 16-pixel cells, then padded to the whole grid, to the right and below, with the median colour of
 * the resized crop's border.
 */
export function charspotInput(rgb: RawPixels, budget: number): CharspotInput {
  if (rgb.channels !== 3) throw new Error(`Expected 3 channels, got ${rgb.channels}`);
  const grid = charspotGrid(rgb.height, rgb.width, budget);
  const [width, height] = [grid.cols * CELL, grid.rows * CELL];
  const resizedWidth = Math.max(1, Math.min(width, roundHalfEven(rgb.width * grid.scale)));
  const resizedHeight = Math.max(1, Math.min(height, roundHalfEven(rgb.height * grid.scale)));
  // The author resizes across and then down in two calls, since Pillow 13 may go down first in one; this resize always
  // goes across first, so one call is the same two passes
  const small = pillowResize(rgb, resizedWidth, resizedHeight, "bicubic");
  const pad = borderMedian(small);

  const plane = width * height;
  const planes = new Uint8Array(3 * plane);
  for (let c = 0; c < 3; c++) planes.fill(pad[c]!, c * plane, (c + 1) * plane);
  for (let y = 0; y < resizedHeight; y++) {
    for (let x = 0; x < resizedWidth; x++) {
      const from = (y * resizedWidth + x) * 3;
      const to = y * width + x;
      for (let c = 0; c < 3; c++) planes[c * plane + to] = small.data[from + c]!;
    }
  }
  return { planes, width, height, resized: { width: resizedWidth, height: resizedHeight } };
}

// ── What the model found, as text ────────────────────────────────────────────

/** The graph's answer: a box, a score and a class for each character found, and the order they are read in. */
export interface CharspotOutput {
  /** Four corners' worth per character: x0, y0, x1, y1. */
  boxes: Float32Array;
  ids: ArrayLike<number>;
  order: ArrayLike<number>;
}

/** The numbers from config.json that the text is joined with. */
export interface CharspotVocabulary {
  /** What each class id writes. */
  characters: readonly string[];
  /** The class of a box that isn't a character; the graph drops these already. */
  rejectId: number;
  /** The classes of a separate ゛ and ゜. */
  markIds: readonly number[];
}

/** The class ids the vocabulary writes (`core.load_vocab`): its characters, nothing up to `classes`, then the runs of ! and ?. */
export function charspotCharacters(characters: readonly string[], classes: number): string[] {
  return [...characters, ...Array.from({ length: Math.max(0, classes - characters.length) }, () => ""), ...COMBOS];
}

/**
 * The characters in reading order, joined (`core.result`). A ゛ or ゜ that follows a character with the very same box
 * was added to that character by the graph's mark head; it is written after it either way, and this is where the
 * author makes the two one entry, with one box and one score.
 */
export function charspotText(output: CharspotOutput, vocabulary: CharspotVocabulary): string {
  const { boxes, ids, order } = output;
  const sameBox = (a: number, b: number): boolean => [0, 1, 2, 3].every((i) => boxes[a * 4 + i] === boxes[b * 4 + i]);
  const written: string[] = [];
  let previous = -1;
  for (let i = 0; i < order.length; i++) {
    const k = Number(order[i]);
    const id = Number(ids[k]);
    if (id === vocabulary.rejectId) continue;
    const character = vocabulary.characters[id];
    if (character === undefined) throw new Error(`CharSpot gave class ${id}, which its vocabulary doesn't have`);
    if (vocabulary.markIds.includes(id) && previous >= 0 && sameBox(k, previous)) {
      written[written.length - 1] += character;
      continue;
    }
    previous = k;
    written.push(character);
  }
  return written.join("");
}

// ── The model ────────────────────────────────────────────────────────────────

/** What is needed of an onnxruntime session, so the joining can be tested without the weights. */
type Graph = Pick<ort.InferenceSession, "run"> & Partial<Pick<ort.InferenceSession, "release">>;

/** The parts of config.json that are read. */
interface CharspotConfig {
  n_cls: number;
  rej_id: number;
  mark_ids: number[];
  input: { budget_cells: number };
}

/** Reads config.json's numbers and vocab.json's characters into what the reader needs. */
export function charspotSettings(config: unknown, vocab: unknown): { budget: number; vocabulary: CharspotVocabulary } {
  const c = config as Partial<CharspotConfig> | null;
  const characters = (vocab as { characters?: unknown } | null)?.characters;
  const numbers = [c?.n_cls, c?.rej_id, c?.input?.budget_cells];
  if (!numbers.every(Number.isInteger) || !Array.isArray(c?.mark_ids) || !Array.isArray(characters)) {
    throw new Error("CharSpot's config.json or vocab.json isn't what this reader was written for");
  }
  return {
    budget: c.input!.budget_cells,
    vocabulary: { characters: charspotCharacters(characters as string[], c.n_cls!), rejectId: c.rej_id!, markIds: c.mark_ids },
  };
}

/**
 * CharSpot v2-base (Japanese): a detector that finds every character in a crop, classifies each, and predicts the
 * order they are read in. There is no text decoder and so no loop here: one run of one graph gives the characters.
 */
export class CharspotOcr {
  /** {@link CharspotOcr.load} is the way in; this takes the parts. */
  constructor(
    private readonly graph: Graph,
    private readonly budget: number,
    private readonly vocabulary: CharspotVocabulary,
  ) {}

  /** Throws when a file is missing from `dir`, without loading anything. */
  static check(dir: string): void {
    const missing = [MODEL_FILE, CONFIG_FILE, VOCAB_FILE].filter((file) => !existsSync(join(dir, file)));
    if (missing.length > 0) throw new Error(`CharSpot OCR model files missing in ${dir}: ${missing.join(", ")}`);
  }

  static async load(dir: string): Promise<CharspotOcr> {
    CharspotOcr.check(dir);
    const sessions = await createSessions([join(dir, MODEL_FILE)]);
    return releasedOnFailure(sessions, async () => {
      const { budget, vocabulary } = charspotSettings(await Bun.file(join(dir, CONFIG_FILE)).json(), await Bun.file(join(dir, VOCAB_FILE)).json());
      return new CharspotOcr(sessions[0]!, budget, vocabulary);
    });
  }

  /** Gives the session's memory back; the reader can't be used after. */
  async release(): Promise<void> {
    await this.graph.release?.();
  }

  /** The crop decoded to RGB with sharp, then resized and padded as the author's code does. */
  private async preprocess(image: Buffer, debugTag?: string): Promise<CharspotInput> {
    const sharp = (await import("@/lib/sharp")).default;
    const { data, info } = await sharp(image).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    const input = charspotInput({ data, width: info.width, height: info.height, channels: info.channels }, this.budget);

    if (debugTag) {
      mkdirSync(DEBUG_DIR, { recursive: true });
      await sharp(image).png().toFile(`${DEBUG_DIR}/${debugTag}_raw.png`);
      const { planes, width, height } = input;
      const plane = width * height;
      const shown = Buffer.alloc(3 * plane);
      for (let i = 0; i < plane; i++) for (let c = 0; c < 3; c++) shown[i * 3 + c] = planes[c * plane + i]!;
      await sharp(shown, { raw: { width, height, channels: 3 } }).png().toFile(`${DEBUG_DIR}/${debugTag}_${width}x${height}.png`);
    }
    return input;
  }

  /** Recognise the text in one crop. `debugTag` saves the input and what the model was shown to data/debug/ocr. */
  async recognize(image: Buffer, signal?: AbortSignal, debugTag?: string): Promise<string> {
    const { planes, width, height } = await this.preprocess(image, debugTag);
    if (signal?.aborted) throw new Error("Inference aborted (timeout)");
    const out = await this.graph.run({ img: new ort.Tensor("float32", Float32Array.from(planes), [1, 3, height, width]) });
    const { boxes, ids, order } = out as Record<string, ort.Tensor>;
    const numbers = (tensor: ort.Tensor): number[] => Array.from(tensor.data as BigInt64Array, Number);
    return charspotText({ boxes: boxes!.data as Float32Array, ids: numbers(ids!), order: numbers(order!) }, this.vocabulary);
  }
}
