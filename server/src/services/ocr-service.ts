import * as ort from "onnxruntime-node";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "@/env";
import { createSessions, releasedOnFailure } from "@/lib/onnx-options";

const DEBUG_DIR = "./data/debug/ocr";

export interface OcrInput {
  /** Raw image bytes (JPEG/PNG) */
  imageBuffer: Buffer;
}

export interface OcrOutput {
  text: string;
  processingTimeMs: number;
}

/** The files manga-ocr is made of, in its folder. */
const FILES = ["encoder_model.onnx", "decoder_model.onnx", "vocab.txt"] as const;

/** manga-ocr (kha-white/manga-ocr, ONNX): a ViT encoder and a BERT decoder, greedy. */
export class MangaOcr {
  private constructor(
    private readonly encoderSession: ort.InferenceSession,
    private readonly decoderSession: ort.InferenceSession,
    private readonly vocab: string[],
  ) {}

  /** Throws when a file is missing from `dir`, without loading anything. */
  static check(dir: string): void {
    if (FILES.some((file) => !existsSync(join(dir, file)))) {
      throw new Error(`OCR model files not found in ${dir}. Run model download first.`);
    }
  }

  static async load(dir: string = env.OCR_MODELS_DIR): Promise<MangaOcr> {
    MangaOcr.check(dir);
    const sessions = await createSessions([FILES[0], FILES[1]].map((file) => join(dir, file)));
    return releasedOnFailure(sessions, () => {
      const vocab = readFileSync(join(dir, FILES[2]), "utf8").split("\n").map((l) => l.trim());
      return new MangaOcr(sessions[0]!, sessions[1]!, vocab);
    });
  }

  /** Gives the sessions' memory back; the reader can't be used after. */
  async release(): Promise<void> {
    await Promise.all([this.encoderSession.release(), this.decoderSession.release()]);
  }

  async recognize(imageBuffer: Buffer, signal?: AbortSignal, debugTag?: string): Promise<string> {
    return runOcr(this.encoderSession, this.decoderSession, this.vocab, imageBuffer, signal, debugTag);
  }
}

async function runOcr(
  encoderSession: ort.InferenceSession,
  decoderSession: ort.InferenceSession,
  vocab: string[],
  imageBuffer: Buffer,
  signal?: AbortSignal,
  debugTag?: string,
): Promise<string> {
  if (signal?.aborted) throw new Error("Inference aborted (timeout)");
  const tag = debugTag ?? "";

  const sharp = (await import("@/lib/sharp")).default;
  const SIZE = 224;

  if (debugTag) {
    mkdirSync(DEBUG_DIR, { recursive: true });
    await sharp(imageBuffer).png().toFile(`${DEBUG_DIR}/${tag}_raw.png`);
  }

  // Mirrors C# OcrEngine: grayscale → invert dark backgrounds → fit inside 224² keeping
  // aspect ratio → centre on white. A plain square resize crops tall bubbles and drops characters.
  const gray = await sharp(imageBuffer)
    .flatten({ background: "#ffffff" })
    .toColourspace("b-w")
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (gray.info.channels !== 1) throw new Error(`Expected 1 channel, got ${gray.info.channels}`);

  let brightness = 0;
  for (let i = 0; i < gray.data.length; i++) brightness += gray.data[i];

  let pipeline = sharp(gray.data, { raw: { width: gray.info.width, height: gray.info.height, channels: 1 } });
  if (brightness / gray.data.length < 127) pipeline = pipeline.negate();

  const { data, info } = await pipeline
    .resize(SIZE, SIZE, { fit: "contain", background: "#ffffff", kernel: "mitchell" })
    .removeAlpha()
    .toColourspace("b-w")
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 1 || info.width !== SIZE || info.height !== SIZE) {
    throw new Error(`Unexpected preprocessed shape ${info.width}x${info.height}x${info.channels}`);
  }

  // Normalise to [-1, 1] and replicate the gray plane into all 3 CHW channels
  const plane = SIZE * SIZE;
  const float32 = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const v = data[i] / 127.5 - 1;
    float32[i] = v;
    float32[i + plane] = v;
    float32[i + 2 * plane] = v;
  }

  const pixelTensor = new ort.Tensor("float32", float32, [1, 3, SIZE, SIZE]);

  // Encoder
  const encOut = await encoderSession.run({ pixel_values: pixelTensor });
  const encoderHidden = encOut["last_hidden_state"];

  // Greedy decoder — mirrors C# MangaOcrService
  // vocab[0]=PAD, [1]=UNK, [2]=CLS, [3]=SEP/EOS, [4]=MASK
  const BOS_TOKEN = 2;  // [CLS] — used as decoder start token
  const EOS_TOKEN = 3;  // [SEP] — signals end of sequence
  const SPECIAL_TOKENS = new Set([0, 1, 2, 3, 4]); // skip PAD/UNK/CLS/SEP/MASK in output
  const MAX_LEN = 300;
  const inputIds = [BOS_TOKEN];
  const decoded: number[] = [];

  for (let step = 0; step < MAX_LEN; step++) {
    if (signal?.aborted) throw new Error("Inference aborted (timeout)");
    const idsTensor = new ort.Tensor("int64", BigInt64Array.from(inputIds.map(BigInt)), [1, inputIds.length]);
    const decOut = await decoderSession.run({
      input_ids: idsTensor,
      encoder_hidden_states: encoderHidden,
    });
    const logits = decOut["logits"].data as Float32Array;
    const seqLen = inputIds.length;
    const vocabSize = logits.length / seqLen;
    // Take the last token's logits
    const lastLogits = logits.slice((seqLen - 1) * vocabSize, seqLen * vocabSize);
    let maxIdx = 0;
    let maxVal = -Infinity;
    for (let j = 0; j < lastLogits.length; j++) {
      if (lastLogits[j] > maxVal) { maxVal = lastLogits[j]; maxIdx = j; }
    }
    if (maxIdx === EOS_TOKEN) break;
    if (!SPECIAL_TOKENS.has(maxIdx)) decoded.push(maxIdx);
    inputIds.push(maxIdx);
  }

  // SentencePiece vocab: "▁" marks word boundaries (space before word)
  const text = decoded
    .map((id) => vocab[id] ?? "")
    .join("")
    .replace(/▁/g, " ")
    .trim();

  if (debugTag) {
    // Exact pixels fed to the encoder
    await sharp(data, { raw: { width: SIZE, height: SIZE, channels: 1 } })
      .png()
      .toFile(`${DEBUG_DIR}/${tag}_224x224.png`);
  }

  return text;
}
