/**
 * Stopping a page's run, and a workspace's: a page waiting its turn never runs, one talking to the language model has its
 * request dropped, and a stopped "Run all" starts no page after the one it was on. Each ends "Stopped", usable.
 *
 * The runs are real ones, through the page jobs and the pipeline; what needs a model on this machine (detecting,
 * reading) is stood in for, and the language model is a server in this process.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bootState } from "@/boot-state";
import { maskToPng } from "@/lib/mask";
import { inferenceHandlers, inferenceQueue } from "@/queue/inference-queue";
import { hasPendingLock, runExclusive, withPageLock } from "@/queue/page-queue";
import { pageEngines } from "@/services/page-engines";
import { pageRunLive, runStoredPage, stopPageRun, STOPPED, submitPageJob } from "@/services/page-jobs";
import { PagePipeline } from "@/services/page-pipeline";
import { inpaintModelPath } from "@/services/inpaint-service";
import { textSegModelPath } from "@/services/text-seg-service";
import { runtimeSettings } from "@/stores/settings-store";
import { pageDir, PageStore } from "@/stores/page-store";
import { translationJobs, type PageJobEvent } from "@/stores/translation-job-store";
import { call, png, signedIn } from "./harness";
import { readValue, writeValue } from "./settings-values";

const WIDTH = 200;
const HEIGHT = 300;

// ── The language model ───────────────────────────────────────────────────────

/** Requests the model was sent, and whether each connection was closed before it answered. */
let requests: { closed: boolean }[] = [];
const model = Bun.serve({
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response("no", { status: 404 });
    const seen = { closed: false };
    requests.push(seen);
    // A page it takes its time over: it answers nothing until the client goes
    return new Promise<Response>((resolve) => {
      request.signal.addEventListener("abort", () => {
        seen.closed = true;
        resolve(new Response("gone", { status: 499 }));
      });
    });
  },
});

const NAMES = ["LLM_URL", "LLM_MODELS_DIR", "LLAMA_DIR", "SUGOI_URL", "DEEPL_API_KEY"] as const;
const empty = mkdtempSync(join(tmpdir(), "page-stop-"));
const before = {
  env: NAMES.map((name) => [name, readValue(name)] as const),
  preferred: runtimeSettings.preferredTranslationEngine,
  sfx: runtimeSettings.sfxLevel,
  ready: { ocr: bootState.ocrReady, translate: bootState.translateReady },
};

let cookie = "";
const madeModels: string[] = [];

beforeAll(async () => {
  ({ cookie } = await signedIn("contributor"));
  // A run asks whether the models are there before it starts; nothing here loads them
  for (const path of [textSegModelPath(), inpaintModelPath()]) {
    if (existsSync(path)) continue;
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, "not a model");
    madeModels.push(path);
  }
  bootState.ocrReady = bootState.translateReady = true;
  runtimeSettings.sfxLevel = "off";
  for (const name of NAMES) writeValue(name, undefined);
  writeValue("LLM_URL", `http://127.0.0.1:${model.port}/v1/`);
  Bun.env.LLM_MODELS_DIR = join(empty, "models");
  Bun.env.LLAMA_DIR = join(empty, "llama");
  runtimeSettings.preferredTranslationEngine = "llm";
});

afterAll(async () => {
  bootState.ocrReady = before.ready.ocr;
  bootState.translateReady = before.ready.translate;
  runtimeSettings.sfxLevel = before.sfx;
  runtimeSettings.preferredTranslationEngine = before.preferred;
  for (const name of NAMES) writeValue(name, undefined);
  for (const [name, value] of before.env) if (value !== undefined) writeValue(name, value);
  for (const path of madeModels) await rm(path, { force: true });
  await model.stop(true);
  rmSync(empty, { recursive: true, force: true });
});

let detections = 0;
let reads = 0;

beforeEach(() => {
  requests = [];
  detections = reads = 0;
  spyOn(pageEngines, "ocr").mockImplementation(async () => `読${++reads}`);
  // As the real one: one text block, read and translated by the engines
  spyOn(PagePipeline.prototype, "detect").mockImplementation(async function (this: PagePipeline, image, source) {
    detections++;
    if (typeof image !== "string") await Bun.write(this.path("original.png"), image);
    await Bun.write(this.path("mask.png"), await maskToPng(new Uint8Array(WIDTH * HEIGHT), WIDTH, HEIGHT));
    const job = { source, width: WIDTH, height: HEIGHT, blocks: [{ id: 1, kind: "text" as const, x: 10, y: 10, w: 60, h: 60, include: true, source_text: null, translated_text: null }] };
    await this.writeJob(job);
    return { job, grouping: "test", maskCoverage: 0 };
  });
});

/** What a test holds up: let go after it, so one that fails midway leaves nothing waiting. */
const gates: (() => void)[] = [];
const runs: Promise<unknown>[] = [];
/**
 * Every page and workspace a test started a run of: stopped after it, whatever the test's own stop answered, since a
 * run of a page whose translation waits for a stop would otherwise hold the page queue for every later test.
 */
const startedPages = new Set<string>();
const startedWorkspaces = new Set<number>();

/** Whether the workspace's run is still going. */
const workspaceRunning = async (id: number): Promise<boolean> =>
  (await call<{ running: boolean }>("GET", `/studio/api/workspaces/${id}/run`, undefined, { cookie })).body.running;

afterEach(async () => {
  for (const id of startedPages) stopPageRun(id);
  for (const id of startedWorkspaces) await call("POST", `/studio/api/workspaces/${id}/run/stop`, undefined, { cookie });
  for (const open of gates.splice(0)) open();
  await Promise.allSettled(runs.splice(0));
  for (const id of startedWorkspaces) await until(async () => !(await workspaceRunning(id)), "a workspace's run to end").catch(() => {});
  startedPages.clear();
  startedWorkspaces.clear();
  mock.restore();
});

/** A workspace of plain white pages, never run. */
async function newWorkspace(count: number): Promise<{ id: number; pages: string[] }> {
  const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Stop ${crypto.randomUUID()}` }, { cookie });
  const form = new FormData();
  for (let i = 0; i < count; i++) form.append("files", new File([await png("#ffffff", WIDTH, HEIGHT)], `${i + 1}.png`, { type: "image/png" }));
  form.append("start_index", "0");
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
  return { id: workspace.body.id, pages: upload.body.pages.map((page) => page.id) };
}

/** Starts a page's run as "Run again" does, keeping hold of its end (in an object: an async function's promise would wait for it). */
async function startRun(pageId: string): Promise<{ done: Promise<void> }> {
  const started = await runStoredPage(pageId, { source: "test", force: true });
  if (!started.ok) throw new Error(started.error);
  startedPages.add(pageId);
  runs.push(started.done);
  return { done: started.done };
}

const stop = (pageId: string) => call<{ stopped?: boolean; error?: string }>("POST", `/studio/api/pages/${pageId}/stop`, undefined, { cookie });

/** The page's events as a subscriber gets them. */
function eventsOf(pageId: string): PageJobEvent[] {
  const events: PageJobEvent[] = [];
  translationJobs.subscribe(pageId, (event) => events.push(event));
  return events;
}

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (await condition()) return;
    await Bun.sleep(5);
  }
  throw new Error(`waited for ${what}`);
}

describe("stopping a page", () => {
  test("waiting its turn ends it at once, and it never runs: nothing of the page is touched", async () => {
    const { pages: [pageId] } = await newWorkspace(1);
    // Another page's work holds the queue
    const other = Promise.withResolvers<void>();
    gates.push(other.resolve);
    runs.push(runExclusive(() => other.promise));
    const { done } = await startRun(pageId!);
    const events = eventsOf(pageId!);
    expect((await PageStore.findById(pageId!))?.status).toBe("queued");
    const files = existsSync(join(pageDir(pageId!), "original.png"));

    expect((await stop(pageId!)).status).toBe(202);
    // Said before its turn comes, which may be minutes away
    await until(async () => (await PageStore.findById(pageId!))?.status === "error", "the page to say it was stopped");
    expect((await PageStore.findById(pageId!))?.errorMessage).toBe(STOPPED);
    expect(events.at(-1)).toMatchObject({ type: "error", error: STOPPED });

    other.resolve();
    await done;
    expect(detections).toBe(0);
    expect(reads).toBe(0);
    expect(await PageStore.findById(pageId!)).toMatchObject({ status: "error", errorMessage: STOPPED });
    expect(existsSync(join(pageDir(pageId!), "original.png"))).toBe(files);
    // Nothing left to stop; and it can be run again
    expect((await stop(pageId!)).status).toBe(409);
  });

  test("waiting its turn lets go of the page at once, not when the work ahead of it ends", async () => {
    const { pages: [pageId] } = await newWorkspace(1);
    const other = Promise.withResolvers<void>();
    gates.push(other.resolve);
    runs.push(runExclusive(() => other.promise));
    const { done } = await startRun(pageId!);
    await until(async () => (await PageStore.findById(pageId!))?.status === "queued", "the page to be queued");

    expect((await stop(pageId!)).status).toBe(202);
    // Its end, its lock and its handle, while the other page's work still holds the queue
    const ended = await Promise.race([done.then(() => true), Bun.sleep(1_000).then(() => false)]);
    expect(ended).toBe(true);
    expect(hasPendingLock(pageId!)).toBe(false);
    expect(pageRunLive(pageId!)).toBe(false);
    expect(await PageStore.findById(pageId!)).toMatchObject({ status: "error", errorMessage: STOPPED });

    // Its turn, when it comes, does nothing
    other.resolve();
    await runExclusive(async () => {});
    expect(detections).toBe(0);
    expect(await PageStore.findById(pageId!)).toMatchObject({ status: "error", errorMessage: STOPPED });
  });

  test("waiting for the page while a Studio action holds it lets go at once, not when the action ends", async () => {
    const { pages: [pageId] } = await newWorkspace(1);
    // A Studio edit or run holds the page
    const action = Promise.withResolvers<void>();
    gates.push(action.resolve);
    runs.push(withPageLock(pageId!, () => action.promise));
    const { done } = await startRun(pageId!);

    expect((await stop(pageId!)).status).toBe(202);
    const ended = await Promise.race([done.then(() => true), Bun.sleep(1_000).then(() => false)]);
    expect(ended).toBe(true);
    expect(pageRunLive(pageId!)).toBe(false);
    expect(await PageStore.findById(pageId!)).toMatchObject({ status: "error", errorMessage: STOPPED });

    // Its turn at the page, when the action ends, does nothing
    action.resolve();
    await withPageLock(pageId!, async () => {});
    expect(detections).toBe(0);
    expect(await PageStore.findById(pageId!)).toMatchObject({ status: "error", errorMessage: STOPPED });
  });

  test("as its turn begins, before it detects, never detects", async () => {
    const { pages: [pageId] } = await newWorkspace(1);
    const clear = PageStore.clearStages.bind(PageStore);
    spyOn(PageStore, "clearStages").mockImplementation(async (id) => {
      // The stop lands while the run readies the page, after its turn began
      if (id === pageId) stopPageRun(id);
      await clear(id);
    });
    const { done } = await startRun(pageId!);
    await done;
    expect(detections).toBe(0);
    expect(await PageStore.findById(pageId!)).toMatchObject({ status: "error", errorMessage: STOPPED });
  });

  test("during its last stage ends it stopped, not translated", async () => {
    const { pages: [pageId] } = await newWorkspace(1);
    spyOn(pageEngines, "translate").mockImplementation(async (texts) => ({ texts: texts.map((ja) => `EN ${ja}`), engine: "llm" }));
    spyOn(PagePipeline.prototype, "clean").mockImplementation(async function (this: PagePipeline, _job, kind) {
      if (kind === "text") await Bun.write(this.path("clean-text.png"), Bun.file(this.path("original.png")));
      return null;
    });
    spyOn(PagePipeline.prototype, "render").mockImplementation(async function (this: PagePipeline) {
      // Nothing in the burn listens for a stop: it finishes, and only then is the stop looked at
      stopPageRun(pageId!);
      await Bun.write(this.path("result.png"), Bun.file(this.path("original.png")));
      return { input: "clean-text.png", pageFontSize: 0, blocks: [], skipped: [] };
    });
    const { done } = await startRun(pageId!);
    const events = eventsOf(pageId!);
    await done;
    expect(await PageStore.findById(pageId!)).toMatchObject({ status: "error", errorMessage: STOPPED });
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "error", error: STOPPED });
  });

  test("once it is being recorded as translated is refused: the page ends translated, and nobody was told it stopped", async () => {
    const { pages: [pageId] } = await newWorkspace(1);
    spyOn(pageEngines, "translate").mockImplementation(async (texts) => ({ texts: texts.map((ja) => `EN ${ja}`), engine: "llm" }));
    spyOn(PagePipeline.prototype, "clean").mockImplementation(async function (this: PagePipeline, _job, kind) {
      if (kind === "text") await Bun.write(this.path("clean-text.png"), Bun.file(this.path("original.png")));
      return null;
    });
    spyOn(PagePipeline.prototype, "render").mockImplementation(async function (this: PagePipeline) {
      await Bun.write(this.path("result.png"), Bun.file(this.path("original.png")));
      return { input: "clean-text.png", pageFontSize: 0, blocks: [], skipped: [] };
    });
    const update = PageStore.update.bind(PageStore);
    let refused = null as boolean | null;
    spyOn(PageStore, "update").mockImplementation(async (id, fields) => {
      // The stop lands as the page is recorded done
      if (id === pageId && fields.status === "done") refused = !stopPageRun(id);
      return update(id, fields);
    });
    const { done } = await startRun(pageId!);
    const events = eventsOf(pageId!);
    await done;
    expect(refused).toBe(true);
    expect((await PageStore.findById(pageId!))?.status).toBe("done");
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  test("an upload stopped while it waits for its turn keeps its original, so it can be run again", async () => {
    // Another page's work holds the queue: the upload never reaches its turn
    const other = Promise.withResolvers<void>();
    gates.push(other.resolve);
    runs.push(runExclusive(() => other.promise));
    const sent = await submitPageJob(async () => Buffer.from(await png(`#${crypto.randomUUID().slice(0, 6)}`, WIDTH, HEIGHT)), { source: "upload", force: true });
    if (!sent.ok) throw new Error(sent.error);
    startedPages.add(sent.job_id);
    expect(stopPageRun(sent.job_id)).toBe(true);
    await until(async () => (await PageStore.findById(sent.job_id))?.errorMessage === STOPPED && !pageRunLive(sent.job_id), "the upload to be stopped");
    expect(existsSync(join(pageDir(sent.job_id), "original.png"))).toBe(true);
    other.resolve();
    await runExclusive(async () => {});
    expect(detections).toBe(0);
    const again = await runStoredPage(sent.job_id, { source: "test", force: true });
    expect(again.ok).toBe(true);
    if (again.ok) {
      runs.push(again.done);
      stopPageRun(sent.job_id);
    }
  });

  test("an upload stopped as its turn begins keeps its original, so it can be run again", async () => {
    const clear = PageStore.clearStages.bind(PageStore);
    let stoppedId = null as string | null;
    const clearing = spyOn(PageStore, "clearStages").mockImplementation(async (id) => {
      stoppedId = id;
      stopPageRun(id);
      await clear(id);
    });
    const sent = await submitPageJob(async () => Buffer.from(await png(`#${crypto.randomUUID().slice(0, 6)}`, WIDTH, HEIGHT)), { source: "upload", force: true });
    if (!sent.ok) throw new Error(sent.error);
    startedPages.add(sent.job_id);
    await until(async () => (await PageStore.findById(sent.job_id))?.errorMessage === STOPPED && !pageRunLive(sent.job_id), "the upload to be stopped");
    expect(stoppedId).toBe(sent.job_id);
    expect(detections).toBe(0);
    expect(existsSync(join(pageDir(sent.job_id), "original.png"))).toBe(true);
    clearing.mockRestore();
    const again = await runStoredPage(sent.job_id, { source: "test", force: true });
    expect(again.ok).toBe(true);
    if (again.ok) {
      startedPages.add(sent.job_id);
      runs.push(again.done);
      stopPageRun(sent.job_id);
    }
  });

  test("being translated drops the language model's request at once, and ends it stopped with what it had finished", async () => {
    const { pages: [pageId] } = await newWorkspace(1);
    const { done } = await startRun(pageId!);
    await until(() => requests.length === 1, "the page to reach the language model");

    expect((await stop(pageId!)).status).toBe(202);
    await done;
    await until(() => requests[0]!.closed, "the model to see its request dropped");
    expect(requests).toHaveLength(1);
    expect(await PageStore.findById(pageId!)).toMatchObject({ status: "error", errorMessage: STOPPED });
    const stages = new Map((await PageStore.listStages(pageId!)).map((row) => [row.stage, row.status]));
    // What finished is kept; what was stopped isn't a failure of its own, and is due again
    expect(stages.get("ocr")).toBe("fresh");
    expect(stages.get("translate")).not.toBe("fresh");
    expect(stages.get("translate")).not.toBe("error");
    expect(translationJobs.get(pageId!)).toMatchObject({ status: "error", error: STOPPED });
  });

  test("that isn't running is refused, and a page that isn't there is not found", async () => {
    const { pages: [pageId] } = await newWorkspace(1);
    expect((await stop(pageId!)).status).toBe(409);
    expect((await stop(crypto.randomUUID())).status).toBe(404);
  });
});

describe("stopping a workspace's run", () => {
  test("stops the page it is on and starts none after it", async () => {
    const workspace = await newWorkspace(3);
    // Each page is translated here, and waits for the stop; only a stop ends it
    const translating: string[] = [];
    spyOn(pageEngines, "translate").mockImplementation((texts, _context, signal) => {
      translating.push(texts[0] ?? "");
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason as Error)));
    });
    const statuses = (ids: string[]) => Promise.all(ids.map(async (id) => {
      const page = await PageStore.findById(id);
      return [page?.status, page?.errorMessage ?? null];
    }));
    const was = await statuses(workspace.pages);
    startedWorkspaces.add(workspace.id);
    for (const id of workspace.pages) startedPages.add(id);
    expect((await call("POST", `/studio/api/workspaces/${workspace.id}/run`, {}, { cookie })).status).toBe(202);
    await until(() => translating.length === 1, "the first page to be translated");

    const stopped = await call<{ stopped: boolean; running: boolean }>("POST", `/studio/api/workspaces/${workspace.id}/run/stop`, undefined, { cookie });
    expect(stopped.status).toBe(200);
    expect(stopped.body.stopped).toBe(true);
    let state: { running: boolean; stopped?: boolean; failed?: number; done?: number } = { running: true };
    await until(async () => {
      state = (await call<typeof state>("GET", `/studio/api/workspaces/${workspace.id}/run`, undefined, { cookie })).body;
      return !state.running;
    }, "the run to end");
    expect(state).toMatchObject({ running: false, stopped: true, failed: 0, done: 0 });
    expect(translating).toHaveLength(1);
    expect(detections).toBe(1);
    // The page it was on is stopped, and the pages after it are as they were: never queued, never run
    expect(await statuses(workspace.pages)).toEqual([["error", STOPPED], ...was.slice(1)]);
    // Nothing to stop now
    expect((await call("POST", `/studio/api/workspaces/${workspace.id}/run/stop`, undefined, { cookie })).status).toBe(409);
  });
});

describe("the shared model queue", () => {
  test("drops a job stopped while it waits, and tells one running through its signal", async () => {
    const usual = inferenceHandlers.ocr;
    const started: string[] = [];
    const first = Promise.withResolvers<void>();
    gates.push(first.resolve);
    let firstSignal: AbortSignal | null = null;
    inferenceHandlers.ocr = async (input, signal) => {
      const name = (input as { name: string }).name;
      started.push(name);
      if (name === "running") {
        firstSignal = signal;
        await first.promise;
      }
      return { text: name };
    };
    try {
      const runningStop = new AbortController();
      const waitingStop = new AbortController();
      const running = inferenceQueue.enqueue("ocr", { name: "running" }, runningStop.signal);
      const waiting = inferenceQueue.enqueue("ocr", { name: "waiting" }, waitingStop.signal);
      const after = inferenceQueue.enqueue("ocr", { name: "after" });
      await until(() => started.length === 1, "the first job to start");
      waitingStop.abort(new Error(STOPPED));
      await expect(waiting).rejects.toThrow(STOPPED);
      runningStop.abort(new Error(STOPPED));
      expect(firstSignal!.aborted).toBe(true);
      first.resolve();
      await running;
      await expect(after).resolves.toEqual({ text: "after" });
      expect(started).toEqual(["running", "after"]);
    } finally {
      inferenceHandlers.ocr = usual;
    }
  });
});
