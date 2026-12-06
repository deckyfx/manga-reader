/**
 * The retouch layer and patches of the cleaned page: what the Studio's brushes leave behind.
 *
 * - `retouch.png` is a page-size RGBA layer drawn over the latest cleaned page: transparent where nobody painted,
 *   pixels copied by the clone brush or brought back from the original by the restore brush elsewhere. It is kept as
 *   pixels rather than as strokes because a clone copies what the page looked like when it was painted: replaying the
 *   stroke against a page cleaned again since would copy something else. The render composites it before lettering,
 *   and only detecting the page again removes it, so cleaning again keeps it.
 * - The remove brush cleans the latest cleaned page itself, through the area re-clean; what it changed comes back as a
 *   patch (the pixels before and after), so the Studio can undo and redo it without running the inpainter again.
 */
import sharp from "@/lib/sharp";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Box } from "@/lib/mask";

/** The retouch layer's file in a page folder. */
export const RETOUCH_FILE = "retouch.png";

/** The cleaned page the render letters on: the sound-effect pass when there is one, otherwise the text pass. */
export function latestCleaned(dir: string): "clean-sfx.png" | "clean-text.png" {
  return existsSync(join(dir, "clean-sfx.png")) ? "clean-sfx.png" : "clean-text.png";
}

/** A box of a page, in whole pixels. */
export interface PixelBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Raw pixels of a page, `channels` bytes each. */
export interface RawImage {
  data: Buffer;
  width: number;
  height: number;
  channels: number;
}

/** The smallest box holding every pixel that differs between two images of the same size, or null when none does. */
export function changedBox(before: RawImage, after: RawImage): PixelBox | null {
  const { width, height, channels } = before;
  if (after.width !== width || after.height !== height || after.channels !== channels) throw new Error("images differ in size");
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width * channels;
    for (let x = 0; x < width; x++) {
      const p = row + x * channels;
      let same = true;
      for (let c = 0; c < channels; c++) {
        if (before.data[p + c] !== after.data[p + c]) {
          same = false;
          break;
        }
      }
      if (same) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return maxX < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** The pixels of `box`, as raw bytes in the image's own channels. */
export function cropRaw(image: RawImage, box: PixelBox): Buffer {
  const { width, channels } = image;
  const out = Buffer.alloc(box.w * box.h * channels);
  for (let y = 0; y < box.h; y++) {
    const from = ((box.y + y) * width + box.x) * channels;
    image.data.copy(out, y * box.w * channels, from, from + box.w * channels);
  }
  return out;
}

/** Writes `patch` (raw bytes of a box, in the image's channels) into the image at the box. */
export function pasteRaw(image: RawImage, box: PixelBox, patch: Buffer): void {
  const { width, channels } = image;
  for (let y = 0; y < box.h; y++) {
    patch.copy(image.data, ((box.y + y) * width + box.x) * channels, y * box.w * channels, (y + 1) * box.w * channels);
  }
}

/** Reads an image file or buffer as raw pixels: RGB, or RGBA with `alpha`. */
export async function readRaw(input: string | Buffer, alpha = false): Promise<RawImage> {
  const image = sharp(input).toColourspace("srgb");
  const { data, info } = await (alpha ? image.ensureAlpha() : image.removeAlpha()).raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

/** A PNG data URL of raw pixels. */
async function pngDataUrl(data: Buffer, width: number, height: number, channels: 3 | 4): Promise<string> {
  const png = await sharp(data, { raw: { width, height, channels } }).png().toBuffer();
  return `data:image/png;base64,${png.toString("base64")}`;
}

/** What a change to the cleaned page did to it: the box it touched and its pixels before and after, as PNG data URLs. */
export interface CleanPatch extends PixelBox {
  before: string;
  after: string;
}

/** The patch between two RGB versions of the cleaned page, or null when they are the same. */
export async function cleanPatch(before: RawImage, after: RawImage): Promise<CleanPatch | null> {
  const box = changedBox(before, after);
  if (!box) return null;
  return {
    ...box,
    before: await pngDataUrl(cropRaw(before, box), box.w, box.h, 3),
    after: await pngDataUrl(cropRaw(after, box), box.w, box.h, 3),
  };
}

/** How many bytes a base64 string, or a data URL holding one, decodes to. */
export function decodedBytes(data: string): number {
  const base64 = data.slice(data.indexOf(",") + 1);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * The patch as a re-clean hands it back for undo, unless either side is larger than `limit` bytes: an undo sends it
 * back, and a side over the limit would be refused then. Such a change has no patch, and says it is too large.
 */
export function undoablePatch(patch: CleanPatch | null, limit: number): { patch: CleanPatch | null; tooLarge: boolean } {
  if (patch && (decodedBytes(patch.before) > limit || decodedBytes(patch.after) > limit)) return { patch: null, tooLarge: true };
  return { patch, tooLarge: false };
}

/** Whether an image's pixels are all fully transparent. */
function allClear(image: RawImage): boolean {
  for (let i = 3; i < image.data.length; i += 4) if (image.data[i] !== 0) return false;
  return true;
}

/**
 * Replaces the retouch layer's pixels inside the patch's box with the patch (transparency included, so painting
 * transparent pixels takes a stroke back off). A layer left with nothing on it is deleted, so an untouched page has no
 * file. Returns whether the layer still holds anything.
 */
export async function writeRetouch(dir: string, page: { width: number; height: number }, at: { x: number; y: number }, patch: Buffer): Promise<boolean> {
  const file = join(dir, RETOUCH_FILE);
  const piece = await readRaw(patch, true);
  const layer: RawImage = existsSync(file)
    ? await readRaw(file, true)
    : { data: Buffer.alloc(page.width * page.height * 4), width: page.width, height: page.height, channels: 4 };
  if (layer.width !== page.width || layer.height !== page.height) throw new Error(`${RETOUCH_FILE} size does not match the page`);
  pasteRaw(layer, { x: at.x, y: at.y, w: piece.width, h: piece.height }, piece.data);
  if (allClear(layer)) {
    await rm(file, { force: true });
    return false;
  }
  await sharp(layer.data, { raw: { width: layer.width, height: layer.height, channels: 4 } }).png().toFile(file);
  return true;
}

/** The cleaned page with the retouch layer drawn over it (the page as given when there is no layer), as a PNG. */
export async function withRetouch(dir: string, cleaned: Buffer): Promise<Buffer> {
  const file = join(dir, RETOUCH_FILE);
  if (!existsSync(file)) return cleaned;
  return sharp(cleaned).composite([{ input: file, left: 0, top: 0 }]).png().toBuffer();
}

/** Whether a box lies inside a page. */
export const insidePage = (box: Box, page: { width: number; height: number }): boolean =>
  box.x >= 0 && box.y >= 0 && box.x + box.w <= page.width && box.y + box.h <= page.height;
