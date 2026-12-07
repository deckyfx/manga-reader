import { create } from "zustand";
import type { MaskLayerName, RetouchBrush } from "../api";
import {
  DEFAULT_BRUSH,
  drawsRegions,
  MAX_BRUSH,
  MIN_BRUSH,
  readShowBoxes,
  readWheelMode,
  SHOW_BOXES_KEY,
  WHEEL_MODE_KEY,
  type EditMode,
  type Tool,
  type WheelMode,
} from "../studio/canvas/config";
import type { RegionKind } from "../studio/canvas/geometry";
import type { Area } from "../studio/canvas/mask-layers";
import type { Toolset } from "../studio/toolset";

interface CanvasState {
  /** What a drag does in Regions mode. */
  tool: Tool;
  /** Regions or Lettering. */
  mode: EditMode;
  /** The kind a newly drawn region gets. */
  kind: RegionKind;
  brushLayer: MaskLayerName;
  /** What the retouch tool paints: a spot cleaned again, pixels cloned from elsewhere, or the original back. */
  retouchBrush: RetouchBrush;
  brushSize: number;
  showMask: boolean;
  showText: boolean;
  /**
   * Whether the regions' boxes (and the frames round lettering) are drawn. Hidden ones can't be picked or moved either;
   * a region chosen in the list still shows its own.
   */
  showBoxes: boolean;
  wheelMode: WheelMode;
  zoom: number;
  /** Spots painted into the add layer that haven't been re-cleaned yet, in page pixels. */
  paintedAreas: Area[];
  recleaning: boolean;
  /** Changes in flight; while any is, undo and redo wait. */
  busyCount: number;
  error: string | null;
  /** The original page is shown over everything while a key (O) or the toolbar's button is held. */
  peekOriginal: boolean;
  /** Counts page openings. A request that outlives the page it was started on is recognised by this. */
  session: number;

  /** Choosing a tool that draws regions brings hidden boxes back: drawing blind puts a second box over the first. */
  setTool: (tool: Tool) => void;
  setMode: (mode: EditMode | ((current: EditMode) => EditMode)) => void;
  setKind: (kind: RegionKind) => void;
  setBrushLayer: (layer: MaskLayerName | ((current: MaskLayerName) => MaskLayerName)) => void;
  setRetouchBrush: (brush: RetouchBrush) => void;
  setBrushSize: (size: number | ((current: number) => number)) => void;
  setShowMask: (shown: boolean | ((current: boolean) => boolean)) => void;
  setShowText: (shown: boolean | ((current: boolean) => boolean)) => void;
  /** Remembered per browser like the wheel mode. Hiding them puts a drawing tool down. */
  setShowBoxes: (shown: boolean | ((current: boolean) => boolean)) => void;
  /** Also remembered per browser: it is a habit, not a page's property. */
  setWheelMode: (mode: WheelMode) => void;
  setZoom: (zoom: number) => void;
  setPaintedAreas: (areas: Area[] | ((current: Area[]) => Area[])) => void;
  setRecleaning: (running: boolean) => void;
  addBusy: (delta: number) => void;
  setError: (error: string | null) => void;
  setPeekOriginal: (shown: boolean) => void;
  /** Opens a page: the toolset it was left with, and nothing painted or failing yet. */
  open: (toolset: Toolset) => void;
}

/**
 * The session a request should report against, read when it starts. Pass it to `ifCurrent`, which drops the report
 * if another page has been opened meanwhile — a page's own busy count, error and re-clean state are its own.
 */
export const canvasSession = (): number => useCanvasStore.getState().session;

/** Runs `report` only if the page that started the request is still the one open. */
export const ifCurrent = (session: number, report: () => void): void => {
  if (useCanvasStore.getState().session === session) report();
};

const apply = <T>(next: T | ((current: T) => T), current: T): T => (typeof next === "function" ? (next as (c: T) => T)(current) : next);

/** Keeps a habit for the next visit; storage can be unavailable (private mode), and then it lasts for this one. */
const remember = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not persisted; the choice still applies for this visit
  }
};

/**
 * What the page canvas is set to: the tools, what is shown, the zoom, and how a change in flight is going.
 *
 * A store rather than component state because the canvas's Fabric handlers are registered once and need the latest
 * values (`getState()`), while the toolbar and the canvas itself re-render from them — the two used to be kept in step
 * by hand through a ref and a long list of props.
 */
export const useCanvasStore = create<CanvasState>((set, get) => ({
  tool: "select",
  mode: "regions",
  kind: "text",
  brushLayer: "add",
  retouchBrush: "remove",
  brushSize: DEFAULT_BRUSH,
  showMask: false,
  showText: true,
  showBoxes: readShowBoxes(),
  wheelMode: readWheelMode(),
  zoom: 1,
  paintedAreas: [],
  recleaning: false,
  busyCount: 0,
  error: null,
  peekOriginal: false,
  session: 0,

  setTool: (tool) => {
    if (drawsRegions(tool) && !get().showBoxes) get().setShowBoxes(true);
    set({ tool });
  },
  setMode: (mode) => set({ mode: apply(mode, get().mode) }),
  setKind: (kind) => set({ kind }),
  setBrushLayer: (layer) => set({ brushLayer: apply(layer, get().brushLayer) }),
  setRetouchBrush: (retouchBrush) => set({ retouchBrush }),
  setBrushSize: (size) => set({ brushSize: Math.min(MAX_BRUSH, Math.max(MIN_BRUSH, Math.round(apply(size, get().brushSize)))) }),
  setShowMask: (shown) => set({ showMask: apply(shown, get().showMask) }),
  setShowText: (shown) => set({ showText: apply(shown, get().showText) }),
  setShowBoxes: (shown) => {
    const showBoxes = apply(shown, get().showBoxes);
    remember(SHOW_BOXES_KEY, showBoxes ? "1" : "0");
    set({ showBoxes, ...(!showBoxes && drawsRegions(get().tool) ? { tool: "select" } : {}) });
  },
  setWheelMode: (wheelMode) => {
    remember(WHEEL_MODE_KEY, wheelMode);
    set({ wheelMode });
  },
  setZoom: (zoom) => set({ zoom }),
  setPaintedAreas: (areas) => set({ paintedAreas: apply(areas, get().paintedAreas) }),
  setRecleaning: (recleaning) => set({ recleaning }),
  addBusy: (delta) => set({ busyCount: Math.max(0, get().busyCount + delta) }),
  setError: (error) => set({ error }),
  setPeekOriginal: (peekOriginal) => {
    if (get().peekOriginal !== peekOriginal) set({ peekOriginal });
  },
  open: (toolset) => set({
    // The boxes are this browser's habit and the tool is the workspace's: hidden boxes win, as they do in setShowBoxes
    tool: toolset.tool && (get().showBoxes || !drawsRegions(toolset.tool)) ? toolset.tool : "select",
    mode: toolset.mode ?? "regions",
    kind: toolset.kind ?? "text",
    brushLayer: toolset.brushLayer ?? "add",
    retouchBrush: toolset.retouchBrush ?? "remove",
    brushSize: toolset.brushSize ?? DEFAULT_BRUSH,
    showMask: toolset.showMask ?? false,
    showText: toolset.showText ?? true,
    paintedAreas: [],
    recleaning: false,
    busyCount: 0,
    error: null,
    peekOriginal: false,
    session: get().session + 1,
  }),
}));

/** Whether the lettering layer shows: always in Lettering mode, otherwise only over a cleaned page when asked for. */
export const showsTextLayer = (state: CanvasState, textPreviewAvailable: boolean): boolean =>
  state.mode === "lettering" || (state.showText && textPreviewAvailable);
