/**
 * The models the server can switch on and off while it runs, and what doing so takes: the boot and Settings both go
 * through here, so a model switched on in Settings is downloaded, checked and made ready exactly as a start-up does it.
 *
 * Switching one on downloads what is missing (the pinned, hash-checked installer) and makes it ready to load on first
 * use; switching one off lets its model go — never while a use runs (lib/lazy-model.ts) — and says it isn't there, so
 * routes stop sending it work. The OCR reader is one part whose model depends on a second setting, the engine: a new
 * engine is downloaded while the old one goes on reading, and takes over once its files are in.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { bootState, type ModelPart } from "@/boot-state";
import { env } from "@/env";
import { childLogger } from "@/lib/logger";
import { settingText, type RuntimeSettingName } from "@/runtime-config";
import { downloadFile } from "@/services/model-downloader";
import { installModel } from "@/services/model-installer";
import { markAbsent, releaseModelWhenIdle } from "@/services/model-memory";
import { configuredModels, type ModelSource } from "@/services/model-record";

const log = childLogger("models");

/** The setting that switches each part on. */
export const PART_SWITCHES: Record<ModelPart, RuntimeSettingName> = {
  ocr: "OCR_MODEL_ENABLED",
  translate: "TRANSLATE_MODEL_ENABLED",
  text_seg: "TEXT_SEG_MODEL_ENABLED",
  inpaint: "INPAINT_MODEL_ENABLED",
  bubble: "BUBBLE_MODEL_ENABLED",
  dictionary: "DICT_MODEL_ENABLED",
};

/** Whether a part is switched on in Settings. */
export const partEnabled = (part: ModelPart): boolean => settingText(PART_SWITCHES[part]) === "true";

/** A part's model, as the installer knows it; the dictionary is two downloads of its own, not a model repo. */
const sourceOf = (part: ModelPart): ModelSource | undefined =>
  configuredModels().find((model) => model.area === part || model.area.startsWith(`${part} `))?.source;

/** What a part is doing about its files, for Settings. */
export interface PartActivity {
  /** `downloading` while files arrive, `readying` while they are checked; null when it is doing neither. */
  busy: "downloading" | "readying" | null;
  /** 0–100 while it downloads. */
  progress: number | null;
  /** Why the last attempt to have it ready failed. */
  error: string | null;
}

const activity = new Map<ModelPart, PartActivity>();
/** One change at a time per part: a second waits for the first, so switching on and off quickly ends as the last asked. */
const queue = new Map<ModelPart, Promise<void>>();

/** The download progress of a part's files, averaged, or null when none is downloading. */
function progressOf(part: ModelPart): number | null {
  const label = part === "dictionary" ? null : sourceOf(part)?.label;
  const labels = label ? [`${label}/`] : ["Dict/", "Kuromoji/"];
  const going = [...bootState.downloadProgress].filter(([name]) => labels.some((prefix) => name.startsWith(prefix)));
  if (going.length === 0) return null;
  return Math.round(going.reduce((sum, [, pct]) => sum + Math.max(0, pct), 0) / going.length);
}

export function partActivity(part: ModelPart): PartActivity {
  const now = activity.get(part) ?? { busy: null, progress: null, error: null };
  return { ...now, progress: now.busy === "downloading" ? (progressOf(part) ?? 0) : null };
}

/** Says why a part couldn't be made ready, where Settings shows it: for the boot, which readies parts itself. */
export function notePartError(part: ModelPart, err: unknown): void {
  activity.set(part, { busy: null, progress: null, error: err instanceof Error ? err.message : String(err) });
}

/** Forgets why a part couldn't be made ready, once something else has made it ready: nothing is left to say. */
export function clearPartError(part: ModelPart): void {
  if (!activity.get(part)?.busy) activity.delete(part);
}

/** Downloads what a part needs and isn't there. Files already here and whole are recognised, not fetched again. */
export async function installPart(part: ModelPart): Promise<void> {
  if (part === "dictionary") {
    const zip = join(env.DICT_DIR, "jitendex-yomitan.zip");
    if (!existsSync(zip)) {
      // Which release it is, so Settings can tell whether a newer one is out: read from the redirect that names it,
      // since the address the download ends at (a storage host) doesn't
      const { recordBuild, resolveJitendexDownload } = await import("@/services/jitendex-update");
      const { url, tag } = await resolveJitendexDownload(env.JITENDEX_ZIP_URL);
      // Only what this call downloaded: an update may have put a newer one in meanwhile, and its record is its own
      if (await downloadFile(url, zip, "Dict/jitendex-yomitan.zip")) await recordBuild(tag);
    }
    const { KUROMOJI_DICT_FILES } = await import("@/services/analyze-service");
    for (const file of KUROMOJI_DICT_FILES) {
      await downloadFile(`${env.KUROMOJI_DICT_URL}/${file}`, join(env.KUROMOJI_DICT_DIR, file), `Kuromoji/${file}`);
    }
    return;
  }
  const source = sourceOf(part);
  if (source) await installModel(source);
}

/** Makes a part ready to load on first use: its files checked and its holder made. Throws when they aren't there. */
export async function readyPart(part: ModelPart): Promise<void> {
  switch (part) {
    case "ocr":
      return (await import("@/services/ocr-engine")).loadOcrEngine();
    case "translate":
      return (await import("@/services/translate-service")).loadTranslateModel();
    case "text_seg":
      return (await import("@/services/text-seg-service")).loadTextSegModel();
    case "inpaint":
      return (await import("@/services/inpaint-service")).loadInpaintModel();
    case "bubble":
      return (await import("@/services/bubble-service")).loadBubbleModel();
    case "dictionary":
      return (await import("@/services/dictionary-memory")).loadDictionary();
  }
}

/** Says whether the page pipeline's optional parts are switched on, for /health and the pipeline. */
export function noteSwitches(): void {
  bootState.inpaintEnabled = partEnabled("inpaint");
  bootState.bubbleEnabled = partEnabled("bubble");
  bootState.textSegEnabled = partEnabled("text_seg");
}

/** The parts whose failure at a start leaves the server "starting" (index.ts): the rest only warn. */
const REQUIRED: readonly ModelPart[] = ["ocr", "translate", "text_seg"];
const PRESENT: Record<ModelPart, () => boolean> = {
  ocr: () => bootState.ocrReady,
  translate: () => bootState.translateReady,
  text_seg: () => bootState.textSegReady,
  inpaint: () => bootState.inpaintReady,
  bubble: () => bootState.bubbleReady,
  dictionary: () => bootState.dictionaryReady,
};

/**
 * A start that couldn't ready a required part leaves the server "starting" for /health; one made ready in Settings
 * since (or switched off, so no longer required) lets it be ready, once every required part switched on is there.
 * Never the other way: a part switched off doesn't make a ready server unready.
 */
function settleReadiness(): void {
  if (bootState.isReady || !bootState.booted) return;
  if (REQUIRED.filter(partEnabled).every((part) => PRESENT[part]())) bootState.isReady = true;
}

/** How many changes of each part are queued or running. */
const pending = new Map<ModelPart, number>();

/** Whether a part is being changed now, or has a change waiting: its files downloading, being checked or let go. */
export const partChanging = (part: ModelPart): boolean => (pending.get(part) ?? 0) > 0;

/** Runs a change of one part after the one before it. */
export function inTurn<T>(part: ModelPart, change: () => Promise<T>): Promise<T> {
  pending.set(part, (pending.get(part) ?? 0) + 1);
  const run = async (): Promise<T> => {
    try {
      return await change();
    } finally {
      pending.set(part, (pending.get(part) ?? 1) - 1);
    }
  };
  const next = (queue.get(part) ?? Promise.resolve()).then(run, run);
  queue.set(part, next.then(() => {}, () => {}));
  return next;
}

/**
 * Brings a part in line with its settings, in the background of whoever asked: switched on, its files are downloaded
 * if they must be and it is made ready; switched off, it is let go. What goes wrong is in the log and in Settings.
 * Resolves once it is done, for the tests.
 */
export function followSwitch(part: ModelPart): Promise<void> {
  noteSwitches();
  return inTurn(part, async () => {
    if (!partEnabled(part)) {
      activity.delete(part);
      // No new work first, then the model: never while something uses it, but as soon as that is done, whatever the
      // idle time (which may be "keep")
      markAbsent(part);
      await releaseModelWhenIdle(part);
      settleReadiness();
      log.info(`${part}: switched off`);
      return;
    }
    activity.set(part, { busy: "downloading", progress: 0, error: null });
    try {
      await installPart(part);
      // Switched off while it downloaded: the files stay, nothing is made ready
      if (!partEnabled(part)) return;
      activity.set(part, { busy: "readying", progress: null, error: null });
      await readyPart(part);
      activity.delete(part);
      settleReadiness();
      log.info(`${part}: switched on and ready`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      activity.set(part, { busy: null, progress: null, error: message });
      log.error({ err }, `${part}: couldn't be made ready`);
    }
  });
}
