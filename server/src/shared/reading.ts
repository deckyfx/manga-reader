/**
 * The highest page number a reading place may name. The progress routes refuse a larger one, and the browser drops a
 * stored place past it rather than send it: one such place would fail the whole batch it went in, every time.
 */
export const MAX_PAGE = 100_000;
