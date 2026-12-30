import type { Settings, OcrEngine, DictMode, TesseractQuality, LocalReader, TranslateWith } from "./types";
import { DEFAULT_SETTINGS, tessdataSet } from "./types";
import { BABERU_TOTAL_BYTES, baberuStatus, downloadBaberu, megabytes, removeBaberu } from "./baberu-store";
import { createTranslator, translatorAvailability, type TranslatorAvailability } from "./browser-translator";
import { isPlainHttpOverNetwork, loadSettings, saveSettings as persistSettings } from "./settings-store";
import { errorMessage, serverApi } from "./api";
import { showCompatFor, showCompatNotice } from "./compat-banner";
import { refusalMessage } from "./server-compat";
import { setUpSectionTabs } from "./section-tabs";
import { serverHomeUrl } from "./server-link";

// ── Elements ──────────────────────────────────────────────────────────────────

const tesseractSection           = document.getElementById("tesseractSection")!;
const serverSection              = document.getElementById("serverSection")!;
const tabTesseract               = document.getElementById("tab-tesseract") as HTMLInputElement;
const tabServer                  = document.getElementById("tab-server")    as HTMLInputElement;

const tesseractLangInput         = document.getElementById("tesseractLang")           as HTMLSelectElement;
const tesseractQualitySel        = document.getElementById("tesseractQuality")        as HTMLSelectElement;
const checkLangBtn               = document.getElementById("checkLangBtn")            as HTMLButtonElement;
const checkLangStatus            = document.getElementById("checkLangStatus")!;

const readerBaberu               = document.getElementById("reader-baberu")           as HTMLInputElement;
const readerTesseract            = document.getElementById("reader-tesseract")        as HTMLInputElement;
const baberuPanel                = document.getElementById("baberuPanel")!;
const tesseractPanel             = document.getElementById("tesseractPanel")!;
const baberuSizeHint             = document.getElementById("baberuSizeHint")!;
const baberuProgress             = document.getElementById("baberuProgress")          as HTMLProgressElement;
const baberuDownloadBtn          = document.getElementById("baberuDownloadBtn")       as HTMLButtonElement;
const baberuDownloadLabel        = document.getElementById("baberuDownloadLabel")!;
const baberuRemoveBtn            = document.getElementById("baberuRemoveBtn")         as HTMLButtonElement;
const baberuStatusEl             = document.getElementById("baberuStatus")!;

const translateBrowser           = document.getElementById("translate-browser")       as HTMLInputElement;
const translateServer            = document.getElementById("translate-server")        as HTMLInputElement;
const translatorPanel            = document.getElementById("translatorPanel")!;
const translatorProgress         = document.getElementById("translatorProgress")      as HTMLProgressElement;
const translatorDownloadBtn      = document.getElementById("translatorDownloadBtn")   as HTMLButtonElement;
const translatorStatusEl         = document.getElementById("translatorStatus")!;
const serverTranslateHint        = document.getElementById("serverTranslateHint")!;

const serverUrlInput             = document.getElementById("serverUrl")               as HTMLInputElement;
const serverApiKeyInput          = document.getElementById("serverApiKey")            as HTMLInputElement;
const allowInsecureInput         = document.getElementById("allowInsecureServer")     as HTMLInputElement;
const insecureField              = document.getElementById("insecureField")           as HTMLElement;
const dictModeSelect             = document.getElementById("dictMode")                as HTMLSelectElement;
const testBtn                    = document.getElementById("testBtn")                 as HTMLButtonElement;
const testBtnStatus              = document.getElementById("testBtnStatus")!;
const openServerLink             = document.getElementById("openServerLink")          as HTMLAnchorElement;
const compatBanner               = document.getElementById("compatBanner")!;

const autoTranslateInput         = document.getElementById("autoTranslate")           as HTMLInputElement;
const autoExplainInput           = document.getElementById("autoExplain")             as HTMLInputElement;
const saveBtn                    = document.getElementById("saveBtn")                 as HTMLButtonElement;
const saveNote                   = document.getElementById("saveNote")!;
const statusEl                   = document.getElementById("status")                  as HTMLDivElement;

// Each mode's sections are tabs
for (const tablist of document.querySelectorAll<HTMLElement>(".tablist")) setUpSectionTabs(tablist);

// ── Gate state ────────────────────────────────────────────────────────────────

let activeEngine: OcrEngine = DEFAULT_SETTINGS.ocrEngine;
let activeReader: LocalReader = DEFAULT_SETTINGS.localReader;
let tesseractVerified = false;
let serverVerified    = false;
/** The manga model is all here, so the manga reader can be saved as the choice. */
let baberuReady       = false;

function updateSaveBtn(): void {
  let why: string;
  if (activeEngine === "server") why = serverVerified ? "" : "Test server connection first";
  else if (activeReader === "baberu") why = baberuReady ? "" : "Download the manga reader's model first";
  else why = tesseractVerified ? "" : "Check language data first";
  saveBtn.disabled = why !== "";
  saveBtn.title    = why;
  // Said beside the button too: with one section showing, what still needs doing may be on another tab
  saveNote.textContent = why ? `${why} to save.` : "Changes apply once saved.";
}

// ── Engine tabs ───────────────────────────────────────────────────────────────

function setEngine(engine: OcrEngine): void {
  activeEngine = engine;
  // The two are radios: checking one here, as loading the settings does, shows it as the choice
  tabTesseract.checked = engine === "tesseract";
  tabServer.checked    = engine === "server";
  // Emptied rather than set, so the section is laid out by its own rule
  tesseractSection.style.display = engine === "tesseract" ? "" : "none";
  serverSection.style.display    = engine === "server"    ? "" : "none";
  updateSaveBtn();
}

tabTesseract.addEventListener("change", () => setEngine("tesseract"));
tabServer.addEventListener("change",    () => setEngine("server"));

// ── Which reader runs in this browser ─────────────────────────────────────────

function setReader(reader: LocalReader): void {
  activeReader = reader;
  readerBaberu.checked = reader === "baberu";
  readerTesseract.checked = reader === "tesseract";
  baberuPanel.hidden = reader !== "baberu";
  tesseractPanel.hidden = reader !== "tesseract";
  updateSaveBtn();
}

readerBaberu.addEventListener("change", () => setReader("baberu"));
readerTesseract.addEventListener("change", () => setReader("tesseract"));

// ── The manga reader's model: download, progress, removal ─────────────────────

let baberuDownload: AbortController | null = null;

async function refreshBaberu(): Promise<void> {
  const { ready, bytes } = await baberuStatus();
  baberuReady = ready;
  baberuRemoveBtn.hidden = bytes === 0 || baberuDownload !== null;
  if (baberuDownload) return;
  baberuDownloadBtn.hidden = ready;
  baberuProgress.hidden = true;
  if (ready) {
    setInlineStatus(baberuStatusEl, `✅ Downloaded (${megabytes(BABERU_TOTAL_BYTES)}), ready to read`, "ok");
  } else if (bytes > 0) {
    baberuDownloadLabel.textContent = `Finish the download (${megabytes(BABERU_TOTAL_BYTES - bytes)} left)`;
    setInlineStatus(baberuStatusEl, `${megabytes(bytes)} of ${megabytes(BABERU_TOTAL_BYTES)} downloaded`, "");
  } else {
    baberuDownloadLabel.textContent = `Download (${megabytes(BABERU_TOTAL_BYTES)})`;
    setInlineStatus(baberuStatusEl, "Not downloaded", "");
  }
  updateSaveBtn();
}

baberuSizeHint.textContent =
  `The model (Baberu, ${megabytes(BABERU_TOTAL_BYTES)}) is downloaded once from huggingface.co and kept in this browser. ` +
  "The pictures you scan are read here and never leave this computer; the text read from them goes to your server " +
  "only when \"Translate with\" is set to Remote server.";

baberuDownloadBtn.addEventListener("click", () => {
  // A second click while it runs stops it; the files already finished are kept
  if (baberuDownload) {
    baberuDownload.abort();
    return;
  }
  void runBaberuDownload();
});

async function runBaberuDownload(): Promise<void> {
  const controller = new AbortController();
  baberuDownload = controller;
  baberuProgress.hidden = false;
  baberuRemoveBtn.hidden = true;
  baberuDownloadLabel.textContent = "Stop";
  try {
    await downloadBaberu((loaded, total) => {
      baberuProgress.value = loaded / total;
      setInlineStatus(baberuStatusEl, `Downloading… ${megabytes(loaded)} of ${megabytes(total)}`, "");
    }, controller.signal);
    baberuDownload = null;
    await refreshBaberu();
  } catch (err) {
    baberuDownload = null;
    await refreshBaberu();
    const stopped = controller.signal.aborted;
    setInlineStatus(baberuStatusEl, stopped ? "Stopped; what finished is kept" : `❌ ${err instanceof Error ? err.message : String(err)}`, stopped ? "" : "err");
  }
}

baberuRemoveBtn.addEventListener("click", () => {
  void removeBaberu().then(refreshBaberu).then(() => setInlineStatus(baberuStatusEl, "Removed. Download it again to read with it.", ""));
});

// ── Translation: who translates, and Chrome's translator's state ──────────────

let activeTranslate: TranslateWith = DEFAULT_SETTINGS.translateWith;

function setTranslateWith(choice: "browser" | "server"): void {
  activeTranslate = choice;
  translateBrowser.checked = choice === "browser";
  translateServer.checked = choice === "server";
  translatorPanel.hidden = choice !== "browser";
  serverTranslateHint.hidden = choice !== "server" || serverUrlInput.value.trim() !== "";
}

translateBrowser.addEventListener("change", () => setTranslateWith("browser"));
translateServer.addEventListener("change", () => setTranslateWith("server"));

const TRANSLATOR_STATES: Record<TranslatorAvailability | "missing", { text: string; kind: "ok" | "err" | "" }> = {
  available: { text: "✅ Ready: Chrome translates Japanese to English on this computer", kind: "ok" },
  downloadable: { text: "Chrome needs to download its Japanese → English model first", kind: "" },
  downloading: { text: "Chrome is downloading its Japanese → English model…", kind: "" },
  unavailable: { text: "❌ Chrome can't translate Japanese to English on this computer", kind: "err" },
  missing: { text: "❌ This browser has no built-in translator: it needs Chrome 138 or later, on a computer", kind: "err" },
};

/** Set while Chrome is downloading a model this page didn't start, to look again until it is done. */
let translatorPoll: ReturnType<typeof setTimeout> | null = null;

async function refreshTranslator(): Promise<void> {
  const { state } = await translatorAvailability();
  const shown = TRANSLATOR_STATES[state];
  setInlineStatus(translatorStatusEl, shown.text, shown.kind);
  translatorDownloadBtn.hidden = state !== "downloadable" && state !== "downloading";
  translatorDownloadBtn.disabled = state === "downloading";
  // A download already under way (another tab, or the page opened mid-download) reports nothing to this page, so
  // ask again until it is no longer "downloading"
  if (translatorPoll !== null) clearTimeout(translatorPoll);
  translatorPoll = state === "downloading" ? setTimeout(() => { translatorPoll = null; void refreshTranslator(); }, 2000) : null;
}

// Creating the first translator is what downloads Chrome's model, and Chrome allows that only from a click
translatorDownloadBtn.addEventListener("click", () => {
  translatorDownloadBtn.disabled = true;
  translatorProgress.hidden = false;
  translatorProgress.value = 0;
  setInlineStatus(translatorStatusEl, "Downloading…", "");
  createTranslator((fraction) => {
    translatorProgress.value = fraction;
    setInlineStatus(translatorStatusEl, `Downloading… ${Math.round(fraction * 100)}%`, "");
  })
    .then((translator) => translator.translate("こんにちは").then(() => translator.destroy()))
    .then(() => { translatorProgress.hidden = true; return refreshTranslator(); })
    .catch((err: unknown) => {
      translatorProgress.hidden = true;
      translatorDownloadBtn.disabled = false;
      // Seen in a fresh Chrome profile: Chrome refuses until it has fetched its translation component, a minute or two
      // after it starts, and then the same click works
      setInlineStatus(
        translatorStatusEl,
        `❌ ${err instanceof Error ? err.message : String(err)} Chrome may still be setting its translator up: try again in a minute.`,
        "err",
      );
    });
});

// ── Tesseract: language / quality changes reset verification ──────────────────

function resetTesseractVerified(): void {
  tesseractVerified = false;
  checkLangStatus.textContent = "";
  checkLangStatus.className = "inline-status";
  updateSaveBtn();
}

tesseractLangInput.addEventListener("change", resetTesseractVerified);
tesseractQualitySel.addEventListener("change", resetTesseractVerified);

// ── Tesseract: check language data ────────────────────────────────────────────

checkLangBtn.addEventListener("click", () => { void checkLangData(); });

async function checkLangData(): Promise<void> {
  const lang    = tesseractLangInput.value.trim() || "eng";
  const quality = tesseractQualitySel.value;
  const url     = `https://tessdata.projectnaptha.com/${tessdataSet(quality)}/${lang}.traineddata.gz`;

  checkLangBtn.disabled = true;
  checkLangBtn.textContent = "Checking…";
  setInlineStatus(checkLangStatus, "", "");

  try {
    const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(8000) });
    if (res.ok || res.status === 403) {
      // 403 can occur on HEAD even when GET works (CDN quirk) — treat as reachable
      tesseractVerified = true;
      setInlineStatus(checkLangStatus, `✅ Language data found (${lang})`, "ok");
    } else {
      tesseractVerified = false;
      setInlineStatus(checkLangStatus, `❌ Not found (HTTP ${res.status}) — check language code`, "err");
    }
  } catch (e) {
    // Some CDNs block HEAD; try GET with Range to avoid full download
    try {
      const res2 = await fetch(url, {
        method: "GET",
        headers: { "Range": "bytes=0-0" },
        signal: AbortSignal.timeout(8000),
      });
      if (res2.ok || res2.status === 206 || res2.status === 403) {
        tesseractVerified = true;
        setInlineStatus(checkLangStatus, `✅ Language data found (${lang})`, "ok");
      } else {
        tesseractVerified = false;
        setInlineStatus(checkLangStatus, `❌ Language "${lang}" not available`, "err");
      }
    } catch {
      tesseractVerified = false;
      setInlineStatus(checkLangStatus, `❌ Network error — ${e instanceof Error ? e.message : String(e)}`, "err");
    }
  } finally {
    checkLangBtn.disabled = false;
    checkLangBtn.textContent = "Check Language";
    updateSaveBtn();
  }
}

// ── Server: URL change resets verification ────────────────────────────────────

/** The choice only makes sense for an address that would actually expose the key. */
function updateInsecureVisibility(): void {
  insecureField.style.display = isPlainHttpOverNetwork(serverUrlInput.value.trim()) ? "block" : "none";
}

/**
 * The address that last answered Test connection, and the one saved (the address the extension sends its requests to).
 * "Open server" is there only while the field holds one of them, so the link never goes somewhere merely typed. The key
 * has no say — the server's own pages sign in by themselves.
 */
let answeringServer: string | null = null;
let savedServer: string | null = null;

function updateOpenServerLink(): void {
  const typed = serverUrlInput.value.trim();
  const known = typed !== "" && (typed === answeringServer || typed === savedServer);
  const href = known ? serverHomeUrl(typed) : null;
  openServerLink.hidden = href === null;
  if (href) openServerLink.href = href;
  else openServerLink.removeAttribute("href");
}

allowInsecureInput.addEventListener("change", () => {
  serverVerified = false;
  setInlineStatus(testBtnStatus, "", "");
  updateSaveBtn();
});

serverApiKeyInput.addEventListener("input", () => {
  // A new key hasn't been tried yet, so the connection has to be proved again
  serverVerified = false;
  setInlineStatus(testBtnStatus, "", "");
  updateSaveBtn();
});

serverUrlInput.addEventListener("input", () => {
  updateInsecureVisibility();
  updateOpenServerLink();
  // Said of the server tested last, which may not be the one this address names
  showCompatNotice(compatBanner, null);
  serverTranslateHint.hidden = activeTranslate !== "server" || serverUrlInput.value.trim() !== "";
  serverVerified = false;
  setInlineStatus(testBtnStatus, "", "");
  updateSaveBtn();
});

// ── Server: test connection ───────────────────────────────────────────────────

testBtn.addEventListener("click", () => { void testConnection(); });

async function testConnection(): Promise<void> {
  const url = serverUrlInput.value.trim();
  if (!url) { showStatus("Please enter a server URL first.", "error"); return; }
  const key = serverApiKeyInput.value.trim();
  const insecure = allowInsecureInput.checked;
  // An address, key or plain-http choice changed while this test ran has cleared its result and its verification:
  // what this test found is about the old ones, so it must neither be shown nor mark the new ones verified
  const stillTested = (): boolean =>
    serverUrlInput.value.trim() === url && serverApiKeyInput.value.trim() === key && allowInsecureInput.checked === insecure;

  testBtn.disabled = true;
  testBtn.textContent = "Testing…";
  setInlineStatus(testBtnStatus, "", "");
  showCompatNotice(compatBanner, null);

  try {
    const { data, error } = await serverApi(url).health.get({ fetch: { signal: AbortSignal.timeout(5000) } });
    if (!error && serverUrlInput.value.trim() === url) {
      answeringServer = url;
      updateOpenServerLink();
      // Whether this server and this extension agree, beside the result: a note, not a reason to refuse the test.
      // Only while the address is still the one tested: one typed meanwhile cleared the banner, and this verdict
      // isn't about it (typed back to the same address, it is again)
      showCompatFor(compatBanner, data);
    }
    if (!stillTested()) return;
    if (error) {
      serverVerified = false;
      setInlineStatus(testBtnStatus, `❌ ${errorMessage(error)}`, "err");
    } else {
      const mark = (ready: boolean | "disabled"): string => (ready === true ? "✓" : ready === "disabled" ? "off" : "✗");
      const models = `OCR ${mark(data.ocr)} · Translate ${mark(data.translate)} · Dictionary ${mark(data.dictionary)} · Text detection ${mark(data.text_seg)} · Inpaint ${mark(data.inpaint)}`;
      const connected = data.status === "starting" ? "⏳ Connected, models still loading" : "✅ Connected";

      // Decided before anything is sent: testing the key would be the first thing to leak it
      if (key !== "" && isPlainHttpOverNetwork(url) && !allowInsecureInput.checked) {
        serverVerified = false;
        setInlineStatus(
          testBtnStatus,
          `${connected} — but this address isn't https and isn't on this machine, so the key would cross the network in clear. Use https, or tick the box below if you trust this network.`,
          "err",
        );
        return;
      }

      // Health is open to anyone; the key is what OCR will actually be judged by, so try it too
      const keyCheck = key
        ? await serverApi(url, key).api.whoami.get({ fetch: { signal: AbortSignal.timeout(5000) } })
        : null;
      if (!stillTested()) return;
      // Too old for this server (426) is no verdict on the key: the server's own words say what is wrong
      const refused = keyCheck?.error ? refusalMessage(keyCheck.error.status, keyCheck.error.value) : null;
      const keyNote = !key
        ? "⚠️ no API key — OCR will be refused"
        : refused
          ? `❌ ${refused}`
          : keyCheck?.error
            ? `❌ the key was refused (${errorMessage(keyCheck.error)})`
            : `key accepted as ${keyCheck?.data?.username ?? "?"} ✓`;
      serverVerified = key !== "" && !keyCheck?.error;
      setInlineStatus(testBtnStatus, `${connected} — ${models} · ${keyNote}`, serverVerified ? "ok" : "err");
    }
  } catch (e) {
    serverVerified = false;
    if (stillTested()) setInlineStatus(testBtnStatus, `❌ ${e instanceof Error ? e.message : String(e)}`, "err");
  } finally {
    testBtn.disabled = false;
    testBtn.textContent = "Test Connection";
    updateSaveBtn();
  }
}



// ── One setting, two tabs ─────────────────────────────────────────────────────


// ── Dict mode hints ───────────────────────────────────────────────────────────

const dictHints: Record<DictMode, HTMLElement | null> = {
  jisho: document.getElementById("dictHint-jisho"),
  local: document.getElementById("dictHint-local"),
};

dictModeSelect.addEventListener("change", () => {
  const mode = dictModeSelect.value as DictMode;
  for (const [k, el] of Object.entries(dictHints)) {
    if (el) el.style.display = k === mode ? "block" : "none";
  }
});

// ── Load saved settings ───────────────────────────────────────────────────────

loadSettings()
  .then((s) => {

    tesseractLangInput.value    = s.tesseractLang;
    tesseractQualitySel.value   = s.tesseractQuality;
    setReader(s.localReader);


    serverUrlInput.value        = s.serverUrl;
    serverApiKeyInput.value     = s.serverApiKey;
    allowInsecureInput.checked  = s.allowInsecureServer;
    updateInsecureVisibility();
    updateOpenServerLink();
    dictModeSelect.value        = s.dictMode;
    autoTranslateInput.checked  = s.autoTranslate;
    autoExplainInput.checked    = s.autoExplain;

    const dHint = dictHints[s.dictMode];
    for (const [k, el] of Object.entries(dictHints)) {
      if (el) el.style.display = k === s.dictMode ? "block" : "none";
    }
    void dHint;

    // If they've previously saved settings, treat as pre-verified so they can re-save
    if (s.ocrEngine === "tesseract" && s.tesseractLang) {
      tesseractVerified = true;
      setInlineStatus(checkLangStatus, `Previously saved: ${s.tesseractLang}`, "ok");
    }
    // A saved address can be opened whichever reader is chosen
    savedServer = s.serverUrl || null;
    updateOpenServerLink();
    if (s.ocrEngine === "server" && s.serverUrl) {
      serverVerified = true;
      setInlineStatus(testBtnStatus, "Previously saved — re-test if URL changed", "ok");
    }

    // Never chosen: the server when one is set, as before there was a choice, and this browser otherwise
    setTranslateWith(s.translateWith || (s.serverUrl ? "server" : "browser"));

    setEngine(s.ocrEngine);
    return Promise.all([refreshBaberu(), refreshTranslator()]);
  })
  .catch(console.error);

// ── Save ──────────────────────────────────────────────────────────────────────

saveBtn.addEventListener("click", () => { void saveSettings(); });

async function saveSettings(): Promise<void> {
  if (activeEngine === "server") {
    const url = serverUrlInput.value.trim();
    try { new URL(url); } catch {
      showStatus("Please enter a valid URL (e.g. http://localhost:3579)", "error");
      return;
    }
  }

  const settings: Settings = {
    ocrEngine:         activeEngine,
    serverUrl:         serverUrlInput.value.trim(),
    serverApiKey:      serverApiKeyInput.value.trim(),
    allowInsecureServer: allowInsecureInput.checked,
    dictMode:          dictModeSelect.value as DictMode,
    localReader:       activeReader,
    translateWith:     activeTranslate,
    tesseractLang:     tesseractLangInput.value,
    tesseractQuality:  tesseractQualitySel.value as TesseractQuality,
    autoTranslate:     autoTranslateInput.checked,
    autoExplain:       autoExplainInput.checked,
  };

  await persistSettings(settings);
  savedServer = settings.serverUrl || null;
  updateOpenServerLink();
  showStatus("✅ Settings saved!", "success");
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function setInlineStatus(el: HTMLElement, msg: string, type: "ok" | "err" | ""): void {
  el.textContent = msg;
  el.className   = `inline-status${type ? ` inline-${type}` : ""}`;
}

function showStatus(msg: string, type: "success" | "error"): void {
  statusEl.textContent = msg;
  statusEl.className   = `status-${type}`;
  statusEl.style.display = "block";
  setTimeout(() => { statusEl.style.display = "none"; }, 4000);
}
