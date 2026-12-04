/**
 * The limits Baberu's reference script puts on its decoder, against a model that would repeat itself for ever: the
 * graphs here are made up, so nothing is downloaded and nothing is read, only counted.
 */
import { describe, expect, test } from "bun:test";
import * as ort from "onnxruntime-node";
import sharp from "@/lib/sharp";
import { BaberuOcr } from "@/services/baberu-ocr-service";

const CHARSET = ["あ", "ー", "・", "い"];
const VOCAB = CHARSET.length + 4;
const EOS = 2;
const id = (ch: string): number => CHARSET.indexOf(ch) + 4;

const image = await sharp({ create: { width: 30, height: 60, channels: 3, background: "#fff" } }).png().toBuffer();

/** A decoder that always likes the tokens in the order given, however often it has already said them. */
function model(liked: number[]): { ocr: BaberuOcr; positions: number[] } {
  const positions: number[] = [];
  const logits = (): ort.Tensor => {
    const values = new Float32Array(VOCAB).fill(-50);
    liked.forEach((token, rank) => { values[token] = 1000 / 10 ** rank; });
    return new ort.Tensor("float32", values, [1, 1, VOCAB]);
  };
  const answer = async (): Promise<Record<string, ort.Tensor>> => ({ logits: logits() });
  const vision = { run: async () => ({ vision_embeds: new ort.Tensor("float32", new Float32Array(2), [1, 2, 1]) }) };
  const step = {
    run: async (feeds: Record<string, ort.Tensor>) => {
      positions.push(Number((feeds.position_ids.data as BigInt64Array)[0]));
      return answer();
    },
  };
  return { ocr: new BaberuOcr(vision, { run: answer }, step, CHARSET), positions };
}

describe("Baberu's decoding limits", () => {
  test("a letter may be drawn out twelve times, then something else has to come", async () => {
    expect(await model([id("あ"), EOS]).ocr.recognize(image)).toBe("あ".repeat(12));
  });

  test("a symbol may be drawn out sixteen times", async () => {
    expect(await model([id("ー"), EOS]).ocr.recognize(image)).toBe("ー".repeat(16));
    expect(await model([id("・"), EOS]).ocr.recognize(image)).toBe("・".repeat(16));
  });

  test("a text that never ends is cut at 256 characters", async () => {
    const { ocr, positions } = model([id("あ"), id("い")]);
    expect([...(await ocr.recognize(image))]).toHaveLength(256);
    // The last position asked for: v1.0's table holds 512, and the crop itself takes 256 of them in the real model
    expect(positions).toHaveLength(255);
    expect(positions.at(-1)).toBe(2 + 1 + 254);
  });
});
