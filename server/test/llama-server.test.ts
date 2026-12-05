/**
 * The process the server's own language model runs in: started when it is needed, gone when it isn't.
 *
 * The program here is a few lines of script that answer like llama-server does. What matters is whether its process is
 * there, so that is what is looked at — by asking the system, not the class.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transient, withRetry } from "@/lib/retry";
import { LlamaServer, type LlamaAddress } from "@/services/llama-server";

const dir = mkdtempSync(join(tmpdir(), "llama-server-"));
const program = join(dir, "fake-llama-server.ts");
writeFileSync(program, `
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
if (process.argv.includes("--broken")) { console.error("error: failed to load the model"); process.exit(3); }
if (process.argv.includes("--stubborn")) process.on("SIGTERM", () => {});
const ready = process.argv.includes("--slow") ? Infinity : Date.now() + 150;
const server = Bun.serve({ hostname: "127.0.0.1", port, fetch(request) {
  const { pathname } = new URL(request.url);
  if (pathname === "/health") return new Response("", { status: Date.now() < ready ? 503 : 200 });
  if (request.headers.get("authorization") !== "Bearer " + process.env.LLAMA_API_KEY) return new Response("", { status: 401 });
  // As a real one goes down: its connections first, and it a moment later
  if (pathname === "/v1/crash") { setTimeout(() => process.exit(1), 200); server.stop(true); return new Promise(() => {}); }
  return Response.json({ pid: process.pid, keys: Object.keys(process.env).filter((name) => /KEY/.test(name)) });
} });
`);

const servers: LlamaServer[] = [];
let spawned = 0;
function server(options: { idleMs?: number; args?: string[]; startTimeoutMs?: number; logFile?: string } = {}): LlamaServer {
  const made = new LlamaServer({
    command: () => {
      spawned++;
      return [process.execPath, program, ...(options.args ?? [])];
    },
    logFile: () => options.logFile ?? join(dir, "logs", "out.log"),
    idleMs: () => options.idleMs ?? 60_000,
    stopGraceMs: 200,
    ...(options.startTimeoutMs ? { startTimeoutMs: options.startTimeoutMs } : {}),
  });
  servers.push(made);
  return made;
}
afterEach(async () => {
  for (const made of servers.splice(0)) await made.stop();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Whether the system still has the process. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function until(condition: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("it never came to that");
    await Bun.sleep(10);
  }
}

const ask = async ({ url, key }: LlamaAddress, path = "/who"): Promise<{ pid: number; keys: string[] }> => {
  try {
    const response = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${key}` } });
    if (!response.ok) throw new Error(`answered ${response.status}`);
    return (await response.json()) as { pid: number; keys: string[] };
  } catch (err) {
    throw new Transient(String(err));
  }
};

describe("the language model's process", () => {
  test("starts with the first use, serves the next ones, and keeps strangers out", async () => {
    const llama = server();
    expect(llama.running).toBe(false);
    const [first, second] = await Promise.all([llama.use((at) => ask(at)), llama.use((at) => ask(at))]);
    expect(second.pid).toBe(first.pid);
    expect((await llama.use((at) => ask(at))).pid).toBe(first.pid);
    const refused = await llama.use(({ url }) => fetch(`${url}/who`));
    expect(refused.status).toBe(401);
  });

  test("is told its own key and none of this server's", async () => {
    Bun.env.A_TEST_API_KEY = "not its business";
    try {
      expect((await server().use((at) => ask(at))).keys).toEqual(["LLAMA_API_KEY"]);
    } finally {
      delete Bun.env.A_TEST_API_KEY;
    }
  });

  test("ends when nobody has used it for a while, and not while somebody does", async () => {
    const llama = server({ idleMs: 100 });
    const { pid } = await llama.use(async (at) => {
      const who = await ask(at);
      await Bun.sleep(300);
      expect(alive(who.pid)).toBe(true);
      return who;
    });
    await until(() => !alive(pid));
    // …and the next page has one again
    expect((await llama.use((at) => ask(at))).pid).not.toBe(pid);
  });

  test("isn't ended under one page because another is done, or because it was idle before", async () => {
    const llama = server({ idleMs: 250 });
    const { pid } = await llama.use((at) => ask(at));
    await Bun.sleep(100);
    const long = llama.use(async (at) => {
      await Bun.sleep(600);
      return ask(at);
    });
    await llama.use((at) => ask(at));
    expect((await long).pid).toBe(pid);
  });

  test("ends as soon as it isn't wanted, once the page it is on is done", async () => {
    const llama = server();
    const { pid } = await llama.use(async (at) => {
      const who = await ask(at);
      llama.release();
      await Bun.sleep(100);
      expect(alive(who.pid)).toBe(true);
      return who;
    });
    await until(() => !alive(pid));
    const { pid: again } = await llama.use((at) => ask(at));
    llama.release();
    await until(() => !alive(again));
  });

  test("that crashes is replaced on the next try", async () => {
    const llama = server();
    const { pid } = await llama.use((at) => ask(at));
    let tries = 0;
    const after = await withRetry(() => llama.use((at) => ask(at, ++tries === 1 ? "/crash" : "/who")), { baseMs: 1 });
    expect(tries).toBe(2);
    expect(after.pid).not.toBe(pid);
    expect(alive(pid)).toBe(false);
  });

  test("that can't start says why, and leaves nothing running", async () => {
    const broken = server({ args: ["--broken"] });
    await expect(broken.use((at) => ask(at))).rejects.toThrow(/ended while starting \(exit code 3\).*failed to load the model/);
    expect(broken.running).toBe(false);
    const slow = server({ args: ["--slow"], startTimeoutMs: 400 });
    await expect(slow.use((at) => ask(at))).rejects.toThrow(/too long to load/);
    await until(() => !slow.running);
    const absent = new LlamaServer({ command: () => [join(dir, "not-there")], logFile: () => join(dir, "out.log"), idleMs: () => 1_000 });
    await expect(absent.use((at) => ask(at))).rejects.toThrow(/couldn't be started/);
  });

  test("that couldn't start is tried again on the next use, once what was in the way is gone", async () => {
    // A file where its log folder should be
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "");
    const llama = server({ logFile: join(blocked, "out.log") });
    await expect(llama.use((at) => ask(at))).rejects.toThrow(/ENOTDIR|not a directory|EEXIST/i);
    rmSync(blocked);
    expect((await llama.use((at) => ask(at))).pid).toBeGreaterThan(0);
  });

  test("stopped while it is still starting starts nothing", async () => {
    for (const end of ["stop", "kill"] as const) {
      const llama = server();
      const before = spawned;
      const using = llama.use((at) => ask(at));
      if (end === "stop") await llama.stop();
      else llama.kill();
      await expect(using).rejects.toThrow(/stopped before it started/);
      expect(spawned).toBe(before);
      expect(llama.running).toBe(false);
    }
  });

  test("is gone when stopping it is over, even one that doesn't listen", async () => {
    const llama = server({ args: ["--stubborn"] });
    const { pid } = await llama.use((at) => ask(at));
    await llama.stop();
    expect(alive(pid)).toBe(false);
  });

  test("doesn't outlive the server", async () => {
    // A server of its own that starts one and then shuts down the way src/index.ts does
    const note = join(dir, "pid");
    const script = join(dir, "dying-server.ts");
    writeFileSync(script, `
      import { LlamaServer } from ${JSON.stringify(join(import.meta.dir, "../src/services/llama-server.ts"))};
      const llama = new LlamaServer({ command: () => ${JSON.stringify([process.execPath, program])}, logFile: () => ${JSON.stringify(join(dir, "dying.log"))}, idleMs: () => 60_000 });
      const who = await llama.use(async ({ url, key }) => (await fetch(url + "/who", { headers: { authorization: "Bearer " + key } })).json());
      await Bun.write(${JSON.stringify(note)}, String(who.pid));
      process.on("SIGTERM", () => process.exit(0));
      setInterval(() => {}, 1000);
    `);
    const parent = Bun.spawn([process.execPath, script], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DATA_DIR: dir }, stdout: "ignore", stderr: "ignore" });
    await until(() => existsSync(note) && readFileSync(note, "utf8") !== "", 15_000);
    const pid = Number(readFileSync(note, "utf8"));
    expect(alive(pid)).toBe(true);
    parent.kill("SIGTERM");
    expect(await parent.exited).toBe(0);
    await until(() => !alive(pid));
  }, 20_000);

  test("is not left to a hot reload: the module run again ends the one before it", async () => {
    const { llamaServer } = await import("@/services/llama-server");
    const ended = spyOn(llamaServer, "kill");
    const again = (await import(`${join(import.meta.dir, "../src/services/llama-server.ts")}?again`)) as { llamaServer: LlamaServer };
    expect(again.llamaServer).not.toBe(llamaServer);
    expect(ended).toHaveBeenCalledTimes(1);
    ended.mockRestore();
  });
});
