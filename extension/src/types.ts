// ── Engine / settings types ───────────────────────────────────────────────────

/** Where text is read: "tesseract" is this browser (the stored name from before there was a choice of reader there). */
export type OcrEngine         = "tesseract" | "server";
/** Which reader runs in this browser: the manga model (downloaded once) or Tesseract (no download to speak of). */
export type LocalReader       = "baberu" | "tesseract";
/**
 * Who translates what this browser read: Chrome's built-in translator, or the server. Empty (never chosen) means the
 * server when one is set and the browser otherwise, which is what a build from before the choice did with a server.
 */
export type TranslateWith     = "browser" | "server" | "";
export type DictMode          = "local" | "jisho";
/**
 * The model choice as stored. "4.0.0" (Standard) stays the stored value although it loads the fast set (see
 * tessdataSet): settings sync between a person's browsers, and an older build there knows only these two values.
 */
export type TesseractQuality  = "4.0.0" | "4.0.0_best";

/**
 * The tessdata folder a choice loads. Standard loads "4.0.0_fast", which is LSTM-only like the core the extension
 * ships: the plain "4.0.0" set also carries the legacy engine's settings, and loading it printed a "Parameter not
 * found" line for each. Anything else stored (an empty value an older build saved) is Standard too.
 */
export function tessdataSet(quality: string): "4.0.0_fast" | "4.0.0_best" {
  return quality === "4.0.0_best" ? "4.0.0_best" : "4.0.0_fast";
}

export interface Settings {
  // Which OCR engine to use
  ocrEngine: OcrEngine;

  // Server-mode settings
  serverUrl: string;
  /** The server refuses OCR, translation and page jobs without one; make it on the server's /user page. */
  serverApiKey: string;
  /**
   * Send the key to a plain-http address that isn't loopback. Off by default, because anyone on that network can
   * read the key out of the request — on by choice, because a self-hosted server on a home LAN is exactly the case
   * this extension exists for.
   */
  allowInsecureServer: boolean;
  dictMode: DictMode;

  // In-browser settings
  localReader: LocalReader;
  translateWith: TranslateWith;
  tesseractLang: string;
  tesseractQuality: TesseractQuality;

  // After a scan: what starts by itself once the text is read. Off, each waits for its button
  /** Translate the text as soon as it is read, by the translator `translateWith` says. */
  autoTranslate: boolean;
  /** Explain the text as soon as it is read, in the result panel; only when the server read it (Explain is the server's). */
  autoExplain: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  ocrEngine: "tesseract",
  serverUrl: "",
  serverApiKey: "",
  allowInsecureServer: false,
  dictMode: "jisho",
  // Tesseract stays the default: it works at once, and a browser synced from an older build has no model downloaded
  localReader: "tesseract",
  translateWith: "",
  // Most manga bubbles are vertical, and jpn_vert read them far better than jpn (docs: the 2026-12 bench)
  tesseractLang: "jpn_vert",
  tesseractQuality: "4.0.0",
  // Both wait for their button: a scan is often only to see what something says
  autoTranslate: false,
  autoExplain: false,
};

// ── Token / dictionary types ──────────────────────────────────────────────────

export interface TokenInfo {
  surface: string;
  dictionary_form: string;
  reading: string;
  pos: string;
  pos_detail: string;
  conjugation_type: string;
  conjugation_form: string;
  is_unknown: boolean;
}

export interface JishoEntry {
  word: string;
  reading: string;
  romaji: string;
  meanings: string[];
  jlpt: string | null;
  is_common: boolean;
}

export interface SelectionRect {
  x: number;
  y: number;
  w: number;
  h: number;
  dpr: number;
}

// ── Messages: background → content ───────────────────────────────────────────

export interface StartSelectionMsg  { type: "start-selection" }
/** Background has cropped the image; content should run Tesseract in the engine iframe */
export interface StartOcrLocalMsg   {
  type: "start-ocr-local";
  image: string;
  reader: LocalReader;
  lang: string;
  quality: string;
  /** Translate in the engine with Chrome's translator after reading. */
  translate: boolean;
  requestId: string;
}
/** `translationNote` says why there is no translation, when there could have been one. */
/** `serverless`: read in this browser, where Explain (the server's dictionary) isn't offered. */
/**
 * `translationPending`: the translation is still being made, and comes in a {@link TranslationResultMsg} carrying this
 * same token — the text is shown at once rather than waiting for it.
 */
/**
 * `scanId`: the scan's entry in the server's log, which a translation asked for later is written to; null when the
 * server keeps none (an older one) or the scan was read in this browser. `explainPending`: an Explain started by itself
 * is on its way, and comes as an inline {@link ExplainResultMsg} carrying this same token.
 */
export interface OcrResultMsg       { type: "ocr-result"; text: string; translation: string | null; translationNote?: string | null; elapsed_ms: number; serverless?: boolean; translationPending?: string; scanId?: number | null; explainPending?: string }
/**
 * The translation of a text already shown, for the scan whose `translationPending` was `pending`. `elapsed_ms` is the
 * whole scan's when the translation followed the reading by itself; a translation asked for later leaves it as it was.
 */
export interface TranslationResultMsg { type: "translation-result"; pending: string; translation: string | null; translationNote: string | null; elapsed_ms?: number }
/** Asks the engine iframe to translate a text already read, with Chrome's translator, for a Translate pressed later. */
export interface TranslateLocalMsg  { type: "translate-local"; pending: string; text: string }
/** One of the server glossary's entries: what that server has decided a word is in English. */
export interface GlossaryEntry      { ja: string; en: string; note: string | null }
export interface OcrErrorMsg        { type: "ocr-error"; message: string }
/** `glossary`: the server glossary's entries for the text's words; a server from before it was sent gives none. */
/**
 * `inline`: the token of an Explain that started by itself, for the scan whose `explainPending` it is, shown in the
 * result panel under the translation rather than in place of it.
 */
export interface ExplainResultMsg   { type: "explain-result"; tokens: TokenInfo[]; definitions: (JishoEntry | null)[]; mode: "local" | "jisho"; glossary: GlossaryEntry[]; inline?: string }
export interface ExplainErrorMsg    { type: "explain-error"; message: string; inline?: string }

export interface StartImageModeMsg  { type: "start-image-mode" }
/** A step of a page read as it happens, so the popup can show "reading page 37 of 120" instead of waiting silently. */
export interface ExtractProgressMsg { type: "extract-progress"; message: string }
/** Asks the content script to read this page's chapter images; `rescan` forces the scroll pass. */
export interface ExtractChapterMsg  { type: "extract-chapter"; rescan?: boolean }
/** Asks the tab to turn one listed page into its image, for an import that is running. */
export interface ResolvePageMsg     { type: "resolve-page"; provider: string; page: string }
/** Asks the content script what this page says about itself, for "New series from this page". */
export interface ExtractSeriesMsg   { type: "extract-series" }
/** Sent to content tabs when Studio burns text and the result image is updated. */
export interface ImageUpdatedMsg    { type: "image-updated"; jobId: string; resultUrl: string }

export type ToContentMsg =
  | StartSelectionMsg
  | StartOcrLocalMsg
  | OcrResultMsg
  | TranslationResultMsg
  | TranslateLocalMsg
  | OcrErrorMsg
  | ExplainResultMsg
  | ExplainErrorMsg
  | StartImageModeMsg
  | ExtractChapterMsg
  | ExtractSeriesMsg
  | ResolvePageMsg
  | ImageUpdatedMsg;

// ── Messages: content → background ───────────────────────────────────────────

export interface SelectionCompleteMsg  { type: "selection-complete"; rect: SelectionRect }
/** Tesseract finished; background should do translation and send ocr-result back */
export interface OcrLocalDoneMsg       {
  type: "ocr-local-done";
  requestId: string;
  text: string;
  /** What Chrome's translator made of it, when the engine was asked to translate. */
  translation: string | null;
  translationNote: string | null;
  /** Whether the engine was asked to translate: the settings may have changed while it read. */
  translateAsked: boolean;
  elapsed_ms: number;
}
export interface ExplainRequestMsg     { type: "explain-request"; text: string }
/** Translate pressed in the result panel: the answer comes back as a TranslationResultMsg carrying `pending`. */
/** `byServer`: the server read it, and translates it, as a scan it read has always been; otherwise `translateWith` says. */
export interface TranslateRequestMsg   { type: "translate-request"; text: string; scanId: number | null; pending: string; byServer: boolean }
/** Relays a manga-reader:image-updated postMessage from the Studio page to background. */
export interface ImageUpdatedRelayMsg  { type: "image-updated-relay"; jobId: string; resultUrl: string }

// ── Messages: popup → background ─────────────────────────────────────────────

export interface PopupModeMsg         { type: "popup-mode"; mode: "region" | "image" }

/** What the popup hands over to start a chapter import: the extractor's find, plus what the user chose to do with it. */
export interface ImportRequest {
  sourceUrl: string;
  provider: string;
  minIntervalMs: number;
  images: string[];
  /** Workspace name, from the page title and chapter number unless the user edited it. */
  name: string;
  adult?: boolean;
  /** Add to this workspace instead of making one (offered for an earlier import of the same address). */
  workspaceId?: number;
  /** Translate the pages as they land, one at a time. */
  runAfter: boolean;
  /** The site's tags for it, kept on the workspace as suggestions for a series made from it later. */
  tags?: string[];
  /** The listed items are pages whose images the tab resolves, one at a time, as the import reaches them. */
  resolves: boolean;
  /** The tab that holds the user's cookies for resolving; it has to stay open until every page is resolved. */
  tabId: number;
}

/** What the popup hands over to make a series: what the page said, as the user left it. */
export interface CreateSeriesRequest {
  title: string;
  synopsis?: string;
  /** Address of the cover to fetch and upload; the worker does both, as it does for chapter images. */
  cover?: string;
  adult: boolean;
  /** Tags to start the series with — the page's own suggestions, as the person left them. */
  tags?: string[];
}

export interface CreateSeriesMsg       { type: "create-series"; request: CreateSeriesRequest }

export interface StartChapterImportMsg { type: "start-chapter-import"; request: ImportRequest }
export interface ImportStatusMsg       { type: "import-status" }
/** Forgets a finished import so the popup offers a fresh one. */
export interface ClearImportMsg        { type: "clear-import" }
/** Carries on an import that stopped on an error (the server went away, the network dropped). */
export interface RetryImportMsg        { type: "retry-import" }
export interface FetchImageMsg        { type: "fetch-image"; url: string }
/** Translate image's upload, made by the background worker (see server-relay.ts). */
export interface TranslatePageMsg     { type: "translate-page"; image: string }
/** One revision of a translated page's result, downloaded by the background worker. */
export interface ResultImageMsg       { type: "result-image"; jobId: string; resultUrl: string }

export type TranslatePageAnswer =
  | { ok: true; jobId: string; cached: boolean; serverUrl: string }
  | { ok: false; error: string };
/** `retry` is whether trying again later could work: a refused address never will. */
export type ResultImageAnswer = { ok: true; dataUrl: string } | { ok: false; error: string; retry: boolean };

/** Over a stream port: the first message names the stream, pings keep the worker awake while it is read. */
export type RelayStreamFromContent = { type: "open"; path: string } | { type: "ping" };
export type RelayStreamToContent =
  | { type: "open" }
  | { type: "message"; data: string }
  /** `retry: false`: the server refused this extension (426), so reopening would only be refused again. */
  | { type: "end"; reason: string; retry?: boolean };

export type FromContentMsg =
  | SelectionCompleteMsg
  | OcrLocalDoneMsg
  | ExplainRequestMsg
  | TranslateRequestMsg
  | ImageUpdatedRelayMsg
  | PopupModeMsg
  | FetchImageMsg
  | TranslatePageMsg
  | ResultImageMsg
  | StartChapterImportMsg
  | CreateSeriesMsg
  | ImportStatusMsg
  | ClearImportMsg
  | RetryImportMsg;

// ── Messages: engine iframe ↔ content (window.postMessage) ───────────────────

export interface EngineReadyMsg      { type: "engine-ready" }
export interface EngineOcrRequestMsg {
  type: "ocr-request";
  requestId: string;
  image: string;
  reader: LocalReader;
  lang: string;
  quality: string;
  translate: boolean;
}
export interface EngineProgressMsg   { type: "ocr-progress"; requestId: string; status: string; progress: number }
export interface EngineResultMsg     { type: "ocr-result";   requestId: string; text: string; translation: string | null; translationNote: string | null }
export interface EngineErrorMsg      { type: "ocr-error";    requestId: string; message: string }

/** Translate a text already read, with Chrome's translator here: for Translate pressed after a scan read in this browser. */
export interface EngineTranslateRequestMsg { type: "translate-request"; requestId: string; text: string }
export interface EngineTranslateResultMsg  { type: "translate-result"; requestId: string; translation: string | null; translationNote: string | null }

export type ToEngineMsg   = EngineOcrRequestMsg | EngineTranslateRequestMsg;
export type FromEngineMsg = EngineReadyMsg | EngineProgressMsg | EngineResultMsg | EngineErrorMsg | EngineTranslateResultMsg;
