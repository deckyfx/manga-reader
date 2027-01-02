import { useMemo, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, BookOpen, Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleDashed, Loader2, RotateCw, Settings2 } from "lucide-react";
import { RatingBadge, Reviews } from "../components/Reviews";
import { getSeries, seriesCoverUrl, type ChapterSummary, type VolumeWithChapters } from "../api";
import { Tabs, useAddressTab } from "../components/Tabs";
import { useToast } from "../components/Toast";
import { defaultOpenSections } from "../lib/volume-folds";
import { useChapterPlaces } from "../hooks/useReadingProgress";
import type { PlacesState } from "../lib/progress-gates";
import { chapterLink, resumePage, type Place } from "../lib/read-progress";
import { libraryUrl } from "./ReadPage";

const STATUS_LABEL: Record<string, string> = { ongoing: "Ongoing", completed: "Completed", hiatus: "Hiatus" };

/** One series to read: its details, then a tab of its chapters by volume (those outside a volume last) and one of its reviews. */
export function SeriesPage() {
  const { id = "" } = useParams();
  const seriesId = Number(id);
  const seriesQ = useQuery({ queryKey: ["series", seriesId], queryFn: () => getSeries(seriesId), enabled: Number.isFinite(seriesId) });
  const { placeOf, state: placesState, retry: retryPlaces, setFinished } = useChapterPlaces(seriesId);
  // The tab is in the address, so Back and a shared link land on it
  const [tab, selectTab] = useAddressTab(SERIES_TABS);

  if (seriesQ.isLoading) return <Loader2 className="m-4 animate-spin text-gray-500" />;
  if (!seriesQ.data) return <p className="m-4 text-sm text-red-400">{seriesQ.error?.message ?? "Series not found"}</p>;

  const { series, volumes, unsorted } = seriesQ.data;

  return (
    <div className="flex flex-col h-full">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-gray-800">
        <Link to="/read" className="text-gray-400 hover:text-gray-50" title="Library">
          <ArrowLeft size={18} />
        </Link>
        <h1 className="max-w-[min(36rem,60vw)] truncate text-base font-semibold" title={series.title}>{series.title}</h1>
        <span className="text-xs text-gray-500">{series.chapters} chapter{series.chapters === 1 ? "" : "s"}</span>
        <Link
          to={`/manage/series/${series.id}`}
          className="ml-auto flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm text-gray-300 bg-gray-800 hover:bg-gray-700"
          title="Edit this series in Manage"
        >
          <Settings2 size={14} />
          Manage
        </Link>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto hud-clear">
        <div className="flex flex-wrap gap-4 p-4 border-b border-gray-800">
          <div className="w-40 shrink-0 aspect-2/3 rounded-lg overflow-hidden bg-gray-950 border border-gray-800 flex items-center justify-center">
            {series.has_cover ? (
              <img src={seriesCoverUrl(series.id, series.updated_at)} alt="" className="w-full h-full object-cover" />
            ) : (
              <BookOpen size={28} className="text-gray-700" />
            )}
          </div>
          <div className="flex-1 min-w-56 space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
              <span className="px-2 py-0.5 rounded bg-gray-800">{STATUS_LABEL[series.status] ?? series.status}</span>
              <span className="px-2 py-0.5 rounded bg-gray-800">{series.reading_direction === "rtl" ? "Right to left" : "Left to right"}</span>
              {series.author && <span>by {series.author}</span>}
            </div>
            <RatingBadge rating={series.rating} />
            {series.synopsis && <p className="text-sm text-gray-300 whitespace-pre-wrap">{series.synopsis}</p>}
            {series.tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {series.tags.map((tag) => (
                  <Link
                    key={tag}
                    to={libraryUrl({ tags: [tag] })}
                    title={`Every series tagged “${tag}”`}
                    className="px-2 py-0.5 rounded-full border border-gray-700 text-[11px] text-gray-400 transition-colors hover:border-indigo-500 hover:text-indigo-300"
                  >
                    {tag}
                  </Link>
                ))}
              </div>
            )}
          </div>
        </div>

        <Tabs
          label="Series"
          selected={tab}
          onSelect={selectTab}
          tabs={[
            {
              id: "chapters",
              label: "Chapters",
              panel: (
                <div className="space-y-3">
                  {/* Chapters open once your places are known: opened before, they would start at page 1 and save over them */}
                  {placesState === "loading" && (volumes.length > 0 || unsorted.length > 0) && (
                    <p className="flex items-center gap-2 text-xs text-gray-500" role="status">
                      <Loader2 size={12} className="animate-spin" />
                      Finding where you left off…
                    </p>
                  )}
                  {placesState === "error" && (
                    <p className="flex items-center gap-2 text-xs text-red-400" role="alert">
                      Couldn't load where you left off, so chapters can't be opened yet.
                      <button onClick={retryPlaces} className="flex items-center gap-1 rounded-md px-2 py-0.5 text-gray-300 hover:bg-gray-800">
                        <RotateCw size={12} />
                        Retry
                      </button>
                    </p>
                  )}
                  {volumes.length === 0 && unsorted.length === 0 ? (
                    <p className="text-sm text-gray-500">No chapters yet — add them in Manage.</p>
                  ) : (
                    // Keyed by the series: what was folded in one isn't carried to the next one opened
                    <ChapterSections key={series.id} volumes={volumes} unsorted={unsorted} placeOf={placeOf} placesState={placesState} setFinished={setFinished} />
                  )}
                </div>
              ),
            },
            {
              id: "reviews",
              label: series.rating.count > 0 ? `Reviews (${series.rating.count})` : "Reviews",
              panel: <Reviews target="series" id={series.id} />,
            },
          ]}
        />
      </div>
    </div>
  );
}

/** The series page's tabs; the first is the default. */
const SERIES_TABS = ["chapters", "reviews"] as const;

interface ChapterListProps {
  placeOf: (chapterId: number) => Place | undefined;
  /** Until it is "ready", chapters with pages aren't opened: their link wouldn't know where to resume. */
  placesState: PlacesState;
  setFinished: (chapterId: number, finished: boolean, pages: number) => Promise<void>;
}

/** The key of the section holding the chapters outside a volume. */
const NO_VOLUME = "none";

/**
 * Every volume as a section that folds, then the chapters outside a volume under "No volume". A long series opens only
 * the section being read (`defaultOpenSections`); what the reader folds or unfolds here wins over that until they
 * leave the page. A series with no volumes is its one list, nothing to fold.
 */
function ChapterSections({ volumes, unsorted, ...list }: ChapterListProps & { volumes: VolumeWithChapters[]; unsorted: ChapterSummary[] }) {
  /** What the reader folded or unfolded, by section: over the default. */
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const sections = useMemo(
    () => [
      ...volumes.map((volume) => ({ key: `volume-${volume.id}`, chapters: volume.chapters })),
      ...(unsorted.length > 0 ? [{ key: NO_VOLUME, chapters: unsorted }] : []),
    ],
    [volumes, unsorted],
  );
  const { placeOf } = list;
  // Worked out again once places load: until then nothing is being read, and the first section stands in
  const opened = useMemo(() => defaultOpenSections(sections, placeOf), [sections, placeOf]);

  if (volumes.length === 0) return <ChapterList chapters={unsorted} {...list} />;

  const isOpen = (key: string) => chosen.get(key) ?? opened.has(key);
  const setOpen = (key: string, open: boolean) => {
    // The toggle event also follows a change made by Expand / Collapse all: the same answer changes nothing
    if (isOpen(key) === open) return;
    setChosen((current) => new Map(current).set(key, open));
  };
  const setAll = (open: boolean) => setChosen(new Map(sections.map((section) => [section.key, open])));
  const section = (key: string, heading: ReactNode, chapters: ChapterSummary[]) => (
    <details key={key} open={isOpen(key)} onToggle={(e) => setOpen(key, e.currentTarget.open)} className="group/volume">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-1 text-sm text-gray-300 hover:text-gray-50 [&::-webkit-details-marker]:hidden">
        <ChevronRight size={14} className="shrink-0 text-gray-500 transition-transform group-open/volume:rotate-90" aria-hidden />
        <span className="min-w-0 break-words font-semibold">{heading}</span>
        <span className="shrink-0 text-xs text-gray-500">— {chapters.length} chapter{chapters.length === 1 ? "" : "s"}</span>
      </summary>
      <div className="mt-1 pl-5">
        <ChapterList chapters={chapters} {...list} />
      </div>
    </details>
  );

  return (
    <div className="space-y-2">
      <div className="flex gap-2 text-xs">
        <button type="button" onClick={() => setAll(true)} className="flex items-center gap-1 rounded-md px-2 py-1 text-gray-400 hover:bg-gray-800 hover:text-gray-50">
          <ChevronsUpDown size={13} /> Expand all
        </button>
        <button type="button" onClick={() => setAll(false)} className="flex items-center gap-1 rounded-md px-2 py-1 text-gray-400 hover:bg-gray-800 hover:text-gray-50">
          <ChevronsDownUp size={13} /> Collapse all
        </button>
      </div>
      {volumes.map((volume) => section(`volume-${volume.id}`, `${volume.number ? `Volume ${volume.number} · ` : ""}${volume.title}`, volume.chapters))}
      {unsorted.length > 0 && section(NO_VOLUME, "No volume", unsorted)}
    </div>
  );
}

/**
 * A volume's chapters, one row each: number, the whole title (wrapping, never cut short), where the reader left off,
 * the page count and the read mark.
 */
function ChapterList({ chapters, placeOf, placesState, setFinished }: ChapterListProps & { chapters: ChapterSummary[] }) {
  const toast = useToast();
  if (chapters.length === 0) return <p className="py-1 text-xs text-gray-600">No chapters in this volume yet.</p>;
  return (
    <ul className="divide-y divide-gray-800/70 overflow-hidden rounded-lg border border-gray-800 bg-gray-900">
      {chapters.map((chapter) => {
        const place = placeOf(chapter.id);
        const finished = place?.finished ?? false;
        // Where this chapter was left off, so the row resumes instead of starting over
        const resumeAt = resumePage(place, chapter.pages);
        const toggle = () => {
          setFinished(chapter.id, !finished, chapter.pages).catch((error: Error) => toast.error(error.message));
        };
        // Two parts, since a link can't hold a button: the chapter opens, the mark toggles
        return (
          <li key={chapter.id} className="flex items-center transition-colors hover:bg-gray-800/50">
            <ChapterOpener
              to={chapter.pages > 0 ? chapterLink(chapter.id, resumeAt) : `/manage/chapters/${chapter.id}`}
              waiting={chapter.pages > 0 && placesState !== "ready"}
            >
              {/* A number is free text of up to 20 characters: one that doesn't fit the column wraps rather than overflows */}
              {chapter.number && <span className="min-w-10 max-w-[40%] shrink-0 break-all text-right text-xs tabular-nums text-gray-500">{chapter.number}</span>}
              <span className={`min-w-0 flex-1 break-words text-sm ${finished ? "text-gray-500" : ""}`}>{chapter.title}</span>
              {resumeAt > 1 && (
                <span className="shrink-0 rounded-full bg-indigo-600/25 px-2 py-0.5 text-[11px] text-indigo-200" title="Continue where you left off">
                  page {resumeAt}
                </span>
              )}
              <span className="shrink-0 text-xs tabular-nums text-gray-500">{chapter.pages} pg</span>
            </ChapterOpener>
            {chapter.pages > 0 ? (
              <button
                type="button"
                onClick={toggle}
                disabled={placesState !== "ready"}
                aria-pressed={finished}
                aria-label={finished ? `Mark “${chapter.title}” as unread` : `Mark “${chapter.title}” as read`}
                title={finished ? "Read · click to mark as unread" : "Mark as read"}
                className={`shrink-0 rounded-md p-2.5 disabled:opacity-40 ${finished ? "text-emerald-400 hover:text-emerald-300" : "text-gray-600 hover:text-gray-300"}`}
              >
                {finished ? <Check size={15} /> : <CircleDashed size={15} />}
              </button>
            ) : (
              // Keeps the rows' page counts in one column with those that have a mark
              <span className="w-[35px] shrink-0" aria-hidden />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A chapter row's link, or the same content not yet clickable while the places it resumes from are loading. */
function ChapterOpener({ to, waiting, children }: { to: string; waiting: boolean; children: ReactNode }) {
  const className = "flex min-w-0 flex-1 items-center gap-3 py-2 pl-3 pr-1";
  if (waiting) {
    return <span className={`${className} cursor-wait opacity-60`} aria-disabled="true">{children}</span>;
  }
  return <Link to={to} className={className}>{children}</Link>;
}
