/**
 * A web page's address as the server keeps it for a region scan (`region_scans.page_url`), and as an import's
 * (`workspaces.source_url`) is compared with it. Browser-safe.
 *
 * The fragment goes: a reader that marks the panel scrolled to with `#page-3` is still showing the same page. The query
 * stays, since a site's chapter is as often `?ch=12` as a path. Only http(s) pages are kept — a scan of a `file:` or an
 * extension's own page has no address worth matching on — and an address longer than {@link PAGE_URL_MAX} is none.
 */

/** Longer than any chapter's address; what is longer is a data URL or a tracking query, never a page to match. */
export const PAGE_URL_MAX = 2_000;

/** The address to keep for a page, or null when there is none worth keeping. */
export function normalisePageUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  const kept = url.href;
  return kept.length > PAGE_URL_MAX ? null : kept;
}
