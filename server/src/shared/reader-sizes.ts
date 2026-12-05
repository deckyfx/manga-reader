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

/**
 * The sizes worth offering for a page this wide, with the width each one comes out at: the widths clearly narrower
 * than the page (one within a tenth of it would be the same download twice), then the page at its own width.
 */
export function readerSizesFor(pageWidth: number): { size: ReaderSize; width: number }[] {
  return [...WIDTHS.filter((entry) => entry.width < pageWidth * 0.9), { size: "full", width: pageWidth }];
}
