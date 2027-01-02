/**
 * Full-page translation jobs, shared by the extension route (POST /api/translate-page) and the Studio
 * (POST /studio/api/pages): admission (limits, dedupe, cache) and the pipeline run with stage tracking.
 */
import sharp from "@/lib/sharp";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { childLogger } from "@/lib/logger";
import { describeUsage, startProbe, totalUsage, usageFields, type Usage } from "@/lib/resource-probe";
import { runExclusiveResult, withPageLock } from "@/queue/page-queue";
import { holdsHandEdits } from "@/services/hand-edits";
import { enginesFor, enginesNotReady } from "@/services/page-engines";
import { missingPipelineModels, normalisePage, PagePipeline, type PageStage, type ProgressUpdate } from "@/services/page-pipeline";
import { canResume, recordedSfxLevel, runDueStages, sfxLevelFor } from "@/services/page-stages";
import { pageDir, PageStore, type StageName } from "@/stores/page-store";
import { translationJobs, type PageJobEvent } from "@/stores/translation-job-store";
import { LOCKED } from "@/services/page-editable";
import type { SfxLevel } from "@/shared/sfx-level";

const log = childLogger("page-jobs");

/** Largest encoded image accepted, from an upload or a URL. */
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
/** Up to MAX_PENDING_PAGES decodes run at once, each ~4 bytes per pixel raw. 40 MP still fits a 5000×8000 scan. */
const MAX_INPUT_PIXELS = 40_000_000;
/** Requests being loaded, decoded or waiting in the page queue; each holds a decoded page in memory. */
const MAX_PENDING_PAGES = 8;
let pendingPages = 0;

/** Share of overall progress each stage covers. */
const STAGE_SPAN: Record<PageStage, [number, number]> = {
  detecting: [0, 0.15],
  ocr: [0.15, 0.45],
  translating: [0.45, 0.6],
  cleaning: [0.6, 0.85],
  typesetting: [0.85, 1],
};

/** Public URL of a page's result.png; `revision` busts browser caches after a Studio publish. */
export const resultUrl = (id: string, revision?: number): string =>
  `/api/translate-page/${id}/result${revision ? `?rev=${revision}` : ""}`;

/** An image that couldn't be obtained (bad upload, unreachable URL); its message is shown to the client. */
export class ImageLoadError extends Error {}

/** Decodes an upload sent as base64 or a data URL; throws ImageLoadError for oversized or malformed payloads. */
export function decodeBase64Image(image: string): Buffer {
  const base64 = image.slice(image.indexOf(",") + 1);
  if (base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) throw new ImageLoadError("image payload too large (max ~15 MB)");
  if (base64.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new ImageLoadError("image must be valid base64");
  return Buffer.from(base64, "base64");
}

export interface SubmitPageOptions {
  /** Where the page came from: "upload" or the image URL. */
  source: string;
  /** How sound effects are cleaned. Left out, the page keeps the level it has, and a new one gets the server's. */
  sfxLevel?: SfxLevel;
  /**
   * Start over from the original, whatever the page holds: its blocks are detected anew, and work done on them by hand
   * is lost. Without it, a page that was detected before carries on from the first stage that is out of date.
   */
  force: boolean;
}

/** What a run is started with: by then it is decided how the page's sound effects are cleaned. */
type RunOptions = SubmitPageOptions & { sfxLevel: SfxLevel };

export type SubmitPageResult =
  | { ok: true; job_id: string; cached: boolean }
  | { ok: false; code: 400 | 409 | 429 | 503; error: string };

/** Why a run nobody forced leaves a page alone: carrying on isn't possible, and starting over would undo somebody's work. */
export const STARTS_OVER_EDITED =
  "This page has to be detected from scratch, which would remove the edits made to it by hand — open it in the Studio and choose “Run again” to do that";

/** What a page's run stopped by somebody ends with, as its error: the page is as usable as after any failure. */
export const STOPPED = "Stopped";

/** A page's run from the moment it is queued: how to stop it, and whether its turn has come. */
interface RunHandle {
  stop: AbortController;
  /** Its last stage is done and it is being recorded as translated: too late to stop. */
  committed?: boolean;
  /** Its turn came and the pipeline is under way; before that, stopping it ends it at once. */
  started: boolean;
}

/** The runs queued or going, by page. */
const liveRuns = new Map<string, RunHandle>();

/**
 * Stops a page's run. One still waiting its turn ends now, as stopped, and never runs: it lets go of the page and its
 * place in the queue at once, whatever runs ahead of it. One under way is told through its
 * signal: a request to a remote engine (the language model, DeepL, Sugoi) is dropped at once — Ollama stops writing when
 * its client goes — while a model on this machine (detection, reading, LaMa) finishes the call it is in, and the run
 * stops before its next stage. Either way the page ends `error` with {@link STOPPED}, keeping what the stages before
 * finished. False when the page has no run queued or going.
 */
export function stopPageRun(id: string): boolean {
  const run = liveRuns.get(id);
  if (!run || run.stop.signal.aborted || run.committed) return false;
  log.info({ jobId: id, started: run.started }, "Page run stopped");
  run.stop.abort(new Error(STOPPED));
  // Said at once for a run still waiting: its turn may be minutes away, and when it comes it only lets go
  if (!run.started) void endStopped(id);
  return true;
}

/** Whether the page has a run queued or going. */
export const pageRunLive = (id: string): boolean => liveRuns.has(id);

/** Ends a run as stopped: the page's status says so, and so do its events. */
async function endStopped(id: string): Promise<void> {
  await PageStore.update(id, { status: "error", errorMessage: STOPPED }).catch(() => {});
  translationJobs.emit(id, { type: "error", stage: "error", message: STOPPED, error: STOPPED });
}

/** Ends a job that failed before the pipeline started: records the error and tells progress subscribers. */
async function failJob(id: string, err: unknown): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  log.error({ err, jobId: id }, "Page job failed");
  await PageStore.update(id, { status: "error", errorMessage: message }).catch(() => {});
  translationJobs.emit(id, { type: "error", stage: "error", message, error: message });
}

/** Removes a page's pipeline files before a fresh run; its publish history (`history/`) is kept. */
async function clearPipelineFiles(id: string, keepOriginal = false): Promise<void> {
  const dir = pageDir(id);
  await mkdir(dir, { recursive: true });
  const kept = new Set(["history", ...(keepOriginal ? ["original.png"] : [])]);
  for (const entry of await readdir(dir)) {
    if (!kept.has(entry)) await rm(join(dir, entry), { recursive: true, force: true });
  }
}

/**
 * Runs one page through the pipeline, recording stage state and streaming progress; failures end the job with an error
 * event. With `resume` the page keeps its blocks and only the stages that are out of date run; otherwise it is detected
 * anew, which replaces them. `stop` stopped, it ends {@link STOPPED} (see {@link stopPageRun}).
 */
async function runJob(id: string, page: Buffer, options: RunOptions, resume: boolean, stop: AbortSignal, onCommit: () => void = () => {}): Promise<void> {
  const started = Date.now();
  const emit = (event: PageJobEvent): void => translationJobs.emit(id, event);
  const onProgress = ({ stage, message, fraction, detail }: ProgressUpdate): void => {
    const [from, to] = STAGE_SPAN[stage];
    emit({ type: detail ? "progress" : "log", stage, message, progress: Math.round((from + (to - from) * fraction) * 1000) / 1000 });
  };
  const pipeline = new PagePipeline(pageDir(id), onProgress, PageStore.repository(id));
  const engines = enginesFor(stop);
  let current: StageName = "detect";
  // What each stage cost, kept so the run can report its own total at the end
  const costs: Usage[] = [];
  /** Runs a stage under the probe and says what it took; the stage's own work is unchanged. */
  const measure = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const probe = startProbe();
    try {
      return await run();
    } finally {
      const usage = probe.stop();
      costs.push(usage);
      log.info({ jobId: id, stage: name, ...usageFields(usage) }, `${name} · ${describeUsage(usage)}`);
    }
  };

  try {
    if (resume) {
      await PageStore.update(id, { status: "running", errorMessage: null });
    } else {
      await PageStore.update(id, { status: "running", sfxLevel: options.sfxLevel, handEdited: false, errorMessage: null });
      await PageStore.clearStages(id);
      // Stopped while its turn began (clearing the files, or the page's row): detection doesn't start. An upload's
      // original went with the files, and detection is what would have written it: it is put back, so the page can be
      // run again rather than sent again
      if (stop.aborted) {
        if (!existsSync(pipeline.path("original.png"))) {
          await mkdir(pageDir(id), { recursive: true });
          await Bun.write(pipeline.path("original.png"), page);
        }
        stop.throwIfAborted();
      }
      await measure("detect", () => pipeline.detect(page, options.source));
      await PageStore.setStage(id, "detect", "fresh");
    }
    await runDueStages(id, pipeline, engines, options.sfxLevel, (stage, work) => {
      // Stopped during a stage this machine can't interrupt: the next one doesn't start
      stop.throwIfAborted();
      current = stage;
      return measure(stage, work);
    });
    const result = Buffer.from(await Bun.file(pipeline.path("result.png")).arrayBuffer()).toString("base64");
    // Stopped during the last stage, which has no next one to stop before: the run ends stopped, not translated. What
    // the stage finished is kept, as any stage's is. Past this point it is done: a stop from now on is refused, so the
    // person asking isn't told "stopped" about a page that ends translated
    stop.throwIfAborted();
    onCommit();
    await PageStore.update(id, { status: "done", sfxLevel: options.sfxLevel });
    emit({ type: "done", stage: "done", message: "Translation complete", progress: 1, result, result_url: resultUrl(id), elapsed_ms: Date.now() - started });
    const total = totalUsage(costs);
    log.info({ jobId: id, stage: "total", ...usageFields(total) }, `Page translated · ${describeUsage(total)}`);
  } catch (err) {
    if (stop.aborted) {
      // Not the stage's failure: it stays as it was (a stage stopped halfway never recorded itself fresh), so it is due
      // again, and the stages before it keep what they finished
      log.info({ jobId: id, stage: current }, "Page translation stopped");
      await endStopped(id);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    log.error({ err, jobId: id, stage: current }, "Page translation failed");
    await PageStore.setStage(id, current, "error", message).catch(() => {});
    await PageStore.update(id, { status: "error", errorMessage: message }).catch(() => {});
    emit({ type: "error", stage: "error", message, error: message });
  }
}

/**
 * Queues the pipeline for a page whose job slot is already reserved: marks it queued, then runs under the page lock
 * and the global queue. Returns once it's queued; `done` resolves when the run has finished (used by batch runs).
 * Releases the pending-page slot when the run ends.
 *
 * Whether the page starts over is decided under the lock, on the page as the last edit left it. When it has to and
 * nobody forced it, work done by hand stops the run: losing it is for a person to agree to.
 */
async function startRun(
  id: string,
  image: Buffer,
  options: RunOptions,
  { keepOriginal = false } = {},
): Promise<{ done: Promise<void> }> {
  /**
   * The page's image, let go when the run is stopped before its turn: its slot is given back then, and a run still
   * holding the image until a long run ahead of it ends would let start-and-stop get round MAX_PENDING_PAGES.
   */
  let page: Buffer | null = image;
  // Stoppable from here on, before its first await: a stop can come while it waits for anything
  const run: RunHandle = { stop: new AbortController(), started: false };
  const stop = run.stop.signal;
  liveRuns.set(id, run);
  translationJobs.emit(id, { type: "log", stage: "queued", message: "Queued for translation", progress: 0 });
  // What it was, for a run refused below: a failure it had stays said
  const before = await PageStore.findById(id);
  // Stopped already, it was said so; marking it queued now would take that back
  if (stop.aborted) {
    liveRuns.delete(id);
    pendingPages--;
    return { done: Promise.resolve() };
  }
  // Mark the page queued first, so Studio mutations that start from now on are refused
  await PageStore.update(id, { status: "queued", errorMessage: null });
  // Page lock before the global queue (the same order as Studio runs): a Studio edit, run or publish already
  // holding the lock finishes before this run clears the page's files, stages and blocks
  /** Its lock's turn came: from then on a stop is the run's own business (the queue's wait, or runJob). */
  let entered = false;
  let released = false;
  /** Lets go of the run's pending slot and handle, once, whichever way it ends. */
  const release = (): void => {
    if (released) return;
    released = true;
    pendingPages--;
    // A run of the page started after this one was stopped has a handle of its own
    if (liveRuns.get(id) === run) liveRuns.delete(id);
  };
  const locked = withPageLock(id, async () => {
    entered = true;
    // Stopped while it waited for the page: it was said so then, and nothing is left to do
    if (stop.aborted) return;
    let resume = false;
    // Locked since it was looked at: left as it is, rather than cleared for a run it refuses
    const current = await PageStore.findById(id);
    if (current?.locked) {
      // Put back as it was only while it is still as this run left it (queued): a lock that finished meanwhile set its
      // own state, which an older failure mustn't overwrite
      if (current.status === "queued") {
        const was = before && before.status !== "queued" && before.status !== "running" ? before : null;
        await PageStore.update(id, { status: was?.status ?? "done", errorMessage: was?.errorMessage ?? null });
      }
      translationJobs.emit(id, { type: "error", stage: "error", message: LOCKED, error: LOCKED });
      return;
    }
    try {
      if (!options.force) {
        resume = await canResume(id, options.sfxLevel);
        const row = resume ? undefined : await PageStore.findById(id);
        if (row && (await holdsHandEdits(row))) throw new Error(STARTS_OVER_EDITED);
      }
    } catch (err) {
      if (!stop.aborted) await failJob(id, err);
      return;
    }
    // Stopped while it waits its turn, it stops waiting: the page's lock and its pending slot are let go, and `done`
    // settles, at once rather than when the work ahead of it ends. The stop was said by stopPageRun
    await runExclusiveResult(async () => {
      // Its turn came after a stop that the wait missed: nothing is done. Checked and marked with nothing in between,
      // so a stop is either before (said by stopPageRun) or after (said by runJob)
      if (stop.aborted) return;
      run.started = true;
      // Cleared only now, in its turn, so a run stopped before it leaves every file in place
      try {
        if (!resume) await clearPipelineFiles(id, keepOriginal);
      } catch (err) {
        await failJob(id, err);
        return;
      }
      if (!page) return;
      await runJob(id, page, options, resume, stop, () => { run.committed = true; });
    }, undefined, stop).catch((err: unknown) => {
      if (err !== stop.reason) throw err;
    });
  })
    // runJob reports pipeline errors itself; anything that escapes still has to end the job for its subscribers
    .catch((err: unknown) => failJob(id, err))
    .finally(release);
  // Stopped while a Studio action holds the page, it stops waiting for it: `done` settles and its slot is let go at
  // once. Its turn at the lock, when it comes, finds the stop and does nothing
  const done = new Promise<void>((resolve) => {
    const onStop = (): void => {
      if (entered) return;
      page = null;
      release();
      resolve();
    };
    stop.addEventListener("abort", onStop, { once: true });
    void locked.finally(() => {
      stop.removeEventListener("abort", onStop);
      resolve();
    });
  });
  return { done };
}

/**
 * Runs the pipeline for a page that already has its original stored (an imported chapter page, or "run again" in the
 * Studio): carrying on from the first stage that is out of date, or from the original with `force`. Unlike
 * {@link submitPageJob} it never looks a page up by image hash, so chapter pages keep their own job. `done` resolves when the run has finished.
 */
export async function runStoredPage(id: string, options: SubmitPageOptions): Promise<
  { ok: true; job_id: string; done: Promise<void> } | { ok: false; code: 400 | 404 | 409 | 429 | 503; error: string }
> {
  const notReady = enginesNotReady();
  if (notReady) return { ok: false, code: 503, error: notReady };
  const missing = missingPipelineModels();
  if (missing.length > 0) {
    return { ok: false, code: 503, error: `Page translation models missing (${missing.join(", ")}) — an admin switches on the text detector and the cleaner in Settings → Models, which downloads them` };
  }
  const row = await PageStore.findById(id);
  if (!row) return { ok: false, code: 404, error: "page not found" };
  const original = join(pageDir(id), "original.png");
  if (!existsSync(original)) return { ok: false, code: 400, error: "this page has no stored original to run again" };

  const sfxLevel = await sfxLevelFor(row, options.sfxLevel);
  const live = translationJobs.get(id);
  if (live && (live.status === "queued" || live.status === "running")) {
    return { ok: false, code: 409, error: "this page is already being translated" };
  }
  if (pendingPages >= MAX_PENDING_PAGES) return { ok: false, code: 429, error: "Too many pages waiting for translation — try again shortly" };
  pendingPages++;
  let queued = false;
  // Reserved before any await: a second rerun of this page now sees a live job and is refused, instead of both
  // reading the original and queueing the same work twice
  translationJobs.create(id, sfxLevel);
  try {
    // The stored status is what Studio edits check, so it has to say "queued" before the read as well: an edit
    // saved during the read would be rebuilt away by the run that follows
    await PageStore.update(id, { status: "queued", errorMessage: null });
    const page = Buffer.from(await Bun.file(original).arrayBuffer());
    // The stored original is this page's only copy (imported pages): it stays while the run rebuilds the rest
    const { done } = await startRun(id, page, { ...options, sfxLevel }, { keepOriginal: true });
    queued = true;
    return { ok: true, job_id: id, done };
  } catch (err) {
    // Never leave the reserved job "queued": it would make every later request for this page wait on it
    await failJob(id, err);
    throw err;
  } finally {
    if (!queued) pendingPages--;
  }
}

/**
 * Admits one page: checks models and capacity, loads and decodes the image, then replays a cached result
 * or queues a pipeline run. `load` runs only after capacity is reserved, so slow downloads count against it.
 * Progress is streamed on GET /api/translate-page/:id/events.
 */
export async function submitPageJob(load: () => Promise<Buffer>, options: SubmitPageOptions): Promise<SubmitPageResult> {
  const notReady = enginesNotReady();
  if (notReady) return { ok: false, code: 503, error: notReady };
  const missing = missingPipelineModels();
  if (missing.length > 0) {
    return { ok: false, code: 503, error: `Page translation models missing (${missing.join(", ")}) — an admin switches on the text detector and the cleaner in Settings → Models, which downloads them` };
  }

  // Reserve capacity before loading so queued jobs can't pile up decoded pages in memory
  if (pendingPages >= MAX_PENDING_PAGES) return { ok: false, code: 429, error: "Too many pages waiting for translation — try again shortly" };
  pendingPages++;
  let queued = false;
  try {
    let page: Buffer;
    try {
      const input = await load();
      // Loaders cap their own reads; this keeps any loader from handing sharp an oversized buffer
      if (input.byteLength > MAX_IMAGE_BYTES) throw new ImageLoadError("image too large (max 15 MB)");
      page = await normalisePage(sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })).png().toBuffer();
    } catch (err) {
      return { ok: false, code: 400, error: err instanceof ImageLoadError ? err.message : "image could not be decoded" };
    }

    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(page);
    const { page: row } = await PageStore.findOrCreate(hasher.digest("hex"), options.source);
    const id = row.id;
    const sfxLevel = await sfxLevelFor(row, options.sfxLevel);

    // Check and reserve with no await in between, so concurrent requests for one page share a single job
    const live = translationJobs.get(id);
    if (live && (live.status === "queued" || live.status === "running")) {
      // One job directory per page: a run with other options can only start after this one ends
      if (options.sfxLevel && live.sfxLevel !== options.sfxLevel) return { ok: false, code: 409, error: "This page is already being translated with different options — try again when it finishes" };
      return { ok: true, job_id: id, cached: false };
    }
    translationJobs.create(id, sfxLevel);

    try {
      // Same page already translated with the same options: replay the result as it was last burned. Studio edits made
      // since aren't in it, and aren't run here: burning them is a step somebody takes on purpose. Nor is a page cleaned
      // again because the server's level is another one by now: only a request that names a level gets that
      const resultPath = join(pageDir(id), "result.png");
      // A locked page is finished as it is: sent again, forced or not, it gives back what it has and is never run
      if (row.locked) {
        if (existsSync(resultPath)) {
          const result = Buffer.from(await Bun.file(resultPath).arrayBuffer()).toString("base64");
          translationJobs.emit(id, { type: "done", stage: "done", message: "This page is locked: its result as it is", progress: 1, result, result_url: resultUrl(id, row.revision), elapsed_ms: 0 });
          return { ok: true, job_id: id, cached: true };
        }
        translationJobs.emit(id, { type: "error", stage: "error", message: LOCKED, error: LOCKED });
        return { ok: false, code: 409, error: LOCKED };
      }
      if (!options.force && row.status === "done" && existsSync(resultPath) && (!options.sfxLevel || ((await recordedSfxLevel(row)) ?? "off") === options.sfxLevel)) {
        const result = Buffer.from(await Bun.file(resultPath).arrayBuffer()).toString("base64");
        translationJobs.emit(id, { type: "done", stage: "done", message: "Loaded previous translation", progress: 1, result, result_url: resultUrl(id, row.revision), elapsed_ms: 0 });
        return { ok: true, job_id: id, cached: true };
      }

      // A new upload has no original yet (detection writes it): stored now, so a run stopped before its turn can still
      // be run again rather than sent again. A page that has one keeps it as it is until its own turn
      const original = join(pageDir(id), "original.png");
      if (!existsSync(original)) {
        await mkdir(pageDir(id), { recursive: true });
        await Bun.write(original, page);
      }
      await startRun(id, page, { ...options, sfxLevel });
      queued = true;
      return { ok: true, job_id: id, cached: false };
    } catch (err) {
      // Never leave the reserved job "queued": it would make every later request for this page wait on it
      const message = err instanceof Error ? err.message : String(err);
      await PageStore.update(id, { status: "error", errorMessage: message }).catch(() => {});
      translationJobs.emit(id, { type: "error", stage: "error", message, error: message });
      throw err;
    }
  } finally {
    if (!queued) pendingPages--;
  }
}
