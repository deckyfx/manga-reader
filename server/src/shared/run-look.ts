/**
 * How one run of a block's text is drawn (see `rich-text.ts`): a face, a size against the block's, and the bold or
 * slant drawn over the face where its family has no such face. Measuring and drawing both go through here, so a line is
 * as wide as what ends up on the page. Browser-safe.
 */
import { Path } from "opentype.js";
import { transform, type LetteringFace } from "./lettering-face";

/** Faux bold: an outline this share of the size wide, drawn in the fill colour round the glyphs. */
export const FAUX_BOLD = 0.05;
/** Faux italic: the slant of a true italic, about 12 degrees. */
export const FAUX_SLANT = 0.21;

export class RunLook {
  /** `embolden` and `slant` are what is drawn over the face; a plain run has neither and a scale of 1. */
  constructor(readonly face: LetteringFace, readonly scale: number, readonly embolden: boolean, readonly slant: boolean) {}

  /** Width of the faux bold outline at the block's `size`; 0 for a run that has none. */
  boldWidth(size: number): number {
    return this.embolden ? FAUX_BOLD * size * this.scale : 0;
  }

  /**
   * Width of `forms` at the block's `size`. A faux bold letter takes its outline's width more room, or its neighbours
   * would run into it.
   */
  advance(forms: string, size: number): number {
    const width = this.face.advance(forms, size * this.scale);
    return this.embolden ? width + this.boldWidth(size) * [...forms].length : width;
  }

  /** Outline of `forms` from a left edge and baseline at the block's `size`, slanted about the baseline when faux italic. */
  path(forms: string, x: number, baseline: number, size: number): Path {
    const drawn = size * this.scale;
    let path: Path;
    if (!this.embolden) path = this.face.path(forms, x, baseline, drawn);
    else {
      // Letter by letter, each moved over by half its outline and followed by the other half
      path = new Path();
      const extra = this.boldWidth(size);
      let pen = x;
      for (const char of forms) {
        path.commands.push(...this.face.path(char, pen + extra / 2, baseline, drawn).commands);
        pen += this.face.advance(char, drawn) + extra;
      }
    }
    if (this.slant) path.commands = transform(path.commands, (px, py) => [px + (baseline - py) * FAUX_SLANT, py]);
    return path;
  }
}
