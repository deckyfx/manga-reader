/**
 * The first start, as a real process: boot.ts with no settings and no terminal, in a folder of its own.
 *
 * The wizard has to stop before the server can listen on the same port, the boot has to carry on afterwards, and the
 * admin it collected has to exist once migrations have run — none of which shows inside one test process. So the
 * server is started as somebody would start it, its data in a scratch folder, and spoken to over its port. Nothing is
 * downloaded: the setups switch every model off, and a start on the defaults finds every download address dead (the
 * expert's overrides of where models come from point at a closed port), so it fails at once and carries on.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Subprocess } from "bun";

const SERVER = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "first-run-boot-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A free port: asked of the system, then given back for the server to take. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port ?? 0;
  await probe.stop(true);
  return port;
}

interface Started {
  proc: Subprocess<"ignore", "pipe", "pipe">;
  base: string;
  /** Everything it has printed so far. */
  output: () => string;
  /** Waits for its output to match, and answers the match. */
  waitFor: (pattern: RegExp, ms?: number) => Promise<RegExpMatchArray>;
}

const running: Started[] = [];
afterEach(async () => {
  for (const started of running.splice(0)) {
    started.proc.kill();
    await started.proc.exited;
  }
});

/** Starts boot.ts as a service would: no terminal, the data in `cwd/data`, on `port`. */
function boot(cwd: string, port: number, extra: Record<string, string> = {}): Started {
  const proc = Bun.spawn(["bun", `--config=${join(SERVER, "bunfig.toml")}`, join(SERVER, "src/boot.ts")], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: Bun.env.PATH ?? "",
      HOME: Bun.env.HOME ?? cwd,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(port),
      DATA_DIR: join(cwd, "data"),
      // Nothing downloaded: the boot is what is tested, not the models
      HF_ENDPOINT: "http://127.0.0.1:9",
      JITENDEX_ZIP_URL: "http://127.0.0.1:9/jitendex.zip",
      KUROMOJI_DICT_URL: "http://127.0.0.1:9/kuromoji",
      TEXT_SEG_MODEL_URL: "http://127.0.0.1:9/textseg.onnx",
      ...extra,
    },
  });
  let text = "";
  const read = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  };
  void read(proc.stdout);
  void read(proc.stderr);
  const started: Started = {
    proc,
    base: `http://127.0.0.1:${port}`,
    output: () => text,
    async waitFor(pattern, ms = 20_000) {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        const match = text.match(pattern);
        if (match) return match;
        if (proc.exitCode !== null) break;
        await Bun.sleep(50);
      }
      throw new Error(`never printed ${pattern}:\n${text}`);
    },
  };
  running.push(started);
  return started;
}

/** Waits until the real server answers its health (not the wizard's "setup"). */
async function serverUp(base: string, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok && (await res.json()).status !== "setup") return;
    } catch {
      // Not listening yet
    }
    await Bun.sleep(100);
  }
  throw new Error("the server never answered");
}

const json = (base: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

const signIn = (base: string, username: string, password: string): Promise<Response> =>
  json(base, "/auth/api/login", { username, password });

/** Every model switched off, as the setup's answer: the boot is what is tested, not the models. */
const NO_MODELS = { ocr: false, translate: false, dictionary: false, text_seg: false, inpaint: false, bubble: false };

describe("a first start with no terminal", () => {
  test("starts the wizard; its answers become the settings, then the server, then the admin", async () => {
    const cwd = join(scratch, "wizard");
    mkdirSync(cwd);
    const port = await freePort();
    const first = boot(cwd, port);

    // The key is printed plainly (a container's log shows it) and written for the owner alone
    // The whole line: output can arrive in pieces, and half a key is not the key
    const [, key] = await first.waitFor(/Setup key: (\S+)\n/);
    const keyFile = join(cwd, "data", "setup-key");
    expect(readFileSync(keyFile, "utf8").trim()).toBe(key!);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    await first.waitFor(new RegExp(`http://127\\.0\\.0\\.1:${port}/#key=${key}\\n`));
    // Nothing of the server's yet: no database, no logs
    expect(existsSync(join(cwd, "data", "ocr.db"))).toBe(false);
    expect(existsSync(join(cwd, "data", "logs"))).toBe(false);

    const answers = {
      admin: { username: "First", password: "the first admin's password" },
      ocr: "baberu",
      translator: "deepl",
      deeplKey: "a-deepl-key-for-the-test:fx",
      models: NO_MODELS,
      sfxLevel: "mild",
    };
    expect((await json(first.base, "/api/setup", answers, { "x-setup-key": "wrong" })).status).toBe(401);
    const done = await json(first.base, "/api/setup", answers, { "x-setup-key": key! });
    expect(done.status).toBe(200);

    await serverUp(first.base);
    // The admin exists and signs in with that password; the name is kept as accounts' names are, in lower case
    const signedIn = await signIn(first.base, "first", "the first admin's password");
    expect(signedIn.status).toBe(200);
    expect((await signIn(first.base, "first", "not the password")).status).toBe(401);
    // The rest of the answers are in Settings, kept as Settings keeps them: the key sealed, never sent back whole
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const settings = await (await fetch(`${first.base}/api/settings`, { headers: { cookie } })).json();
    expect(settings).toMatchObject({ ocr_engine: "baberu", preferred_translation_engine: "deepl", sfx_level: "mild", deepl_configured: true });
    expect(settings.values.DEEPL_API_KEY).toEqual({ value: "", source: "settings", secret: true, set: true, last4: "t:fx" });
    expect(settings.parts.ocr.enabled).toBe(false);
    const database = new (await import("bun:sqlite")).Database(join(cwd, "data", "ocr.db"), { readonly: true });
    const sealed = database.query("SELECT value FROM server_settings WHERE key = 'deepl_api_key'").get() as { value: string };
    database.close();
    expect(sealed.value).toStartWith("v1:");
    expect(sealed.value).not.toContain("a-deepl-key-for-the-test");
    // Setup is done: its key is gone, and /setup is closed
    expect(existsSync(keyFile)).toBe(false);
    expect((await json(first.base, "/auth/api/setup", { username: "second", password: "another long password", setup_key: key! })).status).toBe(409);

    // Where it listens is in .env beside it; nothing of the password is, nor the key, nor the reader chosen
    const written = readFileSync(join(cwd, ".env"), "utf8");
    expect(written).toContain(`DATA_DIR=${join(cwd, "data")}`);
    expect(written).not.toContain("OCR_ENGINE");
    expect(written).not.toContain("a-deepl-key-for-the-test");
    expect(written).not.toContain("the first admin's password");
    expect(written).not.toContain("argon2");
    expect(statSync(join(cwd, ".env")).mode & 0o777).toBe(0o600);

    // A second start is set up: no wizard, no key
    first.proc.kill();
    await first.proc.exited;
    const second = boot(cwd, port);
    await serverUp(second.base);
    expect(second.output()).not.toContain("Setup key");
    expect(existsSync(keyFile)).toBe(false);
    expect((await signIn(second.base, "first", "the first admin's password")).status).toBe(200);
  }, 60_000);
});

describe("settings but no admin: the fallback /setup", () => {
  test("needs the setup key the boot logged, which a restart replaces and the setup removes", async () => {
    const cwd = join(scratch, "fallback");
    mkdirSync(cwd);
    // An install from before, set up but without an account
    writeFileSync(join(cwd, ".env"), "OCR_ENGINE=hayai\n");
    const port = await freePort();
    const keyFile = join(cwd, "data", "setup-key");

    const first = boot(cwd, port);
    await serverUp(first.base);
    // The whole line (pino colours it, so a colour code may close it): half a key is not the key
    // eslint-disable-next-line no-control-regex -- pino colours its lines, and \x1b starts a colour code
    const [, firstKey] = await first.waitFor(/Setup key: (\S+) \(also in [^)]+\)(?:\x1b\[[0-9;]*m)*\n/);
    expect(first.output()).not.toContain("isn't set up yet");
    expect(readFileSync(keyFile, "utf8").trim()).toBe(firstKey!);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    first.proc.kill();
    await first.proc.exited;

    // Every start while there is no account makes a new key, and the old one stops working
    const second = boot(cwd, port);
    await serverUp(second.base);
    // eslint-disable-next-line no-control-regex -- pino colours its lines, and \x1b starts a colour code
    const [, key] = await second.waitFor(/Setup key: (\S+) \(also in [^)]+\)(?:\x1b\[[0-9;]*m)*\n/);
    expect(key).not.toBe(firstKey);
    // With a link to the page that carries it
    await second.waitFor(new RegExp(`http://127\\.0\\.0\\.1:${port}/setup#key=${key}\\n`));
    expect(readFileSync(keyFile, "utf8").trim()).toBe(key!);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);

    const account = { username: "keeper", password: "the keeper's password" };
    // Missing: the route doesn't take it at all
    const missing = await json(second.base, "/auth/api/setup", account);
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(missing.status).toBeLessThan(500);
    expect((await json(second.base, "/auth/api/setup", { ...account, setup_key: "wrong" })).status).toBe(403);
    expect((await json(second.base, "/auth/api/setup", { ...account, setup_key: firstKey! })).status).toBe(403);
    expect((await signIn(second.base, account.username, account.password)).status).toBe(401);

    expect((await json(second.base, "/auth/api/setup", { ...account, setup_key: key! })).status).toBe(200);
    expect(existsSync(keyFile)).toBe(false);
    expect((await signIn(second.base, account.username, account.password)).status).toBe(200);
    // And a second setup is refused, key or no key
    expect((await json(second.base, "/auth/api/setup", { username: "other", password: "another long password", setup_key: key! })).status).toBe(409);
  }, 60_000);
});

describe("a first start on a socket", () => {
  test("the setup is on the socket the server will use, and hands it over", async () => {
    const cwd = join(scratch, "socket");
    mkdirSync(cwd);
    const socket = join(cwd, "server.sock");
    const started = boot(cwd, await freePort(), { SOCKET_PATH: socket });
    const [, key] = await started.waitFor(/Setup key: (\S+)\n/);
    expect(started.output()).toContain(`It listens on the socket ${socket}`);
    const over = (path: string, init: RequestInit = {}): Promise<Response> => fetch(`http://localhost${path}`, { ...init, unix: socket });

    const session = await over("/api/setup/session", { method: "POST", headers: { "x-setup-key": key! } });
    expect(session.status).toBe(200);
    // Where it listens is the socket's business: not a question
    expect((await session.json()).asks).toEqual({ port: false, reachable: false });
    const answers = { admin: { username: "sock", password: "the socket admin's password" }, ocr: "hayai", translator: "local", models: NO_MODELS };
    const json = { "x-setup-key": key!, "content-type": "application/json" };
    expect((await over("/api/setup", { method: "POST", headers: json, body: JSON.stringify(answers) })).status).toBe(200);

    const until = Date.now() + 20_000;
    let status = "";
    while (Date.now() < until) {
      try {
        status = (await (await over("/health")).json()).status;
        if (status !== "setup") break;
      } catch {
        // Between the wizard and the server
      }
      await Bun.sleep(100);
    }
    expect(["ready", "degraded"]).toContain(status);
    const credentials = JSON.stringify({ username: "sock", password: "the socket admin's password" });
    expect((await over("/auth/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: credentials })).status).toBe(200);
  }, 60_000);
});

describe("a first start told to skip the setup", () => {
  test("starts on its defaults straight away, and offers the keyed /setup for the admin", async () => {
    const cwd = join(scratch, "skipped");
    mkdirSync(cwd);
    const started = boot(cwd, await freePort(), { MANGA_READER_SETUP: "skip" });
    await serverUp(started.base);
    expect(started.output()).not.toContain("isn't set up yet");
    expect(existsSync(join(cwd, ".env"))).toBe(false);
    // eslint-disable-next-line no-control-regex -- pino colours its lines, and \x1b starts a colour code
    const [, key] = await started.waitFor(/Setup key: (\S+) \(also in [^)]+\)(?:\x1b\[[0-9;]*m)*\n/);
    const account = { username: "scripted", password: "the scripted admin's password" };
    expect((await json(started.base, "/auth/api/setup", { ...account, setup_key: key! })).status).toBe(200);
    expect((await signIn(started.base, account.username, account.password)).status).toBe(200);
  }, 60_000);
});
