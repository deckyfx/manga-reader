/**
 * Which of a series' sections (its volumes, then its chapters outside a volume) the reader's series page opens by
 * itself. A short series opens them all; a long one only the section holding the chapter being read, so the list
 * starts where the reader is rather than at a wall of finished volumes.
 */
import type { Place } from "./read-progress";

/** More chapters than this, over more than one section, and the series folds. */
export const LONG_SERIES_CHAPTERS = 20;

/** A section of the list: a volume, or the chapters outside one. */
export interface ChapterSection {
  key: string;
  chapters: readonly { id: number }[];
}

/**
 * The chapter being read, in reading order: the last one with a place, or the one after it when that was read to the
 * end (the next to read). Null when no chapter has a place, or while places are unknown (`placeOf` answers nothing).
 */
export function readingChapter(sections: readonly ChapterSection[], placeOf: (chapterId: number) => Place | undefined): number | null {
  const order = sections.flatMap((section) => section.chapters.map((chapter) => chapter.id));
  for (let i = order.length - 1; i >= 0; i--) {
    const place = placeOf(order[i]!);
    if (!place) continue;
    return place.finished && i + 1 < order.length ? order[i + 1]! : order[i]!;
  }
  return null;
}

/**
 * The sections open by default. All of them for a short series; for a long one the section holding the chapter being
 * read, or the first section when nothing has been read yet.
 */
export function defaultOpenSections(sections: readonly ChapterSection[], placeOf: (chapterId: number) => Place | undefined): Set<string> {
  const total = sections.reduce((sum, section) => sum + section.chapters.length, 0);
  if (sections.length <= 1 || total <= LONG_SERIES_CHAPTERS) return new Set(sections.map((section) => section.key));
  const reading = readingChapter(sections, placeOf);
  const holding = reading === null ? undefined : sections.find((section) => section.chapters.some((chapter) => chapter.id === reading));
  const open = holding ?? sections[0];
  return new Set(open ? [open.key] : []);
}
