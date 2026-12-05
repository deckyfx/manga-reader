/**
 * How the side panel and the lettering panel save a block's text, cleaning choice or style: through the canvas while
 * it is open, so the edit lands on its undo stack (and undoing it is another edit, sent to the server like the first),
 * or straight to the server when it isn't (the Compare view has no canvas, and nothing to undo with).
 */
import { createContext, useContext } from "react";
import { updateBlock, type BlockPatch, type StudioBlock, type StudioPageDetail } from "../../api";

/** How an edit shows on the undo stack. */
export interface EditStep {
  /** What Undo says it undoes. */
  label: string;
  /** Saves with the same key, one after another, are one step: see Command.merge. */
  merge?: string;
  mergeWithin?: number;
}

/**
 * Saves `after` on the block, recording `before` (the same fields as the server has them now) for undo. Resolves
 * with the page as the server returns it.
 */
export type SaveBlock = (blockId: number, after: BlockPatch, before: BlockPatch, step: EditStep) => Promise<StudioPageDetail>;

export const BlockSaveContext = createContext<SaveBlock | null>(null);

/** The way to save a block on this page: the canvas's, when the editor provides one. */
export function useSaveBlock(pageId: string): SaveBlock {
  const save = useContext(BlockSaveContext);
  return save ?? ((blockId, after) => updateBlock(pageId, blockId, after));
}

/** A text field of a block as an edit: what undo sends to put it back, its author included. */
export function textAsSaved(block: StudioBlock, field: "source_text" | "translated_text"): BlockPatch {
  return field === "source_text"
    ? { source_text: block.source_text ?? "", source_edited: block.source_edited }
    : { translated_text: block.translated_text ?? "", translation_edited: block.translation_edited };
}

/** Style changes to one block within this long of each other are one undo step (a colour dragged, a size typed). */
export const STYLE_STEP_MS = 1500;
