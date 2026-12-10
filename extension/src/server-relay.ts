/**
 * The background worker's half of talking to the server for a page's content script.
 *
 * A content script's requests count as the website's own, and Chrome now asks before a website reaches a loopback or
 * private-network address — per site, and with a plain-http server on the network not at all, since an https page may
 * not load http content. Requests from the extension's worker are the extension's, made under its host permission,
 * so Translate image sends the page, reads its progress and downloads its result through here.
 *
 * The API key stays here too: a content script never needs it, so a page it runs in has nothing to take.
 */

import { errorMessage, serverApi } from "./api";
import { refusalFromResponse } from "./server-compat";
import { serverFetch } from "./server-fetch";
import { openEventStream, type StreamHandle } from "./sse";
import { loadServerAccess } from "./settings-store";
import type { RelayStreamFromContent, RelayStreamToContent, ResultImageAnswer, TranslatePageAnswer } from "./types";

/** The port a content script opens to read one of the server's event streams. */
export const STREAM_PORT = "server-stream";

/** The streams a content script may ask for: a translation's progress and a published page's revisions. */
const STREAM_PATH = /^\/api\/translate-page\/[A-Za-z0-9_-]{1,64}\/(events|live)$/;

const NO_KEY =
  "No API key is being sent. Make one on the server's account page and paste it into extension settings — and if"
  + " the server's address is plain http on your network, tick the box that allows sending it there.";

/** Sends a page to be translated, as Translate image's first step. */
export async function submitPageTranslation(image: string): Promise<TranslatePageAnswer> {
  const { serverUrl, apiKey } = await loadServerAccess();
  if (!serverUrl) return { ok: false, error: "No server URL configured. Open extension settings." };
  if (!apiKey) return { ok: false, error: NO_KEY };
  try {
    // No sound-effect level: the server's own applies, like its engine
    const { data, error } = await serverApi(serverUrl, apiKey).api["translate-page"].post({ image });
    if (error) return { ok: false, error: errorMessage(error) };
    return { ok: true, jobId: data.job_id, cached: data.cached, serverUrl };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Downloads one revision of a page's result, for a content script to show.
 *
 * The address can come from a message the page itself relayed, and the page is any website, so it is checked before
 * the key goes anywhere: it must be on the configured server, and be this job's result image and nothing else.
 */
export async function fetchResultImage(jobId: string, resultUrl: string): Promise<ResultImageAnswer> {
  const { serverUrl, apiKey } = await loadServerAccess();
  if (!serverUrl) return { ok: false, error: "no server is configured", retry: false };
  let target: URL;
  try {
    target = new URL(resultUrl, `${serverUrl}/`);
  } catch {
    return { ok: false, error: "an unreadable address", retry: false };
  }
  if (target.origin !== new URL(serverUrl).origin) {
    return { ok: false, error: `${target.origin} isn't the configured server`, retry: false };
  }
  const params = [...target.searchParams.keys()];
  const revOnly = params.length === 0 || (params.length === 1 && /^[1-9]\d{0,9}$/.test(target.searchParams.get("rev") ?? ""));
  if (target.pathname !== `/api/translate-page/${encodeURIComponent(jobId)}/result` || !revOnly || target.hash) {
    return { ok: false, error: "that isn't this page's result image", retry: false };
  }

  try {
    const response = await serverFetch(target, {
      headers: apiKey ? { "x-api-key": apiKey } : {},
      // Never show a cached older revision (serverFetch already refuses to follow a redirect with the key attached)
      cache: "no-store",
    });
    // Refused as too old: no retry will change that, only an update will
    const refused = await refusalFromResponse(response);
    if (refused) return { ok: false, error: refused, retry: false };
    if (!response.ok) return { ok: false, error: `the new revision couldn't be loaded (${response.status})`, retry: true };
    const type = response.headers.get("content-type") ?? "image/png";
    return { ok: true, dataUrl: `data:${type};base64,${toBase64(new Uint8Array(await response.arrayBuffer()))}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), retry: true };
  }
}

/**
 * Serves event streams to content scripts over ports: the first message names the stream, and its events go back as
 * they arrive. Either side ending ends the other — a closed port closes the stream, an ended stream the port.
 */
export function serveStreams(): void {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== STREAM_PORT || !port.sender?.tab) return;
    let stream: StreamHandle | null = null;
    let closed = false;
    const send = (msg: RelayStreamToContent): void => {
      if (!closed) port.postMessage(msg);
    };

    port.onDisconnect.addListener(() => {
      closed = true;
      stream?.close();
    });

    port.onMessage.addListener((msg: RelayStreamFromContent) => {
      // The content script keeps the worker awake while it reads, which an open port alone doesn't
      if (msg.type !== "open" || stream) return;
      if (!STREAM_PATH.test(msg.path)) {
        send({ type: "end", reason: "not a stream this extension reads" });
        port.disconnect();
        return;
      }
      void loadServerAccess().then(({ serverUrl, apiKey }) => {
        if (closed) return;
        if (!serverUrl) {
          send({ type: "end", reason: "no server is configured" });
          port.disconnect();
          return;
        }
        stream = openEventStream(`${serverUrl}${msg.path}`, apiKey, {
          onOpen: () => send({ type: "open" }),
          onMessage: (data) => send({ type: "message", data }),
          onEnd: (reason, { retry }) => {
            send({ type: "end", reason, retry });
            closed = true;
            port.disconnect();
          },
        });
      }).catch((err: unknown) => {
        // Settings that can't be read are a stream that can't be opened: said so, rather than a port left waiting
        if (closed) return;
        send({ type: "end", reason: `the settings couldn't be read: ${err instanceof Error ? err.message : String(err)}` });
        closed = true;
        port.disconnect();
      });
    });
  });
}

/** Base64 of a byte array, a chunk at a time so a large image doesn't overflow the argument list. */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
