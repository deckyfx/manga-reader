/**
 * CharSpot against the author's own Python (manga-ocr-charspot 2.2.2) on the same crops: the pixels the graph is
 * handed, byte for byte, and the text joined from what the graph gives back. The crops are synthetic, rendered
 * Japanese lettering and noise at sizes that make the resize enlarge, shrink and pad; test/fixtures/charspot/
 * reference.json holds what the Python made of each, and says how.
 *
 * The weights aren't in the repo. The text is checked against the real graph only when CHARSPOT_MODEL_DIR names a
 * folder holding model_fast.onnx, config.json and vocab.json (and model.onnx, to check that one too). Without it, the
 * joining is checked on the fast graph's own answers for the same crops, recorded beside the Python's text, and the
 * reader around it on graphs made up here. The text is onnxruntime 1.31.1's, the one onnxruntime-node bundles: the
 * graph's own arithmetic moves a little between versions, and on noise a box near the threshold comes or goes.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as ort from "onnxruntime-node";
import sharp from "@/lib/sharp";
import { createSessions } from "@/lib/onnx-options";
import {
  charspotCharacters, charspotGrid, charspotInput, charspotSettings, charspotText, CharspotOcr, type CharspotVocabulary,
} from "@/services/charspot-ocr-service";

const FIXTURES = join(import.meta.dir, "fixtures", "charspot");

/** What the Python made of one crop. */
interface Reference {
  size: [number, number];
  shape: [number, number, number];
  resized: [number, number];
  pad: [number, number, number];
  sha256: string;
  samples: Record<string, number>;
  text: { fast: string; fp32: string };
  raw?: { boxes: number[][]; ids: number[]; order: number[] };
}

const reference = (await Bun.file(join(FIXTURES, "reference.json")).json()) as {
  vocabulary: { classes: number; rej_id: number; mark_ids: number[]; used: Record<string, string> };
  crops: Record<string, Reference>;
};
const crops = Object.entries(reference.crops);
const png = (name: string): Promise<Buffer> => Bun.file(join(FIXTURES, `${name}.png`)).arrayBuffer().then(Buffer.from);

/** The crop decoded as the reader decodes it. */
async function decoded(name: string) {
  const { data, info } = await sharp(await png(name)).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

describe("what the graph is shown", () => {
  test.each(crops)("%s: the same bytes as core.preprocess", async (name, expected) => {
    const rgb = await decoded(name);
    expect([rgb.width, rgb.height]).toEqual(expected.size);
    const input = charspotInput(rgb, 256);
    expect([3, input.height, input.width]).toEqual(expected.shape);
    expect([input.resized.width, input.resized.height]).toEqual(expected.resized);
    // The padding's colour, at the bottom right, which is always padding or the crop's own last pixel
    const plane = input.width * input.height;
    expect([0, 1, 2].map((c) => input.planes[c * plane + plane - 1])).toEqual(expected.pad);
    const samples = Object.fromEntries(Object.keys(expected.samples).map((at) => [at, input.planes[Number(at)]]));
    expect(samples).toEqual(expected.samples);
    expect(new Bun.CryptoHasher("sha256").update(input.planes).digest("hex")).toBe(expected.sha256);
  });

  test("every grid keeps within its budget of cells, in multiples of sixteen", () => {
    for (const [height, width] of [[1, 1], [13, 17], [1500, 3], [3, 1500], [3200, 2400], [376, 46]]) {
      const { rows, cols, scale } = charspotGrid(height, width, 256);
      expect(rows * cols).toBeLessThanOrEqual(256);
      expect(Math.round(height * scale)).toBeLessThanOrEqual(rows * 16);
      expect(Math.round(width * scale)).toBeLessThanOrEqual(cols * 16);
    }
  });

  test("a grey or four-channel picture is refused until it is RGB", () => {
    expect(() => charspotInput({ data: new Uint8Array(4), width: 1, height: 1, channels: 4 }, 256)).toThrow("3 channels");
  });
});

/** The vocabulary the real config.json makes, when it is here; a small one shaped like it otherwise. */
const VOCABULARY: CharspotVocabulary = {
  characters: charspotCharacters(["あ", "゛", "ん", "!", "?", "゜"], 8),
  rejectId: 20,
  markIds: [1, 5],
};

describe("joining the characters", () => {
  test("the vocabulary is its characters, nothing up to the class count, then the runs of ! and ?", () => {
    expect(VOCABULARY.characters).toEqual(["あ", "゛", "ん", "!", "?", "゜", "", "", "!!", "!?", "?!", "??", "!!!", "!!?", "!?!", "!??", "?!!", "?!?", "??!", "???"]);
  });

  test("in the graph's order, not the order it found them in", () => {
    const boxes = new Float32Array(12);
    expect(charspotText({ boxes, ids: [0, 2, 9], order: [2, 0, 1] }, VOCABULARY)).toBe("!?あん");
  });

  test("a mark with its character's very box is that character's; with a box of its own it stands alone", () => {
    // As test_result_merges_added_marks_only in the author's tests
    const [a, b] = [[0, 0, 10, 10], [0, 12, 10, 22]];
    expect(charspotText({ boxes: Float32Array.from([...a, ...a, ...b]), ids: [0, 1, 2], order: [0, 1, 2] }, VOCABULARY)).toBe("あ゛ん");
    expect(charspotText({ boxes: Float32Array.from([...a, ...b]), ids: [0, 1], order: [0, 1] }, VOCABULARY)).toBe("あ゛");
    // A mark that comes first has no character to join, and a rejected box between them is passed over
    expect(charspotText({ boxes: Float32Array.from([...a, ...a, ...a]), ids: [5, 20, 0], order: [0, 1, 2] }, VOCABULARY)).toBe("゜あ");
  });

  test("a class the vocabulary doesn't have is an error, not a blank", () => {
    expect(() => charspotText({ boxes: new Float32Array(4), ids: [21], order: [0] }, VOCABULARY)).toThrow(/class 21/);
  });

  test("config.json and vocab.json are read as the author's code reads them, and refused when they are something else", () => {
    const settings = charspotSettings({ n_cls: 8, rej_id: 20, mark_ids: [1, 5], input: { budget_cells: 256 } }, { characters: ["あ", "゛", "ん", "!", "?", "゜"] });
    expect(settings).toEqual({ budget: 256, vocabulary: VOCABULARY });
    expect(() => charspotSettings({ n_cls: 8, rej_id: 20, input: { budget_cells: 256 } }, { characters: [] })).toThrow(/config.json/);
    expect(() => charspotSettings({ n_cls: 8, rej_id: 20, mark_ids: [], input: {} }, { characters: [] })).toThrow(/config.json/);
    expect(() => charspotSettings({ n_cls: 8, rej_id: 20, mark_ids: [], input: { budget_cells: 256 } }, ["あ"])).toThrow(/vocab.json/);
  });
});

describe("the reader, with a graph made up here", () => {
  /** A graph that answers `answer` and keeps what it was given. */
  function reader(answer: { boxes: number[]; ids: number[]; order: number[] }) {
    const given: Record<string, ort.Tensor>[] = [];
    const n = answer.ids.length;
    const graph = {
      run: async (feeds: Record<string, ort.Tensor>) => {
        given.push(feeds);
        return {
          boxes: new ort.Tensor("float32", Float32Array.from(answer.boxes), [n, 4]),
          scores: new ort.Tensor("float32", new Float32Array(n).fill(0.9), [n]),
          ids: new ort.Tensor("int64", BigInt64Array.from(answer.ids.map(BigInt)), [n]),
          order: new ort.Tensor("int64", BigInt64Array.from(answer.order.map(BigInt)), [n]),
        };
      },
    };
    return { ocr: new CharspotOcr(graph, 256, VOCABULARY), given };
  }

  test("the crop goes in as raw 0–255 planes, and the characters come out in order", async () => {
    const { ocr, given } = reader({ boxes: [0, 0, 8, 8, 0, 0, 8, 8, 0, 9, 8, 17], ids: [2, 0, 1], order: [1, 2, 0] });
    expect(await ocr.recognize(await png("tiny"))).toBe("あ゛ん");
    const { img } = given[0]!;
    const expected = reference.crops.tiny!;
    expect(img!.dims).toEqual([1, ...expected.shape]);
    expect(img!.type).toBe("float32");
    const pixels = img!.data as Float32Array;
    for (const [at, value] of Object.entries(expected.samples)) expect(pixels[Number(at)]).toBe(value);
  });

  test("nothing found is no text", async () => {
    expect(await reader({ boxes: [], ids: [], order: [] }).ocr.recognize(await png("noise"))).toBe("");
  });

  test("a reading nobody waits for any more isn't run", async () => {
    const { ocr, given } = reader({ boxes: [], ids: [], order: [] });
    await expect(ocr.recognize(await png("tiny"), AbortSignal.abort())).rejects.toThrow(/aborted/);
    expect(given).toHaveLength(0);
  });
});

const MODEL_DIR = Bun.env.CHARSPOT_MODEL_DIR ?? "";
const haveModel = MODEL_DIR !== "" && ["model_fast.onnx", "config.json", "vocab.json"].every((file) => existsSync(join(MODEL_DIR, file)));

describe("the graph's own answers", () => {
  // The vocabulary entries they use, as core.load_vocab numbers them, so that joining them needs no model file
  const { vocabulary } = reference;
  const characters = Array.from({ length: vocabulary.classes }, (_, id) => vocabulary.used[id] ?? "");
  const real: CharspotVocabulary = { characters, rejectId: vocabulary.rej_id, markIds: vocabulary.mark_ids };

  test.each(crops.filter(([, expected]) => expected.raw))("%s: joined into the text the Python joined", (_name, expected) => {
    const { boxes, ids, order } = expected.raw!;
    expect(charspotText({ boxes: Float32Array.from(boxes.flat()), ids, order }, real)).toBe(expected.text.fast);
  });
});

describe.skipIf(!haveModel)("the real model", () => {
  test("reads every crop as the Python read it, with the fast graph", async () => {
    const ocr = await CharspotOcr.load(MODEL_DIR);
    try {
      const read = Object.fromEntries(await Promise.all(crops.map(async ([name]) => [name, await ocr.recognize(await png(name))] as const)));
      expect(read).toEqual(Object.fromEntries(crops.map(([name, expected]) => [name, expected.text.fast])));
    } finally {
      await ocr.release();
    }
  }, 60_000);

  test.skipIf(!existsSync(join(MODEL_DIR, "model.onnx")))("and with model.onnx, the one the author makes for GPUs", async () => {
    const { budget, vocabulary } = charspotSettings(await Bun.file(join(MODEL_DIR, "config.json")).json(), await Bun.file(join(MODEL_DIR, "vocab.json")).json());
    const [session] = await createSessions([join(MODEL_DIR, "model.onnx")]);
    const ocr = new CharspotOcr(session!, budget, vocabulary);
    try {
      for (const [name, expected] of crops) expect([name, await ocr.recognize(await png(name))]).toEqual([name, expected.text.fp32]);
    } finally {
      await ocr.release();
    }
  }, 60_000);
});
