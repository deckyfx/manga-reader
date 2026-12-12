import type {
  Settings,
  SelectionRect,
  FromContentMsg,
  ToContentMsg,
  TokenInfo,
  JishoEntry,
  PopupModeMsg,
  FetchImageMsg,
  ImageUpdatedRelayMsg,
  ImageUpdatedMsg,
  OcrLocalDoneMsg,
  TranslateRequestMsg,
} from "./types";
import { DEFAULT_SETTINGS } from "./types";
import { loadSettings, usableApiKey } from "./settings-store";
import { errorMessage, serverApi } from "./api";
import { clearImport, createSeriesFromPage, currentImport, resumeChapterImport, retryChapterImport, startChapterImport } from "./import-queue";
import { ensureContentScript } from "./inject";
import { fetchResultImage, serveStreams, submitPageTranslation } from "./server-relay";
import { engineTranslation, translationRoute } from "./translation-route";
import { hasTranslator, translateHere } from "./browser-translator";
import { jobsAfterScan } from "./scan-jobs";

// Registered at once, as a woken worker only hears about ports and messages it was already listening for
serveStreams();

// ── Lifecycle ─────────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener((details) => {
  createContextMenus();
  void syncMenusWithMode();
  if (details.reason === "install") {
    chrome.tabs.create({ url: chrome.runtime.getURL("options.html") });
  }
});

// ── Context menu: the popup's actions, one right-click away ───────────────────

const MENU = { region: "socr-region", image: "socr-image", importChapter: "socr-import" } as const;

/**
 * The same three things the toolbar popup offers. Registered on install and update: MV3 keeps menus across worker
 * restarts and browser restarts, so creating them anywhere else would only duplicate them. Offered on images too,
 * since on a manga reader the page *is* an image and that is where the right-click lands.
 */
function createContextMenus(): void {
  chrome.contextMenus.removeAll(() => {
    const contexts: [`${chrome.contextMenus.ContextType}`, ...`${chrome.contextMenus.ContextType}`[]] = ["page", "frame", "selection", "link", "image"];
    chrome.contextMenus.create({ id: MENU.region, title: "Region scan", contexts });
    chrome.contextMenus.create({ id: MENU.image, title: "Translate image", contexts });
    chrome.contextMenus.create({ id: "socr-separator", type: "separator", contexts });
    chrome.contextMenus.create({ id: MENU.importChapter, title: "Import chapter…", contexts });
  });
}

/**
 * In "This browser" mode only Region scan works: Translate image and chapter import are the server's work. Their menu
 * entries are greyed out then, and come back when the mode changes (the worker hears the setting change).
 */
async function syncMenusWithMode(): Promise<void> {
  const { ocrEngine } = await loadSettings();
  const enabled = ocrEngine === "server";
  await Promise.allSettled([
    chrome.contextMenus.update(MENU.image, { enabled }),
    chrome.contextMenus.update(MENU.importChapter, { enabled }),
  ]);
}

chrome.storage.onChanged.addListener((changes) => {
  if ("ocrEngine" in changes) void syncMenusWithMode();
});

/**
 * The import panel in a window of its own, for when the popup can't be opened from here: an older Chrome, or one that
 * doesn't count a menu click as the gesture openPopup wants. The panel is told which tab to read, since in its own
 * window "the active tab" would be itself.
 */
function openImportWindow(tabId: number | undefined): void {
  if (tabId === undefined) return;
  void chrome.windows.create({
    url: chrome.runtime.getURL(`popup.html?tab=${tabId}`),
    type: "popup",
    width: 360,
    height: 600,
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU.importChapter) {
    // First, and synchronously: a menu click counts as a user gesture only until something is awaited, and
    // openPopup may need one. Anything that goes wrong falls back to a window that always works.
    if (typeof chrome.action.openPopup === "function") chrome.action.openPopup().catch(() => openImportWindow(tab?.id));
    else openImportWindow(tab?.id);
    return;
  }
  if (info.menuItemId === MENU.region) void handlePopupMode("region", tab?.id);
  else if (info.menuItemId === MENU.image) void handlePopupMode("image", tab?.id);
});

// An MV3 worker is stopped whenever it looks idle, including mid-import: whatever was left is picked up here, both
// when the browser starts and whenever this worker wakes for any other reason
chrome.runtime.onStartup.addListener(() => void resumeChapterImport());
void resumeChapterImport();

// ── Popup mode handler ────────────────────────────────────────────────────────

async function handlePopupMode(mode: "region" | "image", knownTabId?: number): Promise<void> {
  // The context menu knows which tab it was opened on; the popup's buttons mean the active one
  const tabId = knownTabId ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (tabId === undefined) return;

  const settings = await loadSettings();

  // Translate image is the server's work: in "This browser" mode it isn't offered (the popup and menu grey it out)
  if (mode === "image" && settings.ocrEngine !== "server") return;

  // Image mode always requires a server URL regardless of engine setting
  if ((settings.ocrEngine === "server" || mode === "image") && !settings.serverUrl) {
    await chrome.tabs.create({ url: chrome.runtime.getURL("options.html") });
    return;
  }

  try {
    await ensureContentScript(tabId);

    if (mode === "region") {
      sendToTab(tabId, { type: "start-selection" } satisfies ToContentMsg);
    } else {
      sendToTab(tabId, { type: "start-image-mode" } satisfies ToContentMsg);
    }
  } catch (e) {
    console.error("OCR: failed to inject content script:", e);
  }
}

// ── Message handler ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((
  msg: FromContentMsg,
  sender,
  sendResponse: (response: unknown) => void,
) => {
  // Translate image talks to the server through here: see server-relay.ts
  if (msg.type === "translate-page") {
    if (!sender.tab) return false;
    submitPageTranslation(msg.image).then(sendResponse).catch((err: unknown) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  if (msg.type === "result-image") {
    if (!sender.tab) return false;
    fetchResultImage(msg.jobId, msg.resultUrl).then(sendResponse).catch((err: unknown) => sendResponse({ ok: false, error: String(err), retry: true }));
    return true;
  }
  // The chapter-import messages all answer, so they keep the channel open the same way fetch-image does
  if (msg.type === "start-chapter-import") {
    startChapterImport(msg.request)
      .then((job) => sendResponse({ ok: true, job }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
  if (msg.type === "create-series") {
    createSeriesFromPage(msg.request)
      .then((series) => sendResponse({ ok: true, series }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
  if (msg.type === "import-status") {
    currentImport().then((status) => sendResponse(status)).catch(() => sendResponse(null));
    return true;
  }
  if (msg.type === "retry-import") {
    retryChapterImport()
      .then(() => sendResponse({ ok: true }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
  if (msg.type === "clear-import") {
    clearImport()
      .then(() => sendResponse({ ok: true }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  // fetch-image must return true to keep the message channel open for the async response
  if ((msg as FetchImageMsg).type === "fetch-image") {
    const { url } = msg as FetchImageMsg;
    fetchImageAsBase64(url).then(sendResponse).catch((e: unknown) => {
      sendResponse({ error: String(e) });
    });
    return true;
  }

  const tabId = sender.tab?.id;
  if ((msg as PopupModeMsg).type === "popup-mode") {
    void handlePopupMode((msg as PopupModeMsg).mode);
  } else if (msg.type === "selection-complete" && tabId !== undefined) {
    void handleSelection(msg.rect, tabId);
  } else if (msg.type === "ocr-local-done" && tabId !== undefined) {
    void handleLocalDone(msg, tabId);
  } else if (msg.type === "explain-request" && tabId !== undefined) {
    void handleExplain(msg.text, tabId, null);
  } else if (msg.type === "translate-request" && tabId !== undefined) {
    void handleTranslateRequest(msg, tabId);
  } else if ((msg as ImageUpdatedRelayMsg).type === "image-updated-relay") {
    void handleImageUpdated(msg as unknown as ImageUpdatedRelayMsg);
  }
  return false;
});

// ── Selection → route by engine ───────────────────────────────────────────────

async function handleSelection(rect: SelectionRect, tabId: number): Promise<void> {
  const settings = await loadSettings();

  let dataUrl: string;
  try {
    dataUrl = await chrome.tabs.captureVisibleTab({ format: "png" });
  } catch (e) {
    sendToTab(tabId, { type: "ocr-error", message: `Screenshot failed: ${errMsg(e)}` });
    return;
  }

  const croppedB64 = await cropToBase64(dataUrl, rect);

  if (settings.ocrEngine === "tesseract") {
    await runTesseractFlow(croppedB64, settings, tabId);
  } else {
    await runServerFlow(croppedB64, settings, tabId);
  }
}

// ── In-browser flow ───────────────────────────────────────────────────────────

/**
 * Reading in this browser happens in the engine iframe the content script keeps. Chrome's translator runs here in
 * the worker where Chrome offers it to extension workers (Chrome 158 does), where no site's Permissions-Policy can turn
 * it off; where it doesn't, the engine iframe translates instead.
 */
async function runTesseractFlow(
  imageB64: string,
  settings: Settings,
  tabId: number,
): Promise<void> {
  const requestId = crypto.randomUUID();

  sendToTab(tabId, {
    type: "start-ocr-local",
    image: imageB64,
    reader: settings.localReader,
    lang: settings.tesseractLang,
    quality: settings.tesseractQuality,
    // The engine translates as it reads only when translating starts by itself, and only when the worker can't
    translate: settings.autoTranslate && translationRoute(settings).by === "browser" && !hasTranslator(),
    requestId,
  } satisfies ToContentMsg);
  // Result comes back via "ocr-local-done" message from content script
}

// ── Handle the in-browser result, translated by whoever the settings say ──────

async function handleLocalDone(msg: OcrLocalDoneMsg, tabId: number): Promise<void> {
  const settings = await loadSettings();
  const { text, elapsed_ms } = msg;
  const route = translationRoute(settings);

  let translation: string | null = null;
  let translationNote: string | null = null;
  if (!jobsAfterScan(settings, { text, byServer: false }).translate) {
    // Nothing read, or translating waits for its button
  } else if (route.by === "browser") {
    if (hasTranslator()) {
      const answer = await translateHere(text);
      if ("translation" in answer) translation = answer.translation;
      else translationNote = answer.reason;
    } else {
      // The engine asked Chrome's translator, if it was asked to as the scan started
      ({ translation, translationNote } = engineTranslation(msg));
    }
  } else if (route.by === "server") {
    ({ translation, translationNote } = await serverTranslation(settings, text, null));
  } else {
    translationNote = route.reason;
  }

  sendToTab(tabId, { type: "ocr-result", text, translation, translationNote, elapsed_ms, serverless: true } satisfies ToContentMsg);
}

// ── Server flow ───────────────────────────────────────────────────────────────

async function runServerFlow(
  imageB64: string,
  settings: Settings,
  tabId: number,
): Promise<void> {
  if (!settings.serverUrl) {
    sendToTab(tabId, { type: "ocr-error", message: "No server URL configured. Open settings." });
    return;
  }

  const start = Date.now();

  // The text first, shown as soon as it is read, and its translation after it: reading takes a fraction of a second,
  // while a language model can take several to translate, and the text is worth having meanwhile
  let read: { text: string; scanId: number | null };
  try {
    const { data, error } = await serverApi(settings.serverUrl, usableApiKey(settings)).ocr.post({
      image: `data:image/jpeg;base64,${imageB64}`,
      translate: false,
    });

    if (error) {
      sendToTab(tabId, { type: "ocr-error", message: errorMessage(error) });
      return;
    }
    // A server from before scans were translated afterwards sends no id; the translation just isn't logged on the scan
    read = { text: data.text, scanId: data.scan_id ?? null };
  } catch (e) {
    sendToTab(tabId, { type: "ocr-error", message: errMsg(e) });
    return;
  }

  // Translating and explaining wait for their buttons, unless the options say to start them now; both at once if so
  const jobs = jobsAfterScan(settings, { text: read.text, byServer: true });
  const pending = jobs.translate ? crypto.randomUUID() : undefined;
  const explaining = jobs.explain ? crypto.randomUUID() : undefined;
  sendToTab(tabId, {
    type: "ocr-result",
    text: read.text,
    translation: null,
    elapsed_ms: Date.now() - start,
    scanId: read.scanId,
    ...(pending ? { translationPending: pending } : {}),
    ...(explaining ? { explainPending: explaining } : {}),
  } satisfies ToContentMsg);

  await Promise.all([
    pending && (async () => {
      const { translation, translationNote } = await serverTranslation(settings, read.text, read.scanId);
      sendToTab(tabId, { type: "translation-result", pending, translation, translationNote, elapsed_ms: Date.now() - start } satisfies ToContentMsg);
    })(),
    explaining && handleExplain(read.text, tabId, explaining),
  ]);
}

/**
 * Translate pressed in the result panel: by whoever would have translated it by itself — the server for a scan it
 * read, otherwise whoever `translateWith` says. The server writes it to the scan's log entry when there is one. Chrome's translator in the engine
 * iframe is the content script's to ask, when this worker has none.
 */
async function handleTranslateRequest({ text, scanId, pending, byServer }: TranslateRequestMsg, tabId: number): Promise<void> {
  const settings = await loadSettings();
  // A scan the server read is the server's to translate, as it is when that starts by itself
  const route = byServer ? { by: "server" as const } : translationRoute(settings);
  let answer: { translation: string | null; translationNote: string | null };
  if (route.by === "server") {
    answer = await serverTranslation(settings, text, scanId);
  } else if (route.by === "browser") {
    if (!hasTranslator()) {
      sendToTab(tabId, { type: "translate-local", pending, text } satisfies ToContentMsg);
      return;
    }
    const here = await translateHere(text);
    answer = "translation" in here ? { translation: here.translation, translationNote: null } : { translation: null, translationNote: here.reason };
  } else {
    answer = { translation: null, translationNote: route.reason };
  }
  sendToTab(tabId, { type: "translation-result", pending, ...answer } satisfies ToContentMsg);
}

/**
 * The server's translation of a text, or why there is none. `scanId` is the scan it was read by, whose entry in the
 * account's activity log the server writes the translation to as well.
 */
async function serverTranslation(settings: Settings, text: string, scanId: number | null): Promise<{ translation: string | null; translationNote: string | null }> {
  const { data, error } = await serverApi(settings.serverUrl, usableApiKey(settings))
    .translate.post({ text, ...(scanId !== null ? { scan_id: scanId } : {}) })
    .catch((e: unknown) => ({ data: null, error: e }));
  if (!error) return { translation: data?.translation ?? null, translationNote: null };
  console.warn("Translation failed:", error);
  const why = typeof error === "object" && error !== null && "status" in error && "value" in error
    ? errorMessage(error as { status: unknown; value: unknown })
    : errMsg(error);
  return { translation: null, translationNote: `your server didn't translate it (${why})` };
}

// ── Explain flow (server-only) ────────────────────────────────────────────────

/**
 * Explains `text` through the server: in the result panel's own place, or under the translation for the scan whose
 * Explain started by itself, `inline` being its token.
 */
async function handleExplain(text: string, tabId: number, inline: string | null): Promise<void> {
  const settings = await loadSettings();
  const flag = inline ? { inline } : {};
  if (!settings.serverUrl) {
    sendToTab(tabId, { type: "explain-error", message: "Explain requires a configured server.", ...flag });
    return;
  }

  try {
    const { data, error } = await serverApi(settings.serverUrl, usableApiKey(settings)).analyze.post({ text, sanitize: true, mode: settings.dictMode });

    if (error) {
      sendToTab(tabId, { type: "explain-error", message: errorMessage(error), ...flag });
      return;
    }

    sendToTab(tabId, {
      type: "explain-result",
      tokens: data.tokens,
      definitions: data.definitions,
      mode: settings.dictMode,
      glossary: data.glossary ?? [],
      ...flag,
    } satisfies ToContentMsg);
  } catch (e) {
    sendToTab(tabId, { type: "explain-error", message: errMsg(e), ...flag });
  }
}

// ── Image updated broadcast ────────────────────────────────────────────────────

/**
 * Broadcast an image-updated notification to all tabs that have the content
 * script loaded. Called when the Studio page emits a manga-reader:image-updated
 * postMessage after burning text in Stage 3.
 */
async function handleImageUpdated(relay: ImageUpdatedRelayMsg): Promise<void> {
  const msg: ImageUpdatedMsg = {
    type: "image-updated",
    jobId: relay.jobId,
    resultUrl: relay.resultUrl,
  };
  const tabs = await chrome.tabs.query({});
  await Promise.allSettled(
    tabs
      .filter((t) => t.id !== undefined)
      .map((t) => chrome.tabs.sendMessage(t.id!, msg).catch(() => { /* tab may not have content script */ }))
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const FETCH_IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const FETCH_IMAGE_TIMEOUT_MS = 15_000;

async function fetchImageAsBase64(url: string): Promise<{ base64: string } | { error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.startsWith("image/")) return { error: `Unexpected content type: ${ct}` };
    const blob = await res.blob();
    if (blob.size > FETCH_IMAGE_MAX_BYTES) return { error: "Image too large (>10 MB)" };
    const ab = await blob.arrayBuffer();
    const bytes = new Uint8Array(ab);
    let binary = "";
    const chunk = 8192;
    for (let i = 0; i < bytes.byteLength; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return { base64: btoa(binary) };
  } catch (e) {
    clearTimeout(timer);
    return { error: String(e) };
  }
}

function sendToTab(tabId: number, msg: ToContentMsg): void {
  chrome.tabs.sendMessage(tabId, msg).catch(console.error);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}



async function cropToBase64(dataUrl: string, rect: SelectionRect): Promise<string> {
  const comma = dataUrl.indexOf(",");
  const binaryStr = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);

  const blob = new Blob([bytes], { type: "image/png" });
  const bitmap = await createImageBitmap(blob);

  const sx = Math.round(rect.x * rect.dpr);
  const sy = Math.round(rect.y * rect.dpr);
  const sw = Math.max(1, Math.round(rect.w * rect.dpr));
  const sh = Math.max(1, Math.round(rect.h * rect.dpr));

  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not acquire 2D context");
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  bitmap.close();

  const outBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  const buf = await outBlob.arrayBuffer();
  const outBytes = new Uint8Array(buf);

  let binary = "";
  const chunk = 8192;
  for (let i = 0; i < outBytes.byteLength; i += chunk) {
    binary += String.fromCharCode(...outBytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
