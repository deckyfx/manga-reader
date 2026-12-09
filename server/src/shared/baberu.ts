/**
 * Baberu OCR, the part that runs anywhere: what goes in (the crop, resized as Pillow does and normalised) and what
 * comes out (greedy decoding with the guards from the reference script). The server runs it on onnxruntime-node
 * (services/baberu-ocr-service.ts) and the extension on onnxruntime-web; each hands in its own graphs and tensor
 * constructor, so nothing here imports either runtime. Browser-safe.
 *
 * Mirrors onnx_infer.py from genshiai-daichi/baberu-ocr v1.2: ImageNet stats, greedy decode with published guards.
 */
import { PINNED_MODELS } from "./model-pins";
import { pillowResize, type RawPixels } from "./pillow-resize";

export const BABERU_REPO = "genshiai-daichi/baberu-ocr";

/** One file of the model as the pinned revision publishes it: `sha256` for the large ones, git's hash for the rest. */
export interface BaberuFile {
  /** Path in the repo. */
  path: string;
  /** What the readers call it. */
  name: "vision" | "prefill" | "step" | "vocab";
  bytes: number;
  sha256?: string;
  gitOid?: string;
}

/**
 * The files a reader needs, at the revision `model-pins.ts` pins: the sizes and hashes the repo published for that
 * commit, so a download can be checked without asking the repo again. Raise them with the pin.
 */
export const BABERU_FILES: readonly BaberuFile[] = [
  { name: "vision", path: "onnx/vision_int4.onnx", bytes: 52_293_486, sha256: "1967ecef502e4c1e1e7c512ea0a2e06396b39ded87a8a9cc77bd7db2e981a361" },
  { name: "prefill", path: "onnx/decoder_prefill_int8.onnx", bytes: 35_133_596, sha256: "187a59cb61d3870f1f97c9eb027eb34ff19d023fba801cda113a13870be0b724" },
  { name: "step", path: "onnx/decoder_step_int8.onnx", bytes: 34_715_466, sha256: "46640b0b3db77f0f0eef660bbe5dc9126a5e0fb49eb2786b2edba7b0371d9769" },
  { name: "vocab", path: "tokenizer/vocab.json", bytes: 130_761, gitOid: "0c290fca124356dda12c46ee0280de38dd562acf" },
];

/** The commit the files above belong to. */
export const BABERU_REVISION = PINNED_MODELS[BABERU_REPO]!.revision;

/** Everything there is to download, said before anybody agrees to it. */
export const BABERU_TOTAL_BYTES = BABERU_FILES.reduce((sum, f) => sum + f.bytes, 0);

/** Where a file of the pinned revision is downloaded from. */
export function baberuFileUrl(file: Pick<BaberuFile, "path">, revision: string = BABERU_REVISION): string {
  return `https://huggingface.co/${BABERU_REPO}/resolve/${revision}/${file.path}`;
}

export const BABERU_SIZE = 224;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const BOS = 1;
const EOS = 2;
const SPECIAL_IDS = 4;
const LAYERS = 6;
/** v1.1 learned to read past 64 characters, up to this many. v1.0's position table is just long enough for it too. */
export const MAX_NEW_TOKENS = 256;
const REPETITION_PENALTY = 1.2;
/** How often one letter, kana, kanji or digit may repeat in a row… */
const MAX_CONTENT_RUN = 12;
/** …and one symbol: a drawn-out ー really is long, but left alone it ran on to the token limit. */
const MAX_SYMBOL_RUN = 16;

/**
 * RGB pixels as the vision graph wants them: the whole crop stretched to 224×224 (no aspect-preserving pad, as in
 * training), resized as Pillow does it rather than as a canvas or sharp would, ImageNet-normalised, planar.
 */
export function baberuInput(rgb: RawPixels): { pixels: Float32Array; resized: Uint8Array } {
  if (rgb.channels !== 3) throw new Error(`Expected 3 channels, got ${rgb.channels}`);
  const { data } = pillowResize(rgb, BABERU_SIZE, BABERU_SIZE, "bicubic");
  const plane = BABERU_SIZE * BABERU_SIZE;
  const pixels = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) pixels[c * plane + i] = (data[i * 3 + c]! / 255 - MEAN[c]!) / STD[c]!;
  }
  return { pixels, resized: data };
}

/** RGBA (a canvas's ImageData) as RGB, alpha dropped as sharp's `removeAlpha` does. */
export function rgbaToRgb(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): RawPixels {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; j < data.length; i += 4, j += 3) {
    data[j] = rgba[i]!;
    data[j + 1] = rgba[i + 1]!;
    data[j + 2] = rgba[i + 2]!;
  }
  return { data, width, height, channels: 3 };
}

/** What both runtimes' tensors have in common, as far as decoding needs. */
export interface TensorLike {
  readonly data: unknown;
  readonly dims: readonly number[];
}

/** One ONNX graph, from whichever runtime. */
export interface BaberuGraph<T extends TensorLike> {
  run(feeds: Record<string, T>): Promise<Record<string, T>>;
}

/** Makes the runtime's tensors: `new ort.Tensor(type, data, dims)` in either. */
export interface TensorMaker<T extends TensorLike> {
  float32(data: Float32Array, dims: number[]): T;
  int64(data: BigInt64Array, dims: number[]): T;
}

/** How many times the last token repeats at the end of `tokens`. */
function runLength(tokens: number[]): number {
  const last = tokens.at(-1);
  let run = 0;
  for (let i = tokens.length - 1; i >= 0 && tokens[i] === last; i--) run++;
  return run;
}

/** Last-position logits as a mutable float64 copy. */
function lastLogits(tensor: TensorLike): Float64Array {
  const data = tensor.data as Float32Array;
  const vocabSize = tensor.dims[tensor.dims.length - 1]!;
  return Float64Array.from(data.subarray(data.length - vocabSize));
}

function argmax(values: Float64Array): number {
  let best = 0;
  for (let i = 1; i < values.length; i++) if (values[i]! > values[best]!) best = i;
  return best;
}

/** Baberu OCR (JA/ZH/EN): DINOv2 vision encoder + char-level decoder with KV cache (prefill, then one step per char). */
export class BaberuDecoder<T extends TensorLike> {
  /** Letters/digits (not symbols or long-vowel marks): these get the shorter of the two repeat-run caps. */
  private readonly contentIds = new Set<number>();

  constructor(
    private readonly vision: BaberuGraph<T>,
    private readonly prefill: BaberuGraph<T>,
    private readonly step: BaberuGraph<T>,
    private readonly charset: string[],
    private readonly tensors: TensorMaker<T>,
  ) {
    charset.forEach((ch, i) => {
      if ([...ch].length === 1 && !"ーｰ〜~".includes(ch) && /^[\p{L}\p{N}]$/u.test(ch)) this.contentIds.add(i + SPECIAL_IDS);
    });
  }

  private int64Scalar(value: number): T {
    return this.tensors.int64(BigInt64Array.from([BigInt(value)]), [1, 1]);
  }

  /** The text in one crop, given as {@link baberuInput}'s pixels. */
  async decode(pixels: Float32Array, signal?: AbortSignal): Promise<string> {
    const input = this.tensors.float32(pixels, [1, 3, BABERU_SIZE, BABERU_SIZE]);
    const embeds = (await this.vision.run({ pixel_values: input })).vision_embeds!;
    let out = await this.prefill.run({ vision_embeds: embeds, input_ids: this.int64Scalar(BOS) });
    let position = embeds.dims[1]! + 1;
    const seen = new Set<number>([BOS]);
    const tokens: number[] = [];

    for (let n = 0; n < MAX_NEW_TOKENS; n++) {
      if (signal?.aborted) throw new Error("Inference aborted (timeout)");
      const logits = lastLogits(out.logits!);
      for (const id of seen) logits[id] = logits[id]! < 0 ? logits[id]! * REPETITION_PENALTY : logits[id]! / REPETITION_PENALTY;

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

      const feed: Record<string, T> = { input_ids: this.int64Scalar(next), position_ids: this.int64Scalar(position) };
      for (let l = 0; l < LAYERS; l++) {
        feed[`past_k${l}`] = out[`present_k${l}`]!;
        feed[`past_v${l}`] = out[`present_v${l}`]!;
      }
      out = await this.step.run(feed);
      position++;
    }

    return tokens.filter((id) => id >= SPECIAL_IDS).map((id) => this.charset[id - SPECIAL_IDS] ?? "").join("");
  }
}
