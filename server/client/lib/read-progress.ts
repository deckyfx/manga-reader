/**
 * Where a guest left off, per chapter, kept in this browser's localStorage: never sent anywhere until the person signs
 * in, when it is carried into their account (see `hooks/useReadingProgress.ts`) and cleared here. A signed-in reader's
 * place lives on the server instead. The URL still holds the position when storage is unavailable (private mode,
 * blocked site data).
 *
 * The latest reading wins, as on the server: a save replaces the page, whatever was saved before. Reaching the last
 * page marks the chapter read, and that mark stays until it is taken off by hand.
 */
const PREFIX = "read-progress-";
const progressKey = (chapterId: number) => `${PREFIX}${chapterId}`;

/** A place in a chapter, from this browser or from the account. */
import { MAX_PAGE } from "../../src/shared/reading";

export interface Place {
  page: number;
  finished: boolean;
}

/** A place this browser holds, with when it was saved (0 for one saved before times were kept). */
export interface LocalPlace extends Place {
  chapterId: number;
  at: number;
}

/**
 * Chapters whose place a carry has taken out of storage and not yet settled: the place itself, as taken. While a
 * place is on its way it is still this browser's: a guest reading the chapter again meanwhile keeps its read mark, and
 * a mark of unread takes it off the way, so a failed carry doesn't put it back.
 *
 * The entry is the very object the carry holds, and only that carry settles it. Two carries can take the same
 * chapter in turn (the guest read it again between them); the later one's entry replaces the earlier's, and the
 * earlier carry, finding an entry that isn't its own, leaves it alone.
 */
const inTransit = new Map<number, LocalPlace>();

const isPage = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_PAGE;

/**
 * Reads one stored value. Earlier versions stored the bare page number and forgot a chapter once it was read to its
 * end; both shapes are understood, and anything else is treated as nothing saved.
 */
function parse(chapterId: number, raw: string | null): LocalPlace | null {
  if (raw === null) return null;
  const bare = Number(raw);
  if (raw.trim() !== "" && isPage(bare)) return { chapterId, page: bare, finished: false, at: 0 };
  try {
    const value: { page?: unknown; finished?: unknown; at?: unknown } = JSON.parse(raw);
    if (!isPage(value.page)) return null;
    // A time is a whole, non-negative number of milliseconds; anything else is as good as unknown (the server would
    // refuse it, and with it the whole batch it came in)
    const at = typeof value.at === "number" && Number.isSafeInteger(value.at) && value.at >= 0 ? value.at : 0;
    return { chapterId, page: value.page, finished: value.finished === true, at };
  } catch {
    return null;
  }
}

function write(chapterId: number, place: Place): void {
  try {
    localStorage.setItem(progressKey(chapterId), JSON.stringify({ page: place.page, finished: place.finished, at: Date.now() }));
  } catch {
    // Storage can be unavailable; reading still works, it just won't resume
  }
}

/** The place this browser holds for a chapter, if any. */
export function localPlace(chapterId: number): LocalPlace | null {
  try {
    return parse(chapterId, localStorage.getItem(progressKey(chapterId)));
  } catch {
    return null;
  }
}

/** Remembers the page a chapter is being read at; the last page marks it read. */
export function saveLocalProgress(chapterId: number, pageNumber: number, pages: number): void {
  // A place on its way to an account is out of storage, but still this browser's: its read mark carries on
  const read = localPlace(chapterId)?.finished ?? inTransit.get(chapterId)?.finished ?? false;
  const finished = (pages > 0 && pageNumber >= pages) || read;
  write(chapterId, { page: pageNumber, finished });
}

/** Marks a chapter read (its place moves to the end) or unread (its place is forgotten), in this browser. */
export function markLocalFinished(chapterId: number, finished: boolean, pages: number): void {
  if (finished) write(chapterId, { page: Math.max(1, pages), finished: true });
  else {
    clearLocalProgress([chapterId]);
    // Unread here outranks a place on its way to an account: if the carry fails, it doesn't come back
    inTransit.delete(chapterId);
  }
}

/** Every place this browser holds, newest first. */
export function allLocalProgress(): LocalPlace[] {
  const places: LocalPlace[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const chapterId = Number(key.slice(PREFIX.length));
      if (!Number.isInteger(chapterId) || chapterId < 1) continue;
      const place = parse(chapterId, localStorage.getItem(key));
      if (place) places.push(place);
    }
  } catch {
    // Nothing to read when storage is unavailable
  }
  return places.sort((a, b) => b.at - a.at);
}

/** Forgets these chapters' places in this browser. */
export function clearLocalProgress(chapterIds: number[]): void {
  try {
    for (const id of chapterIds) localStorage.removeItem(progressKey(id));
  } catch {
    // Nothing to clean up when storage is unavailable
  }
}

/**
 * Takes these chapters' places out of this browser for sending: read and removed in one go, so no other carry — in
 * this tab or another — can see them while they are on the way. What isn't stored is left out.
 */
export function takeLocalProgress(chapterIds: number[]): LocalPlace[] {
  const taken: LocalPlace[] = [];
  for (const id of chapterIds) {
    const place = localPlace(id);
    if (!place) continue;
    taken.push(place);
    clearLocalProgress([id]);
    inTransit.set(id, place);
  }
  return taken;
}

/** Places a carry took that the server has settled (taken, or chapter gone): they are no longer on their way. */
export function releaseLocalProgress(places: LocalPlace[]): void {
  for (const place of places) settle(place);
}

/** Ends this place's time on the way, if it is still this carry's; answers whether it was. */
function settle(place: LocalPlace): boolean {
  if (inTransit.get(place.chapterId) !== place) return false;
  inTransit.delete(place.chapterId);
  return true;
}

/**
 * Puts places taken for sending back, as they were, time included. A chapter read again here meanwhile already has a
 * newer place, which stays.
 */
export function putBackLocalProgress(places: LocalPlace[]): void {
  for (const place of places) {
    // Marked unread meanwhile (no longer on the way), taken again by a later carry (no longer this one's), or read
    // again (a newer place, which kept the read mark): none of these is put back
    const pending = settle(place);
    if (!pending || localPlace(place.chapterId)) continue;
    try {
      localStorage.setItem(progressKey(place.chapterId), JSON.stringify({ page: place.page, finished: place.finished, at: place.at }));
    } catch {
      // Storage unavailable: nothing to put it back into
    }
  }
}

/** One browser place as the server's merge takes it. */
export interface MergeEntry {
  chapter_id: number;
  page: number;
  finished: boolean;
  read_at: number;
}

/** The most places one merge request carries; the server takes no more. */
export const MERGE_BATCH = 2000;

/** What the server says it did with a batch: which chapters it took, and which no longer exist. */
export interface MergeAnswer {
  accepted: number[];
  gone: number[];
}

/**
 * Carries every place this browser holds into the signed-in account, in batches the server accepts, newest first.
 *
 * Each batch is taken out of storage before it is sent (an outbox in memory), so a second carry — another account
 * signing in, in another tab — can't send the same places too. Afterwards, what the server took or whose chapter is
 * gone is dropped; the rest — skipped for now, like a chapter this account can't see — goes back. On a failed or
 * refused request the whole batch goes back and the carry stops, rejecting. It also stops before a batch once
 * `stillSameAccount` says no. Answers whether every batch was sent.
 *
 * A tab closed while a batch is on the way loses that batch from this browser; the server will most likely have
 * taken it already, and keeping it safe across a closed tab isn't worth what it would take.
 */
export async function carryLocalProgress(
  merge: (entries: MergeEntry[]) => Promise<MergeAnswer>,
  stillSameAccount: () => boolean,
  batch = MERGE_BATCH,
): Promise<boolean> {
  const ids = allLocalProgress().map((place) => place.chapterId);
  for (let start = 0; start < ids.length; start += batch) {
    if (!stillSameAccount()) return false;
    const outbox = takeLocalProgress(ids.slice(start, start + batch));
    if (outbox.length === 0) continue;
    let answer: MergeAnswer;
    try {
      answer = await merge(outbox.map((place) => ({ chapter_id: place.chapterId, page: place.page, finished: place.finished, read_at: place.at })));
    } catch (error) {
      putBackLocalProgress(outbox);
      throw error;
    }
    const done = new Set([...answer.accepted, ...answer.gone]);
    releaseLocalProgress(outbox.filter((place) => done.has(place.chapterId)));
    putBackLocalProgress(outbox.filter((place) => !done.has(place.chapterId)));
  }
  return true;
}

/**
 * The page to open a chapter at: where it was left, clamped to the pages it has now, or the first page when nothing
 * is saved or the last reading got to the end (so a finished chapter opens to be read again, not on its last page).
 */
export function resumePage(place: Place | null | undefined, pages: number): number {
  if (!place || pages <= 0 || place.page >= pages) return 1;
  return place.page;
}

/** The link that opens a chapter at a page. */
export const chapterLink = (chapterId: number, page: number) => `/read/chapters/${chapterId}/pages/${page}`;
