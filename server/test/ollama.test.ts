/**
 * An Ollama behind the language model's address: told apart from any other OpenAI-compatible server, its pulled models
 * offered to Settings, and its Test saying the version, whether the model is pulled and the context window it gets.
 *
 * No real Ollama is asked: a fake one, in this process, answers what Ollama's native API does.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { db } from "@/db/index";
import { serverSettings } from "@/db/schema";
import { heldSetting, holdSetting, RUNTIME_SETTING_NAMES } from "@/runtime-config";
import { contextVerdict, numCtxOf, ollamaBase, sameModel, trainedContextOf } from "@/services/ollama";
import { saveRuntimeSettings } from "@/stores/settings-store";
import { call, signedIn } from "./harness";

const before = new Map(RUNTIME_SETTING_NAMES.map((name) => [name, heldSetting(name)] as const));
afterAll(() => {
  db.delete(serverSettings).run();
  for (const [name, value] of before) holdSetting(name, value);
});
beforeEach(() => {
  db.delete(serverSettings).run();
  for (const name of RUNTIME_SETTING_NAMES) holdSetting(name, undefined);
});

/** What the fake Ollama has, changed by each test. */
const fake = {
  models: [] as { name: string; size: number; details: { parameter_size: string; quantization_level: string } }[],
  /** `num_ctx` in a model's parameters, when its Modelfile sets one. */
  numCtx: null as number | null,
  /** The window `/api/ps` lists it loaded with, when it is. */
  loaded: null as number | null,
  trained: 40_960,
};
const seen: { method: string; path: string; body: string; authorization: string | null }[] = [];

const qwen = { name: "qwen3:8b", size: 5_225_388_164, details: { parameter_size: "8.2B", quantization_level: "Q4_K_M" } };
const gemma = { name: "gemma3:latest", size: 3_338_801_804, details: { parameter_size: "4.3B", quantization_level: "Q4_K_M" } };

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    seen.push({ method: request.method, path: pathname, body: await request.text(), authorization: request.headers.get("authorization") });
    // An OpenAI-compatible server under /openai that isn't Ollama: no native API at all
    if (pathname === "/openai/v1/models") return Response.json({ data: [{ id: "qwen3:8b" }] });
    if (pathname === "/v1/models") return Response.json({ object: "list", data: fake.models.map((model) => ({ id: model.name, object: "model" })) });
    if (pathname === "/api/version") return Response.json({ version: "0.40.25" });
    if (pathname === "/api/tags") return Response.json({ models: fake.models });
    if (pathname === "/api/show") {
      const parameters = ["num_keep                       24", 'stop                           "<|im_end|>"', ...(fake.numCtx ? [`num_ctx                        ${fake.numCtx}`] : [])].join("\n");
      return Response.json({ parameters, model_info: { "general.architecture": "qwen3", "qwen3.context_length": fake.trained } });
    }
    if (pathname === "/api/ps")
      return Response.json({ models: fake.loaded ? [{ name: "qwen3:8b", model: "qwen3:8b", size_vram: 6e9, context_length: fake.loaded }] : [] });
    return new Response("404 page not found", { status: 404 });
  },
});
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));
afterEach(() => {
  seen.length = 0;
  Object.assign(fake, { models: [], numCtx: null, loaded: null, trained: 40_960 });
});

const testLlm = async (values: Record<string, string> = {}) => {
  const { cookie } = await signedIn("admin");
  return (await call("POST", "/api/settings/runtime/test", { backend: "llm", values }, { cookie })).body as { ok: boolean; detail: string; warning?: string };
};

describe("telling Ollama apart", () => {
  test("its native API is the address without /v1", () => {
    expect(ollamaBase("http://mini.lan:11434/v1")).toBe("http://mini.lan:11434");
    expect(ollamaBase("http://mini.lan:11434/v1/")).toBe("http://mini.lan:11434");
    expect(ollamaBase("https://proxy.lan/ollama/v1")).toBe("https://proxy.lan/ollama");
  });

  test("a name without a tag is its latest, and a registry's port is no tag", () => {
    expect(sameModel("gemma3", "gemma3:latest")).toBe(true);
    expect(sameModel("qwen3", "qwen3:8b")).toBe(false);
    expect(sameModel("registry.lan:5000/me/qwen3", "registry.lan:5000/me/qwen3:latest")).toBe(true);
  });

  test("an OpenAI-compatible server that isn't Ollama gets no Ollama checks and offers no models", async () => {
    await saveRuntimeSettings({ LLM_URL: `${base}/openai/v1`, LLM_MODEL: "qwen3:8b" });
    expect(await testLlm()).toEqual({ ok: true, detail: "It answers, with qwen3:8b" });
    const { cookie } = await signedIn("admin");
    expect((await call("GET", "/api/settings/llm/models", undefined, { cookie })).body).toEqual({ ollama: null, models: [] });
    expect(seen.map((r) => r.path).filter((path) => path.startsWith("/openai/api/"))).toEqual(["/openai/api/version", "/openai/api/version"]);
  });
});

describe("the models Ollama has pulled", () => {
  test("are listed for an admin with their size, parameters and quantisation, with the key", async () => {
    fake.models = [qwen, gemma];
    await saveRuntimeSettings({ LLM_URL: `${base}/v1`, LLM_API_KEY: "a-key-0000" });
    const { cookie } = await signedIn("admin");
    const res = await call("GET", "/api/settings/llm/models", undefined, { cookie });
    expect(res.body).toEqual({
      ollama: { version: "0.40.25" },
      models: [
        { name: "qwen3:8b", size: 5_225_388_164, parameter_size: "8.2B", quantization: "Q4_K_M" },
        { name: "gemma3:latest", size: 3_338_801_804, parameter_size: "4.3B", quantization: "Q4_K_M" },
      ],
    });
    expect(seen.map((r) => [r.path, r.authorization])).toEqual([["/api/version", "Bearer a-key-0000"], ["/api/tags", "Bearer a-key-0000"]]);
  });

  test("none pulled is an empty list, not an error", async () => {
    await saveRuntimeSettings({ LLM_URL: `${base}/v1` });
    const { cookie } = await signedIn("admin");
    expect((await call("GET", "/api/settings/llm/models", undefined, { cookie })).body).toEqual({ ollama: { version: "0.40.25" }, models: [] });
  });

  test("are an admin's to see, in a browser", async () => {
    const { cookie } = await signedIn("contributor");
    expect((await call("GET", "/api/settings/llm/models", undefined, { cookie })).status).toBe(403);
    expect(seen).toHaveLength(0);
  });
});

describe("testing an Ollama", () => {
  test("says its version, the model and a large enough window from its Modelfile", async () => {
    fake.models = [qwen];
    fake.numCtx = 16_384;
    const result = await testLlm({ LLM_URL: `${base}/v1`, LLM_MODEL: "qwen3:8b" });
    expect(result).toEqual({ ok: true, detail: "Ollama 0.40.25 answers, with qwen3:8b, a context window of 16,384 tokens (its Modelfile's num_ctx)" });
    expect(seen.find((r) => r.path === "/api/show")?.body).toBe(JSON.stringify({ model: "qwen3:8b" }));
  });

  test("a small window is a warning with the fix, though it answers", async () => {
    fake.models = [qwen];
    fake.loaded = 4096;
    const result = await testLlm({ LLM_URL: `${base}/v1`, LLM_MODEL: "qwen3:8b" });
    expect(result.ok).toBe(true);
    expect(result.detail).toBe("Ollama 0.40.25 answers, with qwen3:8b");
    expect(result.warning).toContain("Its context window is 4,096 tokens (as it is loaded now), under the 16,384");
    expect(result.warning).toContain("OLLAMA_CONTEXT_LENGTH=16384");
    expect(result.warning).toContain("PARAMETER num_ctx 16384");
  });

  test("the Modelfile's num_ctx is what a request gets, over the window it is loaded with now", async () => {
    fake.models = [qwen];
    fake.numCtx = 8192;
    fake.loaded = 32_768;
    expect((await testLlm({ LLM_URL: `${base}/v1`, LLM_MODEL: "qwen3:8b" })).warning).toContain("Its context window is 8,192 tokens (its Modelfile's num_ctx)");
  });

  test("loaded with a large window, it is said and nothing warned", async () => {
    fake.models = [qwen];
    fake.loaded = 32_768;
    const result = await testLlm({ LLM_URL: `${base}/v1`, LLM_MODEL: "qwen3:8b" });
    expect(result).toEqual({ ok: true, detail: "Ollama 0.40.25 answers, with qwen3:8b, a context window of 32,768 tokens (as it is loaded now)" });
  });

  test("a window that can't be known yet is said so, with the fix, rather than guessed", async () => {
    fake.models = [qwen];
    const result = await testLlm({ LLM_URL: `${base}/v1`, LLM_MODEL: "qwen3:8b" });
    expect(result.ok).toBe(true);
    expect(result.warning).toContain("can't be read until the model is loaded");
    expect(result.warning).toContain("OLLAMA_CONTEXT_LENGTH=16384");
  });

  test("a model that reads less than a page is warned about, whatever the window", async () => {
    fake.models = [qwen];
    fake.numCtx = 32_768;
    fake.trained = 8192;
    expect((await testLlm({ LLM_URL: `${base}/v1`, LLM_MODEL: "qwen3:8b" })).warning).toContain("The model itself reads at most 8,192 tokens");
  });

  test("a model that isn't pulled is said, with how to pull it and what there is", async () => {
    fake.models = [qwen, gemma];
    const result = await testLlm({ LLM_URL: `${base}/v1`, LLM_MODEL: "llama3.1:8b" });
    expect(result).toEqual({
      ok: false,
      detail: "Ollama 0.40.25 answers, but hasn't pulled llama3.1:8b: pull it on that machine (ollama pull llama3.1:8b), or name one it has: qwen3:8b, gemma3:latest",
    });
    expect(seen.some((r) => r.path === "/api/show")).toBe(false);
  });

  test("a name without its tag is the model tagged latest", async () => {
    fake.models = [gemma];
    fake.numCtx = 16_384;
    expect(await testLlm({ LLM_URL: `${base}/v1`, LLM_MODEL: "gemma3" })).toMatchObject({ ok: true, detail: expect.stringContaining("with gemma3:latest") });
  });

  test("none pulled, or none named, is said", async () => {
    expect(await testLlm({ LLM_URL: `${base}/v1`, LLM_MODEL: "qwen3:8b" })).toEqual({
      ok: false,
      detail: "Ollama 0.40.25 answers, but has no models pulled: pull one on that machine (ollama pull <name>) and name it here",
    });
    fake.models = [qwen];
    expect(await testLlm({ LLM_URL: `${base}/v1` })).toEqual({ ok: false, detail: "Ollama 0.40.25 answers, but needs a model named: it has qwen3:8b" });
  });
});

describe("reading Ollama's answers", () => {
  test("num_ctx among the parameters, and none without it", () => {
    expect(numCtxOf("num_keep 24\nnum_ctx                        8192\nstop \"x\"")).toBe(8192);
    expect(numCtxOf("num_keep 24")).toBeNull();
    expect(numCtxOf(undefined)).toBeNull();
  });

  test("the trained maximum under the model's architecture", () => {
    expect(trainedContextOf({ "general.architecture": "llama", "llama.context_length": 131_072 })).toBe(131_072);
    expect(trainedContextOf({ "general.architecture": "odd", "other.context_length": 8192 })).toBe(8192);
    expect(trainedContextOf(null)).toBeNull();
  });

  test("a window large enough is said and not warned about", () => {
    expect(contextVerdict({ window: { tokens: 16_384, from: "loaded" }, trained: null })).toEqual({ said: "a context window of 16,384 tokens (as it is loaded now)", warning: null });
  });
});
