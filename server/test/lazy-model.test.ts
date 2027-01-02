/**
 * A model held only while it is wanted (lib/lazy-model.ts): loaded by its first use, never let go while in use, let
 * go when idle, loaded again after. The loader here is a stand-in that counts, and the clock is the test's own, so
 * "ten minutes later" is a number rather than a wait.
 */
import { describe, expect, test } from "bun:test";
import { LazyModel, type IdleClock } from "@/lib/lazy-model";

/** A clock that moves only when told, and runs the timers that fall due. */
class FakeClock implements IdleClock {
  time = 1_000;
  private timers: { at: number; run: () => void; live: boolean }[] = [];

  now(): number {
    return this.time;
  }

  after(ms: number, run: () => void): { cancel(): void } {
    const timer = { at: this.time + ms, run, live: true };
    this.timers.push(timer);
    return { cancel: () => void (timer.live = false) };
  }

  /** Moves time on, running what falls due, and lets what those started settle. */
  async advance(ms: number): Promise<void> {
    this.time += ms;
    for (const timer of this.timers.filter((t) => t.live && t.at <= this.time)) {
      timer.live = false;
      timer.run();
    }
    this.timers = this.timers.filter((t) => t.live);
    await Bun.sleep(0);
  }

  get pending(): number {
    return this.timers.filter((t) => t.live).length;
  }
}

const IDLE = 10 * 60_000;

function holder(options: { fail?: () => boolean; loadMs?: number; idleMs?: number } = {}) {
  const clock = new FakeClock();
  const counts = { loads: 0, unloads: 0, unloaded: 0 };
  const model = new LazyModel<{ id: number }>({
    name: "Test model",
    load: async () => {
      counts.loads++;
      if (options.loadMs) await Bun.sleep(options.loadMs);
      if (options.fail?.()) throw new Error("the weights are not a model");
      return { id: counts.loads };
    },
    unload: () => void counts.unloads++,
    onUnloaded: () => void counts.unloaded++,
    idleMs: () => options.idleMs ?? IDLE,
    clock,
  });
  return { model, clock, counts };
}

describe("loading on use", () => {
  test("nothing is loaded until the first use, which loads it", async () => {
    const { model, counts } = holder();
    expect(model.state).toBe("unloaded");
    expect(counts.loads).toBe(0);
    expect(await model.use(async (m) => m.id)).toBe(1);
    expect(model.state).toBe("loaded");
    expect(await model.use(async (m) => m.id)).toBe(1);
    expect(counts.loads).toBe(1);
  });

  test("first uses arriving together share one load", async () => {
    const { model, counts } = holder({ loadMs: 20 });
    const seen = await Promise.all(Array.from({ length: 5 }, () => model.use(async (m) => m.id)));
    expect(seen).toEqual([1, 1, 1, 1, 1]);
    expect(counts.loads).toBe(1);
  });
});

describe("letting go when idle", () => {
  test("is let go once idle for the idle time, and not before", async () => {
    const { model, clock, counts } = holder();
    await model.use(async () => {});
    await clock.advance(IDLE - 1);
    expect(model.state).toBe("loaded");
    // Asked early (a timer set under a shorter idle time, say), it counts from the last use and declines
    expect(await model.releaseIfIdle()).toBe(false);
    await clock.advance(1);
    expect(model.state).toBe("unloaded");
    expect(counts.unloads).toBe(1);
    // So the process can hand the memory back
    expect(counts.unloaded).toBe(1);
  });

  test("is never let go while a use runs, however long it takes", async () => {
    const { model, clock, counts } = holder();
    let finish!: () => void;
    const running = model.use(() => new Promise<void>((resolve) => (finish = resolve)));
    await Bun.sleep(0);
    await clock.advance(IDLE * 3);
    expect(await model.releaseIfIdle()).toBe(false);
    // Nor when asked outright
    expect(await model.release()).toBe(false);
    expect(model.state).toBe("loaded");
    finish();
    await running;
    // The idle time counts from the end of the last use
    await clock.advance(IDLE - 1);
    expect(model.state).toBe("loaded");
    await clock.advance(1);
    expect(model.state).toBe("unloaded");
    expect(counts.unloads).toBe(1);
  });

  test("a use in the meantime starts the idle time over", async () => {
    const { model, clock } = holder();
    await model.use(async () => {});
    await clock.advance(IDLE / 2);
    await model.use(async () => {});
    await clock.advance(IDLE / 2);
    expect(model.state).toBe("loaded");
    await clock.advance(IDLE / 2);
    expect(model.state).toBe("unloaded");
  });

  test("the next use after it was let go loads it again", async () => {
    const { model, clock, counts } = holder();
    expect(await model.use(async (m) => m.id)).toBe(1);
    await clock.advance(IDLE);
    expect(model.state).toBe("unloaded");
    expect(await model.use(async (m) => m.id)).toBe(2);
    expect(counts.loads).toBe(2);
  });

  test("an idle time of 0 keeps it once loaded", async () => {
    const { model, clock } = holder({ idleMs: 0 });
    await model.use(async () => {});
    expect(clock.pending).toBe(0);
    await clock.advance(IDLE * 100);
    expect(await model.releaseIfIdle()).toBe(false);
    expect(model.state).toBe("loaded");
  });
});

describe("a load that fails", () => {
  test("is reported to the use that asked, and the next use tries again", async () => {
    let broken = true;
    const { model, counts } = holder({ fail: () => broken });
    await expect(model.use(async () => "read")).rejects.toThrow("the weights are not a model");
    expect(model.state).toBe("failed");
    expect(model.error?.message).toBe("the weights are not a model");
    broken = false;
    expect(await model.use(async () => "read")).toBe("read");
    expect(model.state).toBe("loaded");
    expect(model.error).toBeNull();
    expect(counts.loads).toBe(2);
  });

  test("fails every use that was waiting on it, and leaves nothing to let go", async () => {
    const { model, clock, counts } = holder({ fail: () => true, loadMs: 10 });
    const uses = await Promise.allSettled([model.use(async () => {}), model.use(async () => {})]);
    expect(uses.map((u) => u.status)).toEqual(["rejected", "rejected"]);
    expect(counts.loads).toBe(1);
    expect(clock.pending).toBe(0);
    expect(model.inUse).toBe(0);
  });
});

describe("a model switched off, and an idle time changed", () => {
  test("switched off while in use: let go when the use ends, even when idle models are kept", async () => {
    const clock = new FakeClock();
    let unloads = 0;
    // Idle models kept: nothing but the switch would ever let it go
    const model = new LazyModel<{ id: number }>({ name: "Kept", load: async () => ({ id: 1 }), unload: () => void unloads++, idleMs: () => 0, clock });
    let finish: () => void = () => {};
    const running = model.use(() => new Promise<void>((resolve) => { finish = resolve; }));
    await Bun.sleep(0);
    await model.releaseWhenIdle();
    // Never while in use
    expect(model.state).toBe("loaded");
    expect(unloads).toBe(0);
    finish();
    await running;
    await Bun.sleep(0);
    expect(model.state).toBe("unloaded");
    expect(unloads).toBe(1);
    // An idle one goes at once
    await model.use(async () => {});
    await model.releaseWhenIdle();
    expect(model.state).toBe("unloaded");
  });

  test("a new idle time is counted from the last use: shorter lets it go sooner, 0 keeps it", async () => {
    let idle = IDLE;
    const clock = new FakeClock();
    const model = new LazyModel<{ id: number }>({ name: "Timed", load: async () => ({ id: 1 }), idleMs: () => idle, clock });
    await model.use(async () => {});
    await clock.advance(60_000);
    // Two minutes now, one of which has gone by
    idle = 2 * 60_000;
    model.rearm();
    await clock.advance(59_000);
    expect(model.state).toBe("loaded");
    await clock.advance(2_000);
    expect(model.state).toBe("unloaded");
    // Kept: no timer at all
    await model.use(async () => {});
    idle = 0;
    model.rearm();
    expect(clock.pending).toBe(0);
    await clock.advance(IDLE * 10);
    expect(model.state).toBe("loaded");
  });
});

describe("a model that takes turns", () => {
  test("two heavy models never run at once: each use waits for the turn the other holds", async () => {
    let tail: Promise<void> = Promise.resolve();
    const turn = <R>(work: () => Promise<R>): Promise<R> => {
      const result = tail.then(work);
      tail = result.then(() => {}, () => {});
      return result;
    };
    const lama = new LazyModel<string>({ name: "LaMa", load: async () => "lama", idleMs: () => 0, turn });
    const detector = new LazyModel<string>({ name: "Detector", load: async () => "detector", idleMs: () => 0, turn });
    let inside = 0, most = 0;
    const work = async () => {
      inside++;
      most = Math.max(most, inside);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      inside--;
    };
    await Promise.all([lama.use(work), detector.use(work), lama.use(work)]);
    expect(most).toBe(1);
  });

  test("switched off while a use waits for its turn, it is let go when that use ends, not kept", async () => {
    // The turn is held by another model's work until the test lets it go
    let tail: Promise<void> = Promise.resolve();
    const turn = <R>(work: () => Promise<R>): Promise<R> => {
      const result = tail.then(work);
      tail = result.then(() => {}, () => {});
      return result;
    };
    const counts = { loads: 0, unloads: 0 };
    // Kept for good once loaded (idle minutes 0), so only a release lets it go
    const model = new LazyModel<string>({
      name: "LaMa",
      load: async () => `lama ${++counts.loads}`,
      unload: () => void counts.unloads++,
      idleMs: () => 0,
      turn,
    });
    await model.use(async () => {});
    expect(model.state).toBe("loaded");

    let letGo = () => {};
    const other = turn(() => new Promise<void>((resolve) => (letGo = resolve)));
    const waiting = model.use(async (m) => m);
    await Bun.sleep(0);
    expect(model.inUse).toBe(0);
    // Switched off now: the use waiting for its turn is about to use it, so it isn't let go under it…
    await model.releaseWhenIdle();
    expect(model.state).toBe("loaded");
    letGo();
    await other;
    expect(await waiting).toBe("lama 1");
    await Bun.sleep(0);
    // …but once it is done, as a use running at the time would have been
    expect(model.state).toBe("unloaded");
    expect(counts).toEqual({ loads: 1, unloads: 1 });
  });

  test("switched off while one use runs and another waits, it is let go once both are done, not between them", async () => {
    let tail: Promise<void> = Promise.resolve();
    const turn = <R>(work: () => Promise<R>): Promise<R> => {
      const result = tail.then(work);
      tail = result.then(() => {}, () => {});
      return result;
    };
    const counts = { loads: 0, unloads: 0 };
    const model = new LazyModel<string>({ name: "LaMa", load: async () => `lama ${++counts.loads}`, unload: () => void counts.unloads++, idleMs: () => 0, turn });
    let finish = () => {};
    const running = model.use((m) => new Promise<string>((resolve) => (finish = () => resolve(m))));
    const waiting = model.use(async (m) => m);
    await Bun.sleep(0);
    expect(model.inUse).toBe(1);
    await model.releaseWhenIdle();
    finish();
    // The waiting use gets the model the running one had, rather than loading it again after a release between them
    expect(await Promise.all([running, waiting])).toEqual(["lama 1", "lama 1"]);
    await Bun.sleep(0);
    expect(model.state).toBe("unloaded");
    expect(counts).toEqual({ loads: 1, unloads: 1 });
  });
});
