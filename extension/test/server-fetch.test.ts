/**
 * Every request to the user's server names this extension (`X-Client: extension/<manifest version>`); requests
 * anywhere else don't. The extension's runtime and the network are stood in for, so what is checked is what each
 * caller actually hands to `fetch`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { serverApi } from "../src/api";
import { downloadBaberu } from "../src/baberu-store";
import { UPDATE_HINT } from "../src/server-compat";
import { serverFetch } from "../src/server-fetch";
import { fetchResultImage, submitPageTranslation } from "../src/server-relay";
import { openEventStream } from "../src/sse";

const SERVER = "http://localhost:3579";

interface Sent {
  url: string;
  headers: Headers;
}

let sent: Sent[] = [];
/** What the stand-in network answers; a test replaces it to say something else. */
let answer: (url: string) => Response = () => Response.json({});
let manifestVersion = "0.2.1";

const realFetch = globalThis.fetch;
const realCaches = (globalThis as { caches?: unknown }).caches;

/** chrome.storage's get / set / remove over a plain object. */
function area(values: Record<string, unknown>) {
  return {
    get: async (keys: string[]) => Object.fromEntries(keys.filter((key) => key in values).map((key) => [key, values[key]])),
    set: async (items: Record<string, unknown>) => void Object.assign(values, items),
    remove: async (keys: string[]) => keys.forEach((key) => delete values[key]),
  };
}

beforeEach(() => {
  sent = [];
  answer = () => Response.json({});
  manifestVersion = "0.2.1";
  const recorder = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      sent.push({ url: request.url, headers: request.headers });
      return answer(request.url);
    },
    { preconnect: realFetch.preconnect },
  );
  globalThis.fetch = recorder as typeof fetch;
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: { getManifest: () => ({ version: manifestVersion }) },
    storage: {
      sync: area({}),
      local: area({ serverUrl: SERVER, serverApiKey: "wo_test", allowInsecureServer: false }),
    },
  };
  // Hugging Face's files go to Cache Storage; nothing is cached, so the first file is fetched
  (globalThis as { caches?: unknown }).caches = {
    open: async () => ({ match: async () => undefined, put: async () => undefined }),
    keys: async () => [],
    delete: async () => true,
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as { chrome?: unknown }).chrome;
  (globalThis as { caches?: unknown }).caches = realCaches;
});

const clientOf = (request: Sent | undefined): string | null => request?.headers.get("x-client") ?? null;

/** Opens a stream and waits for it to end, answering with what the stand-in network says. */
function streamEnd(url: string): Promise<string> {
  return new Promise((resolve) => {
    openEventStream(url, "wo_test", { onMessage: () => {}, onEnd: resolve });
  });
}

describe("requests to the user's server carry X-Client", () => {
  test("Eden calls: /health and OCR, beside the API key", async () => {
    await serverApi(SERVER).health.get();
    await serverApi(SERVER, "wo_test").ocr.post({ image: "data:image/jpeg;base64,AA==", translate: true });
    expect(sent.map(clientOf)).toEqual(["extension/0.2.1", "extension/0.2.1"]);
    expect(sent[1]?.headers.get("x-api-key")).toBe("wo_test");
  });

  test("Translate image's upload, through the worker's relay", async () => {
    answer = () => Response.json({ job_id: "abc", cached: false });
    expect(await submitPageTranslation("data:image/png;base64,AA==")).toMatchObject({ ok: true, jobId: "abc" });
    expect(sent[0]?.url).toBe(`${SERVER}/api/translate-page`);
    expect(clientOf(sent[0])).toBe("extension/0.2.1");
  });

  test("a translation's result image, downloaded by the worker", async () => {
    answer = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
    expect((await fetchResultImage("abc", "/api/translate-page/abc/result?rev=2")).ok).toBe(true);
    expect(clientOf(sent[0])).toBe("extension/0.2.1");
  });

  test("an event stream", async () => {
    answer = () => new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } });
    await streamEnd(`${SERVER}/api/translate-page/abc/events`);
    expect(clientOf(sent[0])).toBe("extension/0.2.1");
    expect(sent[0]?.headers.get("x-api-key")).toBe("wo_test");
  });

  test("the version is the manifest's, read at the time, not written into the code", async () => {
    manifestVersion = "7.8.9";
    await serverFetch(`${SERVER}/health`);
    expect(clientOf(sent[0])).toBe("extension/7.8.9");
  });

  test("a caller's own X-Client can't stand in for the extension's", async () => {
    await serverFetch(`${SERVER}/health`, { headers: { "X-Client": "extension/99.0.0" } });
    expect(clientOf(sent[0])).toBe("extension/0.2.1");
  });

  test("without an extension runtime to ask, no header rather than a made-up one", async () => {
    delete (globalThis as { chrome?: unknown }).chrome;
    await serverFetch(`${SERVER}/health`);
    expect(clientOf(sent[0])).toBeNull();
  });
});

describe("requests anywhere else don't", () => {
  test("the manga reader's model, from Hugging Face", async () => {
    answer = () => new Response("not here", { status: 404 });
    await expect(downloadBaberu(() => {})).rejects.toThrow("Hugging Face answered HTTP 404");
    expect(sent.length).toBe(1);
    expect(new URL(sent[0]!.url).hostname).toBe("huggingface.co");
    expect(clientOf(sent[0])).toBeNull();
  });

  test("fetch itself is left alone: only serverFetch adds it", async () => {
    // Taken after every module above was imported, so a transport that patched the global would show here
    expect(String(realFetch)).toContain("[native code]");
    await fetch("https://tessdata.projectnaptha.com/4.0.0/jpn.traineddata.gz", { method: "HEAD" });
    expect(clientOf(sent[0])).toBeNull();
  });
});

describe("a 426 on the raw requests", () => {
  const refusal = { error: "This extension (0.2.1) is too old for this server; update it to 0.3.0 or later.", client: "extension", version: "0.2.1", min_version: "0.3.0" };

  test("a result image says why and isn't retried", async () => {
    answer = () => Response.json(refusal, { status: 426 });
    expect(await fetchResultImage("abc", "/api/translate-page/abc/result")).toEqual({
      ok: false,
      error: `${refusal.error} ${UPDATE_HINT}`,
      retry: false,
    });
  });

  test("a stream ends with the server's reason", async () => {
    answer = () => Response.json(refusal, { status: 426 });
    expect(await streamEnd(`${SERVER}/api/translate-page/abc/events`)).toBe(`${refusal.error} ${UPDATE_HINT}`);
  });

  test("Translate image's upload says it too", async () => {
    answer = () => Response.json(refusal, { status: 426 });
    expect(await submitPageTranslation("data:image/png;base64,AA==")).toEqual({ ok: false, error: `${refusal.error} ${UPDATE_HINT}` });
  });
});
