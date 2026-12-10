/**
 * What a piece of work cost the machine. The arithmetic is pinned here — a peak that is really an average, or an
 * average that quietly means "of the samples we happened to take", would be worse than no number at all.
 */
import { describe, expect, test } from "bun:test";
import { describeUsage, readProcess, sampleMachine, startProbe, totalUsage, usageFields, watchCompanion, type Usage } from "@/lib/resource-probe";

/** A Usage with the fields a test cares about, and unremarkable values for the rest. */
function usage(fields: Partial<Usage>): Usage {
  return { wallMs: 1000, cpuMs: 1000, cpuAvg: 100, cpuPeak: 100, rssAvg: 0, rssPeak: 0, rssAdded: 0, gpuAvg: null, gpuPeak: null, vramPeak: null, llmCpuMs: null, llmCpuAvg: null, llmRssPeak: null, cores: 8, samples: 2, ...fields };
}

describe("measuring work", () => {
  test("a busy stretch is reported as busy", () => {
    const probe = startProbe();
    const until = Date.now() + 300;
    let n = 0;
    while (Date.now() < until) n += Math.sqrt(n + 1);
    const measured = probe.stop();
    expect(n).toBeGreaterThan(0);

    expect(measured.wallMs).toBeGreaterThan(250);
    // Work on one thread: near a whole core, and nowhere near the whole machine
    expect(measured.cpuMs).toBeGreaterThan(100);
    expect(measured.cpuAvg).toBeGreaterThan(50);
    expect(measured.cpuAvg).toBeLessThan(measured.cores * 100);
    // Memory is the process's own, which is never nothing — this is what the JS heap can't tell you
    expect(measured.rssPeak).toBeGreaterThan(1_000_000);
    expect(measured.rssPeak).toBeGreaterThanOrEqual(measured.rssAvg);
    // Whatever it added is part of the peak, and never a negative number when memory was handed back
    expect(measured.rssAdded).toBeGreaterThanOrEqual(0);
    expect(measured.rssAdded).toBeLessThanOrEqual(measured.rssPeak);
  });

  test("an instant of work still reports rather than dividing by nothing", () => {
    const measured = startProbe().stop();
    expect(Number.isFinite(measured.cpuAvg)).toBe(true);
    expect(measured.rssAvg).toBeGreaterThan(0);
    // The two at the ends, and nothing in between: the interval never had a chance to fire
    expect(measured.samples).toBe(2);
    // Too little time passed to divide by: a sliver of work in a sliver of a window would read as hundreds of
    // percent, so no peak is claimed at all
    expect(measured.cpuPeak).toBe(0);
  });

  test("a probe left running samples as it goes, not only at each end", async () => {
    // Proved by the count, not inferred from the numbers: a peak above zero could as easily have come from the
    // reading taken at the stop. Anything past the two at the ends is the interval having fired.
    const burn = (ms: number): number => {
      const until = Date.now() + ms;
      let n = 0;
      while (Date.now() < until) n += Math.sqrt(n + 1);
      return n;
    };
    // A short interval, asked for here so the test doesn't wait a second to watch it tick
    const probe = startProbe(20);
    let n = burn(30);
    // The sampler runs on a timer: without giving the loop a turn, it would never run at all
    await new Promise((resolve) => setTimeout(resolve, 40));
    n += burn(30);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const measured = probe.stop();

    expect(n).toBeGreaterThan(0);
    expect(measured.samples).toBeGreaterThan(2);
    // …and those windows are what the peak came from: a plausible share of one core
    expect(measured.cpuPeak).toBeGreaterThan(0);
    expect(measured.cpuPeak).toBeLessThan(200);
  });

  test("a machine that can't read its GPU says so, rather than saying idle", () => {
    const line = describeUsage(usage({ gpuAvg: null, gpuPeak: null }));
    expect(line).toContain("gpu n/a");
    expect(usageFields(usage({ gpuAvg: null }))).toMatchObject({ gpuAvgPct: null, gpuPeakPct: null });
    // A GPU that answers 0 is a different answer from one that doesn't
    expect(describeUsage(usage({ gpuAvg: 0, gpuPeak: 0 }))).toContain("gpu avg 0%");
    // The two readings come from different files: a missing load must not hide the memory that was read
    const vramOnly = describeUsage(usage({ gpuAvg: null, gpuPeak: null, vramPeak: 2_147_483_648 }));
    expect(vramOnly).toContain("gpu n/a");
    expect(vramOnly).toContain("vram 2.00 GB");
  });
});

describe("what a whole run cost", () => {
  const short = usage({ wallMs: 1000, cpuMs: 1000, cpuAvg: 100, cpuPeak: 1200, rssAvg: 1_000_000_000, rssPeak: 3_000_000_000 });
  const long = usage({ wallMs: 9000, cpuMs: 900, cpuAvg: 10, cpuPeak: 20, rssAvg: 2_000_000_000, rssPeak: 2_500_000_000 });

  test("averages follow the time each stage took, not the number of stages", () => {
    const total = totalUsage([short, long]);
    expect(total.wallMs).toBe(10_000);
    // 1900ms of processor over 10s: the nine seconds of idling count for nine times as much as the busy one
    expect(total.cpuAvg).toBeCloseTo(19, 5);
    expect(total.rssAvg).toBeCloseTo(1_900_000_000, -6);
  });

  test("peaks are the highest moment anywhere in the run", () => {
    const total = totalUsage([short, long]);
    expect(total.cpuPeak).toBe(1200);
    expect(total.rssPeak).toBe(3_000_000_000);
  });

  test("what a run added is the worst stage, not the stages added up", () => {
    // Stages hand their memory back between them, so a run doesn't need the sum of what each one took
    const total = totalUsage([usage({ rssAdded: 500_000_000 }), usage({ rssAdded: 900_000_000 }), usage({ rssAdded: 100_000_000 })]);
    expect(total.rssAdded).toBe(900_000_000);
  });

  test("a run with no GPU reading keeps null, and one with some averages only those", () => {
    expect(totalUsage([short, long]).gpuAvg).toBeNull();
    const seen = usage({ wallMs: 1000, gpuAvg: 80, gpuPeak: 95, vramPeak: 1_000_000 });
    const blind = usage({ wallMs: 3000, gpuAvg: null, gpuPeak: null });
    const total = totalUsage([seen, blind]);
    expect(total.gpuAvg).toBe(80);
    expect(total.gpuPeak).toBe(95);
  });

  test("video memory is its own reading, kept or missing on its own", () => {
    // How busy a GPU is and how much of its memory is used come from different files: either can be missing
    const busyOnly = usage({ gpuAvg: 40, gpuPeak: 60, vramPeak: null });
    const vramOnly = usage({ gpuAvg: null, gpuPeak: null, vramPeak: 2_000_000 });
    expect(totalUsage([busyOnly]).vramPeak).toBeNull();
    // …and a VRAM reading isn't thrown away just because that stage couldn't read the load
    expect(totalUsage([vramOnly]).vramPeak).toBe(2_000_000);
    expect(totalUsage([busyOnly, vramOnly]).vramPeak).toBe(2_000_000);
  });

  test("nothing at all is not a division by zero", () => {
    const total = totalUsage([]);
    expect(total.wallMs).toBe(0);
    expect(total.cpuAvg).toBe(0);
    expect(total.gpuAvg).toBeNull();
  });
});

// The language model runs in a process of its own (llama-server), which is where its gigabytes and most of its processor
// time go. Stood in for here by a busy child of this test, read from /proc as the real one is
describe.skipIf(process.platform !== "linux")("the language model's own process", () => {
  /** A child that keeps one core busy until it is killed. */
  const busyChild = (): Bun.Subprocess => Bun.spawn([process.execPath, "-e", "for (;;) {}"], { stdout: "ignore", stderr: "ignore" });

  test("a process is read from /proc: its processor time and resident memory", () => {
    const own = readProcess(process.pid);
    expect(own?.rss).toBeGreaterThan(10 * 1_048_576);
    expect(own?.cpuMs).toBeGreaterThan(0);
    // One that isn't there is nothing, not zero
    expect(readProcess(2 ** 22 + 7)).toBeNull();
  });

  test("a real process is read while a stage runs: its memory, and processor time that advances", async () => {
    // A smoke test of /proc only: how much of a core the child gets is the scheduler's business, not asserted here
    const child = busyChild();
    watchCompanion(() => child.pid);
    try {
      await Bun.sleep(100);
      const probe = startProbe(50);
      await Bun.sleep(300);
      const measured = probe.stop();
      expect(measured.llmRssPeak).toBeGreaterThan(1_048_576);
      expect(measured.llmCpuMs).toBeGreaterThan(0);
      expect(describeUsage(measured)).toMatch(/language model cpu avg \d+% rss peak \d+\.\d+ GB/);
      expect(usageFields(measured).llmRssPeakMb).toBeGreaterThan(0);
      sampleMachine();
      expect(sampleMachine().llm?.rss).toBeGreaterThan(1_048_576);
    } finally {
      watchCompanion(() => null);
      child.kill();
      await child.exited;
    }
  });

  /**
   * The process as a test sets it, read as /proc would give it: processor time in ms, memory in bytes. What a probe
   * reports doesn't depend on how many readings it took, only on what they saw, so the timing of its ticks can't
   * change the answers.
   */
  let state: { pid: number; cpuMs: number; rss: number } | null = null;
  const watchState = (): void => watchCompanion(() => state?.pid ?? null, () => state && { cpuMs: state.cpuMs, rss: state.rss });
  /** Sets what the process looks like, and lets the probe see it. */
  const become = async (next: typeof state): Promise<void> => {
    state = next;
    await Bun.sleep(40);
  };

  test("one running when the work started counts from there; its memory at its most", async () => {
    watchState();
    try {
      // 1000 ms spent before the work, which isn't the work's
      state = { pid: 7, cpuMs: 1000, rss: 4e9 };
      const probe = startProbe(5);
      await become({ pid: 7, cpuMs: 1200, rss: 9e9 });
      await become({ pid: 7, cpuMs: 1500, rss: 8e9 });
      const measured = probe.stop();
      expect(measured.llmCpuMs).toBe(500);
      expect(measured.llmRssPeak).toBe(9e9);
    } finally {
      state = null;
      watchCompanion(() => null);
    }
  });

  test("one running as the work started, whose first reading failed, still counts from its first good one", async () => {
    // Running, but not readable at first (gone from /proc for a moment): it isn't new, and its past isn't the work's
    let readable = false;
    state = { pid: 11, cpuMs: 600_000, rss: 5e9 };
    watchCompanion(() => state?.pid ?? null, () => (readable && state ? { cpuMs: state.cpuMs, rss: state.rss } : null));
    try {
      const probe = startProbe(5);
      await Bun.sleep(30);
      readable = true;
      await become({ pid: 11, cpuMs: 600_000, rss: 5e9 });
      await become({ pid: 11, cpuMs: 600_300, rss: 5e9 });
      const measured = probe.stop();
      expect(measured.llmCpuMs).toBe(300);
    } finally {
      state = null;
      watchCompanion(() => null);
    }
  });

  test("one started during the work counts all its time, even read only as the probe stops", () => {
    watchState();
    try {
      state = null;
      // An interval far longer than the work: the only other reading is the one taken as it stops
      const probe = startProbe(60_000);
      state = { pid: 9, cpuMs: 2400, rss: 6e9 };
      const measured = probe.stop();
      expect(measured.llmCpuMs).toBe(2400);
      expect(measured.llmRssPeak).toBe(6e9);
    } finally {
      state = null;
      watchCompanion(() => null);
    }
  });

  test("one that ended and started again: the first's time is kept and the second's added", async () => {
    watchState();
    try {
      state = { pid: 3, cpuMs: 100, rss: 1e9 };
      const probe = startProbe(5);
      await become({ pid: 3, cpuMs: 400, rss: 2e9 });
      await become(null);
      await become({ pid: 4, cpuMs: 50, rss: 3e9 });
      await become({ pid: 4, cpuMs: 250, rss: 3e9 });
      const measured = probe.stop();
      // 300 by the first after the work started, 250 by the second from its own start
      expect(measured.llmCpuMs).toBe(550);
      expect(measured.llmRssPeak).toBe(3e9);
    } finally {
      state = null;
      watchCompanion(() => null);
    }
  });

  test("with none running, nothing is said of it", () => {
    watchCompanion(() => null);
    const measured = startProbe().stop();
    expect(measured.llmRssPeak).toBeNull();
    expect(describeUsage(measured)).not.toContain("language model");
    expect(sampleMachine().llm).toBeNull();
  });

  test("runs add up: its time summed, its memory at most", () => {
    const total = totalUsage([
      usage({ llmCpuMs: 500, llmCpuAvg: 50, llmRssPeak: 4e9 }),
      usage({}),
      usage({ llmCpuMs: 1500, llmCpuAvg: 150, llmRssPeak: 9e9 }),
    ]);
    expect(total.llmCpuMs).toBe(2000);
    expect(total.llmCpuAvg).toBeCloseTo((2000 / 3000) * 100);
    expect(total.llmRssPeak).toBe(9e9);
    expect(totalUsage([usage({})]).llmRssPeak).toBeNull();
  });
});
