/**
 * What a region scan the server read does once its text is in. Such a scan is three jobs — read, translate, explain —
 * and only reading starts by itself: translating and explaining wait for their buttons in the result panel unless the
 * options page says to start them as soon as the text is in. The two don't wait for each other. (A scan read in this
 * browser translates by itself, as it always has, and has no Explain.)
 */
import type { Settings } from "./types";

/** The jobs to start by themselves after a scan the server read. */
export interface AfterScan {
  translate: boolean;
  explain: boolean;
}

/**
 * The scan's id to send with a translation asked for now, when `server` is the server that read it; null otherwise.
 * The options' server may have changed since the scan: another server's log has an entry of that number too, and
 * would be given this text's translation. Without the id it is translated all the same, and logged nowhere.
 */
export function scanIdFor(scan: { scanId: number | null; server: string | null }, server: string): number | null {
  return scan.scanId !== null && scan.server !== null && sameServer(scan.server, server) ? scan.scanId : null;
}

/** One server however its address was typed: the options keep a trailing slash that `serverApi` drops. */
function sameServer(a: string, b: string): boolean {
  const bare = (url: string) => url.trim().replace(/\/+$/, "");
  return bare(a) === bare(b);
}

/** Which jobs start by themselves for a scan the server read as `text`; nothing does for a scan that read nothing. */
export function jobsAfterScan(settings: Pick<Settings, "autoTranslate" | "autoExplain">, text: string): AfterScan {
  const hasText = text.trim() !== "";
  return { translate: hasText && settings.autoTranslate, explain: hasText && settings.autoExplain };
}

/**
 * The address of the page a scan was taken on, as the server is told it (`page_url`): the scans before it on the same
 * page are what its translation is told about. Only a web page's, and without its fragment, which marks a place on a
 * page rather than another page; nothing for the browser's own pages or a local file, which the server has no use for.
 */
export function pageUrlForScan(tabUrl: string | undefined): string | null {
  if (!tabUrl) return null;
  let url: URL;
  try {
    url = new URL(tabUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  return url.href;
}

/**
 * The body of POST /translate for a scan's text: naming the scan when there is one to name (see {@link scanIdFor}), and
 * asking for it to be translated again rather than answered from the server's cache when `fresh`.
 */
export function translateBody(text: string, scanId: number | null, fresh = false): { text: string; scan_id?: number; fresh?: true } {
  return { text, ...(scanId !== null ? { scan_id: scanId } : {}), ...(fresh ? { fresh: true as const } : {}) };
}
