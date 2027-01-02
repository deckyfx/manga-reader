/**
 * The Studio's workspaces grouped by the series they are translated for, and how the list was left: which series were
 * folded, and whether it was grouped at all. What was left is kept per account in this browser, so a shared browser
 * keeps each person's view; storage can be missing or full, so a read falls back to nothing saved and a write is best
 * effort.
 */

/** What grouping needs of a workspace. */
export interface GroupableWorkspace {
  series_id: number | null;
  series_title: string | null;
  /** Eden revives date-like strings, so this may arrive as either. */
  updated_at: string | Date;
  /** Pages queued or running now. */
  running: number;
}

/** One series' workspaces, or those of no series. */
export interface WorkspaceGroup<W extends GroupableWorkspace> {
  /** Stable across visits: what a fold is remembered by. */
  key: string;
  seriesId: number | null;
  title: string | null;
  /** Newest first. */
  workspaces: W[];
  /** Pages running in all of them. */
  running: number;
  /** When one of them was last worked on, in milliseconds (0 when unknown). */
  latest: number;
}

/** The key of the section of workspaces with no series. */
export const NO_SERIES_KEY = "none";

/** A time in milliseconds; SQLite's `datetime('now')` is UTC without saying so. */
function millis(value: string | Date): number {
  if (value instanceof Date) return value.getTime();
  const sqlite = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value);
  const time = new Date(sqlite ? `${value.replace(" ", "T")}Z` : value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

/**
 * Workspaces by series: each series' own newest first, the series by their latest activity (the most recently worked
 * on first, title breaking a tie), and those with no series last whatever their times — they are what is left over.
 */
export function groupWorkspaces<W extends GroupableWorkspace>(list: readonly W[]): WorkspaceGroup<W>[] {
  const groups = new Map<string, WorkspaceGroup<W>>();
  for (const workspace of list) {
    const key = workspace.series_id === null ? NO_SERIES_KEY : `series-${workspace.series_id}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, seriesId: workspace.series_id, title: workspace.series_title, workspaces: [], running: 0, latest: 0 };
      groups.set(key, group);
    }
    group.workspaces.push(workspace);
    group.running += workspace.running;
    group.latest = Math.max(group.latest, millis(workspace.updated_at));
  }
  for (const group of groups.values()) group.workspaces.sort((a, b) => millis(b.updated_at) - millis(a.updated_at));
  return [...groups.values()].sort((a, b) => {
    if ((a.seriesId === null) !== (b.seriesId === null)) return a.seriesId === null ? 1 : -1;
    return b.latest - a.latest || (a.title ?? "").localeCompare(b.title ?? "");
  });
}

/** A section is shown open when it holds running work, whatever was folded: progress isn't to be hidden. */
export function sectionOpen(group: { key: string; running: number }, folded: ReadonlySet<string>): boolean {
  return group.running > 0 || !folded.has(group.key);
}

/** How the list is laid out: by series, or the flat list newest first. */
export type WorkspaceLayout = "series" | "newest";

/** Per account: the account's id, or "guest" (the Studio needs one, but a key must still be made). */
type Owner = number | null;
const foldedKey = (owner: Owner) => `studio-workspaces-folded:${owner ?? "guest"}`;
const layoutKey = (owner: Owner) => `studio-workspaces-layout:${owner ?? "guest"}`;

/** Reads what was folded from its stored form: a JSON list of keys; anything else is nothing folded. */
export function parseFolded(raw: string | null): Set<string> {
  if (raw === null) return new Set();
  try {
    const value: unknown = JSON.parse(raw);
    return new Set(Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  } catch {
    return new Set();
  }
}

export function readFolded(owner: Owner): Set<string> {
  try {
    return parseFolded(localStorage.getItem(foldedKey(owner)));
  } catch {
    return new Set();
  }
}

export function saveFolded(owner: Owner, folded: ReadonlySet<string>): void {
  try {
    localStorage.setItem(foldedKey(owner), JSON.stringify([...folded]));
  } catch {
    // Not remembered; the folds still apply for this visit
  }
}

export function readLayout(owner: Owner): WorkspaceLayout {
  try {
    return localStorage.getItem(layoutKey(owner)) === "newest" ? "newest" : "series";
  } catch {
    return "series";
  }
}

export function saveLayout(owner: Owner, layout: WorkspaceLayout): void {
  try {
    localStorage.setItem(layoutKey(owner), layout);
  } catch {
    // Not remembered; the layout still applies for this visit
  }
}
