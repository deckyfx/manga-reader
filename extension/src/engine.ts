import type { createWorker, PSM } from "tesseract.js";
import type { ToEngineMsg, FromEngineMsg } from "./types";
import { tessdataSet } from "./types";
import { translateHere } from "./browser-translator";

// Tesseract UMD global loaded via <script src="tesseract/tesseract.min.js"> in engine.html
declare const Tesseract: { createWorker: typeof createWorker };

// ── State ─────────────────────────────────────────────────────────────────────

let worker: Awaited<ReturnType<typeof createWorker>> | null = null;
let currentLang = "";
let currentQuality = "";

// ── Init ──────────────────────────────────────────────────────────────────────

window.addEventListener("message", (e: MessageEvent<ToEngineMsg>) => {
  if (!e.data?.type) return;
  if (e.data.type === "ocr-request") {
    void handleOcrRequest(e.data);
  } else if (e.data.type === "translate-request") {
    void handleTranslateRequest(e.data);
  }
});

/** Translates a text read earlier, for a Translate pressed after the scan. Never throws: a failure is the note. */
async function handleTranslateRequest({ requestId, text }: { requestId: string; text: string }): Promise<void> {
  try {
    const answer = await translateHere(text);
    postUp("translation" in answer
      ? { type: "translate-result", requestId, translation: answer.translation, translationNote: null }
      : { type: "translate-result", requestId, translation: null, translationNote: answer.reason });
  } catch (err) {
    postUp({ type: "translate-result", requestId, translation: null, translationNote: err instanceof Error ? err.message : String(err) });
  }
}

// Ready as soon as the script loads
postUp({ type: "engine-ready" });

// ── OCR request handler ───────────────────────────────────────────────────────

async function handleOcrRequest(msg: Extract<ToEngineMsg, { type: "ocr-request" }>): Promise<void> {
  const { requestId, image, reader, lang, quality, translate } = msg;
  const imageUrl = `data:image/jpeg;base64,${image}`;

  try {
    let text: string;
    if (reader === "baberu") {
      text = await readWithManga(imageUrl, requestId);
    } else {
      const w = await getWorker(lang, quality, requestId);
      postUp({ type: "ocr-progress", requestId, status: "Recognizing text…", progress: 0.85 });
      text = (await w.recognize(imageUrl)).data.text;
    }

    let translation: string | null = null;
    let translationNote: string | null = null;
    if (translate && text.trim()) {
      postUp({ type: "ocr-progress", requestId, status: "Translating…", progress: 1 });
      const answer = await translateHere(text);
      if ("translation" in answer) translation = answer.translation;
      else translationNote = answer.reason;
    }

    postUp({ type: "ocr-result", requestId, text, translation, translationNote });
  } catch (err) {
    postUp({
      type: "ocr-error",
      requestId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── The manga reader (Baberu) ─────────────────────────────────────────────────

/** Loaded only when chosen: onnxruntime and the model are a lot to load for somebody reading with Tesseract. */
let mangaReader: Promise<typeof import("./baberu-reader")> | null = null;
let mangaWarm = false;

async function readWithManga(imageUrl: string, requestId: string): Promise<string> {
  if (!mangaWarm) postUp({ type: "ocr-progress", requestId, status: "Loading the manga reader…", progress: 0.1 });
  mangaReader ??= import("./baberu-reader");
  const module = await mangaReader;
  await module.warmBaberu();
  mangaWarm = true;
  postUp({ type: "ocr-progress", requestId, status: "Recognizing text…", progress: 0.6 });
  // Baberu reads in its own reading order and writes no spaces or line ends of its own
  return module.readWithBaberu(imageUrl);
}

// ── Worker lifecycle ──────────────────────────────────────────────────────────

async function getWorker(lang: string, quality: string, requestId: string): Promise<Awaited<ReturnType<typeof createWorker>>> {
  const needsReload = worker === null || lang !== currentLang || quality !== currentQuality;

  if (needsReload) {
    if (worker) {
      await worker.terminate().catch(console.warn);
      worker = null;
    }

    postUp({ type: "ocr-progress", requestId, status: "Loading Tesseract engine…", progress: 0.05 });

    const base = chrome.runtime.getURL("");
    const workerPath = `${base}tesseract/worker.min.js`;
    const corePath   = `${base}tesseract/tesseract-core-simd-lstm.wasm.js`;
    const langPath   = `https://tessdata.projectnaptha.com/${tessdataSet(quality)}`;

    const w = await Tesseract.createWorker(lang, 1, {
      workerPath,
      corePath,
      langPath,
      cacheMethod: "none",
      workerBlobURL: false,
      logger: (info: { status: string; progress: number }) => {
        if (info.status && typeof info.progress === "number") {
          postUp({
            type: "ocr-progress",
            requestId,
            status: formatStatus(info.status, info.progress),
            progress: info.progress,
          });
        }
      },
    });

    // PSM 5 = single uniform block of vertically-aligned text.
    // Required for jpn_vert so columns are read right-to-left, top-to-bottom.
    if (lang.endsWith("_vert")) {
      await w.setParameters({ tessedit_pageseg_mode: "5" as PSM });
    }

    worker = w;
    currentLang = lang;
    currentQuality = quality;
  }

  return worker!;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function postUp(msg: FromEngineMsg): void {
  window.parent.postMessage(msg, "*");
}

function formatStatus(status: string, progress: number): string {
  const pct = Math.round(progress * 100);
  switch (status) {
    case "loading tesseract core":       return `Loading engine… ${pct}%`;
    case "loading language traineddata": return `Loading language data… ${pct}%`;
    case "initializing tesseract":       return `Initializing… ${pct}%`;
    case "initializing api":             return `Initializing API… ${pct}%`;
    case "recognizing text":             return `Recognizing… ${pct}%`;
    default:                             return `${status} ${pct}%`;
  }
}
