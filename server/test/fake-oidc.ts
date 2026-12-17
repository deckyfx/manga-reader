import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { CryptoKey, JWK } from "jose";

/**
 * A small OpenID Connect provider for tests, in-process on a random port: discovery, keys,
 * an authorize endpoint that signs in whoever {@link FakeOidcProvider.user} is without asking,
 * and a token endpoint that checks the client, the code, the redirect URI and PKCE like a
 * real one. Knobs on {@link FakeOidcProvider.tamper} make it misbehave in one way at a time.
 *
 * Never a real provider: nothing here talks to anything but itself. Taken from AnpanOS's tests, where the same flow
 * was first built against Pocket ID.
 */

interface Issued { clientId: string; redirectUri: string; nonce: string; challenge: string; sub: string; email: string | null; username: string }

export interface Tamper {
  /** Sign the ID token with a key the JWKS does not hold. */
  foreignKey?: boolean;
  nonce?: string;
  audience?: string | string[];
  issuer?: string;
  /** Seconds from now; negative for an expired token. */
  expiresIn?: number;
  /** Answer the token request with this OAuth error. */
  tokenError?: string;
  /** What discovery says the issuer is. */
  discoveryIssuer?: string;
  /** A query discovery puts on the authorization endpoint, as the spec allows. */
  authorizeQuery?: string;
  /** Run while a token request waits for its answer: something changing mid-exchange. */
  duringToken?: () => Promise<void> | void;
}

export class FakeOidcProvider {
  readonly clientId = "manga-reader-test-client";
  readonly clientSecret = "s3cret value+/=";
  /** Who signs in at the next authorize. */
  user = { sub: "pocket-user-1", email: "ana@example.com" as string | null, username: "ana" };
  tamper: Tamper = {};
  /** Every authorize request's query, newest last. */
  readonly authorizeRequests: URLSearchParams[] = [];
  /** How the last token request authenticated the client. */
  lastClientAuth: "basic" | "post" | "none" | null = null;

  private server!: ReturnType<typeof Bun.serve>;
  private key!: CryptoKey;
  private foreign!: CryptoKey;
  private jwk!: JWK;
  private readonly codes = new Map<string, Issued>();

  /**
   * @param host - How the issuer names this server: 127.0.0.1 in tests; `localhost` for a
   *   browser check, so it is another site than an app at 127.0.0.1.
   * @param port - 0 for any free port.
   */
  constructor(private readonly host = "127.0.0.1", private readonly port = 0) {}

  get issuer(): string { return `http://${this.host}:${this.server.port}`; }

  async start(): Promise<this> {
    const pair = await generateKeyPair("RS256");
    this.key = pair.privateKey;
    this.foreign = (await generateKeyPair("RS256")).privateKey;
    this.jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    // On this machine only: it signs in whoever asks, without a prompt
    this.server = Bun.serve({ port: this.port, hostname: this.host, fetch: req => this.handle(req) });
    return this;
  }

  stop(): void { this.server.stop(true); }

  /** How many times discovery was read. */
  discoveries = 0;

  reset(): void {
    this.tamper = {};
    this.discoveries = 0;
    this.user = { sub: "pocket-user-1", email: "ana@example.com", username: "ana" };
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    switch (url.pathname) {
      case "/.well-known/openid-configuration":
        this.discoveries++;
        return Response.json({
          issuer: this.tamper.discoveryIssuer ?? this.issuer,
          authorization_endpoint: `${this.issuer}/authorize${this.tamper.authorizeQuery ? `?${this.tamper.authorizeQuery}` : ""}`,
          token_endpoint: `${this.issuer}/api/oidc/token`,
          jwks_uri: `${this.issuer}/.well-known/jwks.json`,
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
          code_challenge_methods_supported: ["S256"],
        });
      case "/.well-known/jwks.json":
        return Response.json({ keys: [this.jwk] });
      case "/authorize":
        return this.authorize(url.searchParams);
      case "/api/oidc/token":
        return this.token(req);
    }
    return new Response("not found", { status: 404 });
  }

  /** Signs the current user in at once and sends the browser back with a code. */
  private authorize(q: URLSearchParams): Response {
    this.authorizeRequests.push(q);
    const redirectUri = q.get("redirect_uri") ?? "";
    const back = new URL(redirectUri);
    back.searchParams.set("state", q.get("state") ?? "");
    back.searchParams.set("iss", this.issuer);
    if (q.get("client_id") !== this.clientId || q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256") {
      back.searchParams.set("error", "invalid_request");
      back.searchParams.set("error_description", "bad authorize request");
      return Response.redirect(back.toString(), 302);
    }
    const code = crypto.randomUUID();
    this.codes.set(code, {
      clientId: this.clientId, redirectUri, nonce: q.get("nonce") ?? "", challenge: q.get("code_challenge") ?? "",
      sub: this.user.sub, email: this.user.email, username: this.user.username,
    });
    back.searchParams.set("code", code);
    return Response.redirect(back.toString(), 302);
  }

  private async token(req: Request): Promise<Response> {
    const form = new URLSearchParams(await req.text());
    await this.tamper.duringToken?.();
    const fail = (error: string, status = 400) => Response.json({ error, error_description: `fake provider: ${error}` }, { status });
    if (this.tamper.tokenError) return fail(this.tamper.tokenError);

    let clientId: string | null = null;
    let secret: string | null = null;
    const auth = req.headers.get("authorization");
    if (auth?.startsWith("Basic ")) {
      const [id, sec] = atob(auth.slice(6)).split(":").map(s => decodeURIComponent(s.replace(/\+/g, " ")));
      clientId = id ?? null; secret = sec ?? null; this.lastClientAuth = "basic";
    } else if (form.has("client_secret")) {
      clientId = form.get("client_id"); secret = form.get("client_secret"); this.lastClientAuth = "post";
    } else {
      clientId = form.get("client_id"); this.lastClientAuth = "none";
    }
    if (clientId !== this.clientId || secret !== this.clientSecret) return fail("invalid_client", 401);

    const issued = this.codes.get(form.get("code") ?? "");
    this.codes.delete(form.get("code") ?? "");
    if (!issued) return fail("invalid_grant");
    if (form.get("redirect_uri") !== issued.redirectUri) return fail("invalid_grant");
    const verifier = form.get("code_verifier") ?? "";
    const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
    if (challenge !== issued.challenge) return fail("invalid_grant");

    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({
      nonce: this.tamper.nonce ?? issued.nonce,
      ...(issued.email ? { email: issued.email } : {}),
      preferred_username: issued.username,
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(this.tamper.issuer ?? this.issuer)
      .setAudience(this.tamper.audience ?? issued.clientId)
      .setSubject(issued.sub)
      .setIssuedAt(now)
      .setExpirationTime(now + (this.tamper.expiresIn ?? 300))
      .sign(this.tamper.foreignKey ? this.foreign : this.key);
    return Response.json({ access_token: "at", token_type: "Bearer", expires_in: 300, id_token: idToken });
  }
}
