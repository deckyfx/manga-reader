/**
 * Settings' "Test" for each translation server somebody else runs: whether it answers, with the key given, without
 * translating anything. DeepL's /v2/usage spends no characters, Sugoi's /health and a language-model server's /models
 * do no work.
 *
 * An Ollama behind the language model's address is told apart (services/ollama.ts) and asked more: its version, whether
 * the model is pulled, and the context window it will get.
 *
 * Never says a key back, and never logs one.
 */
import { runtime } from "@/runtime-config";
import { contextVerdict, ollamaContext, ollamaModels, ollamaVersion, sameModel } from "@/services/ollama";

export type Backend = "deepl" | "sugoi" | "llm";

/** What a test found, in words for Settings. */
export interface BackendTest {
  ok: boolean;
  detail: string;
  /** What works but will go wrong, said beside a passing test (an Ollama context window too small to hold a page). */
  warning?: string;
}

/** What a test is run with: what Settings holds, or what an admin typed and hasn't saved yet. */
export interface BackendValues {
  deeplKey: string;
  sugoiUrl: string;
  llmUrl: string;
  llmModel: string;
  llmKey: string;
}

const TEST_TIMEOUT_MS = 10_000;

/** Where DeepL is for a key: free keys end with `:fx` and have their own host. */
export const deeplBase = (key: string): string => (key.endsWith(":fx") ? "https://api-free.deepl.com" : "https://api.deepl.com");

/** The values Settings holds now. */
export const savedBackendValues = (): BackendValues => ({
  deeplKey: runtime.DEEPL_API_KEY,
  sugoiUrl: runtime.SUGOI_URL,
  llmUrl: runtime.LLM_URL,
  llmModel: runtime.LLM_MODEL,
  llmKey: runtime.LLM_API_KEY,
});

/** A failure to reach a server, said without the request's own headers (which may carry the key). */
function unreachable(what: string, err: unknown): BackendTest {
  const reason = err instanceof Error ? (err.name === "TimeoutError" ? `no answer in ${TEST_TIMEOUT_MS / 1000}s` : err.message) : String(err);
  return { ok: false, detail: `${what} can't be reached: ${reason}` };
}

async function testDeepl(key: string): Promise<BackendTest> {
  if (!key) return { ok: false, detail: "No DeepL key is set" };
  let response: Response;
  try {
    response = await fetch(`${deeplBase(key)}/v2/usage`, {
      headers: { authorization: `DeepL-Auth-Key ${key}` },
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
  } catch (err) {
    return unreachable("DeepL", err);
  }
  if (response.status === 403) return { ok: false, detail: "DeepL refused the key (403)" };
  if (!response.ok) return { ok: false, detail: `DeepL answered ${response.status}` };
  const usage: unknown = await response.json().catch(() => null);
  if (typeof usage !== "object" || usage === null) return { ok: false, detail: "DeepL answered with something that isn't its usage" };
  const { character_count: count, character_limit: limit } = usage as { character_count?: unknown; character_limit?: unknown };
  const used = typeof count === "number" && typeof limit === "number"
    ? `: ${count.toLocaleString("en")} of ${limit.toLocaleString("en")} characters used this period`
    : "";
  return { ok: true, detail: `DeepL accepts the key${used}` };
}

async function testSugoi(url: string): Promise<BackendTest> {
  if (!url) return { ok: false, detail: "No Sugoi address is set" };
  let response: Response;
  try {
    response = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  } catch (err) {
    return unreachable(`Sugoi at ${url}`, err);
  }
  await response.body?.cancel();
  return response.ok
    ? { ok: true, detail: `Sugoi at ${url} is up` }
    : { ok: false, detail: `Sugoi at ${url} answered ${response.status}${response.status === 503 ? " (still loading its model?)" : ""}` };
}

async function testLlm(url: string, model: string, key: string): Promise<BackendTest> {
  if (!url) return { ok: false, detail: "No language-model server is set: the server runs its own" };
  let response: Response;
  try {
    response = await fetch(`${url.replace(/\/+$/, "")}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
  } catch (err) {
    return unreachable(`The language model at ${url}`, err);
  }
  if (response.status === 401 || response.status === 403) return { ok: false, detail: `The language model at ${url} refused the key (${response.status})` };
  if (!response.ok) return { ok: false, detail: `The language model at ${url} answered ${response.status}` };
  const listed: unknown = await response.json().catch(() => null);
  const data = typeof listed === "object" && listed !== null ? (listed as { data?: unknown }).data : undefined;
  // Not an OpenAI-compatible list of models: what answered isn't the server meant
  if (!Array.isArray(data)) return { ok: false, detail: `${url} answers, but not with a list of models: is it the address up to /v1?` };
  const ids = data
    .map((entry: unknown) => (typeof entry === "object" && entry !== null ? (entry as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === "string");
  const ollama = await ollamaVersion(url, key);
  if (ollama) return testOllama(url, model, key, ollama, ids);
  if (model && !ids.includes(model)) {
    if (ids.length === 0) return { ok: false, detail: `It answers, but lists no models, so not ${model}` };
    return { ok: false, detail: `It answers, but has no model called ${model}; it has ${ids.slice(0, 8).join(", ")}${ids.length > 8 ? ", …" : ""}` };
  }
  if (!model && ids.length > 1) return { ok: true, detail: `It answers, with ${ids.length} models: name one, or it uses its default` };
  return { ok: true, detail: `It answers${ids.length > 0 ? `, with ${model || ids[0]}` : ""}` };
}

/**
 * The rest of the test for an Ollama: the model has to be named (Ollama has no default) and pulled, and the window it
 * will get is said — a warning when it is too small or can't be seen, since that fails only by translating worse.
 */
async function testOllama(url: string, model: string, key: string, version: string, listed: string[]): Promise<BackendTest> {
  const who = `Ollama ${version}`;
  // Its own list says more than /v1/models; that one will do when it doesn't answer
  const pulled = (await ollamaModels(url, key))?.map((each) => each.name) ?? listed;
  const some = `${pulled.slice(0, 8).join(", ")}${pulled.length > 8 ? ", …" : ""}`;
  if (pulled.length === 0)
    return { ok: false, detail: `${who} answers, but has no models pulled: pull one on that machine (ollama pull <name>) and name it here` };
  if (!model) return { ok: false, detail: `${who} answers, but needs a model named: it has ${some}` };
  const found = pulled.find((name) => sameModel(name, model));
  if (!found) return { ok: false, detail: `${who} answers, but hasn't pulled ${model}: pull it on that machine (ollama pull ${model}), or name one it has: ${some}` };
  const { said, warning } = contextVerdict(await ollamaContext(url, key, found));
  return { ok: true, detail: `${who} answers, with ${found}${said ? `, ${said}` : ""}`, ...(warning ? { warning } : {}) };
}

/** Tests one server with the values given. */
export function testBackend(backend: Backend, values: BackendValues): Promise<BackendTest> {
  switch (backend) {
    case "deepl":
      return testDeepl(values.deeplKey);
    case "sugoi":
      return testSugoi(values.sugoiUrl);
    case "llm":
      return testLlm(values.llmUrl, values.llmModel, values.llmKey);
  }
}
