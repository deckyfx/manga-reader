import { useEffect, useRef, type RefObject } from "react";
import type { Point } from "./layout";

/** What the reader does with what a finger or the mouse did on the page. */
export interface GestureHandlers {
  /**
   * A tap or click that didn't move, at a point relative to the view's corner. Answers whether it did something (turned
   * the page): only a tap that did nothing can be the first half of a double tap, so tapping quickly through pages
   * never zooms.
   */
  onTap: (at: Point) => boolean;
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

/** A tap moves less than this, in CSS pixels. */
const TAP_SLOP = 10;
/** And lasts less than this. */
const TAP_MS = 350;
/** Two taps this close in time and place are a double tap. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP = 30;
/** A swipe goes at least this far, mostly sideways, within SWIPE_MS. */
const SWIPE_DISTANCE = 50;
const SWIPE_MS = 700;

interface Contact {
  startX: number;
  startY: number;
  x: number;
  y: number;
  startedAt: number;
  type: string;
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
    let lastTap: { at: Point; time: number } | null = null;

    const local = (e: { clientX: number; clientY: number }): Point => {
      const box = view.getBoundingClientRect();
      return { x: e.clientX - box.left, y: e.clientY - box.top };
    };
    const pair = (): [Contact, Contact] | null => {
      const [a, b] = [...contacts.values()];
      return a && b ? [a, b] : null;
    };
    const spread = ([a, b]: [Contact, Contact]): number => Math.hypot(a.x - b.x, a.y - b.y);
    const middle = ([a, b]: [Contact, Contact]): Point => local({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 });

    const onDown = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      // A control inside the view (the end of a strip's "next chapter") is pressed, not tapped through
      if (e.target instanceof Element && e.target.closest("button, a[href], input")) return;
      contacts.set(e.pointerId, { startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, startedAt: e.timeStamp, type: e.pointerType });
      if (contacts.size === 1) spent = false;
      const both = pair();
      if (both && contacts.size === 2) {
        spent = true;
        pinchFrom = spread(both);
        pinchAt = middle(both);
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
        const at = middle(both);
        latest.current.onPinch(spread(both) / pinchFrom, pinchAt, at);
        pinchAt = at;
        return;
      }
      // A mouse dragging the page: scroll it, as a finger would. Captured once it is a drag (not before, or a click
      // would land on the view rather than what was clicked), so letting go outside the view still ends it
      if (contact.type === "mouse" && (e.buttons & 1) === 1 && Math.hypot(e.clientX - contact.startX, e.clientY - contact.startY) > TAP_SLOP / 2) {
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
      if (spent) return;
      const dx = e.clientX - contact.startX;
      const dy = e.clientY - contact.startY;
      const took = e.timeStamp - contact.startedAt;
      if (contact.type !== "mouse" && Math.abs(dx) >= SWIPE_DISTANCE && Math.abs(dx) > 1.5 * Math.abs(dy) && took < SWIPE_MS) {
        lastTap = null;
        latest.current.onSwipe(dx > 0 ? "right" : "left");
        return;
      }
      if (Math.hypot(dx, dy) > TAP_SLOP || took > TAP_MS) return;
      const at = local(e);
      if (lastTap && e.timeStamp - lastTap.time < DOUBLE_TAP_MS && Math.hypot(at.x - lastTap.at.x, at.y - lastTap.at.y) < DOUBLE_TAP_SLOP) {
        lastTap = null;
        latest.current.onDoubleTap(at);
        return;
      }
      lastTap = latest.current.onTap(at) ? null : { at, time: e.timeStamp };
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
    view.addEventListener("pointerup", onUp);
    view.addEventListener("pointercancel", onCancel);
    view.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      view.removeEventListener("pointerdown", onDown);
      view.removeEventListener("pointermove", onMove);
      view.removeEventListener("pointerup", onUp);
      view.removeEventListener("pointercancel", onCancel);
      view.removeEventListener("wheel", onWheel);
    };
  }, [viewRef]);
}
