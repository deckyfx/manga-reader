/**
 * Chrome's built-in Translator API (on-device, Chrome 138+ on desktop), Japanese to English.
 *
 * Written from Chrome's own documentation (developer.chrome.com/docs/ai/translator-api) and what Chrome 158 was seen
 * to do. Where it can run decides how it is used here:
 * - The documentation says windows and same-origin frames, not web workers; Chrome 158 also offers it in the
 *   extension's service worker, which is where the scan translates when it is there (background.ts).
 * - A cross-origin iframe needs `allow="translator"`, which the content script gives the engine iframe: the place it
 *   translates when the worker has no translator.
 * - Availability is reported per origin ("downloadable" until that origin has made a translator for the pair, so a
 *   content script, in the site's origin, would never find it ready), and making one that must download needs a
 *   user's click. So the options page, on the extension's own origin, makes the first one from a button; after that
 *   the worker and the engine iframe, the same origin, find it available and need no click.
 */

/** What `Translator.availability()` answers. */
export type TranslatorAvailability = "unavailable" | "downloadable" | "downloading" | "available";

interface TranslatorLanguages {
  sourceLanguage: string;
  targetLanguage: string;
}

interface DownloadProgressEvent extends Event {
  /** How much of the download is done, 0 to 1. */
  loaded: number;
}

interface CreateMonitor {
  addEventListener(type: "downloadprogress", listener: (event: DownloadProgressEvent) => void): void;
}

export interface BuiltInTranslator {
  translate(text: string, options?: { signal?: AbortSignal }): Promise<string>;
  destroy(): void;
}

interface TranslatorStatic {
  availability(languages: TranslatorLanguages): Promise<TranslatorAvailability>;
  create(options: TranslatorLanguages & { monitor?: (monitor: CreateMonitor) => void; signal?: AbortSignal }): Promise<BuiltInTranslator>;
}

const PAIR: TranslatorLanguages = { sourceLanguage: "ja", targetLanguage: "en" };

/** Whether this context has the API at all. */
export function hasTranslator(): boolean {
  return api() !== null;
}

/** The API, when this context has it. */
function api(): TranslatorStatic | null {
  const found = (globalThis as { Translator?: TranslatorStatic }).Translator;
  return found ?? null;
}

/** Whether Japanese → English can be had here, and if not, why not in words a person can act on. */
export async function translatorAvailability(): Promise<{ state: TranslatorAvailability | "missing"; reason: string | null }> {
  const translator = api();
  if (!translator) {
    return { state: "missing", reason: "this browser has no built-in translator (it needs Chrome 138 or later, on a computer)" };
  }
  try {
    const state = await translator.availability(PAIR);
    return { state, reason: state === "available" ? null : whyNot(state) };
  } catch (err) {
    // A page whose Permissions-Policy turns the translator off throws here rather than answering
    return { state: "unavailable", reason: `Chrome's translator refused here (${err instanceof Error ? err.message : String(err)})` };
  }
}

/** The reason to show beside an untranslated line, by what availability said. */
export function whyNot(state: TranslatorAvailability | "missing"): string {
  switch (state) {
    case "missing": return "this browser has no built-in translator (it needs Chrome 138 or later, on a computer)";
    case "unavailable": return "Chrome can't translate Japanese to English on this computer";
    case "downloadable": return "Chrome's Japanese → English model isn't downloaded yet: download it in the extension's options";
    case "downloading": return "Chrome is still downloading its Japanese → English model";
    case "available": return "";
  }
}

/**
 * Makes a translator, downloading Chrome's model when it has to. Call it from a click when the model is still to be
 * downloaded: Chrome needs a user's gesture for that. `onProgress` hears 0 to 1.
 */
export async function createTranslator(onProgress?: (fraction: number) => void, signal?: AbortSignal): Promise<BuiltInTranslator> {
  const translator = api();
  if (!translator) throw new Error(whyNot("missing"));
  return translator.create({
    ...PAIR,
    signal,
    monitor(monitor) {
      monitor.addEventListener("downloadprogress", (event) => onProgress?.(event.loaded));
    },
  });
}

let ready: Promise<BuiltInTranslator> | null = null;

/**
 * Translates one text where the model is already here; never starts a download (there is no click to allow one).
 * Answers the reason instead of a translation when it can't.
 */
export async function translateHere(text: string): Promise<{ translation: string } | { reason: string }> {
  const { state, reason } = await translatorAvailability();
  if (state !== "available") return { reason: reason ?? whyNot(state) };
  try {
    ready ??= createTranslator();
    const translator = await ready;
    return { translation: await translator.translate(text) };
  } catch (err) {
    ready = null;
    return { reason: `Chrome's translator failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
