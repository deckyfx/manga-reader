import { childLogger } from "@/lib/logger";
import { describeUsage, startProbe, usageFields } from "@/lib/resource-probe";

const log = childLogger("page-queue");

/** Tail of the page work queue; always settles successfully so a failed task never breaks the chain. */
let pageQueue: Promise<void> = Promise.resolve();

/** What the queue is running, while it runs it. Only labelled work says what it is; the rest reads as busy. */
let running: string | null = null;
/** Studio work running beside the queue (`runBeside`), by label. */
const beside = new Set<string>();

/** What the server is working on at this moment, or null when it is idle. */
export function currentWork(): string | null {
  const all = [running, ...beside].filter((label): label is string => label !== null);
  return all.length > 0 ? all.join(" · ") : null;
}

/**
 * Studio work on one page (a burn, a stage on chosen blocks, placing text, a re-clean) runs beside the page queue, not
 * in it: a whole page's run holds the queue for its every stage, translation included — which, with a remote language
 * model, is mostly waiting on the network — and work on another page had to wait all that time for nothing. What
 * keeps it safe is elsewhere: the caller holds the page's own lock (so it still waits for that page's run), and the
 * heavy models take their turns one call at a time (`modelTurn`), whoever asks. Measured and logged like queue work.
 */
export async function runBeside<T>(task: () => Promise<T>, label: string): Promise<T> {
  const probe = startProbe();
  // Two with the same label (the same page, which its lock doesn't allow) would share one entry: made unique
  const entry = beside.has(label) ? `${label} (${crypto.randomUUID().slice(0, 4)})` : label;
  beside.add(entry);
  try {
    return await task();
  } finally {
    beside.delete(entry);
    const usage = probe.stop();
    log.info({ work: label, beside: true, ...usageFields(usage) }, `${label} · ${describeUsage(usage)}`);
  }
}

/** Tail of the heavy models' turns: see `modelTurn`. */
let modelQueue: Promise<void> = Promise.resolve();

/**
 * One call at a time to the heavy models (the text detector, the bubble detector, LaMa), whoever asks: a page's run
 * and a Studio action on another page no longer wait for each other as a whole, but two of these calls at once would
 * hold two working memories (LaMa alone has taken gigabytes on a heavy page). Their holders take it on every use
 * (`holdModel`'s `oneAtATime`). A call must not ask for another heavy model inside its turn.
 */
export function modelTurn<T>(task: () => Promise<T>): Promise<T> {
  const result = modelQueue.then(task);
  modelQueue = result.then(() => {}, () => {});
  return result;
}

/**
 * Page work (full runs and Studio re-runs) runs one task at a time: every stage is CPU-bound and shares the
 * same models. The task starts after the previous one settles; if it fails, the error is logged here (callers
 * that need the outcome use `runExclusiveResult`).
 */
export function runExclusive(task: () => Promise<void>, label?: string): Promise<void> {
  pageQueue = pageQueue
    .then(async () => {
      // Measured here, where the task actually starts: the time a task spent waiting its turn is not work it did
      const probe = label === undefined ? null : startProbe();
      running = label ?? "page work";
      try {
        await task();
      } finally {
        running = null;
        if (probe && label !== undefined) {
          const usage = probe.stop();
          log.info({ work: label, ...usageFields(usage) }, `${label} · ${describeUsage(usage)}`);
        }
      }
    })
    .catch((err: unknown) => log.error({ err }, "Page queue task failed"));
  return pageQueue;
}

/** Why a task given up on was given up on: the signal's reason, or a plain "aborted". */
const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new Error("aborted");

/**
 * Like `runExclusive`, but resolves with the task's result, or rejects with its error (including a synchronous throw).
 *
 * `signal` gives up waiting: aborted before the task's turn, the promise rejects at once with the signal's reason and
 * the task never starts (its turn passes straight on). Aborted once the task has started, it changes nothing here: the
 * task has the signal too, and ends itself.
 */
export function runExclusiveResult<T>(task: () => Promise<T>, label?: string, signal?: AbortSignal): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  let started = false;
  // Settled after the queue's own bookkeeping, not inside the task: resolving from in there let the caller carry
  // on while this task still counted as the work in progress, so a watcher saw work that had already finished
  const finished = runExclusive(async () => {
    if (signal?.aborted) {
      outcome = { ok: false, error: abortReason(signal) };
      return;
    }
    started = true;
    try {
      outcome = { ok: true, value: await task() };
    } catch (error) {
      outcome = { ok: false, error };
    }
  }, label);
  const result = finished.then(() => (outcome.ok ? outcome.value : Promise.reject(outcome.error)));
  if (!signal) return result;
  return new Promise<T>((resolve, reject) => {
    const giveUp = (): void => {
      if (!started) reject(abortReason(signal));
    };
    if (signal.aborted) giveUp();
    else signal.addEventListener("abort", giveUp, { once: true });
    result.then(resolve, reject).finally(() => signal.removeEventListener("abort", giveUp));
  });
}

/** Tail of each page's lock chain; removed once the page has no pending work. */
const pageLocks = new Map<string, Promise<void>>();

/** Pages edited by whoever holds their lock now. An edit isn't over when it is noted: images may still be written. */
const editedByHolder = new Set<string>();

/** Remembers, until the page's lock is let go, that its holder edited the page. Nothing to remember without a lock. */
export function noteEditUnderLock(pageId: string): void {
  if (pageLocks.has(pageId)) editedByHolder.add(pageId);
}

/** The pages whose lock is held by an edit that has been noted and isn't over. */
export function pagesBeingEdited(): string[] {
  return [...editedByHolder];
}

/**
 * Runs `task` after every earlier task for the same page settles, so multi-step page mutations (edit, re-run,
 * publish, rollback) never interleave. Tasks for different pages don't wait on each other.
 */
export function withPageLock<T>(pageId: string, task: () => Promise<T>): Promise<T> {
  const previous = pageLocks.get(pageId) ?? Promise.resolve();
  const result = previous.then(() => task());
  // Before the next task for this page starts, which waits on `settled`
  const letGo = (): void => void editedByHolder.delete(pageId);
  const settled = result.then(letGo, letGo);
  pageLocks.set(pageId, settled);
  void settled.then(() => {
    if (pageLocks.get(pageId) === settled) pageLocks.delete(pageId);
  });
  return result;
}

/**
 * Whether anything is still queued against this key. Exported for the tests: the chain is removed once a page has
 * no pending work, and that removal is the only thing standing between a long-lived server and a map with an entry
 * for every page it has ever touched — which nothing else can observe.
 */
export function hasPendingLock(key: string): boolean {
  return pageLocks.has(key);
}

/**
 * `withPageLock` for a workspace: appends to one workspace run one after another, so a retried upload batch sees the
 * pages the first attempt stored. Page ids never contain a colon, so the keys can't collide.
 */
export function withWorkspaceLock<T>(workspaceId: number, task: () => Promise<T>): Promise<T> {
  return withPageLock(`workspace:${workspaceId}`, task);
}

/**
 * `withPageLock` for a chapter, for steps that read then write a chapter's Studio workspace. Page ids never contain
 * a colon, so the keys can't collide.
 */
export function withChapterLock<T>(chapterId: number, task: () => Promise<T>): Promise<T> {
  return withPageLock(`chapter:${chapterId}`, task);
}
