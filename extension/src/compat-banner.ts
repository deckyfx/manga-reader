/**
 * The compatibility banner the options page and the popup share: asks the server's `/health`, decides with
 * {@link compatVerdict}, and shows what {@link compatNotice} says. A soft note only — nothing is disabled by it.
 */
import { serverApi } from "./api";
import { compatNotice, compatVerdict, type CompatNotice, type CompatVerdict, type HealthCompat } from "./server-compat";
import { extensionVersion } from "./server-fetch";

const SVG_NS = "http://www.w3.org/2000/svg";

/** A warning triangle, drawn with the same stroke style as the rest of the extension's icons. */
function warningIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ["M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z", "M12 9v4", "M12 17h.01"]) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/** Fills the banner with a notice, or hides it when there is none. */
export function showCompatNotice(banner: HTMLElement, notice: CompatNotice | null): void {
  if (!notice) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  const words = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = notice.title;
  const text = document.createElement("p");
  text.textContent = notice.text;
  words.append(title, text);
  banner.className = `compat${notice.tone === "bad" ? " compat-bad" : ""}`;
  banner.replaceChildren(warningIcon(), words);
  banner.hidden = false;
}

/** Shows what a `/health` answer means for this extension, and returns the verdict for the caller to use. */
export function showCompatFor(banner: HTMLElement, health: HealthCompat): CompatVerdict | null {
  const version = extensionVersion();
  if (!version) {
    showCompatNotice(banner, null);
    return null;
  }
  const verdict = compatVerdict(health, version);
  showCompatNotice(banner, compatNotice(verdict));
  return verdict;
}

/**
 * Asks the server and shows the banner. A server that can't be reached says nothing here: whatever was trying to use
 * it reports that in its own place.
 */
export async function checkServerCompat(banner: HTMLElement, serverUrl: string): Promise<void> {
  if (!serverUrl) return;
  try {
    const { data, error } = await serverApi(serverUrl).health.get({ fetch: { signal: AbortSignal.timeout(5000) } });
    if (error || !data) return;
    showCompatFor(banner, data);
  } catch {
    /* unreachable: not this banner's to say */
  }
}
