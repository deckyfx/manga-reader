/**
 * What an OpenID Connect issuer address may be. Kept apart from the client (services/oidc-client.ts) so the settings
 * check can use it without loading jose.
 */

/** localhost, 127/8 or ::1. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/**
 * What is wrong with an issuer, or undefined. https, or plain http to this machine only: the token endpoint the issuer
 * leads to carries the client secret and answers with the ID token. Kept exactly as typed (a trailing slash is part of
 * some providers' names), so the provider's own name for itself can be compared with it.
 */
export function issuerProblem(issuer: string): string | undefined {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return "The issuer must be a full address, like https://id.example.com";
  }
  if (url.search || url.hash || url.username || url.password) return "The issuer's address must not have a query, a fragment or a user name";
  if (url.protocol === "https:") return undefined;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return undefined;
  return "The issuer must be an https:// address";
}
