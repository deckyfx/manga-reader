import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft, BookOpen, ChevronLeft, ChevronRight, Columns2, GalleryVertical, GraduationCap, Languages, Loader2, Maximize,
  MessageSquare, Minimize, MoveHorizontal, MoveVertical, RectangleVertical, Scan, Search,
} from "lucide-react";
import { getChapter, getChapterBubbles, type ReadPage, type ReaderBubble } from "../api";
import { BubblePopover } from "../reader/BubblePopover";
import type { Point } from "../reader/layout";
import { Reviews } from "../components/Reviews";
import { useSaveReadingProgress } from "../hooks/useReadingProgress";
import { loadLayout, saveLayout, type ReadMode, type SeriesLayout } from "../reader/prefs";
import { ReaderView, type Side, type ViewControls } from "../reader/ReaderView";
import { pairPages, spreadOf, stepFrom } from "../reader/spreads";
import { useReadingStore, type FitMode } from "../stores/reading";

/** How far one press of + or − zooms. */
const KEY_ZOOM = 1.25;

/**
 * The reader: one page at a time, two side by side, or the chapter as one long strip, right to left by default (the
 * series decides). Click or tap the right side for the next page and the left for the previous, swipe, or use the
 * arrow keys (which follow the reading direction); pinch, double tap the middle or Ctrl + wheel to zoom. The pages
 * ahead are fetched before they are needed, and the chapter's last page steps into the next chapter.
 */
export function ReaderPage() {
  const { id = "", n = "1" } = useParams();
  const chapterId = Number(id);
  // A fractional or junk `n` from the URL would index the page array with a fraction and read as "page missing"
  const requested = Number(n);
  const pageNumber = Number.isInteger(requested) && requested >= 1 ? requested : 1;
  const navigate = useNavigate();

  const chapterQ = useQuery({ queryKey: ["chapter", chapterId], queryFn: () => getChapter(chapterId), enabled: Number.isFinite(chapterId) });

  const { fit, showReviews, study, originals } = useReadingStore();
  const { setFit, setShowReviews, setStudy, setOriginals } = useReadingStore.getState();
  // Study mode's bubbles: every page of the chapter at once, so the strip and spreads have theirs without asking again
  const bubblesQ = useQuery({
    queryKey: ["chapter-bubbles", chapterId],
    queryFn: () => getChapterBubbles(chapterId),
    enabled: study && Number.isFinite(chapterId),
  });
  // Only bubbles of the publish whose image is on screen: after a page is published again, the chapter and its bubbles
  // are fetched apart, and until both have the new revision the old outlines would sit on the new image, or the other
  // way round
  const bubbles = useMemo(() => {
    if (!study || !bubblesQ.data || !chapterQ.data) return null;
    const shownRevision = new Map(chapterQ.data.pages.map((page) => [page.id, page.revision]));
    return new Map(bubblesQ.data.pages
      .filter((entry) => shownRevision.get(entry.page_id) === entry.revision)
      .map((entry) => [entry.page_id, entry.bubbles]));
  }, [study, bubblesQ.data, chapterQ.data]);
  // Where the two disagree, the one that is behind is fetched again, so they come to agree: a page published since the
  // chapter was loaded gets its new image, and bubbles fetched before a publish get the new ones. Nothing else would
  // ask, and until they agree that page's bubbles stay hidden behind a "catching up" in the footer
  const behind = useMemo(() => {
    if (!study || !bubblesQ.data || !chapterQ.data) return null;
    const bubbleRevision = new Map(bubblesQ.data.pages.map((entry) => [entry.page_id, entry.revision]));
    let chapter = false;
    let ofBubbles = false;
    // Both name every page of the chapter (the bubbles an unpublished one with none), so a page only one of them names
    // was filed or removed between the two fetches, and which came first can't be told: both are fetched again
    const chapterIds = new Set(chapterQ.data.pages.map((page) => page.id));
    if (bubblesQ.data.pages.some((entry) => !chapterIds.has(entry.page_id))) {
      chapter = true;
      ofBubbles = true;
    }
    for (const page of chapterQ.data.pages) {
      const revision = bubbleRevision.get(page.id);
      if (revision === undefined) {
        chapter = true;
        ofBubbles = true;
        continue;
      }
      if (revision === page.revision) continue;
      if (revision > page.revision) chapter = true;
      else ofBubbles = true;
    }
    return chapter || ofBubbles ? { chapter, bubbles: ofBubbles } : null;
  }, [study, bubblesQ.data, chapterQ.data]);
  useEffect(() => {
    if (behind?.chapter) void chapterQ.refetch();
    if (behind?.bubbles) void bubblesQ.refetch();
    // The queries' own objects change on every render; what they hold is what matters
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [behind]);
  /** The publish each page's bubbles are of, which a report names so that it is about the text the reader saw. */
  const revisions = useMemo(
    () => new Map((bubblesQ.data?.pages ?? []).map((entry) => [entry.page_id, entry.revision])),
    [bubblesQ.data],
  );
  const queryClient = useQueryClient();
  /** The bubble whose popover is open, the publish it is of, and where it was tapped. */
  const [opened, setOpened] = useState<{ pageId: string; revision: number; bubble: ReaderBubble; at: Point; above: boolean } | null>(null);
  const viewBoxRef = useRef<HTMLDivElement>(null);
  const [immersive, setImmersive] = useState(false);
  const frameRef = useRef<HTMLDivElement>(null);
  const controls = useRef<ViewControls | null>(null);
  /** Which third of the view the pointer is over, to show that side's arrow. */
  const [hoverSide, setHoverSide] = useState<Side | null>(null);

  const emptyPages = useMemo<ReadPage[]>(() => [], []);
  const pages = chapterQ.data?.pages ?? emptyPages;
  const rtl = (chapterQ.data?.series.reading_direction ?? "rtl") === "rtl";
  const page: ReadPage | undefined = pages[pageNumber - 1];

  // How this series is read here: one page, spreads or a strip. Read from storage for each series, and kept in
  // state once changed so the change shows at once
  const seriesId = chapterQ.data?.series.id;
  const [chosen, setChosen] = useState<{ seriesId: number; layout: SeriesLayout } | null>(null);
  const layout = seriesId === undefined ? null : chosen?.seriesId === seriesId ? chosen.layout : loadLayout(seriesId);
  const mode: ReadMode = layout?.mode ?? "single";
  const firstAlone = layout?.firstAlone ?? true;
  const changeLayout = (change: Partial<SeriesLayout>) => {
    if (seriesId === undefined || !layout) return;
    const next = { ...layout, ...change };
    saveLayout(seriesId, next);
    setChosen({ seriesId, layout: next });
  };

  // What is shown together: spreads in double-page mode, else each page alone
  const groups = useMemo(
    () => (mode === "double" ? pairPages(pages, firstAlone) : pages.map((_, i) => [i])),
    [mode, pages, firstAlone],
  );
  const groupIndex = spreadOf(groups, pageNumber - 1);
  const shown = mode === "strip" ? [pageNumber - 1] : (groups[groupIndex] ?? [pageNumber - 1]);
  const forwardStep = useMemo(() => stepFrom(groups, pageNumber - 1, pages.length, 1, mode === "strip"), [groups, pageNumber, pages.length, mode]);
  const backStep = useMemo(() => stepFrom(groups, pageNumber - 1, pages.length, -1, mode === "strip"), [groups, pageNumber, pages.length, mode]);
  const atEnd = "chapter" in forwardStep;
  const atStart = "chapter" in backStep;

  // Chapters of the series in order, so the ends of this one step into its neighbours (skipping empty ones)
  const chapters = useMemo(
    () => [...(chapterQ.data?.siblings ?? [])].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id),
    [chapterQ.data],
  );
  const chapterIndex = chapters.findIndex((c) => c.id === chapterId);
  const nextChapter = chapterIndex >= 0 ? chapters.slice(chapterIndex + 1).find((c) => c.pages > 0) : undefined;
  const previousChapter = chapterIndex > 0 ? [...chapters.slice(0, chapterIndex)].reverse().find((c) => c.pages > 0) : undefined;

  // A popover belongs to the page it was opened on
  useEffect(() => {
    setOpened(null);
  }, [chapterId, pageNumber, study]);
  // …and to the publish it was opened on: once that page is gone or published again, the card's text and the report it
  // would send are of an image no longer on screen
  useEffect(() => {
    if (!opened || !chapterQ.data) return;
    const shown = chapterQ.data.pages.find((entry) => entry.id === opened.pageId);
    if (shown?.revision !== opened.revision) setOpened(null);
  }, [opened, chapterQ.data]);

  // Where this chapter was left: the account's place when signed in, this browser's otherwise. Two pages side by side
  // show the last one with the one before it, so the spread that holds it counts as the end of the chapter
  useSaveReadingProgress(chapterId, atEnd ? pages.length : pageNumber, pages.length, page !== undefined);

  const goToPage = useCallback((target: number) => {
    navigate(`/read/chapters/${chapterId}/pages/${target}`, { replace: true });
  }, [chapterId, navigate]);

  /** Next in reading order: the following page or spread, or the first page of the next chapter. */
  const next = useCallback(() => {
    if ("page" in forwardStep) goToPage(forwardStep.page);
    else if (nextChapter) navigate(`/read/chapters/${nextChapter.id}/pages/1`);  // a new chapter starts at its first page
  }, [forwardStep, goToPage, nextChapter, navigate]);

  const previous = useCallback(() => {
    if ("page" in backStep) goToPage(backStep.page);
    else if (previousChapter) navigate(`/read/chapters/${previousChapter.id}/pages/${previousChapter.pages}`);
  }, [backStep, goToPage, previousChapter, navigate]);

  // Arrow keys follow the reading direction; space pages forward, Home / End jump to the ends. In the strip they
  // scroll it instead, a screen at a time; + and − zoom, 0 puts the zoom back
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Escape closes the open card wherever focus is, its note box and close button included
      if (e.key === "Escape" && opened) {
        setOpened(null);
        return;
      }
      // Keys aimed at a control belong to that control: Space on a focused button would otherwise press it and
      // turn the page at once
      const target = e.target;
      if (target instanceof Element && target.closest('button, a[href], input, textarea, select, [contenteditable="true"]')) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const forward = rtl ? "ArrowLeft" : "ArrowRight";
      const backward = rtl ? "ArrowRight" : "ArrowLeft";
      const view = controls.current;
      if (mode === "strip" && view && [forward, backward, "ArrowDown", "ArrowUp", "PageDown", "PageUp", " "].includes(e.key)) {
        e.preventDefault();
        const back = e.key === backward || e.key === "ArrowUp" || e.key === "PageUp" || (e.key === " " && e.shiftKey);
        const share = e.key === "ArrowDown" || e.key === "ArrowUp" ? 0.2 : 0.9;
        view.scrollByView(back ? -share : share);
      } else if (e.key === forward || e.key === "ArrowDown" || e.key === "PageDown" || (e.key === " " && !e.shiftKey)) {
        e.preventDefault();
        next();
      } else if (e.key === backward || e.key === "ArrowUp" || e.key === "PageUp" || (e.key === " " && e.shiftKey)) {
        e.preventDefault();
        previous();
      } else if (e.key === "Home") goToPage(1);
      else if (e.key === "End" && pages.length > 0) goToPage(pages.length);
      else if (e.key === "+" || e.key === "=") view?.zoomBy(KEY_ZOOM);
      else if (e.key === "-") view?.zoomBy(1 / KEY_ZOOM);
      else if (e.key === "0") view?.resetZoom();
      else if (e.key === "f") void toggleImmersive();
      else if (e.key === "s") setStudy(!useReadingStore.getState().study);
      else if (e.key === "o") setOriginals(!useReadingStore.getState().originals);
      else if (e.key === "Escape" && document.fullscreenElement) void document.exitFullscreen();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [next, previous, goToPage, pages.length, rtl, mode, opened]);

  useEffect(() => {
    const onChange = () => setImmersive(document.fullscreenElement !== null);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleImmersive = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await frameRef.current?.requestFullscreen();
    } catch {
      // Fullscreen can be refused (permissions, iframe): reading still works in the page
    }
  };

  if (chapterQ.isLoading) return <Loader2 className="m-4 animate-spin text-gray-500" />;
  if (!chapterQ.data) return <p className="m-4 text-sm text-red-400">{chapterQ.error?.message ?? "Chapter not found"}</p>;
  if (pages.length === 0) {
    return (
      <div className="p-4 space-y-3">
        <Link to={`/read/series/${chapterQ.data?.series.id ?? ""}`} className="text-sm text-indigo-300 hover:text-indigo-200">← Back to the series</Link>
        <p className="text-sm text-gray-500">This chapter has no pages yet.</p>
      </div>
    );
  }
  if (!page) {
    return (
      <div className="p-4 space-y-3">
        <Link to={`/read/series/${chapterQ.data?.series.id ?? ""}`} className="text-sm text-indigo-300 hover:text-indigo-200">← Back to the series</Link>
        <p className="text-sm text-gray-500">Page {pageNumber} doesn't exist; this chapter has {pages.length}.</p>
      </div>
    );
  }

  const toolButton = (pressed: boolean, onClick: () => void, icon: React.ReactNode, label: string) => (
    <button
      onClick={onClick}
      aria-pressed={pressed}
      title={label}
      aria-label={label}
      className={`p-1.5 rounded-md ${pressed ? "bg-gray-700 text-gray-50" : "text-gray-400 hover:bg-gray-800"}`}
    >
      {icon}
    </button>
  );
  const fitButton = (value: FitMode, icon: React.ReactNode, label: string) => toolButton(fit === value, () => setFit(value), icon, label);
  const modeButton = (value: ReadMode, icon: React.ReactNode, label: string) =>
    toolButton(mode === value, () => changeLayout({ mode: value }), icon, label);

  // Right is next and left is previous whatever the reading direction: the side you tap is where you're going in the
  // chapter, not across the spread. The arrow keys and swipes follow the direction
  // In the strip a side only comes here once the strip can't scroll that way any more: it steps into the chapter there
  const onTapSide = (side: Side): boolean => {
    if (mode === "strip") {
      const chapter = side === "right" ? nextChapter : previousChapter;
      if (!chapter) return false;
      navigate(`/read/chapters/${chapter.id}/pages/${side === "right" ? 1 : chapter.pages}`);
      return true;
    }
    if (side === "left" && !(atStart && !previousChapter)) {
      previous();
      return true;
    }
    if (side === "right" && !(atEnd && !nextChapter)) {
      next();
      return true;
    }
    return false;
  };
  // A swipe pulls the next page in from where it lies: from the left in a right-to-left book
  const onSwipe = (direction: "left" | "right") => {
    if ((direction === "right") === rtl) next();
    else previous();
  };

  const shownLabel = shown.length > 1 ? `${shown[0]! + 1}–${shown[shown.length - 1]! + 1}` : String(pageNumber);

  return (
    <div ref={frameRef} className="flex flex-col h-full bg-gray-950">
      <div className="flex flex-wrap items-center gap-3 px-4 py-2 border-b border-gray-800">
        <Link to={`/read/series/${chapterQ.data.series.id}`} className="text-gray-400 hover:text-gray-50" title="Back to the series">
          <ArrowLeft size={18} />
        </Link>
        <span className="text-sm font-medium truncate">{chapterQ.data.chapter.title}</span>
        <span className="text-xs text-gray-500 tabular-nums">
          {shownLabel} / {pages.length}
        </span>
        <span className="text-xs text-gray-600" title={rtl ? "Right to left (manga)" : "Left to right"}>{rtl ? "RTL" : "LTR"}</span>

        <div className="ml-auto flex flex-wrap items-center gap-1">
          {modeButton("single", <RectangleVertical size={15} />, "One page")}
          {modeButton("double", <BookOpen size={15} />, "Two pages")}
          {modeButton("strip", <GalleryVertical size={15} />, "Long strip")}
          {mode === "double" && toolButton(
            firstAlone,
            () => changeLayout({ firstAlone: !firstAlone }),
            <Columns2 size={15} />,
            firstAlone ? "First page alone (turn off if spreads are split across two views)" : "First page paired (turn on if spreads are split across two views)",
          )}
          <span className="mx-1 h-4 w-px bg-gray-800" aria-hidden />
          {fitButton("height", <MoveVertical size={15} />, "Fit height")}
          {fitButton("width", <MoveHorizontal size={15} />, "Fit width")}
          {fitButton("original", <Scan size={15} />, "Original size")}
          <span className="mx-1 h-4 w-px bg-gray-800" aria-hidden />
          {toolButton(study, () => setStudy(!study), <GraduationCap size={15} />, "Study mode (S): tap a bubble for its Japanese and English")}
          {toolButton(originals, () => setOriginals(!originals), <Languages size={15} />, originals ? "Showing the originals (O)" : "Show the originals (O)")}
          <Link
            to={`/read/search?series=${chapterQ.data.series.id}`}
            title="Search the dialogue"
            aria-label="Search the dialogue"
            className="p-1.5 rounded-md text-gray-400 hover:bg-gray-800"
          >
            <Search size={15} />
          </Link>
          <button onClick={() => void toggleImmersive()} title="Fullscreen (F)" aria-label="Fullscreen" className="p-1.5 rounded-md text-gray-400 hover:bg-gray-800">
            {immersive ? <Minimize size={15} /> : <Maximize size={15} />}
          </button>
        </div>
      </div>

      {/*
        The page scrolls inside the view; the sides are worked out from where a tap lands in the visible window, not
        from overlays inside the scrolling box. Overlays scrolled away with the page, so a reader who had scrolled down
        found nothing to click; and they sat over the page, taking the wheel away from it.
      */}
      <div ref={viewBoxRef} className={`flex-1 min-h-0 relative ${hoverSide ? "cursor-pointer" : ""}`}>
        <ReaderView
          pages={pages}
          mode={mode}
          groups={groups}
          pageIndex={pageNumber - 1}
          fit={fit}
          rtl={rtl}
          controls={controls}
          onTapSide={onTapSide}
          onSwipe={onSwipe}
          onScrolledTo={(index) => goToPage(index + 1)}
          onHoverSide={setHoverSide}
          originals={originals}
          bubbles={bubbles}
          selected={opened ? { pageId: opened.pageId, place: opened.bubble.place } : null}
          onBubble={(tapped, bubble, at) => {
            const above = at.y > (viewBoxRef.current?.clientHeight ?? 0) / 2;
            setOpened({ pageId: tapped.id, revision: revisions.get(tapped.id) ?? 0, bubble, at, above });
          }}
          stripEnd={
            <div className="flex flex-col items-center gap-2 py-10 text-sm text-gray-500">
              <span>End of {chapterQ.data.chapter.title}</span>
              {nextChapter && (
                <button onClick={() => navigate(`/read/chapters/${nextChapter.id}/pages/1`)} className="rounded-md bg-gray-800 px-3 py-1.5 text-gray-200 hover:bg-gray-700">
                  {nextChapter.title} →
                </button>
              )}
            </div>
          }
        />

        {opened && (
          <BubblePopover
            key={`${opened.pageId}:${opened.bubble.place}`}
            pageId={opened.pageId}
            revision={opened.revision}
            bubble={opened.bubble}
            at={opened.at}
            above={opened.above}
            onClose={() => setOpened(null)}
            onStale={() => {
              // Published again since: the card goes, and the page and its lines are fetched as they are now
              setOpened(null);
              void queryClient.invalidateQueries({ queryKey: ["chapter", chapterId] });
              void queryClient.invalidateQueries({ queryKey: ["chapter-bubbles", chapterId] });
            }}
          />
        )}

        {/* The keyboard's and a screen reader's way in, and a hint for the mouse; they stay put while the page scrolls */}
        <button
          onClick={previous}
          aria-label="Previous page"
          className={`absolute left-2 top-1/2 -translate-y-1/2 rounded-full p-1 transition-opacity hover:opacity-100 focus-visible:opacity-100 ${hoverSide === "left" ? "opacity-100" : "opacity-0"}`}
        >
          <ChevronLeft size={28} className="text-white/70 drop-shadow" />
        </button>
        <button
          onClick={next}
          aria-label="Next page"
          className={`absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1 transition-opacity hover:opacity-100 focus-visible:opacity-100 ${hoverSide === "right" ? "opacity-100" : "opacity-0"}`}
        >
          <ChevronRight size={28} className="text-white/70 drop-shadow" />
        </button>
      </div>

      {showReviews && (
        <div className="max-h-72 overflow-y-auto border-t border-gray-800 bg-gray-950/60 px-4 py-3">
          <Reviews target="chapter" id={chapterId} />
        </div>
      )}

      <div className="flex items-center gap-3 px-4 py-2 border-t border-gray-800 text-xs text-gray-500">
        <button onClick={previous} disabled={atStart && !previousChapter} className="px-2 py-1 rounded-md hover:bg-gray-800 disabled:opacity-40">
          {atStart && previousChapter ? `← ${previousChapter.title}` : "← Previous"}
        </button>
        <input
          type="number"
          min={1}
          max={pages.length}
          value={pageNumber}
          onChange={(e) => {
            const target = Number(e.target.value);
            if (target >= 1 && target <= pages.length) goToPage(target);
          }}
          aria-label="Go to page"
          className="w-16 bg-gray-900 border border-gray-700 rounded px-2 py-1 text-center text-gray-200 tabular-nums"
        />
        <span>{page.has_result && !(originals && page.has_original) ? "translated" : "original"}</span>
        {study && (
          <StudyStatus
            loading={bubblesQ.isLoading}
            failed={bubblesQ.isError}
            catchingUp={behind !== null}
            count={shown.reduce((sum, i) => sum + (bubbles?.get(pages[i]!.id)?.length ?? 0), 0)}
          />
        )}
        <button
          onClick={() => setShowReviews(!showReviews)}
          className={`flex items-center gap-1.5 rounded-md px-2 py-1 hover:bg-gray-800 ${showReviews ? "text-gray-200" : ""}`}
          title="What readers made of this chapter"
        >
          <MessageSquare size={13} />
          Reviews
        </button>
        <button
          onClick={next}
          disabled={atEnd && !nextChapter}
          className="ml-auto px-2 py-1 rounded-md hover:bg-gray-800 disabled:opacity-40"
        >
          {atEnd && nextChapter ? `${nextChapter.title} →` : "Next →"}
        </button>
      </div>
    </div>
  );
}

/** What study mode has for the pages on screen: a hint when there is nothing to tap, so an empty page isn't a mystery. */
function StudyStatus({ loading, failed, catchingUp, count }: { loading: boolean; failed: boolean; catchingUp: boolean; count: number }) {
  if (loading) return <Loader2 size={12} className="animate-spin" aria-label="Loading the bubbles" />;
  // A page was published again while this chapter was open: its image and its bubbles are being brought together
  if (catchingUp && count === 0) return <span className="text-sky-300/80">catching up with a new publish…</span>;
  if (failed) return <span className="text-red-400">Couldn't load the bubbles</span>;
  return (
    <span className="text-sky-300/80" title="Bubbles are recorded when a page is published">
      {count > 0 ? "tap a bubble" : "no bubbles recorded here"}
    </span>
  );
}
