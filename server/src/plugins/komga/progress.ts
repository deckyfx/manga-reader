/**
 * Where an account is in each chapter, as far as the Komga API needs to know: read, being read, or neither.
 *
 * It is the reader's own progress (`ProgressStore`), per account, so Mihon and the web reader see the same thing for
 * the same account: a chapter finished in the reader is read in Mihon's tracker, and one Mihon marks read leaves the
 * reader's continue-reading row and opens from the start, exactly as marking it read in the reader does.
 *
 * Only two calls are needed, because only Mihon's Komga tracker reports anything, and only "read up to book N". The
 * extension never sends a page position, and the tracker never marks a book unread, so `ProgressStore.save` and an
 * unread mark have no caller here. Being a server-side caller with no browser tab, marks go in unordered (no
 * `tab`/`seq`): the ordering tokens exist to put one tab's own late saves in order, and nothing here races a tab's.
 *
 * The store checks nothing about what an account may see; every chapter passed here comes from the account's own
 * catalog (catalog.ts), which hides adult series exactly as the reader does.
 */
import { PageStore } from "@/stores/page-store";
import { ProgressStore } from "@/stores/progress-store";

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
  async states(userId, chapterIds) {
    const rows = await ProgressStore.forChapters(userId, [...chapterIds]);
    // Read through at least once is read; a place short of that is a chapter being read
    return new Map([...rows].map(([chapterId, row]) => [chapterId, row.finished ? "read" : "in_progress"] as const));
  },

  async markRead(userId, chapterIds) {
    // The chapter's whole page count, as the reader's own "mark read" gives it, so the place lands on its last page
    const pages = await PageStore.countsByChapter([...chapterIds]);
    for (const chapterId of chapterIds) await ProgressStore.setFinished(userId, chapterId, true, pages.get(chapterId) ?? 0);
  },
};
