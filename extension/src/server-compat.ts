/**
 * Whether this extension and the user's server can work together, and what to say when they can't. Pure: the
 * options page and the popup read `/health` and hand it here; every failed server call hands its status here.
 *
 * The contract is server/src/shared/client-compat.ts: the server publishes the API it speaks (`api`) and the oldest
 * extension it serves (`min_client.extension`), and refuses an older one with 426 everywhere but `/health`.
 */
import { API_VERSION, compareVersions, isVersion, type ClientTooOld } from "../../server/src/shared/client-compat";

/** What `/health` says about compatibility. Loose on purpose: a server from before the contract sends neither field. */
export interface HealthCompat {
  api?: number;
  min_client?: { extension?: string };
}

export type CompatVerdict =
  | { state: "ok" }
  /** A server from before the contract (no `api`), or one speaking an older API than this extension. */
  | { state: "server-older"; api: number | null }
  /** A server speaking a newer API: this extension may be missing what it expects. */
  | { state: "server-newer"; api: number }
  /** The server refuses this version; everything but `/health` answers 426. */
  | { state: "extension-too-old"; version: string; minVersion: string };

/**
 * Decides from a `/health` answer and this extension's version. A server that refuses this extension outranks every
 * other finding, since nothing else will work until it updates. A version that can't be compared — this one or the
 * server's minimum — decides nothing, rather than warning about something that may not be so.
 */
export function compatVerdict(health: HealthCompat, version: string, apiVersion: number = API_VERSION): CompatVerdict {
  const minVersion = health.min_client?.extension;
  if (typeof minVersion === "string" && isVersion(minVersion) && isVersion(version) && compareVersions(version, minVersion) < 0) {
    return { state: "extension-too-old", version, minVersion };
  }
  const api = typeof health.api === "number" && Number.isInteger(health.api) ? health.api : null;
  if (api === null || api < apiVersion) return { state: "server-older", api };
  if (api > apiVersion) return { state: "server-newer", api };
  return { state: "ok" };
}

/**
 * How to get a newer extension, said once for the banner and every refusal. Both ways it is installed: Chrome
 * updates one from the Web Store itself, but never one loaded unpacked, whose Update button only reloads its folder.
 */
export const UPDATE_HINT =
  "From the Chrome Web Store it updates by itself within a few hours; to update now, open chrome://extensions, turn on"
  + " Developer mode and click Update. Loaded unpacked, it needs the newer build: rebuild it or download the new dist/"
  + " folder, put it where the old one was, and reload the extension.";

/** A banner's words: a heading, a line under it, and how loud it is. */
export interface CompatNotice {
  tone: "warn" | "bad";
  title: string;
  text: string;
}

/** The banner for a verdict; null when there is nothing to say. */
export function compatNotice(verdict: CompatVerdict, apiVersion: number = API_VERSION): CompatNotice | null {
  switch (verdict.state) {
    case "ok":
      return null;
    case "extension-too-old":
      return {
        tone: "bad",
        title: "Update this extension",
        text: `This server needs version ${verdict.minVersion} or later and this is ${verdict.version}, so it will refuse`
          + ` the extension's requests until it updates. Region scan still works with both reading and translating set to`
          + ` This browser. ${UPDATE_HINT}`,
      };
    case "server-older":
      return {
        tone: "warn",
        title: "Your server is older than this extension",
        text: "Update the server to get everything this extension offers. Until then, something it can't do yet may"
          + " say the server needs updating; the rest works as before.",
      };
    case "server-newer":
      return {
        tone: "warn",
        title: "Your server is newer than this extension",
        text: `It speaks version ${verdict.api} of the API and this extension version ${apiVersion}, so some things may`
          + ` not work until the extension updates. ${UPDATE_HINT}`,
      };
  }
}

/**
 * What to tell the user when the server refused this extension as too old (426): the server's own words, which name
 * the versions, and how to update. Null for any other status, so callers fall back to their usual message.
 */
export function refusalMessage(status: unknown, body: unknown): string | null {
  if (status !== 426) return null;
  const said = body && typeof body === "object" ? (body as Partial<ClientTooOld>).error : undefined;
  const why = typeof said === "string" && said ? said : "This extension is too old for this server.";
  return `${why} ${UPDATE_HINT}`;
}

/** {@link refusalMessage} for a raw `Response`, reading its body only when it is a 426. */
export async function refusalFromResponse(response: Response): Promise<string | null> {
  if (response.status !== 426) return null;
  const body: unknown = await response.json().catch(() => null);
  return refusalMessage(426, body);
}
