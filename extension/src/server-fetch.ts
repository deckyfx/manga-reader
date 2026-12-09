/**
 * The one transport for requests to the user's own server: it names this extension (`X-Client: extension/0.2.1`,
 * see server/src/shared/client-compat.ts) and refuses redirects.
 *
 * Only requests to that server go through here. Hugging Face, tessdata, the sites being read and Chrome's translator
 * are called with plain `fetch`, so they are never told which extension, or which version of it, is asking.
 */
import { CLIENT_HEADER, clientHeaderValue } from "../../server/src/shared/client-compat";

/**
 * This build's version, from its manifest. Null where there is no extension runtime to ask (a unit test), in which
 * case requests simply go without the header — which the server serves as it would any client that doesn't say.
 */
export function extensionVersion(): string | null {
  const runtime = (globalThis as { chrome?: { runtime?: { getManifest?: () => { version: string } } } }).chrome?.runtime;
  return typeof runtime?.getManifest === "function" ? runtime.getManifest().version : null;
}

/** The header naming this extension, or nothing when its version can't be read. */
export function clientHeaders(): Record<string, string> {
  const version = extensionVersion();
  return version ? { [CLIENT_HEADER]: clientHeaderValue("extension", version) } : {};
}

/**
 * `fetch` for the user's server: the caller's headers plus `X-Client`, and redirects refused.
 *
 * `fetch` follows a redirect by default and keeps custom headers when it does — including a cross-origin one — so a
 * server or proxy answering with a 3xx elsewhere would receive the API key. Nothing this extension talks to has a
 * reason to redirect, so a redirect is an error. It is set here, after whatever the caller passed, so a per-call
 * option can't switch it back on.
 */
export const serverFetch: typeof fetch = Object.assign(
  (input: RequestInfo | URL, init?: RequestInit) => {
    // A Request carries its own headers; they are the base when the call passes none of its own
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    for (const [name, value] of Object.entries(clientHeaders())) headers.set(name, value);
    return fetch(input, { ...init, headers, redirect: "error" });
  },
  { preconnect: fetch.preconnect },
);
