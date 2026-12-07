/**
 * The addresses a reader page is fetched from: WebP at the sizes the server offers, for the browser to choose from
 * with `srcset` and `sizes`.
 */
import { readerSizesFor } from "../../src/shared/reader-sizes";
import { readPageImageUrl } from "../api";

/** What an image needs to know about a page to be fetched at the right size. */
export interface SizedPage {
  id: string;
  width: number;
  height: number;
  revision: number;
  updated_at: string;
}

export interface PageSources {
  src: string;
  srcSet?: string;
}

/** The version the address carries, so a new publish is a new address. */
const versionOf = (page: SizedPage): string => `${page.revision}-${page.updated_at}`;

/** What deciding between the translation and the original needs to know about a page. */
export interface ComparablePage {
  /** Readers are served a translation of it, rather than the original anyway. */
  has_result: boolean;
  /** The original is still kept. */
  has_original: boolean;
}

/**
 * Whether a page is drawn from its original: when the reader asked for originals and there is a translation to
 * switch away from. A page that is only its original already is the same either way, and one whose original was
 * deleted stays translated rather than going blank.
 */
export const drawsOriginal = (page: ComparablePage, originals: boolean): boolean => originals && page.has_result && page.has_original;

/**
 * `src` and `srcSet` for a page, or for its original. A page whose size isn't known gets the stored PNG alone, as
 * before: a width descriptor that isn't the image's would make the browser pick the wrong one. So does a page no WebP
 * can hold (a long strip page); one that only some sizes can hold is offered those.
 */
export function pageSources(page: SizedPage, original = false): PageSources {
  const version = versionOf(page);
  const base = `${readPageImageUrl(page.id, version)}${original ? "&src=original" : ""}`;
  const offers = readerSizesFor(page.width, page.height);
  if (offers.length === 0) return { src: base };
  const srcSet = offers.map((offer) => `${base}&w=${offer.size} ${offer.width}w`).join(", ");
  // The fallback for a browser without srcset: the smallest that is still a whole reading size
  const fallback = offers.find((offer) => offer.width >= 1080) ?? offers[offers.length - 1]!;
  return { src: `${base}&w=${fallback.size}`, srcSet };
}

/** The `sizes` attribute for an image drawn this wide, in CSS pixels. */
export const sizesFor = (width: number): string => `${Math.max(1, Math.round(width))}px`;
