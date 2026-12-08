/**
 * Which blocks a page letters and where, from what is stored with them: the text area the server last found (moved by
 * the style's offset), or the explicit text box, or — for a block not placed yet — its own region. The Studio's live
 * preview and the checks before publishing both start here, so they judge the same lettering. Browser-safe.
 */
import { areaFromStored, rectArea, shiftArea, type Box, type StoredArea, type TextArea, type TextStyle, type TypesetEntry } from "./typeset";
import { resolveStyle, type StyleLook } from "./text-styles";

/** What a block needs to be lettered: its region, its texts, its style and its stored text area. */
export interface LetteredBlock extends Box {
  id: number;
  kind: string;
  include: boolean;
  source_text: string | null;
  translated_text: string | null;
  style?: TextStyle | null;
  /** The look of the named style it is lettered in, when it has one (as the server reads a page's blocks). */
  named_style?: StyleLook | null;
  area?: StoredArea | null;
}

/** One block ready to typeset. */
export interface PlannedBlock<B extends LetteredBlock> {
  block: B;
  kind: "text" | "sfx";
  style: TextStyle;
  area: TextArea;
  /** The found area before any offset (or the region, when there is none). */
  baseBox: Box;
  /** The server has found its area, or it has an explicit box; otherwise it stands in its own region. */
  placed: boolean;
  entry: TypesetEntry;
}

/**
 * The blocks that carry lettering — text and sound-effect regions with a translation — with the area each goes in and
 * the entry the typesetter takes. Only a text block left in the cleaning has its original lettering measured for
 * emphasis: the burn skips the others, so they mustn't move the page's typical size. A block is lettered in its named
 * style's look with its own style over it; `styleOf` says how to find that where the blocks don't carry the look (the
 * Studio's page detail names the style, and lists the workspace's looks beside the blocks).
 */
export function planLettering<B extends LetteredBlock>(
  blocks: readonly B[],
  styleOf: (block: B) => TextStyle = (block) => resolveStyle(block.named_style, block.style),
): PlannedBlock<B>[] {
  return blocks.flatMap((block) => {
    if ((block.kind !== "text" && block.kind !== "sfx") || !block.translated_text?.trim()) return [];
    const kind = block.kind;
    const style = styleOf(block);
    const stored = block.area ?? null;
    const baseBox = stored ? stored.bound : { x: block.x, y: block.y, w: block.w, h: block.h };
    const dark = stored?.dark ?? false;
    const area = style.box
      ? rectArea(style.box, dark)
      : shiftArea(stored ? areaFromStored(stored) : rectArea(baseBox, dark), style.offset);
    const entry: TypesetEntry = {
      id: block.id,
      text: block.translated_text,
      area,
      style,
      source: kind === "text" && block.include && block.source_text
        ? { box: { x: block.x, y: block.y, w: block.w, h: block.h }, text: block.source_text }
        : undefined,
    };
    return [{ block, kind, style, area, baseBox, placed: !!stored || !!style.box, entry }];
  });
}
