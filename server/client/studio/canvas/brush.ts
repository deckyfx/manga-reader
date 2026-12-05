/**
 * Geometry the canvas's round brushes share (the mask brush and the retouch brushes): how far a stroke reaches, and
 * where the clone brush copies from. Pure, so it is tested without a canvas.
 */
import type { PageSize } from "./geometry";

/** A point in page pixels. */
export interface Point {
  x: number;
  y: number;
}

/** A box in page pixels. */
export interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/**
 * The whole pixels a stroke of `size` through points from `min` to `max` can have touched: its extremes grown by the
 * brush's radius and a little for anti-aliasing, clipped to the page. Never empty, even for a stroke off the page.
 */
export function strokeBounds(min: Point, max: Point, size: number, page: PageSize): Area {
  const pad = Math.ceil(size / 2) + 2;
  const x = clamp(Math.floor(min.x - pad), 0, page.width - 1);
  const y = clamp(Math.floor(min.y - pad), 0, page.height - 1);
  return {
    x,
    y,
    w: clamp(Math.ceil(max.x + pad) - x, 1, page.width - x),
    h: clamp(Math.ceil(max.y + pad) - y, 1, page.height - y),
  };
}

/**
 * Where the clone brush copies from, as in an image editor's clone stamp with "aligned" on. Alt+click picks a source
 * point; the first stroke after it fixes the distance from the brush to the source, and every stroke keeps that
 * distance until another source is picked — so strokes painted in pieces still copy one continuous piece of the page.
 */
export class CloneAim {
  private source: Point | null = null;
  private offset: Point | null = null;

  /** Picks a new source; the next stroke measures its distance from it. */
  pick(point: Point): void {
    this.source = { ...point };
    this.offset = null;
  }

  /** Whether a source has been picked, so the brush can paint. */
  get ready(): boolean {
    return this.source !== null;
  }

  /** The distance from the brush to what it copies, for a stroke starting at `point`; null with no source picked. */
  start(point: Point): Point | null {
    if (!this.source) return null;
    this.offset ??= { x: this.source.x - point.x, y: this.source.y - point.y };
    return { ...this.offset };
  }

  /** Where to mark the source for the brush at `point`: the picked point until a stroke fixes the distance. */
  marker(point: Point): Point | null {
    if (this.offset) return { x: point.x + this.offset.x, y: point.y + this.offset.y };
    return this.source ? { ...this.source } : null;
  }
}
