/**
 * What becomes of a draft when a save of it answers. Kept out of the component so the two ways a late answer goes wrong
 * can be tested without one: it lands on another series opened since, or over what was typed while it was on its way.
 */

/**
 * The draft to show once `saved` comes back for series `target`: the saved notes only when that series is still open
 * and nothing was typed since the save was sent (`current` is still the very draft that was `sent`), else the draft as
 * it is. The saved notes become the baseline either way; that is the caller's to record.
 */
export function draftAfterSave<T>(current: T | null, sent: T, saved: T, target: number, open: number): T | null {
  return target === open && current === sent ? saved : current;
}
