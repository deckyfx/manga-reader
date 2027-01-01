/**
 * The orientation shortcut's step (Ctrl/⌘ + ← / →): the block's own style with its orientation turned to the next one
 * (or the previous), Auto → Horizontal → Sideways → Stacked → Auto, as the Lettering form would set it.
 */
import type { TextStyle } from "../../api";
import { lookOverride, resolveStyle, type StyleLook } from "../../../src/shared/text-styles";
import { ORIENTATIONS, type Orientation } from "../../../src/shared/typeset";
import { compactStyle } from "./StyleEditor";

/**
 * `own` is the block's style and `base` its named style's look (none without one). The orientation shown now is the
 * block's, else the style's, else Auto. One equal to what the block would have anyway is left unset, so the block
 * goes on following its style there; the result is null when nothing is left set (automatic lettering).
 */
export function orientationStep(own: TextStyle | null, base: StyleLook | null | undefined, step: 1 | -1): { style: TextStyle | null; orientation: Orientation } {
  const now: Orientation = resolveStyle(base, own).orientation ?? "auto";
  const orientation = ORIENTATIONS[(ORIENTATIONS.indexOf(now) + step + ORIENTATIONS.length) % ORIENTATIONS.length]!;
  const style = compactStyle({ ...(own ?? {}), ...lookOverride({ orientation }, base ?? null) });
  return { style, orientation };
}
