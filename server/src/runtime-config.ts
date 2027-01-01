/**
 * The settings an admin changes while the server runs: engines, keys, addresses, timeouts, which models are switched on.
 *
 * They live in one place only, the `server_settings` table, written by an admin in Settings and by the setup's answers,
 * through one path (stores/runtime-store.ts) that checks them the same way and seals the secrets. The environment has no
 * say in them: what has to be known before the database opens (where to listen, the data folder) and an expert's
 * override of a model's repo or files stay in env.ts, and everything here is changed in Settings. A line for one of these
 * left in `.env` or `settings.env` by an older version is not read; `--doctor` points it out.
 *
 * This module holds what the store last read, in memory, and the rules a value must meet. Nothing here touches the
 * database, the logger or the disk: `--doctor` and the setup use it before either exists.
 */
import { DEFAULT_LLM_MODEL, DEFAULT_OCR_ENGINE, LLM_MODELS, OCR_ENGINES, type OcrEngineName } from "@/shared/model-pins";
import { DEFAULT_SFX_LEVEL, isSfxLevel, SFX_LEVELS, type SfxLevel } from "@/shared/sfx-level";
import { issuerProblem } from "@/lib/oidc-issuer";

/** What the sign-in screen's button says when nobody has said otherwise. */
export const DEFAULT_OIDC_BUTTON_TEXT = "Login with OIDC";
/** The longest a button's text may be: it is one button, not a paragraph. */
export const OIDC_BUTTON_TEXT_MAX = 60;

/** The engines a request may ask for, and the ones an admin may choose between. */
export const TRANSLATION_ENGINES = ["auto", "local", "deepl", "sugoi", "llm"] as const;
export type TranslationEngineChoice = (typeof TRANSLATION_ENGINES)[number];

/** What a setting holds, which decides how a new value is checked. */
export type SettingKind =
  | { type: "secret" }
  | { type: "url"; example: string }
  | { type: "text" }
  | { type: "number"; min: number; max: number; integer?: boolean }
  | { type: "choice"; choices: readonly string[] }
  | { type: "boolean" };

interface Spec {
  /** Its row in `server_settings`. */
  key: string;
  kind: SettingKind;
  /** What it is without a row, as text. "" for none. */
  fallback: string;
}

/** A request's time limit, in milliseconds: a second to an hour. */
const timeout: SettingKind = { type: "number", min: 1_000, max: 3_600_000, integer: true };

/**
 * Every runtime setting, by the name it had in the environment, which the docs and the logs still use. The rows of
 * the two that were runtime choices before this list (`translation_engine`, `sfx_level`) keep their keys, so a choice an
 * admin already made survives.
 */
export const RUNTIME_SETTINGS = {
  PREFERRED_TRANSLATION_ENGINE: { key: "translation_engine", kind: { type: "choice", choices: TRANSLATION_ENGINES }, fallback: "auto" },
  SFX_LEVEL: { key: "sfx_level", kind: { type: "choice", choices: SFX_LEVELS }, fallback: DEFAULT_SFX_LEVEL },
  DEEPL_API_KEY: { key: "deepl_api_key", kind: { type: "secret" }, fallback: "" },
  SUGOI_URL: { key: "sugoi_url", kind: { type: "url", example: "http://127.0.0.1:14366" }, fallback: "" },
  SUGOI_TIMEOUT_MS: { key: "sugoi_timeout_ms", kind: timeout, fallback: "30000" },
  LLM_URL: { key: "llm_url", kind: { type: "url", example: "http://127.0.0.1:11434/v1" }, fallback: "" },
  LLM_MODEL: { key: "llm_model", kind: { type: "text" }, fallback: "" },
  LLM_API_KEY: { key: "llm_api_key", kind: { type: "secret" }, fallback: "" },
  LLM_LOCAL_MODEL: { key: "llm_local_model", kind: { type: "choice", choices: Object.keys(LLM_MODELS) }, fallback: DEFAULT_LLM_MODEL },
  LLM_TIMEOUT_MS: { key: "llm_timeout_ms", kind: timeout, fallback: "300000" },
  LLM_IDLE_MINUTES: { key: "llm_idle_minutes", kind: { type: "number", min: 1, max: 24 * 60 }, fallback: "10" },
  MODEL_IDLE_MINUTES: { key: "model_idle_minutes", kind: { type: "number", min: 0, max: 24 * 60 }, fallback: "10" },
  OCR_ENGINE: { key: "ocr_engine", kind: { type: "choice", choices: Object.keys(OCR_ENGINES) }, fallback: DEFAULT_OCR_ENGINE },
  OCR_MODEL_ENABLED: { key: "ocr_model_enabled", kind: { type: "boolean" }, fallback: "true" },
  TRANSLATE_MODEL_ENABLED: { key: "translate_model_enabled", kind: { type: "boolean" }, fallback: "true" },
  TEXT_SEG_MODEL_ENABLED: { key: "text_seg_model_enabled", kind: { type: "boolean" }, fallback: "false" },
  INPAINT_MODEL_ENABLED: { key: "inpaint_model_enabled", kind: { type: "boolean" }, fallback: "false" },
  BUBBLE_MODEL_ENABLED: { key: "bubble_model_enabled", kind: { type: "boolean" }, fallback: "false" },
  DICT_MODEL_ENABLED: { key: "dict_model_enabled", kind: { type: "boolean" }, fallback: "true" },
  // Sign-in with an OpenID Connect provider (services/oidc-settings.ts): offered only once a test with these has worked
  OIDC_ENABLED: { key: "oidc_enabled", kind: { type: "boolean" }, fallback: "false" },
  OIDC_ISSUER: { key: "oidc_issuer", kind: { type: "text" }, fallback: "" },
  OIDC_CLIENT_ID: { key: "oidc_client_id", kind: { type: "text" }, fallback: "" },
  OIDC_CLIENT_SECRET: { key: "oidc_client_secret", kind: { type: "secret" }, fallback: "" },
  OIDC_BUTTON_TEXT: { key: "oidc_button_text", kind: { type: "text" }, fallback: DEFAULT_OIDC_BUTTON_TEXT },
  /**
   * Signing in with the provider only: no account signs in with its password while the provider is usable. Switching
   * the provider off, or changing its issuer, client or secret, switches this off in the same write (it is switched on
   * again only through the check that the admin is linked); `--allow-passwords` switches it off from the command line,
   * for a provider that is down.
   */
  OIDC_ONLY: { key: "oidc_only", kind: { type: "boolean" }, fallback: "false" },
} as const satisfies Record<string, Spec>;

export type RuntimeSettingName = keyof typeof RUNTIME_SETTINGS;
export const RUNTIME_SETTING_NAMES = Object.keys(RUNTIME_SETTINGS) as RuntimeSettingName[];
export const isRuntimeSettingName = (name: string): name is RuntimeSettingName => Object.hasOwn(RUNTIME_SETTINGS, name);

/** Changes to settings, by name: a value sets it, "" clears it (to none, or to the default). */
export type SettingChanges = Partial<Record<RuntimeSettingName, string>>;

/** The settings never sent back whole: Settings shows whether one is set and its last four characters. */
export const isSecret = (name: RuntimeSettingName): boolean => RUNTIME_SETTINGS[name].kind.type === "secret";

/** What the store last read or wrote, opened (secrets unsealed). A name without an entry has no row. */
const stored = new Map<RuntimeSettingName, string>();

/**
 * Sets what the server holds in memory, without writing it: for the store, which writes first, and for the tests, which
 * stand a setting up without a database row. `undefined` forgets it.
 */
export function holdSetting(name: RuntimeSettingName, value: string | undefined): void {
  if ((value === undefined ? stored.has(name) : stored.get(name) !== value)) settingsChanges += 1;
  if (value === undefined) stored.delete(name);
  else stored.set(name, value);
}

/** How many times a setting has changed since the start; every change goes through {@link holdSetting}. */
let settingsChanges = 0;

/**
 * A number that moves whenever a setting changes. Work that reads settings at two times — a translation cached under
 * the model it was keyed with, done by the model it ran with — compares it before and after, and keeps nothing when it
 * moved: a change and a change back leave the settings as they were, but not this.
 */
export const settingsGeneration = (): number => settingsChanges;

/** What a setting's row holds, opened; undefined without one. */
export const heldSetting = (name: RuntimeSettingName): string | undefined => stored.get(name);

/** Whether a setting has a row of its own, or is at its default. */
export const settingSource = (name: RuntimeSettingName): "settings" | "default" => (stored.has(name) ? "settings" : "default");

/** A setting as text: its row's, else its default. "" in a row means "none", as for a key that was cleared. */
export function settingText(name: RuntimeSettingName): string {
  const value = stored.get(name);
  return value === undefined || value === "" ? RUNTIME_SETTINGS[name].fallback : value;
}

/** Whether a value holds a control character: a line break, a tab, NUL. Nothing a key or an address has. */
// eslint-disable-next-line no-control-regex -- finding control characters is the point
export const hasControl = (value: string): boolean => /[\u0000-\u001f\u007f]/.test(value);

/** What is wrong with the address of a server to call, or undefined. */
export function urlProblem(value: string, example = "http://127.0.0.1:14366"): string | undefined {
  // The URL parser drops tabs and line breaks rather than refusing them, so they are looked for first
  if (hasControl(value)) return `An address is one line, with no tabs — try something like ${example}`;
  try {
    // "localhost:14366" parses too, with "localhost:" as its scheme: only http and https reach a server
    const { protocol } = new URL(value);
    if (protocol === "http:" || protocol === "https:") return undefined;
  } catch {
    // Not an address at all: said below
  }
  return `That isn't an http(s) address — try something like ${example}`;
}

/** What people call each setting, for the problems said back to them. */
const LABELS: Partial<Record<RuntimeSettingName, string>> = {
  DEEPL_API_KEY: "A DeepL key",
  LLM_API_KEY: "An API key",
  LLM_MODEL: "A model name",
  OIDC_CLIENT_ID: "A client ID",
  OIDC_CLIENT_SECRET: "A client secret",
  OIDC_BUTTON_TEXT: "The button's text",
};

/**
 * What is wrong with a new value for a setting, or undefined. "" is always acceptable: it clears the setting (to none
 * for a key or an address, to the default for the rest). The one check for Settings and the setup alike.
 */
export function settingProblem(name: RuntimeSettingName, value: string): string | undefined {
  if (value === "") return undefined;
  const kind: SettingKind = RUNTIME_SETTINGS[name].kind;
  const label = LABELS[name] ?? name;
  // Kept as typed rather than as an address is (no trailing slash taken off): it is compared with the provider's own name
  if (name === "OIDC_ISSUER") return hasControl(value) ? "An address is one line, with no tabs." : issuerProblem(value.trim());
  if (name === "OIDC_BUTTON_TEXT" && value.trim().length > OIDC_BUTTON_TEXT_MAX) return `${label} is at most ${OIDC_BUTTON_TEXT_MAX} characters.`;
  switch (kind.type) {
    case "secret":
    case "text":
      if (hasControl(value)) return `${label} is letters, digits and punctuation, on one line.`;
      return value.length > 1_000 ? `${label} is too long.` : undefined;
    case "url":
      return urlProblem(value, kind.example);
    case "number": {
      const number = Number(value);
      if (!Number.isFinite(number) || (kind.integer && !Number.isInteger(number))) return `${name} must be a ${kind.integer ? "whole " : ""}number.`;
      return number < kind.min || number > kind.max ? `${name} must be between ${kind.min} and ${kind.max}.` : undefined;
    }
    case "choice":
      return kind.choices.includes(value) ? undefined : `${name} must be one of: ${kind.choices.join(", ")}.`;
    case "boolean":
      return value === "true" || value === "false" ? undefined : `${name} must be true or false.`;
  }
}

/**
 * A value as it is kept: trimmed, an address without its trailing slashes, a number as JavaScript writes it. So the
 * setup and Settings store the same text for the same answer.
 */
export function normalisedSetting(name: RuntimeSettingName, value: string): string {
  const trimmed = value.trim();
  const kind: SettingKind = RUNTIME_SETTINGS[name].kind;
  if (kind.type === "url") return trimmed.replace(/\/+$/, "");
  if (kind.type === "number" && trimmed !== "") return String(Number(trimmed));
  return trimmed;
}

/** How a secret is shown: whether there is one, and its last four characters. Never more. */
export function secretHint(value: string): { set: boolean; last4: string | null } {
  if (!value) return { set: false, last4: null };
  // A short value would be given away whole, or nearly, by its last four
  return { set: true, last4: value.length >= 12 ? value.slice(-4) : null };
}

const number = (name: RuntimeSettingName): number => {
  const value = Number(settingText(name));
  return Number.isFinite(value) ? value : Number(RUNTIME_SETTINGS[name].fallback);
};
const flag = (name: RuntimeSettingName): boolean => settingText(name) === "true";

/** The runtime settings, typed, as the server uses them now. Read at each use, so a change takes effect at once. */
export const runtime = {
  get PREFERRED_TRANSLATION_ENGINE(): TranslationEngineChoice {
    const v = settingText("PREFERRED_TRANSLATION_ENGINE");
    return (TRANSLATION_ENGINES as readonly string[]).includes(v) ? (v as TranslationEngineChoice) : "auto";
  },
  get SFX_LEVEL(): SfxLevel {
    const level = settingText("SFX_LEVEL");
    return isSfxLevel(level) ? level : DEFAULT_SFX_LEVEL;
  },
  get DEEPL_API_KEY(): string { return settingText("DEEPL_API_KEY"); },
  /** A self-hosted Sugoi translation server (tools/sugoi/ sets one up), e.g. http://127.0.0.1:14366. "" for none. */
  get SUGOI_URL(): string { return settingText("SUGOI_URL"); },
  /** How long one Sugoi request may take. */
  get SUGOI_TIMEOUT_MS(): number { return number("SUGOI_TIMEOUT_MS"); },
  /**
   * A language model somebody else runs: the base address of an OpenAI-compatible API, the part before
   * `/chat/completions` (http://127.0.0.1:11434/v1 for Ollama). "" means the server runs its own.
   */
  get LLM_URL(): string { return settingText("LLM_URL").replace(/\/+$/, ""); },
  /** Which model to ask for there. Most servers need it; one that has a single model doesn't. */
  get LLM_MODEL(): string { return settingText("LLM_MODEL"); },
  get LLM_API_KEY(): string { return settingText("LLM_API_KEY"); },
  /** Which entry of the catalogue (shared/model-pins.ts) the server runs itself. */
  get LLM_LOCAL_MODEL(): string {
    const id = settingText("LLM_LOCAL_MODEL");
    return Object.hasOwn(LLM_MODELS, id) ? id : DEFAULT_LLM_MODEL;
  },
  /** How long one page may take. Long by default: without a GPU the model writes a few words a second. */
  get LLM_TIMEOUT_MS(): number { return number("LLM_TIMEOUT_MS"); },
  /** How long the server's own language model stays in memory with nothing to translate. */
  get LLM_IDLE_MINUTES(): number { return number("LLM_IDLE_MINUTES"); },
  /** How long the other models stay in memory with nothing to do; 0 keeps a model once it is loaded. */
  get MODEL_IDLE_MINUTES(): number { return number("MODEL_IDLE_MINUTES"); },
  get OCR_ENGINE(): OcrEngineName {
    const name = settingText("OCR_ENGINE");
    return Object.hasOwn(OCR_ENGINES, name) ? (name as OcrEngineName) : DEFAULT_OCR_ENGINE;
  },
  get OCR_MODEL_ENABLED(): boolean { return flag("OCR_MODEL_ENABLED"); },
  get TRANSLATE_MODEL_ENABLED(): boolean { return flag("TRANSLATE_MODEL_ENABLED"); },
  get TEXT_SEG_MODEL_ENABLED(): boolean { return flag("TEXT_SEG_MODEL_ENABLED"); },
  get INPAINT_MODEL_ENABLED(): boolean { return flag("INPAINT_MODEL_ENABLED"); },
  get BUBBLE_MODEL_ENABLED(): boolean { return flag("BUBBLE_MODEL_ENABLED"); },
  get DICT_MODEL_ENABLED(): boolean { return flag("DICT_MODEL_ENABLED"); },
  get OIDC_ENABLED(): boolean { return flag("OIDC_ENABLED"); },
  /** The provider's name for itself, as its discovery document gives it: https://id.example.com. "" for none. */
  get OIDC_ISSUER(): string { return settingText("OIDC_ISSUER"); },
  get OIDC_CLIENT_ID(): string { return settingText("OIDC_CLIENT_ID"); },
  /** "" for a public client, which PKCE alone proves. */
  get OIDC_CLIENT_SECRET(): string { return settingText("OIDC_CLIENT_SECRET"); },
  get OIDC_BUTTON_TEXT(): string { return settingText("OIDC_BUTTON_TEXT") || DEFAULT_OIDC_BUTTON_TEXT; },
  /** Whether it is asked to sign people in with the provider only (`passwordsRefused` says whether it does now). */
  get OIDC_ONLY(): boolean { return flag("OIDC_ONLY"); },
};
