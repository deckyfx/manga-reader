/**
 * Whether sign-in with the OpenID Connect provider is set up, switched on and proven.
 *
 * The provider's settings are runtime settings (OIDC_* in runtime-config.ts). Sign-in is offered only once a round trip
 * with exactly those settings has worked — a test from Settings, or a link from an account page — so a typo in the
 * issuer or the secret never puts a button on the sign-in screen that leads nowhere. What was proven is kept in
 * `server_settings` (`oidc_verified`) as the issuer, the client ID and a fingerprint of the secret: change any of them
 * and the proof no longer matches.
 */
import { heldSetting, normalisedSetting, RUNTIME_SETTINGS, runtime, type SettingChanges } from "@/runtime-config";
import { OauthAccountStore, UserStore } from "@/stores/user-store";
import { OIDC_PROOF_KEY, ServerSettingStore, type LastWord } from "@/stores/settings-store";
import type { OidcClientConfig } from "@/services/oidc-client";

/** The settings a flow runs with, as they are now. */
export function oidcConfig(): OidcClientConfig {
  return { issuer: runtime.OIDC_ISSUER, clientId: runtime.OIDC_CLIENT_ID, clientSecret: runtime.OIDC_CLIENT_SECRET };
}

/** Whether there is a provider to go to: an issuer and a client ID (a public client has no secret). */
export function oidcConfigured(config: OidcClientConfig = oidcConfig()): boolean {
  return config.issuer !== "" && config.clientId !== "";
}

/** Which client a flow ran as, without the secret itself: compared at the callback and kept as the proof. */
export interface OidcClientIdentity {
  issuer: string;
  clientId: string;
  /** A fingerprint of the secret (never the secret). */
  secret: string;
}

/** A fingerprint of the client secret, to notice it changed. Tagged, so it is no plain hash of the secret. */
export function secretFingerprint(secret: string): string {
  return new Bun.CryptoHasher("sha256").update(`manga-reader-oidc-secret:${secret}`).digest("hex");
}

export function oidcClientIdentity(config: OidcClientConfig = oidcConfig()): OidcClientIdentity {
  return { issuer: config.issuer, clientId: config.clientId, secret: secretFingerprint(config.clientSecret) };
}

/** Whether the settings still name the client a flow (or a proof) was made with. */
export function sameOidcClient(identity: OidcClientIdentity, config: OidcClientConfig = oidcConfig()): boolean {
  const now = oidcClientIdentity(config);
  return identity.issuer === now.issuer && identity.clientId === now.clientId && identity.secret === now.secret;
}

/**
 * Raised each time the proof is retired, that is, each time the issuer, client or secret is changed: a flow keeps the
 * one it started under, so settings changed and changed back while it was at the provider still stop it, which
 * comparing the values alone wouldn't.
 */
let generation = 0;

/** The settings' generation now: see `generation`. */
export function oidcSettingsGeneration(): number {
  return generation;
}

/** `sameOidcClient` for a flow, and the settings not changed since it started, even if changed back. */
export function sameOidcSettings(flow: OidcClientIdentity & { generation: number }, config: OidcClientConfig = oidcConfig()): boolean {
  return flow.generation === generation && sameOidcClient(flow, config);
}

const VERIFIED_KEY = OIDC_PROOF_KEY;

/** The last proof, read once and kept: the sign-in screen asks on every load. `undefined` until read. */
let verified: OidcClientIdentity | null | undefined;

async function readVerified(): Promise<OidcClientIdentity | null> {
  if (verified !== undefined) return verified;
  const raw = await ServerSettingStore.get(VERIFIED_KEY);
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    // Unreadable: no proof
  }
  const v = parsed as Partial<OidcClientIdentity> | null;
  verified = v && typeof v.issuer === "string" && typeof v.clientId === "string" && typeof v.secret === "string"
    ? { issuer: v.issuer, clientId: v.clientId, secret: v.secret }
    : null;
  return verified;
}

/** Whether a round trip has worked with the settings as they are now. */
export async function oidcVerified(): Promise<boolean> {
  const proof = await readVerified();
  return proof !== null && oidcConfigured() && sameOidcClient(proof);
}

/**
 * Records that a round trip made under `made.generation` worked with these settings, in one transaction with the last
 * checks: the settings are still these and unchanged since, and `made.allowed()` (for a test, the admin's session) still
 * holds. Nothing is awaited between the checks and the write. False, and nothing recorded, when one fails.
 */
export function markOidcVerified(
  identity: OidcClientIdentity,
  made: { generation: number; allowed?: () => boolean } = { generation },
): boolean {
  // Only these three: a flow passed in carries its verifier and nonce too, which have no business in the table
  const proof = { issuer: identity.issuer, clientId: identity.clientId, secret: identity.secret };
  const kept = ServerSettingStore.setIf(VERIFIED_KEY, JSON.stringify(proof), () =>
    made.generation === generation && sameOidcClient(proof) && (made.allowed?.() ?? true));
  if (kept) verified = proof;
  return kept;
}

/** Whether the sign-in screen offers the provider: switched on, set up, and proven with these settings. */
export async function oidcUsable(): Promise<boolean> {
  return runtime.OIDC_ENABLED && oidcConfigured() && (await oidcVerified());
}

/**
 * Whether passwords are refused: signing in with the provider only, and the provider usable. Not usable — switched
 * off, or its settings changed since the last test — and every password works again, so a provider that stops working
 * locks nobody out for longer than it takes an admin to switch it off.
 */
export async function passwordsRefused(): Promise<boolean> {
  return runtime.OIDC_ONLY && (await oidcUsable());
}

/**
 * The issuer whose last identity an account must keep, answered at once for a check inside the unlink's transaction:
 * the provider's, while passwords are switched off, else null. The switch is read as stored as well as as held, since
 * what is held follows a save a moment after it commits. The proof is the one already read (`oidcUsable` first).
 */
export function issuerToKeepNow(): string | null {
  return passwordsRefusedNow() ? oidcConfig().issuer : null;
}

/**
 * `passwordsRefused`, answered at once for a check inside a transaction: the switch as stored as well as as held (what
 * is held follows a save a moment after it commits), and the provider's proof already read (`passwordsRefused` first).
 */
export function passwordsRefusedNow(): boolean {
  const only = runtime.OIDC_ONLY || ServerSettingStore.getNow(RUNTIME_SETTINGS.OIDC_ONLY.key) === "true";
  return only && oidcUsableNow();
}

const LINK_FIRST = "Link your own identity first (your account page → Security), so you can still sign in to switch this off.";

/**
 * The save's last word when it switches signing in with the provider only on: the saving account still an active
 * admin, and its identity at the provider, both looked for again inside the save's transaction, so an unlink, a
 * demotion or a suspension landing after `oidcOnlyProblem` looked can't leave the switch on with nobody able to sign in. Undefined when the save doesn't switch it on.
 */
export function oidcOnlyLastWord(changes: SettingChanges, userId: number): LastWord | undefined {
  if (changes.OIDC_ONLY === undefined || normalisedSetting("OIDC_ONLY", changes.OIDC_ONLY) !== "true" || runtime.OIDC_ONLY) return undefined;
  const issuer = oidcConfig().issuer;
  return () => {
    // Still an admin, and still one who can sign in: demoted or suspended since the save began, they couldn't
    if (!UserStore.isActiveAdminNow(userId)) return { OIDC_ONLY: "Only an active admin switches passwords off, and this account isn't one any more." };
    return OauthAccountStore.hasLinkNow(userId, issuer) ? null : { OIDC_ONLY: LINK_FIRST };
  };
}

/** The settings a test proves: a save that changes one leaves the provider untested. */
const PROVEN: readonly ("OIDC_ISSUER" | "OIDC_CLIENT_ID" | "OIDC_CLIENT_SECRET")[] = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"];

/**
 * Why this save can't switch on signing in with the provider only, or null when it can. It needs the provider usable
 * once the save is in (switched on, these settings tested, none of them changed by it), and the admin saving it linked
 * at that provider: then at least the one who could switch it off again can still sign in. Other accounts aren't
 * asked about; an admin switches it off for a while when somebody needs a password.
 */
export async function oidcOnlyProblem(changes: SettingChanges, userId: number): Promise<string | null> {
  // Read as the save will write them, so a value it would normalise to "true" is checked as "true"
  const asked = (name: "OIDC_ONLY" | "OIDC_ENABLED") => (changes[name] === undefined ? undefined : normalisedSetting(name, changes[name]!));
  if (asked("OIDC_ONLY") !== "true" || runtime.OIDC_ONLY) return null;
  const enabled = asked("OIDC_ENABLED");
  const enabledAfter = enabled !== undefined ? enabled === "true" : runtime.OIDC_ENABLED;
  if (!enabledAfter) return "Switch the provider on first: signing in with it only needs it on the sign-in screen.";
  const changesClient = PROVEN.some((name) => changes[name] !== undefined && normalisedSetting(name, changes[name]!) !== (heldSetting(name) ?? ""));
  if (changesClient || !oidcConfigured() || !(await oidcVerified())) {
    return "Save the provider's settings and test them first: passwords can only be turned off for a provider that works.";
  }
  const issuer = oidcConfig().issuer;
  const links = await OauthAccountStore.listByUser(userId);
  if (!links.some((link) => link.provider === issuer)) {
    return LINK_FIRST;
  }
  return null;
}

/**
 * `oidcUsable`, answered at once from the proof already read (none read yet counts as none), for a check that must not
 * await: the last one before a session is written, inside its transaction. A callback has asked `oidcUsable` first.
 */
export function oidcUsableNow(): boolean {
  return runtime.OIDC_ENABLED && oidcConfigured() && verified !== undefined && verified !== null && sameOidcClient(verified);
}

/**
 * Forgets the proof and starts a new generation: once the issuer, client or secret is changed, only a round trip begun
 * with the new ones puts the button back, even when they are changed back to what was proven before. All of it at
 * once, nothing awaited, so no proof can be recorded between the new generation and the table's emptying.
 */
export function retireOidcProof(): void {
  generation++;
  verified = null;
  ServerSettingStore.setIf(VERIFIED_KEY, "");
}

/** For tests: forget the proof read, so the next question reads the table again. */
export function forgetOidcProof(): void {
  verified = undefined;
}
