/**
 * The content script's half of talking to the server: every request goes through the background worker (see
 * server-relay.ts for why), with the same shapes the content script used when it made them itself.
 */

import type { StreamHandle, StreamHandlers } from "./sse";
import type {
  RelayStreamFromContent,
  RelayStreamToContent,
  ResultImageAnswer,
  ResultImageMsg,
  TranslatePageAnswer,
  TranslatePageMsg,
} from "./types";

/** Must match server-relay.ts's STREAM_PORT; not imported, so the worker's code stays out of the content bundle. */
const STREAM_PORT = "server-stream";
/** Under the worker's 30-second idle limit, so a stream being read keeps it awake. */
const PING_MS = 20_000;

/** Sends a page to be translated. */
export async function translatePage(image: string): Promise<TranslatePageAnswer> {
  const msg: TranslatePageMsg = { type: "translate-page", image };
  const answer = await chrome.runtime.sendMessage(msg) as TranslatePageAnswer | undefined;
  return answer ?? { ok: false, error: "Extension service worker not responding" };
}

/** Downloads one revision of a page's result, as a data URL an image can show. */
export async function resultImage(jobId: string, resultUrl: string): Promise<ResultImageAnswer> {
  const msg: ResultImageMsg = { type: "result-image", jobId, resultUrl };
  const answer = await chrome.runtime.sendMessage(msg) as ResultImageAnswer | undefined;
  return answer ?? { ok: false, error: "Extension service worker not responding", retry: true };
}

/**
 * Reads one of the server's event streams through the worker. Behaves like `openEventStream`: everything arrives
 * through the handlers, `onEnd` is called at most once and never after `close()`.
 */
export function openServerStream(path: string, handlers: StreamHandlers): StreamHandle {
  const port = chrome.runtime.connect({ name: STREAM_PORT });
  let finished = false;
  const end = (reason: string, retry = true): void => {
    if (finished) return;
    finished = true;
    clearInterval(ping);
    handlers.onEnd(reason, { retry });
  };

  port.onMessage.addListener((msg: RelayStreamToContent) => {
    if (finished) return;
    if (msg.type === "open") handlers.onOpen?.();
    else if (msg.type === "message") handlers.onMessage(msg.data);
    // Only an explicit false is final: an older worker's message says nothing, and a stream may always be retried
    else end(msg.reason, msg.retry !== false);
  });
  // The worker went away mid-stream (it was stopped, or the extension reloaded): the stream is over
  port.onDisconnect.addListener(() => end("the extension's worker stopped"));

  const send = (msg: RelayStreamFromContent): void => {
    try {
      port.postMessage(msg);
    } catch {
      end("the extension's worker stopped");
    }
  };
  const ping = setInterval(() => send({ type: "ping" }), PING_MS);
  send({ type: "open", path });

  return {
    close(): void {
      if (finished) return;
      finished = true;
      clearInterval(ping);
      port.disconnect();
    },
  };
}
