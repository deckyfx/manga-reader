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
export interface Place {
  page: number;
  finished: boolean;
}

/** A place this browser holds, with when it was saved (0 for one saved before times were kept). */
export interface LocalPlace extends Place {
  chapterId: number;
  at: number;
}

const isPage = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1;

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
    return { chapterId, page: value.page, finished: value.finished === true, at: typeof value.at === "number" ? value.at : 0 };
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
  const finished = (pages > 0 && pageNumber >= pages) || (localPlace(chapterId)?.finished ?? false);
  write(chapterId, { page: pageNumber, finished });
}

/** Marks a chapter read (its place moves to the end) or unread (its place is forgotten), in this browser. */
export function markLocalFinished(chapterId: number, finished: boolean, pages: number): void {
  if (finished) write(chapterId, { page: Math.max(1, pages), finished: true });
  else clearLocalProgress([chapterId]);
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
 * Forgets these places, each only if this browser still holds exactly it. A place saved again since — a guest who
 * read on after the list was taken — is newer than what was sent, and stays.
 */
export function clearLocalProgressIfUnchanged(places: LocalPlace[]): void {
  for (const place of places) {
    const now = localPlace(place.chapterId);
    if (now && now.page === place.page && now.finished === place.finished && now.at === place.at) {
      clearLocalProgress([place.chapterId]);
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
 * After each batch, a place is forgotten here only if the server took it (or its chapter is gone for good) and it is
 * still what was sent; one the server skipped — a chapter this account can't see now — stays for later. Stops before
 * a batch once `stillSameAccount` says no, and on a failed request (which rejects), leaving what wasn't sent where it
 * was. Answers whether every batch was sent.
 */
export async function carryLocalProgress(
  merge: (entries: MergeEntry[]) => Promise<MergeAnswer>,
  stillSameAccount: () => boolean,
  batch = MERGE_BATCH,
): Promise<boolean> {
  const places = allLocalProgress();
  for (let start = 0; start < places.length; start += batch) {
    if (!stillSameAccount()) return false;
    const chunk = places.slice(start, start + batch);
    const answer = await merge(chunk.map((place) => ({ chapter_id: place.chapterId, page: place.page, finished: place.finished, read_at: place.at })));
    const done = new Set([...answer.accepted, ...answer.gone]);
    clearLocalProgressIfUnchanged(chunk.filter((place) => done.has(place.chapterId)));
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
