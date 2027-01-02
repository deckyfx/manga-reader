/**
 * The page editor's whole-page views: the progress laid over the page while it is being translated, two stage images
 * compared (zoomed and moved like the editing canvas), and a finalized page. Split out of pages/StudioPageEditor.tsx.
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent, type RefObject, type SyntheticEvent } from "react";
import { Loader2, Square } from "lucide-react";
import { PAGE_IMAGES, type PageImage } from "../../api";
import { JobProgress } from "../../components/JobProgress";
import { usePageJobEvents } from "../../hooks/usePageJobEvents";
import { useCanvasStore } from "../../stores/canvas";
import { MAX_ZOOM, MIN_ZOOM, WHEEL_HINTS } from "../canvas/config";
import { WheelModeButtons, ZoomControls } from "../canvas/ViewControls";
import { pageTurner } from "../canvas/page-turner";
import { wheelIntent } from "../canvas/wheel";

type TurnPage = (direction: -1 | 1) => void;

/**
 * Page turning for the view that can't be edited: without it the wheel would walk onto a finished page and have no way
 * off. It scrolls where it is taller than the window, and that comes first.
 */
function useWheelTurns(ref: RefObject<HTMLElement | null>, onTurnPage: TurnPage): void {
  const turnPage = useRef(onTurnPage);
  turnPage.current = onTurnPage;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const intent = wheelIntent(e, useCanvasStore.getState().wheelMode, el.clientHeight);
      if (!("turn" in intent)) return;
      const scrolls = intent.turn > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0;
      if (!scrolls) e.preventDefault();
      // `complete` is also an image that failed: there is nothing more to wait for
      const shown = el.querySelector("img")?.complete ?? true;
      const turn = pageTurner.feed(intent.turn, e.timeStamp, shown && !scrolls);
      if (turn !== 0) turnPage.current(turn);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [ref]);
}

/**
 * Laid over the editor while the page runs in the pipeline (re-run here, or reached by a workspace run): its progress,
 * over the page as it was, which stays up and read-only beneath it. Only the card takes the pointer, so the wheel still
 * zooms, moves and turns the page underneath.
 *
 * Stop ends the run as "Stopped" (POST …/pages/:id/stop). Nothing is asked first: what the run finished is kept, and
 * the page can be run again. A run working on this machine stops before its next stage, so the card says it is stopping
 * until it has; it is gone with the run, which is what ends "stopping".
 */
export function ProcessingOverlay({ status, job, onStop }: { status: string; job: ReturnType<typeof usePageJobEvents>; onStop: () => Promise<unknown> }) {
  const [stopping, setStopping] = useState(false);
  const stop = () => {
    setStopping(true);
    // Refused (it ended meanwhile) or failed: the button comes back; the caller has said why
    onStop().catch(() => setStopping(false));
  };
  return (
    <div className="pointer-events-none absolute inset-0 z-30 bg-gray-950/35">
      <div
        role="status"
        className="pointer-events-auto absolute left-1/2 top-14 w-96 max-w-[calc(100%-1.5rem)] -translate-x-1/2 space-y-3 rounded-xl border border-gray-700 bg-gray-900/95 p-4 shadow-xl"
      >
        <div className="flex items-center gap-2 text-sm">
          <Loader2 size={14} className="animate-spin text-indigo-400" />
          <span className="font-medium">{stopping ? "Stopping…" : status === "queued" ? "Waiting in the queue…" : "Translating this page…"}</span>
          <button
            type="button"
            onClick={stop}
            disabled={stopping}
            title="Stop this run: what it finished is kept, and the page can be run again"
            className="ml-auto flex items-center gap-1 rounded-md border border-gray-700 px-2 py-0.5 text-xs text-gray-300 hover:border-red-500/60 hover:text-red-300 disabled:opacity-50"
          >
            <Square size={10} className="fill-current" />
            Stop
          </button>
        </div>
        <p className="text-xs text-gray-400">
          Editing is paused while the page runs; its new images come in when the run is over.
        </p>
        {job.status === "idle" && job.lines.length === 0 ? (
          <p className="text-xs text-gray-500">Waiting for progress…</p>
        ) : (
          <JobProgress job={job} maxLogHeight="max-h-[30vh]" />
        )}
      </div>
    </div>
  );
}

/** Where the compared page sits in its viewport: its scale, and its top-left corner in viewport pixels. */
interface CompareView {
  zoom: number;
  x: number;
  y: number;
}

/** Room left around the page when it is fitted, in screen pixels. */
const FIT_MARGIN = 16;

/**
 * Two stage images on top of each other with a slider revealing the left one. The wheel works as it does on the
 * editing canvas — the same wheel mode, Shift and Ctrl — and dragging the page moves it.
 */
export function StageCompare({ imageUrl, onTurnPage }: { imageUrl: (file: PageImage) => string; onTurnPage: TurnPage }) {
  const [left, setLeft] = useState<PageImage>("original.png");
  const [right, setRight] = useState<PageImage>("result.png");
  const [split, setSplit] = useState(50);
  const wheelMode = useCanvasStore((state) => state.wheelMode);

  const viewport = useRef<HTMLDivElement>(null);
  /** The page's size in image pixels, from whichever image loads first: every stage image shares it, and the right one
   * may not exist yet (no result before a render) */
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const measure = (e: SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
    // A size of nothing would make every fit divide by zero, and stick: the first size measured is kept
    if (width <= 0 || height <= 0) return;
    setSize((current) => current ?? { width, height });
  };
  const [view, setView] = useState<CompareView | null>(null);
  // The view as it stands, written as it changes: wheel events arriving faster than renders each build on the last,
  // and what follows from a change (taking the view over) happens beside it, not inside a state updater
  const liveView = useRef<CompareView | null>(null);
  const show = useCallback((next: CompareView) => {
    liveView.current = next;
    setView(next);
  }, []);

  const fit = useCallback(() => {
    const el = viewport.current;
    if (!el || !size) return;
    // No room yet (laid out at nothing): wait for some, which the resize below will bring
    if (el.clientWidth <= 2 * FIT_MARGIN || el.clientHeight <= 2 * FIT_MARGIN) return;
    const zoom = clampZoom(Math.min(
      (el.clientWidth - 2 * FIT_MARGIN) / size.width,
      (el.clientHeight - 2 * FIT_MARGIN) / size.height,
    ));
    show({ zoom, x: (el.clientWidth - size.width * zoom) / 2, y: (el.clientHeight - size.height * zoom) / 2 });
  }, [size, show]);
  // The page stays fitted — when it loads, and as the viewport resizes (the side panel, the window) — until it is
  // zoomed or moved; from then it stays where it was put, until Fit hands it back. Switching images keeps the view
  const following = useRef(true);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    if (following.current) fit();
    const resized = new ResizeObserver(() => {
      if (following.current) fit();
    });
    resized.observe(el);
    return () => resized.disconnect();
  }, [fit]);
  const refit = () => {
    following.current = true;
    fit();
  };
  /** A change somebody made to the view: from now on it is theirs, and resizing leaves it alone. */
  const adjust = useCallback((change: (view: CompareView) => CompareView) => {
    const before = liveView.current;
    // Nothing to adjust before the first fit, and nothing taken over either
    if (!before) return;
    const next = change(before);
    // A change that changes nothing (zooming out at the smallest zoom) doesn't take the view over
    if (next.zoom === before.zoom && next.x === before.x && next.y === before.y) return;
    following.current = false;
    show(next);
  }, [show]);

  /** Zooms by `factor`, keeping the page point under (px, py) — viewport pixels — where it is. */
  const zoomAt = useCallback((factor: number, px: number, py: number) => {
    adjust((view) => {
      const zoom = clampZoom(view.zoom * factor);
      const scale = zoom / view.zoom;
      return { zoom, x: px - (px - view.x) * scale, y: py - (py - view.y) * scale };
    });
  }, [adjust]);
  const zoomAtCentre = (factor: number) => {
    const el = viewport.current;
    if (el) zoomAt(factor, el.clientWidth / 2, el.clientHeight / 2);
  };

  // What the wheel listener reads: the page is there to be seen, or neither of its images is; and where turning goes
  const shown = useRef(false);
  const turnPage = useRef(onTurnPage);
  turnPage.current = onTurnPage;

  // A listener of our own rather than onWheel: React's is passive, and the page itself must not scroll
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const intent = wheelIntent(e, useCanvasStore.getState().wheelMode, el.clientHeight);
      if ("zoom" in intent) {
        const rect = el.getBoundingClientRect();
        zoomAt(intent.zoom, e.clientX - rect.left, e.clientY - rect.top);
      } else if ("turn" in intent) {
        if (e.buttons !== 0) return;
        const turn = pageTurner.feed(intent.turn, e.timeStamp, shown.current);
        if (turn !== 0) turnPage.current(turn);
      } else {
        const { dx, dy } = intent.pan;
        adjust((view) => ({ ...view, x: view.x - dx, y: view.y - dy }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt, adjust]);

  // Dragging the page moves it; the pointer is captured, so a drag that leaves the viewport keeps going
  const drag = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY };
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    if (!from || from.pointer !== e.pointerId) return;
    const dx = e.clientX - from.x, dy = e.clientY - from.y;
    drag.current = { ...from, x: e.clientX, y: e.clientY };
    if (dx !== 0 || dy !== 0) adjust((view) => ({ ...view, x: view.x + dx, y: view.y + dy }));
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
  };

  // A stage not made yet (no result before a render, no SFX pass) fails to load: that side is missing, and the other
  // shows whole rather than cut at the split. Each side keeps what it shows until the next image has loaded
  const leftImage = useSwappedImage(imageUrl(left));
  const rightImage = useSwappedImage(imageUrl(right));
  const leftMissing = leftImage.missing;
  const rightMissing = rightImage.missing;
  shown.current = size !== null || (leftMissing && rightMissing);
  const missing = [leftMissing && left, rightMissing && right].filter((file): file is PageImage => !!file);

  const select = (value: PageImage, onChange: (file: PageImage) => void, label: string) => (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(PAGE_IMAGES.find((img) => img.file === e.target.value)?.file ?? value)}
      className="bg-gray-900 border border-gray-700 rounded-md px-2 py-1 text-xs"
    >
      {PAGE_IMAGES.map((img) => (
        <option key={img.file} value={img.file}>{img.label}</option>
      ))}
    </select>
  );

  return (
    <section className="flex-1 min-w-0 min-h-0 flex flex-col">
      <div className="flex flex-wrap items-center gap-3 px-4 py-2 border-b border-gray-800">
        {select(left, setLeft, "Left image")}
        <input
          type="range"
          aria-label="Comparison split between the left and right image"
          min={0}
          max={100}
          value={split}
          onChange={(e) => setSplit(Number(e.target.value))}
          className="flex-1 min-w-24"
        />
        {select(right, setRight, "Right image")}
        {missing.length > 0 && (
          <span className="text-xs text-amber-400">
            {missing.map((file) => PAGE_IMAGES.find((img) => img.file === file)?.label ?? file).join(" and ")} not made yet
          </span>
        )}
        <WheelModeButtons />
        <ZoomControls
          zoom={view?.zoom ?? 1}
          onZoomBy={zoomAtCentre}
          onZoomTo={(value) => zoomAtCentre(value / (liveView.current?.zoom ?? 1))}
          onFit={refit}
        />
        <span className="hidden xl:inline text-xs text-gray-500">{WHEEL_HINTS[wheelMode]}, Ctrl+wheel zooms, drag to move</span>
      </div>
      <div
        ref={viewport}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className={`relative flex-1 min-h-0 overflow-hidden touch-none select-none ${dragging ? "cursor-grabbing" : "cursor-grab"}`}
      >
        <div
          className="absolute left-0 top-0 origin-top-left"
          style={{
            width: size?.width,
            height: size?.height,
            transform: view ? `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` : undefined,
            // Measured first, shown once it has been fitted
            visibility: view ? "visible" : "hidden",
          }}
        >
          {rightImage.src !== null && (
            <img src={rightImage.src} alt="" draggable={false} onLoad={measure} className="absolute inset-0 h-full w-full max-w-none" />
          )}
          {leftImage.src !== null && (
            <img
              src={leftImage.src}
              alt=""
              draggable={false}
              onLoad={measure}
              className="absolute inset-0 h-full w-full max-w-none"
              style={{ clipPath: rightMissing ? undefined : `inset(0 ${100 - split}% 0 0)` }}
            />
          )}
        </div>
        {/* Outside the scaled layer, so the line stays one width at any zoom */}
        {view && size && missing.length === 0 && (
          <div
            className="absolute w-0.5 bg-indigo-400 pointer-events-none"
            style={{ left: view.x + (size.width * view.zoom * split) / 100, top: view.y, height: size.height * view.zoom }}
          />
        )}
      </div>
    </section>
  );
}

const clampZoom = (zoom: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

/**
 * What to show for an image asked for at `url`: the image shown before, until the new one has loaded and decoded aside,
 * so a new version or another stage replaces it without a blank or a broken image in between. `missing` when `url`
 * can't be loaded — a stage not made yet — and then nothing is shown. A failure belongs to its address, which is the
 * image and its version (image-versions.ts): a version that only moves when the file may have changed is tried again
 * only then.
 */
function useSwappedImage(url: string): { src: string | null; missing: boolean } {
  const [state, setState] = useState<{ src: string | null; failed: string | null }>({ src: null, failed: null });
  useEffect(() => {
    let cancelled = false;
    const image = new Image();
    image.onload = () => {
      // Decoded before it is swapped in, so the swap itself doesn't wait on it; a decode that fails still shows it
      image.decode().catch(() => undefined).then(() => {
        if (!cancelled) setState({ src: url, failed: null });
      });
    };
    image.onerror = () => {
      if (!cancelled) setState({ src: null, failed: url });
    };
    image.src = url;
    return () => {
      cancelled = true;
      image.onload = null;
      image.onerror = null;
    };
  }, [url]);
  return { src: state.src, missing: state.failed === url };
}

/** A finalized page: only its final image is left, and what can still be done with it. */
export function FinalizedView({ rawKept, imageUrl, onTurnPage }: { rawKept: boolean; imageUrl: string; onTurnPage: TurnPage }) {
  const container = useRef<HTMLDivElement>(null);
  useWheelTurns(container, onTurnPage);
  return (
    <div ref={container} className="flex flex-1 min-h-0 flex-col items-center gap-3 overflow-y-auto p-6">
      <p className="max-w-xl text-center text-sm text-gray-400">
        This page is finalized: its working files, regions and stages were removed, and this is its final image.{" "}
        {rawKept
          ? "The original is kept, so Redo job in the actions menu can rebuild it."
          : "Its original was deleted too, so it is read-only."}
      </p>
      <img src={imageUrl} alt="The finished page" className="max-h-[80vh] max-w-full object-contain" />
    </div>
  );
}
