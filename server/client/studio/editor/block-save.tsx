/**
 * How the side panel and the lettering panel save a block's text, cleaning choice or style: through the canvas while
 * it is open, so the edit lands on its undo stack (and undoing it is another edit, sent to the server like the first),
 * or straight to the server when it isn't (the Compare view has no canvas, and nothing to undo with).
 */
import { createContext, useContext } from "react";
import { getBlock, updateBlock, type BlockPatch, type StudioBlock, type StudioPageDetail, type TextStyle } from "../../api";
import { bakeStyle } from "../../../src/shared/text-styles";

/** How an edit shows on the undo stack. */
export interface EditStep {
  /** What Undo says it undoes. */
  label: string;
  /** Saves with the same key, one after another, are one step: see Command.merge. */
  merge?: string;
  mergeWithin?: number;
}

/** The block as the server has it, when an edit is worked out from it. */
export type StoredBlock = Awaited<ReturnType<typeof getBlock>>;

/**
 * An edit: the fields to save, or how to work them out from the block as it is when the save's turn comes (choosing a
 * named style keeps where the block's text sits, which an edit queued before it may have changed).
 */
export type BlockAfter = BlockPatch | ((block: StoredBlock) => BlockPatch);

/**
 * Saves `after` on the block as a step Undo can take back. What Undo puts back is read from the server when the save's
 * turn comes, after every change queued before it (an undo still running included), not from the page as the caller
 * sees it. Resolves with the page as the server returns it.
 */
export type SaveBlock = (blockId: number, after: BlockAfter, step: EditStep) => Promise<StudioPageDetail>;

export const BlockSaveContext = createContext<SaveBlock | null>(null);

/** The way to save a block on this page: the canvas's, when the editor provides one. */
export function useSaveBlock(pageId: string): SaveBlock {
  const save = useContext(BlockSaveContext);
  return save ?? ((blockId, after) => saveBlockNow(pageId, blockId, after));
}

/** Saves an edit straight to the server, with nothing to undo it by (no canvas open). */
export async function saveBlockNow(pageId: string, blockId: number, after: BlockAfter): Promise<StudioPageDetail> {
  return updateBlock(pageId, blockId, typeof after === "function" ? after(await getBlock(pageId, blockId)) : after);
}

/**
 * What puts back the fields `after` changes, from the block as the server has it: each text with who wrote it, the
 * cleaning choice, the kind, the style.
 */
export function undoPatch(
  block: Pick<StudioBlock, "kind" | "source_text" | "source_edited" | "needs_ocr" | "needs_translate" | "translated_text" | "translation_edited" | "include" | "include_edited" | "style" | "style_id" | "named_style">,
  after: BlockPatch,
  canName: (styleId: number) => boolean = () => true,
): BlockPatch {
  const before: BlockPatch = {};
  // A source text never read goes back as null, still waiting to be read: not "", which says it was read as nothing
  if (after.source_text !== undefined) Object.assign(before, { source_text: block.source_text, source_edited: block.source_edited, needs_ocr: block.needs_ocr });
  if (after.translated_text !== undefined) Object.assign(before, { translated_text: block.translated_text ?? "", translation_edited: block.translation_edited });
  // And a sound effect a level chose goes back to being the level's
  if (after.include !== undefined) Object.assign(before, { include: block.include, include_edited: block.include_edited });
  // A new kind also chose what is cleaned, read and translated: all of it goes back, a level's choice to the level
  if (after.kind !== undefined) {
    Object.assign(before, { kind: block.kind, include: block.include, include_edited: block.include_edited, needs_ocr: block.needs_ocr, needs_translate: block.needs_translate });
  }
  if (after.style !== undefined) before.style = (block.style ?? null) as BlockPatch["style"];
  if (after.style_id !== undefined) {
    // A style the page may not name any more (another workspace's, kept by a copied page, which the server takes only
    // while the block still has it) goes back as the look it gave: the same lettering, without the style
    if (block.style_id !== null && !canName(block.style_id)) {
      before.style_id = null;
      before.style = bakeStyle(block.named_style, block.style as TextStyle | null) as BlockPatch["style"];
    } else before.style_id = block.style_id;
  }
  return before;
}

let visits = 0;

/**
 * A new visit to a text field, for the undo step its saves make together. Counted over the page editor's whole life,
 * not the field's: the lettering panel is made again for each block chosen, and coming back to a block must not
 * continue the step of the visit before.
 */
export const nextVisit = (): number => ++visits;

/** Style changes to one block within this long of each other are one undo step (a colour dragged, a size typed). */
export const STYLE_STEP_MS = 1500;
