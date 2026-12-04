import * as ort from "onnxruntime-node";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { env } from "@/env";
import { bootState } from "@/boot-state";
import { inferenceHandlers } from "@/queue/inference-queue";
import { childLogger } from "@/lib/logger";
import { pillowResize } from "@/lib/pillow-resize";
import type { OcrInput, OcrOutput } from "@/services/ocr-service";

const log = childLogger("ocr");
const DEBUG_DIR = "./data/debug/ocr";

// int4 vision: the published fp16 graph takes ~100 s per crop on onnxruntime-node CPU (no fast
// fp16 kernels); int4 weight-only runs in ~75 ms for about +0.001 nCER per the model card.
const VISION_FILE = "vision_int4.onnx";
const PREFILL_FILE = "decoder_prefill_int8.onnx";
const STEP_FILE = "decoder_step_int8.onnx";
const VOCAB_FILE = "vocab.json";

// Mirrors onnx_infer.py from genshiai-daichi/baberu-ocr v1.2: ImageNet stats, greedy decode with published guards.
const SIZE = 224;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const BOS = 1;
const EOS = 2;
const SPECIAL_IDS = 4;
const LAYERS = 6;
/** v1.1 learned to read past 64 characters, up to this many. v1.0's position table is just long enough for it too. */
const MAX_NEW_TOKENS = 256;
const REPETITION_PENALTY = 1.2;
/** How often one letter, kana, kanji or digit may repeat in a row… */
const MAX_CONTENT_RUN = 12;
/** …and one symbol: a drawn-out ー really is long, but left alone it ran on to the token limit. */
const MAX_SYMBOL_RUN = 16;

function int64Scalar(value: number): ort.Tensor {
  return new ort.Tensor("int64", BigInt64Array.from([BigInt(value)]), [1, 1]);
}

/** How many times the last token repeats at the end of `tokens`. */
function runLength(tokens: number[]): number {
  const last = tokens.at(-1);
  let run = 0;
  for (let i = tokens.length - 1; i >= 0 && tokens[i] === last; i--) run++;
  return run;
}

/** Last-position logits as a mutable float64 copy. */
function lastLogits(tensor: ort.Tensor): Float64Array {
  const data = tensor.data as Float32Array;
  const vocabSize = tensor.dims[tensor.dims.length - 1];
  return Float64Array.from(data.subarray(data.length - vocabSize));
}

function argmax(values: Float64Array): number {
  let best = 0;
  for (let i = 1; i < values.length; i++) if (values[i] > values[best]) best = i;
  return best;
}

/** What is needed of an onnxruntime session, so the decoding can be tested without the weights. */
type Graph = Pick<ort.InferenceSession, "run">;

/** Baberu OCR (JA/ZH/EN): DINOv2 vision encoder + char-level decoder with KV cache (prefill, then one step per char). */
export class BaberuOcr {
  /** Letters/digits (not symbols or long-vowel marks): these get the shorter of the two repeat-run caps. */
  private readonly contentIds = new Set<number>();

  /** {@link BaberuOcr.load} is the way in; this takes the parts. */
  constructor(
    private readonly vision: Graph,
    private readonly prefill: Graph,
    private readonly step: Graph,
    private readonly charset: string[],
  ) {
    charset.forEach((ch, i) => {
      if ([...ch].length === 1 && !"ーｰ〜~".includes(ch) && /^[\p{L}\p{N}]$/u.test(ch)) this.contentIds.add(i + SPECIAL_IDS);
    });
  }

  static async load(dir: string): Promise<BaberuOcr> {
    const missing = [VISION_FILE, PREFILL_FILE, STEP_FILE, VOCAB_FILE].filter((f) => !existsSync(join(dir, f)));
    if (missing.length > 0) throw new Error(`Baberu OCR model files missing in ${dir}: ${missing.join(", ")}`);

    const options: ort.InferenceSession.SessionOptions = { executionProviders: ["cpu"], graphOptimizationLevel: "all" };
    const [vision, prefill, step] = await Promise.all(
      [VISION_FILE, PREFILL_FILE, STEP_FILE].map((f) => ort.InferenceSession.create(join(dir, f), options)),
    );
    const charset = (await Bun.file(join(dir, VOCAB_FILE)).json()) as string[];
    return new BaberuOcr(vision, prefill, step, charset);
  }

  /**
   * RGB, stretch the whole crop to 224×224 (no aspect-preserving pad — matches training), ImageNet-normalise. Resized
   * as Pillow does it rather than by sharp, whose enlarging is different enough to change readings.
   */
  private async preprocess(image: Buffer, debugTag?: string): Promise<ort.Tensor> {
    const sharp = (await import("@/lib/sharp")).default;
    const { data: raw, info } = await sharp(image).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    if (info.channels !== 3) throw new Error(`Expected 3 channels, got ${info.channels}`);
    const { data } = pillowResize({ data: raw, width: info.width, height: info.height, channels: 3 }, SIZE, SIZE, "bicubic");

    if (debugTag) {
      mkdirSync(DEBUG_DIR, { recursive: true });
      await sharp(image).png().toFile(`${DEBUG_DIR}/${debugTag}_raw.png`);
      await sharp(data, { raw: { width: SIZE, height: SIZE, channels: 3 } }).png().toFile(`${DEBUG_DIR}/${debugTag}_224x224.png`);
    }

    const plane = SIZE * SIZE;
    const pixels = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      for (let c = 0; c < 3; c++) pixels[c * plane + i] = (data[i * 3 + c] / 255 - MEAN[c]) / STD[c];
    }
    return new ort.Tensor("float32", pixels, [1, 3, SIZE, SIZE]);
  }

  /** Recognise the text in one bubble crop. `debugTag` saves the input and model-view images to data/debug/ocr. */
  async recognize(image: Buffer, signal?: AbortSignal, debugTag?: string): Promise<string> {
    const pixels = await this.preprocess(image, debugTag);
    const embeds = (await this.vision.run({ pixel_values: pixels })).vision_embeds as ort.Tensor;
    let out = await this.prefill.run({ vision_embeds: embeds, input_ids: int64Scalar(BOS) });
    let position = embeds.dims[1] + 1;
    const seen = new Set<number>([BOS]);
    const tokens: number[] = [];

    for (let n = 0; n < MAX_NEW_TOKENS; n++) {
      if (signal?.aborted) throw new Error("Inference aborted (timeout)");
      const logits = lastLogits(out.logits as ort.Tensor);
      for (const id of seen) logits[id] = logits[id] < 0 ? logits[id] * REPETITION_PENALTY : logits[id] / REPETITION_PENALTY;

      const last = tokens.at(-1);
      if (last !== undefined && last >= SPECIAL_IDS) {
        const cap = this.contentIds.has(last) ? MAX_CONTENT_RUN : MAX_SYMBOL_RUN;
        if (runLength(tokens) >= cap) logits[last] = -Infinity;
      }

      const next = argmax(logits);
      if (next === EOS) break;
      tokens.push(next);
      seen.add(next);
      if (tokens.length >= MAX_NEW_TOKENS) break;

      const feed: Record<string, ort.Tensor> = { input_ids: int64Scalar(next), position_ids: int64Scalar(position) };
      for (let l = 0; l < LAYERS; l++) {
        feed[`past_k${l}`] = out[`present_k${l}`] as ort.Tensor;
        feed[`past_v${l}`] = out[`present_v${l}`] as ort.Tensor;
      }
      out = await this.step.run(feed);
      position++;
    }

    return tokens.filter((id) => id >= SPECIAL_IDS).map((id) => this.charset[id - SPECIAL_IDS] ?? "").join("");
  }
}

/** Load Baberu OCR and register it as the `ocr` inference handler. */
export async function loadBaberuOcrModel(dir: string = env.OCR_MODELS_DIR): Promise<void> {
  const model = await BaberuOcr.load(dir);
  inferenceHandlers.ocr = async (input: unknown, signal: AbortSignal): Promise<OcrOutput> => {
    const { imageBuffer } = input as OcrInput;
    const start = Date.now();
    const tag = env.OCR_DEBUG ? start.toString(36) : undefined;
    const text = await model.recognize(imageBuffer, signal, tag);
    if (tag) log.debug({ tag, text }, `OCR debug — "${text}"`);
    return { text, processingTimeMs: Date.now() - start };
  };
  bootState.ocrReady = true;
  log.info("Baberu OCR model loaded.");
}
