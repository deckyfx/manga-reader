/**
 * Publishing a Studio draft. A plain draft publishes itself. A draft made by "send chapter to the Studio" carries
 * `originPageId`: its result, stage state and blocks are copied over that chapter page, and the chapter page is what
 * gets published — so the chapter's own publish history stays intact and can still be rolled back, and the draft
 * stays in the workspace to be edited and published again.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { childLogger } from "@/lib/logger";
import { withPageLock } from "@/queue/page-queue";
import { awaitsStartOver } from "@/services/page-batch";
import { checkPage } from "@/services/page-checks";
import { copyPageImages } from "@/services/page-copy";
import { hasUnpublishedEdits } from "@/services/page-history";
import { publishPage } from "@/services/page-publish";
import { pageDir, PageStore } from "@/stores/page-store";
import type { Page } from "@/db/schema";

const log = childLogger("draft-publish");

export type PublishOutcome =
  | {
    ok: true;
    revision: number;
    notified: number;
    pageId: string;
    /** Checks nobody dismissed on the page that went out, when asked for; null when they couldn't be counted. */
    openChecks?: number | null;
  }
  | { ok: false; code: 404 | 409; error: string };

/** Why this page can't be published right now, or null. */
export function publishBlocker(page: Page, stages: { stage: string; status: string }[]): string | null {
  if (page.status === "queued" || page.status === "running") return "page is still being translated";
  if (!existsSync(join(pageDir(page.id), "result.png"))) return "page has no result to publish";
  // An edit saved after the last render would otherwise publish an image without it
  if (stages.some((s) => s.stage === "render" && s.status === "stale")) {
    return "the page changed since it was last rendered — re-render before publishing";
  }
  return null;
}

/**
 * Open checks on a page just published. The publish has happened by now: a failure to count them is logged, and the
 * count is unknown (null).
 */
async function openChecksOf(pageId: string): Promise<number | null> {
  return checkPage(pageId).then(
    (checks) => checks?.open ?? 0,
    (err: unknown) => {
      log.warn({ err, pageId }, "Couldn't count the open checks of a published page");
      return null;
    },
  );
}

/**
 * Publishes a page that has something new to publish and is fit to (see {@link publishBlocker}): under its lock, on a
 * fresh read. What Manage's publish and copy routes go through, as the Studio's and filing do, so none of them puts
 * out a render that a later edit made stale — whose bubbles, taken from the edited blocks, would then disagree with
 * its image.
 */
export async function publishWhenFit(pageId: string): Promise<{ ok: true; revision: number } | { ok: false; code: 404 | 409; error: string }> {
  return withPageLock(pageId, async () => {
    const page = await PageStore.findById(pageId);
    if (!page) return { ok: false as const, code: 404 as const, error: "page not found" };
    const blocker = publishBlocker(page, await PageStore.listStages(pageId));
    if (blocker) return { ok: false as const, code: 409 as const, error: blocker };
    if (!hasUnpublishedEdits(page)) return { ok: false as const, code: 409 as const, error: "this page has nothing new to publish" };
    const { revision } = await publishPage(pageId);
    return { ok: true as const, revision };
  });
}

/**
 * Publishes `draft`. The caller already holds the draft's page lock; the origin's lock is taken here, in that order
 * everywhere, so the two can't deadlock. With `countChecks`, the open checks of the page that went out are counted
 * while its lock is still held, so an edit queued behind the publish isn't counted with it.
 */
export async function publishDraft(draft: Page, { countChecks = false }: { countChecks?: boolean } = {}): Promise<PublishOutcome> {
  if (draft.originPageId === null) {
    const { revision, notified } = await publishPage(draft.id);
    const openChecks = countChecks ? await openChecksOf(draft.id) : undefined;
    return { ok: true, revision, notified, pageId: draft.id, openChecks };
  }

  return withPageLock(draft.originPageId, async () => {
    // Read under the lock: a deletion that got there first must be seen, not worked around
    const origin = draft.originPageId === null ? undefined : await PageStore.findById(draft.originPageId);
    // The chapter page is gone: the draft is orphaned, and can only be filed as a new page
    if (!origin) return { ok: false as const, code: 409 as const, error: "the page this draft replaces has been deleted — file it as a new page instead" };
    if (origin.status === "queued" || origin.status === "running") {
      return { ok: false as const, code: 409 as const, error: "the chapter page is still being translated" };
    }
    // Readers would get the draft's work for as long as it takes the run to replace it
    if (awaitsStartOver(origin.id)) return { ok: false as const, code: 409 as const, error: "the chapter page is about to start over as part of a run" };
    // Copied over, a locked chapter page would change: refused, the draft keeping its work for once it is unlocked
    if (origin.locked) return { ok: false as const, code: 409 as const, error: "the chapter page is locked — unlock it to publish this draft over it" };
    await PageStore.update(origin.id, {
      width: draft.width,
      height: draft.height,
      status: "done",
      cleanSfx: draft.cleanSfx,
      sfxLevel: draft.sfxLevel,
      // What readers now see was cleaned with the draft's thresholds, so the chapter page keeps them for its next run
      tuningJson: draft.tuningJson,
      handEdited: draft.handEdited,
    });
    // Said as an edit as well: a run being asked for right now must not start over what is copied here
    if (draft.handEdited) await PageStore.noteHandEdit(origin.id);
    await copyPageImages(draft.id, origin.id);
    await PageStore.copyStagesAndBlocks(draft.id, origin.id);
    const { revision, notified } = await publishPage(origin.id);
    // The draft's work is what readers now see, so the draft has nothing left to publish until it is edited again
    await PageStore.markResultPublished(draft.id);
    log.info({ draftId: draft.id, originPageId: origin.id, revision }, "Published a draft over its chapter page");
    // Counted on the page that went out: a draft of a chapter page publishes over that page, compared with its chapter
    const openChecks = countChecks ? await openChecksOf(origin.id) : undefined;
    return { ok: true, revision, notified, pageId: origin.id, openChecks };
  });
}
