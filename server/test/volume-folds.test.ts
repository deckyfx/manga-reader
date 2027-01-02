/**
 * Which sections the reader's series page opens by itself (client/lib/volume-folds.ts): all of a short series, only the
 * one being read of a long one.
 */
import { describe, expect, test } from "bun:test";
import { LONG_SERIES_CHAPTERS, defaultOpenSections, readingChapter, type ChapterSection } from "../client/lib/volume-folds";
import type { Place } from "../client/lib/read-progress";

/** `count` sections of `size` chapters, ids numbered in reading order from 1. */
function series(count: number, size: number): ChapterSection[] {
  return Array.from({ length: count }, (_, s) => ({
    key: `v${s + 1}`,
    chapters: Array.from({ length: size }, (_, c) => ({ id: s * size + c + 1 })),
  }));
}

const places = (entries: Record<number, Place>) => (chapterId: number): Place | undefined => entries[chapterId];

describe("the chapter being read", () => {
  test("is the last one with a place, when it was left part-way", () => {
    expect(readingChapter(series(2, 3), places({ 1: { page: 9, finished: true }, 4: { page: 3, finished: false } }))).toBe(4);
  });

  test("is the next one when the last with a place was read to the end", () => {
    expect(readingChapter(series(2, 3), places({ 3: { page: 20, finished: true } }))).toBe(4);
  });

  test("stays the last chapter when that one was finished: there is no next", () => {
    expect(readingChapter(series(2, 3), places({ 6: { page: 20, finished: true } }))).toBe(6);
  });

  test("is none when nothing has a place, or places aren't known yet", () => {
    expect(readingChapter(series(2, 3), () => undefined)).toBeNull();
  });
});

describe("the sections open by default", () => {
  test("a short series opens every section", () => {
    expect([...defaultOpenSections(series(3, 2), () => undefined)]).toEqual(["v1", "v2", "v3"]);
  });

  test("one section is open however long it is", () => {
    expect([...defaultOpenSections(series(1, LONG_SERIES_CHAPTERS + 10), () => undefined)]).toEqual(["v1"]);
  });

  test("a long series opens only the section holding the chapter being read", () => {
    const long = series(5, 10);
    expect(long.flatMap((s) => s.chapters).length).toBeGreaterThan(LONG_SERIES_CHAPTERS);
    expect([...defaultOpenSections(long, places({ 23: { page: 4, finished: false } }))]).toEqual(["v3"]);
    // Finished the last chapter of volume 3: volume 4 is next
    expect([...defaultOpenSections(long, places({ 30: { page: 18, finished: true } }))]).toEqual(["v4"]);
  });

  test("a long series nobody has read yet opens its first section", () => {
    expect([...defaultOpenSections(series(5, 10), () => undefined)]).toEqual(["v1"]);
  });
});
