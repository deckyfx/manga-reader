/**
 * The setup wizard's server on its own, on a port of its own: the page, the setup key on every request, the answers,
 * and that it finishes once and only once.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readWizardBody, startSetupWizard, type SetupWizard, type WizardOptions } from "@/setup/wizard-server";
import type { Settings } from "@/setup/settings-file";

const KEY = "the-right-setup-key-0123456789abcdef";

const info: WizardOptions["info"] = {
  container: false,
  dataDir: "/srv/manga/data",
  databasePath: "/srv/manga/data/ocr.db",
  settingsPath: "/srv/manga/.env",
  asks: { port: true, reachable: true },
  fixedListen: [],
  defaults: { port: "3579", ocr: "hayai", sugoiUrl: "http://127.0.0.1:14366", llmLocalModel: "index-translate-9b", sfxLevel: "moderate" },
};

const good = {
  admin: { username: "admin", password: "a long enough password" },
  port: "4000",
  reachable: false,
  ocr: "hayai",
  translator: "deepl",
  deeplKey: "abc:fx",
  llmUrl: "http://127.0.0.1:11434/v1",
  llmKey: "an-llm-key-0123",
  models: { text_seg: false, inpaint: false, bubble: false },
  sfxLevel: "aggressive",
};

let wizard: SetupWizard | null = null;
let saved: Settings[] = [];
let kept: Record<string, string>[] = [];
afterEach(async () => {
  await wizard?.stop();
  wizard = null;
  saved = [];
  kept = [];
});

function start(overrides: Partial<WizardOptions> = {}): SetupWizard {
  wizard = startSetupWizard({
    hostname: "127.0.0.1",
    port: 0,
    setupKey: KEY,
    info,
    save: async (settings, choices) => {
      saved.push(settings);
      kept.push(choices);
    },
    ...overrides,
  });
  return wizard;
}

const post = (w: SetupWizard, path: string, body: unknown, key?: string): Promise<Response> =>
  fetch(new URL(path, w.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...(key === undefined ? {} : { "x-setup-key": key }) },
    body: JSON.stringify(body),
  });

describe("the setup wizard", () => {
  test("serves its page on any path, embedded, with nothing to fetch beyond itself", async () => {
    const w = start();
    expect(w.port).toBeGreaterThan(0);
    for (const path of ["/", "/login", "/setup"]) {
      const res = await fetch(new URL(path, w.url));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const page = await res.text();
      expect(page).toContain("Setup key");
      expect(page).not.toMatch(/<script[^>]+src=|<link[^>]+href=/);
      // The page itself never carries the key
      expect(page).not.toContain(KEY);
    }
    expect(w.url).toBe(`http://127.0.0.1:${w.port}/`);
  });

  test("answers its health as the wizard, not the server", async () => {
    const res = await fetch(new URL("/health", start().url));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "setup" });
  });

  test("a missing or wrong setup key is refused, before anything is read", async () => {
    const w = start();
    for (const key of [undefined, "", "wrong", `${KEY}x`]) {
      expect((await post(w, "/api/setup/session", {}, key)).status).toBe(401);
      expect((await post(w, "/api/setup", good, key)).status).toBe(401);
    }
    expect(saved).toEqual([]);
  });

  test("the right one opens the questions: where things will live, and what to ask", async () => {
    const res = await post(start(), "/api/setup/session", {}, KEY);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ databasePath: "/srv/manga/data/ocr.db", asks: { port: true, reachable: true } });
    expect(body.translators.map((choice: { value: string }) => choice.value)).toEqual(["local", "deepl", "sugoi", "llm", "auto"]);
    // Everything the steps offer comes from the server, so the page and Settings can't offer different things
    expect(body.ocrs.map((choice: { value: string }) => choice.value).sort()).toEqual(["baberu", "charspot", "hayai", "manga-ocr"]);
    expect(body.llmModels.map((choice: { value: string }) => choice.value)).toEqual(["index-translate-9b"]);
    expect(body.sfxLevels.map((choice: { value: string }) => choice.value)).toEqual(["off", "mild", "moderate", "aggressive"]);
    expect(body.models.map((model: { part: string }) => model.part).sort()).toEqual(["bubble", "dictionary", "inpaint", "ocr", "text_seg", "translate"]);
    // …and which step asks what, for a problem found after the page moved on
    expect(body.steps).toMatchObject({ username: 1, port: 1, ocr: 2, deeplKey: 3, llmUrl: 3, sfxLevel: 4 });
  });

  test("wrong answers are named, and nothing is saved", async () => {
    const w = start();
    const res = await post(w, "/api/setup", { ...good, admin: { username: "a b", password: "short" }, deeplKey: "", port: "0", llmUrl: "localhost:11434", sfxLevel: "most" }, KEY);
    expect(res.status).toBe(400);
    expect(Object.keys((await res.json()).problems).sort()).toEqual(["deeplKey", "llmUrl", "password", "port", "sfxLevel", "username"]);
    expect(saved).toEqual([]);
  });

  test("the page is five steps, with the setup key carried through and every answer's field on its step", async () => {
    const page = await (await fetch(start().url)).text();
    const steps = [...page.matchAll(/class="step" data-step="(\d)" data-title="([^"]+)"/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(steps).toEqual(["1 Admin account", "2 Reading", "3 Translation", "4 Models", "5 Review"]);
    // Each field the server can name a problem for is on the step the server says asks it
    const stepOf = (id: string): number => {
      const at = page.indexOf(`id="${id}"`);
      const before = [...page.slice(0, at).matchAll(/data-step="(\d)"/g)];
      return Number(before.at(-1)?.[1]);
    };
    const fields: Record<string, string> = { username: "username", port: "port", ocr: "ocrs", deeplKey: "deepl-key", sugoiUrl: "sugoi-url", llmUrl: "llm-url", llmKey: "llm-key", llmLocalModel: "llm-local", sfxLevel: "sfx" };
    const { ANSWER_STEPS } = await import("@/setup/answers");
    for (const [answer, id] of Object.entries(fields)) expect(stepOf(id)).toBe(ANSWER_STEPS[answer]!);
    // The key is asked once and kept in the page, never put in it
    expect(page).not.toContain(KEY);
  });

  test("right answers save the settings, hold the account with its password hashed, and finish it — once", async () => {
    const w = start();
    const res = await post(w, "/api/setup", good, KEY);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, port: 4000 });

    const result = await w.finished;
    // Where it listens is the file's; the rest goes to Settings once the database exists, never to the file
    expect(result.settings).toEqual({ PORT: "4000", HOST: "127.0.0.1" });
    expect(result.choices).toMatchObject({
      PREFERRED_TRANSLATION_ENGINE: "deepl", DEEPL_API_KEY: "abc:fx", OCR_ENGINE: "hayai", LLM_URL: "http://127.0.0.1:11434/v1", LLM_API_KEY: "an-llm-key-0123",
      SFX_LEVEL: "aggressive", TEXT_SEG_MODEL_ENABLED: "false", OCR_MODEL_ENABLED: "true",
    });
    expect(result.admin.username).toBe("admin");
    expect(await Bun.password.verify("a long enough password", result.admin.passwordHash)).toBe(true);
    // Neither the password nor its hash is a setting
    expect(saved).toHaveLength(1);
    const written = JSON.stringify(saved[0]);
    expect(written).not.toContain("a long enough password");
    expect(written).not.toContain(result.admin.passwordHash);
    // The choices were handed to the save, which keeps them in Settings, before the wizard said it was done
    expect(kept).toEqual([result.choices]);
    // Nor is a key
    expect(written).not.toContain("abc:fx");
    expect(written).not.toContain("an-llm-key-0123");

    // A second setup, with the right key and good answers, is refused
    expect((await post(w, "/api/setup", { ...good, admin: { username: "other", password: "another long password" } }, KEY)).status).toBe(409);
    expect((await post(w, "/api/setup/session", {}, KEY)).status).toBe(409);
    expect(saved).toHaveLength(1);
  });

  test("two at once make one admin", async () => {
    const w = start();
    const answers = await Promise.all([
      post(w, "/api/setup", good, KEY),
      post(w, "/api/setup", { ...good, admin: { username: "second", password: "another long password" } }, KEY),
    ]);
    expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(saved).toHaveLength(1);
  });

  test("one whose answers were still arriving when another finished is refused", async () => {
    const w = start();
    // The slow one is let in (its key is right, nothing is finished yet), then its body is held back until the other
    // has finished: the check made before the body was read no longer holds by the time it has been
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        await released;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ ...good, admin: { username: "slow", password: "another long password" } })));
        controller.close();
      },
    });
    const slow = fetch(new URL("/api/setup", w.url), {
      method: "POST",
      headers: { "content-type": "application/json", "x-setup-key": KEY },
      body: slowBody,
    });
    await Bun.sleep(100);
    expect((await post(w, "/api/setup", good, KEY)).status).toBe(200);
    release();
    expect((await slow).status).toBe(409);
    expect(saved).toHaveLength(1);
    expect((await w.finished).admin.username).toBe("admin");
  });

  test("a setting that couldn't be saved leaves it open to try again", async () => {
    let fail = true;
    const w = start({
      save: async (settings) => {
        if (fail) throw new Error("disk full");
        saved.push(settings);
      },
    });
    const first = await post(w, "/api/setup", good, KEY);
    expect(first.status).toBe(500);
    expect((await first.json()).error).toContain("disk full");
    fail = false;
    expect((await post(w, "/api/setup", good, KEY)).status).toBe(200);
    expect(saved).toHaveLength(1);
  });

  test("the page is sent to another port only when the port was asked and changed", async () => {
    // Asked, and left as it was: the page stays where it is (behind a published port, that is the right address)
    let w = start();
    expect(await (await post(w, "/api/setup", { ...good, port: info.defaults.port }, KEY)).json()).toEqual({ ok: true, port: null });
    await w.stop();
    // Not asked (compose fixes it): whatever the request says, no port
    w = start({ info: { ...info, asks: { port: false, reachable: false } } });
    expect(await (await post(w, "/api/setup", { ...good, port: "8080" }, KEY)).json()).toEqual({ ok: true, port: null });
    await w.stop();
    // Asked and changed: the new one, which a tab arriving afterwards is told too
    w = start();
    expect(await (await post(w, "/api/setup", good, KEY)).json()).toEqual({ ok: true, port: 4000 });
    const late = await post(w, "/api/setup/session", {}, KEY);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ state: "done", port: 4000 });
  });

  test("a setup still being saved is told apart from a finished one", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Said by the save itself, however long the password took to hash on this machine
    let saving: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      saving = resolve;
    });
    const w = start({
      save: async (settings) => {
        saving();
        await held;
        saved.push(settings);
      },
    });
    const first = post(w, "/api/setup", good, KEY);
    await started;
    const meanwhile = await post(w, "/api/setup/session", {}, KEY);
    expect(meanwhile.status).toBe(409);
    expect(await meanwhile.json()).toMatchObject({ state: "saving" });
    release();
    expect((await first).status).toBe(200);
    expect(await (await post(w, "/api/setup/session", {}, KEY)).json()).toMatchObject({ state: "done" });
  });

  test("on a socket, as the server will be, and gone from it when stopped", async () => {
    const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "wizard-socket-"));
    const socket = join(dir, "setup.sock");
    try {
      const w = start({ unix: socket });
      expect(w.url).toBe(`unix:${socket}`);
      const res = await fetch("http://localhost/api/setup/session", { unix: socket, method: "POST", headers: { "x-setup-key": KEY } });
      expect(res.status).toBe(200);
      await w.stop();
      wizard = null;
      // So the server that follows can listen there
      expect(existsSync(socket)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("questions the environment answered are not taken from the request", () => {
    const { answers } = readWizardBody({ ...good, port: "1", reachable: true }, { port: false, reachable: false });
    expect(answers.port).toBeUndefined();
    expect(answers.reachable).toBeUndefined();
    // And a body that isn't an object is no answers at all, not a fault
    expect(readWizardBody(null, { port: true, reachable: true }).username).toBe("");
  });

  test("stopped, it lets go of the port for the server that follows", async () => {
    const w = start();
    const port = w.port;
    await w.stop();
    wizard = null;
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    const next = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("server") });
    try {
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("server");
    } finally {
      await next.stop(true);
    }
  });
});
