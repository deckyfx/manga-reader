import type {
  ToContentMsg,
  FromContentMsg,
  SelectionCompleteMsg,
  OcrLocalDoneMsg,
  ExplainRequestMsg,
  TokenInfo,
  JishoEntry,
  GlossaryEntry,
  OcrResultMsg,
  TranslationResultMsg,
  TranslateRequestMsg,
  ImageUpdatedRelayMsg,
  ToEngineMsg,
  FromEngineMsg,
  FetchImageMsg,
  StartOcrLocalMsg,
} from "./types";
import { extractChapterHere, extractSeriesHere, resolvePageHere } from "./chapter-extract";
import type { PageJobEvent, PageLiveEvent } from "./api";
import type { StreamHandle } from "./sse";
import { openServerStream, resultImage, translatePage } from "./server-relay-client";

// ── Guard ─────────────────────────────────────────────────────────────────────

type SocrWindow = Window & { __socrLoaded?: boolean };
const _w = window as SocrWindow;
if (!_w.__socrLoaded) {
  _w.__socrLoaded = true;
  init();
}

// ── State ─────────────────────────────────────────────────────────────────────

let selectionRect: { x: number; y: number; w: number; h: number } | null = null;
let resultPanelEl: HTMLElement | null = null;
let overlayEl: HTMLElement | null = null;
let keydownListener: ((e: KeyboardEvent) => void) | null = null;

type ExplainItem = { token: TokenInfo; def: JishoEntry };
let explainItems: ExplainItem[] = [];
let explainPage = 0;
let explainMode: "local" | "jisho" = "jisho";
let lastOcrResult: OcrResultMsg | null = null;
/** Whether an Explain request is out: the result panel, drawn again meanwhile, keeps its button waiting. */
let explainPending = false;
/** The server glossary's entries for the text being explained, shown before the dictionary's words. */
let explainGlossary: GlossaryEntry[] = [];
const EXPLAIN_PAGE_SIZE = 3;
/** The Explain that started by itself after the scan, shown under the translation: its words, or why there are none. */
let inlineExplain: { items: ExplainItem[]; glossary: GlossaryEntry[]; mode: "local" | "jisho" } | null = null;
let inlineExplainError: string | null = null;
/** How many words the result panel lists itself; the rest are in the full Explain view, a click away. */
const INLINE_WORDS = 6;

// Engine iframe state
let engineFrame: HTMLIFrameElement | null = null;
let engineReady = false;
let pendingEngineRequest: (() => void) | null = null;
let activeRequestId: string | null = null;
/** Whether the scan in progress asked the engine to translate as well. */
let activeTranslate = false;
let ocrStartTime = 0;

// ── Init ──────────────────────────────────────────────────────────────────────

function init(): void {
  chrome.runtime.onMessage.addListener((msg: ToContentMsg) => {
    if      (msg.type === "start-selection")  startSelection();
    else if (msg.type === "start-image-mode") startImageMode();
    else if (msg.type === "start-ocr-local")  startLocalOcr(msg);
    else if (msg.type === "ocr-result")       showScan(msg);
    else if (msg.type === "translation-result") showTranslation(msg);
    else if (msg.type === "ocr-error")        showError(msg.message);
    else if (msg.type === "explain-result" && msg.inline) showInlineExplain(msg.inline, msg.tokens, msg.definitions, msg.mode, msg.glossary ?? []);
    else if (msg.type === "explain-result")   showExplain(msg.tokens, msg.definitions, msg.mode, msg.glossary ?? []);
    else if (msg.type === "explain-error" && msg.inline) showInlineExplainError(msg.inline, msg.message);
    else if (msg.type === "explain-error")    showExplainError(msg.message);
    else if (msg.type === "image-updated") showRevision(msg.jobId, msg.resultUrl);
  });

  // Its own listener, because this one answers: reading the page is asynchronous (a reader may have to be scrolled
  // through first), and `true` is what keeps the message channel open until the result is ready.
  chrome.runtime.onMessage.addListener((msg: ToContentMsg, _sender, sendResponse) => {
    if (msg.type === "extract-series") {
      sendResponse(extractSeriesHere());
      return undefined;
    }
    // The import in the worker, asking for one listed page's image — answered from here, where the cookies are
    if (msg.type === "resolve-page") {
      void resolvePageHere(msg.provider, msg.page).then(sendResponse);
      return true;
    }
    if (msg.type !== "extract-chapter") return undefined;
    void extractChapterHere(msg.rescan === true).then(sendResponse);
    return true;
  });

  // Studio page → extension bridge: relay image-updated events from the same origin
  window.addEventListener("message", (e: MessageEvent<{ type?: string; jobId?: string; resultUrl?: string }>) => {
    if (e.data?.type === "manga-reader:image-updated" && e.origin === window.location.origin) {
      const relay: ImageUpdatedRelayMsg = {
        type: "image-updated-relay",
        jobId: e.data.jobId ?? "",
        resultUrl: e.data.resultUrl ?? "",
      };
      chrome.runtime.sendMessage(relay as unknown as FromContentMsg).catch(console.error);
    }
  });

  // Engine iframe messages (postMessage from engine.html)
  window.addEventListener("message", (e: MessageEvent<FromEngineMsg>) => {
    if (!e.data?.type) return;
    // Only accept messages from our engine iframe
    if (engineFrame && e.source !== engineFrame.contentWindow) return;

    const msg = e.data;
    if (msg.type === "engine-ready") {
      engineReady = true;
      pendingEngineRequest?.();
      pendingEngineRequest = null;
    } else if (msg.type === "ocr-progress" && msg.requestId === activeRequestId) {
      updateProgress(msg.status, msg.progress);
    } else if (msg.type === "ocr-result" && msg.requestId === activeRequestId) {
      const elapsed = Date.now() - ocrStartTime;
      activeRequestId = null;
      const doneMsg: OcrLocalDoneMsg = {
        type: "ocr-local-done",
        requestId: msg.requestId,
        text: msg.text,
        translation: msg.translation,
        translationNote: msg.translationNote,
        translateAsked: activeTranslate,
        elapsed_ms: elapsed,
      };
      chrome.runtime.sendMessage(doneMsg as unknown as FromContentMsg).catch(console.error);
      // Panel stays in loading state until background sends back ocr-result (with optional translation)
      updateProgress("Translating…", 1);
    } else if (msg.type === "ocr-error" && msg.requestId === activeRequestId) {
      activeRequestId = null;
      showError(msg.message);
    }
  });
}

// ── Local OCR flow ────────────────────────────────────────────────────────────

function startLocalOcr(start: StartOcrLocalMsg): void {
  const { requestId, image, reader, lang, quality, translate } = start;
  activeRequestId = requestId;
  activeTranslate = translate;
  ocrStartTime = Date.now();

  const send = (): void => {
    const req: ToEngineMsg = { type: "ocr-request", requestId, image, reader, lang, quality, translate };
    engineFrame!.contentWindow!.postMessage(req, "*");
  };

  if (engineFrame && engineReady) {
    send();
  } else {
    ensureEngineFrame();
    pendingEngineRequest = send;
  }
}

function ensureEngineFrame(): void {
  if (engineFrame) return;
  engineReady = false;

  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("engine.html");
  // Chrome's translator is off in a cross-origin frame unless the page lets it in; the engine translates there
  frame.allow = "translator";
  frame.style.cssText = "display:none!important;position:fixed!important;width:0!important;height:0!important;border:none!important;";
  frame.setAttribute("aria-hidden", "true");
  document.documentElement.appendChild(frame);
  engineFrame = frame;
}

// ── Selection UI ──────────────────────────────────────────────────────────────

function startSelection(): void {
  cleanup();

  const overlay = document.createElement("div");
  overlay.id = "socr-overlay";

  const backdrop = document.createElement("div");
  backdrop.id = "socr-backdrop";

  const hint = document.createElement("div");
  hint.id = "socr-hint";
  hint.textContent = "Click and drag to select a region — Esc to cancel";

  const selBox = document.createElement("div");
  selBox.id = "socr-selection";

  overlay.appendChild(hint);
  overlay.appendChild(selBox);
  document.body.appendChild(backdrop);
  document.body.appendChild(overlay);
  overlayEl = overlay;

  let startX = 0;
  let startY = 0;
  let dragging = false;

  function updateSelBox(x: number, y: number, w: number, h: number): void {
    selBox.style.cssText = `
      display: block !important;
      left: ${x}px !important;
      top: ${y}px !important;
      width: ${w}px !important;
      height: ${h}px !important;
    `;
  }

  function onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    hint.style.display = "none";
    backdrop.style.display = "none";
    updateSelBox(startX, startY, 0, 0);
  }

  function onMouseMove(e: MouseEvent): void {
    if (!dragging) return;
    e.preventDefault();
    const x = Math.min(e.clientX, startX);
    const y = Math.min(e.clientY, startY);
    const w = Math.abs(e.clientX - startX);
    const h = Math.abs(e.clientY - startY);
    updateSelBox(x, y, w, h);
  }

  function onMouseUp(e: MouseEvent): void {
    if (!dragging) return;
    dragging = false;

    const x = Math.min(e.clientX, startX);
    const y = Math.min(e.clientY, startY);
    const w = Math.abs(e.clientX - startX);
    const h = Math.abs(e.clientY - startY);

    removeOverlay();
    if (w < 8 || h < 8) return;

    selectionRect = { x, y, w, h };
    showLoading(x, y, w, h);

    const msg: SelectionCompleteMsg = {
      type: "selection-complete",
      rect: { x, y, w, h, dpr: window.devicePixelRatio },
    };
    chrome.runtime.sendMessage(msg as unknown as FromContentMsg).catch(console.error);
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") cleanup();
  };

  keydownListener = onKeyDown;
  document.addEventListener("keydown", onKeyDown);
  overlay.addEventListener("mousedown", onMouseDown);
  overlay.addEventListener("mousemove", onMouseMove);
  overlay.addEventListener("mouseup", onMouseUp);
}

function removeOverlay(): void {
  if (keydownListener) {
    document.removeEventListener("keydown", keydownListener);
    keydownListener = null;
  }
  if (overlayEl) { overlayEl.remove(); overlayEl = null; }
  document.getElementById("socr-backdrop")?.remove();
}

// ── Panel factory ─────────────────────────────────────────────────────────────

function createPanel(selX: number, selY: number, selW: number, selH: number): HTMLElement {
  const panel = document.createElement("div");
  panel.className = "socr-result-panel";
  repositionPanel(panel, selX, selY, selW, selH);

  const inner = document.createElement("div");
  inner.className = "socr-panel-inner";
  panel.appendChild(inner);

  const resizeHandle = document.createElement("div");
  resizeHandle.className = "socr-resize-handle";
  resizeHandle.setAttribute("aria-hidden", "true");
  panel.appendChild(resizeHandle);

  makeDraggable(panel, inner);
  makeResizable(panel, resizeHandle);
  return panel;
}

function setInnerContent(panel: HTMLElement, html: string): void {
  const inner = panel.querySelector<HTMLElement>(".socr-panel-inner");
  if (inner) inner.innerHTML = html;
}

// ── Loading panel ─────────────────────────────────────────────────────────────

function showLoading(x: number, y: number, w: number, h: number): void {
  removeResultPanel();
  const panel = createPanel(x, y, w, h);
  setInnerContent(panel, loadingHtml("Recognizing…", 0));
  document.body.appendChild(panel);
  resultPanelEl = panel;
}

function updateProgress(status: string, progress: number): void {
  if (!resultPanelEl) return;
  setInnerContent(resultPanelEl, loadingHtml(status, progress));
}

function loadingHtml(label: string, progress: number): string {
  const pct = Math.round(Math.min(1, progress) * 100);
  const showBar = pct > 0 && pct < 100;
  return `
    <div class="socr-loading">
      <span class="socr-spinner"></span>
      <span class="socr-loading-label">${escHtml(label)}</span>
      ${showBar ? `
        <div class="socr-progress-track">
          <div class="socr-progress-bar" style="width:${pct}%"></div>
        </div>
      ` : ""}
    </div>
  `;
}

// ── Result panel ──────────────────────────────────────────────────────────────

/** A scan's text, as it was read: what is pending for it starts from what the scan says. */
function showScan(msg: OcrResultMsg): void {
  explainPending = !!msg.explainPending;
  inlineExplain = null;
  inlineExplainError = null;
  showResult(msg);
}

/** The result panel drawn again where it is now: somebody may have moved or resized it since it was first shown. */
function redrawResult(): void {
  if (!resultPanelEl || !lastOcrResult) return;
  const geometry = ["top", "left", "width", "height"].map((name) => [name, resultPanelEl!.style.getPropertyValue(name)] as const);
  showResult(lastOcrResult);
  for (const [name, value] of geometry) if (value) resultPanelEl?.style.setProperty(name, value, "important");
}

/** Whether the result panel shows the scan (rather than the Explain view). */
const showingResult = (): boolean => !!resultPanelEl?.querySelector(".socr-rescan");

function showResult(msg: OcrResultMsg): void {
  if (!resultPanelEl || !selectionRect) return;
  lastOcrResult = msg;
  const { x, y, w, h } = selectionRect;
  const hasText = msg.text.trim().length > 0;
  // Translate is offered for a scan the server read, until there is a translation or one on its way; a failed one may be
  // tried again. A scan read in this browser has translated by itself already
  const offerTranslate = hasText && !msg.serverless && !msg.translation && !msg.translationPending;

  setInnerContent(resultPanelEl, `
    <button class="socr-close" aria-label="Close">×</button>
    <div class="socr-text-label">OCR Text</div>
    <div class="socr-text">${escHtml(msg.text || "(no text recognized)")}</div>
    <div class="socr-actions">
      <button class="socr-copy" data-text="${escAttr(msg.text)}">Copy</button>
      ${offerTranslate ? `<button class="socr-translate">Translate</button>` : ""}
      ${hasText && !inlineExplain ? (msg.serverless
        ? `<button class="socr-explain" disabled title="Explain looks words up through your server: choose Remote server in the options">Explain</button>`
        : explainPending
          ? `<button class="socr-explain" data-text="${escAttr(msg.text)}" disabled>Loading…</button>`
          : `<button class="socr-explain" data-text="${escAttr(msg.text)}">Explain</button>`) : ""}
      <button class="socr-rescan">Re-scan</button>
    </div>
    ${msg.translation ? `
      <div class="socr-text-label">Translation${msg.translationCached ? ` <span class="socr-cached" title="Your server translated this text the same way before, and answered from what it kept">cached</span>` : ""}</div>
      <div class="socr-text">${escHtml(msg.translation)}</div>
      <div class="socr-actions">
        <button class="socr-copy" data-text="${escAttr(msg.translation)}">Copy Translation</button>
        ${msg.serverless ? "" : `<button class="socr-translate-again" title="Have your server translate it again, rather than answer from what it kept">Translate again</button>`}
      </div>
    ` : msg.translationPending && hasText ? `
      <div class="socr-text-label">Translation</div>
      <div class="socr-note socr-translation-pending">Translating…</div>
    ` : msg.translationNote && hasText ? `
      <div class="socr-text-label">Translation</div>
      <div class="socr-note">Not translated: ${escHtml(msg.translationNote)}.</div>
    ` : ""}
    ${hasText ? inlineExplainHtml(msg) : ""}
    <div class="socr-elapsed">${msg.elapsed_ms} ms</div>
  `);

  repositionPanel(resultPanelEl, x, y, w, h);
  wirePanelButtons(resultPanelEl);
}

/** The words an Explain that started by itself found, under the translation; nothing when none was started. */
function inlineExplainHtml(msg: OcrResultMsg): string {
  if (!msg.explainPending) return "";
  if (inlineExplainError) return `<div class="socr-text-label">Words</div><div class="socr-note">Not explained: ${escHtml(inlineExplainError)}</div>`;
  if (!inlineExplain) return `<div class="socr-text-label">Words</div><div class="socr-note">Explaining…</div>`;
  const { items, glossary, mode } = inlineExplain;
  if (items.length === 0 && glossary.length === 0) return `<div class="socr-text-label">Words</div><div class="socr-note">No dictionary entries found.</div>`;
  const shown = items.slice(0, INLINE_WORDS);
  const more = items.length - shown.length;
  return `
    <div class="socr-text-label">Words</div>
    <div class="socr-token-list">${glossary.map(glossaryCardHtml).join("")}${shown.map((item) => wordCardHtml(item, mode)).join("")}</div>
    ${more > 0 ? `<button class="socr-more-words">${more} more word${more === 1 ? "" : "s"}…</button>` : ""}
  `;
}

/**
 * The translation of the text already shown, which came after it. Only for the scan it belongs to: one started since
 * has a token of its own. Shown at once when the text is on screen; when Explain is, it is there for "← Back".
 */
function showTranslation(msg: TranslationResultMsg): void {
  if (!lastOcrResult || lastOcrResult.translationPending !== msg.pending) return;
  const { translationPending: _done, ...shown } = lastOcrResult;
  // A Translate again that failed is asked again as one: the plain Translate the panel offers then would be answered
  // from the cache with the translation it meant to replace
  const retryFresh = shown.retryFresh === true && !msg.translation;
  lastOcrResult = { ...shown, translation: msg.translation, translationNote: msg.translationNote, translationCached: msg.cached === true, retryFresh, elapsed_ms: msg.elapsed_ms ?? shown.elapsed_ms };
  if (showingResult()) redrawResult();
}

/** The words of an Explain that started by itself, shown in the result panel when it is the one on screen. */
function showInlineExplain(token: string, tokens: TokenInfo[], definitions: (JishoEntry | null)[], mode: "local" | "jisho", glossary: GlossaryEntry[]): void {
  // Only for the scan it was started for: one scanned since has a token of its own, or none
  if (lastOcrResult?.explainPending !== token || inlineExplain) return;
  explainPending = false;
  inlineExplain = { items: explainItemsOf(tokens, definitions), glossary, mode };
  if (showingResult()) redrawResult();
}

function showInlineExplainError(token: string, message: string): void {
  if (lastOcrResult?.explainPending !== token || inlineExplain) return;
  explainPending = false;
  inlineExplainError = message;
  if (showingResult()) redrawResult();
}

/** Replace all <img> tags on the page whose src matches the server result URL for this job. */
/**
 * Shows a revision, trying again a few times if it won't load. The live stream doesn't replay an event while it
 * stays open, so a publish whose download hit a passing network hiccup would otherwise sit unseen until the next
 * one. Retrying the same revision is safe: once a newer one has been asked for, `replacePageImages` skips the old.
 */
const REVISION_RETRIES = 3;

function showRevision(jobId: string, resultUrl: string, attempt = 0): void {
  replacePageImages(jobId, resultUrl).catch((err: unknown) => {
    if (attempt >= REVISION_RETRIES) {
      // The old revision stays on screen rather than a broken image
      console.warn("[manga-reader] republish not shown:", err);
      return;
    }
    setTimeout(() => showRevision(jobId, resultUrl, attempt + 1), 2000 * 2 ** attempt);
  });
}

/** Object URLs handed to images, so the previous revision's is released when a newer one arrives. */
const shownResults = new WeakMap<HTMLImageElement, string>();
/** The same images, as a set that can be walked: to release the URLs of images that have left the page. */
const imagesWithResults = new Set<HTMLImageElement>();
/**
 * The newest revision shown, per job, of those the worker accepted. Publishes can arrive faster than their images
 * download, so an older fetch finishing last must not put the older picture back over the newer one; and a revision is
 * only counted once its address is accepted, so a refused one can't make the real ones look old.
 */
const latestRevisionAccepted = new Map<string, number>();

/** Releases the object URLs of images no longer in the document. A moved image is still connected, and keeps its. */
function releaseDetachedResults(): void {
  for (const img of imagesWithResults) {
    if (img.isConnected) continue;
    const url = shownResults.get(img);
    if (url) URL.revokeObjectURL(url);
    shownResults.delete(img);
    imagesWithResults.delete(img);
  }
}

/**
 * Shows a newly published revision in every image on the page that came from this job.
 *
 * The result route needs an API key, and an `<img src>` has no way to send one — pointing the image at the URL got a
 * 401 and the browser's broken-image icon. So the extension's worker fetches the bytes with the key, and they are
 * handed to the image here as an object URL.
 */
async function replacePageImages(jobId: string, resultUrl: string): Promise<void> {
  if (!resultUrl) return;
  releaseDetachedResults();
  const targets = Array.from(document.querySelectorAll<HTMLImageElement>("img")).filter((img) => img.dataset.socrJobId === jobId);
  if (targets.length === 0) return;

  // The worker checks the address itself before the key goes anywhere (it can come from a message the page relayed,
  // and the page is any website); here it is only read for its revision.
  let revision: number;
  try {
    revision = revisionOf(resultUrl);
  } catch {
    console.warn("[manga-reader] ignored a revision with an unreadable address");
    return;
  }
  // Only revisions the worker accepted count here: one it refuses (a page can post itself any number on any address)
  // never moves the newest on, so it can't make the real ones after it look old
  if (revision < (latestRevisionAccepted.get(jobId) ?? 0)) return;

  const answer = await resultImage(jobId, resultUrl);
  if (!answer.ok) {
    // Not an error to retry when the address is refused: it will never become the configured server's
    if (!answer.retry) {
      console.warn(`[manga-reader] ignored a revision: ${answer.error}`);
      return;
    }
    throw new Error(answer.error);
  }
  const image = blobOf(answer.dataUrl);

  // A newer revision arrived while this one downloaded: it keeps the images, and this older one is dropped
  if (revision < (latestRevisionAccepted.get(jobId) ?? 0)) return;
  latestRevisionAccepted.set(jobId, revision);

  for (const img of targets) {
    if (!img.isConnected) continue;
    const previous = shownResults.get(img);
    const url = URL.createObjectURL(image);
    img.srcset = "";
    img.src = url;
    shownResults.set(img, url);
    imagesWithResults.add(img);
    // Marked only once it is actually on screen, so a revision that failed to load is tried again next time
    if (revision > 0) img.dataset.socrRevision = String(revision);
    if (previous) URL.revokeObjectURL(previous);
  }
}

function showError(message: string): void {
  const rect = selectionRect;
  removeResultPanel();

  let panel: HTMLElement;
  if (rect) {
    panel = createPanel(rect.x, rect.y, rect.w, rect.h);
  } else {
    panel = document.createElement("div");
    panel.className = "socr-result-panel";
    panel.style.cssText = "position:fixed!important;top:20px!important;right:20px!important;";
    const inner = document.createElement("div");
    inner.className = "socr-panel-inner";
    panel.appendChild(inner);
    const rh = document.createElement("div");
    rh.className = "socr-resize-handle";
    rh.setAttribute("aria-hidden", "true");
    panel.appendChild(rh);
    makeDraggable(panel, inner);
    makeResizable(panel, rh);
  }

  setInnerContent(panel, `
    <button class="socr-close" aria-label="Close">×</button>
    <div class="socr-error">${escHtml(message)}</div>
  `);

  document.body.appendChild(panel);
  resultPanelEl = panel;
  wirePanelButtons(panel);
}

// ── Explain panel ─────────────────────────────────────────────────────────────

function showExplain(tokens: TokenInfo[], definitions: (JishoEntry | null)[], mode: "local" | "jisho", glossary: GlossaryEntry[]): void {
  explainPending = false;
  if (!resultPanelEl) return;
  explainMode = mode;
  explainGlossary = glossary;

  explainItems = explainItemsOf(tokens, definitions);
  explainPage = 0;
  renderExplainPage();
}

/** The words the dictionary has an entry for, each once, in the order the text has them. */
function explainItemsOf(tokens: TokenInfo[], definitions: (JishoEntry | null)[]): ExplainItem[] {
  const seen = new Set<string>();
  return tokens
    .map((token, i) => ({ token, def: definitions[i] ?? null }))
    .filter((x): x is ExplainItem => {
      if (x.def === null) return false;
      const key = x.token.dictionary_form;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function renderExplainPage(): void {
  if (!resultPanelEl) return;
  const total = explainItems.length;
  const totalPages = Math.ceil(total / EXPLAIN_PAGE_SIZE);

  if (total === 0 && explainGlossary.length === 0) {
    setInnerContent(resultPanelEl, `
      <button class="socr-close" aria-label="Close">×</button>
      <div class="socr-text-label">
        ${lastOcrResult ? `<button class="socr-back">← Back</button>` : ""}
        Explain
      </div>
      <div class="socr-text">No dictionary entries found.</div>
    `);
    wirePanelButtons(resultPanelEl);
    return;
  }

  const start = explainPage * EXPLAIN_PAGE_SIZE;
  const pageItems = explainItems.slice(start, start + EXPLAIN_PAGE_SIZE);

  const cardsHtml = pageItems.map((item) => wordCardHtml(item, explainMode)).join("");
  // What the server has decided its words are, before what the dictionary says they might be: on the first page only
  const glossaryHtml = explainPage === 0 ? explainGlossary.map(glossaryCardHtml).join("") : "";

  const pagerHtml = totalPages > 1 ? `
    <div class="socr-pager">
      <button class="socr-pager-btn" data-dir="-1"${explainPage === 0 ? " disabled" : ""}>←</button>
      <span class="socr-pager-info">${explainPage + 1} / ${totalPages}</span>
      <button class="socr-pager-btn" data-dir="1"${explainPage >= totalPages - 1 ? " disabled" : ""}>→</button>
    </div>
  ` : "";

  setInnerContent(resultPanelEl, `
    <button class="socr-close" aria-label="Close">×</button>
    <div class="socr-text-label">
      ${lastOcrResult ? `<button class="socr-back">← Back</button>` : ""}
      Explain — ${total} word${total === 1 ? "" : "s"}
    </div>
    <div class="socr-token-list">${glossaryHtml}${cardsHtml}</div>
    ${pagerHtml}
  `);
  wirePanelButtons(resultPanelEl);
}

/** One word with what the dictionary says it is: its reading, level and first two senses. */
function wordCardHtml({ token, def }: ExplainItem, mode: "local" | "jisho"): string {
  const jlptText = mode === "jisho" && def.jlpt ? def.jlpt.replace("jlpt-", "").toUpperCase() : "";
  const jlptBadge = jlptText ? `<span class="socr-token-jlpt">${escHtml(jlptText)}</span>` : "";
  const commonBadge = mode === "jisho" && def.is_common ? `<span class="socr-token-common">common</span>` : "";
  const reading = def.romaji ? `<span class="socr-token-reading">${escHtml(def.romaji)}</span>` : "";
  const meaningsHtml = def.meanings.slice(0, 2)
    .map(m => `<div class="socr-token-meaning">${escHtml(formatMeaning(m, mode))}</div>`)
    .join("");

  return `<div class="socr-token-card">
    <div class="socr-token-header">
      <span class="socr-token-word">${escHtml(def.word || token.surface)}</span>
      ${reading}${jlptBadge}${commonBadge}
    </div>
    <div class="socr-token-meanings">${meaningsHtml || '<div class="socr-token-meaning socr-muted">—</div>'}</div>
  </div>`;
}

/** One of the server glossary's entries: what the server has decided a word is. */
function glossaryCardHtml(entry: GlossaryEntry): string {
  return `<div class="socr-token-card socr-glossary-card">
    <div class="socr-token-header">
      <span class="socr-token-word">${escHtml(entry.ja)}</span>
      <span class="socr-token-common">glossary</span>
    </div>
    <div class="socr-token-meanings">
      <div class="socr-token-meaning">${escHtml(entry.en)}</div>
      ${entry.note ? `<div class="socr-token-meaning socr-muted">${escHtml(entry.note)}</div>` : ""}
    </div>
  </div>`;
}

function showExplainError(message: string): void {
  explainPending = false;
  if (!resultPanelEl) return;
  const btn = resultPanelEl.querySelector<HTMLButtonElement>(".socr-explain");
  if (btn) {
    btn.textContent = "Explain";
    btn.disabled = false;
    const errDiv = document.createElement("div");
    errDiv.className = "socr-explain-error socr-error";
    errDiv.style.cssText = "display:block!important;margin-top:4px!important;";
    errDiv.textContent = message;
    btn.insertAdjacentElement("afterend", errDiv);
    setTimeout(() => errDiv.remove(), 5000);
  }
}

// ── Panel helpers ─────────────────────────────────────────────────────────────

function repositionPanel(panel: HTMLElement, selX: number, selY: number, selW: number, selH: number): void {
  const pw = 360, ph = 260, margin = 10;
  let top = selY + selH + margin;
  if (top + ph > window.innerHeight - margin) top = selY - ph - margin;
  if (top < margin) top = margin;
  let left = selX + selW / 2 - pw / 2;
  if (left + pw > window.innerWidth - margin) left = window.innerWidth - pw - margin;
  if (left < margin) left = margin;

  panel.style.setProperty("position", "fixed", "important");
  panel.style.setProperty("top", `${top}px`, "important");
  panel.style.setProperty("left", `${left}px`, "important");
  panel.style.setProperty("width", `${pw}px`, "important");
  panel.style.setProperty("z-index", "2147483647", "important");
}

/**
 * Asks the server to translate the scan on screen: Translate, or Translate again (`fresh`), which isn't answered from
 * the server's cache and replaces the translation shown.
 */
function requestTranslation(fresh: boolean): void {
  if (!lastOcrResult || lastOcrResult.translationPending) return;
  // Shown as on its way at once, so the button can't be pressed twice; the answer carries the same token
  const pending = crypto.randomUUID();
  lastOcrResult = { ...lastOcrResult, translation: null, translationCached: false, translationPending: pending, translationNote: null, retryFresh: fresh };
  redrawResult();
  const msg: TranslateRequestMsg = {
    type: "translate-request", text: lastOcrResult.text, scanId: lastOcrResult.scanId ?? null, scanServer: lastOcrResult.scanServer ?? null, pending,
    ...(fresh ? { fresh: true } : {}),
  };
  chrome.runtime.sendMessage(msg as unknown as FromContentMsg).catch(console.error);
}

function wirePanelButtons(panel: HTMLElement): void {
  panel.querySelector(".socr-close")?.addEventListener("click", () => cleanup());

  panel.querySelector(".socr-rescan")?.addEventListener("click", () => {
    cleanup();
    startSelection();
  });

  panel.querySelector<HTMLButtonElement>(".socr-back")?.addEventListener("click", () => redrawResult());

  panel.querySelector<HTMLButtonElement>(".socr-translate")?.addEventListener("click", () => requestTranslation(lastOcrResult?.retryFresh === true));
  panel.querySelector<HTMLButtonElement>(".socr-translate-again")?.addEventListener("click", () => requestTranslation(true));

  // The words the panel lists itself are only the first: the rest in the Explain view, already looked up
  panel.querySelector<HTMLButtonElement>(".socr-more-words")?.addEventListener("click", () => {
    if (!inlineExplain) return;
    explainItems = inlineExplain.items;
    explainGlossary = inlineExplain.glossary;
    explainMode = inlineExplain.mode;
    explainPage = 0;
    renderExplainPage();
  });

  panel.querySelectorAll<HTMLButtonElement>(".socr-copy").forEach((btn) => {
    btn.addEventListener("click", () => {
      const text = btn.dataset["text"] ?? "";
      navigator.clipboard.writeText(text).then(() => {
        const orig = btn.textContent;
        btn.textContent = "Copied!";
        setTimeout(() => { btn.textContent = orig; }, 1500);
      }).catch(console.error);
    });
  });

  const explainBtn = panel.querySelector<HTMLButtonElement>(".socr-explain");
  if (explainBtn) {
    explainBtn.addEventListener("click", () => {
      const text = explainBtn.dataset["text"] ?? "";
      if (!text.trim()) return;
      explainBtn.textContent = "Loading…";
      explainBtn.disabled = true;
      explainPending = true;
      const msg: ExplainRequestMsg = { type: "explain-request", text };
      chrome.runtime.sendMessage(msg as unknown as FromContentMsg).catch(console.error);
    });
  }

  panel.querySelectorAll<HTMLButtonElement>(".socr-pager-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const dir = parseInt(btn.dataset["dir"] ?? "0", 10);
      const totalPages = Math.ceil(explainItems.length / EXPLAIN_PAGE_SIZE);
      explainPage = Math.max(0, Math.min(totalPages - 1, explainPage + dir));
      renderExplainPage();
    });
  });
}

function removeResultPanel(): void {
  if (resultPanelEl) { resultPanelEl.remove(); resultPanelEl = null; }
}

function cleanup(): void {
  removeOverlay();
  removeResultPanel();
  exitImageMode();
  selectionRect = null;
  explainItems = [];
  explainGlossary = [];
  explainPending = false;
  inlineExplain = null;
  inlineExplainError = null;
  explainPage = 0;
  lastOcrResult = null;
  activeRequestId = null;
}

// ── Image picker mode ─────────────────────────────────────────────────────────

let imagePickerActive = false;
let hoveredImg: HTMLImageElement | null = null;
let imagePickerHint: HTMLElement | null = null;
let imageTranslateOverlay: HTMLElement | null = null;
let imageTranslateLogList: HTMLElement | null = null;
let imageTranslateTitle: HTMLElement | null = null;
let activeStream: StreamHandle | null = null;

function startImageMode(): void {
  cleanup();
  imagePickerActive = true;

  const hint = document.createElement("div");
  hint.id = "socr-hint";
  hint.textContent = "Click an image to translate it — Esc to cancel";
  document.body.appendChild(hint);
  imagePickerHint = hint;

  document.addEventListener("mouseover", onImageHover, true);
  document.addEventListener("mouseout", onImageOut, true);
  document.addEventListener("click", onImageClick, true);
  document.addEventListener("keydown", onImagePickerKeydown);
}

function exitImageMode(): void {
  // Always close the stream — it may be opened after imagePickerActive was cleared
  activeStream?.close();
  activeStream = null;

  if (!imagePickerActive) return;
  imagePickerActive = false;
  document.removeEventListener("mouseover", onImageHover, true);
  document.removeEventListener("mouseout", onImageOut, true);
  document.removeEventListener("click", onImageClick, true);
  document.removeEventListener("keydown", onImagePickerKeydown);
  if (hoveredImg) {
    hoveredImg.style.outline = "";
    hoveredImg.style.cursor = "";
    hoveredImg = null;
  }
  imagePickerHint?.remove();
  imagePickerHint = null;
}

function onImageHover(e: MouseEvent): void {
  const el = e.target as HTMLElement;
  if (el.tagName !== "IMG") return;
  if (hoveredImg && hoveredImg !== el) {
    hoveredImg.style.outline = "";
    hoveredImg.style.cursor = "";
  }
  hoveredImg = el as HTMLImageElement;
  hoveredImg.style.outline = "3px solid #89b4fa";
  hoveredImg.style.cursor = "pointer";
}

function onImageOut(e: MouseEvent): void {
  const el = e.target as HTMLElement;
  if (el.tagName !== "IMG") return;
  (el as HTMLElement).style.outline = "";
  (el as HTMLElement).style.cursor = "";
  if (hoveredImg === el) hoveredImg = null;
}

function onImageClick(e: MouseEvent): void {
  if (!imagePickerActive) return;
  const el = e.target as HTMLElement;
  if (el.tagName !== "IMG") return;
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
  exitImageMode();
  void uploadImageForTranslation(el as HTMLImageElement);
}

function onImagePickerKeydown(e: KeyboardEvent): void {
  if (e.key === "Escape") exitImageMode();
}

async function uploadImageForTranslation(img: HTMLImageElement): Promise<void> {
  // Claimed at the start, before any await: a newer translation that starts while this one is still uploading or
  // fetching a token takes over, and this one's late failures are no longer anybody's business
  const generation = ++jobGeneration;
  const isCurrent = (): boolean => generation === jobGeneration;
  showImageTranslateLoading();

  try {
    // Get image as base64 — try canvas first (same-origin), fall back to background fetch
    let base64: string;
    const src = img.currentSrc || img.src;

    try {
      base64 = await imageElementToBase64(img);
    } catch {
      // Cross-origin: ask background service worker to fetch
      const fetchMsg: FetchImageMsg = { type: "fetch-image", url: src };
      const result = await chrome.runtime.sendMessage(fetchMsg as unknown as FromContentMsg) as
        | { base64: string; error?: undefined }
        | { error: string; base64?: undefined }
        | undefined;
      if (!result) throw new Error("Extension service worker not responding");
      if (result.error ?? !result.base64) throw new Error(result.error ?? "Failed to fetch image");
      base64 = result.base64;
    }

    // Sent by the extension's worker rather than from here: see server-relay.ts
    const submitted = await translatePage(base64);
    if (!submitted.ok) throw new Error(submitted.error);
    const { serverUrl } = submitted;
    const data = { job_id: submitted.jobId };
    appendLogEntry(submitted.cached ? "Found a previous translation ✓" : "Uploaded ✓", "uploaded");

    // Server-sent events replay the job's whole history, so nothing is missed between submit and connect — and a
    // reopened stream replays it again, which is why what has already been shown is counted and skipped
    // Overtaken during the upload: the newer translation owns the panel and the stream
    if (!isCurrent()) return;
    activeStream?.close();
    let seen = 0;

    const onJobEvent = (stream: StreamHandle, payload: string, skip: { remaining: number }): void => {
      // A newer translation owns the panel from the moment it claims its number — even while it is still uploading.
      // This stream's news is no longer anybody's, so it closes itself rather than writing into the other's overlay.
      if (!isCurrent()) {
        stream.close();
        if (activeStream === stream) activeStream = null;
        return;
      }
      if (skip.remaining > 0) {
        skip.remaining--;
        return;
      }
      seen++;
      const update = JSON.parse(payload) as PageJobEvent;
      switch (update.type) {
        case "log":
          appendLogEntry(update.message, update.stage);
          setImageTranslateProgress(update.progress);
          break;
        case "progress":
          setImageTranslateProgress(update.progress, update.message);
          break;
        case "done":
          stream.close();
          activeStream = null;
          img.src = `data:image/png;base64,${update.result}`;
          img.srcset = "";
          img.dataset.socrJobId = data.job_id;
          img.dataset.socrRevision = String(revisionOf(update.result_url));
          watchPageUpdates(data.job_id);
          setImageTranslateProgress(1);
          appendLogEntry(`Image replaced ✓ (${(update.elapsed_ms / 1000).toFixed(1)} s)`, "done");
          appendStudioLink(`${serverUrl}/studio/pages/${data.job_id}`);
          // A newer translation may have opened its own overlay by then; only this one's is ours to hide
          setTimeout(() => {
            if (isCurrent()) hideImageTranslateLoading(true);
          }, 4000);
          break;
        case "error":
          stream.close();
          activeStream = null;
          hideImageTranslateLoading(false, update.error);
          break;
      }
    };

    /**
     * Opens (or reopens) the job's stream. Nothing here retries by itself — a dropped connection ends the stream
     * and the reopen below decides whether to try again — which is what the failure budget counts.
     */
    const openJobStream = (failures: number): void => {
      if (!isCurrent()) return;
      const skip = { remaining: seen };
      let opened = false;
      const stream: StreamHandle = openServerStream(
        `/api/translate-page/${data.job_id}/events`,
        {
          onOpen: () => { opened = true; },
          onMessage: (payload) => onJobEvent(stream, payload, skip),
          onEnd: (reason, { retry }) => {
            if (activeStream !== stream) return;
            // Refused as too old: every reopen would be refused too, so say the server's reason now
            if (!retry) {
              activeStream = null;
              if (isCurrent()) hideImageTranslateLoading(false, reason);
              return;
            }
            reopenJob(opened ? 1 : failures + 1);
          },
        },
      );
      activeStream = stream;
    };

    /** Tries again after a dropped stream, within the same budget, rather than ending the translation. */
    const reopenJob = (failures: number): void => {
      if (failures > MAX_STREAM_FAILURES) {
        // A stale translation giving up must not tear down a newer one's panel
        if (!isCurrent()) return;
        activeStream = null;
        hideImageTranslateLoading(false, "Connection to server lost");
        return;
      }
      setTimeout(() => {
        if (!isCurrent()) return;
        openJobStream(failures);
      }, reopenDelay(failures));
    };

    openJobStream(0);

  } catch (e) {
    // Only the translation still on screen reports; an older one failing late would hide the newer one's panel
    if (isCurrent()) hideImageTranslateLoading(false, e instanceof Error ? e.message : String(e));
  }
}

/** The bytes of a base64 data URL, decoded here rather than fetched, so the page's own content policy has no say. */
function blobOf(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(",");
  const type = dataUrl.slice(5, comma).replace(/;base64$/, "");
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

/** Publish revision in a result URL (`…/result?rev=N`); 0 when absent, i.e. the page was never published. */
function revisionOf(resultUrl: string): number {
  const rev = Number(new URL(resultUrl, location.href).searchParams.get("rev"));
  return Number.isInteger(rev) && rev > 0 ? rev : 0;
}

/** Live streams per translated page; they stay open while this tab shows the page. */
const pageWatchers = new Map<string, StreamHandle>();
/**
 * Which start of a page's watcher is the current one. It is taken before the token is fetched, so two starts racing
 * for the same page can't both open a stream — and a stop that lands during the fetch is noticed afterwards.
 */
const watcherGenerations = new Map<string, number>();
/** The same, for the translation currently in progress. */
let jobGeneration = 0;
let watcherObserver: MutationObserver | null = null;
let watcherCheckQueued = false;

/** Close the streams whose translated image left the page (e.g. a reader swapped pages). */
function closeDetachedWatchers(): void {
  watcherCheckQueued = false;
  releaseDetachedResults();
  for (const jobId of [...pageWatchers.keys()]) {
    if (!document.querySelector(`img[data-socr-job-id="${CSS.escape(jobId)}"]`)) stopWatching(jobId);
  }
}

/** Every stream removal goes through here: closes the stream and stops the observer once nothing is watched. */
function stopWatching(jobId: string): void {
  pageWatchers.get(jobId)?.close();
  pageWatchers.delete(jobId);
  // Anything still fetching a token for this page will see it has been stopped
  watcherGenerations.delete(jobId);
  if (pageWatchers.size === 0) {
    watcherObserver?.disconnect();
    watcherObserver = null;
  }
}

/** Watches DOM removals while any live stream is open; checks are batched per animation frame. */
function observeWatchedImages(): void {
  if (watcherObserver) return;
  watcherObserver = new MutationObserver((mutations) => {
    if (watcherCheckQueued || !mutations.some((m) => m.removedNodes.length > 0)) return;
    watcherCheckQueued = true;
    requestAnimationFrame(closeDetachedWatchers);
  });
  watcherObserver.observe(document.body, { childList: true, subtree: true });
}

/**
 * How many times in a row a stream may fail to reopen before it is given up on. A stream that opened resets the
 * count, so a watcher that lives for hours — reopening every time its token runs out — never reaches it.
 */
const MAX_STREAM_FAILURES = 5;

/** Wait before reopening: 1 s, 2 s, 4 s… capped at 30 s, so a server that is down isn't hammered. */
const reopenDelay = (failures: number): number => Math.min(30_000, 1000 * 2 ** Math.max(0, failures - 1));

/**
 * Swap in the new result whenever the page is published from the Studio.
 *
 * The stream is read by the extension's worker, which holds the key (see server-relay.ts). Nothing reconnects on its own,
 * so every ending comes back here and is reopened within a failure budget for as long as the image is on the page.
 */
function watchPageUpdates(jobId: string, failures = 0): void {
  // A first start is refused while one is already running
  if (failures === 0 && watcherGenerations.has(jobId)) return;
  const generation = (watcherGenerations.get(jobId) ?? 0) + 1;
  watcherGenerations.set(jobId, generation);

  let opened = false;
  const stream: StreamHandle = openServerStream(`/api/translate-page/${jobId}/live`, {
    onOpen: () => { opened = true; },

    onMessage: (payload) => {
      const update = JSON.parse(payload) as PageLiveEvent;
      if (update.type !== "page-updated") return;
      const shown = document.querySelectorAll<HTMLImageElement>(`img[data-socr-job-id="${CSS.escape(jobId)}"]`);
      if (shown.length === 0) {
        // The image left the page (e.g. the reader moved on): stop listening
        stopWatching(jobId);
        return;
      }
      // The server repeats the current revision on connect (catch-up), so only swap for a newer one
      const newest = Math.max(...Array.from(shown, (img) => Number(img.dataset.socrRevision ?? 0)));
      if (update.revision <= newest) return;
      // Relative to the server, which the worker resolves it against
      showRevision(jobId, update.result_url);
    },

    // Nothing reconnects by itself now: a dropped stream, a refusal, or a server that went away all end here, and
    // the reopen below decides whether to try again. A stream opened long enough to say something starts the
    // budget afresh, so an afternoon of publishes doesn't exhaust it.
    onEnd: (reason, { retry }) => {
      if (pageWatchers.get(jobId) !== stream) return;
      // Refused as too old: no reopen will be served, and a watcher has no panel to say so in
      if (!retry) {
        console.warn(`[manga-reader] stopped watching for updates: ${reason}`);
        stopWatching(jobId);
        return;
      }
      // Out of the map while it waits, so the reopen can take its place; the claim stays, so a stop still cancels it
      pageWatchers.delete(jobId);
      reopenWatcher(jobId, opened ? 1 : failures + 1);
    },
  });

  // Started again, or stopped, while this one was being opened: this attempt is no longer wanted
  if (watcherGenerations.get(jobId) !== generation) {
    stream.close();
    return;
  }

  pageWatchers.set(jobId, stream);
  observeWatchedImages();
}

/** Tries a watcher again after its stream closed, within the same budget. */
function reopenWatcher(jobId: string, failures: number): void {
  if (failures > MAX_STREAM_FAILURES) {
    stopWatching(jobId);
    return;
  }
  setTimeout(() => {
    // Stopped while waiting, or already running again
    if (!watcherGenerations.has(jobId) || pageWatchers.has(jobId)) return;
    // Out of the map while it waited, the observer's sweep couldn't see it: check the image is still here
    if (!document.querySelector(`img[data-socr-job-id="${CSS.escape(jobId)}"]`)) {
      stopWatching(jobId);
      return;
    }
    watchPageUpdates(jobId, failures);
  }, reopenDelay(failures));
}

/** Link from the progress panel to the page in the Studio. */
function appendStudioLink(url: string): void {
  if (!imageTranslateLogList) return;
  const link = document.createElement("a");
  link.className = "socr-log-entry";
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "Open in Studio ↗";
  imageTranslateLogList.appendChild(link);
}

/** Show overall progress (and the current step) in the loading panel's title. */
function setImageTranslateProgress(progress: number, step?: string): void {
  if (!imageTranslateTitle) return;
  const percent = `${Math.round(progress * 100)}%`;
  imageTranslateTitle.textContent = step ? `Translating page… ${percent} — ${step}` : `Translating page… ${percent}`;
}

async function imageElementToBase64(img: HTMLImageElement): Promise<string> {
  // Throws SecurityError for cross-origin images
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (w === 0 || h === 0) throw new Error("Image has zero dimensions — not yet loaded?");
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No 2D context");
  ctx.drawImage(img, 0, 0);
  const dataUrl = canvas.toDataURL("image/png");
  return dataUrl.split(",")[1] ?? "";
}

function showImageTranslateLoading(): void {
  // Remove any previous overlay before creating a new one
  if (imageTranslateOverlay) {
    imageTranslateOverlay.remove();
    imageTranslateOverlay = null;
    imageTranslateLogList = null;
  }
  const panel = document.createElement("div");
  panel.className = "socr-result-panel socr-img-log-panel";

  const inner = document.createElement("div");
  inner.className = "socr-panel-inner";

  const title = document.createElement("div");
  title.className = "socr-text-label";
  title.style.cssText = "margin-top:0!important;margin-bottom:8px!important;";
  title.textContent = "Translating page…";

  const logList = document.createElement("div");
  logList.className = "socr-log-list";

  inner.appendChild(title);
  inner.appendChild(logList);
  panel.appendChild(inner);
  document.body.appendChild(panel);

  imageTranslateOverlay = panel;
  imageTranslateLogList  = logList;
  imageTranslateTitle    = title;

  // First entry — pending while upload is in flight
  appendLogEntry("Uploading image…", "upload");
}

function appendLogEntry(message: string, stage?: string): void {
  if (!imageTranslateLogList) return;

  // Mark the previous pending entry as done when the next one arrives
  const prev = imageTranslateLogList.lastElementChild as HTMLElement | null;
  if (prev?.dataset["pending"] === "1") {
    prev.dataset["pending"] = "0";
    const dot = prev.querySelector<HTMLElement>(".socr-log-dot");
    if (dot) {
      dot.textContent = "✓";
      dot.classList.remove("socr-log-dot-spin");
    }
  }

  const isDone = stage === "done" || stage === "error";

  const entry = document.createElement("div");
  entry.className = "socr-log-entry";
  entry.dataset["pending"] = isDone ? "0" : "1";

  const dot = document.createElement("span");
  dot.className = "socr-log-dot" + (isDone ? "" : " socr-log-dot-spin");
  dot.textContent = isDone ? "✓" : "●";

  const text = document.createElement("span");
  text.className = "socr-log-text";
  text.textContent = message;

  entry.appendChild(dot);
  entry.appendChild(text);
  imageTranslateLogList.appendChild(entry);
  imageTranslateLogList.scrollTop = imageTranslateLogList.scrollHeight;
}

function hideImageTranslateLoading(success: boolean, errorMsg?: string): void {
  if (!imageTranslateOverlay) return;
  if (success) {
    imageTranslateOverlay.remove();
    imageTranslateOverlay = null;
    imageTranslateLogList  = null;
    imageTranslateTitle    = null;
  } else {
    appendLogEntry(`✗ ${errorMsg ?? "Failed"}`, "error");
    const overlay = imageTranslateOverlay;
    setTimeout(() => {
      overlay.remove();
      if (imageTranslateOverlay === overlay) {
        imageTranslateOverlay = null;
        imageTranslateLogList  = null;
        imageTranslateTitle    = null;
      }
    }, 5000);
  }
}

// ── Drag ──────────────────────────────────────────────────────────────────────

function makeDraggable(panel: HTMLElement, dragTarget: HTMLElement): void {
  let dragging = false;
  let offsetX = 0, offsetY = 0;

  dragTarget.style.cursor = "grab";

  dragTarget.addEventListener("mousedown", (e: MouseEvent) => {
    const t = e.target as Element;
    if (t.closest("button, .socr-text, .socr-token-list, .socr-pager")) return;
    dragging = true;
    offsetX = e.clientX - panel.getBoundingClientRect().left;
    offsetY = e.clientY - panel.getBoundingClientRect().top;
    dragTarget.style.cursor = "grabbing";
    e.preventDefault();
  });

  document.addEventListener("mousemove", (e: MouseEvent) => {
    if (!dragging) return;
    panel.style.setProperty("left", `${e.clientX - offsetX}px`, "important");
    panel.style.setProperty("top", `${e.clientY - offsetY}px`, "important");
  });

  document.addEventListener("mouseup", () => {
    if (dragging) { dragging = false; dragTarget.style.cursor = "grab"; }
  });
}

// ── Resize ────────────────────────────────────────────────────────────────────

function makeResizable(panel: HTMLElement, handle: HTMLElement): void {
  let resizing = false;
  let startX = 0, startY = 0, startW = 0, startH = 0;

  handle.addEventListener("mousedown", (e: MouseEvent) => {
    resizing = true;
    startX = e.clientX; startY = e.clientY;
    startW = panel.offsetWidth; startH = panel.offsetHeight;
    e.preventDefault();
    e.stopPropagation();
  });

  document.addEventListener("mousemove", (e: MouseEvent) => {
    if (!resizing) return;
    panel.style.setProperty("width",      `${Math.max(280, startW + (e.clientX - startX))}px`, "important");
    panel.style.setProperty("height",     `${Math.max(100, startH + (e.clientY - startY))}px`, "important");
    panel.style.setProperty("max-height", "none", "important");
  });

  document.addEventListener("mouseup", () => { resizing = false; });
}

// ── Utils ─────────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(s: string): string {
  return escHtml(s).replace(/'/g, "&#39;");
}

function formatMeaning(s: string, mode: "local" | "jisho"): string {
  if (mode === "jisho") return s.length > 100 ? s.slice(0, 97) + "…" : s;
  s = s.replace(/^(noun|verb|adjective|adverb|suffix|prefix|interjection|particle|auxiliary|conjunction|counter|expression|idiom|phrase|proverb|5-dan|intransitive|transitive|archaic|slang|abbr\.?)\s*/i, "").trimStart();
  s = s.replace(/([a-z])([A-Z])/g, "$1 $2");
  const jpIdx = s.search(/[　-鿿豈-﫿぀-ゟ゠-ヿ]/);
  if (jpIdx > 3) s = s.slice(0, jpIdx).replace(/[,;]\s*$/, "").trimEnd();
  s = s.replace(/\s+/g, " ").trim();
  return s.length > 100 ? s.slice(0, 97) + "…" : s;
}
