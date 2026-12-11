/** The parts /health and the settings page report, each of them one model in memory (services/model-memory.ts). */
export type ModelPart = "ocr" | "translate" | "inpaint" | "bubble" | "text_seg" | "dictionary";

/** Mirrors C# BootState — tracks readiness of each service component. */
export class BootState {
  private static instance: BootState;

  isReady = false;
  /** Whether the boot has finished readying models, ready or not: only then can Settings make it ready. */
  booted = false;
  // Whether each part's files are there, so that it can be loaded when something needs it. These are what routes check
  // before sending work: a model that failed to load last time is still sent work, and the work tries loading it again
  ocrReady = false;
  translateReady = false;
  dictionaryReady = false;
  inpaintReady = false;
  bubbleReady = false;
  textSegReady = false;

  inpaintEnabled = false;
  bubbleEnabled = false;
  textSegEnabled = false;

  /**
   * Why each part's last load failed, for as long as that is the latest word on it. Reported, never a gate: the next
   * use tries again, and a load that succeeds takes the entry away.
   */
  readonly loadFailures = new Map<ModelPart, string>();

  /** What /health and the settings page say of a part: its files are there, and its last load didn't fail. */
  reportedReady(part: ModelPart): boolean {
    const present = {
      ocr: this.ocrReady,
      translate: this.translateReady,
      inpaint: this.inpaintReady,
      bubble: this.bubbleReady,
      text_seg: this.textSegReady,
      dictionary: this.dictionaryReady,
    }[part];
    return present && !this.loadFailures.has(part);
  }

  /** Per-file download progress: label → 0-100, or -1 while waiting for Content-Length. */
  readonly downloadProgress: Map<string, number> = new Map();

  setDownloadProgress(label: string, pct: number): void {
    this.downloadProgress.set(label, pct);
  }

  /** Forgets a download that failed, so it isn't reported as still going. */
  clearDownloadProgress(label: string): void {
    this.downloadProgress.delete(label);
  }

  /** Snapshot of in-progress downloads (only those not yet at 100%). */
  get activeDownloads(): Record<string, number> {
    const result: Record<string, number> = {};
    for (const [label, pct] of this.downloadProgress) {
      if (pct < 100) result[label] = pct;
    }
    return result;
  }

  get healthStatus(): "starting" | "ready" | "degraded" {
    if (!this.isReady) return "starting";
    if (!this.reportedReady("dictionary")) return "degraded";
    return "ready";
  }

  static getInstance(): BootState {
    if (!BootState.instance) BootState.instance = new BootState();
    return BootState.instance;
  }
}

export const bootState = BootState.getInstance();
