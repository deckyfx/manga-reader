/**
 * The floating frame the block window sits in: not a modal (nothing is dimmed, the page behind it can still be
 * clicked), placed beside the bubble it edits or wherever it was dragged by its grab bar (then "Moved", with Follow to
 * put it back; the place is kept for every page). PageCanvas decides where it goes; the Compare view places it too.
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { GripHorizontal, LocateFixed } from "lucide-react";
import { PANEL_WIDTH } from "./config";
import { areaSpot, clampPanelPin, readPanelPin, savePanelPin, type PanelPin } from "./panel-pin";

/** Where the window sits and how it moves, from whoever places it (the canvas, or the Compare view). */
export interface WindowPlace {
  /** Where the frame sits in its area, in pixels. */
  spot: PanelPin;
  /** Dragged out of the way, rather than following the bubble. */
  pinned: boolean;
  /** Pins the frame at a spot (kept in this browser), or (null) lets it follow the bubble again. */
  onPin: (spot: PanelPin | null) => void;
  /** The area the frame is kept inside. */
  hostRef: RefObject<HTMLDivElement | null>;
}

interface BlockWindowFrameProps extends WindowPlace {
  /** What the window is called, for a screen reader. */
  label: string;
  /** Shown in the grab bar, after the grip (the block's number, Previous / Next, close). */
  header: ReactNode;
  /** Shown at the end of the grab bar, after Follow (closing the window). */
  end?: ReactNode;
  children: ReactNode;
}

/** The area's height, followed as it changes, so the window is never taller than the room below its top. */
function useAreaHeight(hostRef: RefObject<HTMLDivElement | null>): number {
  const [height, setHeight] = useState(() => hostRef.current?.clientHeight ?? 0);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    setHeight(host.clientHeight);
    const observer = new ResizeObserver(() => setHeight(host.clientHeight));
    observer.observe(host);
    return () => observer.disconnect();
  }, [hostRef]);
  return height;
}

export function BlockWindowFrame({ spot, pinned, onPin, hostRef, label, header, end, children }: BlockWindowFrameProps) {
  const dragRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const areaHeight = useAreaHeight(hostRef);

  /** Dragging the window by its grab bar, kept inside the area. */
  const startDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    // A button in the bar is pressed, not the bar dragged
    if (e.button !== 0 || (e.target instanceof Element && e.target.closest("button"))) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { x: e.clientX, y: e.clientY, left: spot.left, top: spot.top };
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const host = hostRef.current;
    if (!drag || !host) return;
    const { left, top } = clampPanelPin({ left: drag.left + e.clientX - drag.x, top: drag.top + e.clientY - drag.y }, host.clientWidth, host.clientHeight);
    onPin({ left: Math.round(left), top: Math.round(top) });
  };
  const endDrag = () => {
    dragRef.current = null;
  };

  // At most 80% of the browser window's height, and never past the bottom of its area (which clips it)
  const room = areaHeight > 0 ? Math.max(160, areaHeight - spot.top - 8) : undefined;
  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label={label}
      className="absolute z-20 flex flex-col rounded-lg border border-violet-500/40 bg-gray-900/95 shadow-2xl backdrop-blur"
      style={{
        left: spot.left,
        top: spot.top,
        width: `min(${PANEL_WIDTH}px, calc(100% - 16px))`,
        maxHeight: room === undefined ? "80vh" : `min(80vh, ${room}px)`,
      }}
    >
      <div
        onPointerDown={startDrag}
        onPointerMove={move}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        title="Drag to move this window out of the way"
        className="flex shrink-0 cursor-grab select-none touch-none items-center gap-1.5 border-b border-gray-800 px-2 py-1 text-[11px] text-gray-500 active:cursor-grabbing"
      >
        <GripHorizontal size={14} aria-hidden className="shrink-0" />
        {header}
        {pinned && (
          <button
            type="button"
            onClick={() => onPin(null)}
            title="Put the window back beside the bubble it edits"
            className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-violet-300 hover:bg-gray-800"
          >
            <LocateFixed size={12} />
            Follow
          </button>
        )}
        {end}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    </div>
  );
}

/**
 * An area that places the block window itself, with no bubble to put it beside (the Compare view): where it was
 * dragged, kept as on the canvas, or else at the area's top right.
 */
export function WindowArea({ children, window: render }: { children: ReactNode; window: ((place: WindowPlace) => ReactNode) | null }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [pin, setPin] = useState<PanelPin | null>(readPanelPin);
  // Both sides are followed: a place kept from a wider or taller canvas is shown inside this area, not off its edge
  const [area, setArea] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setArea((current) =>
      current.width === host.clientWidth && current.height === host.clientHeight ? current : { width: host.clientWidth, height: host.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);
  const onPin = (next: PanelPin | null) => {
    setPin(next);
    savePanelPin(next);
  };
  const spot = areaSpot(pin, area);
  return (
    <div ref={hostRef} className="relative flex min-h-0 min-w-0 flex-1">
      {children}
      {render && area.width > 0 && render({ spot, pinned: pin !== null, onPin, hostRef })}
    </div>
  );
}
