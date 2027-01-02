/**
 * How much of the machine a piece of work costs: processor, memory, and the GPU if it can be read.
 *
 * Sampled rather than asked for, because the numbers that matter here aren't in the JS runtime. The models are
 * native allocations inside onnxruntime and libvips — `heapStats()` reports a few hundred kilobytes while the
 * process holds gigabytes — so memory is taken as the process's resident set, and processor time from the whole
 * process. That is mostly fair to a stage: whole-page runs go one at a time (`runExclusiveResult`), and the heavy
 * models take their turns one call at a time (`modelTurn`). Studio work on another page may run beside a page's run
 * (`runBeside`), and then the two share the figures while they overlap.
 *
 * The language model is another process (llama.cpp's llama-server, services/llama-server.ts), where most of its memory
 * and processor go, so the process it runs in is read too, from /proc, while it runs: its own figure beside this
 * server's. Where there is no /proc (macOS, Windows) it reports null, as the GPU does.
 *
 * The GPU is read from sysfs (amdgpu exposes `gpu_busy_percent`), which needs no tool and no permissions. Where
 * there is nothing to read — another vendor, a container without sysfs — it reports null rather than zero, because
 * "idle" and "can't tell" are different answers.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";

/**
 * How often the machine is looked at while work runs. Short enough to catch a spike, far too cheap to matter.
 * A caller may ask for a different interval — a test does, so it can watch the sampler tick without waiting.
 */
const SAMPLE_MS = 250;

/** What one piece of work cost. Percentages are of a single core, so 100 is one core and `cores * 100` is the lot. */
export interface Usage {
  wallMs: number;
  /** Processor time this process used during the work, in milliseconds. */
  cpuMs: number;
  cpuAvg: number;
  cpuPeak: number;
  /** Resident memory in bytes: the whole process, models included. */
  rssAvg: number;
  rssPeak: number;
  /** What the work added on top of what was already resident when it started; never below zero. */
  rssAdded: number;
  /** 0–100, or null where no GPU could be read. */
  gpuAvg: number | null;
  gpuPeak: number | null;
  /** Video memory in use at its highest during the work, in bytes; null when it can't be read. */
  vramPeak: number | null;
  cores: number;
  /** The language model's own process while it ran: processor time, its average share and its resident memory at most. */
  llmCpuMs: number | null;
  llmCpuAvg: number | null;
  llmRssPeak: number | null;
  /** How many readings this is based on. Two means only the start and the stop: a very short piece of work. */
  samples: number;
}

/** The sysfs directory of a GPU that reports how busy it is, or null. Looked for once. */
const gpuDir = ((): string | null => {
  try {
    for (const card of readdirSync("/sys/class/drm")) {
      if (!/^card\d+$/.test(card)) continue;
      const dir = `/sys/class/drm/${card}/device`;
      if (existsSync(`${dir}/gpu_busy_percent`)) return dir;
    }
  } catch {
    // No sysfs at all: not Linux, or a container without it. Nothing to read, and nothing to report.
  }
  return null;
})();

/** A number out of a sysfs file, or null when it isn't there or isn't a number. */
function readNumber(path: string): number | null {
  try {
    const value = Number(readFileSync(path, "utf8").trim());
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** The process id of the language model's own process, while one runs; set by services/llama-server.ts. */
let companionPid: () => number | null = () => null;
let readCompanion: (pid: number) => { cpuMs: number; rss: number } | null = (pid) => readProcess(pid);

/**
 * Counts another process's cost beside this one's: the language model's. `read` is how it is read, /proc by default;
 * the tests give readings of their own.
 */
export function watchCompanion(pid: () => number | null, read: (pid: number) => { cpuMs: number; rss: number } | null = readProcess): void {
  companionPid = pid;
  readCompanion = read;
}

/** Clock ticks per second in /proc's times: USER_HZ, which Linux keeps at 100 everywhere it runs. */
const TICKS_PER_SECOND = 100;

/** A process's processor time (ms) and resident memory (bytes) from /proc, or null where it can't be read. */
export function readProcess(pid: number): { cpuMs: number; rss: number } | null {
  try {
    // The name, in parentheses, may hold spaces: the fields are counted from after its closing one
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // utime and stime are fields 14 and 15 of the whole line, 12 and 13 after the name and the state
    const ticks = Number(fields[11]) + Number(fields[12]);
    const rssKb = Number(/^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
    if (!Number.isFinite(ticks) || !Number.isFinite(rssKb)) return null;
    return { cpuMs: (ticks * 1000) / TICKS_PER_SECOND, rss: rssKb * 1024 };
  } catch {
    // Gone, or no /proc on this system
    return null;
  }
}

/** The language model's process now: its id and what it has used, or null when none runs or it can't be read. */
function companion(): { pid: number; cpuMs: number; rss: number } | null {
  const pid = companionPid();
  if (pid === null) return null;
  const read = readCompanion(pid);
  return read && { pid, ...read };
}

/** Whether this machine can say how busy its GPU is. */
export const gpuReadable = gpuDir !== null;

const cores = navigator.hardwareConcurrency;

/** One reading of the machine. Percentages are of a single core, memory is bytes. */
export interface MachineSample {
  cpu: number;
  cores: number;
  rss: number;
  gpu: number | null;
  vramUsed: number | null;
  vramTotal: number | null;
  /** The language model's process, while one runs: its share of a core since the last reading, and its memory. */
  llm: { cpu: number; rss: number } | null;
  /** Whether one runs: with `llm` null, it may run and not be readable (no /proc), which is not the same as stopped. */
  llmRunning: boolean;
}

/** The cursor a standing reading measures its processor share against: the previous such reading. */
let lastStanding = { cpu: process.cpuUsage(), at: performance.now(), llm: null as { pid: number; cpuMs: number } | null };

/**
 * The machine as it is now, for a watcher rather than around a piece of work: processor share since the last such
 * reading, memory held, and the GPU if it can be read. Kept apart from the probe's own sampling so the two can't
 * eat each other's intervals — a probe measures a window it owns; this measures the gap between two glances.
 */
export function sampleMachine(): MachineSample {
  const now = performance.now();
  const cpu = process.cpuUsage();
  const elapsed = now - lastStanding.at;
  const used = (cpu.user - lastStanding.cpu.user + (cpu.system - lastStanding.cpu.system)) / 1000;
  const model = companion();
  // A share needs two readings of the same process; a new one's first reading has nothing to measure against
  const before = model && lastStanding.llm?.pid === model.pid ? lastStanding.llm.cpuMs : null;
  const llm = model && { cpu: before !== null && elapsed > 0 ? ((model.cpuMs - before) / elapsed) * 100 : 0, rss: model.rss };
  lastStanding = { cpu, at: now, llm: model && { pid: model.pid, cpuMs: model.cpuMs } };
  return {
    cpu: elapsed > 0 ? (used / elapsed) * 100 : 0,
    cores,
    rss: process.memoryUsage.rss(),
    gpu: gpuDir ? readNumber(`${gpuDir}/gpu_busy_percent`) : null,
    vramUsed: gpuDir ? readNumber(`${gpuDir}/mem_info_vram_used`) : null,
    vramTotal: gpuDir ? readNumber(`${gpuDir}/mem_info_vram_total`) : null,
    llm,
    llmRunning: companionPid() !== null,
  };
}

/**
 * Starts watching, and hands back the way to stop. Call `stop()` when the work is done to get what it cost; the
 * sampling stops with it, and the timer never holds the process open.
 */
export function startProbe(everyMs: number = SAMPLE_MS): { stop: () => Usage } {
  const startedAt = performance.now();
  const startedCpu = process.cpuUsage();
  // What was already resident: this server holds its models for its whole life, so the figure that says what a
  // stage cost is what it added to that, not the total it happened to run inside
  const startedRss = process.memoryUsage.rss();

  let samples = 0;
  let rssTotal = 0;
  let rssPeak = 0;
  let cpuPeak = 0;
  let gpuTotal = 0;
  let gpuSamples = 0;
  let gpuPeak: number | null = null;
  let vramPeak: number | null = null;
  let lastCpu = startedCpu;
  let lastAt = startedAt;
  // The language model's process, from its first reading: the one running when the work started, or the one it started
  let llmFirst: { pid: number; cpuMs: number } | null = null;
  let llmLast: { pid: number; cpuMs: number } | null = null;
  let llmSpentMs = 0;
  let llmRssPeak: number | null = null;
  // The one running as the work starts, by its id alone: its first reading may fail, and its time before the work is
  // still not the work's
  const runningAtStart = companionPid();

  const sample = (): void => {
    const rss = process.memoryUsage.rss();
    samples++;
    const first = samples === 1;
    rssTotal += rss;
    if (rss > rssPeak) rssPeak = rss;

    // This sample's share of a core, which is what a peak means: the busiest quarter-second, not the average.
    // A window much shorter than that — the reading taken as the probe stops, moments after a tick — measures
    // too little time to divide by: a stray millisecond of work in it would read as hundreds of percent. Such a
    // sample is left to accumulate into the next one rather than counted on its own.
    const now = performance.now();
    const elapsed = now - lastAt;
    if (elapsed >= everyMs / 2) {
      const cpu = process.cpuUsage();
      const used = (cpu.user - lastCpu.user + (cpu.system - lastCpu.system)) / 1000;
      cpuPeak = Math.max(cpuPeak, (used / elapsed) * 100);
      lastCpu = cpu;
      lastAt = now;
    }

    const model = companion();
    if (model) {
      // Another process than last time (it ended and started again): what the old one used is kept, the new one counted
      if (llmLast && llmLast.pid !== model.pid) llmSpentMs += llmLast.cpuMs - (llmFirst?.cpuMs ?? 0);
      // One running when the work started counts from there; one started during it counts from its own start, all its
      // processor time being the work's
      if (!llmLast || llmLast.pid !== model.pid) llmFirst = { pid: model.pid, cpuMs: first || model.pid === runningAtStart ? model.cpuMs : 0 };
      llmLast = { pid: model.pid, cpuMs: model.cpuMs };
      llmRssPeak = Math.max(llmRssPeak ?? 0, model.rss);
    }

    if (gpuDir) {
      const busy = readNumber(`${gpuDir}/gpu_busy_percent`);
      if (busy !== null) {
        gpuTotal += busy;
        gpuSamples++;
        gpuPeak = Math.max(gpuPeak ?? 0, busy);
      }
      const vram = readNumber(`${gpuDir}/mem_info_vram_used`);
      if (vram !== null) vramPeak = Math.max(vramPeak ?? 0, vram);
    }
  };

  sample();
  const timer = setInterval(sample, everyMs);
  timer.unref?.();

  return {
    stop: (): Usage => {
      clearInterval(timer);
      sample();
      const wallMs = performance.now() - startedAt;
      const cpu = process.cpuUsage(startedCpu);
      const cpuMs = (cpu.user + cpu.system) / 1000;
      const llmCpuMs = llmLast ? llmSpentMs + llmLast.cpuMs - (llmFirst?.cpuMs ?? 0) : null;
      return {
        wallMs,
        cpuMs,
        // The average comes from the whole window's processor time, not the mean of the samples: exact, and it
        // can't miss what happened between two of them
        cpuAvg: wallMs > 0 ? (cpuMs / wallMs) * 100 : 0,
        cpuPeak,
        rssAvg: samples > 0 ? rssTotal / samples : 0,
        rssPeak,
        rssAdded: Math.max(0, rssPeak - startedRss),
        gpuAvg: gpuSamples > 0 ? gpuTotal / gpuSamples : null,
        gpuPeak,
        vramPeak,
        llmCpuMs,
        llmCpuAvg: llmCpuMs !== null && wallMs > 0 ? (llmCpuMs / wallMs) * 100 : null,
        llmRssPeak,
        cores,
        samples,
      };
    },
  };
}

const gb = (bytes: number): string => `${(bytes / 1_073_741_824).toFixed(2)} GB`;

/** One line a person can read: how long it took, and how much of the machine it took. */
export function describeUsage(usage: Usage): string {
  const seconds = `${(usage.wallMs / 1000).toFixed(1)}s`;
  const cpu = `cpu avg ${Math.round(usage.cpuAvg)}% peak ${Math.round(usage.cpuPeak)}% of ${usage.cores * 100}%`;
  const rss = `rss peak ${gb(usage.rssPeak)} (+${gb(usage.rssAdded)})`;
  // Said apart, because they are read apart: a machine can report its video memory and not its load, or the other
  // way round, and a line that hides one behind the other loses a reading that was there
  const load = usage.gpuAvg === null ? "gpu n/a" : `gpu avg ${Math.round(usage.gpuAvg)}% peak ${Math.round(usage.gpuPeak ?? 0)}%`;
  const vram = usage.vramPeak === null ? "" : ` vram ${gb(usage.vramPeak)}`;
  // Only while it ran: a stage that never reached it has nothing to say about it
  const model = usage.llmRssPeak === null ? "" : ` · language model cpu avg ${Math.round(usage.llmCpuAvg ?? 0)}% rss peak ${gb(usage.llmRssPeak)}`;
  return `${seconds} · ${cpu} · ${rss} · ${load}${vram}${model}`;
}

/** The same numbers as fields, for a structured log. Bytes become megabytes and percentages whole numbers. */
export function usageFields(usage: Usage): Record<string, number | null> {
  return {
    ms: Math.round(usage.wallMs),
    cpuMs: Math.round(usage.cpuMs),
    cpuAvgPct: Math.round(usage.cpuAvg),
    cpuPeakPct: Math.round(usage.cpuPeak),
    rssAvgMb: Math.round(usage.rssAvg / 1_048_576),
    rssPeakMb: Math.round(usage.rssPeak / 1_048_576),
    rssAddedMb: Math.round(usage.rssAdded / 1_048_576),
    gpuAvgPct: usage.gpuAvg === null ? null : Math.round(usage.gpuAvg),
    gpuPeakPct: usage.gpuPeak === null ? null : Math.round(usage.gpuPeak),
    vramPeakMb: usage.vramPeak === null ? null : Math.round(usage.vramPeak / 1_048_576),
    llmCpuAvgPct: usage.llmCpuAvg === null ? null : Math.round(usage.llmCpuAvg),
    llmRssPeakMb: usage.llmRssPeak === null ? null : Math.round(usage.llmRssPeak / 1_048_576),
    samples: usage.samples,
  };
}

/** Adds up what several pieces of work cost, as one run: peaks are the highest seen, averages weighted by time. */
export function totalUsage(parts: readonly Usage[]): Usage {
  const wallMs = parts.reduce((sum, p) => sum + p.wallMs, 0);
  const cpuMs = parts.reduce((sum, p) => sum + p.cpuMs, 0);
  const gpuParts = parts.filter((p) => p.gpuAvg !== null);
  const vramParts = parts.filter((p) => p.vramPeak !== null);
  const llmParts = parts.filter((p) => p.llmRssPeak !== null);
  const gpuWall = gpuParts.reduce((sum, p) => sum + p.wallMs, 0);
  return {
    wallMs,
    cpuMs,
    cpuAvg: wallMs > 0 ? (cpuMs / wallMs) * 100 : 0,
    cpuPeak: Math.max(0, ...parts.map((p) => p.cpuPeak)),
    rssAvg: wallMs > 0 ? parts.reduce((sum, p) => sum + p.rssAvg * p.wallMs, 0) / wallMs : 0,
    rssPeak: Math.max(0, ...parts.map((p) => p.rssPeak)),
    // The most any one stage added, not the sum: they hand the memory back between them
    rssAdded: Math.max(0, ...parts.map((p) => p.rssAdded)),
    gpuAvg: gpuWall > 0 ? gpuParts.reduce((sum, p) => sum + (p.gpuAvg ?? 0) * p.wallMs, 0) / gpuWall : null,
    gpuPeak: gpuParts.length > 0 ? Math.max(0, ...gpuParts.map((p) => p.gpuPeak ?? 0)) : null,
    // Its own reading: how busy a GPU is and how much of its memory is in use come from separate files, and
    // either can be missing without the other. Counting a missing one as zero would understate the total
    vramPeak: vramParts.length > 0 ? Math.max(...vramParts.map((p) => p.vramPeak ?? 0)) : null,
    llmCpuMs: llmParts.length > 0 ? llmParts.reduce((sum, p) => sum + (p.llmCpuMs ?? 0), 0) : null,
    llmCpuAvg: llmParts.length > 0 && wallMs > 0 ? (llmParts.reduce((sum, p) => sum + (p.llmCpuMs ?? 0), 0) / wallMs) * 100 : null,
    llmRssPeak: llmParts.length > 0 ? Math.max(...llmParts.map((p) => p.llmRssPeak ?? 0)) : null,
    cores,
    samples: parts.reduce((sum, p) => sum + p.samples, 0),
  };
}
