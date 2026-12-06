/**
 * A smooth colour surface fitted to pixels of an RGB buffer: per channel, the least-squares quadratic in x and y
 * (a + bx + cy + dx² + exy + fy²). A plane can't follow a vignette or a soft radial shading, and anything of a higher
 * order starts following the texture it is meant to tell apart from a gradient.
 *
 * Used by the cleaning's gradient fill (services/inpaint-service.ts) and by the self-check that measures it
 * (services/clean-check.ts).
 */

/** Terms of the quadratic: 1, u, v, u², uv, v². */
const TERMS = 6;

/** A fitted surface: the colour it predicts at any pixel of the buffer it was fitted on. */
export interface Surface {
  /** The predicted value of channel `c` (0–2) at pixel `p` (y · width + x), unclamped. */
  at(p: number, c: number): number;
  /** The predicted colour at pixel `p`, clamped and rounded to bytes. */
  colour(p: number): [number, number, number];
  /** How far pixel `p` of `rgb` is from the surface: the largest difference on any one channel. */
  distance(rgb: Buffer, p: number): number;
}

/**
 * The quadratic surface through `pixels` of `rgb` (`width` pixels a row) in the least-squares sense, or null when they
 * don't pin one down (too few, or all on a line). Coordinates are centred and scaled on the pixels' own extent, so the
 * equations stay well conditioned whatever the page size.
 */
export function fitSurface(rgb: Buffer, width: number, pixels: readonly number[]): Surface | null {
  if (pixels.length < TERMS * 2) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pixels) {
    const x = p % width, y = (p - x) / width;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, scale = Math.max(1, (x1 - x0) / 2, (y1 - y0) / 2);
  const terms = (p: number, out: Float64Array): void => {
    const x = p % width;
    const u = (x - cx) / scale, v = ((p - x) / width - cy) / scale;
    out[0] = 1; out[1] = u; out[2] = v; out[3] = u * u; out[4] = u * v; out[5] = v * v;
  };

  // Normal equations: AᵀA once, Aᵀb per channel
  const ata = new Float64Array(TERMS * TERMS);
  const atb = [new Float64Array(TERMS), new Float64Array(TERMS), new Float64Array(TERMS)];
  const row = new Float64Array(TERMS);
  for (const p of pixels) {
    terms(p, row);
    for (let i = 0; i < TERMS; i++) {
      for (let j = i; j < TERMS; j++) ata[i * TERMS + j]! += row[i]! * row[j]!;
      for (let c = 0; c < 3; c++) atb[c]![i]! += row[i]! * rgb[p * 3 + c]!;
    }
  }
  for (let i = 0; i < TERMS; i++) for (let j = 0; j < i; j++) ata[i * TERMS + j] = ata[j * TERMS + i]!;
  const coefficients = atb.map((b) => solve(ata, b));
  if (coefficients.some((k) => k === null)) return null;
  const k = coefficients as Float64Array[];

  const at = (p: number, c: number): number => {
    terms(p, row);
    let sum = 0;
    for (let i = 0; i < TERMS; i++) sum += k[c]![i]! * row[i]!;
    return sum;
  };
  const byte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));
  return {
    at,
    colour: (p) => [byte(at(p, 0)), byte(at(p, 1)), byte(at(p, 2))],
    distance: (source, p) =>
      Math.max(Math.abs(source[p * 3]! - at(p, 0)), Math.abs(source[p * 3 + 1]! - at(p, 1)), Math.abs(source[p * 3 + 2]! - at(p, 2))),
  };
}

/** `m` x = `b` by Gaussian elimination with partial pivoting; null when `m` is (near enough) singular. */
function solve(m: Float64Array, b: Float64Array): Float64Array | null {
  const n = b.length;
  const a = Float64Array.from(m), x = Float64Array.from(b);
  // What counts as zero, relative to the matrix's own size
  let largest = 0;
  for (const value of a) largest = Math.max(largest, Math.abs(value));
  const tiny = largest * 1e-10;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(a[r * n + col]!) > Math.abs(a[pivot * n + col]!)) pivot = r;
    if (Math.abs(a[pivot * n + col]!) <= tiny) return null;
    if (pivot !== col) {
      for (let j = 0; j < n; j++) [a[col * n + j], a[pivot * n + j]] = [a[pivot * n + j]!, a[col * n + j]!];
      [x[col], x[pivot]] = [x[pivot]!, x[col]!];
    }
    for (let r = col + 1; r < n; r++) {
      const f = a[r * n + col]! / a[col * n + col]!;
      if (f === 0) continue;
      for (let j = col; j < n; j++) a[r * n + j]! -= f * a[col * n + j]!;
      x[r]! -= f * x[col]!;
    }
  }
  for (let r = n - 1; r >= 0; r--) {
    let sum = x[r]!;
    for (let j = r + 1; j < n; j++) sum -= a[r * n + j]! * x[j]!;
    x[r] = sum / a[r * n + r]!;
  }
  return x;
}
