/**
 * What the page editor hands the canvas, and what it can ask of it. Split out of PageCanvas.tsx.
 */
import type { ReactNode, Ref } from "react";
import type { LetteringPaths, NamedStyle, StudioBlock, StudioPageDetail, TextStyle } from "../../api";
import type { LetteringItem } from "../text/typesetter";
import type { SaveBlock } from "../editor/block-save";
import type { Toolset } from "../toolset";
import type { EditMode } from "./config";
import type { WindowPlace } from "./BlockWindowFrame";
import type { PageSize } from "./geometry";

/** What the page editor can ask the canvas to do. */
export interface PageCanvasHandle {
  /** Deletes a region through the canvas history, so it can be undone. */
  deleteBlock: (id: number) => void;
  /** Saves a block's text, cleaning choice or style after the canvas's other changes, as a step Undo can take back. */
  saveBlock: SaveBlock;
  /** Forgets every step: something outside the canvas (a find and replace) changed what they would put back. */
  clearHistory: () => void;
  /** After the page's work was discarded: undo forgets it, painted areas go, and the mask and retouch layers are read again. */
  forgetWork: () => void;
  /** Runs `task` in the canvas's queue, after every change queued before it and before any queued after. */
  exclusive: <T>(task: () => Promise<T>) => Promise<T>;
  /**
   * Letters several blocks in a named style (null: none) as one undo step, keeping where each one's text sits. Settles
   * once the change is saved, or has failed.
   */
  applyStyleToBlocks: (ids: readonly number[], styleId: number | null) => Promise<void>;
  /** Cleans a block's region again on the cleaned page, as Re-clean does the selected one's, after the queued changes. */
  recleanBlock: (id: number) => void;
}

export interface PageCanvasProps {
  ref?: Ref<PageCanvasHandle>;
  pageId: string;
  /** Background image (a stage image of the page). */
  imageUrl: string;
  /** The page as it came in, shown over everything while O (or the toolbar's eye) is held. */
  originalUrl: string;
  page: PageSize;
  blocks: StudioBlock[];
  /** The named styles the page's blocks may be in, and the page's workspace (null: loose), for restoring a region. */
  styles?: NamedStyle[];
  workspaceId?: number | null;
  /**
   * The chosen blocks are to be lettered in a named style (null: none), from the strip of several chosen: the editor
   * waits for the look edits being saved first, then asks `applyStyleToBlocks`.
   */
  onNamedStyle?: (ids: readonly number[], styleId: number | null) => void;
  disabled: boolean;
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  /** Blocks chosen together (two or more); then `selectedId` is null. */
  picked: readonly number[];
  /** Shift- or Ctrl-click: adds the block to those chosen, or takes it out. */
  onPick: (id: number) => void;
  /** A Shift-drag over the page: chooses exactly these blocks. */
  onPickArea: (ids: number[]) => void;
  /** Runs an action once the edits waiting to be saved are saved (a deletion, which they must not land after). */
  afterSaves?: (key: string, action: () => void) => void;
  /** Called with the page detail returned by each successful change. */
  onDetail: (detail: StudioPageDetail) => void;
  /** Re-fetch the page after a failed change, so the canvas matches the server again. */
  onReload: () => void;
  /** Extra controls at the start of the toolbar (e.g. the background image picker). */
  toolbarStart?: ReactNode;
  /** A cleaned page image was rewritten (e.g. re-cleaning an area): reload the stage images. */
  onImagesChanged: () => void;
  /**
   * The page the lettering is placed on changed (a re-clean, a retouch stroke, their undo or redo): the blocks' text
   * areas, found on that page, should be found again.
   */
  onPageRetouched?: () => void;
  /** Lettering laid out by the shared typesetter, as the burn would place it. */
  lettering: LetteringItem[];
  /**
   * The background is a cleaned page. In Regions mode the lettering shows only over one (not over the original or the
   * burned result), and so does the retouch layer.
   */
  textPreviewAvailable: boolean;
  /** Shows a style change right away, before the server has saved it. */
  onStylePreview: (id: number, style: TextStyle | null) => void;
  /** Lays one block out again in a new box, for live re-wrapping while it's resized. */
  relayout: (id: number, box: { x: number; y: number; w: number; h: number }) => LetteringPaths | null;
  /** The wheel asked for the page before (-1) or after (1) this one; there may be none. */
  onTurnPage: (direction: -1 | 1) => void;
  onModeChange?: (mode: EditMode) => void;
  /** The retouch tool was picked: its brushes paint over the cleaned page, so that is what the background should be. */
  onWantsCleaned?: () => void;
  /** Whether the block window is open, on the selected block. */
  windowOpen?: boolean;
  /** The block window, placed by the canvas beside its bubble (or where it was dragged). */
  renderBlockWindow?: (id: number, place: WindowPlace) => ReactNode;
  /** A bubble double-clicked, or Enter pressed with one selected: its block window is asked for, with the keyboard. */
  onOpenBlock?: (id: number) => void;
  /** The toolset the previous page was left with; read once, when the canvas opens. */
  initialToolset?: Toolset;
  /** Told whenever the toolset changes, so the next page can start from it. */
  onToolsetChange?: (patch: Toolset) => void;
}
