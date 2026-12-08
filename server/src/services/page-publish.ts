/**
 * Publishing a page: the one step that changes what readers and open extension tabs see.
 *
 * Burning in the Studio rewrites `result.png` as often as you like; publishing snapshots it under the next revision,
 * and the reader is served that snapshot (see `publishedFile`). So a page can be edited while it is being read without
 * anyone seeing half-finished lettering.
 */
import { rm } from "node:fs/promises";
import { childLogger } from "@/lib/logger";
import { historyFile, listHistory, pruneHistory, snapshotResult } from "@/services/page-history";
import { bubblesOfRevision, currentBubbles } from "@/services/published-bubbles";
import { PageBubbleStore } from "@/stores/bubble-store";
import { resultUrl } from "@/services/page-jobs";
import { pageLive } from "@/stores/page-live-channel";
import { PageStore } from "@/stores/page-store";

const log = childLogger("publish");

/**
 * Snapshots result.png as the next revision, commits that revision with the page's bubbles and tells open extension
 * tabs. Call under the page lock — the lock is what makes the next revision number safe to compute here.
 *
 * The snapshot is written before the revision is committed, so a failure leaves the page exactly as it was: a
 * committed revision whose snapshot never landed would point readers and extension tabs at a missing image.
 *
 * @param options.bubblesOf a rollback: the image is that revision's, so its bubbles go out with it rather than the
 *   blocks' current text, which describes the image being rolled away from. A revision from before bubbles were
 *   recorded has none, and then neither has the publish.
 */
export async function publishPage(id: string, options: { bubblesOf?: number } = {}): Promise<{ revision: number; notified: number }> {
  const page = await PageStore.findById(id);
  if (!page) throw new Error("page not found");
  const revision = page.revision + 1;
  const bubbles = options.bubblesOf === undefined ? await currentBubbles(id) : await bubblesOfRevision(id, options.bubblesOf);

  await snapshotResult(id, revision);
  try {
    PageStore.bumpRevision(id, bubbles);
  } catch (err) {
    // The revision never took: drop the snapshot again so nothing claims to be published
    await rm(historyFile(id, revision), { force: true })
      .catch((cleanup: unknown) => log.error({ err: cleanup, pageId: id, revision }, "Couldn't remove an uncommitted snapshot"));
    throw err;
  }

  // Only now that the revision is committed: pruning before it would drop an old snapshot for a publish that
  // never happened, and that snapshot is somebody's rollback. The publish itself has already happened, so a
  // failure here is logged and nothing more — the extra snapshots go on the next publish, and the tabs waiting
  // for this revision still get told about it.
  await pruneHistory(id).catch((err: unknown) => log.warn({ err, pageId: id, revision }, "Couldn't prune the publish history"));
  // Then the bubbles of revisions whose images are gone, and only those: an image the pruning failed to remove is
  // still offered as a rollback, and its bubbles go back with it
  await listHistory(id)
    .then((kept) => PageBubbleStore.pruneExcept(id, kept.map((entry) => entry.revision)))
    .catch((err: unknown) => log.warn({ err, pageId: id, revision }, "Couldn't prune old bubbles"));

  const notified = pageLive.publish({ type: "page-updated", page_id: id, revision, result_url: resultUrl(id, revision) });
  log.info({ pageId: id, revision, notified }, "Page published");
  return { revision, notified };
}
