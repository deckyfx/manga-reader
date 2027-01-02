/**
 * The runtime settings: engines, keys, addresses, timeouts and which models are switched on, kept in Settings
 * (`server_settings`) and nowhere else, changed by an admin while the server runs and used at once.
 *
 * No real DeepL, Sugoi or language model is ever asked: DeepL's address is answered by a stand-in for `fetch`, and the
 * others are servers in this process.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OCR_ENGINES } from "@/shared/model-pins";
import { db } from "@/db/index";
import { serverSettings } from "@/db/schema";
import { bootState } from "@/boot-state";
import { open } from "@/lib/secret-box";
import { heldSetting, holdSetting, RUNTIME_SETTING_NAMES, RUNTIME_SETTINGS, runtime, settingProblem, type RuntimeSettingName } from "@/runtime-config";
import { llamaServer } from "@/services/llama-server";
import { followSwitch } from "@/services/model-parts";
import { resolveTranslationEngine } from "@/services/translation-engine";
import { loadRuntimeSettings, saveRuntimeSettings, SettingsRefused } from "@/stores/settings-store";
import { call, signedIn } from "./harness";

/** What the server held before, put back after: the other test files share this process. */
const before = new Map(RUNTIME_SETTING_NAMES.map((name) => [name, heldSetting(name)] as const));
const clearRows = (): void => {
  db.delete(serverSettings).run();
};
afterAll(() => {
  clearRows();
  for (const [name, value] of before) holdSetting(name, value);
});
beforeEach(() => {
  clearRows();
  for (const name of RUNTIME_SETTING_NAMES) holdSetting(name, undefined);
});

/** The row behind a setting, as it is stored. */
const row = (name: RuntimeSettingName): string | undefined =>
  (db.select().from(serverSettings).all().find((r) => r.key === RUNTIME_SETTINGS[name].key))?.value;

describe("keeping them", () => {
  test("a value is checked, normalised, written, and used at once", async () => {
    expect(runtime.SUGOI_URL).toBe("");
    expect(await saveRuntimeSettings({ SUGOI_URL: " http://sugoi.lan:14366/ ", SUGOI_TIMEOUT_MS: "45000" })).toEqual(["SUGOI_URL", "SUGOI_TIMEOUT_MS"]);
    expect(runtime.SUGOI_URL).toBe("http://sugoi.lan:14366");
    expect(runtime.SUGOI_TIMEOUT_MS).toBe(45_000);
    expect(row("SUGOI_URL")).toBe("http://sugoi.lan:14366");
    // Saved again as it is, nothing changed
    expect(await saveRuntimeSettings({ SUGOI_URL: "http://sugoi.lan:14366" })).toEqual([]);
  });

  test("a restart reads them back; the environment has no say", async () => {
    await saveRuntimeSettings({ OCR_ENGINE: "baberu", PREFERRED_TRANSLATION_ENGINE: "sugoi", BUBBLE_MODEL_ENABLED: "true" });
    Bun.env.OCR_ENGINE = "manga-ocr";
    Bun.env.PREFERRED_TRANSLATION_ENGINE = "deepl";
    Bun.env.SUGOI_URL = "http://from-the-environment.lan";
    try {
      // Without a row, the default: never the environment's value
      expect(runtime.SUGOI_URL).toBe("");
      for (const name of RUNTIME_SETTING_NAMES) holdSetting(name, undefined);
      await loadRuntimeSettings();
      expect(runtime.OCR_ENGINE).toBe("baberu");
      expect(runtime.PREFERRED_TRANSLATION_ENGINE).toBe("sugoi");
      expect(runtime.BUBBLE_MODEL_ENABLED).toBe(true);
    } finally {
      delete Bun.env.OCR_ENGINE;
      delete Bun.env.PREFERRED_TRANSLATION_ENGINE;
      delete Bun.env.SUGOI_URL;
    }
  });

  test("a secret is sealed in its row and opened in memory", async () => {
    await saveRuntimeSettings({ DEEPL_API_KEY: "0123456789abcdef:fx", LLM_API_KEY: "sk-local-key-42" });
    expect(row("DEEPL_API_KEY")).toStartWith("v1:");
    expect(row("DEEPL_API_KEY")).not.toContain("0123456789abcdef");
    expect(open(row("DEEPL_API_KEY")!)).toBe("0123456789abcdef:fx");
    expect(runtime.DEEPL_API_KEY).toBe("0123456789abcdef:fx");
    holdSetting("DEEPL_API_KEY", undefined);
    await loadRuntimeSettings();
    expect(runtime.DEEPL_API_KEY).toBe("0123456789abcdef:fx");
  });

  test("a row that can't be opened is left out, not used sealed", async () => {
    db.insert(serverSettings).values({ key: RUNTIME_SETTINGS.DEEPL_API_KEY.key, value: "v1:AAAA:BBBB:CCCC" }).run();
    await loadRuntimeSettings();
    expect(runtime.DEEPL_API_KEY).toBe("");
  });

  test("clearing one takes its row away: none for a key, the default for the rest", async () => {
    await saveRuntimeSettings({ DEEPL_API_KEY: "0123456789abcdef:fx", MODEL_IDLE_MINUTES: "0" });
    expect(runtime.MODEL_IDLE_MINUTES).toBe(0);
    await saveRuntimeSettings({ DEEPL_API_KEY: "", MODEL_IDLE_MINUTES: "" });
    expect(row("DEEPL_API_KEY")).toBeUndefined();
    expect(runtime.DEEPL_API_KEY).toBe("");
    expect(runtime.MODEL_IDLE_MINUTES).toBe(10);
  });

  test("a wrong value is refused with what is wrong, and none of the changes land", async () => {
    const tries: [RuntimeSettingName, string][] = [
      ["SUGOI_URL", "localhost:14366"],
      ["SUGOI_URL", "ftp://sugoi.lan"],
      ["LLM_URL", "http://x.test/\nHOST=0.0.0.0"],
      ["DEEPL_API_KEY", "abc\tdef"],
      ["OCR_ENGINE", "tesseract"],
      ["SUGOI_TIMEOUT_MS", "0"],
      ["LLM_TIMEOUT_MS", "1.5"],
      ["OCR_MODEL_ENABLED", "yes"],
      ["LLM_LOCAL_MODEL", "gpt-9"],
    ];
    for (const [name, value] of tries) {
      expect(settingProblem(name, value)).toBeString();
      const refused = await saveRuntimeSettings({ OCR_ENGINE: "baberu", [name]: value }).catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(SettingsRefused);
      expect(Object.keys((refused as SettingsRefused).problems)).toEqual([name]);
    }
    expect(row("OCR_ENGINE")).toBeUndefined();
    expect(runtime.OCR_ENGINE).toBe("charspot");
  });
});

describe("Settings' routes", () => {
  test("show every setting with where it comes from, and a secret only as set and its last four", async () => {
    await saveRuntimeSettings({ DEEPL_API_KEY: "0123456789abcdef:fx", SUGOI_URL: "http://sugoi.lan" });
    const { cookie } = await signedIn("admin");
    const res = await call("GET", "/api/settings", undefined, { cookie });
    expect(res.status).toBe(200);
    expect(res.body.values.DEEPL_API_KEY).toEqual({ value: "", source: "settings", secret: true, set: true, last4: "f:fx" });
    expect(res.body.values.LLM_API_KEY).toEqual({ value: "", source: "default", secret: true, set: false, last4: null });
    expect(res.body.values.SUGOI_URL).toEqual({ value: "http://sugoi.lan", source: "settings", secret: false });
    expect(res.body.values.SUGOI_TIMEOUT_MS).toEqual({ value: "30000", source: "default", secret: false });
    // Nowhere in the answer, whole
    expect(JSON.stringify(res.body)).not.toContain("0123456789abcdef");
  });

  test("a short secret isn't given away by its last four", async () => {
    await saveRuntimeSettings({ LLM_API_KEY: "short-key" });
    const { cookie } = await signedIn("admin");
    expect((await call("GET", "/api/settings", undefined, { cookie })).body.values.LLM_API_KEY).toMatchObject({ set: true, last4: null });
  });

  test("anyone but an admin in a browser learns only that a key is set, not its last four", async () => {
    await saveRuntimeSettings({ DEEPL_API_KEY: "0123456789abcdef:fx" });
    const contributor = await signedIn("contributor");
    expect((await call("GET", "/api/settings", undefined, { cookie: contributor.cookie })).body.values.DEEPL_API_KEY).toMatchObject({ set: true, last4: null });
    // An admin's API key is a tool's, not the admin at a browser
    const admin = await signedIn("admin");
    const { body: key } = await call<{ key: string }>("POST", "/auth/api/keys", { name: "a tool" }, { cookie: admin.cookie });
    const viaKey = await call("GET", "/api/settings", undefined, { key: key.key });
    expect(viaKey.status).toBe(200);
    expect(viaKey.body.values.DEEPL_API_KEY).toMatchObject({ set: true, last4: null });
    expect(JSON.stringify(viaKey.body)).not.toContain("f:fx");
  });

  test("are an admin's to change, in a browser; a contributor and an admin's API key are refused", async () => {
    const { cookie } = await signedIn("contributor");
    expect((await call("PATCH", "/api/settings/runtime", { SUGOI_URL: "http://x.lan" }, { cookie })).status).toBe(403);
    expect((await call("POST", "/api/settings/runtime/test", { backend: "sugoi" }, { cookie })).status).toBe(403);
    const admin = await signedIn("admin");
    const { body: key } = await call<{ key: string }>("POST", "/auth/api/keys", { name: "a tool" }, { cookie: admin.cookie });
    expect((await call("PATCH", "/api/settings/runtime", { SUGOI_URL: "http://x.lan" }, { key: key.key })).status).toBe(403);
    expect(runtime.SUGOI_URL).toBe("");
  });

  test("a change answers the settings as they are now; a wrong one is refused by name", async () => {
    const { cookie } = await signedIn("admin");
    const done = await call("PATCH", "/api/settings/runtime", { SUGOI_URL: "http://sugoi.lan/", DEEPL_API_KEY: "0123456789abcdef:fx" }, { cookie });
    expect(done.status).toBe(200);
    expect(done.body.values.SUGOI_URL.value).toBe("http://sugoi.lan");
    expect(done.body.sugoi_configured).toBe(true);
    expect(JSON.stringify(done.body)).not.toContain("0123456789abcdef");
    const refused = await call("PATCH", "/api/settings/runtime", { SUGOI_URL: "sugoi.lan", NOT_A_SETTING: "x" }, { cookie });
    expect(refused.status).toBe(400);
    expect(Object.keys(refused.body.problems).sort()).toEqual(["NOT_A_SETTING", "SUGOI_URL"]);
    expect(runtime.SUGOI_URL).toBe("http://sugoi.lan");
  });

  test("the engine in use follows a key or an address the moment it is saved", async () => {
    const { cookie } = await signedIn("admin");
    holdSetting("PREFERRED_TRANSLATION_ENGINE", "auto");
    expect(resolveTranslationEngine()).toBe("local");
    await call("PATCH", "/api/settings/runtime", { DEEPL_API_KEY: "0123456789abcdef:fx" }, { cookie });
    expect(resolveTranslationEngine()).toBe("deepl");
    await call("PATCH", "/api/settings/runtime", { SUGOI_URL: "http://sugoi.lan" }, { cookie });
    expect(resolveTranslationEngine()).toBe("sugoi");
    await call("PATCH", "/api/settings/runtime", { SUGOI_URL: "", DEEPL_API_KEY: "" }, { cookie });
    expect(resolveTranslationEngine()).toBe("local");
  });

  test("each engine says whether it can be chosen, and why not", async () => {
    const { cookie } = await signedIn("admin");
    const states = async () => Object.fromEntries(
      ((await call("GET", "/api/settings", undefined, { cookie })).body.translation_engines as { value: string; available: boolean; detail: string }[])
        .map((engine) => [engine.value, engine]),
    );
    let now = await states();
    expect(now.auto.available).toBe(true);
    expect(now.deepl).toMatchObject({ available: false, detail: expect.stringContaining("DeepL API key") });
    expect(now.sugoi).toMatchObject({ available: false, detail: expect.stringContaining("address") });
    await saveRuntimeSettings({ DEEPL_API_KEY: "0123456789abcdef:fx", TRANSLATE_MODEL_ENABLED: "false" });
    now = await states();
    expect(now.deepl.available).toBe(true);
    expect(now.local).toMatchObject({ available: false, detail: expect.stringContaining("Switched off") });
  });

  test("a new language-model address, or another model of its own, lets the running one go", async () => {
    const { cookie } = await signedIn("admin");
    const release = spyOn(llamaServer, "release");
    try {
      await call("PATCH", "/api/settings/runtime", { SFX_LEVEL: "mild" }, { cookie });
      expect(release).not.toHaveBeenCalled();
      await call("PATCH", "/api/settings/runtime", { LLM_URL: "http://127.0.0.1:11434/v1" }, { cookie });
      expect(release).toHaveBeenCalledTimes(1);
      // The same address again changes nothing, so nothing is let go
      await call("PATCH", "/api/settings/runtime", { LLM_URL: "http://127.0.0.1:11434/v1" }, { cookie });
      expect(release).toHaveBeenCalledTimes(1);
      await call("PATCH", "/api/settings/runtime", { LLM_URL: "" }, { cookie });
      expect(release).toHaveBeenCalledTimes(2);
      await call("PATCH", "/api/settings/runtime", { LLM_LOCAL_MODEL: "index-translate-9b" }, { cookie });
      expect(release).toHaveBeenCalledTimes(3);
    } finally {
      release.mockRestore();
    }
  });

  test("the local model is picked from the catalogue, which says what each is and whether it is here", async () => {
    const { cookie } = await signedIn("contributor");
    const { body } = await call("GET", "/api/settings", undefined, { cookie });
    expect(body.llm.local_model).toBe("index-translate-9b");
    expect(body.llm.catalogue).toEqual([
      expect.objectContaining({ id: "index-translate-9b", name: "Index-Translate 9B", bytes: 5_780_090_304, licence: "Apache-2.0", downloaded: false }),
    ]);
  });
});

describe("testing a server", () => {
  /** A Sugoi and an OpenAI-compatible server, in this process. */
  const seen: { path: string; authorization: string | null }[] = [];
  const stub = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      seen.push({ path: pathname, authorization: request.headers.get("authorization") });
      if (pathname === "/health") return Response.json({ status: "ok" });
      if (pathname === "/odd/v1/models") return Response.json({ data: {} });
      if (pathname === "/empty/v1/models") return Response.json({ data: [] });
      if (pathname === "/null/v1/models") return Response.json(null);
      if (pathname === "/v1/models") {
        if (request.headers.get("authorization") !== "Bearer right-key") return new Response("no", { status: 401 });
        return Response.json({ data: [{ id: "qwen3" }, { id: "gemma" }] });
      }
      return new Response("no", { status: 404 });
    },
  });
  const base = `http://127.0.0.1:${stub.port}`;
  afterAll(() => stub.stop(true));
  afterEach(() => {
    seen.length = 0;
  });

  test("Sugoi: its /health, at what is saved", async () => {
    const { cookie } = await signedIn("admin");
    expect((await call("POST", "/api/settings/runtime/test", { backend: "sugoi" }, { cookie })).body).toEqual({ ok: false, detail: "No Sugoi address is set" });
    await saveRuntimeSettings({ SUGOI_URL: base });
    const res = await call("POST", "/api/settings/runtime/test", { backend: "sugoi" }, { cookie });
    expect(res.body).toEqual({ ok: true, detail: `Sugoi at ${base} is up` });
    expect(seen.map((r) => r.path)).toEqual(["/health"]);
  });

  test("an address typed and not saved is what is tried, and nothing is saved", async () => {
    const { cookie } = await signedIn("admin");
    const res = await call("POST", "/api/settings/runtime/test", { backend: "sugoi", values: { SUGOI_URL: `${base}/` } }, { cookie });
    expect(res.body.ok).toBe(true);
    expect(runtime.SUGOI_URL).toBe("");
    // One that isn't an address is refused before anything is asked
    const bad = await call("POST", "/api/settings/runtime/test", { backend: "sugoi", values: { SUGOI_URL: "sugoi.lan" } }, { cookie });
    expect(bad.status).toBe(400);
    expect(seen).toHaveLength(1);
  });

  test("a language model: its /models, with the key, and whether it has the model named", async () => {
    const { cookie } = await signedIn("admin");
    await saveRuntimeSettings({ LLM_URL: `${base}/v1`, LLM_API_KEY: "right-key", LLM_MODEL: "qwen3" });
    expect((await call("POST", "/api/settings/runtime/test", { backend: "llm" }, { cookie })).body).toEqual({ ok: true, detail: "It answers, with qwen3" });
    // Then whether it is an Ollama, which this isn't (no /api/version), so nothing of Ollama's is asked
    expect(seen).toEqual([{ path: "/v1/models", authorization: "Bearer right-key" }, { path: "/api/version", authorization: "Bearer right-key" }]);
    const other = await call("POST", "/api/settings/runtime/test", { backend: "llm", values: { LLM_MODEL: "llama" } }, { cookie });
    expect(other.body).toMatchObject({ ok: false, detail: expect.stringContaining("no model called llama; it has qwen3, gemma") });
    const wrongKey = await call("POST", "/api/settings/runtime/test", { backend: "llm", values: { LLM_API_KEY: "wrong" } }, { cookie });
    expect(wrongKey.body).toMatchObject({ ok: false, detail: expect.stringContaining("refused the key (401)") });
    // The key itself is never said back
    expect(JSON.stringify(wrongKey.body)).not.toContain("wrong");
  });

  test("something that answers, but not with a list of models, isn't taken for one", async () => {
    const { cookie } = await signedIn("admin");
    for (const prefix of ["odd", "null"]) {
      const res = await call("POST", "/api/settings/runtime/test", { backend: "llm", values: { LLM_URL: `${base}/${prefix}/v1` } }, { cookie });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: false, detail: expect.stringContaining("not with a list of models") });
    }
  });

  test("a model named that the list hasn't is refused, an empty list included", async () => {
    const { cookie } = await signedIn("admin");
    const res = await call("POST", "/api/settings/runtime/test", { backend: "llm", values: { LLM_URL: `${base}/empty/v1`, LLM_MODEL: "qwen3" } }, { cookie });
    expect(res.body).toEqual({ ok: false, detail: "It answers, but lists no models, so not qwen3" });
    // With no model named, a server that lists none still answers
    const unnamed = await call("POST", "/api/settings/runtime/test", { backend: "llm", values: { LLM_URL: `${base}/empty/v1` } }, { cookie });
    expect(unnamed.body.ok).toBe(true);
  });

  test("one nobody is listening at is said so, not thrown", async () => {
    const { cookie } = await signedIn("admin");
    const res = await call("POST", "/api/settings/runtime/test", { backend: "llm", values: { LLM_URL: "http://127.0.0.1:9/v1" } }, { cookie });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, detail: expect.stringContaining("can't be reached") });
  });

  test("DeepL: /v2/usage on the free host for a free key, which spends nothing; never the real DeepL", async () => {
    const asked: { url: string; authorization: string | null; method: string }[] = [];
    const real = globalThis.fetch;
    const fake = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith("https://api")) return real(input, init);
      asked.push({ url, authorization: new Headers(init?.headers).get("authorization"), method: init?.method ?? "GET" });
      if (new Headers(init?.headers).get("authorization") === "DeepL-Auth-Key bad-key-0000:fx") return new Response("no", { status: 403 });
      return Response.json({ character_count: 1234, character_limit: 500000 });
    }, { preconnect: real.preconnect }));
    try {
      const { cookie } = await signedIn("admin");
      await saveRuntimeSettings({ DEEPL_API_KEY: "0123456789abcdef:fx" });
      const ok = await call("POST", "/api/settings/runtime/test", { backend: "deepl" }, { cookie });
      expect(ok.body).toEqual({ ok: true, detail: "DeepL accepts the key: 1,234 of 500,000 characters used this period" });
      const bad = await call("POST", "/api/settings/runtime/test", { backend: "deepl", values: { DEEPL_API_KEY: "bad-key-0000:fx" } }, { cookie });
      expect(bad.body).toEqual({ ok: false, detail: "DeepL refused the key (403)" });
      // A paid key goes to the paid host
      await call("POST", "/api/settings/runtime/test", { backend: "deepl", values: { DEEPL_API_KEY: "a-paid-key-0123" } }, { cookie });
      expect(asked).toEqual([
        { url: "https://api-free.deepl.com/v2/usage", authorization: "DeepL-Auth-Key 0123456789abcdef:fx", method: "GET" },
        { url: "https://api-free.deepl.com/v2/usage", authorization: "DeepL-Auth-Key bad-key-0000:fx", method: "GET" },
        { url: "https://api.deepl.com/v2/usage", authorization: "DeepL-Auth-Key a-paid-key-0123", method: "GET" },
      ]);
    } finally {
      fake.mockRestore();
    }
  });
});

describe("switching models", () => {
  const was = { bubble: bootState.bubbleReady, enabled: bootState.bubbleEnabled };
  // Never Hugging Face itself: a model switched on here finds nothing to fetch it from
  const endpoint = Bun.env.HF_ENDPOINT;
  beforeEach(() => {
    Bun.env.HF_ENDPOINT = "http://127.0.0.1:9";
  });
  afterEach(() => {
    if (endpoint === undefined) delete Bun.env.HF_ENDPOINT;
    else Bun.env.HF_ENDPOINT = endpoint;
  });
  afterAll(() => {
    bootState.bubbleReady = was.bubble;
    bootState.bubbleEnabled = was.enabled;
  });

  test("off: it is let go, /health says disabled, and routes stop sending it work", async () => {
    // As a start leaves one that is switched on and ready (nothing is downloaded here)
    await saveRuntimeSettings({ BUBBLE_MODEL_ENABLED: "true" });
    bootState.bubbleReady = true;
    bootState.bubbleEnabled = true;
    await saveRuntimeSettings({ BUBBLE_MODEL_ENABLED: "false" });
    await followSwitch("bubble");
    expect(bootState.bubbleEnabled).toBe(false);
    expect(bootState.bubbleReady).toBe(false);
    const { routeHealth } = await import("@/plugins/route-health");
    const health = await (await routeHealth.handle(new Request("http://localhost/health"))).json();
    expect(health.bubble).toBe("disabled");
  });

  test("on, with nothing to fetch it from: the reason is kept for Settings, and nothing is marked ready", async () => {
    const endpoint = Bun.env.HF_ENDPOINT;
    Bun.env.HF_ENDPOINT = "http://127.0.0.1:9";
    try {
      await saveRuntimeSettings({ BUBBLE_MODEL_ENABLED: "true" });
      await followSwitch("bubble");
      const { cookie } = await signedIn("admin");
      const { body } = await call("GET", "/api/settings", undefined, { cookie });
      expect(body.parts.bubble).toMatchObject({ enabled: true, busy: null, error: expect.any(String) });
      expect(bootState.bubbleEnabled).toBe(true);
      expect(bootState.bubbleReady).toBe(false);
    } finally {
      if (endpoint === undefined) delete Bun.env.HF_ENDPOINT;
      else Bun.env.HF_ENDPOINT = endpoint;
    }
  });

  test("a start left unready by a part is made ready once Settings has every required part there", async () => {
    const was = { ready: bootState.isReady, booted: bootState.booted, ocr: bootState.ocrReady, translate: bootState.translateReady };
    try {
      // The start couldn't ready the built-in translator; the reader is there, the text detector is switched off
      Object.assign(bootState, { isReady: false, booted: true, ocrReady: true, translateReady: false });
      await saveRuntimeSettings({ TRANSLATE_MODEL_ENABLED: "true", TEXT_SEG_MODEL_ENABLED: "false", BUBBLE_MODEL_ENABLED: "false" });
      await followSwitch("bubble");
      // Still missing one: still starting
      expect(bootState.isReady).toBe(false);
      // Switched off, it is no longer required
      await saveRuntimeSettings({ TRANSLATE_MODEL_ENABLED: "false" });
      await followSwitch("translate");
      expect(bootState.isReady).toBe(true);
      // Never before the start has finished, whatever Settings does
      Object.assign(bootState, { isReady: false, booted: false });
      await followSwitch("bubble");
      expect(bootState.isReady).toBe(false);
    } finally {
      Object.assign(bootState, { isReady: was.ready, booted: was.booted, ocrReady: was.ocr, translateReady: was.translate });
    }
  });

  test("with OCR switched off, no reader is said to be reading", async () => {
    const { inferenceHandlers } = await import("@/queue/inference-queue");
    const { loadOcrEngine, ocrEngineServing } = await import("@/services/ocr-engine");
    const was = { ready: bootState.ocrReady, handler: inferenceHandlers.ocr };
    // Hayai's files, as names only: readying a reader checks they are there, and loads nothing
    const dir = mkdtempSync(join(tmpdir(), "ocr-serving-"));
    for (const file of OCR_ENGINES.hayai.files) writeFileSync(join(dir, file.split("/").pop()!), "");
    try {
      holdSetting("OCR_ENGINE", "hayai");
      await loadOcrEngine(dir);
      expect(ocrEngineServing()).toBe("hayai");
      await saveRuntimeSettings({ OCR_MODEL_ENABLED: "false" });
      await followSwitch("ocr");
      expect(ocrEngineServing()).toBeNull();
    } finally {
      bootState.ocrReady = was.ready;
      inferenceHandlers.ocr = was.handler;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a new OCR reader that can't be fetched leaves the one before reading", async () => {
    const endpoint = Bun.env.HF_ENDPOINT;
    Bun.env.HF_ENDPOINT = "http://127.0.0.1:9";
    const ready = bootState.ocrReady;
    bootState.ocrReady = true;
    try {
      const { cookie } = await signedIn("admin");
      await call("PATCH", "/api/settings/runtime", { OCR_ENGINE: "manga-ocr" }, { cookie });
      await followSwitch("ocr");
      const { body } = await call("GET", "/api/settings", undefined, { cookie });
      expect(body.ocr_engine).toBe("manga-ocr");
      expect(body.parts.ocr.error).toBeString();
      // Still reading with what it had: the switch never left it without a reader
      expect(bootState.ocrReady).toBe(true);
      expect(body.ocr_engines.map((engine: { id: string }) => engine.id).sort()).toEqual(["baberu", "charspot", "hayai", "manga-ocr"]);
    } finally {
      bootState.ocrReady = ready;
      if (endpoint === undefined) delete Bun.env.HF_ENDPOINT;
      else Bun.env.HF_ENDPOINT = endpoint;
    }
  });
});

describe("another reader chosen while the old one reads", () => {
  test("the old one goes when its last use ends, even when idle models are kept", async () => {
    const { holdModel } = await import("@/services/model-memory");
    holdSetting("MODEL_IDLE_MINUTES", "0");
    let unloads = 0;
    try {
      const old = holdModel("text_seg", { name: "Old reader", load: async () => ({ id: 1 }), unload: () => void unloads++ });
      let finish: () => void = () => {};
      const reading = old.use(() => new Promise<void>((resolve) => { finish = resolve; }));
      await Bun.sleep(0);
      // Replaced while it reads: never let go under the crop it is reading
      holdModel("text_seg", { name: "New reader", load: async () => ({ id: 2 }) });
      await Bun.sleep(0);
      expect(old.state).toBe("loaded");
      expect(unloads).toBe(0);
      finish();
      await reading;
      await Bun.sleep(0);
      // …and gone once it is done, though idle models are kept
      expect(old.state).toBe("unloaded");
      expect(unloads).toBe(1);
    } finally {
      holdSetting("MODEL_IDLE_MINUTES", undefined);
    }
  });
});

describe("another reader chosen while the old one still loads", () => {
  test("it loads, finishes its crop, and only then goes: once", async () => {
    const { holdModel } = await import("@/services/model-memory");
    holdSetting("MODEL_IDLE_MINUTES", "0");
    let unloads = 0;
    let loaded: () => void = () => {};
    try {
      const old = holdModel("text_seg", {
        name: "Slow reader",
        load: () => new Promise<{ id: number }>((resolve) => { loaded = () => resolve({ id: 1 }); }),
        unload: () => void unloads++,
      });
      let finish: () => void = () => {};
      const reading = old.use(() => new Promise<void>((resolve) => { finish = resolve; }));
      await Bun.sleep(0);
      expect(old.state).toBe("loading");
      holdModel("text_seg", { name: "New reader", load: async () => ({ id: 2 }) });
      loaded();
      await Bun.sleep(0);
      // Loaded, and in use: kept
      expect(old.state).toBe("loaded");
      expect(unloads).toBe(0);
      finish();
      await reading;
      await Bun.sleep(0);
      expect(old.state).toBe("unloaded");
      expect(unloads).toBe(1);
    } finally {
      holdSetting("MODEL_IDLE_MINUTES", undefined);
    }
  });
});
