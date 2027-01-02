/**
 * Which version of each page image the Studio asks for. An image's address changes only when that file may have
 * changed, so saving a block, locking the page or marking stages out of date reloads nothing, and a burn reloads only
 * what the render writes. Each image follows what writes it:
 *
 *   original.png             detect (a run normalises it; a page submitted again brings a new one)
 *   overlay.png, mask.png    detect
 *   clean-text.png           clean_text, and the editor's own rewrites (a re-clean of some areas, a retouch)
 *   clean-sfx.png            clean_sfx, and the same rewrites
 *   render-overlay.png       render
 *   result.png               `result_seq`, which moves with every write of it (a burn, a rollback, a lock, a draft
 *                            published over the page), and the publish revision
 *
 * A stage's stamp is its `updated_at`, except while it is stale: marking a stage stale (every edit does) touches its
 * row but not its file, so the stamp it had before is kept. A stage with no row has no file either.
 */
import { useRef } from "react";
import type { PageImage } from "../../api";

/** A page stage as the page detail reports it. */
export interface StageStamp {
  stage: string;
  status: string;
  updated_at: string;
}

/** Each stage's stamp, by stage name: what its file's version is made of. */
export type StageStamps = Readonly<Record<string, string>>;

/** What a page's image versions are made from. */
export interface ImageVersionInput {
  stages: readonly StageStamp[];
  /** Moves whenever result.png is written. */
  resultSeq: number;
  /** The publish revision. */
  revision: number;
  /** Bumped by the editor after it rewrote a cleaned page itself, which no stage records. */
  imagesNonce: number;
}

/** What every page image's version is, by file. */
export type ImageVersions = Readonly<Record<PageImage, string>>;

/** The stage each image follows (result.png follows `result_seq` instead). */
const IMAGE_STAGE: Readonly<Record<Exclude<PageImage, "result.png">, string>> = {
  "original.png": "detect",
  "overlay.png": "detect",
  "mask.png": "detect",
  "clean-text.png": "clean_text",
  "clean-sfx.png": "clean_sfx",
  "render-overlay.png": "render",
};

/** Images the editor rewrites itself, behind the stages' backs. */
const REWRITTEN = new Set<PageImage>(["clean-text.png", "clean-sfx.png"]);

/**
 * The stamps for `stages`, given the ones worked out before: a stale stage keeps its earlier stamp, since going stale
 * rewrote nothing. Applying it twice changes nothing, so a render done twice (StrictMode) agrees with one.
 */
export function nextStageStamps(stages: readonly StageStamp[], previous: StageStamps): StageStamps {
  const next: Record<string, string> = {};
  for (const { stage, status, updated_at } of stages) {
    next[stage] = status === "stale" && previous[stage] !== undefined ? previous[stage] : updated_at;
  }
  return next;
}

/** result.png's version: the same in the editor and in the page lists, so one cached copy serves both. */
export const resultVersion = (page: { revision: number; result_seq: number }): string => `r${page.revision}-s${page.result_seq}`;

/**
 * original.png's version in the page lists, which know no stages: its size, which the page's row is given once the
 * original is stored (an import writes the row first), so a card drawn before that tries again once it is.
 */
export const listOriginalVersion = (page: { width: number; height: number }): string => `${page.width}x${page.height}`;

/** One image's version, from the stage stamps and the rest of `input`. */
export function imageVersion(image: PageImage, stamps: StageStamps, input: Omit<ImageVersionInput, "stages">): string {
  if (image === "result.png") return resultVersion({ revision: input.revision, result_seq: input.resultSeq });
  const stamp = stamps[IMAGE_STAGE[image]] ?? "none";
  return REWRITTEN.has(image) ? `${stamp}-n${input.imagesNonce}` : stamp;
}

/** Every image's version, with the stamps to hand to the next call. */
export function imageVersions(input: ImageVersionInput, previous: StageStamps): { stamps: StageStamps; versions: ImageVersions } {
  const stamps = nextStageStamps(input.stages, previous);
  const of = (image: PageImage) => imageVersion(image, stamps, input);
  return {
    stamps,
    versions: {
      "original.png": of("original.png"),
      "overlay.png": of("overlay.png"),
      "mask.png": of("mask.png"),
      "clean-text.png": of("clean-text.png"),
      "clean-sfx.png": of("clean-sfx.png"),
      "render-overlay.png": of("render-overlay.png"),
      "result.png": of("result.png"),
    },
  };
}

/**
 * The page's image versions, remembering stage stamps from one render to the next (which is how a stale stage keeps
 * the stamp it had). `input` is null before the page has loaded. The editor is remounted for each page, so what is
 * remembered is always this page's.
 */
export function useImageVersions(input: ImageVersionInput | null): ImageVersions | null {
  const stamps = useRef<StageStamps>({});
  if (input === null) return null;
  // Written during render: safe, since working it out again from its own answer gives the same answer
  const next = imageVersions(input, stamps.current);
  stamps.current = next.stamps;
  return next.versions;
}

/**
 * `value` as it was when `hold` turned on, for as long as it stays on; `value` itself otherwise. A page being run has
 * its files deleted and written again stage by stage: what the editor shows keeps to the images it had until the run
 * is over, rather than chasing files that are gone.
 */
export function useHeldWhile<T>(value: T, hold: boolean): T {
  const held = useRef(value);
  if (!hold) held.current = value;
  return hold ? held.current : value;
}
