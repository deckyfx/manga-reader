/**
 * Which version of each default model this server was checked against.
 *
 * A Hugging Face repo is a moving thing: its author uploads new weights under the same name, and a server that
 * downloads `main` gets whatever was there that day. Two installs of the same server then read the same page
 * differently, and nobody can say why. So every repo the server uses by default is pinned to a commit. Raising one is
 * a change like any other: try the new weights, then move the pin and put the old revision in `supersedes`.
 */

export interface PinnedModel {
  /** The commit the server was checked with. */
  revision: string;
  /**
   * Commits earlier installs may have downloaded. Their files are known to be the model's own, so a server that finds
   * them knows it may replace them; a file it doesn't recognise was put there by somebody, and is theirs.
   */
  supersedes: readonly string[];
}

/** The default repos, by slug. A repo that isn't here is somebody's own choice and follows `main`. */
export const PINNED_MODELS: Readonly<Record<string, PinnedModel>> = {
  "genshiai-daichi/baberu-ocr": {
    revision: "b9868433dbda3ed9ba1357d008599ff4ada873d5", // v1.2, 2026-10-19
    supersedes: [
      "cc74c99765dc5f089d12a8f2e11692bb029a4391", // v1.1
      "d9cc13153e9a1cd8fdfa3b7b1cc329da2020aeae", // v1.0
    ],
  },
  // The int4/int8 conversion that says what it was made from and how, with the licence (Apache-2.0) beside the files.
  // The author's own ONNX repo (JustANormalTinkerer/hayai-ocr-v2.7-supernova-onnx) has neither, though it holds a
  // slightly newer fine-tune under the same file names: OCR_MODEL_REPO can name it.
  "artsaraiva/hayai-ocr-v2.7-onnx": { revision: "faa0433c8d5150f1745ea1e3b711ecc674498fdc", supersedes: [] },
  "mayocream/manga-ocr-onnx": { revision: "24b12778d85800835e2ca409236de281b8ab7b9f", supersedes: [] },
  "Xenova/opus-mt-ja-en": { revision: "1a906cfaaf7c8f4193f67f5885c082aa6dbd9d16", supersedes: [] },
  "ogkalu/lama-manga-onnx-dynamic": { revision: "ee4ed4a8447b6730fc41d34f90876b6c48af925a", supersedes: [] },
  "ogkalu/comic-text-and-bubble-detector": { revision: "16e8a622f91fabc6b5b65c96d32d1183f8843546", supersedes: [] },
  "IndexTeam/Index-Translate-9B-GGUF": { revision: "645939fbab839a656f1bc39975a872bc8ad749f8", supersedes: [] },
};

/** The readers there are, and what each is made of unless the settings say otherwise. */
export const OCR_ENGINES = {
  baberu: {
    repo: "genshiai-daichi/baberu-ocr",
    folder: "baberu",
    files: ["onnx/vision_int4.onnx", "onnx/decoder_prefill_int8.onnx", "onnx/decoder_step_int8.onnx", "tokenizer/vocab.json"],
  },
  hayai: {
    repo: "artsaraiva/hayai-ocr-v2.7-onnx",
    folder: "hayai",
    files: ["hayai_prefill_int4.onnx", "hayai_decode_int8.onnx", "pos_embedding.npy", "tokenizer.json"],
  },
  "manga-ocr": { repo: "mayocream/manga-ocr-onnx", folder: "ocr", files: ["encoder_model.onnx", "decoder_model.onnx", "vocab.txt"] },
} as const;

export type OcrEngineName = keyof typeof OCR_ENGINES;

/**
 * The reader used when the settings name none. Hayai, since 2026-12: on 1,241 crops of real pages it was right in 86 of
 * the 105 places where it and Baberu read differently and a person could tell, against 22 for Baberu v1.2.
 */
export const DEFAULT_OCR_ENGINE: OcrEngineName = "hayai";

/** The engine whose own model this repo is, if it is one of theirs. */
export function engineOfRepo(repo: string | undefined): OcrEngineName | undefined {
  return (Object.keys(OCR_ENGINES) as OcrEngineName[]).find((name) => OCR_ENGINES[name].repo === repo);
}

/** The text detector comes from a GitHub release rather than Hugging Face; its contents are its version. */
export const TEXT_SEG_RELEASE = {
  url: "https://github.com/zyddnys/manga-image-translator/releases/download/beta-0.3/comictextdetector.pt.onnx",
  sha256: "1a86ace74961413cbd650002e7bb4dcec4980ffa21b2f19b86933372071d718f",
} as const;

/**
 * The language model behind the `llm` translator. Apache-2.0, and made for translating: it keeps track of who is who over
 * a chapter. `bytes` is what there is to download, said before anybody agrees to it.
 */
export const LLM_MODEL = {
  repo: "IndexTeam/Index-Translate-9B-GGUF",
  file: "Index-Translate-9B.Q4_K_M.gguf",
  bytes: 5_780_090_304,
} as const;

/** A build of llama.cpp for one kind of machine, as its release publishes it. */
export interface LlamaArchive {
  name: string;
  sha256: string;
  bytes: number;
}

/**
 * The llama.cpp that runs it (MIT). The Vulkan builds use whatever GPU there is and the processor when there is none, so
 * there is one per machine and nothing to choose.
 */
export const LLAMA_CPP: { build: string; url: string; archives: Readonly<Record<string, LlamaArchive>> } = {
  build: "b13001",
  url: "https://github.com/ggml-org/llama.cpp/releases/download/b13001",
  // By `${process.platform}-${process.arch}`
  archives: {
    "linux-x64": { name: "llama-b13001-bin-ubuntu-vulkan-x64.tar.gz", sha256: "014e872a94c0b4e18c3fd9e3d89300cefda9f0c6183d84c281d87fc6116c4be0", bytes: 36_524_126 },
    "linux-arm64": { name: "llama-b13001-bin-ubuntu-vulkan-arm64.tar.gz", sha256: "48c21a77e612f49e96610dea155ec13c875359158733bc974bd92d459a89d782", bytes: 29_320_088 },
    "darwin-arm64": { name: "llama-b13001-bin-macos-arm64.tar.gz", sha256: "d2b4d9f8e07ed9580f3793102ceee9fda43a324dbfb5784f5280c0ae1230a478", bytes: 17_079_039 },
    "darwin-x64": { name: "llama-b13001-bin-macos-x64.tar.gz", sha256: "3d99e1ac93ade3eb2b00c3a70e6798f2fdb044890cc9dd16f5afd7d9bea7a16d", bytes: 12_796_775 },
    "win32-x64": { name: "llama-b13001-bin-win-vulkan-x64.zip", sha256: "272c4f4000381fdaf77dc79e5379c330132e8fe85314e4029bf93ca578d5b395", bytes: 38_612_536 },
    "win32-arm64": { name: "llama-b13001-bin-win-vulkan-arm64.zip", sha256: "ff78e6fc27f5bc9666477f4e910b2af6f2c2e8f8cd07ff7d73ac7530bbf9bf5a", bytes: 26_106_148 },
  },
};

/** The revision a repo is pinned to, or `main` for one the server doesn't know. */
export function defaultRevision(repo: string): string {
  return PINNED_MODELS[repo]?.revision ?? "main";
}
