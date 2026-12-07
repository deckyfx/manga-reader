/**
 * Several blocks chosen at once: Shift- or Ctrl-click adds a block to the choice or takes it out, Shift-drag on empty
 * space chooses every block the rectangle touches, and a style, cleaning choice or deletion then applies to all of
 * them. Plain functions, so the rules can be tested without a canvas.
 *
 * One block chosen is the ordinary selection (`selected`), with its handles and lettering panel; two or more are
 * `picked`, and nothing is `selected` — a block's own editor would hide that the change goes to all of them.
 */
import type { StudioBlock, TextStyle } from "../../api";
import { compactStyle } from "../editor/StyleEditor";

/** What is chosen: one block, or several. Never both. */
export interface Picking {
  selected: number | null;
  picked: readonly number[];
}

/** The chosen ids as a Picking: none, one selected, or several picked (in the order they were chosen). */
export function asPicking(ids: readonly number[]): Picking {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { selected: null, picked: [] };
  if (unique.length === 1) return { selected: unique[0] ?? null, picked: [] };
  return { selected: null, picked: unique };
}

/** Adds `id` to what is chosen, or takes it out if it was. */
export function togglePick(current: Picking, id: number): Picking {
  const chosen = current.picked.length > 0 ? [...current.picked] : current.selected !== null ? [current.selected] : [];
  return asPicking(chosen.includes(id) ? chosen.filter((other) => other !== id) : [...chosen, id]);
}

/** Every block whose box the rectangle touches, in the page's block order. */
export function blocksInArea(blocks: readonly Pick<StudioBlock, "id" | "x" | "y" | "w" | "h">[], area: { x: number; y: number; w: number; h: number }): number[] {
  return blocks
    .filter((b) => b.x < area.x + area.w && b.x + b.w > area.x && b.y < area.y + area.h && b.y + b.h > area.y)
    .map((b) => b.id);
}

/**
 * A style change for several blocks: each keeps its own settings and takes the ones in `patch` (undefined puts that
 * setting back to automatic). A block whose style ends up empty is automatic (null).
 */
export function patchStyle(style: TextStyle | null, patch: Partial<TextStyle>): TextStyle | null {
  return compactStyle({ ...(style ?? {}), ...patch });
}
