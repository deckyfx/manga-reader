import * as ort from "onnxruntime-node";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createSessions, releasedOnFailure } from "@/lib/onnx-options";
import { BABERU_SIZE, BaberuDecoder, baberuInput, type BaberuGraph, type TensorMaker } from "@/shared/baberu";

const DEBUG_DIR = "./data/debug/ocr";

// int4 vision: the published fp16 graph takes ~100 s per crop on onnxruntime-node CPU (no fast
// fp16 kernels); int4 weight-only runs in ~75 ms for about +0.001 nCER per the model card.
const VISION_FILE = "vision_int4.onnx";
const PREFILL_FILE = "decoder_prefill_int8.onnx";
const STEP_FILE = "decoder_step_int8.onnx";
const VOCAB_FILE = "vocab.json";

/** What is needed of an onnxruntime session, so the decoding can be tested without the weights. */
type Graph = BaberuGraph<ort.Tensor>;

const TENSORS: TensorMaker<ort.Tensor> = {
  float32: (data, dims) => new ort.Tensor("float32", data, dims),
  int64: (data, dims) => new ort.Tensor("int64", data, dims),
};

/**
 * Baberu OCR (JA/ZH/EN) on onnxruntime-node. The model's own arithmetic — preprocessing and decoding — is shared with
 * the extension, which runs the same files in the browser (shared/baberu.ts); this decodes the crop and loads the graphs.
 */
export class BaberuOcr {
  private readonly decoder: BaberuDecoder<ort.Tensor>;

  /** {@link BaberuOcr.load} is the way in; this takes the parts. */
  constructor(vision: Graph, prefill: Graph, step: Graph, charset: string[]) {
    this.decoder = new BaberuDecoder(vision, prefill, step, charset, TENSORS);
  }

  /** Throws when a file is missing from `dir`, without loading anything. */
  static check(dir: string): void {
    const missing = [VISION_FILE, PREFILL_FILE, STEP_FILE, VOCAB_FILE].filter((f) => !existsSync(join(dir, f)));
    if (missing.length > 0) throw new Error(`Baberu OCR model files missing in ${dir}: ${missing.join(", ")}`);
  }

  static async load(dir: string): Promise<BaberuOcr> {
    BaberuOcr.check(dir);
    const sessions = await createSessions([VISION_FILE, PREFILL_FILE, STEP_FILE].map((f) => join(dir, f)));
    return releasedOnFailure(sessions, async () => {
      const charset = (await Bun.file(join(dir, VOCAB_FILE)).json()) as string[];
      const reader = new BaberuOcr(sessions[0]!, sessions[1]!, sessions[2]!, charset);
      reader.sessions = sessions;
      return reader;
    });
  }

  /** The sessions to release, when it was loaded from files rather than given its graphs. */
  private sessions: ort.InferenceSession[] = [];

  /** Gives the sessions' memory back; the reader can't be used after. */
  async release(): Promise<void> {
    await Promise.all(this.sessions.map((session) => session.release()));
  }

  /** Decodes the crop to RGB with sharp; the resize after it is Pillow's (shared/baberu.ts). */
  private async preprocess(image: Buffer, debugTag?: string): Promise<Float32Array> {
    const sharp = (await import("@/lib/sharp")).default;
    const { data: raw, info } = await sharp(image).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    const { pixels, resized } = baberuInput({ data: raw, width: info.width, height: info.height, channels: info.channels });

    if (debugTag) {
      mkdirSync(DEBUG_DIR, { recursive: true });
      await sharp(image).png().toFile(`${DEBUG_DIR}/${debugTag}_raw.png`);
      await sharp(resized, { raw: { width: BABERU_SIZE, height: BABERU_SIZE, channels: 3 } }).png().toFile(`${DEBUG_DIR}/${debugTag}_224x224.png`);
    }
    return pixels;
  }

  /** Recognise the text in one bubble crop. `debugTag` saves the input and model-view images to data/debug/ocr. */
  async recognize(image: Buffer, signal?: AbortSignal, debugTag?: string): Promise<string> {
    return this.decoder.decode(await this.preprocess(image, debugTag), signal);
  }
}
