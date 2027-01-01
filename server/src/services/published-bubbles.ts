/**
 * The bubbles a publish puts in front of readers.
 *
 * Publishing used to record only an image. The reader's study mode, "this line is wrong" and the dialogue search need
 * more: where each bubble is, in what order it is read, and what it says in both languages. The Studio's blocks hold
 * that, but only while the page is being worked on — they change before anybody publishes, and finalizing a page
 * deletes them — so each publish keeps its own copy (`page_bubbles`), taken from the blocks under the page lock.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { childLogger } from "@/lib/logger";
import { readingOrder } from "@/lib/mask";
import { withPageLock } from "@/queue/page-queue";
import { readsAsNothing } from "@/services/block-filter";
import { hasUnpublishedEdits } from "@/services/page-history";
import type { PageBlock } from "@/services/page-pipeline";
import { stripRichText } from "@/shared/rich-text";
import { PageBubbleStore, type BubbleSnapshot } from "@/stores/bubble-store";
import { pageDir, PageStore } from "@/stores/page-store";
import { ServerSettingStore } from "@/stores/settings-store";

const log = childLogger("published-bubbles");

/**
 * What readers get of a page's blocks: the included text blocks that say something, in reading order, each with its
 * place, the translation without its lettering markup (`[b]`, `[size=…]`). Sound effects are drawn art rather than lines; a block left out of cleaning is a page number, a speck or
 * something somebody decided against; and `……` is no line — the same choices the translation context makes.
 */
export function bubblesToPublish(blocks: readonly PageBlock[]): BubbleSnapshot[] {
  return blocks
    .filter((block) => block.kind === "text" && block.include && !readsAsNothing(block.source_text))
    .sort(readingOrder)
    .map((block, i) => ({
      place: i + 1,
      blockIdx: block.id,
      x: Math.round(block.x),
      y: Math.round(block.y),
      w: Math.round(block.w),
      h: Math.round(block.h),
      sourceText: (block.source_text ?? "").trim(),
      // Readers get the words, not the lettering's markup
      translatedText: stripRichText(block.translated_text)?.trim() || null,
    }));
}

/** The bubbles a publish of this page would record now, from its blocks. */
export async function currentBubbles(pageId: string): Promise<BubbleSnapshot[]> {
  return bubblesToPublish((await PageStore.readJob(pageId))?.blocks ?? []);
}

/** The bubbles recorded with an earlier publish, to go out again with its image (a rollback). */
export async function bubblesOfRevision(pageId: string, revision: number): Promise<BubbleSnapshot[]> {
  return (await PageBubbleStore.forRevision(pageId, revision)).map((row) => ({
    place: row.place,
    blockIdx: row.blockIdx,
    x: row.x,
    y: row.y,
    w: row.w,
    h: row.h,
    sourceText: row.sourceText,
    translatedText: row.translatedText,
  }));
}

/** Recorded once the pass has been through the library, like the publish backfill: it is for pages from before. */
const RAN_AT_KEY = "bubble_backfill_at";

/**
 * Pages published before bubbles were recorded have none. Where the blocks still say what the published image shows,
 * they are recorded now, once per server.
 *
 * "Still say" is decided conservatively: published, not finalized (its blocks are gone), a result that is the one
 * published, and a render on record that is fresh — so the blocks are what that image was drawn from. A page with no
 * render on record proves nothing: a forced run that failed halfway replaced its blocks and removed its result, while
 * its published image stayed. A page that fails any of it waits for its next publish rather than getting bubbles that
 * disagree with its image.
 */
export async function backfillBubblesOnce(): Promise<number | null> {
  if ((await ServerSettingStore.get(RAN_AT_KEY)) !== undefined) return null;
  let recorded = 0;
  for (const page of await PageStore.listAllInChapters()) {
    if (page.revision === 0 || page.finalizedAt !== null) continue;
    try {
      const done = await withPageLock(page.id, async () => {
        const current = await PageStore.findById(page.id);
        if (!current || current.revision === 0 || current.finalizedAt !== null) return false;
        if (await PageBubbleStore.hasAny(page.id)) return false;
        if (!existsSync(join(pageDir(page.id), "result.png")) || hasUnpublishedEdits(current)) return false;
        const stages = await PageStore.listStages(page.id);
        if (stages.find((stage) => stage.stage === "render")?.status !== "fresh") return false;
        const bubbles = await currentBubbles(page.id);
        if (bubbles.length === 0) return false;
        PageBubbleStore.record(page.id, current.revision, bubbles);
        return true;
      });
      if (done) recorded++;
    } catch (err) {
      log.warn({ err, pageId: page.id }, "Couldn't record a published page's bubbles");
    }
  }
  await ServerSettingStore.set(RAN_AT_KEY, new Date().toISOString());
  if (recorded > 0) log.info({ pages: recorded }, "Recorded the bubbles of pages published before they were kept");
  return recorded;
}
