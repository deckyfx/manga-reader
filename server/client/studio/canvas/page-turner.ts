/**
 * Turning pages with the mouse wheel: how much wheel is one page.
 *
 * A wheel doesn't send turns, it sends distances. One notch of an ordinary mouse is a single event of about 100
 * pixels; one flick on a trackpad, or on a free-spinning wheel, is dozens of small ones that go on arriving for a
 * second after the fingers have left. Both mean one page. So the distance is added up until it is clearly meant, the
 * page turns once, and nothing more turns until the wheel has been still for a moment.
 */

/** Wheel pixels that add up to a turn: under one notch of any mouse, over a finger resting on a trackpad. */
export const TURN_DISTANCE = 40;
/** How long without a wheel event counts as the wheel having stopped, in milliseconds. */
export const WHEEL_REST_MS = 200;

/** -1 for the page before, 1 for the one after, 0 for neither. */
export type PageTurn = -1 | 0 | 1;

export class PageTurner {
  private travelled = 0;
  /** The gesture under way has had its turn; what is left of it turns nothing. */
  private spent = false;
  private lastAt = Number.NEGATIVE_INFINITY;

  /**
   * Any wheel event at all, whether or not a page was there to take it. The rest of a flick has to be followed while
   * the next page is loading, when no view is listening: otherwise its tail looks like a new flick to the page that
   * has just opened. Seeing one event twice changes nothing.
   */
  seen(at: number): void {
    if (at - this.lastAt >= WHEEL_REST_MS) {
      this.travelled = 0;
      this.spent = false;
    }
    this.lastAt = at;
  }

  /**
   * Wheel distance (pixels, positive towards the next page) over a page view, and the turn it makes. A view that isn't
   * `ready` — its page hasn't appeared yet — turns nothing and uses the gesture up, so no page goes by unseen.
   */
  feed(distance: number, at: number, ready: boolean): PageTurn {
    this.seen(at);
    if (distance === 0) return 0;
    // Back the other way is a new gesture, not the tail of the last one: a flick never reverses by itself
    if (Math.sign(distance) === -Math.sign(this.travelled)) {
      this.travelled = 0;
      this.spent = false;
    }
    this.travelled += distance;
    if (!ready) this.spent = true;
    if (this.spent || Math.abs(this.travelled) < TURN_DISTANCE) return 0;
    this.spent = true;
    return distance > 0 ? 1 : -1;
  }
}

/** The one wheel there is. Shared by every view, and outliving them: a flick goes on across the page it turned. */
export const pageTurner = new PageTurner();
