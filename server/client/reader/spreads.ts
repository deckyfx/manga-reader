/**
 * Which pages are shown together in double-page mode. Browser-safe and free of React, so it is tested directly.
 */

/** What pairing needs to know about a page. */
export interface PageShape {
  width: number;
  height: number;
}

/** A page wider than it is tall is a spread already, drawn across two pages, and is shown by itself. */
export const isWide = (page: PageShape): boolean => page.width > page.height;

/**
 * The chapter's pages grouped as they are shown side by side, as indexes in reading order: pairs, with a wide page
 * always alone, and the page before a wide one alone when it has nobody to pair with.
 *
 * `firstAlone` shows the first page by itself, which is how a chapter opening on a title page or cover pairs its
 * spreads correctly; turning it off moves every later pair along by one, for the chapters that don't.
 *
 * Pairing starts again after a wide page, so one spread scanned as a single image doesn't shift every pair after it.
 */
export function pairPages(pages: readonly PageShape[], firstAlone: boolean): number[][] {
  const spreads: number[][] = [];
  let i = 0;
  if (firstAlone && pages.length > 0) {
    spreads.push([0]);
    i = 1;
  }
  while (i < pages.length) {
    const next = pages[i + 1];
    if (isWide(pages[i]!) || next === undefined || isWide(next)) {
      spreads.push([i]);
      i += 1;
    } else {
      spreads.push([i, i + 1]);
      i += 2;
    }
  }
  return spreads;
}

/** Which spread holds this page (an index into `pairPages`'s answer); 0 when none does. */
export function spreadOf(spreads: readonly number[][], pageIndex: number): number {
  const found = spreads.findIndex((spread) => spread.includes(pageIndex));
  return found === -1 ? 0 : found;
}

/**
 * The pages worth fetching before they are needed: `ahead` pages after the ones on screen, in reading order, and
 * `behind` before them, nearest first. Pages outside the chapter are left out.
 */
export function pagesToPreload(shown: readonly number[], pageCount: number, ahead = 3, behind = 1): number[] {
  if (shown.length === 0) return [];
  const last = Math.max(...shown);
  const first = Math.min(...shown);
  const after = Array.from({ length: ahead }, (_, k) => last + 1 + k).filter((index) => index < pageCount);
  const before = Array.from({ length: behind }, (_, k) => first - 1 - k).filter((index) => index >= 0);
  return [...after, ...before];
}
