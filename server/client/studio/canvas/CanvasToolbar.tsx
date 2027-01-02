/**
 * The page canvas's toolbar: edit mode, region tools, the mask brush and the retouch brushes, the mask and lettering
 * overlays, re-clean, undo / redo / delete, the wheel mode and zoom, and the status line. Split out of PageCanvas.tsx;
 * the canvas owns the state and hands it down under the same names.
 */
import type { ReactNode, RefObject } from "react";
import {
  ALargeSmall,
  Brush,
  Circle as EllipseIcon,
  Eraser,
  Eye,
  EyeOff,
  History,
  ImageIcon,
  MousePointer2,
  Pentagon,
  Redo2,
  Shapes,
  Square,
  SquareDashed,
  Stamp,
  Trash2,
  Type,
  Undo2,
  WandSparkles,
} from "lucide-react";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { showsTextLayer, useCanvasStore } from "../../stores/canvas";
import { boxesStatus, hiddenBoxesLabel } from "./layer-sync";
import { HIDDEN_BOXES_HINT, KIND_HINTS, LETTERING_HINT, MAX_BRUSH, MIN_BRUSH, paints, RETOUCH_HINTS, TOOL_HINTS, WHEEL_HINTS, type CanvasActions, type Tool } from "./config";
import { REGION_COLORS } from "./geometry";
import type { CommandHistory } from "./history";
import type { Area } from "./mask-layers";
import { WheelModeButtons, ZoomControls } from "./ViewControls";

interface CanvasToolbarProps {
  /** Extra controls at the start (the background image picker). */
  toolbarStart?: ReactNode;
  disabled: boolean;
  /** In Regions mode the lettering preview shows only over a cleaned page. */
  textPreviewAvailable: boolean;
  reclean: () => void;
  recleanTargets: Area[];
  recleanTitle: string;
  /** Runs a change after the ones already queued (undo and redo go through it). */
  enqueue: (task: () => Promise<void>) => void;
  history: CommandHistory;
  actionsRef: RefObject<CanvasActions | null>;
  selectedId: number | null;
  /** How many regions the page has, so hidden ones are seen to still be there. */
  /** Boxes out of sight while they are hidden: the one chosen in the list shows. */
  hiddenBoxes: number;
  /** How many blocks are chosen together (0 or 2+). */
  picked: number;
}

export function CanvasToolbar({
  toolbarStart, disabled, textPreviewAvailable, reclean, recleanTargets, recleanTitle, enqueue, history, actionsRef, selectedId, hiddenBoxes, picked,
}: CanvasToolbarProps) {
  // What the canvas is set to: the store, so the canvas doesn't have to hand it all down
  const { tool, mode, kind, brushLayer, retouchBrush, brushSize, showMask, showBoxes, wheelMode, zoom, paintedAreas, recleaning, busyCount, error, peekOriginal } = useCanvasStore();
  // Said only for a save that takes a while: one that lands at once would swap the hints for "Saving…" and back
  const savingShown = useDelayedFlag(busyCount > 0);
  const { setTool, setMode, setKind, setBrushLayer, setRetouchBrush, setBrushSize, setShowMask, setShowText, setShowBoxes, setPeekOriginal } = useCanvasStore.getState();
  const showTextLayer = showsTextLayer(useCanvasStore.getState(), textPreviewAvailable);
const toolButton = (value: Tool, icon: ReactNode, label: string, shortcut: string) => (
  <button
    key={value}
    onClick={() => setTool(value)}
    disabled={disabled}
    title={`${label} (${shortcut})`}
    aria-pressed={tool === value}
    className={`p-1.5 rounded-md disabled:opacity-40 ${tool === value ? "bg-indigo-600 text-white" : "text-gray-300 hover:bg-gray-800"}`}
  >
    {icon}
  </button>
);

  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-gray-800">
      {toolbarStart}
      <div className="flex items-center rounded-md border border-gray-700 overflow-hidden text-xs" role="group" aria-label="Edit mode">
        {([
          { value: "regions", icon: <Shapes size={14} />, label: "Regions", hint: "Regions (L toggles): draw and edit detection areas, paint the mask" },
          { value: "lettering", icon: <Type size={14} />, label: "Lettering", hint: "Lettering (L toggles): move, resize, rotate and edit the translated text on the page" },
        ] as const).map(({ value, icon, label, hint }) => (
          <button
            key={value}
            onClick={() => setMode(value)}
            aria-pressed={mode === value}
            title={hint}
            className={`flex items-center gap-1.5 px-2.5 py-1 ${mode === value ? "bg-violet-600 text-white" : "text-gray-400 hover:bg-gray-800"}`}
          >
            {icon}
            {label}
          </button>
        ))}
      </div>
      {mode === "regions" && (
      <>
      <div className="flex items-center gap-0.5" role="toolbar" aria-label="Region tools">
        {toolButton("select", <MousePointer2 size={15} />, "Select", "V")}
        {toolButton("rect", <Square size={15} />, "Rectangle", "R")}
        {toolButton("ellipse", <EllipseIcon size={15} />, "Ellipse", "E")}
        {toolButton("polygon", <Pentagon size={15} />, "Polygon", "P")}
        {toolButton("brush", <Brush size={15} />, "Mask brush", "B")}
        {toolButton("retouch", <Stamp size={15} />, "Retouch brushes: remove, clone, restore", "J, S, Y")}
      </div>
      {paints(tool) ? (
        <div className="flex items-center gap-2 text-xs">
          {tool === "retouch" ? (
          <div className="flex items-center rounded-md border border-gray-700 overflow-hidden" role="group" aria-label="Retouch brush">
            {([
              { value: "remove", label: "Remove", icon: <Eraser size={13} />, key: "J", hint: "Clean a leftover again: only the painted spot" },
              { value: "clone", label: "Clone", icon: <Stamp size={13} />, key: "S", hint: "Copy the page from another spot (Alt+click picks it) over this one" },
              { value: "restore", label: "Restore", icon: <History size={13} />, key: "Y", hint: "Paint the original page back" },
            ] as const).map(({ value, label, icon, key, hint }) => (
              <button
                key={value}
                onClick={() => setRetouchBrush(value)}
                aria-pressed={retouchBrush === value}
                title={`${hint} (${key})`}
                className={`flex items-center gap-1 px-2 py-1 ${retouchBrush === value ? "bg-gray-700 text-gray-50 shadow-[inset_0_-2px_0_#f472b6]" : "text-gray-400 hover:bg-gray-800"}`}
              >
                {icon}
                {label}
              </button>
            ))}
          </div>
          ) : (
          <div className="flex items-center rounded-md border border-gray-700 overflow-hidden" role="group" aria-label="Brush paints">
            {([
              { value: "add", label: "Add", color: "#22c55e", hint: "Paint text the detector missed" },
              { value: "erase", label: "Erase", color: "#ef4444", hint: "Paint art the detector wrongly took for text" },
            ] as const).map(({ value, label, color, hint }) => (
              <button
                key={value}
                onClick={() => setBrushLayer(value)}
                aria-pressed={brushLayer === value}
                title={`${hint} (X swaps)`}
                className={`px-2 py-1 ${brushLayer === value ? "bg-gray-700 text-gray-50" : "text-gray-400 hover:bg-gray-800"}`}
                style={brushLayer === value ? { boxShadow: `inset 0 -2px 0 ${color}` } : undefined}
              >
                {label}
              </button>
            ))}
          </div>
          )}
          <label className="flex items-center gap-1 text-gray-400" title="Brush size in page pixels ([ and ])">
            <input
              type="range"
              aria-label="Brush size"
              min={MIN_BRUSH}
              max={MAX_BRUSH}
              value={brushSize}
              onChange={(e) => setBrushSize(Number(e.target.value))}
              // Hand the keyboard back to the canvas so the shortcuts keep working
              onPointerUp={(e) => e.currentTarget.blur()}
              className="w-20"
            />
            <span className="w-10 tabular-nums">{brushSize}px</span>
          </label>
        </div>
      ) : (
        <div className="flex items-center rounded-md border border-gray-700 overflow-hidden text-xs" role="group" aria-label="New region kind">
          {(["text", "sfx"] as const).map((value) => (
            <button
              key={value}
              onClick={() => setKind(value)}
              aria-pressed={kind === value}
              title={KIND_HINTS[value]}
              className={`px-2 py-1 ${kind === value ? "bg-gray-700 text-gray-50" : "text-gray-400 hover:bg-gray-800"}`}
              style={kind === value ? { boxShadow: `inset 0 -2px 0 ${REGION_COLORS[value].stroke}` } : undefined}
            >
              {value === "text" ? "Text" : "SFX"}
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center gap-1">
        <button
          onClick={() => setShowMask((shown) => !shown)}
          disabled={tool === "brush"}
          aria-pressed={showMask || tool === "brush"}
          title="Show the text mask (M): blue detected, green painted in, red erased"
          aria-label="Show the text mask"
          className="p-1.5 rounded-md text-gray-300 hover:bg-gray-800 disabled:opacity-60"
        >
          {showMask || tool === "brush" ? <Eye size={15} /> : <EyeOff size={15} />}
        </button>
        <button
          onClick={() => setShowText((shown) => !shown)}
          disabled={!textPreviewAvailable}
          aria-pressed={showTextLayer}
          aria-label="Show the lettering preview"
          title={textPreviewAvailable
            ? "Show the lettering as the burn would draw it"
            : "The lettering preview shows over a cleaned page: pick Cleaned text or Cleaned SFX as the background"}
          className={`p-1.5 rounded-md hover:bg-gray-800 disabled:opacity-40 ${showTextLayer ? "text-violet-300" : "text-gray-400"}`}
        >
          <ALargeSmall size={15} />
        </button>
        <button
          onClick={reclean}
          disabled={disabled || recleaning || recleanTargets.length === 0}
          title={recleanTitle}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-gray-200 bg-gray-800 hover:bg-gray-700 disabled:opacity-40"
        >
          <WandSparkles size={14} />
          Re-clean{paintedAreas.length > 0 ? ` (${paintedAreas.length})` : ""}
        </button>
      </div>
      </>
      )}
      {/* Hidden, it says so in words: a page whose boxes are gone looks like a page nobody has detected */}
      <button
        onClick={() => setShowBoxes((shown) => !shown)}
        aria-pressed={showBoxes}
        // The words beside the icon are its name while they show, so the count is heard too
        aria-label={showBoxes ? "Show the region boxes" : `Show the region boxes: ${hiddenBoxesLabel(hiddenBoxes).toLowerCase()}`}
        title={showBoxes
          ? "Hide the region boxes (H) to see the page itself; the Detection and Typeset areas images have theirs drawn in"
          : "Show the region boxes (H). While hidden they can't be picked or moved; choosing a region in the list shows its own"}
        className={`flex items-center gap-1 rounded-md p-1.5 text-xs ${showBoxes ? "text-gray-300 hover:bg-gray-800" : "bg-amber-900/60 text-amber-200 hover:bg-amber-900"}`}
      >
        <SquareDashed size={15} />
        {!showBoxes && <span>{hiddenBoxesLabel(hiddenBoxes)}</span>}
      </button>
      {/* Held, not toggled: the original is for a glance, and letting go is how the work comes back */}
      <button
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setPeekOriginal(true);
        }}
        onPointerUp={() => setPeekOriginal(false)}
        onPointerCancel={() => setPeekOriginal(false)}
        onLostPointerCapture={() => setPeekOriginal(false)}
        onKeyDown={(e) => {
          if (e.key === " " || e.key === "Enter") setPeekOriginal(true);
        }}
        onKeyUp={() => setPeekOriginal(false)}
        onBlur={() => setPeekOriginal(false)}
        aria-pressed={peekOriginal}
        aria-label="Show the original page while held"
        title="Hold to see the original page under your work (hold O)"
        className={`rounded-md p-1.5 ${peekOriginal ? "bg-gray-700 text-gray-50" : "text-gray-300 hover:bg-gray-800"}`}
      >
        <ImageIcon size={15} />
      </button>
      {/* Always there, so a change is heard wherever focus is: hiding or showing them, or choosing one in the side list */}
      <span role="status" aria-live="polite" className="sr-only">{boxesStatus(showBoxes, hiddenBoxes)}</span>
      <div className="flex items-center gap-0.5">
        <button
          onClick={() => enqueue(() => history.undo())}
          disabled={disabled || !history.canUndo || busyCount > 0}
          title={history.undoLabel ? `Undo: ${history.undoLabel} (Ctrl+Z)` : "Undo (Ctrl+Z)"}
          className="p-1.5 rounded-md text-gray-300 hover:bg-gray-800 disabled:opacity-40"
        >
          <Undo2 size={15} />
        </button>
        <button
          onClick={() => enqueue(() => history.redo())}
          disabled={disabled || !history.canRedo || busyCount > 0}
          title={history.redoLabel ? `Redo: ${history.redoLabel} (Ctrl+Shift+Z)` : "Redo (Ctrl+Shift+Z)"}
          className="p-1.5 rounded-md text-gray-300 hover:bg-gray-800 disabled:opacity-40"
        >
          <Redo2 size={15} />
        </button>
        <button
          onClick={() => actionsRef.current?.deleteSelected()}
          disabled={disabled || (selectedId === null && picked < 2)}
          title={picked > 1 ? `Delete the ${picked} chosen regions (Delete)` : "Delete selected region (Delete)"}
          aria-label={picked > 1 ? `Delete the ${picked} chosen regions` : "Delete selected region"}
          className="p-1.5 rounded-md text-gray-300 hover:bg-red-900/60 hover:text-red-200 disabled:opacity-40"
        >
          <Trash2 size={15} />
        </button>
      </div>
      <WheelModeButtons />
      <ZoomControls
        zoom={zoom}
        onZoomBy={(factor) => actionsRef.current?.zoomBy(factor)}
        onZoomTo={(value) => actionsRef.current?.zoomTo(value)}
        onFit={() => actionsRef.current?.fit()}
        fitTitle="Fit page (F)"
      />
      <span className="ml-auto text-xs truncate max-w-full">
        {error ? <span className="text-red-400">{error}</span> : savingShown ? <span className="text-gray-400">{recleaning ? "Re-cleaning…" : "Saving…"}</span> : <span className="text-gray-500">{!showBoxes && (mode === "lettering" || tool === "select") ? HIDDEN_BOXES_HINT : mode === "lettering" ? LETTERING_HINT : tool === "retouch" ? RETOUCH_HINTS[retouchBrush] : TOOL_HINTS[tool]} · {WHEEL_HINTS[wheelMode]}, Ctrl+wheel zooms, Space-drag pans, hold O for the original</span>}
      </span>
    </div>
  );
}
