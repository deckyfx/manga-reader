/**
 * Which version of each page image the Studio asks for. An image's address changes only when that file changed, so
 * saving a block, locking the page or marking stages out of date reloads nothing, and a burn reloads only what the
 * render writes. Every image but the result is versioned by its file, as the page detail reports it
 * (`image_versions`: when the file was last written, and its size), which changes whoever rewrote it: a stage, an area
 * re-cleaned in this editor or in another tab, a cleaned patch put back by undo. result.png is versioned by
 * `result_seq`, which moves with every write of it (a burn, a rollback, a lock, a draft published over the page), and
 * the publish revision, as the page lists version it, so one cached copy serves both.
 */
import { useMemo, useRef } from "react";
import type { PageImage, StudioPageDetail } from "../../api";

/** The images versioned by their file: all but the result. */
export type FileVersionedImage = Exclude<PageImage, "result.png">;

/** What a page's image versions are made from. */
export interface ImageVersionInput {
  /** Each file-versioned image's version, as the page detail reports it. */
  files: StudioPageDetail["image_versions"];
  /** Moves whenever result.png is written. */
  resultSeq: number;
  /** The publish revision. */
  revision: number;
}

/** What every page image's version is, by file. */
export type ImageVersions = Readonly<Record<PageImage, string>>;

/** result.png's version: the same in the editor and in the page lists, so one cached copy serves both. */
export const resultVersion = (page: { revision: number; result_seq: number }): string => `r${page.revision}-s${page.result_seq}`;

/**
 * original.png's version in the page lists, which know no files: its size, which the page's row is given once the
 * original is stored (an import writes the row first), so a card drawn before that tries again once it is.
 */
export const listOriginalVersion = (page: { width: number; height: number }): string => `${page.width}x${page.height}`;

/** Every image's version. */
export function imageVersions(input: ImageVersionInput): ImageVersions {
  return { ...input.files, "result.png": resultVersion({ revision: input.revision, result_seq: input.resultSeq }) };
}

/**
 * The page's image versions, the same object while none of them changed (a poll that changed nothing redraws nothing).
 * `input` is null before the page has loaded.
 */
export function useImageVersions(input: ImageVersionInput | null): ImageVersions | null {
  const key = input ? JSON.stringify([input.files, input.resultSeq, input.revision]) : null;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- worked out from the key, which says everything they hold
  return useMemo(() => (input ? imageVersions(input) : null), [key]);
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
