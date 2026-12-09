/**
 * Who translates a region scan read in this browser. Kept apart from the background worker so it can be tested
 * without Chrome.
 */
import type { Settings } from "./types";

export type TranslationRoute =
  | { by: "browser" }
  | { by: "server" }
  | { by: "none"; reason: string };

/**
 * The choice as made, or for somebody who never made one, the server when one is set (what every build before the
 * choice did) and Chrome's translator otherwise.
 */
export function translationRoute(settings: Pick<Settings, "translateWith" | "serverUrl">): TranslationRoute {
  const hasServer = settings.serverUrl.trim() !== "";
  switch (settings.translateWith) {
    case "browser":
      return { by: "browser" };
    case "server":
      return hasServer ? { by: "server" } : { by: "none", reason: "translation is set to your server, and no server address is set" };
    default:
      return hasServer ? { by: "server" } : { by: "browser" };
  }
}
