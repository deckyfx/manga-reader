/**
 * The manga reader (Baberu) in the browser: the server's own preprocessing and decoding (shared/baberu.ts) on
 * onnxruntime-web's plain WebAssembly build, with the model files from the cache the options page filled.
 *
 * Loaded by the engine iframe only when this reader is chosen, so Tesseract users never load onnxruntime. Runs on one
 * thread: the engine is an iframe inside the page being read, and a frame can only be cross-origin isolated (which
 * threads need) when the page round it is too.
 */
import * as ort from "onnxruntime-web/wasm";
import { BaberuDecoder, baberuInput, rgbaToRgb, type TensorMaker } from "../../server/src/shared/baberu";
import { allOrRelease } from "./all-or-release";
import { baberuFileBytes } from "./baberu-store";

const TENSORS: TensorMaker<ort.Tensor> = {
  float32: (data, dims) => new ort.Tensor("float32", data, dims),
  int64: (data, dims) => new ort.Tensor("int64", data, dims),
};

let loading: Promise<BaberuDecoder<ort.Tensor>> | null = null;

async function load(): Promise<BaberuDecoder<ort.Tensor>> {
  // Everything from the extension's own files: remote code isn't allowed, and onnxruntime would otherwise ask a CDN
  ort.env.wasm.wasmPaths = chrome.runtime.getURL("ort/");
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  const options: ort.InferenceSession.SessionOptions = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
  // Every file first: one that isn't there (a download stopped half-way) fails before any session holds memory
  const [visionBytes, prefillBytes, stepBytes, vocab] = await Promise.all(
    (["vision", "prefill", "step", "vocab"] as const).map((name) => baberuFileBytes(name)),
  );
  const [vision, prefill, step] = await allOrRelease(
    [visionBytes, prefillBytes, stepBytes].map((bytes) => ort.InferenceSession.create(bytes!, options)),
  );
  const charset = JSON.parse(new TextDecoder().decode(vocab)) as string[];
  return new BaberuDecoder(vision!, prefill!, step!, charset, TENSORS);
}

/** The reader, loaded on first use and kept; a failed load is tried again next time. */
function decoder(): Promise<BaberuDecoder<ort.Tensor>> {
  loading ??= load().catch((err: unknown) => {
    loading = null;
    throw err;
  });
  return loading;
}

/** Loads the model ahead of the first crop, so the first read doesn't pay for it twice over. */
export async function warmBaberu(): Promise<void> {
  await decoder();
}

/** The text of one crop, given as an image URL (a data: URL from the region scan). */
export async function readWithBaberu(imageUrl: string): Promise<string> {
  const bitmap = await createImageBitmap(await (await fetch(imageUrl)).blob());
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const g = canvas.getContext("2d");
  if (!g) throw new Error("Could not acquire a 2D context");
  g.drawImage(bitmap, 0, 0);
  const rgba = g.getImageData(0, 0, bitmap.width, bitmap.height).data;
  const { pixels } = baberuInput(rgbaToRgb(rgba, bitmap.width, bitmap.height));
  bitmap.close();
  return (await decoder()).decode(pixels);
}
