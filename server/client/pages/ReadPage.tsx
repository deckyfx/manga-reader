import { Link, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Library, Loader2, MessagesSquare, Search, X } from "lucide-react";
import { listSeries, listSeriesTags, seriesCoverUrl, type SeriesQuery, type SeriesStatus } from "../api";
import { ContinueReading } from "../components/ContinueReading";
import { SeriesListView, useViewMode, ViewModeToggle } from "../components/SeriesListView";

const STATUSES: readonly SeriesStatus[] = ["ongoing", "completed", "hiatus"];

/** Where the library's filters live: `/read?tag=a&tag=b&not=c&status=ongoing&sort=recent&q=…`. */
export function libraryUrl(filters: { tags?: string[] } = {}): string {
  const params = new URLSearchParams();
  for (const tag of filters.tags ?? []) params.append("tag", tag);
  const query = params.toString();
  return query ? `/read?${query}` : "/read";
}

/**
 * The library: browse and search series to read. Editing lives in Manage.
 *
 * The filters are the address, not component state, so a tag on a series page can link straight to "everything
 * tagged this", Back returns to the filter you had, and a filtered library can be shared.
 */
export function ReadPage() {
  const [params, setParams] = useSearchParams();
  const [view, setView] = useViewMode("read", "cover");
  const search = params.get("q") ?? "";
  const tags = params.getAll("tag");
  const exclude = params.getAll("not");
  const status = STATUSES.find((value) => value === params.get("status")) ?? "";
  const sort = params.get("sort") === "recent" ? "recent" : "title";

  /** Changes some filters, keeping the rest. Typing in the search box replaces the entry rather than piling up history. */
  const update = (change: { q?: string; tag?: string[]; not?: string[]; status?: string; sort?: string }, replace = false) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(change)) {
      next.delete(key);
      if (Array.isArray(value)) for (const item of value) next.append(key, item);
      else if (value) next.set(key, value);
    }
    setParams(next, { replace });
  };
  const setSearch = (value: string) => update({ q: value }, true);
  const setStatus = (value: SeriesStatus | "") => update({ status: value });
  const setSort = (value: "title" | "recent") => update({ sort: value === "title" ? "" : value });

  const query: SeriesQuery = {
    q: search.trim() || undefined,
    tags: tags.length ? tags : undefined,
    exclude: exclude.length ? exclude : undefined,
    status: status || undefined,
    sort,
  };
  const seriesQ = useQuery({ queryKey: ["series", query], queryFn: () => listSeries(query) });
  const tagsQ = useQuery({ queryKey: ["series-tags"], queryFn: listSeriesTags });

  /** A tag cycles: off → must have → must not have → off. */
  const cycleTag = (tag: string) => {
    if (tags.includes(tag)) update({ tag: tags.filter((t) => t !== tag), not: [...exclude, tag] });
    else if (exclude.includes(tag)) update({ not: exclude.filter((t) => t !== tag) });
    else update({ tag: [...tags, tag] });
  };

  const series = seriesQ.data ?? [];
  const filtered = tags.length > 0 || exclude.length > 0 || status !== "" || search.trim() !== "";

  return (
    <div className="flex flex-col h-full">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-gray-800">
        <Library size={18} className="text-gray-400" />
        <h1 className="text-base font-semibold">Library</h1>
        <span className="text-xs text-gray-500">{series.length} series</span>
        {seriesQ.error && <span className="text-xs text-red-400">{seriesQ.error.message}</span>}

        <div className="ml-auto">
          <ViewModeToggle mode={view} onChange={setView} />
        </div>
        <label className="flex items-center gap-2 bg-gray-900 border border-gray-700 rounded-lg px-2 py-1.5">
          <Search size={14} className="text-gray-500" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search titles"
            className="bg-transparent text-sm focus:outline-none w-44"
          />
          {search && (
            <button onClick={() => setSearch("")} aria-label="Clear search" className="text-gray-500 hover:text-gray-50">
              <X size={13} />
            </button>
          )}
        </label>
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value as SeriesStatus | "")}
          aria-label="Status"
          className="bg-gray-900 border border-gray-700 rounded-lg px-2 py-1.5 text-xs text-gray-200"
        >
          <option value="">Any status</option>
          <option value="ongoing">Ongoing</option>
          <option value="completed">Completed</option>
          <option value="hiatus">Hiatus</option>
        </select>
        <select
          value={sort}
          onChange={(e) => setSort(e.target.value === "recent" ? "recent" : "title")}
          aria-label="Sort"
          className="bg-gray-900 border border-gray-700 rounded-lg px-2 py-1.5 text-xs text-gray-200"
        >
          <option value="title">By title</option>
          <option value="recent">Recently updated</option>
        </select>
        <Link to="/read/search" className="flex items-center gap-1.5 text-xs text-gray-400 hover:text-gray-100" title="Find a line in the chapters, in Japanese or English">
          <MessagesSquare size={14} /> Search the dialogue
        </Link>
      </div>

      {(tagsQ.data?.length ?? 0) > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 px-4 py-2 border-b border-gray-800 text-xs">
          <span className="text-gray-500">Tags</span>
          {tagsQ.data?.map(({ tag, count }) => {
            const included = tags.includes(tag);
            const excluded = exclude.includes(tag);
            return (
              <button
                key={tag}
                onClick={() => cycleTag(tag)}
                title={included ? "Click to exclude" : excluded ? "Click to clear" : "Click to require"}
                className={`px-2 py-0.5 rounded-full border transition-colors ${
                  included
                    ? "border-indigo-500 bg-indigo-600/30 text-indigo-200"
                    : excluded
                      ? "border-red-500/60 bg-red-900/30 text-red-300 line-through"
                      : "border-gray-700 text-gray-400 hover:border-gray-600"
                }`}
              >
                {tag} <span className="text-gray-500">{count}</span>
              </button>
            );
          })}
          {filtered && (
            <button
              // The sort order is a preference, not a filter: it stays
              onClick={() => update({ q: "", tag: [], not: [], status: "" })}
              className="ml-auto text-gray-400 hover:text-gray-50"
            >
              Clear filters
            </button>
          )}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto hud-clear p-4">
        {/* Where you left off, above the library; a filtered library is a search, and it stays out of the way */}
        {!filtered && <ContinueReading className="mb-5" />}
        {seriesQ.isLoading ? (
          <Loader2 className="animate-spin text-gray-500" />
        ) : series.length === 0 ? (
          <p className="text-sm text-gray-500">
            {filtered ? "No series match these filters." : "No series yet — add one in Manage."}
          </p>
        ) : (
          // The cover and title open the series; a tag filters the library by it
          <SeriesListView
            series={series}
            mode={view}
            href={(entry) => `/read/series/${entry.id}`}
            coverUrl={(entry) => seriesCoverUrl(entry.id, entry.updated_at)}
            tagFilter={{ active: tags, onSelect: (tag) => update({ tag: [...tags, tag], not: exclude.filter((t) => t !== tag) }) }}
          />
        )}
      </div>
    </div>
  );
}
