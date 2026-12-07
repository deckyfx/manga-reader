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
 * Saves `after` on the block as a step Undo can take back. What Undo puts back is read from the server when the save's
 * turn comes, after every change queued before it (an undo still running included), not from the page as the caller
 * sees it. Resolves with the page as the server returns it.
 */
export type SaveBlock = (blockId: number, after: BlockPatch, step: EditStep) => Promise<StudioPageDetail>;

export const BlockSaveContext = createContext<SaveBlock | null>(null);

/** The way to save a block on this page: the canvas's, when the editor provides one. */
export function useSaveBlock(pageId: string): SaveBlock {
  const save = useContext(BlockSaveContext);
  return save ?? ((blockId, after) => updateBlock(pageId, blockId, after));
}

/**
 * What puts back the fields `after` changes, from the block as the server has it: each text with who wrote it, the
 * cleaning choice, the style.
 */
export function undoPatch(
  block: Pick<StudioBlock, "source_text" | "source_edited" | "translated_text" | "translation_edited" | "include" | "style">,
  after: BlockPatch,
): BlockPatch {
  const before: BlockPatch = {};
  if (after.source_text !== undefined) Object.assign(before, { source_text: block.source_text ?? "", source_edited: block.source_edited });
  if (after.translated_text !== undefined) Object.assign(before, { translated_text: block.translated_text ?? "", translation_edited: block.translation_edited });
  if (after.include !== undefined) before.include = block.include;
  if (after.style !== undefined) before.style = (block.style ?? null) as BlockPatch["style"];
  return before;
}

/** Style changes to one block within this long of each other are one undo step (a colour dragged, a size typed). */
export const STYLE_STEP_MS = 1500;
