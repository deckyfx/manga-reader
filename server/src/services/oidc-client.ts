/**
 * The relying-party half of OpenID Connect's authorization code flow, for signing in with a provider such as Pocket ID,
 * Authelia, Keycloak or Google — any that publishes a discovery document.
 *
 * Built on `jose` rather than a whole client library: discovery, PKCE, one token request and a check of the ID token
 * against the provider's keys is a page of code, and keeping it here leaves no second library's defaults to audit. The
 * ID token comes straight from the token endpoint, and is still verified in full: its signature against the provider's
 * published keys, its issuer, audience, expiry and the nonce this flow sent.
 */
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { isLoopbackHost, issuerProblem } from "@/lib/oidc-issuer";

/** What the discovery document must say. */
export interface ProviderMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
}

/** The client a flow runs as. */
export interface OidcClientConfig {
  issuer: string;
  clientId: string;
  /** "" for a public client: PKCE alone. */
  clientSecret: string;
}

/** Who the provider says signed in. */
export interface OidcIdentity {
  issuer: string;
  subject: string;
  /** Email, preferred username or name, for showing only: never matched to an account. */
  label: string | null;
}

/** A failure to show the person: what went wrong, in words they can act on. */
export class OidcError extends Error {}

/** A fresh random value, base64url: states, nonces, PKCE verifiers and the browser binding. */
export function randomToken(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

/** The PKCE S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
}

const HTTP_TIMEOUT_MS = 10_000;
const DISCOVERY_TTL_MS = 10 * 60_000;
const LABEL_MAX = 128;

/**
 * Whether a discovered endpoint is usable: https, or plain http to this machine, as for the issuer — the token endpoint
 * carries the client secret and answers with the ID token. Unlike the issuer it may carry a query (discovery allows one;
 * the flow's parameters are added to it), but no fragment or user name.
 */
export function endpointUsable(value: unknown): value is string {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
}

/** Fetch with a time limit, a network failure turned into an OidcError that names the place. */
async function fetchFrom(what: string, url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (err) {
    const reason = err instanceof Error && err.name === "TimeoutError" ? "it didn't answer in time" : "it couldn't be reached";
    throw new OidcError(`Couldn't get ${what} from ${url}: ${reason}`);
  }
}

/** A JSON object from a response, or an OidcError. */
async function jsonObject(what: string, res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json();
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // Said below
  }
  throw new OidcError(`The ${what} isn't JSON`);
}

/** A jose failure in plain words. */
function describeJoseError(err: unknown): string {
  if (err instanceof joseErrors.JWTExpired) return "it has expired (is this machine's clock right?)";
  if (err instanceof joseErrors.JWTClaimValidationFailed) return `its ${err.claim} claim is wrong (${err.reason})`;
  if (err instanceof joseErrors.JWSSignatureVerificationFailed) return "its signature doesn't match the provider's keys";
  if (err instanceof joseErrors.JWKSNoMatchingKey) return "none of the provider's keys matches it";
  return err instanceof Error ? err.message : String(err);
}

export class OidcClient {
  private readonly discovered = new Map<string, { metadata: ProviderMetadata; expiresAt: number }>();
  private readonly keySets = new Map<string, JWTVerifyGetKey>();
  /**
   * Discoveries under way, per issuer: anybody may start a sign-in, so starts arriving while the cache is empty share
   * one request to the provider rather than sending one each.
   */
  private readonly discovering = new Map<string, Promise<ProviderMetadata>>();
  /** Raised by every forget(): a discovery that started before one isn't kept, so it can't put back what was forgotten. */
  private generation = 0;

  /**
   * The provider's metadata from `<issuer>/.well-known/openid-configuration`, kept ten minutes. Its `issuer` must be
   * the configured one exactly: the ID token's `iss` is checked against it, and a provider calling itself something
   * else is set up wrong or isn't the one meant.
   */
  async discover(issuer: string): Promise<ProviderMetadata> {
    const cached = this.discovered.get(issuer);
    if (cached && cached.expiresAt > Date.now()) return cached.metadata;

    const problem = issuerProblem(issuer);
    if (problem) throw new OidcError(problem);
    const running = this.discovering.get(issuer);
    if (running) return running;
    const startedIn = this.generation;
    const lookup = this.readMetadata(issuer)
      .then((metadata) => {
        if (startedIn === this.generation) this.discovered.set(issuer, { metadata, expiresAt: Date.now() + DISCOVERY_TTL_MS });
        return metadata;
      })
      .finally(() => {
        if (this.discovering.get(issuer) === lookup) this.discovering.delete(issuer);
      });
    this.discovering.set(issuer, lookup);
    return lookup;
  }

  /** One read of the provider's discovery document, checked. */
  private async readMetadata(issuer: string): Promise<ProviderMetadata> {
    const url = `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
    const res = await fetchFrom("the provider's configuration", url, { headers: { accept: "application/json" } });
    if (!res.ok) throw new OidcError(`The provider's configuration at ${url} answered ${res.status}: check the issuer`);
    const doc = await jsonObject("provider's configuration", res);

    if (doc.issuer !== issuer) {
      throw new OidcError(`The provider calls itself ${JSON.stringify(doc.issuer)}, not ${JSON.stringify(issuer)}. Use exactly its name as the issuer.`);
    }
    for (const key of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
      if (!endpointUsable(doc[key])) throw new OidcError(`The provider's configuration has no usable ${key}`);
    }
    const methods = doc.token_endpoint_auth_methods_supported;
    const metadata: ProviderMetadata = {
      issuer,
      authorization_endpoint: doc.authorization_endpoint as string,
      token_endpoint: doc.token_endpoint as string,
      jwks_uri: doc.jwks_uri as string,
      token_endpoint_auth_methods_supported: Array.isArray(methods) ? methods.filter((m): m is string => typeof m === "string") : undefined,
    };
    return metadata;
  }

  /** Forgets what was discovered, so the next flow reads the provider afresh (after its settings change). */
  forget(): void {
    this.generation += 1;
    this.discovered.clear();
    // A discovery under way is of the settings before: the next one starts afresh rather than waiting on it
    this.discovering.clear();
    this.keySets.clear();
  }

  /** Where to send the browser: the provider's authorization endpoint with this flow's values. */
  async authorizationUrl(client: OidcClientConfig, params: { redirectUri: string; state: string; nonce: string; codeVerifier: string }): Promise<string> {
    const provider = await this.discover(client.issuer);
    const url = new URL(provider.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    // The answer comes back in the address: a SameSite=Lax cookie (the flow's binding) isn't sent with a form_post
    url.searchParams.set("response_mode", "query");
    url.searchParams.set("client_id", client.clientId);
    url.searchParams.set("redirect_uri", params.redirectUri);
    url.searchParams.set("scope", "openid profile email");
    url.searchParams.set("state", params.state);
    url.searchParams.set("nonce", params.nonce);
    url.searchParams.set("code_challenge", pkceChallenge(params.codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  /** Trades the code for tokens and verifies the ID token. Throws OidcError, with a reason to show, for anything wrong. */
  async finish(client: OidcClientConfig, params: { code: string; redirectUri: string; codeVerifier: string; nonce: string }): Promise<OidcIdentity> {
    const provider = await this.discover(client.issuer);

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    const methods = provider.token_endpoint_auth_methods_supported;
    if (!client.clientSecret) {
      body.set("client_id", client.clientId);
    } else if (!methods || methods.includes("client_secret_basic")) {
      // The spec's default. Both parts are form-encoded first (RFC 6749 §2.3.1)
      const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");
      headers.authorization = `Basic ${btoa(`${enc(client.clientId)}:${enc(client.clientSecret)}`)}`;
    } else {
      body.set("client_id", client.clientId);
      body.set("client_secret", client.clientSecret);
    }

    const res = await fetchFrom("tokens", provider.token_endpoint, { method: "POST", headers, body });
    const tokens = await jsonObject("token response", res);
    if (!res.ok) {
      const reason = [tokens.error, tokens.error_description].filter((v) => typeof v === "string").join(": ");
      throw new OidcError(`The provider refused the sign-in (${res.status}${reason ? `, ${reason}` : ""}). Check the client ID, the client secret and the callback address registered there.`);
    }
    if (typeof tokens.id_token !== "string") throw new OidcError("The provider sent no ID token: is the openid scope allowed for this client?");

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(tokens.id_token, this.keysFor(provider.jwks_uri), {
        issuer: provider.issuer,
        audience: client.clientId,
        clockTolerance: 60,
        requiredClaims: ["sub", "exp", "iat", "nonce"],
      }));
    } catch (err) {
      throw new OidcError(`The ID token didn't verify: ${describeJoseError(err)}`);
    }
    if (payload.nonce !== params.nonce) throw new OidcError("The ID token isn't for this sign-in (its nonce doesn't match)");
    // Issued to this client alone: OpenID Connect has a token naming others too refused unless they are trusted, and
    // nothing here says another client is
    if (Array.isArray(payload.aud) && payload.aud.some((aud) => aud !== client.clientId)) throw new OidcError("The ID token was issued to other clients as well");
    if (typeof payload.sub !== "string" || payload.sub === "") throw new OidcError("The ID token names nobody (no subject)");

    const label = [payload.email, payload.preferred_username, payload.name].find((v): v is string => typeof v === "string" && v.trim() !== "");
    return { issuer: provider.issuer, subject: payload.sub, label: label ? label.trim().slice(0, LABEL_MAX) : null };
  }

  /** The provider's keys, fetched when first needed and fetched again by jose when they rotate. */
  private keysFor(jwksUri: string): JWTVerifyGetKey {
    let keys = this.keySets.get(jwksUri);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(jwksUri), { timeoutDuration: HTTP_TIMEOUT_MS });
      this.keySets.set(jwksUri, keys);
    }
    return keys;
  }
}

/** The one client the routes use. */
export const oidcClient = new OidcClient();
