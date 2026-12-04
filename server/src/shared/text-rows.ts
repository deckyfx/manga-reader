/**
 * The rows a block of text would take in its area, at one size and number of lines. Worked out as they are asked for,
 * and remembered: every way of breaking the text is tried in the same ones.
 */

/** Row-wise free span through the interior's centre column, plus its centroid. */
export interface AreaGeometry {
  left: Int32Array;
  right: Int32Array;
  cx: number;
  cy: number;
  width: number;
  height: number;
  /** Proportions of the interior itself, and how much of its own extent it fills: the margin around it isn't part of it. */
  aspect: number;
  fill: number;
}

/** Where a given number of lines would go: centred on the area, and the span free along each of them. */
export interface Frame {
  top: number;
  lineHeight: number;
  left: number[];
  right: number[];
  /** The width free along each row at the size words are measured at. */
  room: number[];
}

interface Span {
  left: number;
  right: number;
}

export class TextRows {
  private readonly widest: number;
  private readonly frames = new Map<number, (Frame | null)[]>();
  /** The free span of a row by where it starts. Two more lines are the same rows with one above and one below. */
  private readonly spans = new Map<number, Map<number, Span>>();

  /** `spacing` is the line height as a multiple of the size; words are measured at `measuredAt`. */
  constructor(private readonly area: AreaGeometry, private readonly spacing: number, private readonly measuredAt: number) {
    this.widest = area.left.reduce((widest, left, y) => Math.max(widest, area.right[y] - left), 0);
  }

  /**
   * The frames text could use at this size, fewest lines first: no more lines than it has `pieces` to put on them, and
   * no fewer than its `width` (as measured, without the spaces) would fill in the widest part of the area.
   */
  *for(size: number, pieces: number, width: number): Generator<Frame> {
    if (this.widest === 0) return;
    // A hair less, so that a width that fits exactly isn't given another line by the last digit
    const least = Math.max(1, Math.ceil((width * size) / this.measuredAt / this.widest - 1e-6));
    const most = Math.min(pieces, Math.floor(this.area.height / this.lineHeight(size)));
    for (let count = least; count <= most; count++) {
      const frame = this.at(size, count);
      if (frame) yield frame;
    }
  }

  /** The frame of `count` lines at this size; null when one of them has no room. */
  at(size: number, count: number): Frame | null {
    let known = this.frames.get(size);
    if (!known) this.frames.set(size, known = []);
    // Null is an answer too, so only what was never asked is worked out
    if (known[count] === undefined) known[count] = this.build(size, count);
    return known[count];
  }

  private lineHeight(size: number): number {
    return Math.max(1, Math.round(size * this.spacing));
  }

  private build(size: number, count: number): Frame | null {
    const { cy, height } = this.area;
    const lineHeight = this.lineHeight(size);
    const top = Math.round(cy - (count * lineHeight) / 2);
    if (top < 0 || top + count * lineHeight > height) return null;
    const frame: Frame = { top, lineHeight, left: [], right: [], room: [] };
    for (let row = 0; row < count; row++) {
      const { left, right } = this.span(top + row * lineHeight, lineHeight);
      if (right <= left) return null;
      frame.left.push(left);
      frame.right.push(right);
      frame.room.push(((right - left) * this.measuredAt) / size);
    }
    return frame;
  }

  /** The narrowest span along a row. */
  private span(y: number, lineHeight: number): Span {
    let known = this.spans.get(lineHeight);
    if (!known) this.spans.set(lineHeight, known = new Map());
    let span = known.get(y);
    if (!span) {
      span = { left: 0, right: this.area.width };
      for (let at = y; at < y + lineHeight; at++) {
        span.left = Math.max(span.left, this.area.left[at]);
        span.right = Math.min(span.right, this.area.right[at]);
      }
      known.set(y, span);
    }
    return span;
  }
}
