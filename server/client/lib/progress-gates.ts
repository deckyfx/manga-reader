/**
 * When reading progress may be read or written, kept free of React so it can be tested on its own;
 * `hooks/useReadingProgress.ts` applies it.
 *
 * The rule: nothing reads or writes a place until it is known whose place it is. An account the server named is known
 * (if the session has changed since, the server refuses with 401 or 409); being a guest is known only when the server
 * said so. While it hasn't — still asking, or the asking failed — nothing is saved and chapter links wait, so a failed
 * `/me` never sends an account's reading into this browser's storage. And the account's places aren't read while a
 * guest's are still being carried into it, since they are about to change.
 */

/** What the client knows of who is signed in (from `useAuth`). */
export interface AuthView {
  accountId: number | null;
  loading: boolean;
  /** Asking who is signed in failed (not a 401, which is the answer "a guest"). */
  failed: boolean;
}

/** Whether progress has a known owner: an account, or a guest the server confirmed. */
export const ownerKnown = (auth: AuthView): boolean => auth.accountId !== null || (!auth.loading && !auth.failed);

/** Whether the places to show are known yet. A guest's always are; an account's come from the server. */
export type PlacesState = "ready" | "loading" | "error";

/** The state of a series' places, from who is signed in and how the account's places query stands. */
export function placesState(auth: AuthView, query: { isError: boolean; isSuccess: boolean }): PlacesState {
  // `auth.failed` is deliberately not read here. Once the server has named the account, a failed refresh of `/me`
  // doesn't make the owner unknown, and it mustn't lock the reader out: saves still name the account (`account_id`),
  // and the server refuses one made for an account that is no longer the session's (409)
  if (auth.accountId !== null) return query.isError ? "error" : query.isSuccess ? "ready" : "loading";
  if (auth.loading) return "loading";
  // Not a guest until the server says so: a failed `/me` is asked again, not read as "nobody"
  return auth.failed ? "error" : "ready";
}

/**
 * Holds reads of the account's places back while a carry is under way, and has them asked again once it settles,
 * whether every batch went or not.
 */
export class CarryGate {
  private settled: Promise<void> = Promise.resolve();

  /** @param session the session marker now (`lib/session-epoch.ts`); a read that outlives its session is refused */
  constructor(private readonly session: () => number = () => 0) {}

  /** Runs a carry. Reads made through {@link after} meanwhile wait for it; `onSettled` runs when it ends, either way. */
  run(carry: () => Promise<unknown>, onSettled: () => void): Promise<void> {
    const running = carry().then(() => undefined, () => undefined).finally(onSettled);
    this.settled = running;
    return running;
  }

  /**
   * A read that waits for a carry under way before it asks. It rejects, rather than answer, when the session has
   * changed since it started: its answer would be another account's, cached under the first one's key.
   */
  after<T>(read: () => Promise<T>): () => Promise<T> {
    return async () => {
      const started = this.session();
      await this.settled;
      const stale = () => new Error("signed in as somebody else while this was being read");
      if (this.session() !== started) throw stale();
      const answer = await read();
      if (this.session() !== started) throw stale();
      return answer;
    };
  }
}
