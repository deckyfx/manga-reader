/**
 * Whether a Studio page can be worked on now, shared by the page routes, a chapter-wide find and replace (both refuse the
 * same pages for the same reasons) and the chapter script, which says beside each page why it is read-only instead of
 * letting an edit be refused.
 */
import type { Page } from "@/db/schema";
import { awaitsStartOver, STARTS_OVER_SOON } from "@/services/page-batch";
import { PageStore } from "@/stores/page-store";

/** Why a locked page refuses a change. */
export const LOCKED = "this page is locked — unlock it to change it";

/** Why a page can't be changed, as a status and message. */
export interface EditRefusal {
  code: 404 | 409;
  error: string;
}

/**
 * Why this page can't be worked on now, or null when it can. Not while it is in the pipeline, nor while a forced run is
 * going to start it over: what is done to it until then would be gone. Nor once it is finalized — its working state is
 * gone — except that one which kept its original may be redone (`redo`), which runs every stage again from that original.
 * Nor while it is locked, unless what is asked leaves its work as it is or is meant to end it (`allowLocked`: publishing,
 * deleting, discarding its work, unlocking).
 */
export function editBlocker(page: Page, { redo = false, allowLocked = false } = {}): EditRefusal | null {
  if (page.status === "queued" || page.status === "running") return { code: 409, error: "page is still being translated" };
  if (awaitsStartOver(page.id)) return { code: 409, error: STARTS_OVER_SOON };
  if (page.locked && !allowLocked) return { code: 409, error: LOCKED };
  if (page.finalizedAt !== null) {
    if (page.rawDeleted) return { code: 409, error: "this page is finalized without its original, so it can't be changed" };
    if (!redo) return { code: 409, error: "this page is finalized — redo it to work on it again" };
  }
  return null;
}

/** The page, if it can be worked on now; otherwise why not (see {@link editBlocker}). */
export async function editablePage(id: string, options: { redo?: boolean; allowLocked?: boolean } = {}): Promise<{ page: Page } | EditRefusal> {
  const page = await PageStore.findById(id);
  if (!page) return { code: 404, error: "page not found" };
  return editBlocker(page, options) ?? { page };
}
