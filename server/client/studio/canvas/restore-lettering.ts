/**
 * How a deleted region's lettering comes back on undo. Its named style is named again when the page may still use it;
 * otherwise — the style was deleted since, or belongs to the workspace a copied page came from, which the server
 * refuses for a new block — its look comes back as the block's own, so the lettering is the same either way.
 */
import type { TextStyle } from "../../api";
import { bakeStyle, type StyleLook } from "../../../src/shared/text-styles";

/** What the deleted region was lettered with: its own style, and its named style and that style's look then. */
export interface DeletedLettering {
  style: TextStyle | null;
  styleId: number | null;
  /** The named style's look when the region was deleted; undefined without one. */
  look: StyleLook | undefined;
}

/** The lettering to restore with: the style named again if `assignable`, else its look kept as the block's own. */
export function restoredLettering(deleted: DeletedLettering, assignable: boolean): { style: TextStyle | null; style_id: number | null } {
  if (deleted.styleId === null || assignable) return { style: deleted.style, style_id: deleted.styleId };
  return { style: bakeStyle(deleted.look, deleted.style), style_id: null };
}
