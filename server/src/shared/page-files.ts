/**
 * Which files of a folder or an archive are its pages. Browser-safe: the server applies it to an archive's entries, the
 * Studio to a folder the browser read.
 *
 * Only one level is read. The pages are the images at the top; when the top holds no image and exactly one folder of
 * images (an archive of "Chapter 12/…", as most are made), they are the images directly inside that folder. A folder
 * counts only when it holds images itself: one with nothing but deeper folders is no chapter of its own, and nothing
 * deeper is ever read, so a folder of chapters is not flattened into one long chapter by accident.
 */

/** What a page image may be called; the server reads the image itself, this only chooses which files to send. */
export const PAGE_IMAGE = /\.(png|jpe?g|webp|gif|bmp|avif|tiff?)$/i;

/** Archives the server unpacks into pages (zip and tar, a tar maybe gzipped; comic-book names included). */
export const PAGE_ARCHIVE = /\.(zip|cbz|tar|cbt|tgz|tar\.gz)$/i;

/** Sorts like a person reads file names: page2 before page10, ties broken by the plain order. */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0);
}

/** A path as the rule reads it: `/` between names, no leading `./` (which some tar tools write before every entry). */
export function normalisePagePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
}

/** Hidden files and folders and macOS resource forks carry no pages. */
function isJunk(path: string): boolean {
  return path.split("/").some((part) => part.startsWith(".") || part === "__MACOSX");
}

/** The level the pages are read from, decided by what the top holds. */
export type PageLevel = { take: "top" } | { take: "folder"; folder: string } | { take: "none" };

/**
 * Chooses the level from the top's listing alone: its files, and its folders that hold images directly, by name.
 * Images at the top are the pages; else a single such folder is looked into; else there are none.
 */
export function pageLevel(topFiles: readonly string[], topFolders: readonly string[]): PageLevel {
  const files = topFiles.filter((name) => !isJunk(name));
  const folders = topFolders.filter((name) => !isJunk(name));
  if (files.some((name) => PAGE_IMAGE.test(name))) return { take: "top" };
  const [only] = folders;
  if (only !== undefined && folders.length === 1) return { take: "folder", folder: only };
  return { take: "none" };
}

export interface PickedPageFiles {
  /** The pages' paths, in reading order. */
  pages: string[];
  /** The folder they were read from, when the top held only that one folder. */
  folder: string | null;
  /** Files left out: not images, or in a folder that wasn't read. */
  left: number;
}

/**
 * Picks the pages out of every file's path in a folder or an archive (`/` between names, relative to its top). Paths
 * may arrive in any order; the pages come back sorted as names read.
 */
export function pickPageFiles(paths: readonly string[]): PickedPageFiles {
  const files = paths.map(normalisePagePath).filter((path) => path !== "" && !path.endsWith("/") && !isJunk(path));
  const topFiles = files.filter((path) => !path.includes("/"));
  // Only folders with images of their own: the level a folder's pages are read from
  const topFolders = [...new Set(files.filter((path) => path.split("/").length === 2 && PAGE_IMAGE.test(path)).map((path) => path.slice(0, path.indexOf("/"))))];
  const level = pageLevel(topFiles, topFolders);

  let pages: string[] = [];
  if (level.take === "top") pages = topFiles.filter((path) => PAGE_IMAGE.test(path));
  else if (level.take === "folder") {
    pages = files.filter((path) => {
      const parts = path.split("/");
      return parts.length === 2 && parts[0] === level.folder && PAGE_IMAGE.test(path);
    });
  }
  pages.sort(naturalCompare);
  return { pages, folder: level.take === "folder" ? level.folder : null, left: files.length - pages.length };
}

/** Why a folder or an archive gave no pages, worded for the person who chose it. */
export const NO_PAGE_FILES = "no images at its top, or directly inside its one folder of images (nothing deeper is read)";

/** Image names as archive globs match them, in any case (`png` → `[pP][nN][gG]`). */
const IMAGE_GLOB_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "tif", "tiff"]
  .map((ext) => [...ext].map((c) => `[${c}${c.toUpperCase()}]`).join(""));

/**
 * The entries of an archive the rule can pick from, as globs: images at the top and one folder down, with or without the
 * `./` some tar tools put before every name. Nothing else is read out of an archive, so nothing else is inflated.
 */
export const PAGE_ARCHIVE_GLOBS: readonly string[] = ["", "./"].flatMap((lead) =>
  ["*", "*/*"].flatMap((level) => IMAGE_GLOB_EXTENSIONS.map((ext) => `${lead}${level}.${ext}`)));
