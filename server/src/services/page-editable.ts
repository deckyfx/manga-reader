/**
 * Whether a page can be worked on now. Split out of the Studio plugin, so its edit routes and a chapter-wide find and
 * replace refuse the same pages for the same reasons.
 */
import type { Page } from "@/db/schema";
import { awaitsStartOver, STARTS_OVER_SOON } from "@/services/page-batch";
import { PageStore } from "@/stores/page-store";

/**
 * The page, if it can be worked on now; otherwise why not, as a status and message. Not while it is in the pipeline, nor
 * while a forced run is going to start it over: what is done to it until then would be gone. Nor once it is finalized —
 * its working state is gone — except that one which kept its original may be redone (`redo`), which runs every stage
 * again from that original.
 */
export async function editablePage(id: string, { redo = false } = {}): Promise<{ page: Page } | { code: 404 | 409; error: string }> {
  const page = await PageStore.findById(id);
  if (!page) return { code: 404, error: "page not found" };
  if (page.status === "queued" || page.status === "running") return { code: 409, error: "page is still being translated" };
  if (awaitsStartOver(id)) return { code: 409, error: STARTS_OVER_SOON };
  if (page.finalizedAt !== null) {
    if (page.rawDeleted) return { code: 409, error: "this page is finalized without its original, so it can't be changed" };
    if (!redo) return { code: 409, error: "this page is finalized — redo it to work on it again" };
  }
  return { page };
}

