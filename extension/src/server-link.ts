/**
 * The address the options page's "Open server" link goes to, once Test connection has reached the server there: the
 * server's own pages, at the base Server address names. That base is what every request is made under (`serverApi` puts the routes after it), so a server behind a
 * reverse proxy at `/manga` opens at `/manga/`, not at the proxy's root. What only a page has — a query, a fragment —
 * is left off, and the path ends in `/` so the server's pages resolve under it.
 *
 * Only a web address gives a link; anything else (half typed, another scheme, credentials in it) gives none rather
 * than one that goes nowhere or hands a password to the address bar.
 */
export function serverHomeUrl(raw: string): string | null {
  const typed = raw.trim();
  if (!typed) return null;
  let url: URL;
  try {
    url = new URL(typed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const home = new URL(url.origin);
  home.pathname = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  return home.href;
}
