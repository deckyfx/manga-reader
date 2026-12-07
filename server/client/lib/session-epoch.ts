/**
 * Which session this tab is in, as a number that changes every time somebody signs in or out here — before the
 * request that does it is sent. Work made for one session (a reading-progress save waiting to go out, a guest's places
 * being carried into an account) notes the number when it is made and checks it again just before it acts: the
 * browser sends whatever session cookie it holds *then*, so a save made for one account and sent after a switch would
 * land in the other.
 *
 * Kept outside React and outside any one component, so it still holds for work whose component has gone.
 */
let epoch = 0;

/** The session marker now. */
export const sessionEpoch = (): number => epoch;

/** A session is starting or ending: everything made for the one before is stale. */
export function newSession(): void {
  epoch++;
}
