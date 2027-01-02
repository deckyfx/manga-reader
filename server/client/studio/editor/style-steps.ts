/**
 * The editor's lettering shortcuts, as rules on a block's own style: orientation (Ctrl/⌘ + ← / →) and text size
 * (Ctrl/⌘ + Plus / Minus), each setting what the Lettering form would.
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

/**
 * The size shortcut's step: the block's text `by` pixels larger (or smaller), within `min`–`max`. The size it starts
 * from is the one set (the block's, else its style's), else `lettered`, the automatic size it is drawn at now; with
 * none of them there is nothing to size and the style stays as it is (`size` null). A size equal to the style's is
 * left unset, so the block goes on following its style.
 */
export function sizeStep(
  own: TextStyle | null,
  base: StyleLook | null | undefined,
  lettered: number | null,
  by: number,
  min: number,
  max: number,
): { style: TextStyle | null; size: number | null } {
  const from = resolveStyle(base, own).font_size ?? (lettered === null ? null : Math.round(lettered));
  if (from === null) return { style: own, size: null };
  const size = Math.min(max, Math.max(min, from + by));
  const style = compactStyle({ ...(own ?? {}), ...lookOverride({ font_size: size }, base ?? null) });
  return { style, size };
}
