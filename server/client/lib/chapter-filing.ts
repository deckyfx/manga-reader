/**
 * What the "File into chapter" dialog works out from a series: its chapters grouped by volume, the chapter it opens on,
 * what a search finds and the number a new chapter or volume starts with. Kept apart from the component so it can be
 * tested without a browser.
 */
import { foldTitle } from "./series-choice";

/** A chapter as the dialog needs it. */
export interface FilingChapter {
  id: number;
  title: string;
  number: string | null;
  sort_order: number;
  pages: number;
}

/** A volume with its chapters, as the series detail gives them. */
export interface FilingVolume {
  id: number;
  title: string;
  number: string | null;
  chapters: readonly FilingChapter[];
}

/** The key of the chapters that are in no volume. */
export const NO_VOLUME = "none";
/** A volume's id, or {@link NO_VOLUME}. */
export type VolumeKey = number | typeof NO_VOLUME;

/** One entry of the volume list: a volume, or "No volume". */
export interface VolumeGroup<C extends FilingChapter = FilingChapter> {
  key: VolumeKey;
  label: string;
  chapters: readonly C[];
}

/** "Volume 3 · Title", or the title alone for a volume without a number — as the reader's series page calls it. */
export function volumeLabel(volume: { title: string; number: string | null }): string {
  return volume.number ? `Volume ${volume.number} · ${volume.title}` : volume.title;
}

/**
 * The volumes in the series' order, then "No volume" last. "No volume" is left out when it holds nothing and there are
 * volumes to show, since an empty entry there would only be something more to read past.
 */
export function volumeGroups<C extends FilingChapter>(volumes: readonly (FilingVolume & { chapters: readonly C[] })[], unsorted: readonly C[]): VolumeGroup<C>[] {
  const groups: VolumeGroup<C>[] = volumes.map((volume) => ({ key: volume.id, label: volumeLabel(volume), chapters: volume.chapters }));
  if (unsorted.length > 0 || groups.length === 0) groups.push({ key: NO_VOLUME, label: "No volume", chapters: unsorted });
  return groups;
}

/**
 * The number a chapter or volume is called by, when it is one: "12", "12.5", " 7 " and "12a" are, "Extra" isn't.
 * Only the leading number counts, so "12-13" reads as 12.
 */
export function leadingNumber(number: string | null): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)/.exec(number ?? "");
  return match ? Number(match[1]) : null;
}

/**
 * The number the next one takes: one past the highest whole number among `numbers` (12.5 → 13). With no number to go
 * by, one past how many there are, as the dialog numbered a new chapter before.
 */
export function nextNumber(numbers: readonly (string | null)[]): string {
  let highest: number | null = null;
  for (const number of numbers) {
    const value = leadingNumber(number);
    if (value !== null && (highest === null || value > highest)) highest = value;
  }
  return String(highest === null ? numbers.length + 1 : Math.floor(highest) + 1);
}

/**
 * The latest chapter: the one with the highest number, or — with no numbers to go by — the last in the series' order.
 * Of two with the same number the later in that order wins. Null for a series without chapters.
 */
export function latestChapter<C extends FilingChapter>(groups: readonly VolumeGroup<C>[]): C | null {
  const later = (a: C, b: C) => a.sort_order > b.sort_order || (a.sort_order === b.sort_order && a.id > b.id);
  let byNumber: { chapter: C; value: number } | null = null;
  let byOrder: C | null = null;
  for (const group of groups) {
    for (const chapter of group.chapters) {
      if (!byOrder || later(chapter, byOrder)) byOrder = chapter;
      const value = leadingNumber(chapter.number);
      if (value === null) continue;
      if (!byNumber || value > byNumber.value || (value === byNumber.value && later(chapter, byNumber.chapter))) byNumber = { chapter, value };
    }
  }
  return byNumber?.chapter ?? byOrder;
}

/** The group the dialog opens on: the one holding the latest chapter, else the first. Null when there are none. */
export function openingGroup(groups: readonly VolumeGroup[]): VolumeKey | null {
  const latest = latestChapter(groups);
  const holding = latest ? groups.find((group) => group.chapters.includes(latest)) : undefined;
  return (holding ?? groups[0])?.key ?? null;
}

/** A chapter found by a search, with the volume it is in. */
export interface ChapterHit<C extends FilingChapter = FilingChapter> {
  chapter: C;
  group: VolumeGroup<C>;
}

/** A leading "ch", "ch.", "chapter" or "#" on what was typed: "ch 312" looks for chapter 312. */
const CHAPTER_WORD = /^(?:chapter|ch\.?|#)\s*/;

/**
 * The chapters, across every volume, whose number or title has what was typed. A number typed finds that chapter
 * first, then those whose number starts with it, then titles; titles that start with it come before those that only
 * have it. Within a rank, the series' order. Nothing typed finds nothing.
 */
export function searchChapters<C extends FilingChapter>(groups: readonly VolumeGroup<C>[], query: string): ChapterHit<C>[] {
  const folded = foldTitle(query);
  if (folded === "") return [];
  const asNumber = folded.replace(CHAPTER_WORD, "");
  const ranked: { hit: ChapterHit<C>; rank: number; at: number }[] = [];
  let at = 0;
  for (const group of groups) {
    for (const chapter of group.chapters) {
      const rank = chapterRank(chapter, folded, asNumber);
      if (rank !== null) ranked.push({ hit: { chapter, group }, rank, at });
      at++;
    }
  }
  ranked.sort((a, b) => a.rank - b.rank || a.at - b.at);
  return ranked.map((entry) => entry.hit);
}

/** 0 for the number itself, 1 for a number starting with it, 2 for a title starting with it, 3 for one having it. */
function chapterRank(chapter: FilingChapter, folded: string, asNumber: string): number | null {
  const number = chapter.number === null ? "" : foldTitle(chapter.number);
  if (number !== "" && asNumber !== "") {
    if (number === asNumber) return 0;
    if (number.startsWith(asNumber)) return 1;
  }
  const title = foldTitle(chapter.title);
  const found = title.indexOf(folded);
  if (found < 0) return null;
  return found === 0 ? 2 : 3;
}

/** The chapter already called by `number` (spaces and width ignored), so a second one can be warned of. */
export function chapterNumbered<C extends FilingChapter>(groups: readonly VolumeGroup<C>[], number: string): C | null {
  const folded = foldTitle(number);
  if (folded === "") return null;
  for (const group of groups) {
    for (const chapter of group.chapters) if (chapter.number !== null && foldTitle(chapter.number) === folded) return chapter;
  }
  return null;
}
