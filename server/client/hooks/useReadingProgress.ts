/**
 * Reading progress for the pages that show or save it. A signed-in reader's place is kept by the server, so it follows
 * the account from device to device; a guest's stays in this browser (`lib/read-progress.ts`) until they sign in,
 * when it is carried into the account.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { getContinueReading, getSeriesProgress, mergeProgress, saveChapterProgress, setChapterFinished } from "../api";
import { ProgressSaver } from "../lib/progress-saver";
import {
  allLocalProgress,
  clearLocalProgress,
  localPlace,
  markLocalFinished,
  saveLocalProgress,
  type Place,
} from "../lib/read-progress";

/** How long the reader stays on a page before it is saved. Short, since closing the tab also saves (see below). */
const SAVE_DELAY_MS = 1500;
/** The most places one sign-in carries over; the server takes no more in one request. */
const MERGE_LIMIT = 2000;

/** Every progress query starts with this, so one invalidation refreshes them all. */
export const PROGRESS_KEY = "progress";

/**
 * Saves the reader's place as the page changes: in this browser for a guest at once, for an account after a short
 * pause — and at once when the tab is hidden or closed, with `keepalive` so the request outlives the page, or when
 * the reader is left for another page of the app.
 *
 * @param ready false until the chapter has loaded and the page exists, so a bad address saves nothing
 */
export function useSaveReadingProgress(chapterId: number, pageNumber: number, pages: number, ready: boolean): void {
  const { account, loading } = useAuth();
  const qc = useQueryClient();
  const saver = useMemo(
    () => new ProgressSaver(
      (chapter, page, keepalive) => saveChapterProgress(chapter, page, keepalive),
      SAVE_DELAY_MS,
      () => void qc.invalidateQueries({ queryKey: [PROGRESS_KEY] }),
    ),
    [qc],
  );
  const accountId = account?.id ?? null;
  const savingFor = useRef(accountId);

  useEffect(() => {
    // Somebody else now, or nobody: what was waiting was the previous account's
    if (savingFor.current !== accountId) {
      saver.cancel();
      savingFor.current = accountId;
    }
    // Until we know who this is, saving anywhere could put a place in the wrong one
    if (!ready || loading) return;
    if (accountId !== null) saver.at(chapterId, pageNumber);
    else saveLocalProgress(chapterId, pageNumber, pages);
  }, [saver, ready, loading, accountId, chapterId, pageNumber, pages]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") saver.flush(true);
    };
    const onPageHide = () => saver.flush(true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      // Leaving the reader for another page of the app: the series page should show where it was left
      saver.flush();
    };
  }, [saver]);
}

/**
 * Where the reader is in each chapter of a series, and a way to mark one read or unread by hand. From the account
 * when signed in, else from this browser.
 */
export function useChapterPlaces(seriesId: number): {
  placeOf: (chapterId: number) => Place | undefined;
  setFinished: (chapterId: number, finished: boolean, pages: number) => Promise<void>;
} {
  const { account, loading } = useAuth();
  const qc = useQueryClient();
  const signedIn = account !== null;
  const progressQ = useQuery({
    queryKey: [PROGRESS_KEY, "series", seriesId, account?.id],
    queryFn: () => getSeriesProgress(seriesId),
    enabled: signedIn && Number.isFinite(seriesId),
  });
  // A guest's marks live in storage, which React doesn't watch: this re-reads it after a change
  const [localVersion, setLocalVersion] = useState(0);

  const placeOf = useMemo(() => {
    if (loading) return () => undefined;
    if (!signedIn) return (chapterId: number) => localPlace(chapterId) ?? undefined;
    const map = new Map<number, Place>();
    for (const row of progressQ.data ?? []) map.set(row.chapter_id, { page: row.page, finished: row.finished });
    return (chapterId: number) => map.get(chapterId);
    // `localVersion` is how a guest's change reaches here
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, signedIn, progressQ.data, localVersion]);

  const setFinished = useCallback(async (chapterId: number, finished: boolean, pages: number) => {
    if (signedIn) {
      await setChapterFinished(chapterId, finished);
      await qc.invalidateQueries({ queryKey: [PROGRESS_KEY] });
    } else {
      markLocalFinished(chapterId, finished, pages);
      setLocalVersion((version) => version + 1);
    }
  }, [signedIn, qc]);

  return { placeOf, setFinished };
}

/** The continue-reading row: empty for a guest. */
export function useContinueReading() {
  const { account } = useAuth();
  return useQuery({
    queryKey: [PROGRESS_KEY, "continue", account?.id],
    queryFn: getContinueReading,
    enabled: account !== null,
  });
}

/**
 * Carries what this browser read as a guest into the account, once it is signed in: the latest reading wins per
 * chapter, on the server. Cleared here afterwards, so it isn't carried into the next account to sign in on this
 * browser, and a guest afterwards starts with nothing of theirs.
 */
export function useCarryLocalProgress(): void {
  const { account } = useAuth();
  const qc = useQueryClient();
  const carried = useRef<number | null>(null);
  const accountId = account?.id ?? null;

  useEffect(() => {
    if (accountId === null || carried.current === accountId) return;
    carried.current = accountId;
    const places = allLocalProgress().slice(0, MERGE_LIMIT);
    if (places.length === 0) return;
    mergeProgress(places.map((place) => ({ chapter_id: place.chapterId, page: place.page, finished: place.finished, read_at: place.at })))
      .then(() => {
        clearLocalProgress(places.map((place) => place.chapterId));
        void qc.invalidateQueries({ queryKey: [PROGRESS_KEY] });
      })
      // Kept for the next try (the next page load signed in) rather than lost
      .catch(() => {
        carried.current = null;
      });
  }, [accountId, qc]);
}
