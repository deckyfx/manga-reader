/**
 * Where an account is in each chapter, as far as the Komga API needs to know: read, being read, or neither.
 *
 * The extension itself never reports progress; Mihon's Komga tracker does, by series ("read up to book 12"), and asks
 * how far an account has got. Per-account progress belongs to the reader (R2, `feat/reader-progress`, adds the
 * tables), so this file is the one place the Komga API touches it: two calls, kept narrow so wiring them to R2's
 * store is a change to this file and nothing else.
 *
 * TODO(R2): until R2 merges, nothing is stored — every chapter reads as unread and marking read is accepted and
 * dropped. Once `src/stores/progress-store.ts` is on main, the two bodies become:
 *
 *   states:   const rows = await ProgressStore.forChapters(userId, [...chapterIds]);
 *             return new Map([...rows].map(([id, row]) => [id, row.finished ? "read" : "in_progress"]));
 *   markRead: const pages = await PageStore.countsByChapter([...chapterIds]);
 *             for (const id of chapterIds) await ProgressStore.setFinished(userId, id, true, pages.get(id) ?? 0);
 *
 * `setFinished` is given the chapter's whole page count, as the web reader's own "mark read" is, not the published
 * pages the Komga API shows. The store doesn't check what an account may see; the routes only ever pass chapters of
 * series this account sees (plugins/komga/catalog.ts hides adult series exactly as the reader does).
 */

/** Komga's two states besides unread; a chapter with neither is unread. */
export type ReadState = "read" | "in_progress";

/** What the Komga API asks of reading progress. */
export interface ReadingProgress {
  /** This account's state in each of these chapters; a chapter missing from the answer is unread. */
  states(userId: number, chapterIds: readonly number[]): Promise<Map<number, ReadState>>;
  /** Records these chapters as read to the end by this account. */
  markRead(userId: number, chapterIds: readonly number[]): Promise<void>;
}

/** The progress the Komga routes use. An object rather than functions so a test can stand in for it. */
export const readingProgress: ReadingProgress = {
  states: async () => new Map(),
  markRead: async () => {},
};
