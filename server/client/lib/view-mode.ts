/**
 * How a list of series is laid out, remembered per page and per browser. Storage can be unavailable (private mode),
 * so a read falls back to the page's default and a write is best effort.
 */

/** Rows with a cover beside the details · cards in up to three columns · cover tiles with the title below. */
export const VIEW_MODES = ["list", "grid", "cover"] as const;
export type ViewMode = (typeof VIEW_MODES)[number];

/** The pages that remember one, each its own. */
export type ViewModePage = "manage" | "read";

const storageKey = (page: ViewModePage): string => `series-view:${page}`;

/** The mode this page was left in, or `fallback` when none was saved or the saved one is no mode at all. */
export function readViewMode(page: ViewModePage, fallback: ViewMode): ViewMode {
  try {
    const saved = localStorage.getItem(storageKey(page));
    return VIEW_MODES.find((mode) => mode === saved) ?? fallback;
  } catch {
    return fallback;
  }
}

export function saveViewMode(page: ViewModePage, mode: ViewMode): void {
  try {
    localStorage.setItem(storageKey(page), mode);
  } catch {
    // Not persisted; the choice still applies for this visit
  }
}
