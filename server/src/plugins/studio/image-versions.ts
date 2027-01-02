/**
 * The version of each page image the Studio editor shows, read from the file itself: when it was last written (in
 * milliseconds) and its size. A stage's row can't say it: going stale touches the row and not the file, and an area
 * re-cleaned, or a cleaned patch put back, rewrites a cleaned page without touching its stage at all. result.png isn't
 * here: it has `result_seq`, which the page lists share.
 */
import { t } from "elysia";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { pageDir } from "@/stores/page-store";

/** The images versioned by their file. */
export const FILE_VERSIONED_IMAGES = ["original.png", "overlay.png", "mask.png", "clean-text.png", "clean-sfx.png", "render-overlay.png"] as const;

export type FileVersionedImage = (typeof FILE_VERSIONED_IMAGES)[number];

/** The version of an image that isn't there. */
export const NO_FILE_VERSION = "none";

export const ImageVersionsSchema = t.Object({
  "original.png": t.String(),
  "overlay.png": t.String(),
  "mask.png": t.String(),
  "clean-text.png": t.String(),
  "clean-sfx.png": t.String(),
  "render-overlay.png": t.String(),
});

/** A file's version: when it was last written and how large it is, or NO_FILE_VERSION when there is none. */
export async function fileVersion(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${Math.floor(info.mtimeMs)}-${info.size}`;
  } catch {
    return NO_FILE_VERSION;
  }
}

/** Every file-versioned image's version in a page's folder. */
export async function pageImageVersions(pageId: string): Promise<Record<FileVersionedImage, string>> {
  const dir = pageDir(pageId);
  const versions = await Promise.all(FILE_VERSIONED_IMAGES.map((image) => fileVersion(join(dir, image))));
  return Object.fromEntries(FILE_VERSIONED_IMAGES.map((image, i) => [image, versions[i]!])) as Record<FileVersionedImage, string>;
}
