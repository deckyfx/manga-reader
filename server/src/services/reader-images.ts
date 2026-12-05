/**
 * Page images for the reader at the size a screen needs: WebP at a few widths instead of the full-size PNG.
 *
 * A variant is made with sharp the first time somebody asks for it and kept in the page's folder (`reader/`), named
 * after the file it was made from — which snapshot or original, its modification time and size — and the width. So a
 * new publish (a new snapshot) or a replaced original simply has no variants yet, and the next request makes them;
 * the old ones are removed once a new one is written. The folder is a cache: anything that clears a page's files may
 * remove it, and it is made again on the next read.
 *
 * This doesn't go through the inference queue: a reader turning pages mustn't wait behind a page being translated,
 * and libvips runs the encode on its own threads.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { childLogger } from "@/lib/logger";
import sharp from "@/lib/sharp";
import { pageDir } from "@/stores/page-store";
import type { ReaderSize } from "@/shared/reader-sizes";

const log = childLogger("reader-images");

/**
 * Lossy at 80. On seven published pages (about 1100 × 1600) the page at its own width came to 30% of the PNG and at
 * 720 wide to 14%, with no loss visible in screentone or lettering side by side; 85 cost 11% more for nothing seen.
 */
const WEBP_QUALITY = 80;

/** A variant on disk, and the tag that names this exact image for `ETag`. */
export interface ReaderImage {
  file: string;
  etag: string;
}

const cacheDir = (pageId: string): string => join(pageDir(pageId), "reader");

/** Variants being written right now, so two requests for the same one share a single encode. */
const pending = new Map<string, Promise<ReaderImage>>();

/**
 * The variant of `source` at `size` for this page, made if it isn't on disk yet.
 *
 * @param pageId the page the image belongs to; its folder holds the cache
 * @param source the file the reader is served for this page (`pageImagePath`)
 * @param size a width from READER_WIDTHS, or "full" for the page's own width
 */
export async function readerImage(pageId: string, source: string, size: ReaderSize): Promise<ReaderImage> {
  const info = await stat(source);
  // Which file, which version of it, and which size: a change to any of them is a different image
  const origin = `${basename(source, ".png")}-${Math.trunc(info.mtimeMs).toString(36)}-${info.size.toString(36)}`;
  const tag = `${origin}-${size}`;
  const file = join(cacheDir(pageId), `${tag}.webp`);
  const image = { file, etag: `"${tag}"` };
  if (existsSync(file)) return image;

  const key = `${pageId}/${tag}`;
  const running = pending.get(key);
  if (running) return running;
  const made = encode(pageId, source, size, origin, image).finally(() => pending.delete(key));
  pending.set(key, made);
  return made;
}

async function encode(pageId: string, source: string, size: ReaderSize, origin: string, image: ReaderImage): Promise<ReaderImage> {
  const started = performance.now();
  await mkdir(cacheDir(pageId), { recursive: true });
  let pipeline = sharp(source);
  // Never enlarged: a page narrower than the width asked for is served at its own
  if (size !== "full") pipeline = pipeline.resize({ width: Number(size), withoutEnlargement: true });
  // Written beside and renamed into place, so a reader never gets half a file and a failed encode leaves nothing
  const partial = `${image.file}.${process.pid}.${crypto.randomUUID()}.part`;
  try {
    await pipeline.webp({ quality: WEBP_QUALITY }).toFile(partial);
    await rename(partial, image.file);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
  log.debug({ pageId, size, ms: Math.round(performance.now() - started) }, "Made a reader image");
  await pruneOtherVersions(pageId, origin);
  return image;
}

/** Variants of the original are named after it; every other source is a published snapshot, named by its revision. */
const fromOriginal = (name: string): boolean => name.startsWith("original-");

/**
 * Removes variants made from an earlier version of the page's image — a publish since, or a replaced original. Those
 * can't be asked for again: their tag no longer matches anything the page serves.
 *
 * The original and the published page are served side by side (a reader switching between them), so each only
 * replaces its own kind: making the original's variants must not throw away the translation's, or the two would
 * take turns deleting each other.
 */
async function pruneOtherVersions(pageId: string, origin: string): Promise<void> {
  const original = fromOriginal(origin);
  try {
    for (const name of await readdir(cacheDir(pageId))) {
      // Leftover parts of an encode that is still running are another request's business
      if (!name.endsWith(".webp") || name.startsWith(`${origin}-`) || fromOriginal(name) !== original) continue;
      await rm(join(cacheDir(pageId), name), { force: true });
    }
  } catch (err) {
    // Only disk space is at stake; the next new variant tries again
    log.warn({ err, pageId }, "Couldn't remove old reader images");
  }
}
