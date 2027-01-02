/**
 * Running the pipeline over a list of pages, one at a time (it is CPU-bound and already serialised by the global
 * queue). A run is known by a key — `chapter:12`, `workspace:3` — so each chapter or workspace has at most one, and
 * its progress is polled while it lasts. Progress lives in memory: a restart cancels a run, like every page job.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { childLogger } from "@/lib/logger";
import { runStoredPage, STOPPED, stopPageRun } from "@/services/page-jobs";
import { appliedSfxLevel } from "@/services/page-stages";
import { hasUnpublishedEdits } from "@/services/page-history";
import { publishPage } from "@/services/page-publish";
import { withPageLock } from "@/queue/page-queue";
import { pageDir, PageStore } from "@/stores/page-store";
import type { Page } from "@/db/schema";
import type { SfxLevel } from "@/shared/sfx-level";

const log = childLogger("page-batch");

export interface BatchRunState {
  running: boolean;
  total: number;
  done: number;
  failed: number;
  /** Page being translated right now, if any. */
  currentPageId: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** Why the run stopped early, or the last page error. */
  error: string | null;
  /** Somebody stopped it: the page it was on was stopped, and no page after it starts. */
  stopped: boolean;
}

const runs = new Map<string, BatchRunState>();

/**
 * Runs asked for while they were already going. A following run only ends when a look for new pages finds none — but
 * a page can land, and its start be refused, during that very look, after the look has already missed it. A refused
 * start leaves its key here, and the run doesn't end while one is waiting.
 */
const rescanRequested = new Set<string>();

/**
 * The pages each forced run has yet to finish starting over, by run. Whoever asked for the run agreed to lose what the
 * pages held then, not what is done to them while they wait their turn, so until it comes they can't be worked on. Kept
 * here rather than as a page status: a restart cancels the run, and the pages are then exactly what they were.
 */
const startingOver = new Map<string, Set<string>>();

/** Why a page a forced run is going to start over can't be worked on. */
export const STARTS_OVER_SOON = "this page is about to start over as part of a run";

/** Whether a forced run that is going now will start this page over (or is doing it). */
export function awaitsStartOver(pageId: string): boolean {
  for (const pages of startingOver.values()) if (pages.has(pageId)) return true;
  return false;
}

/**
 * Whether a page still needs the pipeline: never translated, failed, missing its result, a stage went stale, or a run
 * names a sound-effect level other than the one its effects were cleaned at.
 */
export async function needsRun(page: Page, sfxLevel?: SfxLevel): Promise<boolean> {
  // Finalized pages are finished on purpose; redoing one is a deliberate "Run again", never part of a batch. A locked
  // page is kept as it is on purpose too, whatever level a run names
  if (page.finalizedAt !== null || page.locked) return false;
  if (page.status !== "done") return true;
  if (!existsSync(join(pageDir(page.id), "result.png"))) return true;
  const stages = await PageStore.listStages(page.id);
  if (stages.length === 0) return true;
  if (sfxLevel && appliedSfxLevel(page, stages.some((stage) => stage.stage === "clean_sfx")) !== sfxLevel) return true;
  return stages.some((stage) => stage.status !== "fresh");
}

/**
 * Of these pages, the ones a run would process: they have an original, and (unless forced) need one — at `sfxLevel`,
 * when the run names one.
 */
export async function pagesNeedingRun(pages: readonly Page[], force: boolean, sfxLevel?: SfxLevel): Promise<Page[]> {
  const selected: Page[] = [];
  for (const page of pages) {
    if (!existsSync(join(pageDir(page.id), "original.png"))) continue;
    // Not even when forced: "run everything again" means the working pages, not the ones someone finished or locked
    if (page.finalizedAt !== null || page.locked) continue;
    if (force || (await needsRun(page, sfxLevel))) selected.push(page);
  }
  return selected;
}

export const batchRun = (key: string): BatchRunState | null => runs.get(key) ?? null;

/**
 * Stops a run: the page it is on is stopped (services/page-jobs.ts `stopPageRun`: at once when it waits or talks to a
 * remote engine, before its next stage otherwise), and no page after it starts. The run's state says it was stopped
 * once it has ended. Null when there is no run going under this key.
 */
export function stopBatchRun(key: string): BatchRunState | null {
  const state = runs.get(key);
  if (!state?.running) return null;
  if (!state.stopped) log.info({ key, pageId: state.currentPageId }, "Run stopped");
  state.stopped = true;
  state.error = STOPPED;
  if (state.currentPageId) stopPageRun(state.currentPageId);
  return state;
}

/**
 * Starts a run in the background. Returns its initial state, or null when one is already running under this key (the
 * caller answers 409). Pages run in the order `loadPages` returns; a failing page is counted and the run carries on.
 *
 * `publish` snapshots each translated page, which is what makes a chapter readable. A workspace's drafts are not
 * published by a run: they are published when they are filed, or explicitly.
 */
export async function startBatchRun(
  key: string,
  loadPages: () => Promise<Page[]>,
  options: {
    /** How sound effects are cleaned; left out, each page keeps its level and new ones get the server's. */
    sfxLevel?: SfxLevel;
    publish: boolean;
    /**
     * Run every page again from its original, losing what was done to it by hand. Without it a page carries on from its
     * first stage that is out of date, on the blocks it has.
     */
    force?: boolean;
    /**
     * Keep going while pages keep arriving: once the list is done, ask `loadPages` again and run whatever is new.
     * For a workspace being imported into, whose pages land one at a time while the run is already translating the
     * first ones — without it, every page uploaded after the run started would wait for a run of its own.
     */
    follow?: boolean;
    /**
     * For a run that doesn't follow: what to do when it ends if a start was refused while it went (an import asking for
     * its pages to be run, taking the refusal as "the run going will pick them up"). Without it that request is lost.
     */
    afterRefused?: () => void;
  },
): Promise<BatchRunState | null> {
  if (runs.get(key)?.running) {
    // Refused, but noted when it was an ordinary start (one that would follow, as an import's is): a following run
    // takes it as "look again", and one that doesn't follow hands it on when it ends (`afterRefused`). A refused run of
    // picked pages asks for those alone, so it is no reason to run the rest
    if (options.follow) rescanRequested.add(key);
    return null;
  }

  // Registered before the first await: a second request now sees a running state and is refused
  const state: BatchRunState = {
    running: true,
    total: 0,
    done: 0,
    failed: 0,
    currentPageId: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    stopped: false,
  };
  runs.set(key, state);

  // A forced run claims its pages as soon as it knows them, and notes every edit from before it asks for them: one that
  // was let in before the claim (while the list loaded, or already holding the page's lock) is still saved, and nobody
  // agreed to lose it, so that page is left as it is
  const claimed = new Set<string>();
  const editedSince = new Set<string>();
  const stopNoting = options.force ? PageStore.onHandEdit((pageId) => editedSince.add(pageId)) : () => {};
  if (options.force) startingOver.set(key, claimed);
  // Every page this run has tried, successful or not: a page that fails is not tried again by the same run, or a
  // following run would loop on it for as long as it keeps failing
  const attempted = new Set<string>();
  const load = async (): Promise<Page[]> => {
    const fresh = (await loadPages()).filter((page) => !attempted.has(page.id));
    if (options.force) for (const page of fresh) claimed.add(page.id);
    return fresh;
  };
  const release = (): void => {
    stopNoting();
    startingOver.delete(key);
  };

  let pages: Page[];
  try {
    pages = await load();
  } catch (err) {
    release();
    state.running = false;
    state.finishedAt = new Date().toISOString();
    state.error = err instanceof Error ? err.message : String(err);
    return state;
  }
  state.total = pages.length;

  /** One page through the pipeline, counted into the run's state. */
  const runPage = async (page: Page): Promise<void> => {
    state.currentPageId = page.id;
    try {
      // Stopped while the last page was ending: this one isn't started
      if (state.stopped) return;
      // Admission under the page's lock (the run itself queues behind it), so it can't land mid-publish
      const result = await withPageLock(page.id, async () => {
        // Read again under the lock: it may have been finalized or deleted while it waited its turn. Running a finalized
        // page is a deliberate "Redo job", never part of a batch
        const current = await PageStore.findById(page.id);
        if (!current) return { ok: false as const, error: "a page was deleted before its turn came" };
        if (current.finalizedAt !== null) return { ok: false as const, error: "a page was finalized before its turn came, so it was left as it is" };
        if (current.locked) return { ok: false as const, error: "a page was locked before its turn came, so it was left as it is" };
        // Asked under the lock too, so an edit that held it has been noted by now; later ones were refused
        if (editedSince.has(page.id)) return { ok: false as const, error: "a page was edited after this run was asked for, so it was left as it is" };
        return runStoredPage(page.id, { source: page.source, sfxLevel: options.sfxLevel, force: options.force ?? false });
      });
      if (!result.ok) {
        state.failed++;
        state.error = result.error;
        log.warn({ key, pageId: page.id, error: result.error }, "Run skipped a page");
        return;
      }
      // Stopped while this page was being admitted, before its run could be found to stop
      if (state.stopped) stopPageRun(page.id);
      await result.done;
      const after = await PageStore.findById(page.id);
      // The page the run was stopped on is not a failure of the run's
      if (state.stopped && after?.status === "error" && after.errorMessage === STOPPED) return;
      if (after?.status === "error") {
        state.failed++;
        state.error = after.errorMessage ?? "page failed";
      } else {
        // Readers are served published snapshots, so a translated page has to be published to become readable. A page
        // that turned out to need nothing has nothing new for them — decided under the lock, since somebody may have
        // published it between the run ending and this
        if (options.publish) {
          await withPageLock(page.id, async () => {
            const current = await PageStore.findById(page.id);
            if (current && hasUnpublishedEdits(current)) await publishPage(page.id);
          });
        }
        state.done++;
      }
    } catch (err) {
      state.failed++;
      state.error = err instanceof Error ? err.message : String(err);
      log.error({ err, key, pageId: page.id }, "Run failed on a page");
    } finally {
      claimed.delete(page.id);
    }
  };

  void (async () => {
    let batch = pages;
    // Carries on while there is work, or while a start was refused since the last look — see rescanRequested
    while (batch.length > 0 || (options.follow && rescanRequested.has(key))) {
      for (const page of batch) {
        if (state.stopped) break;
        attempted.add(page.id);
        await runPage(page);
      }
      if (!options.follow || state.stopped) break;
      // Taken before looking, so a request arriving during the look is still there afterwards and forces another
      rescanRequested.delete(key);
      try {
        batch = await load();
      } catch (err) {
        log.warn({ err, key }, "A following run couldn't look for new pages, and stopped");
        state.error = err instanceof Error ? err.message : String(err);
        break;
      }
      state.total += batch.length;
    }
  })().catch((err: unknown) => {
    state.error = err instanceof Error ? err.message : String(err);
    log.error({ err, key }, "Run stopped");
  }).finally(() => {
    // However it ended: a page nobody lets go of could never be worked on again
    release();
    state.currentPageId = null;
    state.running = false;
    state.finishedAt = new Date().toISOString();
    // A request left over from a run that didn't follow is handed on, or means nothing to the next run
    const refused = rescanRequested.delete(key);
    log.info({ key, done: state.done, failed: state.failed, stopped: state.stopped }, "Run finished");
    // Not after a stop: whoever stopped it wants the work to end, not start again
    if (refused && !options.follow && !state.stopped) options.afterRefused?.();
  });

  return state;
}
