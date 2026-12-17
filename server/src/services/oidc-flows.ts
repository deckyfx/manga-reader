/**
 * Sign-ins with the OpenID Connect provider that have left for it and not yet come back.
 *
 * Everything the callback needs is held here, on the server, under the flow's random `state`: what it is for, the PKCE
 * verifier and nonce, the exact callback address, which client it ran as, and — for a link or a test — the account and
 * session that started it.
 *
 * Each flow is also bound to the browser that started it, by a random value in a short-lived SameSite=Lax cookie (a
 * top-level navigation back from the provider carries it). Without that, somebody could start a sign-in, stop at the
 * provider's redirect and hand the link to another person, whose browser would then finish the sign-in into the first
 * one's account — or link the first one's identity to the second one's account.
 */
import type { OidcClientIdentity } from "@/services/oidc-settings";

/** What a flow is for. */
export type OidcIntent = "login" | "link" | "test";

export interface OidcFlow extends OidcClientIdentity {
  intent: OidcIntent;
  redirectUri: string;
  codeVerifier: string;
  nonce: string;
  /** SHA-256 of the browser-binding cookie's value. */
  browserHash: string;
  /** For a link or a test: who started it, and the hash of the session it started from. */
  userId?: number;
  sessionHash?: string;
  /** For a sign-in: the page to go on to (a path on this server). */
  next?: string;
  /** The settings' generation when it started (`oidcSettingsGeneration`). */
  generation: number;
  /** For a link: the account's unlink count when it started (`OidcFlows.unlinks`). */
  unlinks?: number;
  expiresAt: number;
}

/** The browser-binding cookie. Its path keeps it off every other request. */
export const FLOW_COOKIE = "manga_reader_oidc";
export const FLOW_COOKIE_PATH = "/auth/api/oidc";

/** SHA-256, hex: what is kept of the browser-binding value. */
export function hashBinding(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

export class OidcFlows {
  private readonly flows = new Map<string, OidcFlow>();
  /** Per account, how many unlinks it has asked for since the server started. */
  private readonly unlinkCounts = new Map<number, number>();

  constructor(
    private readonly now: () => number = Date.now,
    /** Ten minutes: long enough to sign in at the provider, passkey prompt and all. */
    readonly ttlMs = 10 * 60_000,
    /**
     * The most of each kind — sign-ins anyone may start, and the links and tests of somebody signed in — so a flood of
     * starts can't grow the map without end.
     */
    private readonly max = 200,
  ) {}

  /**
   * Holds a flow under `state` until its callback, or until it expires. When its kind is full the oldest of that kind
   * goes, rather than the new one being refused: refused, a burst of starts would shut everyone out of signing in for
   * the flows' whole lifetime. Sign-ins, links and an admin's tests are each counted apart, so a flood of one never
   * pushes out another.
   */
  hold(state: string, flow: Omit<OidcFlow, "expiresAt">): void {
    this.prune();
    const ofKind = [...this.flows].filter(([, f]) => f.intent === flow.intent);
    // A map iterates in insertion order: the first of the kind is its oldest
    for (let i = 0; i <= ofKind.length - this.max; i++) this.flows.delete(ofKind[i]![0]);
    this.flows.set(state, { ...flow, expiresAt: this.now() + this.ttlMs });
  }

  /** The flow for `state`, removed: each is finished once. Null when unknown or expired. */
  take(state: string): OidcFlow | null {
    const flow = this.flows.get(state);
    if (!flow) return null;
    this.flows.delete(state);
    return flow.expiresAt >= this.now() ? flow : null;
  }

  /** How many unlinks `userId` has asked for: a link holds this from its start, and is refused once it moves. */
  unlinks(userId: number): number {
    return this.unlinkCounts.get(userId) ?? 0;
  }

  /**
   * Cancels every link `userId` has under way, those still at the provider and those already back and exchanging. An
   * unlink must come before any of them: a link started earlier, for the identity being removed, would otherwise put
   * it back afterwards, on a password typed before the unlink.
   */
  unlinking(userId: number): void {
    this.unlinkCounts.set(userId, this.unlinks(userId) + 1);
    for (const [state, flow] of this.flows) if (flow.intent === "link" && flow.userId === userId) this.flows.delete(state);
  }

  /** Whether nothing has cancelled `flow` (a link) since it started. */
  stillWanted(flow: OidcFlow): boolean {
    return flow.userId !== undefined && flow.unlinks === this.unlinks(flow.userId);
  }

  get size(): number {
    return this.flows.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [state, flow] of this.flows) if (flow.expiresAt < now) this.flows.delete(state);
  }
}

export const oidcFlows = new OidcFlows();

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The page a callback answers with. With `continueTo` it moves on there by itself; it is a page rather than a redirect
 * so the provider's address with the one-time code in it is followed by a navigation this server starts, on its own
 * site: a session cookie just set is sent with the app's first load whatever its SameSite, and the code goes in no
 * Referer. A meta refresh and a script both move on; the link is for when neither runs.
 */
export function callbackPage(opts: { ok: boolean; title: string; message: string; continueTo?: string; linkTo?: string; linkLabel?: string }): Response {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const target = opts.continueTo ?? opts.linkTo ?? "/";
  const label = opts.linkLabel ?? (opts.continueTo ? "Continue" : "Back to Manga Reader");
  const auto = opts.continueTo
    ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(opts.continueTo)}">`
      + `<script nonce="${nonce}">location.replace(${JSON.stringify(opts.continueTo).replace(/</g, "\\u003c")})</script>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(opts.title)} · Manga Reader</title>
${auto}
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#030712;color:#e5e7eb;font:14px/1.5 system-ui,sans-serif;padding:1rem;box-sizing:border-box}
  main{max-width:28rem;width:100%;background:#111827;border:1px solid #1f2937;border-radius:.75rem;padding:1.5rem}
  h1{font-size:1.05rem;margin:0 0 .5rem;color:${opts.ok ? "#86efac" : "#fca5a5"}}
  p{margin:0 0 1rem;color:#9ca3af;overflow-wrap:anywhere}
  a{display:inline-block;color:#fff;background:#4f46e5;padding:.5rem .9rem;border-radius:.5rem;text-decoration:none}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(opts.title)}</h1>
<p>${escapeHtml(opts.message)}</p>
<a href="${escapeHtml(target)}">${escapeHtml(label)}</a>
</main>
</body>
</html>`;
  return new Response(html, {
    status: opts.ok ? 200 : 400,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // The address holds the one-time code: kept out of caches and of any Referer
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      "x-content-type-options": "nosniff",
    },
  });
}
