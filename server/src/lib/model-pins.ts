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
  "mayocream/manga-ocr-onnx": { revision: "24b12778d85800835e2ca409236de281b8ab7b9f", supersedes: [] },
  "Xenova/opus-mt-ja-en": { revision: "1a906cfaaf7c8f4193f67f5885c082aa6dbd9d16", supersedes: [] },
  "ogkalu/lama-manga-onnx-dynamic": { revision: "ee4ed4a8447b6730fc41d34f90876b6c48af925a", supersedes: [] },
  "ogkalu/comic-text-and-bubble-detector": { revision: "16e8a622f91fabc6b5b65c96d32d1183f8843546", supersedes: [] },
};

/** The text detector comes from a GitHub release rather than Hugging Face; its contents are its version. */
export const TEXT_SEG_RELEASE = {
  url: "https://github.com/zyddnys/manga-image-translator/releases/download/beta-0.3/comictextdetector.pt.onnx",
  sha256: "1a86ace74961413cbd650002e7bb4dcec4980ffa21b2f19b86933372071d718f",
} as const;

/** The revision a repo is pinned to, or `main` for one the server doesn't know. */
export function defaultRevision(repo: string): string {
  return PINNED_MODELS[repo]?.revision ?? "main";
}
