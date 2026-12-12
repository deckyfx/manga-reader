import { defaultRevision, OCR_ENGINES, TEXT_SEG_RELEASE } from "@/shared/model-pins";
import { runtime } from "@/runtime-config";

/**
 * Type-safe singleton for what the environment configures: what has to be known before the database opens (where to
 * listen, the data folder, the database itself), where files go, and an expert's override of a model's repo, revision or
 * files. Engines, keys, addresses, timeouts and which models are switched on are not here: they are changed in Settings
 * while the server runs (runtime-config.ts), and the environment has no say in them.
 */
class EnvConfig {
  private static instance: EnvConfig;

  private constructor() {}

  static getInstance(): EnvConfig {
    if (!EnvConfig.instance) EnvConfig.instance = new EnvConfig();
    return EnvConfig.instance;
  }

  // ── Server ──────────────────────────────────────────────────────────────

  get PORT(): number {
    return parseInt(Bun.env.PORT ?? "3579", 10);
  }

  /**
   * Interface the TCP listener binds to. Loopback by default. `HOST=0.0.0.0` opens it to other devices. Plain http is
   * for development only (passwords and session cookies cross the network in clear); a real deployment reachable
   * beyond this machine needs TLS in front, with `TRUST_PROXY` set.
   */
  get HOST(): string {
    return Bun.env.HOST ?? "127.0.0.1";
  }

  /**
   * The reverse proxies (that terminate TLS) whose `X-Forwarded-Proto` and `X-Forwarded-For` are believed: `true` for
   * one on this machine (loopback), or a comma-separated list of their addresses. The headers are ignored from anyone
   * else, since any client could send them. Unset: ignored from everyone.
   */
  get TRUSTED_PROXIES(): string[] {
    const raw = (Bun.env.TRUST_PROXY ?? "").trim();
    if (raw === "" || raw === "false") return [];
    if (raw === "true") return ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
    return raw.split(",").map((address) => address.trim()).filter(Boolean);
  }

  get NODE_ENV(): "development" | "production" | "test" {
    return (Bun.env.NODE_ENV ?? "development") as "development" | "production" | "test";
  }

  get isDev(): boolean { return this.NODE_ENV === "development"; }
  get isProd(): boolean { return this.NODE_ENV === "production"; }

  // ── Where runtime files live ─────────────────────────────────────────────

  /**
   * The folder everything the server writes goes under: the database, page folders, covers, logs and the secret key.
   * One setting, so a test run (or a second instance) can be pointed somewhere else wholesale.
   */
  get DATA_DIR(): string {
    return Bun.env.DATA_DIR ?? "./data";
  }

  // ── Secrets at rest ──────────────────────────────────────────────────────

  /** 32 bytes of base64 that seal TOTP secrets. Left unset, a key file is made beside the database. */
  get SECRET_KEY(): string | undefined {
    return Bun.env.SECRET_KEY || undefined;
  }

  /** Where that key is kept when SECRET_KEY isn't set. Back it up with the database. */
  get SECRET_KEY_FILE(): string {
    return Bun.env.SECRET_KEY_FILE ?? `${this.DATA_DIR}/secret.key`;
  }

  // ── Passkeys ─────────────────────────────────────────────────────────────

  /**
   * The domain passkeys are bound to. A passkey made on one origin can't be used on another, and the browser only
   * offers WebAuthn on a secure context — `http://localhost` counts, a plain-http LAN address does not.
   */
  get WEBAUTHN_RP_ID(): string {
    return Bun.env.WEBAUTHN_RP_ID ?? "localhost";
  }

  get WEBAUTHN_RP_NAME(): string {
    return Bun.env.WEBAUTHN_RP_NAME ?? "Manga Reader";
  }

  /** Where the browser thinks it is; must match exactly, scheme and port included. */
  get WEBAUTHN_ORIGIN(): string {
    return Bun.env.WEBAUTHN_ORIGIN ?? `http://localhost:${this.PORT}`;
  }

  /** Unix socket path — when set the server binds here instead of TCP. */
  get SOCKET_PATH(): string | undefined { return Bun.env.SOCKET_PATH || undefined; }

  // ── Database ─────────────────────────────────────────────────────────────

  get DATABASE_URL(): string {
    return Bun.env.DATABASE_URL ?? `${this.DATA_DIR}/ocr.db`;
  }

  // ── Lettering ────────────────────────────────────────────────────────────

  /** Installed fonts: TrueType or OpenType files put here can be chosen for a lettering style, beside Anime Ace. */
  get FONTS_DIR(): string {
    return Bun.env.FONTS_DIR ?? `${this.DATA_DIR}/fonts`;
  }

  // ── Model directories ────────────────────────────────────────────────────

  get OCR_MODELS_DIR(): string {
    return Bun.env.OCR_MODELS_DIR ?? `${this.DATA_DIR}/models/${OCR_ENGINES[runtime.OCR_ENGINE].folder}`;
  }
  get TRANSLATE_MODELS_DIR(): string { return Bun.env.TRANSLATE_MODELS_DIR ?? `${this.DATA_DIR}/models/translate`; }
  get INPAINT_MODELS_DIR(): string { return Bun.env.INPAINT_MODELS_DIR ?? `${this.DATA_DIR}/models/inpaint`; }
  get BUBBLE_MODELS_DIR(): string { return Bun.env.BUBBLE_MODELS_DIR ?? `${this.DATA_DIR}/models/bubble`; }
  get TEXT_SEG_MODELS_DIR(): string { return Bun.env.TEXT_SEG_MODELS_DIR ?? `${this.DATA_DIR}/models/textseg`; }
  get LLM_MODELS_DIR(): string { return Bun.env.LLM_MODELS_DIR ?? `${this.DATA_DIR}/models/llm`; }
  /** Holds a folder per llama.cpp build. A program rather than a model, so it isn't among them. */
  get LLAMA_DIR(): string { return Bun.env.LLAMA_DIR ?? `${this.DATA_DIR}/llama`; }
  get DICT_DIR(): string { return Bun.env.DICT_DIR ?? `${this.DATA_DIR}/models/jdict`; }
  /** Official jitendex.org download link — always redirects to the newest build. */
  get JITENDEX_ZIP_URL(): string {
    return Bun.env.JITENDEX_ZIP_URL
      || "https://github.com/stephenmk/stephenmk.github.io/releases/latest/download/jitendex-yomitan.zip";
  }
  /** Where an admin's "check for updates" asks which Jitendex release is the newest (GitHub's API for that repository). */
  get JITENDEX_RELEASE_API(): string {
    return Bun.env.JITENDEX_RELEASE_API
      || "https://api.github.com/repos/stephenmk/stephenmk.github.io/releases/latest";
  }
  /** kuromoji IPADIC tokenizer dictionary (used by /analyze). */
  get KUROMOJI_DICT_DIR(): string { return Bun.env.KUROMOJI_DICT_DIR ?? `${this.DATA_DIR}/models/kuromoji`; }
  /** Base URL serving the kuromoji *.dat.gz files; pinned to the installed @patdx/kuromoji version. */
  get KUROMOJI_DICT_URL(): string {
    return Bun.env.KUROMOJI_DICT_URL || "https://cdn.jsdelivr.net/npm/@patdx/kuromoji@1.0.4/dict";
  }

  // ── Model repos ──────────────────────────────────────────────────────────

  /** Where Hugging Face is, under the name its own tools use: a mirror can be named here. */
  get HF_ENDPOINT(): string { return (Bun.env.HF_ENDPOINT || "https://huggingface.co").replace(/\/+$/, ""); }

  // Each *_MODEL_REVISION is the commit, tag or branch its repo is downloaded at. The default repos are pinned to what
  // the server was checked with (shared/model-pins.ts); a repo of your own follows `main` unless you name a revision.

  // The OCR reader is chosen in Settings (OCR_ENGINE there). These replace that reader's repo, revision or files: an
  // expert's choice, which must be files of the reader chosen.
  get OCR_MODEL_REPO(): string { return Bun.env.OCR_MODEL_REPO ?? OCR_ENGINES[runtime.OCR_ENGINE].repo; }
  get OCR_MODEL_REVISION(): string { return Bun.env.OCR_MODEL_REVISION || defaultRevision(this.OCR_MODEL_REPO); }
  get OCR_MODEL_FILES(): string[] { return Bun.env.OCR_MODEL_FILES?.split(",") ?? [...OCR_ENGINES[runtime.OCR_ENGINE].files]; }

  get TRANSLATE_MODEL_REPO(): string { return Bun.env.TRANSLATE_MODEL_REPO ?? "Xenova/opus-mt-ja-en"; }
  get TRANSLATE_MODEL_REVISION(): string { return Bun.env.TRANSLATE_MODEL_REVISION || defaultRevision(this.TRANSLATE_MODEL_REPO); }
  get TRANSLATE_MODEL_FILES(): string[] {
    return (Bun.env.TRANSLATE_MODEL_FILES ?? "onnx/encoder_model.onnx,onnx/decoder_model.onnx,tokenizer.json").split(",");
  }

  /** Manga-finetuned LaMa with dynamic input size (generic Carve/LaMa-ONNX leaves blocks on manga). */
  get INPAINT_MODEL_REPO(): string { return Bun.env.INPAINT_MODEL_REPO ?? "ogkalu/lama-manga-onnx-dynamic"; }
  get INPAINT_MODEL_REVISION(): string { return Bun.env.INPAINT_MODEL_REVISION || defaultRevision(this.INPAINT_MODEL_REPO); }
  get INPAINT_MODEL_FILES(): string[] {
    return (Bun.env.INPAINT_MODEL_FILES ?? "lama-manga-dynamic.onnx").split(",");
  }

  get BUBBLE_MODEL_REPO(): string { return Bun.env.BUBBLE_MODEL_REPO ?? "ogkalu/comic-text-and-bubble-detector"; }
  get BUBBLE_MODEL_REVISION(): string { return Bun.env.BUBBLE_MODEL_REVISION || defaultRevision(this.BUBBLE_MODEL_REPO); }
  get BUBBLE_MODEL_FILES(): string[] {
    return (Bun.env.BUBBLE_MODEL_FILES ?? "detector-v4-s_int8.onnx").split(",");
  }

  get TEXT_SEG_MODEL_REPO(): string { return Bun.env.TEXT_SEG_MODEL_REPO ?? "zyddnys/manga-image-translator"; }
  /** Where the detector is really downloaded from: a release file, not the repo named above. */
  get TEXT_SEG_MODEL_URL(): string { return Bun.env.TEXT_SEG_MODEL_URL || TEXT_SEG_RELEASE.url; }
  /** What that file must hash to. Another URL's file isn't checked unless its hash is given here. */
  get TEXT_SEG_MODEL_SHA256(): string | undefined {
    if (Bun.env.TEXT_SEG_MODEL_SHA256) return Bun.env.TEXT_SEG_MODEL_SHA256.toLowerCase();
    return this.TEXT_SEG_MODEL_URL === TEXT_SEG_RELEASE.url ? TEXT_SEG_RELEASE.sha256 : undefined;
  }
  get TEXT_SEG_MODEL_FILES(): string[] {
    return (Bun.env.TEXT_SEG_MODEL_FILES ?? "comictextdetector.pt.onnx").split(",");
  }

  // ── Debug ────────────────────────────────────────────────────────────────

  /** When true, saves each OCR input image to ./data/debug/ocr/ for inspection. */
  get OCR_DEBUG(): boolean { return Bun.env.OCR_DEBUG === "true"; }
}

export const env = EnvConfig.getInstance();
