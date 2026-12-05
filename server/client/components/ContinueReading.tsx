import { useState } from "react";
import { Link } from "react-router";
import { BookOpen } from "lucide-react";
import { seriesCoverUrl, type ContinueItem } from "../api";
import { useContinueReading } from "../hooks/useReadingProgress";
import { chapterLink } from "../lib/read-progress";

/**
 * "Continue reading": for each series, the chapter read last when it was left part-way, newest first, each opening at
 * its page. Only for a signed-in account, and nothing at all when there is nothing to carry on with — a row of
 * placeholders would only push the library down.
 */
export function ContinueReading({ className = "" }: { className?: string }) {
  const continueQ = useContinueReading();
  const items = continueQ.data ?? [];
  if (items.length === 0) return null;

  return (
    <section className={`space-y-2 ${className}`} aria-labelledby="continue-reading">
      <h2 id="continue-reading" className="text-sm font-semibold text-gray-300">Continue reading</h2>
      <ul className="flex gap-3 overflow-x-auto pb-2">
        {items.map((item) => <ContinueCard key={item.chapter.id} item={item} />)}
      </ul>
    </section>
  );
}

function ContinueCard({ item }: { item: ContinueItem }) {
  // The cover route falls back to the first page; a series with neither shows the placeholder
  const [coverMissing, setCoverMissing] = useState(false);
  const { series, chapter, progress } = item;
  const page = Math.min(progress.page, chapter.pages);
  return (
    <li className="shrink-0 w-64">
      <Link
        to={chapterLink(chapter.id, page)}
        className="group flex gap-3 rounded-lg border border-gray-800 bg-gray-900 p-2 transition-colors hover:border-indigo-500/60"
        title={`${series.title} — ${chapter.title}, page ${page}`}
      >
        <div className="flex h-20 w-14 shrink-0 items-center justify-center overflow-hidden rounded bg-gray-950">
          {coverMissing ? (
            <BookOpen size={18} className="text-gray-700" />
          ) : (
            <img src={seriesCoverUrl(series.id, series.updated_at)} alt="" loading="lazy" onError={() => setCoverMissing(true)} className="h-full w-full object-cover" />
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-1 py-0.5">
          <span className="truncate text-sm font-medium group-hover:text-indigo-300">{series.title}</span>
          <span className="truncate text-xs text-gray-400">
            {chapter.number ? `${chapter.number}. ` : ""}
            {chapter.title}
          </span>
          <span className="mt-auto text-[11px] text-gray-500 tabular-nums">
            page {page} of {chapter.pages}
          </span>
          {/* How far through, at a glance */}
          <span className="h-1 w-full overflow-hidden rounded-full bg-gray-800" aria-hidden="true">
            <span className="block h-full bg-indigo-500" style={{ width: `${Math.round((page / chapter.pages) * 100)}%` }} />
          </span>
        </div>
      </Link>
    </li>
  );
}
