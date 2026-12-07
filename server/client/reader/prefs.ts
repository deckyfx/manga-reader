/**
 * How a series is read — one page, two side by side, or a long strip, and whether the first page stands alone — kept
 * per series in this browser. Different series want different things (a webtoon reads as a strip, a volume in
 * spreads), so this is remembered with the series rather than as one habit like the fit.
 */

export const READ_MODES = ["single", "double", "strip"] as const;
export type ReadMode = (typeof READ_MODES)[number];

export interface SeriesLayout {
  mode: ReadMode;
  /** Double pages: the first page is shown by itself, so the spreads after it pair up correctly. */
  firstAlone: boolean;
}

export const DEFAULT_LAYOUT: SeriesLayout = { mode: "single", firstAlone: true };

const layoutKey = (seriesId: number) => `read-layout-${seriesId}`;

/** A stored layout, or the default for anything missing or not understood (an old format, a hand edit). */
export function parseLayout(stored: string | null): SeriesLayout {
  if (!stored) return DEFAULT_LAYOUT;
  try {
    const value: { mode?: string; firstAlone?: boolean } = JSON.parse(stored);
    return {
      mode: READ_MODES.find((mode) => mode === value.mode) ?? DEFAULT_LAYOUT.mode,
      firstAlone: typeof value.firstAlone === "boolean" ? value.firstAlone : DEFAULT_LAYOUT.firstAlone,
    };
  } catch {
    return DEFAULT_LAYOUT;
  }
}

/** How this series was last read here. */
export function loadLayout(seriesId: number): SeriesLayout {
  try {
    return parseLayout(localStorage.getItem(layoutKey(seriesId)));
  } catch {
    return DEFAULT_LAYOUT;
  }
}

/** Remembers how this series is read. */
export function saveLayout(seriesId: number, layout: SeriesLayout): void {
  try {
    localStorage.setItem(layoutKey(seriesId), JSON.stringify(layout));
  } catch {
    // Storage can be unavailable (private mode); the choice still applies for this visit
  }
}
