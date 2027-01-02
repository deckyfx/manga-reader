import { create } from "zustand";
import type { PageImage } from "../api";
import { readPanelCollapsed, savePanelCollapsed } from "../lib/editor-prefs";
import { asPicking, togglePick } from "../studio/canvas/pick";

/** Which of the editor's two views is showing. */
export type EditorView = "canvas" | "compare";

interface EditorState {
  /** Which page's state this is. Until it is a page's own, that page reads the defaults instead. */
  pageId: string | null;
  /**
   * Counts openings. The page id alone can't tell one visit from the next: leaving a page and coming back opens a
   * fresh editor with the same id, and work left over from the first visit would otherwise still speak for it.
   */
  session: number;
  view: EditorView;
  /** The stage image the canvas draws on. */
  canvasImage: PageImage;
  /** The block being edited, shared by the canvas, the block list and the lettering panel. */
  selectedBlock: number | null;
  /** Several blocks chosen at once (two or more), for a change to all of them; then no block is selected. */
  picked: readonly number[];
  /** The side panel is collapsed; remembered per browser, since it is a habit. */
  panelCollapsed: boolean;
  /** Bumped when a cleaned image is rewritten, so image addresses change and the browser loads the new file. */
  imagesNonce: number;
  /** The block window is open, on the selected block; it closes when nothing (or several) is selected. */
  blockWindow: boolean;
  /**
   * Bumped by each opening that asks for the keyboard (a row clicked, a bubble double-clicked, Enter), which the
   * window then takes; one that follows a selection on the canvas (Lettering mode) leaves the keyboard on the page.
   */
  windowFocus: number;

  setView: (view: EditorView) => void;
  setCanvasImage: (image: PageImage) => void;
  /** Selects one block (or none), letting go of any others chosen with it. */
  selectBlock: (id: number | null) => void;
  /** Adds a block to what is chosen, or takes it out (Shift- or Ctrl-click). */
  pickBlock: (id: number) => void;
  /** Chooses exactly these blocks (a Shift-drag over the page). */
  pickBlocks: (ids: readonly number[]) => void;
  setPanelCollapsed: (collapsed: boolean) => void;
  imagesChanged: () => void;
  /** Opens the block window on block `id`, selecting it; `focus` moves the keyboard into it. */
  openBlockWindow: (id: number, focus: boolean) => void;
  closeBlockWindow: () => void;
  /** A page opens with nothing selected and nothing rewritten; the panel stays as the person left it. */
  openPage: (pageId: string) => void;
}

/** What a page starts as, and what another page's state reads as until that page opens. */
const FRESH = { view: "canvas" as EditorView, canvasImage: "original.png" as PageImage, selectedBlock: null, picked: [] as readonly number[], imagesNonce: 0, blockWindow: false };

/**
 * What the page editor is showing, rather than what it is showing it of (that is the page itself, from the server).
 * A store because the canvas, its toolbar, the block list and the lettering panel all read and change the same few
 * things — which block is selected above all.
 */
export const useEditorStore = create<EditorState>((set, get) => ({
  pageId: null,
  session: 0,
  ...FRESH,
  panelCollapsed: readPanelCollapsed(),
  windowFocus: 0,

  setView: (view) => set({ view }),
  setCanvasImage: (canvasImage) => set({ canvasImage }),
  // The window edits the selected block: with none (or several chosen) there is nothing for it to edit
  selectBlock: (selectedBlock) => set({ selectedBlock, picked: [], ...(selectedBlock === null ? { blockWindow: false } : {}) }),
  pickBlock: (id) => {
    const next = togglePick({ selected: get().selectedBlock, picked: get().picked }, id);
    set({ selectedBlock: next.selected, picked: next.picked, ...(next.selected === null ? { blockWindow: false } : {}) });
  },
  pickBlocks: (ids) => {
    const next = asPicking(ids);
    set({ selectedBlock: next.selected, picked: next.picked, ...(next.selected === null ? { blockWindow: false } : {}) });
  },
  setPanelCollapsed: (panelCollapsed) => {
    savePanelCollapsed(panelCollapsed);
    set({ panelCollapsed });
  },
  imagesChanged: () => set({ imagesNonce: get().imagesNonce + 1 }),
  openBlockWindow: (id, focus) => set({ selectedBlock: id, picked: [], blockWindow: true, ...(focus ? { windowFocus: get().windowFocus + 1 } : {}) }),
  closeBlockWindow: () => set({ blockWindow: false }),
  openPage: (pageId) => set({ pageId, session: get().session + 1, ...FRESH }),
}));

/**
 * The editor's state for one page. The store is opened for a page in a layout effect — after that page's first
 * render — so until it says it holds this page, what it holds is the page the user just left, and this reads the
 * defaults rather than the other page's view, image, selection or nonce.
 */
export function useEditorPage(pageId: string): Pick<EditorState, "view" | "canvasImage" | "selectedBlock" | "picked" | "imagesNonce" | "blockWindow"> {
  const holdsThisPage = useEditorStore((state) => state.pageId === pageId);
  const view = useEditorStore((state) => state.view);
  const canvasImage = useEditorStore((state) => state.canvasImage);
  const selectedBlock = useEditorStore((state) => state.selectedBlock);
  const picked = useEditorStore((state) => state.picked);
  const imagesNonce = useEditorStore((state) => state.imagesNonce);
  const blockWindow = useEditorStore((state) => state.blockWindow);
  return holdsThisPage ? { view, canvasImage, selectedBlock, picked, imagesNonce, blockWindow } : FRESH;
}
