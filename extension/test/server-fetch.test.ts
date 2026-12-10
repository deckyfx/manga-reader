/**
 * Every request to the user's server names this extension (`X-Client: extension/<manifest version>`); requests
 * anywhere else don't. The extension's runtime and the network are stood in for, so what is checked is what each
 * caller actually hands to `fetch`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ExtensionRefused, serverApi, startWorkspaceRun } from "../src/api";
import { keepRunGoing, type ImportJob } from "../src/import-queue";
import { downloadBaberu } from "../src/baberu-store";
import { UPDATE_HINT } from "../src/server-compat";
import { serverFetch } from "../src/server-fetch";
import { STREAM_PORT, fetchResultImage, serveStreams, submitPageTranslation } from "../src/server-relay";
import { openServerStream } from "../src/server-relay-client";
import type { RelayStreamToContent } from "../src/types";
import { openEventStream, type StreamEnd } from "../src/sse";

const SERVER = "http://localhost:3579";

interface Sent {
  url: string;
  headers: Headers;
}

let sent: Sent[] = [];
/** The redirect mode each request was made with, as the transport passed it. */
let sentRedirects: (RequestRedirect | undefined)[] = [];
/** What the stand-in network answers; a test replaces it to say something else. */
let answer: (url: string, init?: RequestInit) => Response | Promise<Response> = () => Response.json({});
let manifestVersion = "0.2.1";
/** What the stand-in runtime hands out: the worker's port listener, and the content side's next port. */
let onConnect: ((port: FakePort) => void) | null = null;
let nextPort: FakePort | null = null;

/** A runtime.Port's two ends, enough of them for the relay: listeners, posts and disconnects recorded. */
class FakePort {
  name = STREAM_PORT;
  sender = { tab: { id: 1 } };
  posted: unknown[] = [];
  disconnected = false;
  private messageListeners: ((msg: unknown) => void)[] = [];
  onMessage = { addListener: (fn: (msg: unknown) => void) => void this.messageListeners.push(fn) };
  onDisconnect = { addListener: (_fn: () => void) => {} };
  postMessage(msg: unknown): void { this.posted.push(msg); }
  disconnect(): void { this.disconnected = true; }
  /** A message arriving from the other end. */
  receive(msg: unknown): void { for (const fn of this.messageListeners) fn(msg); }
}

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
  sentRedirects = [];
  answer = () => Response.json({});
  manifestVersion = "0.2.1";
  const recorder = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      sent.push({ url: request.url, headers: request.headers });
      sentRedirects.push(init?.redirect);
      return answer(request.url, init);
    },
    { preconnect: realFetch.preconnect },
  );
  globalThis.fetch = recorder as typeof fetch;
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: {
      getManifest: () => ({ version: manifestVersion }),
      onConnect: { addListener: (fn: (port: FakePort) => void) => { onConnect = fn; } },
      connect: () => nextPort,
    },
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
  return streamEndWith(url).then(([reason]) => reason);
}

/** The same, with how it ended. */
function streamEndWith(url: string): Promise<[string, StreamEnd]> {
  return new Promise((resolve) => {
    openEventStream(url, "wo_test", { onMessage: () => {}, onEnd: (reason, end) => resolve([reason, end]) });
  });
}

/** The worker's relay serving one stream to a content script: what it posts back, once the stream ends. */
async function relayedEnd(path: string): Promise<unknown[]> {
  serveStreams();
  const port = new FakePort();
  onConnect!(port);
  port.receive({ type: "open", path });
  for (let i = 0; i < 50 && !port.disconnected; i++) await Bun.sleep(5);
  return port.posted;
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

  test("a redirect is refused for every Eden call, whatever the call asks, so the key can't follow one", async () => {
    await serverApi(SERVER, "wo_test").api.whoami.get({ fetch: { redirect: "follow" } });
    expect(sent[0]?.headers.get("x-api-key")).toBe("wo_test");
    expect(sentRedirects[0]).toBe("error");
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

  test("a stream ends with the server's reason, and as final: reopening would be refused again", async () => {
    answer = () => Response.json(refusal, { status: 426 });
    expect(await streamEndWith(`${SERVER}/api/translate-page/abc/events`))
      .toEqual([`${refusal.error} ${UPDATE_HINT}`, { retry: false }]);
  });

  test("any other refusal can still be retried", async () => {
    answer = () => new Response("busy", { status: 503 });
    expect(await streamEndWith(`${SERVER}/api/translate-page/abc/events`))
      .toEqual(["the server refused the stream (503)", { retry: true }]);
  });

  test("the worker's relay passes the final end on to the content script", async () => {
    answer = () => Response.json(refusal, { status: 426 });
    expect(await relayedEnd("/api/translate-page/abc/events"))
      .toEqual([{ type: "end", reason: `${refusal.error} ${UPDATE_HINT}`, retry: false }]);
  });

  test("the content side hears it as final, and anything that doesn't say so as retryable", () => {
    const ends: [string, StreamEnd][] = [];
    for (const msg of [
      { type: "end", reason: "too old", retry: false },
      { type: "end", reason: "dropped", retry: true },
      { type: "end", reason: "from an older worker" },
    ] satisfies RelayStreamToContent[]) {
      nextPort = new FakePort();
      const port = nextPort;
      const handle = openServerStream("/api/translate-page/abc/live", { onMessage: () => {}, onEnd: (reason, end) => ends.push([reason, end]) });
      port.receive(msg);
      handle.close();
    }
    expect(ends).toEqual([["too old", { retry: false }], ["dropped", { retry: true }], ["from an older worker", { retry: true }]]);
  });

  test("Translate image's upload says it too", async () => {
    answer = () => Response.json(refusal, { status: 426 });
    expect(await submitPageTranslation("data:image/png;base64,AA==")).toEqual({ ok: false, error: `${refusal.error} ${UPDATE_HINT}` });
  });
});

describe("chapter import's translation run", () => {
  const refusal = { error: "This extension (0.2.1) is too old for this server; update it to 0.3.0 or later.", client: "extension", version: "0.2.1", min_version: "0.3.0" };
  const access = { serverUrl: SERVER, apiKey: "wo_test" };
  const job = (): ImportJob => ({
    workspaceId: 7, workspaceName: "Chapter 1", sourceUrl: "https://reader.example/c1", provider: "generic",
    minIntervalMs: 0, runAfter: true, resolves: false, tabId: 1, pages: [], startedAt: 0,
  });

  test("a 426 is a refusal of its own kind, carrying the server's words", async () => {
    answer = () => Response.json(refusal, { status: 426 });
    const err = await startWorkspaceRun(SERVER, "wo_test", 7).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtensionRefused);
    expect((err as Error).message).toBe(`${refusal.error} ${UPDATE_HINT}`);
  });

  test("refused, the import keeps the reason for the popup, beside pages that are in", async () => {
    answer = () => Response.json(refusal, { status: 426 });
    const refused = job();
    await keepRunGoing(refused, access);
    expect(refused.runRefused).toBe(`${refusal.error} ${UPDATE_HINT}`);
    expect(sent[0]?.url).toBe(`${SERVER}/studio/api/workspaces/7/run`);
  });

  test("any other failure is still shrugged off, and a run that starts clears an earlier refusal", async () => {
    answer = () => new Response("busy", { status: 503 });
    const busy = job();
    await keepRunGoing(busy, access);
    expect(busy.runRefused).toBeUndefined();

    answer = () => Response.json({ ok: true });
    const again = { ...job(), runRefused: "refused before" };
    await keepRunGoing(again, access);
    expect(again.runRefused).toBeUndefined();
  });

  test("a run request that never answers is given up at its deadline, as an ordinary failure", async () => {
    // A server that never answers: only the request's own signal ends it, as it would a real fetch
    answer = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
    const stuck = job();
    const settled = await Promise.race([
      keepRunGoing(stuck, access, 20).then(() => "settled"),
      Bun.sleep(2000).then(() => "still waiting"),
    ]);
    expect(settled).toBe("settled");
    expect(stuck.runRefused).toBeUndefined();
  });

  test("a run already going (409) is no failure at all", async () => {
    answer = () => Response.json({ error: "already running" }, { status: 409 });
    await expect(startWorkspaceRun(SERVER, "wo_test", 7)).resolves.toBeUndefined();
  });
});
