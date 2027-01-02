/**
 * What the series picker offers for what has been typed: the series whose titles match, best first, then a way to make
 * one by that title. Kept apart from the component so the choosing can be tested without a browser.
 */

/** A series as the picker needs it. */
export interface SeriesEntry {
  id: number;
  title: string;
}

/** One line of the picker's list. */
export type SeriesOption =
  | { kind: "none" }
  | { kind: "series"; id: number; title: string }
  | { kind: "create"; title: string };

/** Letters compared as people read them: full-width and half-width alike, case ignored, spaces collapsed. */
export function foldTitle(text: string): string {
  return text.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

/** 0 for a title that starts with the query, 1 for one with a word that does, 2 for one that has it elsewhere; null for none. */
function matchRank(title: string, query: string): number | null {
  const at = title.indexOf(query);
  if (at < 0) return null;
  if (at === 0) return 0;
  // A word start anywhere: "piece" finds "One Piece" ahead of "Masterpiece"
  return title.split(/[\s\-_:·・]+/).some((word) => word.startsWith(query)) ? 1 : 2;
}

/**
 * The list for `query`. Nothing typed: "No series", then every series by title. Something typed: the series that have
 * it (those starting with it first, then those with a word starting with it, each by title), then "Create …" unless a
 * series is already called exactly that — a second one by the same name would only be a mistake to untangle later.
 */
export function seriesOptions(list: readonly SeriesEntry[], query: string): SeriesOption[] {
  const byTitle = (a: SeriesEntry, b: SeriesEntry) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true });
  const folded = foldTitle(query);
  if (folded === "") {
    return [{ kind: "none" }, ...[...list].sort(byTitle).map((entry) => ({ kind: "series" as const, id: entry.id, title: entry.title }))];
  }
  const ranked: { entry: SeriesEntry; rank: number }[] = [];
  let exact = false;
  for (const entry of list) {
    const title = foldTitle(entry.title);
    if (title === folded) exact = true;
    const rank = matchRank(title, folded);
    if (rank !== null) ranked.push({ entry, rank });
  }
  ranked.sort((a, b) => a.rank - b.rank || byTitle(a.entry, b.entry));
  const options: SeriesOption[] = ranked.map(({ entry }) => ({ kind: "series", id: entry.id, title: entry.title }));
  if (!exact) options.push({ kind: "create", title: query.trim().replace(/\s+/g, " ") });
  return options;
}

/**
 * Which option starts out active: the series chosen now when it is listed, else the first line, so Enter after typing
 * takes the best match.
 */
export function initialActive(options: readonly SeriesOption[], value: number | null, typed: boolean): number {
  if (options.length === 0) return -1;
  if (!typed) {
    const at = options.findIndex((option) => (value === null ? option.kind === "none" : option.kind === "series" && option.id === value));
    if (at >= 0) return at;
  }
  return 0;
}

/** The active option after an arrow key: one step, stopping at either end rather than wrapping round. */
export function stepActive(active: number, count: number, step: 1 | -1): number {
  if (count === 0) return -1;
  if (active < 0) return step === 1 ? 0 : count - 1;
  return Math.min(count - 1, Math.max(0, active + step));
}
