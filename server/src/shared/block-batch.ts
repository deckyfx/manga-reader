/**
 * How many regions one change may touch: what the batch routes (delete, restore, edit several blocks) accept, and what
 * the Studio checks before it tries. Browser-safe.
 */

/** The most blocks one batch request may name. */
export const MAX_BLOCKS_AT_ONCE = 500;

/** Why a change to `count` regions at once can't be made, or null when it can. */
export function tooManyBlocks(count: number): string | null {
  return count > MAX_BLOCKS_AT_ONCE
    ? `At most ${MAX_BLOCKS_AT_ONCE} regions can be changed at once; ${count} are chosen`
    : null;
}
