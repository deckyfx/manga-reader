/** Colours as the cleaning stages compare them, on raw RGB buffers (three bytes a pixel). */

/**
 * How far a pixel's colour is from `colour`: the largest difference on any one channel. On a grey page that is the
 * brightness difference; on a colour page, red and green of the same brightness are as far apart as they look.
 */
export const colourDistance = (rgb: Buffer, p: number, colour: readonly number[]): number =>
  Math.max(Math.abs(rgb[p * 3]! - colour[0]!), Math.abs(rgb[p * 3 + 1]! - colour[1]!), Math.abs(rgb[p * 3 + 2]! - colour[2]!));

/** The per-channel median colour of these pixels (black when there are none). */
export function medianColour(rgb: Buffer, pixels: readonly number[]): [number, number, number] {
  const channel = (c: number): number => {
    const values = Uint8Array.from(pixels, (p) => rgb[p * 3 + c]!).sort();
    return values[Math.floor(values.length / 2)] ?? 0;
  };
  return [channel(0), channel(1), channel(2)];
}
