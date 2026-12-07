/**
 * Which pages hold work a person did, that running them again from their original would undo. Asked before anything
 * starts over: a run nobody forced refuses, and a forced one says how many pages it is about to cost.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@/db/schema";
import { MASK_LAYER_FILES } from "@/services/page-pipeline";
import { RETOUCH_FILE } from "@/services/retouch";
import { pageDir, PageStore } from "@/stores/page-store";

/**
 * Whether this page was worked on by hand since it last ran from its original. Every Studio edit records it on the
 * page; for pages worked on before it was recorded, what such work leaves behind stands in: a painted mask, a retouched
 * spot, a lettering style or a named one, a drawn outline, or a stage something has outdated. Text corrected back then and burned
 * since leaves no trace, and can't be told from the machine's.
 */
export async function holdsHandEdits(page: Page): Promise<boolean> {
  // Finalizing removed its blocks and masks: there is nothing left to undo
  if (page.finalizedAt !== null) return false;
  if (page.handEdited) return true;
  if ([...Object.values(MASK_LAYER_FILES), RETOUCH_FILE].some((file) => existsSync(join(pageDir(page.id), file)))) return true;
  if ((await PageStore.listStages(page.id)).some((stage) => stage.status === "stale")) return true;
  const job = await PageStore.readJob(page.id);
  return job?.blocks.some((b) => b.style !== undefined || b.style_id !== undefined || b.shape !== undefined || b.source_edited || b.translation_edited) ?? false;
}
