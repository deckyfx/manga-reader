import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ReaderBubble, ReadPage } from "../api";
import { boxStyle, bubbleAt, pageRects, viewToContent } from "./bubbles";
import { clampZoom, contentSize, fitPages, pageAtScroll, pageTop, scrollForZoom, TAP_ZOOM, centredOffset, type FitMode, type Point, type Size } from "./layout";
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
  /** A tap or click on one side of the view; answers whether it did anything. */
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
  const sizes = useMemo(
    () => (view.width > 0 ? fitPages(shown.map((i) => pages[i]!), fit, view, flow) : []),
    [shown, pages, fit, view, flow],
  );
  const content = useMemo(() => contentSize(sizes, flow), [sizes, flow]);
  const heights = useMemo(() => sizes.map((size) => size.height * zoom), [sizes, zoom]);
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
    // Only a pan: the size is unchanged, so no render is coming to apply the scroll
    if (to === from) {
      scroller.scrollTo({ left: pendingScroll.current.x, top: pendingScroll.current.y });
      pendingScroll.current = null;
    }
  }, [view, content]);

  // The page at its new size is laid out: put the focus back under the finger before it is painted
  useLayoutEffect(() => {
    const target = pendingScroll.current;
    if (!target || !scrollerRef.current) return;
    pendingScroll.current = null;
    scrollerRef.current.scrollTo({ left: target.x, top: target.y });
  }, [zoom]);

  useEffect(() => {
    const timer = setTimeout(() => setDetailZoom(zoom), DETAIL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [zoom]);

  // A new page or spread starts unzoomed at its top — at its right edge for right-to-left, where reading starts
  const shownKey = strip ? "strip" : shown.map((i) => pages[i]?.id).join(",");
  useLayoutEffect(() => {
    if (strip) return;
    zoomRef.current = 1;
    setZoom(1);
    pendingScroll.current = null;
    const scroller = scrollerRef.current;
    scroller?.scrollTo({ top: 0, left: rtl ? scroller.scrollWidth : 0 });
  }, [shownKey, strip, rtl]);

  // The strip: the page the reader is on, as last reported, so scrolling to a page only happens when it was chosen
  // from outside (the page box, Home / End, a new chapter) and not when the reader scrolled there
  const reported = useRef<number | null>(null);
  /** The chapter the strip was last placed in: a new one is placed afresh, even at the same page number. */
  const placedIn = useRef<readonly ReadPage[] | null>(null);
  const contentTop = centredOffset(view.height, content.height * zoom);
  useLayoutEffect(() => {
    if (!strip || view.height === 0 || heights.length === 0) return;
    if (reported.current === pageIndex && placedIn.current === pages) return;
    reported.current = pageIndex;
    placedIn.current = pages;
    scrollerRef.current?.scrollTo({ top: pageTop(heights, pageIndex) + contentTop });
    // Only a change of page, chapter or the strip's own layout moves it; a zoom keeps its own focus
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strip, pages, pageIndex, view.width, view.height, fit, heights.length]);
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
      const at = pageAtScroll(heights, scroller.scrollTop, view.height, contentTop);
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
    const point = viewToContent(at, { x: scroller.scrollLeft, y: scroller.scrollTop }, view, { width: content.width * zoomNow, height: content.height * zoomNow });
    const shownPages = shown.map((i) => pages[i]!);
    const hit = bubbleAt(
      point,
      pageRects(sizes, flow, zoomNow, rtl),
      shownPages.map((page) => ({ width: page.width, height: page.height, bubbles: bubbles.get(page.id) ?? [] })),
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
      return side ? props.onTapSide(side) : false;
    },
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
      const width = fitPages(group.map((i) => pages[i]!), fit, view, "row")[group.indexOf(index)]?.width ?? view.width;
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
  }, [strip, shown, pages, groups, mode, fit, view, originals]);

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
        <div className={`m-auto flex shrink-0 ${strip ? "flex-col items-center" : rtl ? "flex-row-reverse" : "flex-row"}`}>
          {shown.map((index, k) => {
            const page = pages[index]!;
            const size = sizes[k];
            if (!size) return null;
            const width = size.width * zoom;
            const height = size.height * zoom;
            const sources = pageSources(page, drawsOriginal(page, originals));
            // The strip fetches the page being read and the next few now, the rest as they come near
            const eager = !strip || (index >= pageIndex - 1 && index <= pageIndex + 3);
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
                />
                {/* Where the bubbles are, so a reader knows what a tap will open; they take no pointer of their own */}
                {pageBubbles?.map((bubble) => {
                  const chosen = selected?.pageId === page.id && selected.place === bubble.place;
                  return (
                    <span
                      key={bubble.place}
                      aria-hidden
                      className={`pointer-events-none absolute rounded-sm border ${chosen ? "border-sky-300 bg-sky-300/20" : "border-sky-400/50 bg-sky-400/5"}`}
                      style={boxStyle(bubble, page)}
                    />
                  );
                })}
              </div>
            );
          })}
          {strip && props.stripEnd}
        </div>
      </div>
    </div>
  );
}
