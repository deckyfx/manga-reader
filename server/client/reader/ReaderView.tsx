import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ReaderBubble, ReadPage } from "../api";
import { boxStyle, bubbleAt, contentOrigin, pageRects, viewToContent } from "./bubbles";
import {
  canScroll, clampZoom, contentSize, fitPages, hasSize, loadsEagerly, pageAtScroll, pageTop, scrollForZoom,
  standInShape, TAP_ZOOM,
  type FitMode, type Point, type Size,
} from "./layout";
import { drawsOriginal, pageSources, sizesFor } from "./page-image";
import type { ReadMode } from "./prefs";
import { pagesToPreload } from "./spreads";
import { useReaderGestures } from "./useReaderGestures";

/** What the reader page can ask of the view from its keyboard shortcuts. */
export interface ViewControls {
  /** Zooms by a factor about the middle of the view. */
  zoomBy: (factor: number) => void;
  resetZoom: () => void;
  /** Scrolls by a share of the view's height (the long strip's keys). */
  scrollByView: (share: number) => void;
}

export type Side = "left" | "right";

interface ReaderViewProps {
  pages: readonly ReadPage[];
  mode: ReadMode;
  /** Paged modes: the pages of the chapter grouped as they are shown (one each, or spreads). */
  groups: readonly number[][];
  /** The page being read, as an index. Paged modes show its group; the strip scrolls to it when it changes from outside. */
  pageIndex: number;
  fit: FitMode;
  rtl: boolean;
  controls: RefObject<ViewControls | null>;
  /**
   * A tap or click on one side of the view; answers whether it did anything. In the strip it comes only once the
   * strip can't scroll that way any further, so the side can step into the next or previous chapter.
   */
  onTapSide: (side: Side) => boolean;
  onSwipe: (direction: "left" | "right") => void;
  /** The long strip has been scrolled to another page. */
  onScrolledTo: (pageIndex: number) => void;
  onHoverSide: (side: Side | null) => void;
  /** Shown after the strip's last page. */
  stripEnd?: ReactNode;
  /** Translated pages are drawn from their originals. */
  originals: boolean;
  /**
   * Study mode: each page's bubbles by page id, outlined on the page, and a tap on one is the bubble's rather than a
   * page turn. Null outside study mode.
   */
  bubbles: ReadonlyMap<string, readonly ReaderBubble[]> | null;
  /** The bubble whose popover is open, to mark it. */
  selected: { pageId: string; place: number } | null;
  /** A bubble was tapped in study mode, at a point on the view. */
  onBubble: (page: ReadPage, bubble: ReaderBubble, at: Point) => void;
}

/** The outer third of the view a point is in, or null for the middle. */
const sideOf = (at: Point, width: number): Side | null => {
  const x = at.x / Math.max(1, width);
  return x < 1 / 3 ? "left" : x > 2 / 3 ? "right" : null;
};

/** How long a zoom has to rest before sharper images are asked for, so a pinch doesn't fetch every size on the way. */
const DETAIL_DELAY_MS = 250;

/**
 * The pages on screen: one page or a spread in a row, or the whole chapter as a column (the long strip), sized to the
 * fit and zoomed by pinching, double tapping or Ctrl + wheel. Pages ahead are fetched before they are needed.
 */
export function ReaderView(props: ReaderViewProps) {
  const { pages, mode, groups, pageIndex, fit, rtl, controls, originals, bubbles, selected } = props;
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<Size>({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(1);
  /** The zoom as of the latest gesture, ahead of the render that shows it. */
  const zoomRef = useRef(1);
  /** The zoom the page on screen is laid out at: `zoom` once its render has been committed. */
  const committedZoom = useRef(1);
  /**
   * The real size of pages stored without one (0 × 0 until their size is read), from the image once it has loaded.
   * Until then such a page is drawn at the image's own size and takes no room in the layout's arithmetic.
   */
  const [measured, setMeasured] = useState<Record<string, Size>>({});
  const qc = useQueryClient();
  // A page that won't load may be a session that ended: asking who is signed in lets the layout send a guest to sign in
  // and back here. An image has no status to read, so every failure asks; one small request each
  const recheckSession = useCallback(() => void qc.invalidateQueries({ queryKey: ["me"] }), [qc]);
  /** The zoom images are fetched for: follows `zoom` once it rests. */
  const [detailZoom, setDetailZoom] = useState(1);
  /** Where to scroll once the render at the new zoom is on screen. */
  const pendingScroll = useRef<Point | null>(null);
  const pinchBase = useRef(1);

  const strip = mode === "strip";
  const groupIndex = Math.max(0, groups.findIndex((group) => group.includes(pageIndex)));
  const shown = useMemo(
    () => (strip ? pages.map((_, i) => i) : (groups[groupIndex] ?? [pageIndex])),
    [strip, pages, groups, groupIndex, pageIndex],
  );
  const flow = strip ? "column" : "row";
  const shapeOf = useCallback((page: ReadPage): Size => (hasSize(page) ? page : (measured[page.id] ?? page)), [measured]);
  const sizes = useMemo(
    () => (view.width > 0 ? fitPages(shown.map((i) => shapeOf(pages[i]!)), fit, view, flow) : []),
    [shown, pages, fit, view, flow, shapeOf],
  );
  const content = useMemo(() => contentSize(sizes, flow), [sizes, flow]);
  const heights = useMemo(() => sizes.map((size) => (size?.height ?? 0) * zoom), [sizes, zoom]);
  const overflowX = content.width * zoom > view.width + 1;
  const overflowY = content.height * zoom > view.height + 1;
  // What the browser may do with a finger by itself: scroll where there is something to scroll. Pinching is always
  // ours; and with nothing to scroll sideways, a sideways stroke is ours too (a swipe to turn the page)
  const touchAction = strip
    ? (overflowX ? "pan-x pan-y" : "pan-y")
    : [overflowX ? "pan-x" : "", overflowY ? "pan-y" : ""].filter(Boolean).join(" ") || "none";

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const measure = () => setView({ width: scroller.clientWidth, height: scroller.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  const zoomTo = useCallback((next: number, focus: Point, moved: Point = focus) => {
    const scroller = scrollerRef.current;
    const to = clampZoom(next);
    const from = zoomRef.current;
    if (!scroller || (to === from && moved.x === focus.x && moved.y === focus.y)) return;
    // Two moves can come before the render between them: the scroll still waiting to be applied is where we are
    const scroll = pendingScroll.current ?? { x: scroller.scrollLeft, y: scroller.scrollTop };
    const target = scrollForZoom(scroll, focus, view, content, from, to, moved);
    // Kept in range here, as the browser would, so the next move starts from where the page really is
    const clamp = (value: number, room: number) => Math.min(Math.max(0, room), Math.max(0, value));
    pendingScroll.current = { x: clamp(target.x, content.width * to - view.width), y: clamp(target.y, content.height * to - view.height) };
    zoomRef.current = to;
    setZoom(to);
    // Only a pan, at the zoom already on screen: no render is coming to apply the scroll, so it is applied now. A pan
    // while a new zoom is still to be drawn leaves it to that render, which would otherwise find nothing to apply
    if (to === committedZoom.current) {
      scroller.scrollTo({ left: pendingScroll.current.x, top: pendingScroll.current.y });
      pendingScroll.current = null;
    }
  }, [view, content]);

  // The page at its new size is laid out: put the focus back under the finger before it is painted
  useLayoutEffect(() => {
    committedZoom.current = zoom;
    const target = pendingScroll.current;
    if (!target || !scrollerRef.current) return;
    pendingScroll.current = null;
    scrollerRef.current.scrollTo({ left: target.x, top: target.y });
  }, [zoom]);

  useEffect(() => {
    const timer = setTimeout(() => setDetailZoom(zoom), DETAIL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [zoom]);

  // A new page or spread starts unzoomed at its top — at its right edge for right-to-left, where reading starts. It is
  // placed once its pages have their size (before that there is nothing to scroll), and not again on a resize
  const shownKey = strip ? "strip" : shown.map((i) => pages[i]?.id).join(",");
  const placedKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (strip) return;
    zoomRef.current = 1;
    setZoom(1);
    pendingScroll.current = null;
    placedKey.current = null;
  }, [shownKey, strip]);
  const laidOut = sizes.length > 0 && sizes.every((size) => size !== null);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const key = `${shownKey} ${rtl}`;
    if (strip || !scroller || !laidOut || zoom !== 1 || placedKey.current === key) return;
    placedKey.current = key;
    scroller.scrollTo({ top: 0, left: rtl ? scroller.scrollWidth : 0 });
  });

  // The strip: the page the reader is on, as last reported, so scrolling to a page only happens when it was chosen
  // from outside (the page box, Home / End, a new chapter) and not when the reader scrolled there
  const reported = useRef<number | null>(null);
  /** The chapter the strip was last placed in: a new one is placed afresh, even at the same page number. */
  const placedIn = useRef<readonly ReadPage[] | null>(null);
  /**
   * Where the strip was put when a page was chosen. Until the reader scrolls away from it, the choice stands, even
   * where the strip couldn't be scrolled far enough to bring that page to the reading line (near its end).
   */
  const placedAt = useRef<number | null>(null);
  /** The strip's end of the chapter, centred with the pages in one column, so it moves where they start. */
  const endRef = useRef<HTMLDivElement>(null);
  /**
   * Where the pages start in the scrolling content at a zoom: centred with the strip's end while they are smaller than
   * the view, 0 once they aren't. Read from the end as it is laid out now, so a placement, a scroll and a tap all use
   * the same one, even before the end has been measured anywhere else.
   */
  const originAt = (zoomNow: number): Point => {
    const end = strip && endRef.current ? { width: endRef.current.offsetWidth, height: endRef.current.offsetHeight } : undefined;
    return contentOrigin(view, { width: content.width * zoomNow, height: content.height * zoomNow }, end);
  };
  // Where the chosen page starts depends on every page above it: one whose size isn't known yet (measured once its
  // image loads, fetched at once for this; one that fails takes a stand-in shape) leaves the placement waiting, and it
  // is made when the last of them is measured
  const placeable = strip && sizes.length > pageIndex && sizes.slice(0, pageIndex + 1).every((size) => size !== null && size !== undefined);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!strip || !scroller || view.height === 0 || heights.length === 0 || !placeable) return;
    if (reported.current === pageIndex && placedIn.current === pages) return;
    reported.current = pageIndex;
    placedIn.current = pages;
    // The page's top at the reading line's own place, so reading the position back gives this page
    scroller.scrollTo({ top: pageTop(heights, pageIndex) + originAt(zoom).y });
    placedAt.current = scroller.scrollTop;
    // Only a change of page, chapter or the strip's own layout moves it; a zoom keeps its own focus
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strip, pages, pageIndex, view.width, view.height, fit, heights.length, placeable]);
  useEffect(() => {
    if (!strip) reported.current = null;
  }, [strip]);

  const onScroll = useRef<number | null>(null);
  const handleScroll = () => {
    if (!strip || onScroll.current !== null) return;
    onScroll.current = requestAnimationFrame(() => {
      onScroll.current = null;
      const scroller = scrollerRef.current;
      if (!scroller) return;
      if (placedAt.current !== null && Math.abs(scroller.scrollTop - placedAt.current) < 1) return;
      placedAt.current = null;
      const at = pageAtScroll(heights, { top: scroller.scrollTop, view: scroller.clientHeight, content: scroller.scrollHeight }, originAt(zoomRef.current).y);
      if (at !== reported.current) {
        reported.current = at;
        props.onScrolledTo(at);
      }
    });
  };

  useEffect(() => {
    const middle = (): Point => ({ x: view.width / 2, y: view.height / 2 });
    controls.current = {
      zoomBy: (factor) => zoomTo(zoomRef.current * factor, middle()),
      resetZoom: () => zoomTo(1, middle()),
      scrollByView: (share) => scrollerRef.current?.scrollBy({ top: view.height * share, behavior: "smooth" }),
    };
  }, [controls, view, zoomTo]);

  /** The bubble under a point on the view, in study mode, with its page. */
  const bubbleUnder = (at: Point): { page: ReadPage; bubble: ReaderBubble } | null => {
    const scroller = scrollerRef.current;
    if (!bubbles || !scroller) return null;
    const zoomNow = zoomRef.current;
    const point = viewToContent(at, { x: scroller.scrollLeft, y: scroller.scrollTop }, originAt(zoomNow));
    const shownPages = shown.map((i) => pages[i]!);
    const hit = bubbleAt(
      point,
      pageRects(sizes, flow, zoomNow, rtl),
      shownPages.map((page) => ({ ...shapeOf(page), bubbles: bubbles.get(page.id) ?? [] })),
    );
    return hit ? { page: shownPages[hit.page]!, bubble: hit.bubble } : null;
  };

  useReaderGestures(scrollerRef, {
    onTap: (at) => {
      // In study mode a bubble takes the tap; anywhere else on the page still turns it
      const hit = bubbleUnder(at);
      if (hit) {
        props.onBubble(hit.page, hit.bubble, at);
        return true;
      }
      const side = sideOf(at, view.width);
      if (!side) return false;
      const scroller = scrollerRef.current;
      // The strip scrolls a screen while it can; at its ends the side steps into the next or previous chapter
      if (strip && scroller) {
        const direction = side === "right" ? 1 : -1;
        if (canScroll({ top: scroller.scrollTop, view: scroller.clientHeight, content: scroller.scrollHeight }, direction)) {
          scroller.scrollBy({ top: view.height * 0.9 * direction, behavior: "smooth" });
          return true;
        }
      }
      return props.onTapSide(side);
    },
    inMiddle: (at) => sideOf(at, view.width) === null,
    onDoubleTap: (at) => zoomTo(zoomRef.current > 1 ? 1 : TAP_ZOOM, at),
    onSwipe: (direction) => {
      if (!strip && zoomRef.current === 1) props.onSwipe(direction);
    },
    onPinchStart: () => {
      pinchBase.current = zoomRef.current;
    },
    onPinch: (ratio, from, to) => zoomTo(pinchBase.current * ratio, from, to),
    onWheelZoom: (factor, at) => zoomTo(zoomRef.current * factor, at),
  });

  // Pages ahead in reading order are fetched now, at the size they will be shown, so turning to them is instant. The
  // strip does the same by loading its next pages eagerly
  const preloaded = useRef(new Map<string, HTMLImageElement>());
  useEffect(() => {
    if (strip || view.width === 0) return;
    const keep = new Map<string, HTMLImageElement>();
    for (const index of pagesToPreload(shown, pages.length, mode === "double" ? 4 : 3, 1)) {
      const page = pages[index]!;
      const group = groups.find((candidate) => candidate.includes(index)) ?? [index];
      const width = fitPages(group.map((i) => shapeOf(pages[i]!)), fit, view, "row")[group.indexOf(index)]?.width ?? view.width;
      const sources = pageSources(page, drawsOriginal(page, originals));
      const key = `${sources.src} ${Math.round(width)}`;
      const image = preloaded.current.get(key) ?? new Image();
      if (!preloaded.current.has(key)) {
        // sizes and srcset before src, so the browser chooses once, the way the page's own image will
        image.decoding = "async";
        image.sizes = sizesFor(width);
        if (sources.srcSet) image.srcset = sources.srcSet;
        image.src = sources.src;
      }
      keep.set(key, image);
    }
    // Held until the reader has moved on, so the browser keeps them ready
    preloaded.current = keep;
  }, [strip, shown, pages, groups, mode, fit, view, shapeOf, originals]);

  const handleHover = (e: React.MouseEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    props.onHoverSide(sideOf({ x: e.clientX - box.left, y: e.clientY - box.top }, box.width));
  };

  return (
    <div
      ref={scrollerRef}
      className="absolute inset-0 overflow-auto overscroll-contain select-none"
      style={{ touchAction }}
      onScroll={handleScroll}
      onMouseMove={handleHover}
      onMouseLeave={() => props.onHoverSide(null)}
    >
      {/* Centred while smaller than the view; auto margins don't push content off the start once it is larger */}
      <div className="flex min-h-full min-w-full">
        <div className={`m-auto flex shrink-0 ${strip ? "flex-col items-center" : rtl ? "flex-row-reverse items-center" : "flex-row items-center"}`}>
          {shown.map((index, k) => {
            const page = pages[index]!;
            const size = sizes[k];
            if (size === undefined) return null;
            const eager = loadsEagerly(index, pageIndex, strip, size !== null);
            if (size === null) {
              // No size stored for this page yet: drawn as the image is, and measured once it has loaded so the
              // layout can size it properly. No srcset either (see pageSources), so what loads is the image itself
              return (
                <img
                  key={page.id}
                  src={pageSources(page).src}
                  loading={eager ? "eager" : "lazy"}
                  draggable={false}
                  alt={page.name ?? `Page ${index + 1}`}
                  className="block max-w-none"
                  onLoad={(e) => {
                    const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
                    if (width > 0 && height > 0) setMeasured((known) => ({ ...known, [page.id]: { width, height } }));
                  }}
                  // One that fails has no size to give: it takes a page's usual shape, so the pages below it can
                  // still be placed rather than waiting on it for good
                  onError={() => {
                    setMeasured((known) => ({ ...known, [page.id]: standInShape(pages.map(shapeOf), index) }));
                    recheckSession();
                  }}
                />
              );
            }
            const width = size.width * zoom;
            const height = size.height * zoom;
            const sources = pageSources(page, drawsOriginal(page, originals));
            const pageBubbles = bubbles?.get(page.id);
            return (
              <div key={page.id} className="relative shrink-0" style={{ width, height }}>
                <img
                  src={sources.src}
                  srcSet={sources.srcSet}
                  sizes={sizesFor(size.width * Math.max(1, detailZoom))}
                  width={Math.round(width)}
                  height={Math.round(height)}
                  style={{ width, height }}
                  loading={eager ? "eager" : "lazy"}
                  decoding="async"
                  draggable={false}
                  alt={page.name ?? `Page ${index + 1}`}
                  className="block max-w-none"
                  onError={recheckSession}
                />
                {/* Where the bubbles are, so a reader knows what a tap will open; they take no pointer of their own */}
                {pageBubbles?.map((bubble) => {
                  const chosen = selected?.pageId === page.id && selected.place === bubble.place;
                  return (
                    <span
                      key={bubble.place}
                      aria-hidden
                      className={`pointer-events-none absolute rounded-sm border ${chosen ? "border-sky-300 bg-sky-300/20" : "border-sky-400/50 bg-sky-400/5"}`}
                      style={boxStyle(bubble, shapeOf(page))}
                    />
                  );
                })}
              </div>
            );
          })}
          {strip && <div ref={endRef}>{props.stripEnd}</div>}
        </div>
      </div>
    </div>
  );
}
