/**
 * A list of series in one of three layouts, shared by Manage and Read: `list` (a row each, the cover beside the
 * details and the description), `grid` (cards of cover and details, up to three across) and `cover` (cover tiles with
 * the title and counts below). What differs per page comes in as slots: where a series opens, which cover address,
 * what its tags do, and the page's own actions.
 */
import { useId, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { BookOpen, Grid3x3, LayoutGrid, List, Star } from "lucide-react";
import type { SeriesSummary } from "../api";
import { readViewMode, saveViewMode, VIEW_MODES, type ViewMode, type ViewModePage } from "../lib/view-mode";

const STATUS_LABEL: Record<string, string> = { ongoing: "Ongoing", completed: "Completed", hiatus: "Hiatus" };

/** Tags shown per layout; the rest are counted. */
const TAG_LIMIT: Record<ViewMode, number> = { list: 8, grid: 6, cover: 4 };

const MODE_LABEL: Record<ViewMode, string> = { list: "List", grid: "Grid", cover: "Covers" };
const MODE_ICON: Record<ViewMode, ReactNode> = { list: <List size={15} />, grid: <LayoutGrid size={15} />, cover: <Grid3x3 size={15} /> };

/** The page's layout, as it was last left on this browser. */
export function useViewMode(page: ViewModePage, fallback: ViewMode): [ViewMode, (mode: ViewMode) => void] {
  const [mode, setMode] = useState(() => readViewMode(page, fallback));
  const choose = (next: ViewMode) => {
    setMode(next);
    saveViewMode(page, next);
  };
  return [mode, choose];
}

/**
 * List, grid or covers: one choice, made of native radio buttons drawn as icons, so the keyboard works as a radio
 * group's does — one Tab stop, the arrow keys moving the choice and wrapping at the ends.
 */
export function ViewModeToggle({ mode, onChange }: { mode: ViewMode; onChange: (mode: ViewMode) => void }) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label="Layout" className="flex items-center rounded-lg border border-gray-700 bg-gray-900 p-0.5">
      {VIEW_MODES.map((option) => (
        <label
          key={option}
          title={MODE_LABEL[option]}
          className="rounded-md p-1.5 text-gray-500 transition-colors hover:text-gray-200 has-checked:bg-gray-800 has-checked:text-gray-100 has-focus-visible:ring-2 has-focus-visible:ring-indigo-500"
        >
          <input
            type="radio"
            name={name}
            value={option}
            checked={option === mode}
            onChange={() => onChange(option)}
            aria-label={MODE_LABEL[option]}
            className="sr-only"
          />
          {MODE_ICON[option]}
        </label>
      ))}
    </div>
  );
}

/** What a series' tags do: filter the page they are on (Read), or nothing (Manage). */
export interface TagFilter {
  /** Tags the page already filters by, drawn as such. */
  active: string[];
  onSelect: (tag: string) => void;
}

export interface SeriesListViewProps {
  series: SeriesSummary[];
  mode: ViewMode;
  /** Where a series opens. */
  href: (entry: SeriesSummary) => string;
  /** Its cover's address. */
  coverUrl: (entry: SeriesSummary) => string;
  /** Clickable tags; left out, tags are plain labels. */
  tagFilter?: TagFilter;
  /** The page's own controls for a series (edit, delete…), shown in every layout. */
  actions?: (entry: SeriesSummary) => ReactNode;
}

export function SeriesListView({ series, mode, ...slots }: SeriesListViewProps) {
  if (mode === "list") {
    return (
      <ul className="flex flex-col gap-3">
        {series.map((entry) => <ListRow key={entry.id} entry={entry} {...slots} />)}
      </ul>
    );
  }
  if (mode === "grid") {
    // Columns by the room the list has, not the window: the sidebar takes a varying share of it
    return (
      <div className="@container">
        <ul className="grid grid-cols-1 gap-3 @2xl:grid-cols-2 @5xl:grid-cols-3">
          {series.map((entry) => <GridCard key={entry.id} entry={entry} {...slots} />)}
        </ul>
      </div>
    );
  }
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-4">
      {series.map((entry) => <CoverTile key={entry.id} entry={entry} {...slots} />)}
    </ul>
  );
}

type ItemProps = Omit<SeriesListViewProps, "series" | "mode"> & { entry: SeriesSummary };

/**
 * The whole card opens the series: the title's link is stretched over it (its `::after` fills the card, which is
 * `relative`), since a link can't hold the buttons a card has. What is clickable on a card of its own — tag filters,
 * "+N" tags, the page's actions — is lifted above the stretched link with `INTERACTIVE`.
 */
const CARD = "relative transition-colors hover:border-indigo-500/60 focus-within:border-indigo-500/60";
const INTERACTIVE = "relative z-10";

/** The cover: a picture only, since the title's link already covers the card. */
function Cover({ entry, coverUrl, className }: Pick<ItemProps, "entry" | "coverUrl"> & { className: string }) {
  return (
    <div className={`flex aspect-2/3 shrink-0 items-center justify-center overflow-hidden bg-gray-950 ${className}`}>
      {entry.has_cover ? (
        <img src={coverUrl(entry)} alt="" loading="lazy" className="h-full w-full object-cover" />
      ) : (
        <BookOpen size={28} className="text-gray-700" />
      )}
    </div>
  );
}

/** The series' link, stretched over its card (see `CARD`). */
function Title({ entry, href, className }: Pick<ItemProps, "entry" | "href"> & { className: string }) {
  return (
    <Link
      to={href(entry)}
      title={entry.title}
      className={`font-medium break-words after:absolute after:inset-0 hover:text-indigo-300 focus:outline-none focus-visible:text-indigo-300 ${className}`}
    >
      {entry.title}
    </Link>
  );
}

/** Status, counts and direction; the long form adds who wrote it and what readers made of it. */
function Facts({ entry, long = false }: { entry: SeriesSummary; long?: boolean }) {
  const { average, count } = entry.rating;
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-gray-500">
      <span className="rounded bg-gray-800 px-1.5 py-0.5 text-gray-300">{STATUS_LABEL[entry.status] ?? entry.status}</span>
      {entry.adult && <span className="rounded border border-gray-700 px-1 py-px text-[10px] font-medium text-gray-400">18+</span>}
      {entry.volumes > 0 && <span>{entry.volumes} vol</span>}
      <span>{entry.chapters} ch</span>
      <span title={entry.reading_direction === "rtl" ? "Right to left" : "Left to right"}>{entry.reading_direction.toUpperCase()}</span>
      {long && average !== null && count > 0 && (
        <span className="flex items-center gap-0.5" title={`${count} rating${count === 1 ? "" : "s"}`}>
          <Star size={11} className="fill-current" />
          {average.toFixed(1)}
        </span>
      )}
      {long && entry.author && <span className="truncate">by {entry.author}</span>}
    </div>
  );
}

/**
 * The first `limit` tags, then "+N" for the rest. The rest are a native `<details>`, there as text from the start, so
 * the browser's Find reaches them (and opens them where it can) and a click or Enter shows them in place.
 */
function Tags({ entry, tagFilter, limit }: Pick<ItemProps, "entry" | "tagFilter"> & { limit: number }) {
  if (entry.tags.length === 0) return null;
  const shown = entry.tags.slice(0, limit);
  const rest = entry.tags.slice(limit);
  const chipClass = "max-w-full truncate rounded-full border px-1.5 text-[11px]";
  const chip = (tag: string) => {
    if (!tagFilter) return <span key={tag} className={`${chipClass} border-gray-800 text-gray-500`}>{tag}</span>;
    const active = tagFilter.active.includes(tag);
    return (
      <button
        key={tag}
        type="button"
        onClick={() => !active && tagFilter.onSelect(tag)}
        title={active ? `Already showing “${tag}”` : `Show only series tagged “${tag}”`}
        aria-pressed={active}
        className={`${chipClass} ${INTERACTIVE} transition-colors ${
          active ? "border-indigo-500 text-indigo-300" : "border-gray-800 text-gray-500 hover:border-indigo-500 hover:text-indigo-300"
        }`}
      >
        {tag}
      </button>
    );
  };
  return (
    <div className="flex flex-wrap gap-1">
      {shown.map(chip)}
      {rest.length > 0 && (
        // Open, it takes a line of its own below the first tags
        <details className="group open:basis-full">
          <summary
            title={`${rest.length} more tag${rest.length === 1 ? "" : "s"}`}
            className="relative z-10 inline-block list-none rounded-full px-1 text-[11px] text-gray-500 hover:text-indigo-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 [&::-webkit-details-marker]:hidden"
          >
            <span className="group-open:hidden">+{rest.length}</span>
            <span className="hidden group-open:inline">Fewer tags</span>
          </summary>
          <div className="mt-1 flex flex-wrap gap-1">{rest.map(chip)}</div>
        </details>
      )}
    </div>
  );
}

function Synopsis({ entry, lines }: { entry: SeriesSummary; lines: "line-clamp-2" | "line-clamp-3" | "line-clamp-4" }) {
  if (!entry.synopsis?.trim()) return null;
  return <p className={`text-sm whitespace-pre-line text-gray-400 ${lines}`}>{entry.synopsis}</p>;
}

/** A row: a 96 px cover, then title, facts, tags and the start of the description; the page's actions at the end. */
function ListRow({ entry, href, coverUrl, tagFilter, actions }: ItemProps) {
  return (
    <li className={`flex gap-4 rounded-lg border border-gray-800 bg-gray-900 p-3 ${CARD}`}>
      <Cover entry={entry} coverUrl={coverUrl} className="w-24 rounded-md" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex items-start gap-2">
          <Title entry={entry} href={href} className="min-w-0 flex-1 text-base line-clamp-2" />
          {actions && <div className={`flex shrink-0 items-center gap-0.5 ${INTERACTIVE}`}>{actions(entry)}</div>}
        </div>
        <Facts entry={entry} long />
        <Tags entry={entry} tagFilter={tagFilter} limit={TAG_LIMIT.list} />
        <Synopsis entry={entry} lines="line-clamp-2" />
      </div>
    </li>
  );
}

/** A card: a 112 px cover on the left, the details and a longer start of the description on the right. */
function GridCard({ entry, href, coverUrl, tagFilter, actions }: ItemProps) {
  return (
    <li className={`flex gap-3 rounded-lg border border-gray-800 bg-gray-900 p-2.5 ${CARD}`}>
      <Cover entry={entry} coverUrl={coverUrl} className="w-28 self-start rounded-md" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Title entry={entry} href={href} className="text-sm line-clamp-2" />
        <Facts entry={entry} />
        <Tags entry={entry} tagFilter={tagFilter} limit={TAG_LIMIT.grid} />
        <Synopsis entry={entry} lines="line-clamp-3" />
        {actions && <div className={`mt-auto flex w-fit items-center gap-0.5 pt-1 ${INTERACTIVE}`}>{actions(entry)}</div>}
      </div>
    </li>
  );
}

/** A tile: the cover at full width, with the title, counts and tags below it rather than over it. */
function CoverTile({ entry, href, coverUrl, tagFilter, actions }: ItemProps) {
  return (
    <li className={`flex flex-col overflow-hidden rounded-lg border border-gray-800 bg-gray-900 ${CARD}`}>
      <Cover entry={entry} coverUrl={coverUrl} className="w-full" />
      <div className="flex flex-1 flex-col gap-1.5 p-2.5">
        <Title entry={entry} href={href} className="text-sm line-clamp-2" />
        <Facts entry={entry} />
        <Tags entry={entry} tagFilter={tagFilter} limit={TAG_LIMIT.cover} />
        {actions && <div className={`mt-auto flex w-fit items-center gap-0.5 pt-1 ${INTERACTIVE}`}>{actions(entry)}</div>}
      </div>
    </li>
  );
}
