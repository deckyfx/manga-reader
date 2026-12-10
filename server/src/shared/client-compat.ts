/**
 * Which clients this server works with. Browser-safe: the extension imports it, so both sides read the same words.
 *
 * A client names itself in every request (`X-Client: extension/0.2.1`, `desktop/1.2.3`); the server publishes what
 * it speaks in `/health` (`api`, `min_client`), which answers every client, refused or not, so a client that is
 * turned away can still find out why. A server refuses (426) only a known client below its minimum; a request
 * without the header, or with one it can't read, is served as before — the SPA, a browser, an older client.
 *
 * New features are announced through `/api/settings`' `capabilities`, not by raising `API_VERSION`.
 */

/**
 * Raised only for a breaking change: a route removed, a field renamed, a meaning changed. When it is, keep the old
 * behaviour working for a release too — the Chrome Web Store can hold an extension's update back for days.
 */
export const API_VERSION = 1;

export const CLIENT_KINDS = ["extension", "desktop"] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];

/**
 * The oldest version of each client this server serves. Raise one only for a breaking change, and only once the
 * client that copes with it has been out for a release.
 */
export const MIN_CLIENT_VERSIONS: Record<ClientKind, string> = {
  extension: "0.0.0",
  desktop: "0.0.0",
};

/** The request header a client names itself in. */
export const CLIENT_HEADER = "X-Client";

export interface ClientId {
  kind: ClientKind;
  version: string;
}

/** A version taken apart: three numbers and the prerelease's dot-separated identifiers (empty for a release). */
interface Version {
  core: [number, number, number];
  pre: string[];
}

// x.y.z, an optional -prerelease, and an optional +build, which semver says is ignored when comparing. As semver has
// it, a number has no leading zero (`01`), in the three or in a prerelease identifier; `01a` is a word, so it may
const NUMBER = "(?:0|[1-9]\\d*)";
const IDENTIFIER = `(?:${NUMBER}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const VERSION = new RegExp(
  `^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

function parseVersion(value: string): Version | null {
  const match = VERSION.exec(value);
  if (!match) return null;
  const core = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number];
  if (!core.every(Number.isSafeInteger)) return null;
  return { core, pre: match[4] ? match[4].split(".") : [] };
}

/** Whether a string is a version `compareVersions` can order. */
export const isVersion = (value: string): boolean => parseVersion(value) !== null;

/**
 * Whether a release may carry this version: a version as above, without `+build`, which a Docker tag can't hold.
 * build.ts holds `--version` to it, so a tag the client check couldn't read (`server-v01.2.3`) is never published.
 */
export const isReleaseVersion = (value: string): boolean => isVersion(value) && !value.includes("+");

/**
 * Semver's order for two prerelease identifiers: numbers by value, below any word; words by their characters. A number
 * may be longer than a double holds exactly, so with no leading zeros it is ordered by length, then by its digits.
 */
function compareIdentifier(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) return a.length !== b.length ? Math.sign(a.length - b.length) : a < b ? -1 : a > b ? 1 : 0;
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * -1, 0 or 1 as `a` is older than, the same as or newer than `b`, by semver's rules: a prerelease sorts below its
 * release (`1.2.0-rc.1` < `1.2.0`), and build metadata is ignored. Throws on something that isn't a version, so a
 * typo in `MIN_CLIENT_VERSIONS` is found rather than quietly letting everybody through.
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) throw new Error(`not a version: ${left ? b : a}`);
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return Math.sign(left.core[i]! - right.core[i]!);
  }
  if (left.pre.length === 0 || right.pre.length === 0) return Math.sign(right.pre.length - left.pre.length);
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const order = compareIdentifier(left.pre[i]!, right.pre[i]!);
    if (order !== 0) return order;
  }
  return Math.sign(left.pre.length - right.pre.length);
}

/**
 * `extension/0.2.1` → `{ kind: "extension", version: "0.2.1" }`. Null for anything else — no header, a kind this
 * server doesn't know, a version it can't read — which the server serves as it would without the header.
 */
export function parseClientHeader(value: string | null | undefined): ClientId | null {
  // Longer than any real one; a header is not where somebody gets to make the server parse a novel
  if (!value || value.length > 64) return null;
  const slash = value.indexOf("/");
  if (slash < 0) return null;
  const kind = value.slice(0, slash).trim().toLowerCase();
  const version = value.slice(slash + 1).trim();
  if (!(CLIENT_KINDS as readonly string[]).includes(kind) || !isVersion(version)) return null;
  return { kind: kind as ClientKind, version };
}

/** What a client sends: `clientHeaderValue("extension", "0.2.1")` → `extension/0.2.1`. */
export const clientHeaderValue = (kind: ClientKind, version: string): string => `${kind}/${version}`;

/** What the 426 carries: why, and the versions involved, so a client can say it in its own words too. */
export interface ClientTooOld {
  error: string;
  client: ClientKind;
  version: string;
  min_version: string;
}

const CLIENT_NAMES: Record<ClientKind, string> = { extension: "extension", desktop: "desktop app" };

/** Null when the client may be served; otherwise the refusal, worded for the person using it. */
export function clientRefusal(client: ClientId, minimums: Record<ClientKind, string>): ClientTooOld | null {
  const min = minimums[client.kind];
  if (compareVersions(client.version, min) >= 0) return null;
  return {
    error: `This ${CLIENT_NAMES[client.kind]} (${client.version}) is too old for this server; update it to ${min} or later.`,
    client: client.kind,
    version: client.version,
    min_version: min,
  };
}
