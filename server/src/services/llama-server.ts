/**
 * The server's own language model, in a process of its own: llama.cpp's `llama-server`, spoken to over HTTP on loopback.
 *
 * A process rather than a library, because of what it holds. The model is gigabytes, and the only sure way to give them
 * back is for their owner to end; one that runs out of memory, or crashes in a graphics driver, takes itself down and not
 * the server. It is started by the first page that needs it and stopped when none has for a while, so a server that
 * translates with it only holds it while it does.
 */
import { openSync, closeSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { env } from "@/env";
import { runtime } from "@/runtime-config";
import { childLogger } from "@/lib/logger";
import { Transient } from "@/lib/retry";
import { watchCompanion } from "@/lib/resource-probe";
import { devicesFrom, llamaServerPath, llmModelPath, type LlamaListedDevice } from "@/services/llm-files";

const log = childLogger("llama-server");

/** The tokens a request and its answer may take together; a page with the ones before it needs about half. */
export const CONTEXT_TOKENS = 16_384;

/** Reading gigabytes off a slow disk into memory takes a while, and says nothing until it is done. */
const START_TIMEOUT_MS = 180_000;
const HEALTH_EVERY_MS = 250;
/** How long after a broken connection its process is expected to turn out to have ended. */
const EXIT_NOTICE_MS = 500;
const STOP_GRACE_MS = 5_000;

/** Where to reach it, while it runs. */
export interface LlamaAddress {
  /** The base of its OpenAI-compatible API. */
  url: string;
  key: string;
}

export interface LlamaServerOptions {
  /** The command, all but the address. Asked for at each start, since the settings can have changed. */
  command: () => string[];
  /** What it prints goes here, from scratch each time. */
  logFile: () => string;
  /** The devices it can use, asked before each start; none when not asked. */
  devices?: () => Promise<LlamaListedDevice[]>;
  idleMs: () => number;
  startTimeoutMs?: number;
  /** How long it gets to end by itself before it is ended. */
  stopGraceMs?: number;
}

/** What llama.cpp said about the hardware when it last loaded the model. */
export interface LlamaDevice {
  /** The GPU it used, as it names it; null when it ran on the processor alone. */
  gpu: string | null;
  /** How many of the model's layers went to the GPU, as `offloaded/total`; null when it didn't say. */
  offloaded: string | null;
  checkedAt: string;
}

/**
 * What a start ran on: the device llama.cpp says it used (`using device Vulkan0 (AMD Radeon …)`) or, as this build says
 * nothing of it at its usual verbosity, the first it listed, where `--gpu-layers 99` puts every layer it can; and how
 * many it offloaded, when it says (`offloaded 41/41 layers to GPU`). With no device listed — no GPU, or a container
 * without /dev/dri — it ran on the processor alone.
 */
export function deviceFrom(log: string, devices: readonly LlamaListedDevice[], at = new Date()): LlamaDevice {
  const offloaded = /offloaded (\d+\/\d+) layers to GPU/.exec(log)?.[1] ?? null;
  // The name may hold parentheses of its own ("AMD Radeon Graphics (RADV PHOENIX)"), and may be followed by the
  // device's PCI address in parentheses of its own ("(0000:c5:00.0)"), which is no part of it, then " - 17660 MiB free"
  const named = /using device \S+ \((.+?)\)(?: \([0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]\))?(?: - .*)?$/im.exec(log)?.[1] ?? devices[0]?.name ?? null;
  const used = offloaded === null ? named !== null : !offloaded.startsWith("0/");
  return { gpu: used ? named : null, offloaded, checkedAt: at.toISOString() };
}

/** The devices this llama.cpp can use, asked of it; none when it can't say (it isn't there, or it failed). */
export async function listDevices(program: string): Promise<LlamaListedDevice[]> {
  try {
    const child = Bun.spawn([program, "--list-devices"], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: harmless(process.env) });
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    clearTimeout(timer);
    return devicesFrom(`${out}\n${err}`);
  } catch {
    return [];
  }
}

/** One start of the program. */
interface Run {
  process: Bun.Subprocess;
  address: LlamaAddress;
}

export class LlamaServer {
  /** The run in use, or being started. Forgotten the moment its process ends, so the next use starts another. */
  private current: Promise<Run> | null = null;
  /** The processes that haven't ended, which is what there is to end when the server does. */
  private readonly alive = new Set<Bun.Subprocess>();
  private users = 0;
  /** Whether it should end as soon as nobody uses it, rather than after a while. */
  private unwanted = false;
  /** Moved on by every stop, so that a start still finding its port knows it was given up on. */
  private generation = 0;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private readonly atExit = (): void => this.kill();
  private lastDevice: LlamaDevice | null = null;

  constructor(private readonly options: LlamaServerOptions) {}

  /** Whether a process of it exists. */
  get running(): boolean {
    return this.alive.size > 0;
  }

  /** The process id of the one running, for the resource monitor; null when none is. */
  get pid(): number | null {
    for (const child of this.alive) if (child.exitCode === null && child.signalCode === null) return child.pid;
    return null;
  }

  /** What it said about the hardware at its last start; null before it has started. */
  get device(): LlamaDevice | null {
    return this.lastDevice;
  }

  /**
   * Runs `task` with the server up, starting it when it isn't. It stays up while a task uses it and for a while after.
   *
   * A task that fails because the process did should throw a {@link Transient}: using it again then starts another.
   */
  async use<T>(task: (address: LlamaAddress) => Promise<T>): Promise<T> {
    clearTimeout(this.idle);
    this.users++;
    this.unwanted = false;
    let run: Run | undefined;
    try {
      this.current ??= this.start();
      run = await this.current;
      return await task(run.address);
    } catch (err) {
      // A broken connection is heard of before the process it broke with is: wait for that, or the next try gets it again
      if (run && err instanceof Transient) await Promise.race([run.process.exited, Bun.sleep(EXIT_NOTICE_MS)]);
      throw err;
    } finally {
      this.users--;
      if (this.users === 0) this.rest();
    }
  }

  /** Nobody is to use it any more: it ends now, or as soon as the task using it is done. */
  release(): void {
    this.unwanted = true;
    if (this.users === 0) this.rest();
  }

  /** Ends it and waits until it has. */
  async stop(): Promise<void> {
    clearTimeout(this.idle);
    this.generation++;
    this.current = null;
    await Promise.all([...this.alive].map(async (child) => {
      child.kill();
      const stubborn = setTimeout(() => child.kill("SIGKILL"), this.options.stopGraceMs ?? STOP_GRACE_MS);
      await child.exited;
      clearTimeout(stubborn);
    }));
  }

  /** Ends it without waiting: for a server that is itself ending, where nothing that waits would be waited for. */
  kill(): void {
    clearTimeout(this.idle);
    this.generation++;
    this.current = null;
    for (const child of this.alive) child.kill("SIGKILL");
  }

  private rest(): void {
    clearTimeout(this.idle);
    if (!this.running) return;
    this.idle = setTimeout(() => {
      log.info("The language model has nothing to translate: it gives its memory back");
      void this.stop();
    }, this.unwanted ? 0 : this.options.idleMs());
    // Waiting for it is no reason for a command-line run to go on
    this.idle.unref();
  }

  /**
   * Starts a run. One that fails, or is given up on, is forgotten — unless another has replaced it by then, which it
   * mustn't undo — so the next use tries again rather than being handed the same failure.
   */
  private start(): Promise<Run> {
    const generation = this.generation;
    const attempt: Promise<Run> = this.launch(
      () => generation === this.generation,
      () => this.current === attempt,
    ).catch((err: unknown) => {
      if (this.current === attempt) this.current = null;
      throw err;
    });
    return attempt;
  }

  private async launch(wanted: () => boolean, inUse: () => boolean): Promise<Run> {
    const began = Date.now();
    const devices = (await this.options.devices?.()) ?? [];
    const port = await freePort();
    // Stopped while a port was being found: there is nothing to end yet, so it is this start's to not begin
    if (!wanted()) throw new Error("The language model was stopped before it started");
    // Anybody on this machine can reach a loopback port. The key keeps the model to this server, and is passed in the
    // environment because the command line is there for everybody to read
    const key = crypto.randomUUID();
    const logFile = this.options.logFile();
    mkdirSync(dirname(logFile), { recursive: true });
    const output = openSync(logFile, "w");
    let child: Bun.Subprocess;
    try {
      child = Bun.spawn([...this.options.command(), "--host", "127.0.0.1", "--port", String(port)], {
        env: { ...harmless(process.env), LLAMA_API_KEY: key },
        stdin: "ignore",
        stdout: output,
        stderr: output,
      });
    } catch (err) {
      throw new Error(`The language model couldn't be started: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    } finally {
      closeSync(output);
    }
    if (this.alive.size === 0) process.on("exit", this.atExit);
    this.alive.add(child);
    let loaded = false;
    void child.exited.then((code) => {
      this.alive.delete(child);
      if (this.alive.size === 0) process.off("exit", this.atExit);
      // One that didn't get this far is reported by whoever is waiting for it
      if (!loaded || !inUse()) return;
      // Nobody asked it to end. Whoever is using it finds out by its request failing, and tries again with a new one
      this.current = null;
      log.warn({ code, signal: child.signalCode, logFile }, "The language model ended by itself; the next page starts it again");
    });

    const address: LlamaAddress = { url: `http://127.0.0.1:${port}/v1`, key };
    try {
      await this.answers(child, port, logFile);
    } catch (err) {
      child.kill("SIGKILL");
      throw err;
    }
    loaded = true;
    this.lastDevice = deviceFrom(readLog(logFile), devices);
    log.info(
      { pid: child.pid, port, gpu: this.lastDevice.gpu, offloaded: this.lastDevice.offloaded },
      `The language model is loaded (${((Date.now() - began) / 1000).toFixed(1)}s) ${this.lastDevice.gpu ? `on ${this.lastDevice.gpu}` : "on the processor"}`,
    );
    return { process: child, address };
  }

  /** Waits until it has loaded the model, which is when its /health stops answering 503. */
  private async answers(child: Bun.Subprocess, port: number, logFile: string): Promise<void> {
    const deadline = Date.now() + (this.options.startTimeoutMs ?? START_TIMEOUT_MS);
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        const said = tail(logFile);
        const message = `The language model ended while starting (${child.signalCode ?? `exit code ${child.exitCode}`})${said ? `: ${said}` : ""}`;
        throw /address already in use|couldn't bind/i.test(said) ? new Transient(message) : new Error(message);
      }
      const up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.ok, () => false);
      if (up) return;
      if (Date.now() > deadline) throw new Error(`The language model took too long to load; what it said is in ${logFile}`);
      await Bun.sleep(HEALTH_EVERY_MS);
    }
  }
}

/** The environment without what is nobody else's business: this server's keys have nothing to do with a model. */
const harmless = (all: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(all).filter(([name]) => !/KEY|SECRET|TOKEN|PASSWORD/i.test(name)));

/** A port nobody is using: one the system hands out, let go again. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** What it has written to its log, or nothing when that can't be read. */
function readLog(logFile: string): string {
  try {
    return readFileSync(logFile, "utf8");
  } catch {
    return "";
  }
}

/** The last thing it said that looks like a reason. */
function tail(logFile: string): string {
  try {
    const lines = readFileSync(logFile, "utf8").trim().split("\n");
    return (lines.findLast((line) => /error|fail/i.test(line)) ?? lines.at(-1) ?? "").trim().slice(-300);
  } catch {
    return "";
  }
}

const command = (): string[] => [
  llamaServerPath(),
  "--model", llmModelPath(),
  "--ctx-size", String(CONTEXT_TOKENS),
  // One page at a time: a second place would halve the context
  "--parallel", "1",
  // As much of it on the GPU as fits; on a machine without one this changes nothing
  "--gpu-layers", "99",
  "--no-ui", "--offline",
  // The model can reason before it answers, which takes far longer and didn't translate better
  "--jinja", "--chat-template-kwargs", '{"enable_thinking":false}',
  // For the one case nothing here can see to, this server being killed outright: left behind, it still lets go of the model
  "--sleep-idle-seconds", String(Math.ceil(runtime.LLM_IDLE_MINUTES * 60) + 60),
];

/** What the server's own language model said about the hardware at its last start, for Settings and the monitor. */
export const llmProcessInfo = (): LlamaDevice | null => llamaServer.device;

/** `bun --hot` runs every module again in the same process, where the one before is still holding its child. */
const holder = globalThis as typeof globalThis & { __mangaReaderLlamaServer?: LlamaServer };
holder.__mangaReaderLlamaServer?.kill();

/** The one this server uses. */
export const llamaServer = new LlamaServer({
  command,
  logFile: () => join(env.DATA_DIR, "logs", "llama-server.log"),
  devices: () => listDevices(llamaServerPath()),
  idleMs: () => runtime.LLM_IDLE_MINUTES * 60_000,
});
holder.__mangaReaderLlamaServer = llamaServer;
// The resource monitor and the stage logs count its process beside the server's own
watchCompanion(() => llamaServer.pid);
