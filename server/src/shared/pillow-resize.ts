/**
 * Pillow's resize, pixel for pixel.
 *
 * The OCR models were trained on crops Pillow resized, and sharp's resize is not the same thing: libvips places and
 * weighs its samples differently when it enlarges, and most text crops are smaller than what the model looks at. On
 * the same crops the two differ by 6 levels in 255 on average and by over 100 at a stroke's edge — enough to change
 * a reading. So the crop is decoded with sharp and resized here, with the arithmetic of Pillow's Resample.c: the
 * same filters, widened when reducing, in the same 22-bit fixed point, across and then down. That is every Pillow
 * up to 11 exactly; 13 goes down first when that is the direction that shrinks, which differs by the rounding between.
 */

/** The two filters the models ask for, by Pillow's names. */
export type PillowFilter = "bilinear" | "bicubic";

/** Pixels as rows of interleaved channels, the way sharp's `raw()` gives them. */
export interface RawPixels {
  data: Uint8Array;
  width: number;
  height: number;
  channels: number;
}

/** Pillow's PRECISION_BITS: what is left of 32 once 8 bits hold the pixel and 2 hold the overshoot. */
const PRECISION = 22;

const FILTERS: Record<PillowFilter, { support: number; weight: (x: number) => number }> = {
  bilinear: { support: 1, weight: (x) => Math.max(0, 1 - Math.abs(x)) },
  bicubic: {
    support: 2,
    // Catmull-Rom's a = -0.5, as Pillow has it (OpenCV and PyTorch use -0.75)
    weight: (x) => {
      const d = Math.abs(x);
      if (d < 1) return (1.5 * d - 2.5) * d * d + 1;
      if (d < 2) return ((-0.5 * d + 2.5) * d - 4) * d + 2;
      return 0;
    },
  },
};

/** For each output position: where its input samples start, how many there are, and their fixed-point weights. */
interface Coefficients {
  starts: Int32Array;
  counts: Int32Array;
  weights: Int32Array;
  stride: number;
}

function coefficients(from: number, to: number, filter: PillowFilter): Coefficients {
  const { support: radius, weight } = FILTERS[filter];
  const scale = from / to;
  // Reducing widens the filter so every input pixel counts; enlarging leaves it at its own width
  const filterScale = Math.max(1, scale);
  const support = radius * filterScale;
  const stride = Math.ceil(support) * 2 + 1;
  const starts = new Int32Array(to);
  const counts = new Int32Array(to);
  const weights = new Int32Array(to * stride);
  const row = new Float64Array(stride);
  for (let out = 0; out < to; out++) {
    const centre = (out + 0.5) * scale;
    const start = Math.max(0, Math.trunc(centre - support + 0.5));
    const count = Math.min(from, Math.trunc(centre + support + 0.5)) - start;
    let total = 0;
    for (let i = 0; i < count; i++) {
      row[i] = weight((i + start - centre + 0.5) / filterScale);
      total += row[i]!;
    }
    for (let i = 0; i < count; i++) {
      const fixed = (row[i]! / total) * (1 << PRECISION);
      weights[out * stride + i] = Math.trunc(fixed < 0 ? fixed - 0.5 : fixed + 0.5);
    }
    starts[out] = start;
    counts[out] = count;
  }
  return { starts, counts, weights, stride };
}

/** One pass along rows (`step` = channels) or down columns (`step` = a row's bytes). */
function resample(
  source: Uint8Array, target: Uint8Array, along: Coefficients, length: number,
  lines: number, sourceLine: number, targetLine: number, sourceStep: number, targetStep: number,
): void {
  const { starts, counts, weights, stride } = along;
  for (let line = 0; line < lines; line++) {
    for (let out = 0; out < length; out++) {
      let sum = 1 << (PRECISION - 1);
      let at = line * sourceLine + starts[out]! * sourceStep;
      const first = out * stride;
      for (let k = first; k < first + counts[out]!; k++, at += sourceStep) sum += source[at]! * weights[k]!;
      const value = sum >> PRECISION;
      target[line * targetLine + out * targetStep] = value < 0 ? 0 : value > 255 ? 255 : value;
    }
  }
}

/** Resizes to exactly `width` × `height`, as `Image.resize((width, height), filter)` would. */
export function pillowResize(image: RawPixels, width: number, height: number, filter: PillowFilter): RawPixels {
  const { channels } = image;
  let { data } = image;
  if (width !== image.width) {
    const across = coefficients(image.width, width, filter);
    const target = new Uint8Array(width * image.height * channels);
    for (let c = 0; c < channels; c++) {
      resample(data.subarray(c), target.subarray(c), across, width, image.height, image.width * channels, width * channels, channels, channels);
    }
    data = target;
  }
  if (height !== image.height) {
    const down = coefficients(image.height, height, filter);
    const target = new Uint8Array(width * height * channels);
    // Every byte of a row is its own column here, whichever channel it belongs to
    resample(data, target, down, height, width * channels, 1, 1, width * channels, width * channels);
    data = target;
  }
  return { data, width, height, channels };
}
