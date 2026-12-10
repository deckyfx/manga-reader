import { Link, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, BookOpen, Check, CircleDashed, Loader2, RotateCw, Settings2 } from "lucide-react";
import { RatingBadge, Reviews } from "../components/Reviews";
import { getSeries, seriesCoverUrl, type ChapterSummary } from "../api";
import { useToast } from "../components/Toast";
import { useChapterPlaces } from "../hooks/useReadingProgress";
import type { PlacesState } from "../lib/progress-gates";
import { chapterLink, resumePage, type Place } from "../lib/read-progress";
import { libraryUrl } from "./ReadPage";

const STATUS_LABEL: Record<string, string> = { ongoing: "Ongoing", completed: "Completed", hiatus: "Hiatus" };

/** One series to read: its details, its volumes and their chapters, and any chapters outside a volume. */
export function SeriesPage() {
  const { id = "" } = useParams();
  const seriesId = Number(id);
  const seriesQ = useQuery({ queryKey: ["series", seriesId], queryFn: () => getSeries(seriesId), enabled: Number.isFinite(seriesId) });
  const { placeOf, state: placesState, retry: retryPlaces, setFinished } = useChapterPlaces(seriesId);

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

        <div className="p-4 space-y-5">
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
          {volumes.map((volume) => (
            <section key={volume.id} className="space-y-2">
              <h2 className="text-sm font-semibold text-gray-300">
                {volume.number ? `Volume ${volume.number} · ` : ""}
                {volume.title}
              </h2>
              <ChapterList chapters={volume.chapters} placeOf={placeOf} placesState={placesState} setFinished={setFinished} />
            </section>
          ))}

          {unsorted.length > 0 && (
            <section className="space-y-2">
              {volumes.length > 0 && <h2 className="text-sm font-semibold text-gray-300">Chapters</h2>}
              <ChapterList chapters={unsorted} placeOf={placeOf} placesState={placesState} setFinished={setFinished} />
            </section>
          )}

          {volumes.length === 0 && unsorted.length === 0 && (
            <p className="text-sm text-gray-500">No chapters yet — add them in Manage.</p>
          )}

          <div className="border-t border-gray-800 pt-5">
            <Reviews target="series" id={series.id} />
          </div>
        </div>
      </div>
    </div>
  );
}

interface ChapterListProps {
  chapters: ChapterSummary[];
  placeOf: (chapterId: number) => Place | undefined;
  /** Until it is "ready", chapters with pages aren't opened: their link wouldn't know where to resume. */
  placesState: PlacesState;
  setFinished: (chapterId: number, finished: boolean, pages: number) => Promise<void>;
}

function ChapterList({ chapters, placeOf, placesState, setFinished }: ChapterListProps) {
  const toast = useToast();
  if (chapters.length === 0) return <p className="text-xs text-gray-600">No chapters in this volume yet.</p>;
  return (
    <div className="grid gap-2 grid-cols-[repeat(auto-fill,minmax(220px,1fr))]">
      {chapters.map((chapter) => {
        const place = placeOf(chapter.id);
        const finished = place?.finished ?? false;
        // Where this chapter was left off, so the card resumes instead of starting over
        const resumeAt = resumePage(place, chapter.pages);
        const toggle = () => {
          setFinished(chapter.id, !finished, chapter.pages).catch((error: Error) => toast.error(error.message));
        };
        // Two parts, since a link can't hold a button: the chapter opens, the mark toggles
        return (
          <div
            key={chapter.id}
            className="flex items-center bg-gray-900 border border-gray-800 rounded-lg hover:border-indigo-500/60 transition-colors"
          >
            <ChapterOpener
              to={chapter.pages > 0 ? chapterLink(chapter.id, resumeAt) : `/manage/chapters/${chapter.id}`}
              waiting={chapter.pages > 0 && placesState !== "ready"}
            >
              <span className={`min-w-0 text-sm truncate ${finished ? "text-gray-500" : ""}`} title={chapter.title}>
                {chapter.number ? `${chapter.number}. ` : ""}
                {chapter.title}
              </span>
              {resumeAt > 1 && (
                <span className="shrink-0 rounded-full bg-indigo-600/25 px-2 py-0.5 text-[11px] text-indigo-200" title="Continue where you left off">
                  page {resumeAt}
                </span>
              )}
              <span className="ml-auto shrink-0 text-xs text-gray-500">{chapter.pages} pg</span>
            </ChapterOpener>
            {chapter.pages > 0 && (
              <button
                type="button"
                onClick={toggle}
                disabled={placesState !== "ready"}
                aria-pressed={finished}
                aria-label={finished ? `Mark “${chapter.title}” as unread` : `Mark “${chapter.title}” as read`}
                title={finished ? "Read · click to mark as unread" : "Mark as read"}
                className={`shrink-0 rounded-md p-2 disabled:opacity-40 ${finished ? "text-emerald-400 hover:text-emerald-300" : "text-gray-600 hover:text-gray-300"}`}
              >
                {finished ? <Check size={15} /> : <CircleDashed size={15} />}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** A chapter card's link, or the same content not yet clickable while the places it resumes from are loading. */
function ChapterOpener({ to, waiting, children }: { to: string; waiting: boolean; children: React.ReactNode }) {
  const className = "flex min-w-0 flex-1 items-center gap-2 py-2 pl-3";
  if (waiting) {
    return <span className={`${className} cursor-wait opacity-60`} aria-disabled="true">{children}</span>;
  }
  return <Link to={to} className={className}>{children}</Link>;
}
