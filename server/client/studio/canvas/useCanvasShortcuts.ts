/**
 * The page canvas's keyboard: tool keys, undo / redo, delete, polygon finish / cancel, fit and zoom, the brush keys
 * (the retouch brushes' too), hiding the boxes, Space to pan, and O held to see the original page. Split out of PageCanvas.tsx; registered once per history, reading the latest state through `live`.
 */
import { useEffect, type MutableRefObject, type RefObject } from "react";
import type { Canvas } from "fabric";
import { useCanvasStore } from "../../stores/canvas";
import type { RetouchBrush } from "../../api";
import { isTyping, paints, ZOOM_STEP, type CanvasActions, type Tool } from "./config";
import type { CommandHistory } from "./history";

interface ShortcutDeps {
  enqueue: (task: () => Promise<void>) => void;
  history: CommandHistory;
  canvasRef: RefObject<Canvas | null>;
  /** Whether Space is held (panning). */
  spaceRef: MutableRefObject<boolean>;
  actionsRef: RefObject<CanvasActions | null>;
  /** The canvas's latest props, read when a key is pressed; what it is set to comes from the store. */
  live: RefObject<{ selectedId: number | null; onSelect: (id: number | null) => void }>;
  /** Puts the keyboard in the floating panel's lettering text field. */
  focusLetteringText: () => void;
}

export function useCanvasShortcuts({ enqueue, history, canvasRef, spaceRef, actionsRef, live, focusLetteringText }: ShortcutDeps): void {
  useEffect(() => {
    const { setMode, setTool, setBrushLayer, setRetouchBrush, setBrushSize, setShowMask, setShowBoxes, setPeekOriginal } = useCanvasStore.getState();
    const undo = () => enqueue(() => history.undo());
    const redo = () => enqueue(() => history.redo());
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTyping(e.target)) return;
      const canvas = canvasRef.current;
      if (e.code === "Space") {
        e.preventDefault();
        if (!spaceRef.current && canvas) {
          spaceRef.current = true;
          canvas.skipTargetFind = true;
          canvas.setCursor("grab");
        }
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && key === "y") {
        e.preventDefault();
        redo();
        return;
      }
      if (mod || e.altKey) return;
      // Region tool keys switch back to Regions mode
      const pickTool = (next: Tool) => {
        setMode("regions");
        setTool(next);
      };
      if (key === "v") pickTool("select");
      else if (key === "r") pickTool("rect");
      else if (key === "e") pickTool("ellipse");
      else if (key === "p") pickTool("polygon");
      else if (key === "b") pickTool("brush");
      // The retouch brushes, on the keys image editors give them: J heals, S stamps a clone, Y paints from history
      else if (key === "j" || key === "s" || key === "y") {
        const brushes: Record<string, RetouchBrush> = { j: "remove", s: "clone", y: "restore" };
        pickTool("retouch");
        setRetouchBrush(brushes[key]!);
      }
      else if (key === "l") setMode((current) => (current === "lettering" ? "regions" : "lettering"));
      else if (key === "enter" && useCanvasStore.getState().mode === "lettering" && live.current.selectedId !== null) {
        e.preventDefault();
        focusLetteringText();
      }
      else if (key === "x") setBrushLayer((layer) => (layer === "add" ? "erase" : "add"));
      else if (key === "[") setBrushSize((size) => size / 1.25);
      else if (key === "]") setBrushSize((size) => size * 1.25);
      else if (key === "m") setShowMask((shown) => !shown);
      else if (key === "h") setShowBoxes((shown) => !shown);
      // Held: the key repeats while it is down, and only letting go (below) ends it
      else if (key === "o") setPeekOriginal(true);
      else if (key === "enter") actionsRef.current?.finishPolygon();
      else if (key === "escape") {
        actionsRef.current?.cancelDrawing();
        live.current.onSelect(null);
      } else if (key === "delete" || key === "backspace") {
        e.preventDefault();
        actionsRef.current?.deleteSelected();
      } else if (key === "f" || key === "0") actionsRef.current?.fit();
      else if (key === "+" || key === "=") actionsRef.current?.zoomBy(ZOOM_STEP);
      else if (key === "-") actionsRef.current?.zoomBy(1 / ZOOM_STEP);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      // Wherever focus has gone meanwhile: the original mustn't stay up after the key is let go
      if (e.key.toLowerCase() === "o") setPeekOriginal(false);
      if (e.code !== "Space" || !spaceRef.current) return;
      spaceRef.current = false;
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.skipTargetFind = useCanvasStore.getState().mode === "regions" && paints(useCanvasStore.getState().tool);
        canvas.setCursor(useCanvasStore.getState().mode === "regions" && useCanvasStore.getState().tool !== "select" ? "crosshair" : "default");
      }
    };
    // A key let go in another window never reaches this one
    const onBlur = () => setPeekOriginal(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      setPeekOriginal(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- registered once per history: the refs never change, and focusLetteringText, new every render, reads only a ref
  }, [enqueue, history]);
}
