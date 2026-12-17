/**
 * Whether sign-in with the OpenID Connect provider is set up, switched on and proven.
 *
 * The provider's settings are runtime settings (OIDC_* in runtime-config.ts). Sign-in is offered only once a round trip
 * with exactly those settings has worked — a test from Settings, or a link from an account page — so a typo in the
 * issuer or the secret never puts a button on the sign-in screen that leads nowhere. What was proven is kept in
 * `server_settings` (`oidc_verified`) as the issuer, the client ID and a fingerprint of the secret: change any of them
 * and the proof no longer matches.
 */
import { runtime } from "@/runtime-config";
import { ServerSettingStore } from "@/stores/settings-store";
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

const VERIFIED_KEY = "oidc_verified";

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

/** Records that a round trip worked with these settings. */
export async function markOidcVerified(identity: OidcClientIdentity): Promise<void> {
  // Only these three: a flow passed in carries its verifier and nonce too, which have no business in the table
  const proof = { issuer: identity.issuer, clientId: identity.clientId, secret: identity.secret };
  await ServerSettingStore.set(VERIFIED_KEY, JSON.stringify(proof));
  verified = proof;
}

/** Whether the sign-in screen offers the provider: switched on, set up, and proven with these settings. */
export async function oidcUsable(): Promise<boolean> {
  return runtime.OIDC_ENABLED && oidcConfigured() && (await oidcVerified());
}

/**
 * `oidcUsable`, answered at once from the proof already read (none read yet counts as none), for a check that must not
 * await: the last one before a session is written, inside its transaction. A callback has asked `oidcUsable` first.
 */
export function oidcUsableNow(): boolean {
  return runtime.OIDC_ENABLED && oidcConfigured() && verified !== undefined && verified !== null && sameOidcClient(verified);
}

/**
 * Forgets the proof: once the issuer, client or secret is changed, only a round trip with the new ones puts the button
 * back, even when they are changed back to what was proven before. Forgotten in memory at once, then in the table.
 */
export async function retireOidcProof(): Promise<void> {
  verified = null;
  await ServerSettingStore.set(VERIFIED_KEY, "");
}

/** For tests: forget the proof read, so the next question reads the table again. */
export function forgetOidcProof(): void {
  verified = undefined;
}
