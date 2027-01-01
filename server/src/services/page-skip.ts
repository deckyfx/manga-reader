/**
 * Skipping a page: leaving it as it is from now on, without a run deciding so — a credit page, a cover, or a page
 * finished by hand that no run should touch again.
 *
 * A page nobody has worked on yet is made exactly what a run that found nothing on it leaves: no blocks, an empty text
 * mask, the detection overlay, cleaned page and result each the original, and every stage such a run records fresh. So
 * nothing else needs to know about skipping: publishing, filing and reading use its result as any page's, and the
 * Studio's editor opens it as a finished page with nothing found. A page that has been worked on keeps its work as it
 * is. Either way the flag only says a person chose it: runs pass it by (even one naming a sound-effect level the page
 * wasn't cleaned at), the Studio shows it, and working on the page by hand takes it back. Unskipping takes only the flag
 * back; discarding the work ({@link resetPage}) is what returns a page to its untouched original.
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
 * Makes the page skipped: left as it is from now on. A page with work on it (stages, or a result) keeps that work; one
 * without is made a finished page with nothing found on it. Refused for a page that can't be worked on now (see
 * {@link editBlocker}).
 */
export async function skipPage(id: string): Promise<{ ok: true } | EditRefusal> {
  const page = await PageStore.findById(id);
  if (!page) return { code: 404, error: "page not found" };
  const blocked = editBlocker(page);
  if (blocked) return blocked;
  if (page.skipped) return { ok: true };
  const dir = pageDir(id);
  // Worked on already: what is there is what is kept, as it is
  if ((await PageStore.listStages(id)).length > 0 || existsSync(join(dir, "result.png"))) {
    await PageStore.update(id, { skipped: true });
    return { ok: true };
  }
  const original = join(dir, "original.png");
  if (!existsSync(original)) return { code: 409, error: "this page has no original to keep" };

  // The flag first: stopped part-way, the page is skipped with what a run would redo, rather than a page that looks
  // finished to every run with nothing saying it was only left alone
  await PageStore.update(id, { skipped: true, status: "done", errorMessage: null });
  // The size from the image itself: a page that failed before it was detected may never have had one stored
  const { width = 0, height = 0 } = await sharp(original).metadata();
  await clearOutputs(dir);
  await Bun.write(join(dir, "mask.png"), await maskToPng(new Uint8Array(width * height), width, height));
  PageStore.writeJob(id, { source: page.source, width, height, blocks: [] });
  // With no text found, the overlay tints nothing, cleaning copies its input, and the burn letters nothing onto it
  for (const file of ["overlay.png", "clean-text.png", "result.png"]) await copyFile(original, join(dir, file));
  await PageStore.clearStages(id);
  for (const stage of FOUND_NOTHING) await PageStore.setStage(id, stage, "fresh");
  return { ok: true };
}

/**
 * Discards the work done on a page: it becomes what an import leaves — its original and nothing made from it, no
 * blocks, no stages — so the next run translates it from the start. A skip is taken back the same way. What readers see
 * doesn't change: a published page keeps its published image until the next publish. Refused for a page that can't be
 * worked on now (see {@link editBlocker}), a finalized one included: its work is gone already, and "Redo" is its way back.
 */
export async function resetPage(id: string): Promise<{ ok: true } | EditRefusal> {
  const page = await PageStore.findById(id);
  if (!page) return { code: 404, error: "page not found" };
  const blocked = editBlocker(page);
  if (blocked) return blocked;
  if (!existsSync(join(pageDir(id), "original.png"))) return { code: 409, error: "this page has no original to go back to" };
  // Outputs first: stopped part-way, the page still says it was worked on (or skipped), and resetting again finishes it
  await clearOutputs(pageDir(id));
  await PageStore.clearStages(id);
  PageStore.writeJob(id, { source: page.source, width: page.width, height: page.height, blocks: [] });
  await PageStore.update(id, { skipped: false, handEdited: false, status: "done", errorMessage: null });
  return { ok: true };
}

/**
 * Takes a skip back, and nothing else: the page keeps the state it is in, and runs treat it as any page again — one
 * skipped before it was worked on is then a finished page with nothing found, which "Run again" or discarding its work
 * turns back into one to translate.
 */
export async function unskipPage(id: string): Promise<{ ok: true } | EditRefusal> {
  const page = await PageStore.findById(id);
  if (!page) return { code: 404, error: "page not found" };
  if (!page.skipped) return { ok: true };
  const blocked = editBlocker(page);
  if (blocked) return blocked;
  await PageStore.update(id, { skipped: false });
  return { ok: true };
}
