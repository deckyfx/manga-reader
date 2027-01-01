/**
 * Locking a page: nothing changes it from then on — no run, no edit — until it is unlocked. For a credit page or a
 * cover, kept as it came, and for a page finished by hand that nothing should touch again.
 *
 * A page nobody has worked on yet is made exactly what a run that found nothing on it leaves: no blocks, an empty text
 * mask, the detection overlay, cleaned page and result each the original, and every stage such a run records fresh. So
 * nothing else needs to know about locking: publishing, filing and reading use its result as any page's, and the
 * Studio's editor shows it as a finished page with nothing found. A page that has been worked on keeps its work as it
 * is. Runs pass a locked page by (even one naming a sound-effect level it wasn't cleaned at), and edits are refused
 * (`editBlocker`), but publishing, deleting and discarding its work still go. Unlocking takes only the lock off;
 * discarding the work ({@link resetPage}) is what returns a page to its untouched original.
 *
 * Call these under the page's lock.
 */
import { copyFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { maskToPng } from "@/lib/mask";
import sharp from "@/lib/sharp";
import { editBlocker, type EditRefusal } from "@/services/page-editable";
import { DERIVED_OUTPUTS } from "@/services/page-pipeline";
import { pageDir, PageStore, type StageName } from "@/stores/page-store";

/** What a run that finds nothing records: every stage but the optional sound-effect pass. */
const FOUND_NOTHING: readonly StageName[] = ["detect", "ocr", "translate", "clean_text", "render"];

/** Files a detection makes, beside what comes after it (`DERIVED_OUTPUTS`). */
const DETECT_OUTPUTS = ["mask.png", "overlay.png"];

/** Removes everything made from the original, so what is written next is all that is there. */
async function clearOutputs(dir: string): Promise<void> {
  await Promise.all([...DERIVED_OUTPUTS, ...DETECT_OUTPUTS].map((file) => rm(join(dir, file), { recursive: true, force: true })));
}

/**
 * Locks the page. One with work on it (stages, or a result) keeps that work; one without is made a finished page with
 * nothing found on it. Refused for a page that can't be worked on now (see {@link editBlocker}).
 */
export async function lockPage(id: string): Promise<{ ok: true } | EditRefusal> {
  const page = await PageStore.findById(id);
  if (!page) return { code: 404, error: "page not found" };
  if (page.locked) return { ok: true };
  const blocked = editBlocker(page);
  if (blocked) return blocked;
  const dir = pageDir(id);
  // Worked on already — run (stages), burnt (a result), or drawn on by hand (blocks, or anything else a person did):
  // what is there is what is kept, as it is
  const worked = (await PageStore.listStages(id)).length > 0 || existsSync(join(dir, "result.png")) || page.handEdited
    || ((await PageStore.readJob(id))?.blocks.length ?? 0) > 0;
  if (worked) {
    await PageStore.update(id, { locked: true });
    return { ok: true };
  }
  const original = join(dir, "original.png");
  if (!existsSync(original)) return { code: 409, error: "this page has no original to keep" };

  try {
    // The size from the image itself: a page that failed before it was detected may never have had one stored
    const { width = 0, height = 0 } = await sharp(original).metadata();
    await clearOutputs(dir);
    await Bun.write(join(dir, "mask.png"), await maskToPng(new Uint8Array(width * height), width, height));
    PageStore.writeJob(id, { source: page.source, width, height, blocks: [] });
    // With no text found, the overlay tints nothing and cleaning copies its input; the result, last, letters nothing
    for (const file of ["overlay.png", "clean-text.png"]) await copyFile(original, join(dir, file));
    await PageStore.clearStages(id);
    for (const stage of FOUND_NOTHING) await PageStore.setStage(id, stage, "fresh");
    await copyFile(original, join(dir, "result.png"));
    // A new result: a page published before it was reset and locked has something new to publish
    await PageStore.noteResultChanged(id);
  } catch (err) {
    // Back to what it was — nobody had worked on it — so a half-made page neither passes for a finished one nor keeps
    // a lock that a second try would take for done. A failure of this cleanup leaves the first error to be told
    await clearOutputs(dir).catch(() => {});
    await PageStore.clearStages(id).catch(() => {});
    throw err;
  }
  // The lock last, once the page is whole
  await PageStore.update(id, { locked: true, status: "done", errorMessage: null });
  return { ok: true };
}

/**
 * Takes the lock off, and nothing else: the page keeps the state it is in, and runs and edits treat it as any page
 * again — one locked before it was worked on is then a finished page with nothing found, which "Run again" or
 * discarding its work turns back into one to translate.
 */
export async function unlockPage(id: string): Promise<{ ok: true } | EditRefusal> {
  const page = await PageStore.findById(id);
  if (!page) return { code: 404, error: "page not found" };
  if (!page.locked) return { ok: true };
  // A finalized page too, when its original was kept: unlocked, "Redo" is its way back to work
  const blocked = editBlocker(page, { allowLocked: true, redo: true });
  if (blocked) return blocked;
  await PageStore.update(id, { locked: false });
  // A style its blocks are in may have changed while it was locked, leaving them waiting for a burn that a locked page
  // doesn't mark due: unlocked, its render is out of date, so the next run letters it anew
  if ((await PageStore.readJob(id))?.blocks.some((block) => block.needs_render)) await PageStore.markStale(id, ["render"]);
  return { ok: true };
}

/**
 * Discards the work done on a page: it becomes what an import leaves — its original and nothing made from it, no
 * blocks, no stages, no lock — so the next run translates it from the start. What readers see doesn't change: a
 * published page keeps its published image until the next publish. Meant to end a lock as much as any work, so a locked
 * page may be reset; refused for a page that can't be worked on now otherwise (see {@link editBlocker}), a finalized one
 * included: its work is gone already, and "Redo" is its way back.
 */
export async function resetPage(id: string): Promise<{ ok: true } | EditRefusal> {
  const page = await PageStore.findById(id);
  if (!page) return { code: 404, error: "page not found" };
  const blocked = editBlocker(page, { allowLocked: true });
  if (blocked) return blocked;
  if (!existsSync(join(pageDir(id), "original.png"))) return { code: 409, error: "this page has no original to go back to" };
  // Outputs first: stopped part-way, the page still says it was worked on (or locked), and resetting again finishes it
  await clearOutputs(pageDir(id));
  await PageStore.clearStages(id);
  PageStore.writeJob(id, { source: page.source, width: page.width, height: page.height, blocks: [] });
  await PageStore.update(id, { locked: false, handEdited: false, status: "done", errorMessage: null });
  return { ok: true };
}
