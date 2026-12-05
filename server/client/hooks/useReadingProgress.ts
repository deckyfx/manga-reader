/**
 * Reading progress for the pages that show or save it. A signed-in reader's place is kept by the server, so it follows
 * the account from device to device; a guest's stays in this browser (`lib/read-progress.ts`) until they sign in,
 * when it is carried into the account.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { ApiError, getContinueReading, getSeriesProgress, mergeProgress, saveChapterProgress, setChapterFinished } from "../api";
import { ProgressSaver } from "../lib/progress-saver";
import { carryLocalProgress, localPlace, markLocalFinished, saveLocalProgress, type Place } from "../lib/read-progress";
import { sessionEpoch } from "../lib/session-epoch";

/** How long the reader stays on a page before it is saved. Short, since closing the tab also saves (see below). */
const SAVE_DELAY_MS = 1500;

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
      (save) => saveChapterProgress(save).catch((error: unknown) => {
        // Refused as somebody else's: the cookie changed under this page (another tab switched accounts). The save
        // is dropped, and asking who is signed in brings the page up to date
        if (error instanceof ApiError && error.status === 409) void qc.invalidateQueries({ queryKey: ["me"] });
        throw error;
      }),
      SAVE_DELAY_MS,
      {
      // A save made for one session is dropped if it would go out with another's cookie
      session: sessionEpoch,
      onSaved: () => void qc.invalidateQueries({ queryKey: [PROGRESS_KEY] }),
      },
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
    if (accountId !== null) saver.at(chapterId, pageNumber, accountId);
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

/** Whether the places to show are known yet. A guest's always are; an account's come from the server. */
export type PlacesState = "ready" | "loading" | "error";

/**
 * Where the reader is in each chapter of a series, and a way to mark one read or unread by hand. From the account
 * when signed in, else from this browser.
 *
 * `state` says whether `placeOf` can be trusted yet. Until the account's places have loaded, a chapter's link would
 * open it at page 1 — and the reader would save page 1 over the place the account really has — so links wait for it.
 */
export function useChapterPlaces(seriesId: number): {
  placeOf: (chapterId: number) => Place | undefined;
  state: PlacesState;
  retry: () => void;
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

  const state: PlacesState = loading ? "loading" : !signedIn ? "ready" : progressQ.isError ? "error" : progressQ.isSuccess ? "ready" : "loading";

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

  const { refetch } = progressQ;
  const retry = useCallback(() => void refetch(), [refetch]);

  return { placeOf, state, retry, setFinished };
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
 *
 * Once per sign-in: signing out makes the next sign-in carry again, so a guest's reading between two sign-ins of the
 * same account isn't left behind. It stops between batches if the session changes, so nothing carried for one account
 * goes to the next.
 */
export function useCarryLocalProgress(): void {
  const { account } = useAuth();
  const qc = useQueryClient();
  const carried = useRef<number | null>(null);
  const accountId = account?.id ?? null;

  useEffect(() => {
    if (accountId === null) {
      carried.current = null;
      return;
    }
    if (carried.current === accountId) return;
    carried.current = accountId;
    const session = sessionEpoch();
    const sameSession = () => sessionEpoch() === session;
    // Each batch names the account it is for, so a switch made in another tab partway through stops it (409)
    carryLocalProgress((entries) => mergeProgress(accountId, entries), sameSession)
      .then(() => void qc.invalidateQueries({ queryKey: [PROGRESS_KEY] }))
      // What wasn't carried stays in the browser for the next sign-in
      .catch(() => {
        if (sameSession()) carried.current = null;
      });
  }, [accountId, qc]);
}
