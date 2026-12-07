/**
 * The sizes the reader's page images come in (`/read/api/pages/:id/image?w=`), shared by the server that makes them
 * and the page that asks for them through `srcset`.
 */

/** The widths a page is offered at besides its own, by the name a request uses for each. */
const WIDTHS = [
  { size: "720", width: 720 },
  { size: "1080", width: 1080 },
  { size: "1600", width: 1600 },
] as const;

/** What a request may ask for: one of the widths, or the page at its own size. */
export const READER_SIZES = [...WIDTHS.map((entry) => entry.size), "full"] as const;
export type ReaderSize = (typeof WIDTHS)[number]["size"] | "full";

/** Whether a request's `w` is one of the sizes offered. */
export const isReaderSize = (value: string): value is ReaderSize => READER_SIZES.some((size) => size === value);

/** WebP can't be wider or taller than this; a long strip page can be. */
export const WEBP_MAX_DIMENSION = 16383;

/** The size a page of `width` × `height` comes out at when asked for `size`: never enlarged, proportions kept. */
export function readerOutputSize(width: number, height: number, size: ReaderSize): { width: number; height: number } {
  const wanted = size === "full" ? width : Math.min(width, WIDTHS.find((entry) => entry.size === size)!.width);
  return { width: wanted, height: Math.max(1, Math.round((height * wanted) / width)) };
}

/** Whether a page of this size can be had as a WebP at `size`, or is past what WebP can hold and comes as it is stored. */
export function fitsWebp(width: number, height: number, size: ReaderSize): boolean {
  const out = readerOutputSize(width, height, size);
  return out.width <= WEBP_MAX_DIMENSION && out.height <= WEBP_MAX_DIMENSION;
}

/**
 * The WebP sizes worth offering for a page of this size, with the width each one comes out at: the widths narrower than
 * the page, then the page at its own width — leaving out any WebP can't hold. A width within a tenth of the page's own
 * would be the same download twice, so it is left out while the page's own width is offered, and kept when that is too
 * tall for WebP (an 800 × 18000 strip page still has a 720-wide WebP). None at all means the page is read from the
 * stored image.
 */
export function readerSizesFor(width: number, height: number): { size: ReaderSize; width: number }[] {
  if (!(width > 0 && height > 0)) return [];
  const fullFits = fitsWebp(width, height, "full");
  const narrower = WIDTHS.filter((entry) => entry.width < (fullFits ? width * 0.9 : width) && fitsWebp(width, height, entry.size));
  return [...narrower, ...(fullFits ? [{ size: "full" as const, width }] : [])];
}
