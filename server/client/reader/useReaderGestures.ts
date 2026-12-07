import { useEffect, useRef, type RefObject } from "react";
import { completesDoubleTap, DRAG_START, strokeKind, type WaitingTap } from "./gestures";
import type { Point } from "./layout";

/** What the reader does with what a finger or the mouse did on the page. */
export interface GestureHandlers {
  /**
   * A tap or click that didn't move, at a point relative to the view's corner. Answers whether it did something (turned
   * the page): only a tap that did nothing can be the first half of a double tap, so tapping quickly through pages
   * never zooms.
   */
  onTap: (at: Point) => boolean;
  /** Whether a point is where a double tap zooms (the middle third); a tap anywhere else is a side's own tap. */
  inMiddle: (at: Point) => boolean;
  onDoubleTap: (at: Point) => void;
  /** A quick sideways stroke of one finger with nothing to scroll sideways. */
  onSwipe: (direction: "left" | "right") => void;
  /**
   * Two fingers: how far apart they are against when they landed, and where their midpoint was and is now, so the
   * pinch can move the page as well as zoom it.
   */
  onPinch: (ratio: number, from: Point, to: Point) => void;
  onPinchStart: () => void;
  /** Ctrl and the wheel, which is also what a trackpad's pinch sends: zoom by `factor` about the pointer. */
  onWheelZoom: (factor: number, focus: Point) => void;
}

interface Contact {
  startX: number;
  startY: number;
  x: number;
  y: number;
  startedAt: number;
  type: string;
  /** A mouse that has started moving the page: letting go ends the drag, and is no click. */
  dragged: boolean;
}

/**
 * Taps, double taps, swipes, pinches and mouse drags on the reader's scrolling view, from pointer events.
 *
 * Scrolling a page that is larger than the view is left to the browser (`touch-action` on the view allows it), so a
 * zoomed page flings like any other content; this hook handles only what the browser doesn't. A mouse drag scrolls
 * the view too, since a mouse has no other way to move a zoomed page but the scroll bars.
 */
export function useReaderGestures(viewRef: RefObject<HTMLElement | null>, handlers: GestureHandlers): void {
  // The latest handlers, without attaching the listeners again on every render
  const latest = useRef(handlers);
  latest.current = handlers;

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const contacts = new Map<number, Contact>();
    /** Set once two fingers are down, or a pointer was taken by the browser: what follows is no tap or swipe. */
    let spent = false;
    let pinchFrom = 0;
    let pinchAt: Point = { x: 0, y: 0 };
    let lastTap: WaitingTap | null = null;

    const local = (e: { clientX: number; clientY: number }): Point => {
      const box = view.getBoundingClientRect();
      return { x: e.clientX - box.left, y: e.clientY - box.top };
    };
    const pair = (): [Contact, Contact] | null => {
      const [a, b] = [...contacts.values()];
      return a && b ? [a, b] : null;
    };
    const spread = ([a, b]: [Contact, Contact]): number => Math.hypot(a.x - b.x, a.y - b.y);
    const midpoint = ([a, b]: [Contact, Contact]): Point => local({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 });

    const onDown = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      // A control inside the view (the end of a strip's "next chapter") is pressed, not tapped through
      if (e.target instanceof Element && e.target.closest("button, a[href], input")) return;
      contacts.set(e.pointerId, { startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, startedAt: e.timeStamp, type: e.pointerType, dragged: false });
      if (contacts.size === 1) spent = false;
      const both = pair();
      if (both && contacts.size === 2) {
        spent = true;
        pinchFrom = spread(both);
        pinchAt = midpoint(both);
        latest.current.onPinchStart();
      }
    };

    const onMove = (e: PointerEvent) => {
      const contact = contacts.get(e.pointerId);
      if (!contact) return;
      const dx = e.clientX - contact.x;
      const dy = e.clientY - contact.y;
      contact.x = e.clientX;
      contact.y = e.clientY;
      const both = pair();
      if (both && pinchFrom > 0) {
        const at = midpoint(both);
        latest.current.onPinch(spread(both) / pinchFrom, pinchAt, at);
        pinchAt = at;
        return;
      }
      // A mouse dragging the page: scroll it, as a finger would. Captured once it is a drag (not before, or a click
      // would land on the view rather than what was clicked), so letting go outside the view still ends it
      if (contact.type === "mouse" && (e.buttons & 1) === 1 && (contact.dragged || Math.hypot(e.clientX - contact.startX, e.clientY - contact.startY) > DRAG_START)) {
        contact.dragged = true;
        if (!view.hasPointerCapture(e.pointerId)) view.setPointerCapture(e.pointerId);
        view.scrollBy(-dx, -dy);
      }
    };

    const onUp = (e: PointerEvent) => {
      const contact = contacts.get(e.pointerId);
      if (!contact) return;
      contacts.delete(e.pointerId);
      if (pinchFrom > 0) {
        // The first finger off ends the pinch; the one left on is not a tap
        pinchFrom = 0;
        return;
      }
      if (spent || contact.dragged) return;
      const kind = strokeKind(e.clientX - contact.startX, e.clientY - contact.startY, e.timeStamp - contact.startedAt, contact.type === "mouse");
      if (kind === "swipe-left" || kind === "swipe-right") {
        lastTap = null;
        latest.current.onSwipe(kind === "swipe-right" ? "right" : "left");
        return;
      }
      if (kind !== "tap") return;
      // A press let go of outside the view isn't a tap on the page
      const at = local(e);
      const box = view.getBoundingClientRect();
      if (at.x < 0 || at.y < 0 || at.x > box.width || at.y > box.height) return;
      const middle = latest.current.inMiddle(at);
      if (completesDoubleTap(lastTap, at, e.timeStamp, middle)) {
        lastTap = null;
        latest.current.onDoubleTap(at);
        return;
      }
      lastTap = latest.current.onTap(at) ? null : { at, time: e.timeStamp, middle };
    };

    // The browser took the pointer (it is scrolling) or the system did: nothing it did counts as a gesture of ours
    const onCancel = (e: PointerEvent) => {
      contacts.delete(e.pointerId);
      spent = true;
      if (contacts.size < 2) pinchFrom = 0;
    };

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      // Ctrl + wheel would zoom the whole page, toolbar and all; here it zooms the reading
      e.preventDefault();
      const pixels = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaY;
      latest.current.onWheelZoom(Math.exp(-pixels / 300), local(e));
    };

    view.addEventListener("pointerdown", onDown);
    view.addEventListener("pointermove", onMove);
    // On the window: a pointer let go of outside the view must still be forgotten, or it would be counted as the first
    // finger of the next touch
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    view.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      view.removeEventListener("pointerdown", onDown);
      view.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      view.removeEventListener("wheel", onWheel);
    };
  }, [viewRef]);
}
