/**
 * The batch runner's follow mode: a run over a workspace that is still being imported into keeps picking up the pages
 * that land while it works, and still ends.
 *
 * No models are loaded in a test, so every page is refused at once ("not ready") and counted as failed. That is
 * exactly what makes these tests sharp: a failed page is the one a following run must not try again forever.
 */
import { describe, expect, test } from "bun:test";
import type { Page } from "@/db/schema";
import { batchRun, startBatchRun } from "@/services/page-batch";

/** A page as far as the runner cares: an id and a source. */
const page = (id: string) => ({ id, source: "test" }) as Page;

async function finished(key: string) {
  for (let i = 0; i < 200; i++) {
    const state = batchRun(key);
    if (state && !state.running) return state;
    await Bun.sleep(5);
  }
  throw new Error("the run never finished");
}

describe("a following run", () => {
  test("picks up pages that arrive while it runs, and ends once none are new", async () => {
    // The workspace grows between looks: A at the start, then B lands while A is being run
    const snapshots = [[page("a")], [page("a"), page("b")], [page("a"), page("b")]];
    let looks = 0;
    const loadPages = () => Promise.resolve(snapshots[Math.min(looks++, snapshots.length - 1)]!);

    const key = `follow:${crypto.randomUUID()}`;
    await startBatchRun(key, loadPages, { publish: false, follow: true });
    const state = await finished(key);

    expect(state.total).toBe(2);
    // Both tried once — A is not tried again although it failed, which is what keeps this from looping
    expect(state.failed).toBe(2);
  });

  test("a start refused during its last look makes it look again", async () => {
    const key = `race:${crypto.randomUUID()}`;
    let looks = 0;
    const loadPages = async (): Promise<Page[]> => {
      looks++;
      if (looks === 1) return [page("a")];
      if (looks === 2) {
        // A page lands and asks for a run while this very look is under way — the running run refuses the start
        expect(await startBatchRun(key, loadPages, { publish: false, follow: true })).toBeNull();
        // ...and this look was already too far along to see it
        return [page("a")];
      }
      return [page("a"), page("late")];
    };

    await startBatchRun(key, loadPages, { publish: false, follow: true });
    const state = await finished(key);
    // Without the refused start being remembered, the run would have ended after the second look and missed it
    expect(state.total).toBe(2);
  });

  test("without follow, a run is exactly the pages it started with", async () => {
    const snapshots = [[page("a")], [page("a"), page("b")]];
    let looks = 0;
    const loadPages = () => Promise.resolve(snapshots[Math.min(looks++, snapshots.length - 1)]!);

    const key = `once:${crypto.randomUUID()}`;
    await startBatchRun(key, loadPages, { publish: false });
    const state = await finished(key);

    expect(state.total).toBe(1);
    expect(looks).toBe(1);
  });
});

describe("a run that doesn't follow", () => {
  test("hands a start it refused on when it ends (a Re-run of picked pages while an import asks for its run)", async () => {
    const key = `handed:${crypto.randomUUID()}`;
    let handed = 0;
    let second: unknown = "not asked";
    const loadPages = async (): Promise<Page[]> => {
      // An import's page lands and asks for a run while this one is going: refused (checked out here: a failure
      // thrown in the loader is caught by the run)
      second = await startBatchRun(key, async () => [], { publish: false, follow: true });
      return [page("picked")];
    };
    await startBatchRun(key, loadPages, { publish: false, force: true, afterRefused: () => handed++ });
    await finished(key);
    expect(second).toBeNull();
    expect(handed).toBe(1);
  });

  test("a refused run of picked pages is no reason to run the rest", async () => {
    const key = `picked-twice:${crypto.randomUUID()}`;
    let handed = 0;
    let second: unknown = "not asked";
    const loadPages = async (): Promise<Page[]> => {
      // Someone asks to run picked pages again while this run of picked pages goes: refused, and not handed on. Kept
      // to be checked out here, since a failure thrown in the loader is caught by the run
      second = await startBatchRun(key, async () => [], { publish: false, force: true });
      return [page("picked")];
    };
    await startBatchRun(key, loadPages, { publish: false, force: true, afterRefused: () => handed++ });
    await finished(key);
    expect(second).toBeNull();
    expect(handed).toBe(0);
  });

  test("with no start refused, hands nothing on", async () => {
    const key = `quiet:${crypto.randomUUID()}`;
    let handed = 0;
    await startBatchRun(key, async () => [page("picked")], { publish: false, force: true, afterRefused: () => handed++ });
    await finished(key);
    expect(handed).toBe(0);
  });
});
