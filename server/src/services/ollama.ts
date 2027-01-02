/**
 * Ollama behind the language model's address.
 *
 * The `llm` engine speaks to any OpenAI-compatible server, and Ollama is one, at `<host>:11434/v1`. Beside that it has a
 * native API at `<host>:11434/api/…` that says what the OpenAI one can't: which models are pulled, and how large a
 * context window a model gets. That window matters more with Ollama than anywhere: it is small unless somebody raised
 * it, the OpenAI endpoint can't ask for a larger one per request, and a prompt longer than it is cut from the *start*
 * without a word — the system message (the rules, the series' notes) first. So Settings offers the pulled models and its
 * Test says the window, with the fix when it is under what a page is budgeted for ({@link CONTEXT_TOKENS}).
 *
 * Nothing here throws into its caller: an address that isn't Ollama, or an Ollama that doesn't answer, is `null`.
 */
import { CONTEXT_TOKENS } from "@/services/llama-server";

/** Whether something is Ollama is asked before anything else, so it mustn't hold a Test up. */
const PROBE_TIMEOUT_MS = 3_000;
/** The native API's other questions: answered from what is on disk, never by loading a model. */
const ASK_TIMEOUT_MS = 5_000;

/** A model Ollama has pulled, as `/api/tags` lists it. */
export interface OllamaModel {
  /** The name to ask for, with its tag (`qwen3:8b`). */
  name: string;
  /** Bytes on disk, when it says. */
  size: number | null;
  /** As Ollama writes it (`8.2B`), when it says. */
  parameterSize: string | null;
  /** As Ollama writes it (`Q4_K_M`), when it says. */
  quantization: string | null;
}

/**
 * The context window a model will get, as far as the API tells it. Which one counts, in order: a `num_ctx` of the
 * model's own (its Modelfile's, which wins over the server's default and is what an OpenAI-compatible request gets),
 * then the window it is loaded with now (`/api/ps`, which is the server's default unless whoever loaded it asked for
 * another), else unknown — the server's default, `OLLAMA_CONTEXT_LENGTH` or one chosen from the machine's GPU memory,
 * isn't in any answer until a model is loaded with it.
 */
export interface OllamaContext {
  /** The window and where it was read; null when it can't be known yet. */
  window: { tokens: number; from: "modelfile" | "loaded" } | null;
  /** The most the model was trained to read (`model_info`'s `<arch>.context_length`), when it says. */
  trained: number | null;
}

/** The root of Ollama's native API for the address of its OpenAI-compatible one: the same, without `/v1`. */
export const ollamaBase = (llmUrl: string): string => llmUrl.replace(/\/+$/, "").replace(/\/v1$/, "");

/** Ollama takes a name without a tag to mean its `latest`, so `qwen3` and `qwen3:latest` are one model. */
export const sameModel = (a: string, b: string): boolean => withTag(a) === withTag(b);
const withTag = (name: string): string => {
  const trimmed = name.trim();
  // A colon only in a registry's host:port isn't a tag: the tag comes after the last slash
  return trimmed.slice(trimmed.lastIndexOf("/") + 1).includes(":") ? trimmed : `${trimmed}:latest`;
};

const headers = (key: string): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** One question to the native API; null for any failure, since every caller goes on without the answer. */
async function askJson(url: string, key: string, timeoutMs: number, body?: Record<string, string>): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json", ...headers(key) } : headers(key),
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const answer: unknown = await response.json().catch(() => null);
    return isRecord(answer) ? answer : null;
  } catch {
    return null;
  }
}

/**
 * Ollama's version when the address is Ollama's, else null. `GET /api/version` is Ollama's alone: an OpenAI-compatible
 * server (llama.cpp's, a hosted one) answers it 404, or with something that has no version in it.
 */
export async function ollamaVersion(llmUrl: string, key: string): Promise<string | null> {
  if (!llmUrl) return null;
  const answer = await askJson(`${ollamaBase(llmUrl)}/api/version`, key, PROBE_TIMEOUT_MS);
  const version = answer?.version;
  return typeof version === "string" && version ? version : null;
}

/** How long whether an address is Ollama's is remembered for translation, so a page doesn't ask first every time. */
const KNOWN_FOR_MS = 5 * 60_000;
const knownOllama = new Map<string, { ollama: boolean; at: number }>();

/**
 * What the probe was asked with: the address and a short hash of the key, never the key itself. A probe refused for a
 * wrong key says "not Ollama", and the right key saved after it must be asked again rather than told that for minutes.
 */
const probeIdentity = (llmUrl: string, key: string): string =>
  key ? `${llmUrl} ${new Bun.CryptoHasher("sha256").update(key).digest("hex").slice(0, 16)}` : llmUrl;

/**
 * Whether the address is Ollama's, remembered for a few minutes for that address and key: asked before each
 * translation request, which turns thinking off there (see `llm-translate.ts`). A failed probe counts as not Ollama,
 * which only leaves thinking as the model has it.
 */
export async function isOllama(llmUrl: string, key: string): Promise<boolean> {
  const identity = probeIdentity(llmUrl, key);
  const known = knownOllama.get(identity);
  if (known && Date.now() - known.at < KNOWN_FOR_MS) return known.ollama;
  const ollama = (await ollamaVersion(llmUrl, key)) !== null;
  knownOllama.set(identity, { ollama, at: Date.now() });
  return ollama;
}

/**
 * How long an Ollama that refused `reasoning_effort` is left without it before it is tried again: an older Ollama (0.11
 * takes the value only for gpt-oss, and answers 400 for any other model) may be upgraded meanwhile.
 */
const REFUSED_FOR_MS = 60 * 60_000;
const refusedThinkingOff = new Map<string, number>();

/** Whether a translation request to this Ollama should carry `reasoning_effort: "none"` (see `llm-translate.ts`). */
export function takesThinkingOff(llmUrl: string): boolean {
  const at = refusedThinkingOff.get(llmUrl);
  return at === undefined || Date.now() - at >= REFUSED_FOR_MS;
}

/** Remembers that this Ollama refused `reasoning_effort`, so the next requests go without it. */
export function refusedThinkingOffAt(llmUrl: string): void {
  refusedThinkingOff.set(llmUrl, Date.now());
}

/**
 * Whether a 400's text is Ollama refusing the thinking level: `think value "none" is not supported for this model` in
 * the versions that take a string level only for gpt-oss; anything naming thinking or reasoning, to be safe.
 */
export const refusesThinkingOff = (said: string): boolean => /think|reasoning/i.test(said);

/** The models pulled there (`/api/tags`), or null when it doesn't say. */
export async function ollamaModels(llmUrl: string, key: string): Promise<OllamaModel[] | null> {
  const answer = await askJson(`${ollamaBase(llmUrl)}/api/tags`, key, ASK_TIMEOUT_MS);
  if (!answer || !Array.isArray(answer.models)) return null;
  return answer.models.filter(isRecord).flatMap((entry) => {
    const name = typeof entry.name === "string" ? entry.name : typeof entry.model === "string" ? entry.model : "";
    if (!name) return [];
    const details = isRecord(entry.details) ? entry.details : {};
    return [{
      name,
      size: typeof entry.size === "number" ? entry.size : null,
      parameterSize: typeof details.parameter_size === "string" && details.parameter_size ? details.parameter_size : null,
      quantization: typeof details.quantization_level === "string" && details.quantization_level ? details.quantization_level : null,
    }];
  });
}

/** `num_ctx` in `/api/show`'s parameters, which are lines of a name and a value (`num_ctx                        8192`). */
export const numCtxOf = (parameters: unknown): number | null => {
  if (typeof parameters !== "string") return null;
  const match = /^\s*num_ctx\s+(\d+)\s*$/m.exec(parameters);
  return match ? Number(match[1]) : null;
};

/** The trained maximum in `/api/show`'s `model_info`: `<architecture>.context_length`. */
export const trainedContextOf = (info: unknown): number | null => {
  if (!isRecord(info)) return null;
  const arch = info["general.architecture"];
  const exact = typeof arch === "string" ? info[`${arch}.context_length`] : undefined;
  if (typeof exact === "number") return exact;
  // An architecture the key doesn't name: there is only ever one such key
  const any = Object.entries(info).find(([name, value]) => name.endsWith(".context_length") && typeof value === "number");
  return any ? (any[1] as number) : null;
};

/** The context window the model will get, as far as `/api/show` and `/api/ps` say (see {@link OllamaContext}). */
export async function ollamaContext(llmUrl: string, key: string, model: string): Promise<OllamaContext> {
  const base = ollamaBase(llmUrl);
  const [shown, running] = await Promise.all([
    askJson(`${base}/api/show`, key, ASK_TIMEOUT_MS, { model }),
    askJson(`${base}/api/ps`, key, ASK_TIMEOUT_MS),
  ]);
  const trained = trainedContextOf(shown?.model_info);
  const own = numCtxOf(shown?.parameters);
  if (own !== null) return { window: { tokens: own, from: "modelfile" }, trained };
  // Older versions of Ollama list what is loaded without its window
  const loaded = Array.isArray(running?.models)
    ? running.models.filter(isRecord).find((entry) => [entry.name, entry.model].some((name) => typeof name === "string" && sameModel(name, model)))
    : undefined;
  const tokens = loaded?.context_length;
  if (typeof tokens === "number" && tokens > 0) return { window: { tokens, from: "loaded" }, trained };
  return { window: null, trained };
}

const count = (tokens: number): string => tokens.toLocaleString("en");

/** The two ways to give every model a large enough window, said wherever it is too small or can't be seen. */
const FIX = `set OLLAMA_CONTEXT_LENGTH=${CONTEXT_TOKENS} for ollama serve (then restart it), or give the model PARAMETER num_ctx ${CONTEXT_TOKENS} in a Modelfile and ollama create it from that`;

/**
 * What to say about a model's window: a part of the Test's sentence when it is enough, or a warning when it is too small,
 * can't be known, or the model itself reads less than a page needs.
 */
export function contextVerdict(context: OllamaContext): { said: string | null; warning: string | null } {
  const warnings: string[] = [];
  let said: string | null = null;
  const { window, trained } = context;
  const where = window?.from === "modelfile" ? "its Modelfile's num_ctx" : "as it is loaded now";
  if (window === null) {
    warnings.push(
      "Its context window can't be read until the model is loaded: Ollama gives 4,096 tokens by default on a machine with "
      + `under 24 GiB of GPU memory, and pages here are budgeted for ${count(CONTEXT_TOKENS)}, so a longer prompt would lose its start `
      + `(the rules and the series' notes) without a word. Unless the server already has a larger one, ${FIX}. Translating a page loads it; Test again then to see the window.`,
    );
  } else if (window.tokens < CONTEXT_TOKENS) {
    warnings.push(
      `Its context window is ${count(window.tokens)} tokens (${where}), under the ${count(CONTEXT_TOKENS)} pages here are budgeted for: `
      + `Ollama cuts a longer prompt from its start, the rules and the series' notes first, without a word. To fix it, ${FIX}.`,
    );
  } else {
    said = `a context window of ${count(window.tokens)} tokens (${where})`;
  }
  if (trained !== null && trained < CONTEXT_TOKENS)
    warnings.push(`The model itself reads at most ${count(trained)} tokens, under the ${count(CONTEXT_TOKENS)} a page is budgeted for: choose a model that reads more.`);
  return { said, warning: warnings.length > 0 ? warnings.join(" ") : null };
}
