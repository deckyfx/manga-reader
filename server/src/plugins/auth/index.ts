/**
 * Who is asking (`/auth/api`), and the guard the other areas use.
 *
 * GET  /auth/api/me        the signed-in account, or null, plus whether the server still needs setting up
 * POST /auth/api/setup     create the first admin — only while there are no accounts at all, with the setup key
 * POST /auth/api/register  create your own account, when an admin has switched registration on
 * POST /auth/api/login     sign in, setting the session cookie
 * POST /auth/api/login/totp      finish a sign-in with a code from an authenticator app
 * POST /auth/api/login/recovery  finish a sign-in with a recovery code
 * POST   /auth/api/login/passkey/options  the WebAuthn request for a sign-in waiting on a second factor
 * POST   /auth/api/login/passkey          finish that sign-in with the authenticator's answer
 * GET    /auth/api/passkeys      the passkeys on this account
 * POST   /auth/api/passkeys/options  start enrolling one (signed in; a passkey never creates an account)
 * POST   /auth/api/passkeys      store the new passkey
 * DELETE /auth/api/passkeys/:id  remove one (password required)
 * GET    /auth/api/totp         the authenticators on this account
 * POST   /auth/api/totp         add one: returns the secret and the otpauth:// URI to scan
 * POST   /auth/api/totp/:id/confirm  prove the app has it; the first one answers with the recovery codes
 * DELETE /auth/api/totp/:id     remove one (password required)
 * POST /auth/api/recovery        replace the recovery codes
 * POST /auth/api/logout    end this session
 * POST /auth/api/password  change your own password (every other session is signed out)
 * PATCH  /auth/api/me            your display name, email and switches (in a browser)
 * PUT    /auth/api/avatar        set or replace your picture (multipart `avatar`)
 * DELETE /auth/api/avatar        remove it, back to your initials
 * GET    /auth/api/avatars/:file a picture, for any signed-in account
 * GET/POST/DELETE /auth/api/keys  your API keys for the extension and the desktop app
 * GET    /auth/api/sessions     where this account is signed in
 * DELETE /auth/api/sessions/:id sign one of them out
 * POST   /auth/api/oidc/login     → { url }: sign in at the OpenID Connect provider (only once switched on and tested)
 * POST   /auth/api/oidc/link      → { url }: link an identity there to this account (password required)
 * POST   /auth/api/oidc/test      → { url }: an admin's round trip with the saved settings, which proves them
 * GET    /auth/api/oidc/links     this account's linked identities, and whether the provider is set up
 * DELETE /auth/api/oidc/links/:id unlink one
 * GET    /auth/api/oidc/callback  where the provider sends the browser back: an HTML page that moves on
 *
 * `/read/api` stays public. `/studio/api`, `/manage/api` and the tool routes go through `requireRole`.
 */
import Elysia, { t } from "elysia";
import { childLogger } from "@/lib/logger";
import { ErrBody } from "@/lib/schemas";
import { RateLimiter } from "@/lib/rate-limit";
import { env } from "@/env";
import {
  AUTH_FAILED,
  authenticate,
  checkTotp,
  removeTotpDevice,
  spendMfaAttempt,
  withAccountLock,
  endMfaChallenge,
  issueRecoveryCodes,
  pendingUser,
  secondFactors,
  startMfaChallenge,
  hashSecret,
  newSessionRow,
  useRecoveryCode,
  createApiKey,
  endSession,
  hasRole,
  hashPassword,
  needsSetup,
  SESSION_COOKIE,
  startPasswordSession,
  startSession,
  userForApiKey,
  userForSession,
  verifyPassword,
  type Principal,
} from "@/services/auth";
import { ApiKeyStore, CredentialStore, MfaChallengeStore, normaliseUsername, RecoveryCodeStore, SessionStore, TotpDeviceStore, UserStore } from "@/stores/user-store";
import { newTotpSecret, otpauthUri, verifyTotp } from "@/services/totp";
import { authenticationOptions, registrationOptions, saveRegistration, verifyAssertion } from "@/services/passkeys";
import { USER_ROLES, type User, type UserRole } from "@/db/schema";
import { serverPolicy } from "@/services/server-settings";
import { displayNameValue, emailValue, PASSWORD_RULE, USERNAME_RULE } from "@/shared/account-rules";
import { AVATAR_FILE, avatarsDir, AvatarRejected, avatarUrls, clearAvatar, setAvatar } from "@/services/avatars";
import { join } from "node:path";
import { createFirstAdmin } from "@/services/first-admin";
import { OidcError, oidcClient, randomToken } from "@/services/oidc-client";
import { callbackPage, FLOW_COOKIE, FLOW_COOKIE_PATH, hashBinding, oidcFlows, type OidcFlow, type OidcIntent } from "@/services/oidc-flows";
import { markOidcVerified, oidcClientIdentity, oidcConfig, oidcConfigured, oidcSettingsGeneration, oidcUsable, oidcUsableNow, oidcVerified, issuerToKeepNow, passwordsRefused, passwordsRefusedNow, sameOidcSettings } from "@/services/oidc-settings";
import { runtime } from "@/runtime-config";
import { OauthAccountStore } from "@/stores/user-store";
import { currentSetupKey, setupKeyMatches } from "@/setup/setup-key";

const log = childLogger("auth");

const Username = t.String({ ...USERNAME_RULE });
const Password = t.String({ ...PASSWORD_RULE });

/** Where an account's picture is served, at 256 and 64 pixels; null for an account that has none. */
export const AvatarSchema = t.Nullable(t.Object({ large: t.String(), small: t.String() }));

export const UserSchema = t.Object({
  id: t.Integer(),
  username: t.String(),
  display_name: t.Nullable(t.String()),
  role: t.UnionEnum([...USER_ROLES]),
  /** Whether the reader shows this account adult series. */
  show_adult: t.Boolean(),
  /** Whether this account wants the server resource monitor on its pages (offered to those who may read it). */
  resource_monitor: t.Boolean(),
  disabled: t.Boolean(),
  email: t.Nullable(t.String()),
  /** The account's picture at two sizes (256 and 64 pixels), or null: the client draws initials instead. */
  avatar: AvatarSchema,
  last_seen_at: t.Nullable(t.String()),
  created_at: t.String(),
});

export const toUser = (user: User) => ({
  id: user.id,
  username: user.username,
  display_name: user.displayName,
  role: (USER_ROLES as readonly string[]).includes(user.role) ? (user.role as UserRole) : ("reader" as const),
  disabled: user.disabledAt !== null,
  email: user.email,
  avatar: avatarUrls(user.avatar),
  show_adult: user.showAdult,
  resource_monitor: user.showResourceMonitor,
  last_seen_at: user.lastSeenAt,
  created_at: user.createdAt,
});

/** Either a session was created (`user`), or a second factor is still needed (`challenge`). */
const LoginResult = t.Object({
  user: t.Nullable(UserSchema),
  mfa_required: t.Boolean(),
  methods: t.Array(t.UnionEnum(["totp", "passkey"])),
  challenge: t.Nullable(t.String()),
});

export const SessionSchema = t.Object({
  id: t.String(),
  /** The session this request came in on, which the UI marks rather than offers to end. */
  current: t.Boolean(),
  user_agent: t.Nullable(t.String()),
  last_seen_at: t.String(),
  created_at: t.String(),
  expires_at: t.String(),
});

const PasskeySchema = t.Object({
  id: t.String(),
  name: t.String(),
  last_used_at: t.Nullable(t.String()),
  created_at: t.String(),
});

const TotpDeviceSchema = t.Object({
  id: t.Integer(),
  name: t.String(),
  /** False while the enrolment is half-finished: such a device guards nothing. */
  confirmed: t.Boolean(),
  last_used_at: t.Nullable(t.String()),
  created_at: t.String(),
});

const ApiKeySchema = t.Object({
  id: t.Integer(),
  name: t.String(),
  prefix: t.String(),
  last_used_at: t.Nullable(t.String()),
  revoked: t.Boolean(),
  created_at: t.String(),
});

/**
 * Resolves who is asking, from the session cookie or an `X-Api-Key` header. Adds `principal` to the context; it is
 * null for anyone signed out, which is fine for the reader and refused everywhere else.
 */
export const authContext = new Elysia({ name: "auth-context" })
  .derive({ as: "global" }, async ({ cookie, headers }): Promise<{ principal: Principal | null }> => {
    const key = headers["x-api-key"];
    if (key) {
      const match = await userForApiKey(key);
      if (match) {
        void ApiKeyStore.touch(match.apiKeyId);
        return { principal: { user: match.user, via: "api-key", apiKeyId: match.apiKeyId } };
      }
      return { principal: null };
    }
    const token = cookie[SESSION_COOKIE]?.value;
    if (typeof token !== "string" || token.length === 0) return { principal: null };
    const user = await userForSession(token);
    return { principal: user ? { user, via: "session" } : null };
  });

/**
 * Guards a whole area: 401 when nobody is signed in, 403 when the account isn't allowed. Use it with `.use()` inside
 * the plugin it protects, before its routes.
 */
export const requireRole = (role: UserRole) =>
  new Elysia({ name: `require-${role}` })
    .use(authContext)
    .onBeforeHandle({ as: "scoped" }, ({ principal, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      if (!hasRole(principal.user, role)) return status(403, { error: `this needs the ${role} role` });
      return undefined;
    });

/** Sets or clears the session cookie. Secure is set only over https, so a loopback server still works. */
type Server = { requestIP: (request: Request) => { address: string } | null } | null;

/** Requests whose direct peer is a trusted proxy, so their forwarded headers may be believed. */
const viaTrustedProxy = new WeakSet<Request>();

/** Whether the browser reached us over https: directly, or through a trusted proxy that terminated TLS. */
function isHttps(request: Request): boolean {
  if (request.url.startsWith("https://")) return true;
  if (!viaTrustedProxy.has(request)) return false;
  return request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https";
}

/** Who is asking, for sign-in limits: the socket's address, or a trusted proxy's report of it. */
function clientAddress(request: Request, server: Server): string {
  if (viaTrustedProxy.has(request)) {
    const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
  }
  return server?.requestIP(request)?.address ?? "unknown";
}

/**
 * Password checks are argon2id, deliberately slow: unbounded, they are both a guessing channel and a way to starve
 * real sign-ins. Every attempt counts (not only failures), so a burst is cut off before it reaches the hash.
 */
const loginsPerAddress = new RateLimiter(50, 15 * 60_000);
const loginsPerAccount = new RateLimiter(10, 15 * 60_000);
/** Making an account hashes its password too: setup and self-registration share this, per address. */
const accountsPerAddress = new RateLimiter(10, 60 * 60_000);

function writeSessionCookie(cookie: Record<string, { set: (options: Record<string, unknown>) => void; remove: () => void }>, request: Request, token: string | null, expires?: Date): void {
  const jar = cookie[SESSION_COOKIE];
  if (!jar) return;
  if (token === null) {
    jar.remove();
    return;
  }
  jar.set({
    value: token,
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: isHttps(request),
    expires,
  });
}

/**
 * The ways to read an `Authorization: Basic` header's user name and password, most likely first; empty when it isn't
 * one. The header doesn't say its encoding: OkHttp, which Mihon uses, sends ISO-8859-1 by default and most other
 * clients send UTF-8. Bytes that are valid UTF-8 are read that way first, and as ISO-8859-1 second when that reads
 * differently — a Latin-1 "Ã©" is the bytes C3 A9, which UTF-8 reads as "é".
 */
export function basicCredentials(header: string | undefined): { username: string; password: string }[] {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? "");
  if (!match?.[1]) return [];
  const bytes = Buffer.from(match[1], "base64");
  const readings: string[] = [];
  try {
    readings.push(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    // Not UTF-8: only Latin-1 is left
  }
  const latin1 = bytes.toString("latin1");
  if (!readings.includes(latin1)) readings.push(latin1);
  return readings.flatMap((text) => {
    const colon = text.indexOf(":");
    return colon > 0 ? [{ username: text.slice(0, colon), password: text.slice(colon + 1) }] : [];
  });
}

/**
 * Signs in from an `Authorization: Basic` header, for a client that knows no other way: Mihon's Komga extension
 * (plugins/komga). Like Komga, a good password starts a session and sets its cookie, so the client sends the cookie
 * from then on and only its first request pays for the password hash.
 *
 * The same limits as `/auth/api/login` apply, counted in the same windows, once per request however many readings of
 * the header are tried. An account with a second factor is refused: the password alone would get past it here,
 * which the sign-in screen never allows. Such an account can use an API key instead. Neither the password nor the
 * header is ever logged.
 */
export async function signInWithBasic(
  header: string | undefined,
  request: Request,
  server: Server,
  cookie: Record<string, { set: (options: Record<string, unknown>) => void; remove: () => void }>,
): Promise<Principal | null> {
  const readings = basicCredentials(header);
  const first = readings[0];
  if (!first) return null;
  const address = clientAddress(request, server);
  const accountKey = `${address}|${normaliseUsername(first.username)}`;
  if (!loginsPerAddress.take(address) || !loginsPerAccount.take(accountKey)) {
    log.warn({ address, username: first.username }, "Basic sign-in attempts limited");
    return null;
  }
  // A password is a password here too: signing in with the provider only refuses it, before it is looked at
  if (await passwordsRefused()) {
    log.warn({ username: first.username }, "Basic sign-in refused: passwords are switched off");
    return null;
  }
  let user: User | null = null;
  for (const reading of readings) {
    user = await authenticate(reading.username, reading.password);
    if (user) break;
  }
  if (!user) {
    log.warn({ username: first.username }, "Failed Basic sign-in");
    return null;
  }
  loginsPerAccount.reset(accountKey);
  if ((await secondFactors(user)).length > 0) {
    log.warn({ userId: user.id }, "Basic sign-in refused: the account has a second factor");
    return null;
  }
  // Checked again as the session is written: a switch landing while the password was verified refuses it too
  const started = startPasswordSession(user.id, request.headers.get("user-agent"), passwordsRefusedNow);
  if (!started) return null;
  const { token, expiresAt } = started;
  writeSessionCookie(cookie, request, token, expiresAt);
  await UserStore.touch(user.id);
  return { user, via: "session" };
}

// ── Sign-in with an OpenID Connect provider ──────────────────────────────────

type CookieJar = Record<string, { value?: unknown; set: (options: Record<string, unknown>) => void; remove: () => void }>;

/** The address the provider sends the browser back to, on whichever origin the flow started from. */
export const OIDC_CALLBACK_PATH = "/auth/api/oidc/callback";

/** Where each kind of flow goes on to in the app when it worked, and back to when it didn't. */
const OIDC_DONE: Record<Exclude<OidcIntent, "login">, string> = { link: "/user/security?oidc=linked", test: "/settings/authentication?oidc=tested" };
const OIDC_BACK: Record<OidcIntent, { linkTo: string; linkLabel: string }> = {
  login: { linkTo: "/login", linkLabel: "Back to sign in" },
  link: { linkTo: "/user/security", linkLabel: "Back to your account" },
  test: { linkTo: "/settings/authentication", linkLabel: "Back to Settings" },
};

/**
 * The origin of the page that asked, when it is this server's own: its Origin header, whose host must be the one the
 * request was sent to. A flow starts only from one of this server's pages, so no other site can start a sign-in in
 * somebody's browser, and the provider is sent back to the address the person is using (its cookie is there).
 */
function pageOrigin(request: Request): string | null {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host")?.toLowerCase();
  if (!origin || origin === "null" || !host) return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.host === host ? url.origin : null;
}

/**
 * A path on this server to go on to after signing in, or "/": never another site. Judged as a browser reads it: a tab
 * or a line break is dropped there (`/<tab>/evil.example` would become `//evil.example`), so any control character or
 * backslash is refused, and what is left must resolve to a path on this server that no browser reads as another site.
 */
export function safeNext(next: string | undefined): string {
  // eslint-disable-next-line no-control-regex -- control characters are what it refuses: a browser drops some and the rest is a different path
  if (!next || !next.startsWith("/") || /[\u0000-\u001f\u007f\\]/.test(next)) return "/";
  const base = "http://manga-reader.invalid";
  try {
    const url = new URL(next, base);
    if (url.origin !== base) return "/";
    // Dot segments resolve away: `/.//evil.example` is the path `//evil.example`, which a browser reads as another site
    const path = `${url.pathname}${url.search}${url.hash}`;
    return path.startsWith("//") ? "/" : path;
  } catch {
    return "/";
  }
}

/**
 * Starts a flow: holds it, binds it to this browser with a cookie, and answers the provider's address for the page to
 * go to. Answered rather than redirected, so it starts from a POST whose Origin is checked.
 */
async function startOidcFlow(
  intent: OidcIntent,
  request: Request,
  cookie: CookieJar,
  extra: { userId?: number; sessionHash?: string; next?: string; unlinks?: number } = {},
): Promise<{ url: string } | { status: 400 | 502; error: string }> {
  const origin = pageOrigin(request);
  if (!origin) return { status: 400, error: "start this from one of this server's pages in a browser" };
  // Taken with the settings, before anything is awaited: a change during discovery makes the flow a stale one
  const config = oidcConfig();
  const generation = oidcSettingsGeneration();
  const redirectUri = `${origin}${OIDC_CALLBACK_PATH}`;
  const state = randomToken();
  const nonce = randomToken();
  const codeVerifier = randomToken();
  const binding = randomToken();
  let url: string;
  try {
    url = await oidcClient.authorizationUrl(config, { redirectUri, state, nonce, codeVerifier });
  } catch (err) {
    if (err instanceof OidcError) return { status: 502, error: err.message };
    throw err;
  }
  oidcFlows.hold(state, { intent, ...oidcClientIdentity(config), generation, redirectUri, codeVerifier, nonce, browserHash: hashBinding(binding), ...extra });
  cookie[FLOW_COOKIE]?.set({
    value: binding,
    httpOnly: true,
    // Lax, not Strict: it has to come back with the provider's cross-site redirect to the callback
    sameSite: "lax",
    secure: isHttps(request),
    path: FLOW_COOKIE_PATH,
    maxAge: Math.ceil(oidcFlows.ttlMs / 1000),
  });
  return { url };
}

/** What a sign-in that used a password is told while passwords are switched off. */
const passwordsOffMessage = () => `passwords are switched off here: sign in with "${runtime.OIDC_BUTTON_TEXT}"`;

/**
 * Sign-ins whose token exchange is under way, and the most there may be at once. The exchange is a round trip of up to
 * a few seconds, and anybody may start a sign-in; this bounds what they can keep the server waiting on.
 */
const MAX_OIDC_EXCHANGES = 16;

/**
 * Sign-ins anyone may start, per address: each holds a flow for ten minutes, and the oldest go when there are too
 * many, so without a limit one address could push out somebody else's sign-in while they are at the provider.
 */
export const oidcStartsPerAddress = new RateLimiter(20, 10 * 60_000);

/** Links started per account: apart from the starts anyone may make, so a stranger at the same address can't use them up. */
const oidcLinksPerAccount = new RateLimiter(20, 10 * 60_000);
let oidcExchanges = 0;

const OIDC_SETTINGS_CHANGED = { ok: false, title: "The settings changed meanwhile", message: "The sign-in provider's settings were changed while this was under way. Start again." } as const;
const OIDC_TURNED_OFF = { ok: false, title: "Sign-in with the provider is off", message: "It was switched off while you were signing in." } as const;
const OIDC_SIGNED_OUT = { ok: false, title: "You were signed out meanwhile", message: "Sign in again and start over." } as const;

/** Signs in the account the identity is linked to. Never asks for a second factor: the provider did the signing in. */
async function finishOidcLogin(flow: OidcFlow, code: string, request: Request, server: Server, cookie: CookieJar): Promise<Response> {
  const back = OIDC_BACK.login;
  if (!(await oidcUsable())) return callbackPage({ ...OIDC_TURNED_OFF, ...back });
  // Counted with password sign-ins from the same address, so the provider isn't a way round their limit
  if (!loginsPerAddress.take(clientAddress(request, server))) {
    return callbackPage({ ok: false, title: "Too many sign-in attempts", message: "Wait a few minutes and try again.", ...back });
  }
  if (oidcExchanges >= MAX_OIDC_EXCHANGES) return callbackPage({ ok: false, title: "Too many sign-ins at once", message: "Wait a moment, then start again.", ...back });
  // The settings the exchange runs with are the flow's own, checked with nothing awaited between the check and the
  // request: a change landing in a pause would otherwise send this flow's code and verifier to another provider
  const config = oidcConfig();
  if (!sameOidcSettings(flow, config)) return callbackPage({ ...OIDC_SETTINGS_CHANGED, ...back });
  let identity;
  oidcExchanges++;
  try {
    identity = await oidcClient.finish(config, { code, redirectUri: flow.redirectUri, codeVerifier: flow.codeVerifier, nonce: flow.nonce });
  } catch (err) {
    if (err instanceof OidcError) return callbackPage({ ok: false, title: "Sign-in failed", message: err.message, ...back });
    throw err;
  } finally {
    oidcExchanges--;
  }
  const link = await OauthAccountStore.find(identity.issuer, identity.subject);
  const user = link ? await UserStore.findById(link.userId) : null;
  if (!link || !user) {
    log.warn({ issuer: identity.issuer }, "Sign-in by an identity linked to no account refused");
    return callbackPage({
      ok: false,
      title: "This identity isn't linked to an account",
      message: `${identity.label ?? "This identity"} isn't linked to an account here. Sign in with your password, then link it on your account page under Sign-in.`,
      ...back,
    });
  }
  if (user.disabledAt) return callbackPage({ ok: false, title: "This account is suspended", message: "Ask an admin to restore it.", ...back });
  // Again after the round trip, which also reads the proof for the check below: switched off, or pointed at another
  // provider, while it waited, it signs nobody in
  if (!(await oidcUsable())) return callbackPage({ ...OIDC_TURNED_OFF, ...back });
  if (!sameOidcSettings(flow)) return callbackPage({ ...OIDC_SETTINGS_CHANGED, ...back });
  // The last word, in one transaction with the session it writes: the link, the account and the settings as they are
  // at that moment, so nothing that lands after the checks above lets the session through
  const { token, expiresAt, row } = newSessionRow(user.id, request.headers.get("user-agent"));
  if (!OauthAccountStore.startSessionIfLinked(identity.issuer, identity.subject, row, () => oidcUsableNow() && sameOidcSettings(flow))) {
    return callbackPage({ ok: false, title: "Not signed in", message: "The link, the account or the provider's settings changed while you were signing in. Start again.", ...back });
  }
  writeSessionCookie(cookie, request, token, expiresAt);
  await UserStore.touch(user.id);
  log.info({ userId: user.id, issuer: identity.issuer }, "Signed in through the provider");
  return callbackPage({ ok: true, title: "Signed in", message: "Taking you to Manga Reader…", continueTo: flow.next ?? "/" });
}

/**
 * Whether the session a link or a test started from is the one this callback came with, and still good: read from the
 * table each time, not from what the request found when it arrived, so a sign-out while the provider was asked counts.
 */
async function sameSession(flow: OidcFlow, cookie: CookieJar): Promise<boolean> {
  const token = cookie[SESSION_COOKIE]?.value;
  if (typeof token !== "string" || hashSecret(token) !== flow.sessionHash) return false;
  const user = await userForSession(token);
  return user !== null && user.id === flow.userId;
}

/** A link or a test, for the account and session that started it. */
async function finishOidcForUser(flow: OidcFlow & { intent: "link" | "test" }, code: string, cookie: CookieJar): Promise<Response> {
  const back = OIDC_BACK[flow.intent];
  if (!(await sameSession(flow, cookie))) return callbackPage({ ...OIDC_SIGNED_OUT, ...back });
  // As for a sign-in: the flow's own settings, with nothing awaited between their check and the exchange
  const config = oidcConfig();
  if (!sameOidcSettings(flow, config)) return callbackPage({ ...OIDC_SETTINGS_CHANGED, ...back });
  let identity;
  try {
    identity = await oidcClient.finish(config, { code, redirectUri: flow.redirectUri, codeVerifier: flow.codeVerifier, nonce: flow.nonce });
  } catch (err) {
    if (err instanceof OidcError) return callbackPage({ ok: false, title: flow.intent === "test" ? "The test failed" : "Linking failed", message: err.message, ...back });
    throw err;
  }
  // A change of provider, client or secret while it waited cancels it: the identity would be linked at the old
  // provider, or the old settings proven
  if (!sameOidcSettings(flow)) return callbackPage({ ...OIDC_SETTINGS_CHANGED, ...back });
  if (flow.intent === "link") {
    const userId = flow.userId!;
    // The session, the settings and the account's unlinks are checked in one transaction with the link they allow, so
    // a sign-out, a change or an unlink landing at any point before it stops the link, and none can land between the
    // check and the write
    const linked = OauthAccountStore.linkWhileSessionHolds(userId, identity.issuer, identity.subject, identity.label, flow.sessionHash!, () => sameOidcSettings(flow) && oidcFlows.stillWanted(flow));
    if (linked === "refused") {
      return callbackPage({ ok: false, title: "Not linked", message: "You were signed out, unlinked an identity, or the provider's settings changed while it was under way. Start again.", ...back });
    }
    if (linked === "taken") {
      return callbackPage({ ok: false, title: "Linked to another account", message: `${identity.label ?? "This identity"} is already linked to another account here.`, ...back });
    }
    log.info({ userId, issuer: identity.issuer }, "Identity linked");
    // A link is a round trip too: it proves the settings as well as a test does. Here that is a side effect: the
    // identity is linked whether or not the proof is kept, and the page says what happened to what was asked for
    try {
      markOidcVerified(flow, { generation: flow.generation });
    } catch (err) {
      log.warn({ err }, "A link worked but its proof of the settings couldn't be kept");
    }
  } else {
    // A test proves the settings only for an admin still signed in with the session that started it, and only the
    // settings it started with, unchanged since: checked in one transaction with the proof it writes, so a sign-out,
    // a change of role or a change of settings landing at any point before it stops the proof
    const admin = () => SessionStore.holdsNow(flow.sessionHash!, flow.userId!, "admin");
    if (!markOidcVerified(flow, { generation: flow.generation, allowed: admin })) {
      return callbackPage({ ok: false, title: "Not proven", message: "You were signed out, are no longer an admin, or the provider's settings changed while it was under way. Start again.", ...back });
    }
  }
  return callbackPage({
    ok: true,
    title: flow.intent === "test" ? "The test worked" : "Linked",
    message: flow.intent === "test"
      ? `Signed in at the provider as ${identity.label ?? identity.subject}. Taking you back…`
      : `${identity.label ?? "Your identity"} can now sign you in. Taking you back…`,
    continueTo: OIDC_DONE[flow.intent],
  });
}

const OidcLinkSchema = t.Object({
  id: t.Integer(),
  /** What the provider called it: email, preferred username or name. */
  label: t.Nullable(t.String()),
  issuer: t.String(),
  /** False for a link at a provider no longer configured: it signs nobody in until that one is again. */
  current: t.Boolean(),
  created_at: t.String(),
});

export const authPlugin = new Elysia({ prefix: "/auth/api" })
  // Marks requests arriving from a configured proxy, before any handler reads a forwarded header
  .onRequest(({ request, server }) => {
    const peer = server?.requestIP(request)?.address;
    if (peer && env.TRUSTED_PROXIES.includes(peer)) viaTrustedProxy.add(request);
  })
  .use(authContext)

  .patch(
    "/me",
    async ({ body, principal, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // Checked, all of them, before anything is written: a bad email doesn't half-save the name beside it
      const name = body.display_name === undefined ? undefined : displayNameValue(body.display_name);
      const email = body.email === undefined ? undefined : emailValue(body.email);
      if (name?.problem !== undefined) return status(422, { error: name.problem });
      if (email?.problem !== undefined) return status(422, { error: email.problem });

      // Only what was sent changes: each switch on the account page saves on its own
      const changes = {
        ...(body.show_adult === undefined ? {} : { showAdult: body.show_adult }),
        ...(body.resource_monitor === undefined ? {} : { showResourceMonitor: body.resource_monitor }),
      };
      const profile = {
        ...(name === undefined ? {} : { displayName: name.value }),
        ...(email === undefined ? {} : { email: email.value }),
      };
      if ((await UserStore.updateProfile(principal.user.id, { ...profile, ...changes })) === "email-taken") {
        return status(409, { error: "another account already uses that email address" });
      }
      const updated = await UserStore.findById(principal.user.id);
      return { user: updated ? toUser(updated) : toUser(principal.user) };
    },
    {
      body: t.Object({
        /** What others see you as; "" or null takes it off, and your username shows instead. */
        display_name: t.Optional(t.Nullable(t.String({ maxLength: 1000 }))),
        /** Shown on your profile only: no sign-in reads it and nothing is sent to it. "" or null takes it off. */
        email: t.Optional(t.Nullable(t.String({ maxLength: 1000 }))),
        /** Whether the reader shows adult series to this account. Off by default, and never on for a guest. */
        show_adult: t.Optional(t.Boolean()),
        /**
         * Whether the server resource monitor is on this account's pages. Stored for any account, but only shown to one
         * that may read `/api/resources` (contributors and admins): the client offers it to no one else.
         */
        resource_monitor: t.Optional(t.Boolean()),
      }),
      response: { 200: t.Object({ user: UserSchema }), 401: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  // Your own picture. The guard's table keeps these to a signed-in browser; an admin removes somebody else's from the
  // account list (/manage/api/users/:id/avatar)
  .put(
    "/avatar",
    async ({ body, principal, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      try {
        // The account went while the picture was being made: its files are gone again with it
        if (!(await setAvatar(principal.user.id, new Uint8Array(await body.avatar.arrayBuffer())))) {
          return status(401, { error: AUTH_FAILED });
        }
      } catch (err) {
        if (err instanceof AvatarRejected) return status(err.status, { error: err.message });
        throw err;
      }
      const updated = await UserStore.findById(principal.user.id);
      return { user: toUser(updated ?? principal.user) };
    },
    {
      body: t.Object({ avatar: t.File() }),
      response: { 200: t.Object({ user: UserSchema }), 401: ErrBody, 413: ErrBody, 415: ErrBody, 422: ErrBody },
    },
  )

  .delete(
    "/avatar",
    async ({ principal, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      await clearAvatar(principal.user.id);
      const updated = await UserStore.findById(principal.user.id);
      return { user: toUser(updated ?? principal.user) };
    },
    { response: { 200: t.Object({ user: UserSchema }), 401: ErrBody } },
  )

  // A picture, for any signed-in account: they appear beside reviews and in lists. The name changes with the picture,
  // so a browser may keep one for a year without asking again; `private`, since it took an account to see it
  .get(
    "/avatars/:file",
    async ({ params, status }) => {
      if (!AVATAR_FILE.test(params.file)) return status(404, { error: "no such picture" });
      const file = Bun.file(join(avatarsDir(), params.file));
      if (!(await file.exists())) return status(404, { error: "no such picture" });
      return new Response(file, {
        headers: {
          "content-type": "image/webp",
          "cache-control": "private, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        },
      });
    },
    { params: t.Object({ file: t.String({ maxLength: 64 }) }), response: { 404: ErrBody } },
  )

  .get(
    "/me",
    async ({ principal }) => ({
      user: principal ? toUser(principal.user) : null,
      via: principal?.via ?? null,
      // What guards this account today, so the settings page and the sign-in screen agree
      factors: principal ? await secondFactors(principal.user) : [],
      needs_setup: await needsSetup(),
      // So the sign-in screen knows whether to offer "create an account"
      registration_enabled: (await serverPolicy()).registrationEnabled,
      // And whether to offer the provider, with what its button says. Null until it is switched on and tested
      oidc: (await oidcUsable()) ? { button_text: runtime.OIDC_BUTTON_TEXT, only: runtime.OIDC_ONLY } : null,
    }),
    {
      response: {
        200: t.Object({
          user: t.Nullable(UserSchema),
          via: t.Nullable(t.String()),
          factors: t.Array(t.UnionEnum(["totp", "passkey"])),
          needs_setup: t.Boolean(),
          registration_enabled: t.Boolean(),
          oidc: t.Nullable(t.Object({ button_text: t.String(), only: t.Boolean() })),
        }),
      },
    },
  )

  .post(
    "/setup",
    async ({ body, cookie, request, server, status }) => {
      // Refused before the password is hashed: a finished setup mustn't be a free way to spend argon2 time
      if (!(await needsSetup())) return status(409, { error: "this server already has an account" });
      if (!accountsPerAddress.take(clientAddress(request, server))) return status(429, { error: "too many attempts — wait a while and try again" });
      // Whoever reaches an empty server could otherwise make themselves its admin: the key the server logged at boot
      // (and wrote to <DATA_DIR>/setup-key) says it is the person who started it
      if (!setupKeyMatches(body.setup_key, currentSetupKey())) return status(403, { error: "the setup key doesn't match — use the one the server printed when it started" });
      const name = displayNameValue(body.display_name ?? null);
      if (name.problem !== undefined) return status(422, { error: name.problem });
      // Only ever available on an empty install; afterwards accounts are made by an admin. The check and the insert
      // are one transaction, so a second request racing this one is refused rather than given its own admin.
      const user = await createFirstAdmin({
        username: body.username,
        displayName: name.value,
        passwordHash: await hashPassword(body.password),
      });
      if (!user) return status(409, { error: "this server already has an account" });
      const { token, expiresAt } = await startSession(user.id, request.headers.get("user-agent"));
      writeSessionCookie(cookie, request, token, expiresAt);
      log.info({ userId: user.id, username: user.username }, "First admin created");
      return toUser(user);
    },
    {
      body: t.Object({
        username: Username,
        password: Password,
        display_name: t.Optional(t.Nullable(t.String({ maxLength: 80 }))),
        /** The setup key the server logged at boot while it had no accounts. */
        setup_key: t.String({ minLength: 1, maxLength: 200 }),
      }),
      response: { 200: UserSchema, 403: ErrBody, 409: ErrBody, 422: ErrBody, 429: ErrBody },
    },
  )

  .post(
    "/register",
    async ({ body, cookie, request, server, status }) => {
      const policy = await serverPolicy();
      // Off by default: while it is off, accounts come from an admin
      if (!policy.registrationEnabled) return status(403, { error: "this server isn't taking new accounts" });
      if (await needsSetup()) return status(409, { error: "this server hasn't been set up yet" });
      const name = displayNameValue(body.display_name ?? null);
      if (name.problem !== undefined) return status(422, { error: name.problem });
      if (!accountsPerAddress.take(clientAddress(request, server))) return status(429, { error: "too many new accounts from here — wait a while and try again" });
      if (await UserStore.findByUsername(body.username)) return status(409, { error: "that username is taken" });

      const user = await UserStore.insertIfFree({
        username: body.username,
        displayName: name.value,
        passwordHash: await hashPassword(body.password),
        role: policy.defaultRole,
      });
      // Taken between the check above and here
      if (!user) return status(409, { error: "that username is taken" });
      // A new account has no second factor yet; it can add one from its own page once it is in
      const { token, expiresAt } = await startSession(user.id, request.headers.get("user-agent"));
      writeSessionCookie(cookie, request, token, expiresAt);
      log.info({ userId: user.id, role: user.role }, "Account self-registered");
      return toUser(user);
    },
    {
      body: t.Object({ username: Username, password: Password, display_name: t.Optional(t.Nullable(t.String({ maxLength: 80 }))) }),
      response: { 200: UserSchema, 403: ErrBody, 409: ErrBody, 422: ErrBody, 429: ErrBody },
    },
  )

  .post(
    "/login",
    async ({ body, cookie, request, server, status }) => {
      const address = clientAddress(request, server);
      // Keyed by address and name together, so a stranger's guesses can't lock the owner out from elsewhere
      const accountKey = `${address}|${normaliseUsername(body.username)}`;
      if (!loginsPerAddress.take(address) || !loginsPerAccount.take(accountKey)) {
        log.warn({ address, username: body.username }, "Sign-in attempts limited");
        return status(429, { error: "too many sign-in attempts — wait a few minutes and try again" });
      }
      // Signing in with the provider only: refused before the password is looked at, for every account alike, so the
      // answer says nothing about the account or its password
      if (await passwordsRefused()) {
        return status(403, { error: passwordsOffMessage() });
      }
      const user = await authenticate(body.username, body.password);
      if (!user) {
        log.warn({ username: body.username }, "Failed sign-in");
        return status(401, { error: "wrong username or password" });
      }
      loginsPerAccount.reset(accountKey);
      // A second factor means no session yet: the password only buys a short-lived challenge
      const factors = await secondFactors(user);
      if (factors.length > 0) {
        const challenge = await startMfaChallenge(user.id, request.headers.get("user-agent"));
        return { user: null, mfa_required: true, methods: factors, challenge };
      }
      // Checked again as the session is written: a switch landing while the password was verified refuses it too
      const started = startPasswordSession(user.id, request.headers.get("user-agent"), passwordsRefusedNow);
      if (!started) return status(403, { error: passwordsOffMessage() });
      const { token, expiresAt } = started;
      writeSessionCookie(cookie, request, token, expiresAt);
      await UserStore.touch(user.id);
      return { user: toUser(user), mfa_required: false, methods: [], challenge: null };
    },
    {
      body: t.Object({ username: t.String({ maxLength: 40 }), password: t.String({ maxLength: 200 }) }),
      response: { 200: LoginResult, 401: ErrBody, 403: ErrBody, 429: ErrBody },
    },
  )

  .post(
    "/login/totp",
    async ({ body, cookie, request, status }) => {
      const pending = await pendingUser(body.challenge);
      if (!pending) return status(401, { error: "this sign-in has expired — start again" });
      // Begun with a password before passwords were switched off: it finishes as one would start now, refused
      if (await passwordsRefused()) return status(403, { error: passwordsOffMessage() });
      if (!(await spendMfaAttempt(pending.tokenHash))) return status(401, { error: "too many wrong codes — sign in again" });
      if (!(await checkTotp(pending.user, body.code))) {
        log.warn({ userId: pending.user.id }, "Wrong authenticator code");
        return status(401, { error: "that code isn't right" });
      }
      // One challenge, one sign-in
      // Whoever spends the challenge gets the session; a second request holding the same one gets nothing
      if (!(await endMfaChallenge(pending.tokenHash))) return status(401, { error: "this sign-in has expired — start again" });
      // Checked again as the session is written: a switch landing while the password was verified refuses it too
      const started = startPasswordSession(pending.user.id, request.headers.get("user-agent"), passwordsRefusedNow);
      if (!started) return status(403, { error: passwordsOffMessage() });
      const { token, expiresAt } = started;
      writeSessionCookie(cookie, request, token, expiresAt);
      await UserStore.touch(pending.user.id);
      return { user: toUser(pending.user), mfa_required: false, methods: [], challenge: null };
    },
    {
      body: t.Object({ challenge: t.String({ maxLength: 200 }), code: t.String({ maxLength: 10 }) }),
      response: { 200: LoginResult, 401: ErrBody, 403: ErrBody },
    },
  )

  .post(
    "/login/recovery",
    async ({ body, cookie, request, status }) => {
      const pending = await pendingUser(body.challenge);
      if (!pending) return status(401, { error: "this sign-in has expired — start again" });
      // Begun with a password before passwords were switched off: it finishes as one would start now, refused
      if (await passwordsRefused()) return status(403, { error: passwordsOffMessage() });
      if (!(await spendMfaAttempt(pending.tokenHash))) return status(401, { error: "too many wrong codes — sign in again" });
      if (!(await useRecoveryCode(pending.user.id, body.code))) {
        log.warn({ userId: pending.user.id }, "Wrong or spent recovery code");
        return status(401, { error: "that recovery code isn't right, or has been used" });
      }
      // Whoever spends the challenge gets the session; a second request holding the same one gets nothing
      if (!(await endMfaChallenge(pending.tokenHash))) return status(401, { error: "this sign-in has expired — start again" });
      // Checked again as the session is written: a switch landing while the password was verified refuses it too
      const started = startPasswordSession(pending.user.id, request.headers.get("user-agent"), passwordsRefusedNow);
      if (!started) return status(403, { error: passwordsOffMessage() });
      const { token, expiresAt } = started;
      writeSessionCookie(cookie, request, token, expiresAt);
      const left = (await RecoveryCodeStore.listUnused(pending.user.id)).length;
      log.info({ userId: pending.user.id, left }, "Signed in with a recovery code");
      return { user: toUser(pending.user), mfa_required: false, methods: [], challenge: null };
    },
    {
      body: t.Object({ challenge: t.String({ maxLength: 200 }), code: t.String({ maxLength: 40 }) }),
      response: { 200: LoginResult, 401: ErrBody, 403: ErrBody },
    },
  )

  // ── Passkeys at sign-in ────────────────────────────────────────────────────

  .post(
    "/login/passkey/options",
    async ({ body, status }) => {
      const pending = await pendingUser(body.challenge);
      if (!pending) return status(401, { error: "this sign-in has expired — start again" });
      // Begun with a password before passwords were switched off: it finishes as one would start now, refused
      if (await passwordsRefused()) return status(403, { error: passwordsOffMessage() });
      const options = await authenticationOptions(pending.user);
      // The challenge the authenticator must sign, kept against this sign-in and nothing else
      await MfaChallengeStore.setWebauthnChallenge(pending.tokenHash, options.challenge);
      return options as unknown as Record<string, unknown>;
    },
    { body: t.Object({ challenge: t.String({ maxLength: 200 }) }), response: { 200: t.Any(), 401: ErrBody, 403: ErrBody } },
  )

  .post(
    "/login/passkey",
    async ({ body, cookie, request, status }) => {
      const pending = await pendingUser(body.challenge);
      if (!pending) return status(401, { error: "this sign-in has expired — start again" });
      // Begun with a password before passwords were switched off: it finishes as one would start now, refused
      if (await passwordsRefused()) return status(403, { error: passwordsOffMessage() });
      if (!pending.webauthnChallenge) return status(409, { error: "ask for the passkey request first" });
      if (!(await verifyAssertion(pending.user, body.response as never, pending.webauthnChallenge))) {
        return status(401, { error: "that passkey didn't check out" });
      }
      // Whoever spends the challenge gets the session; a second request holding the same one gets nothing
      if (!(await endMfaChallenge(pending.tokenHash))) return status(401, { error: "this sign-in has expired — start again" });
      // Checked again as the session is written: a switch landing while the password was verified refuses it too
      const started = startPasswordSession(pending.user.id, request.headers.get("user-agent"), passwordsRefusedNow);
      if (!started) return status(403, { error: passwordsOffMessage() });
      const { token, expiresAt } = started;
      writeSessionCookie(cookie, request, token, expiresAt);
      await UserStore.touch(pending.user.id);
      return { user: toUser(pending.user), mfa_required: false, methods: [], challenge: null };
    },
    {
      body: t.Object({ challenge: t.String({ maxLength: 200 }), response: t.Any() }),
      response: { 200: LoginResult, 401: ErrBody, 403: ErrBody, 409: ErrBody },
    },
  )

  // ── Passkeys on the account page ───────────────────────────────────────────

  .get(
    "/passkeys",
    async ({ principal, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      return (await CredentialStore.listByUser(principal.user.id)).map((credential) => ({
        id: credential.id,
        name: credential.name,
        last_used_at: credential.lastUsedAt,
        created_at: credential.createdAt,
      }));
    },
    { response: { 200: t.Array(PasskeySchema), 401: ErrBody, 403: ErrBody } },
  )

  .post(
    "/passkeys/options",
    async ({ principal, request, status }) => {
      // Enrolling always happens from a signed-in session: a passkey is a second factor, never a way in
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      const options = await registrationOptions(principal.user);
      const token = await startMfaChallenge(principal.user.id, request.headers.get("user-agent"));
      await MfaChallengeStore.setWebauthnChallenge(hashSecret(token), options.challenge);
      return { challenge: token, options: options as unknown as Record<string, unknown> };
    },
    { response: { 200: t.Object({ challenge: t.String(), options: t.Any() }), 401: ErrBody, 403: ErrBody } },
  )

  .post(
    "/passkeys",
    async ({ principal, body, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      const pending = await pendingUser(body.challenge);
      if (!pending || pending.user.id !== principal.user.id || !pending.webauthnChallenge) {
        return status(409, { error: "start the enrolment again" });
      }
      const credential = await saveRegistration(principal.user, body.name, body.response as never, pending.webauthnChallenge);
      // Enrolment, not a sign-in: the challenge is cleaned up either way, and the passkey is what matters
      await endMfaChallenge(pending.tokenHash);
      if (!credential) return status(422, { error: "that passkey couldn't be verified" });
      log.info({ userId: principal.user.id, credentialId: credential.id }, "Passkey registered");
      return { id: credential.id, name: credential.name, last_used_at: null, created_at: credential.createdAt };
    },
    {
      body: t.Object({ challenge: t.String({ maxLength: 200 }), name: t.String({ minLength: 1, maxLength: 60 }), response: t.Any() }),
      response: { 200: PasskeySchema, 401: ErrBody, 403: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .delete(
    "/passkeys/:id",
    async ({ principal, params, body, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      if (!(await verifyPassword(body.password, principal.user.passwordHash))) return status(403, { error: "the password doesn't match" });
      if (!(await CredentialStore.delete(params.id, principal.user.id))) return status(404, { error: "that passkey isn't on this account" });
      log.info({ userId: principal.user.id, credentialId: params.id }, "Passkey removed");
      return { removed: true };
    },
    {
      params: t.Object({ id: t.String({ maxLength: 400 }) }),
      body: t.Object({ password: t.String({ maxLength: 200 }) }),
      response: { 200: t.Object({ removed: t.Boolean() }), 401: ErrBody, 403: ErrBody, 404: ErrBody },
    },
  )

  // ── Authenticator apps: as many as the account wants ───────────────────────

  .get(
    "/totp",
    async ({ principal, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      return (await TotpDeviceStore.listByUser(principal.user.id)).map((device) => ({
        id: device.id,
        name: device.name,
        confirmed: device.confirmedAt !== null,
        last_used_at: device.lastUsedAt,
        created_at: device.createdAt,
      }));
    },
    { response: { 200: t.Array(TotpDeviceSchema), 401: ErrBody, 403: ErrBody } },
  )

  .post(
    "/totp",
    async ({ principal, body, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      const userId = principal.user.id;
      // Only one enrolment can be half-finished at a time; starting again replaces the abandoned one
      const secret = newTotpSecret();
      const device = await withAccountLock(userId, async () => {
        await TotpDeviceStore.deleteUnconfirmed(userId);
        return TotpDeviceStore.insert(userId, body.name, secret);
      });
      return { id: device.id, name: device.name, secret, uri: otpauthUri(secret, `${principal.user.username} (${body.name})`) };
    },
    {
      body: t.Object({ name: t.String({ minLength: 1, maxLength: 60 }) }),
      response: { 200: t.Object({ id: t.Integer(), name: t.String(), secret: t.String(), uri: t.String() }), 401: ErrBody, 403: ErrBody },
    },
  )

  .post(
    "/totp/:id/confirm",
    async ({ principal, params, body, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      const userId = principal.user.id;
      // Read, decide and write as one step per account: two confirmations at once must not both count as the first
      return withAccountLock(userId, async () => {
        const device = await TotpDeviceStore.findById(params.id);
        if (!device || device.userId !== userId) return status(404, { error: "that authenticator isn't on this account" });
        if (device.confirmedAt) return status(409, { error: "this authenticator is already set up" });
        if (!verifyTotp(device.secret, body.code)) return status(422, { error: "that code isn't right — check the app's clock" });

        const first = (await TotpDeviceStore.listConfirmed(userId)).length === 0;
        await TotpDeviceStore.confirm(device.id);
        // Recovery codes come with the first device; the rest join an account that already has them
        const codes = first ? await issueRecoveryCodes(userId) : [];
        log.info({ userId, deviceId: device.id, first }, "Authenticator enrolled");
        return { confirmed: true, recovery_codes: codes };
      });
    },
    {
      params: t.Object({ id: t.Integer({ minimum: 1 }) }),
      body: t.Object({ code: t.String({ maxLength: 10 }) }),
      response: { 200: t.Object({ confirmed: t.Boolean(), recovery_codes: t.Array(t.String()) }), 401: ErrBody, 403: ErrBody, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .delete(
    "/totp/:id",
    async ({ principal, params, body, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      // The password again: a borrowed session shouldn't be able to strip a factor off the account
      if (!(await verifyPassword(body.password, principal.user.passwordHash))) return status(403, { error: "the password doesn't match" });
      const userId = principal.user.id;
      if (!(await withAccountLock(userId, () => removeTotpDevice(userId, params.id)))) return status(404, { error: "that authenticator isn't on this account" });
      log.info({ userId: principal.user.id, deviceId: params.id }, "Authenticator removed");
      return { removed: true };
    },
    {
      params: t.Object({ id: t.Integer({ minimum: 1 }) }),
      body: t.Object({ password: t.String({ maxLength: 200 }) }),
      response: { 200: t.Object({ removed: t.Boolean() }), 401: ErrBody, 403: ErrBody, 404: ErrBody },
    },
  )

  .post(
    "/logout",
    async ({ cookie, request }) => {
      const token = cookie[SESSION_COOKIE]?.value;
      if (typeof token === "string" && token) await endSession(token);
      writeSessionCookie(cookie, request, null);
      return { signed_out: true };
    },
    { response: { 200: t.Object({ signed_out: t.Boolean() }) } },
  )

  .post(
    "/password",
    async ({ principal, body, cookie, request, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      if (!(await verifyPassword(body.current, principal.user.passwordHash))) return status(403, { error: "the current password doesn't match" });
      await UserStore.update(principal.user.id, { passwordHash: await hashPassword(body.next) });
      // Every session goes, including this one: a password change signs the account out everywhere
      await SessionStore.deleteForUser(principal.user.id);
      const { token, expiresAt } = await startSession(principal.user.id, request.headers.get("user-agent"));
      writeSessionCookie(cookie, request, token, expiresAt);
      log.info({ userId: principal.user.id }, "Password changed");
      return { changed: true };
    },
    {
      body: t.Object({ current: t.String({ maxLength: 200 }), next: Password }),
      response: { 200: t.Object({ changed: t.Boolean() }), 401: ErrBody, 403: ErrBody },
    },
  )

  .post(
    "/recovery",
    async ({ principal, body, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      if (!(await verifyPassword(body.password, principal.user.passwordHash))) return status(403, { error: "the password doesn't match" });
      const codes = await issueRecoveryCodes(principal.user.id);
      log.info({ userId: principal.user.id }, "Recovery codes reissued");
      return { recovery_codes: codes };
    },
    {
      body: t.Object({ password: t.String({ maxLength: 200 }) }),
      response: { 200: t.Object({ recovery_codes: t.Array(t.String()) }), 401: ErrBody, 403: ErrBody },
    },
  )

  // ── Where this account is signed in ───────────────────────────────────────

  .get(
    "/sessions",
    async ({ principal, cookie, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      const token = cookie[SESSION_COOKIE]?.value;
      const currentHash = typeof token === "string" && token ? hashSecret(token) : null;
      return (await SessionStore.listByUser(principal.user.id)).map((session) => ({
        // The stored hash, not the cookie: it identifies a session without being usable as one
        id: session.tokenHash,
        current: session.tokenHash === currentHash,
        user_agent: session.userAgent,
        last_seen_at: session.lastSeenAt,
        created_at: session.createdAt,
        expires_at: session.expiresAt,
      }));
    },
    { response: { 200: t.Array(SessionSchema), 401: ErrBody, 403: ErrBody } },
  )

  .delete(
    "/sessions/:id",
    async ({ principal, params, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      const session = await SessionStore.find(params.id);
      if (!session || session.userId !== principal.user.id) return status(404, { error: "no such session" });
      await SessionStore.delete(params.id);
      return { signed_out: true };
    },
    {
      params: t.Object({ id: t.String({ maxLength: 128 }) }),
      response: { 200: t.Object({ signed_out: t.Boolean() }), 401: ErrBody, 403: ErrBody, 404: ErrBody },
    },
  )

  // ── API keys, for the extension and the desktop app ────────────────────────

  .get(
    "/keys",
    async ({ principal, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      const keys = await ApiKeyStore.listByUser(principal.user.id);
      return keys.map((key) => ({
        id: key.id,
        name: key.name,
        prefix: key.prefix,
        last_used_at: key.lastUsedAt,
        revoked: key.revokedAt !== null,
        created_at: key.createdAt,
      }));
    },
    { response: { 200: t.Array(ApiKeySchema), 401: ErrBody, 403: ErrBody } },
  )

  .post(
    "/keys",
    async ({ principal, body, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      if (!hasRole(principal.user, "contributor")) return status(403, { error: "this needs the contributor role" });
      // The only time the key itself is readable: it is stored hashed
      const created = await createApiKey(principal.user.id, body.name);
      return { id: created.id, name: body.name, prefix: created.prefix, key: created.key };
    },
    {
      body: t.Object({ name: t.String({ minLength: 1, maxLength: 60 }) }),
      response: { 200: t.Object({ id: t.Integer(), name: t.String(), prefix: t.String(), key: t.String() }), 401: ErrBody, 403: ErrBody },
    },
  )

  /**
   * Stops the key working. The row stays, because what it says — the name, the last time anything used it, when it
   * was stopped — is the only record of a key that may have leaked. Removing it is a separate decision below.
   */
  .post(
    "/keys/:id/revoke",
    async ({ principal, params, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      // A tool's key runs OCR; it must not be able to add a passkey, mint another key or list sessions
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      const key = await ApiKeyStore.findById(params.id);
      if (!key || key.userId !== principal.user.id) return status(404, { error: "key not found" });
      await ApiKeyStore.revoke(params.id);
      return { revoked: true };
    },
    {
      params: t.Object({ id: t.Integer({ minimum: 1 }) }),
      response: { 200: t.Object({ revoked: t.Boolean() }), 401: ErrBody, 403: ErrBody, 404: ErrBody },
    },
  )

  /**
   * Forgets a key that has already been stopped. A key still in use cannot be deleted: revoking is what makes
   * something stop working, and if deleting did it too, a row could vanish from the list while the extension it
   * belonged to carried on — then quietly stop, with nothing left to explain why.
   */
  .delete(
    "/keys/:id",
    async ({ principal, params, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      const key = await ApiKeyStore.findById(params.id);
      if (!key || key.userId !== principal.user.id) return status(404, { error: "key not found" });
      if (!key.revokedAt) return status(409, { error: "revoke this key before removing it" });
      await ApiKeyStore.delete(params.id);
      return { deleted: true };
    },
    {
      params: t.Object({ id: t.Integer({ minimum: 1 }) }),
      response: { 200: t.Object({ deleted: t.Boolean() }), 401: ErrBody, 403: ErrBody, 404: ErrBody, 409: ErrBody },
    },
  )

  // ── OpenID Connect ──
  // A flow is started by a POST from one of this server's pages (its Origin checked), held on the server, bound to the
  // browser by a cookie, and finished at the callback. An identity signs in only an account it was linked to, from that
  // account's page by somebody signed in with its password: no email or name is ever matched to an account.

  .post(
    "/oidc/login",
    async ({ body, request, server, cookie, status }) => {
      if (!(await oidcUsable())) return status(403, { error: "sign-in with the provider isn't switched on" });
      if (!oidcStartsPerAddress.take(clientAddress(request, server))) return status(429, { error: "too many sign-ins started — wait a few minutes and try again" });
      const started = await startOidcFlow("login", request, cookie as CookieJar, { next: safeNext(body?.next) });
      return "url" in started ? started : status(started.status, { error: started.error });
    },
    {
      body: t.Optional(t.Object({ next: t.Optional(t.String({ maxLength: 2000 })) })),
      response: { 200: t.Object({ url: t.String() }), 400: ErrBody, 403: ErrBody, 429: ErrBody, 502: ErrBody },
    },
  )

  .post(
    "/oidc/link",
    async ({ body, principal, request, server, cookie, status }) => {
      if (!principal) return status(401, { error: AUTH_FAILED });
      if (principal.via !== "session") return status(403, { error: "this needs a signed-in browser, not an API key" });
      if (!oidcConfigured()) return status(409, { error: "no sign-in provider is set up on this server" });
      // A linked identity is a new way in, like a password: a session alone may not add one
      const address = clientAddress(request, server);
      // Counted per account (never with anybody's sign-in starts), and against the account's password guesses
      const accountKey = `${address}|${principal.user.username}`;
      if (!oidcLinksPerAccount.take(String(principal.user.id)) || !loginsPerAccount.take(accountKey)) {
        return status(429, { error: "too many attempts — wait a few minutes and try again" });
      }
      // Counted before the password is checked: an unlink landing while it is cancels this link as well
      const unlinks = oidcFlows.unlinks(principal.user.id);
      if (!(await verifyPassword(body.password, principal.user.passwordHash))) return status(401, { error: "wrong password" });
      // A right password is no guess: it gives back what the account's sign-ins may try, as a sign-in's does
      loginsPerAccount.reset(accountKey);
      const token = (cookie as CookieJar)[SESSION_COOKIE]?.value;
      if (typeof token !== "string") return status(401, { error: AUTH_FAILED });
      const started = await startOidcFlow("link", request, cookie as CookieJar, {
        userId: principal.user.id,
        sessionHash: hashSecret(token),
        unlinks,
      });
      return "url" in started ? started : status(started.status, { error: started.error });
    },
    {
      body: t.Object({ password: t.String({ maxLength: 200 }) }),
      response: { 200: t.Object({ url: t.String() }), 400: ErrBody, 401: ErrBody, 403: ErrBody, 409: ErrBody, 429: ErrBody, 502: ErrBody },
    },
  )

  .post(
    "/oidc/test",
    async ({ principal, request, cookie, status }) => {
      // The guard asks for an admin in a browser; asked again here, so no other address of this route gets past it
      if (!principal || principal.via !== "session") return status(401, { error: AUTH_FAILED });
      if (!hasRole(principal.user, "admin")) return status(403, { error: "this needs the admin role" });
      if (!oidcConfigured()) return status(409, { error: "save the issuer and the client ID first" });
      const token = (cookie as CookieJar)[SESSION_COOKIE]?.value;
      if (typeof token !== "string") return status(401, { error: AUTH_FAILED });
      const started = await startOidcFlow("test", request, cookie as CookieJar, { userId: principal.user.id, sessionHash: hashSecret(token) });
      return "url" in started ? started : status(started.status, { error: started.error });
    },
    { response: { 200: t.Object({ url: t.String() }), 400: ErrBody, 401: ErrBody, 403: ErrBody, 409: ErrBody, 502: ErrBody } },
  )

  .get(
    "/oidc/links",
    async ({ principal, status }) => {
      if (!principal || principal.via !== "session") return status(401, { error: AUTH_FAILED });
      const issuer = runtime.OIDC_ISSUER;
      const links = await OauthAccountStore.listByUser(principal.user.id);
      return {
        configured: oidcConfigured(),
        // Whether a test (or a link) has worked with the settings as they are: Settings says so beside Test
        verified: await oidcVerified(),
        usable: await oidcUsable(),
        button_text: runtime.OIDC_BUTTON_TEXT,
        links: links.map((link) => ({ id: link.id, label: link.email, issuer: link.provider, current: link.provider === issuer, created_at: link.createdAt })),
      };
    },
    {
      response: {
        200: t.Object({ configured: t.Boolean(), verified: t.Boolean(), usable: t.Boolean(), button_text: t.String(), links: t.Array(OidcLinkSchema) }),
        401: ErrBody,
      },
    },
  )

  // Every account has a password, so an identity is never the last way in: unlinking needs no more than the session
  .delete(
    "/oidc/links/:id",
    async ({ principal, params, status }) => {
      if (!principal || principal.via !== "session") return status(401, { error: AUTH_FAILED });
      // Before the row goes: a link started earlier, and back from the provider in between, is refused rather than put back
      oidcFlows.unlinking(principal.user.id);
      // With passwords switched off, the last identity at the provider is the account's only way in: it stays
      // The proof is read first, so the transaction's own check can answer at once
      await oidcUsable();
      const outcome = OauthAccountStore.unlinkKeepingOne(params.id, principal.user.id, issuerToKeepNow);
      if (outcome === "missing") return status(404, { error: "that identity isn't linked to this account" });
      if (outcome === "last") {
        return status(409, { error: "passwords are switched off here, so this identity is your only way in: link another first, or ask an admin to let passwords in" });
      }
      log.info({ userId: principal.user.id }, "Identity unlinked");
      return { unlinked: true };
    },
    {
      params: t.Object({ id: t.Integer({ minimum: 1 }) }),
      response: { 200: t.Object({ unlinked: t.Boolean() }), 401: ErrBody, 404: ErrBody, 409: ErrBody },
    },
  )

  .get(
    "/oidc/callback",
    async ({ query, cookie, request, server }) => {
      const jar = cookie as CookieJar;
      const state = query.state ?? "";
      const flow = state ? oidcFlows.take(state) : null;
      const binding = jar[FLOW_COOKIE]?.value;
      if (!flow) {
        return callbackPage({ ok: false, title: "This sign-in has expired", message: "It took too long, or it was already finished. Start again.", ...OIDC_BACK.login });
      }
      const back = OIDC_BACK[flow.intent];
      // Bound to the browser that started it: see services/oidc-flows.ts
      if (typeof binding !== "string" || hashBinding(binding) !== flow.browserHash) {
        return callbackPage({ ok: false, title: "This sign-in was started elsewhere", message: "It was started in another browser, or another one was started since in this one. Start again.", ...back });
      }
      // The cookie is left to expire by itself: the flow is spent, which is what matters, and clearing it here would
      // clear the binding of a flow started since in another tab

      if (query.error) {
        const said = query.error_description || query.error;
        return callbackPage({ ok: false, title: "The provider didn't sign you in", message: `It said: ${said.slice(0, 300)}`, ...back });
      }
      // RFC 9207: a provider that names itself must be the one this flow went to
      if (query.iss !== undefined && query.iss !== flow.issuer) {
        return callbackPage({ ok: false, title: "Wrong provider", message: "The answer came from a provider other than the one set up.", ...back });
      }
      if (!query.code) return callbackPage({ ok: false, title: "No sign-in code", message: "The provider sent the browser back without a code.", ...back });
      if (!sameOidcSettings(flow)) return callbackPage({ ...OIDC_SETTINGS_CHANGED, ...back });

      return flow.intent === "login"
        ? finishOidcLogin(flow, query.code, request, server, jar)
        : finishOidcForUser(flow as OidcFlow & { intent: "link" | "test" }, query.code, jar);
    },
    {
      query: t.Object({
        state: t.Optional(t.String({ maxLength: 256 })),
        code: t.Optional(t.String({ maxLength: 4096 })),
        iss: t.Optional(t.String({ maxLength: 1024 })),
        error: t.Optional(t.String({ maxLength: 256 })),
        error_description: t.Optional(t.String({ maxLength: 1024 })),
      }, { additionalProperties: true }),
    },
  );
