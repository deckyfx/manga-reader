/**
 * Deleting a page for good: its row, stages and blocks, and its folder of images.
 *
 * One place for it, because the order matters and is easy to get subtly wrong. The folder is moved aside first, then
 * the row is deleted, then the moved folder is removed — so if deleting the row fails the folder goes back and the
 * page is still whole, and if removing the folder fails the page is already gone and the leftovers are swept at the
 * next start. The caller holds the page's lock and has decided the page may go; this only does it. A purge of a whole
 * chapter or series (services/library-purge.ts) parks and removes its pages' folders the same way.
 */
import { existsSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { childLogger } from "@/lib/logger";
import { PAGE_JOBS_DIR, pageDir, PageStore } from "@/stores/page-store";

const log = childLogger("page-discard");

export type DiscardResult = { ok: true } | { ok: false; error: string };

/** The page's own folder, if the id names exactly `<jobs dir>/<id>`; null for anything else, which is never touched. */
export function ownFolder(id: string): string | null {
  const jobsDir = resolve(PAGE_JOBS_DIR);
  const dir = resolve(pageDir(id));
  return dirname(dir) === jobsDir && basename(dir) === id ? dir : null;
}

/**
 * Moves the page's folder aside as `<id>.deleting-<time>`, the name the start-up sweep looks for: removed there once the
 * page's row is gone, put back while it isn't. Null when the page has no folder.
 */
export async function parkPageFolder(id: string): Promise<string | null> {
  const dir = ownFolder(id);
  if (!dir || !existsSync(dir)) return null;
  const parked = join(dirname(dir), `${id}.deleting-${Date.now()}`);
  await rename(dir, parked);
  return parked;
}

/** Puts a parked folder back, when the page turned out not to be deleted after all. */
export async function restorePageFolder(id: string, parked: string): Promise<void> {
  const dir = ownFolder(id);
  if (!dir) return;
  await rename(parked, dir).catch((err: unknown) => log.error({ err, pageId: id, parked }, "Couldn't restore the page folder"));
}

/** Removes a parked folder of a page that is gone; what fails is left for the next start's sweep. True when it went. */
export async function removeParkedFolder(id: string, parked: string): Promise<boolean> {
  try {
    await rm(parked, { recursive: true, force: true });
    return true;
  } catch (err) {
    log.warn({ err, pageId: id, parked }, "Couldn't remove the deleted page's folder; it will be swept at next start");
    return false;
  }
}

export async function discardPage(id: string): Promise<DiscardResult> {
  // Only ever this page's own folder: the resolved path must be exactly <jobs dir>/<id>
  if (!ownFolder(id)) return { ok: false, error: "refusing to delete an unexpected path" };

  const parked = await parkPageFolder(id);
  try {
    await PageStore.deletePage(id);
  } catch (err) {
    if (parked) await restorePageFolder(id, parked);
    throw err;
  }
  // The page is already deleted: cleanup is best-effort, and leftovers are swept at the next server start
  if (parked) await removeParkedFolder(id, parked);
  log.info({ pageId: id }, "Page deleted");
  return { ok: true };
}
