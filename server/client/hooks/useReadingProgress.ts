/**
 * Reading progress for the pages that show or save it. A signed-in reader's place is kept by the server, so it follows
 * the account from device to device; a guest's stays in this browser (`lib/read-progress.ts`) until they sign in,
 * when it is carried into the account.
 *
 * When a place may be read or written — only once it is known whose it is — is decided in `lib/progress-gates.ts`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { ApiError, getContinueReading, getSeriesProgress, mergeProgress, saveChapterProgress, setChapterFinished } from "../api";
import { CarryGate, ownerKnown, placesState, type AuthView, type PlacesState } from "../lib/progress-gates";
import { issuedOrder, ProgressSaver } from "../lib/progress-saver";
import { carryLocalProgress, localPlace, markLocalFinished, saveLocalProgress, type Place } from "../lib/read-progress";
import { sessionEpoch } from "../lib/session-epoch";

/** How long the reader stays on a page before it is saved. Short, since closing the tab also saves (see below). */
const SAVE_DELAY_MS = 1500;

/** Every progress query starts with this, so one invalidation refreshes them all. */
export const PROGRESS_KEY = "progress";

/** One per tab: reads of the account's places wait for a carry under way. */
const carryGate = new CarryGate(sessionEpoch);

/**
 * Passes a request's failure on; when it was a 409 — refused as meant for another account, because another tab
 * switched the browser's session — or a 401 — the session ended — asks who is signed in, so this page catches up
 * (a guest is sent to sign in, and back here).
 */
const onRefused = (qc: QueryClient) => (error: unknown): never => {
  if (error instanceof ApiError && (error.status === 409 || error.status === 401)) void qc.invalidateQueries({ queryKey: ["me"] });
  throw error;
};

/** Who is signed in, as the gates take it. */
function useAuthView(): AuthView & { retry: () => Promise<void> } {
  const { account, loading, error, retry } = useAuth();
  return { accountId: account?.id ?? null, loading, failed: error !== null, retry };
}

/**
 * Saves the reader's place as the page changes: in this browser for a guest at once, for an account after a short
 * pause — and at once when the tab is hidden or closed, with `keepalive` so the request outlives the page, or when
 * the reader is left for another page of the app.
 *
 * @param ready false until the chapter has loaded and the page exists, so a bad address saves nothing
 */
export function useSaveReadingProgress(chapterId: number, pageNumber: number, pages: number, ready: boolean): void {
  const auth = useAuthView();
  const { accountId } = auth;
  const known = ownerKnown(auth);
  const qc = useQueryClient();
  const saver = useMemo(
    () => new ProgressSaver((save) => saveChapterProgress(save).catch(onRefused(qc)), SAVE_DELAY_MS, {
      // A save made for one session is dropped if it would go out with another's cookie
      session: sessionEpoch,
      onSaved: () => void qc.invalidateQueries({ queryKey: [PROGRESS_KEY] }),
    }),
    [qc],
  );
  const savingFor = useRef(accountId);

  useEffect(() => {
    // Somebody else now, or nobody: what was waiting was the previous account's
    if (savingFor.current !== accountId) {
      saver.cancel();
      savingFor.current = accountId;
    }
    if (!ready || !known) return;
    if (accountId !== null) saver.at(chapterId, pageNumber, accountId);
    else saveLocalProgress(chapterId, pageNumber, pages);
  }, [saver, ready, known, accountId, chapterId, pageNumber, pages]);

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
 * when signed in, from this browser for a confirmed guest.
 *
 * `state` says whether `placeOf` can be trusted yet. Until it can, a chapter's link would open it at page 1 — and the
 * reader would save page 1 over the real place — so links wait for it.
 */
export function useChapterPlaces(seriesId: number): {
  placeOf: (chapterId: number) => Place | undefined;
  state: PlacesState;
  retry: () => void;
  setFinished: (chapterId: number, finished: boolean, pages: number) => Promise<void>;
} {
  const auth = useAuthView();
  const { accountId, retry: retryAuth } = auth;
  const qc = useQueryClient();
  const signedIn = accountId !== null;
  const progressQ = useQuery({
    queryKey: [PROGRESS_KEY, "series", seriesId, accountId],
    queryFn: carryGate.after(() => getSeriesProgress(seriesId)),
    enabled: signedIn && Number.isFinite(seriesId),
  });
  // A guest's marks live in storage, which React doesn't watch: this re-reads it after a change
  const [localVersion, setLocalVersion] = useState(0);

  const state = placesState(auth, progressQ);

  const placeOf = useMemo(() => {
    if (state !== "ready") return () => undefined;
    if (!signedIn) return (chapterId: number) => localPlace(chapterId) ?? undefined;
    const map = new Map<number, Place>();
    for (const row of progressQ.data ?? []) map.set(row.chapter_id, { page: row.page, finished: row.finished });
    return (chapterId: number) => map.get(chapterId);
    // `localVersion` is how a guest's change reaches here
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, signedIn, progressQ.data, localVersion]);

  const setFinished = useCallback(async (chapterId: number, finished: boolean, pages: number) => {
    if (accountId !== null) {
      // Unread names this tab's saves so far, so one still on the way can't undo the mark
      await setChapterFinished(chapterId, finished, accountId, finished ? undefined : issuedOrder()).catch(onRefused(qc));
      await qc.invalidateQueries({ queryKey: [PROGRESS_KEY] });
    } else {
      markLocalFinished(chapterId, finished, pages);
      setLocalVersion((version) => version + 1);
    }
  }, [accountId, qc]);

  const { refetch } = progressQ;
  const retry = useCallback(() => {
    if (signedIn) void refetch();
    else void retryAuth();
  }, [signedIn, retryAuth, refetch]);

  return { placeOf, state, retry, setFinished };
}

/** The continue-reading row: empty for a guest. */
export function useContinueReading() {
  const { account } = useAuth();
  return useQuery({
    queryKey: [PROGRESS_KEY, "continue", account?.id],
    queryFn: carryGate.after(getContinueReading),
    enabled: account !== null,
  });
}

/**
 * Carries what this browser read as a guest into the account, once it is signed in: the latest reading wins per
 * chapter, on the server. Cleared here afterwards, so it isn't carried into the next account to sign in on this
 * browser, and a guest afterwards starts with nothing of theirs.
 *
 * Once per sign-in: signing out makes the next sign-in carry again, so a guest's reading between two sign-ins of the
 * same account isn't left behind. Each batch names the account it is for, and the carry stops if the session changes
 * here or another tab's switch gets it refused. Reads of the account's places wait for it, and all of them are asked
 * again once it settles — whether every batch went or not.
 */
export function useCarryLocalProgress(): void {
  const { accountId } = useAuthView();
  const qc = useQueryClient();
  const carried = useRef<number | null>(null);

  useEffect(() => {
    if (accountId === null) {
      carried.current = null;
      return;
    }
    if (carried.current === accountId) return;
    carried.current = accountId;
    const session = sessionEpoch();
    const sameSession = () => sessionEpoch() === session;
    void carryGate.run(
      () => carryLocalProgress((entries) => mergeProgress(accountId, entries).catch(onRefused(qc)), sameSession)
        // What wasn't carried is back in the browser for the next sign-in
        .catch((error: unknown) => {
          if (sameSession()) carried.current = null;
          throw error;
        }),
      () => void qc.invalidateQueries({ queryKey: [PROGRESS_KEY] }),
    );
  }, [accountId, qc]);
}
