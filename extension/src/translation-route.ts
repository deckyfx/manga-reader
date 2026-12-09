/**
 * Who translates a region scan read in this browser. Kept apart from the background worker so it can be tested
 * without Chrome.
 */
import type { OcrLocalDoneMsg, Settings } from "./types";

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

/**
 * What the engine's own attempt at Chrome's translator came to, for the worker to show. The engine translates only
 * when it was asked to as the scan started; when the choice changed to this browser while it read, it wasn't, and
 * the answer says to scan again rather than showing no translation and no reason.
 */
export function engineTranslation(
  msg: Pick<OcrLocalDoneMsg, "translation" | "translationNote" | "translateAsked">,
): { translation: string | null; translationNote: string | null } {
  if (!msg.translateAsked) {
    return { translation: null, translationNote: "the translation setting changed while this was being read: scan again to translate it" };
  }
  if (msg.translation) return { translation: msg.translation, translationNote: null };
  return { translation: null, translationNote: msg.translationNote ?? "Chrome's translator gave no answer" };
}
