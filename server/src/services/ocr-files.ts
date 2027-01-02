/**
 * The OCR readers' files on this machine: whether each reader's are here, how much room they take, and removing those
 * of a reader nobody uses, for Settings → Models.
 *
 * A reader's files live in a folder of its own under the data folder's `models` (its `folder` in `OCR_ENGINES`), apart
 * from the chosen reader's when an expert's `OCR_MODELS_DIR` puts them elsewhere. Only that known folder is ever
 * removed, never a path anybody sent; its `.models.json` (what was verified) goes with it, so choosing the reader again
 * downloads and checks its files again, as a first choice would.
 */
import { readdirSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { env } from "@/env";
import { childLogger } from "@/lib/logger";
import { runtime } from "@/runtime-config";
import { inTurn, partChanging } from "@/services/model-parts";
import { modelState, readRecord } from "@/services/model-record";
import { ocrEngineHandling, releaseOcrEngine } from "@/services/ocr-engine";
import { OCR_ENGINES, type OcrEngineName } from "@/shared/model-pins";

const log = childLogger("models");

/** Whether a name is one of the readers there are. */
export const isOcrEngine = (name: string): name is OcrEngineName => Object.hasOwn(OCR_ENGINES, name);

/** The folder a reader's own files would go in, whether or not it is chosen: the one removing them may touch. */
export const ownOcrFolder = (engine: OcrEngineName): string => join(env.DATA_DIR, "models", OCR_ENGINES[engine].folder);

/** Where a reader's files are read from: the chosen one's may be an expert's own folder (OCR_MODELS_DIR). */
export const ocrFolder = (engine: OcrEngineName): string => (engine === runtime.OCR_ENGINE ? env.OCR_MODELS_DIR : ownOcrFolder(engine));

/** Whether a reader's files are here, as the record beside them says, or by their names for files put there by hand. */
export function ocrDownloaded(engine: OcrEngineName): boolean {
  const dir = ocrFolder(engine);
  const files = [...OCR_ENGINES[engine].files];
  const source = { label: "OCR", origin: OCR_ENGINES[engine].repo, revision: "", direct: false, dir, files };
  if (modelState(source, readRecord(dir)[source.origin]) !== "missing") return true;
  return files.every((file) => Bun.file(join(dir, basename(file))).size > 0);
}

/**
 * The bytes the files directly in a reader's folder take, whatever they are (a download left halfway counts: removing
 * the folder frees it too). 0 when there is no folder.
 */
export function ocrBytesOnDisk(engine: OcrEngineName): number {
  const dir = ocrFolder(engine);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  return entries.reduce((sum, name) => {
    const stat = statSync(join(dir, name), { throwIfNoEntry: false });
    return sum + (stat?.isFile() ? stat.size : 0);
  }, 0);
}

/** Why a reader's files can't be removed, whatever is going on with the OCR part; null when nothing in its state forbids it. */
function heldBack(engine: OcrEngineName): string | null {
  const name = OCR_ENGINES[engine].name;
  const chosen = runtime.OCR_ENGINE;
  if (engine === chosen) return `${name} is the reader chosen in Settings: choose another one first.`;
  if (engine === ocrEngineHandling()) return `${name} still reads until ${OCR_ENGINES[chosen].name} can take over.`;
  // An expert's OCR_MODELS_DIR may put the chosen reader's files in this reader's folder, or in one inside it, which
  // removing this folder would take with it. Compared by path components, not as strings (hayai2 isn't inside hayai)
  const inside = relative(resolve(ownOcrFolder(engine)), resolve(env.OCR_MODELS_DIR));
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) return `The chosen reader's files are in ${name}'s folder (OCR_MODELS_DIR).`;
  return null;
}

/**
 * Why a reader's files can't be removed now, or null when they can: it is the reader chosen, it still reads while the one
 * chosen arrives, or a reader is being downloaded or made ready.
 */
export function ocrRemovalBlocker(engine: OcrEngineName): string | null {
  const held = heldBack(engine);
  if (held) return held;
  if (partChanging("ocr")) return "A reader is being downloaded or made ready: try again once that is done.";
  return null;
}

/**
 * Removes a reader's files: lets its model go from memory (never while it reads), then removes its own folder. Runs in
 * the OCR part's turn, so no change of reader starts while it does, and checks again there. Resolves to why it didn't,
 * or null once the folder is gone (or was never there).
 */
export async function removeOcrFiles(engine: OcrEngineName): Promise<string | null> {
  const blocker = ocrRemovalBlocker(engine);
  if (blocker) return blocker;
  return inTurn("ocr", async () => {
    const held = heldBack(engine);
    if (held) return held;
    if ((await releaseOcrEngine(engine)) === "busy") return `${OCR_ENGINES[engine].name} is reading a crop now: try again in a moment.`;
    // Asked again after that wait, with nothing in between from here to the removal: a reader chosen in Settings while
    // the model was let go is saved at once, before its own turn in this queue, and must keep its files
    const chosenMeanwhile = heldBack(engine);
    if (chosenMeanwhile) return chosenMeanwhile;
    const dir = ownOcrFolder(engine);
    const bytes = ocrBytesOnDisk(engine);
    rmSync(dir, { recursive: true, force: true });
    log.info({ engine, dir, bytes }, `${OCR_ENGINES[engine].name}'s files removed`);
    return null;
  });
}
