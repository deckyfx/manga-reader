/**
 * Comic text & bubble detector (ogkalu/comic-text-and-bubble-detector, RT-DETR-v2).
 * Input  `images` float32[N,3,640,640] (page resized to 640², RGB in [0,1]) + `orig_target_sizes` int64[N,2] (width, height)
 * Output `labels` int64[1,300], `boxes` float32[1,300,4] (x0, y0, x1, y1 in page pixels), `scores` float32[1,300]
 * Classes: 0 = bubble, 1 = text_bubble (text inside a bubble), 2 = text_free (text outside bubbles)
 */
import * as ort from "onnxruntime-node";
import sharp from "@/lib/sharp";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { env } from "@/env";
import { childLogger } from "@/lib/logger";
import type { Box } from "@/lib/mask";
import { SESSION_OPTIONS } from "@/lib/onnx-options";
import { holdModel, markPresent } from "@/services/model-memory";

const log = childLogger("bubble");

const INPUT_SIZE = 640;
const MIN_SCORE = 0.5;
const CLASS_BUBBLE = 0;
const CLASS_TEXT_BUBBLE = 1;
const CLASS_TEXT_FREE = 2;

export interface BubbleDetection {
  bubbles: Box[];
  /** One box per text group (per bubble or free-standing text) — used to group text pixels into blocks. */
  textBoxes: Box[];
}

export class BubbleDetector {
  private constructor(private readonly session: ort.InferenceSession) {}

  /** Creates an ONNX session for the model; throws when the file is missing or invalid. */
  static async load(modelPath: string): Promise<BubbleDetector> {
    if (!existsSync(modelPath)) throw new Error(`Bubble detector model not found at ${modelPath}`);
    const session = await ort.InferenceSession.create(modelPath, SESSION_OPTIONS);
    return new BubbleDetector(session);
  }

  /** Gives the session's memory back; the detector can't be used after. */
  release(): Promise<void> {
    return this.session.release();
  }

  /** Bubbles and text groups on the page, in page pixel coordinates. */
  /** `minScore` overrides the lowest score a detection may have and still count (a page's tuning). */
  async detect(image: Buffer, minScore = MIN_SCORE): Promise<BubbleDetection> {
    const { width = 0, height = 0 } = await sharp(image).metadata();
    const { data } = await sharp(image)
      .removeAlpha()
      .toColourspace("srgb")
      .resize(INPUT_SIZE, INPUT_SIZE, { fit: "fill" })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const plane = INPUT_SIZE * INPUT_SIZE;
    const pixels = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      for (let c = 0; c < 3; c++) pixels[c * plane + i] = data[i * 3 + c] / 255;
    }
    const out = await this.session.run({
      images: new ort.Tensor("float32", pixels, [1, 3, INPUT_SIZE, INPUT_SIZE]),
      orig_target_sizes: new ort.Tensor("int64", BigInt64Array.from([BigInt(width), BigInt(height)]), [1, 2]),
    });

    const labels = out.labels.data as BigInt64Array;
    const boxes = out.boxes.data as Float32Array;
    const scores = out.scores.data as Float32Array;
    const result: BubbleDetection = { bubbles: [], textBoxes: [] };
    for (let i = 0; i < scores.length; i++) {
      if (scores[i] < minScore) continue;
      const x0 = Math.max(0, Math.round(boxes[i * 4])), y0 = Math.max(0, Math.round(boxes[i * 4 + 1]));
      const x1 = Math.min(width, Math.round(boxes[i * 4 + 2])), y1 = Math.min(height, Math.round(boxes[i * 4 + 3]));
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      const cls = Number(labels[i]);
      if (cls === CLASS_BUBBLE) result.bubbles.push(box);
      else if (cls === CLASS_TEXT_BUBBLE || cls === CLASS_TEXT_FREE) result.textBoxes.push(box);
    }
    return result;
  }
}

/** Path of the bubble detector model inside BUBBLE_MODELS_DIR. */
export function bubbleModelPath(): string {
  return join(env.BUBBLE_MODELS_DIR, basename(env.BUBBLE_MODEL_FILES[0]));
}

const detector = holdModel("bubble", {
  // Heavy: one call at a time with the other heavy models, whoever asks (page-queue modelTurn)
  oneAtATime: true,
  name: "Bubble detector",
  load: () => BubbleDetector.load(bubbleModelPath()),
  unload: (loaded) => loaded.release(),
});

/**
 * Bubbles and text groups on the page, by the process-wide detector, loaded first when it isn't in memory. Null when
 * the model isn't there or won't load: the detector is optional, and blocks are grouped by the text detector alone
 * then. The next page tries loading it again. A detector that loaded and then failed on the page is an error.
 */
export async function detectBubbles(image: Buffer, minScore?: number): Promise<BubbleDetection | null> {
  if (!existsSync(bubbleModelPath())) return null;
  // Whether this call got the detector, rather than the holder's state when the error arrives: taking turns, another
  // call's load may already be under way by then (state "loading"), and this call's load failure must still fall back
  let acquired = false;
  try {
    return await detector.use((loaded) => {
      acquired = true;
      return loaded.detect(image, minScore);
    });
  } catch (err) {
    if (acquired) throw err;
    log.warn({ err }, "Bubble detector unavailable — falling back to text-detector grouping");
    return null;
  }
}

/**
 * Makes the detector ready to load on first use. Nothing is loaded here, but a missing file is said now: /health and
 * the settings page report the detector ready from here on, and it is ready only if its file is there.
 */
export async function loadBubbleModel(): Promise<void> {
  if (!existsSync(bubbleModelPath())) throw new Error(`Bubble detector model not found at ${bubbleModelPath()}`);
  markPresent("bubble");
}
