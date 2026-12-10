/**
 * The setup's questions as data: the choices offered, what makes an answer acceptable, and the settings the answers
 * become. The terminal (`commands/setup.ts`) and the browser wizard (`setup/wizard-server.ts`) both ask through this,
 * so the two can't drift into accepting different things.
 */
import { DEFAULT_OCR_ENGINE, OCR_ENGINES, type OcrEngineName } from "@/shared/model-pins";
import type { Settings } from "@/setup/settings-file";

/** A choice as both askers show it. */
export interface Choice<T extends string> {
  value: T;
  label: string;
  hint: string;
}

/** The translators a first run can pick. `auto` is left for people who edit the file. */
export type TranslatorChoice = "local" | "deepl" | "sugoi" | "llm";

export const TRANSLATOR_CHOICES: readonly Choice<TranslatorChoice>[] = [
  { value: "local", label: "The built-in model", hint: "downloaded on first run; nothing leaves this machine" },
  { value: "deepl", label: "DeepL", hint: "needs an API key; best general prose" },
  { value: "sugoi", label: "A Sugoi server of your own", hint: "needs its address; tuned for fiction, research use only" },
  { value: "llm", label: "A language model on this machine", hint: "keeps to the story so far; about 6 GB to download, and 7 GB of memory while it works" },
];

export const OCR_CHOICES: readonly Choice<OcrEngineName>[] = [
  { value: "hayai", label: "Hayai", hint: "the default; gets the most kanji right, and is faster than Baberu" },
  { value: "baberu", label: "Baberu", hint: "a smaller download, and less memory" },
  { value: "manga-ocr", label: "Manga-OCR", hint: "the older, widely used model" },
];

export const DEFAULT_PORT = "3579";

/** The settings the answers beyond listening decide, so an environment that already sets one can be pointed out. */
export const ANSWERED_SETTINGS = [
  "OCR_ENGINE",
  "PREFERRED_TRANSLATION_ENGINE",
  "DEEPL_API_KEY",
  "SUGOI_URL",
  "TEXT_SEG_MODEL_ENABLED",
  "INPAINT_MODEL_ENABLED",
  "BUBBLE_MODEL_ENABLED",
] as const;
export const DEFAULT_SUGOI_URL = "http://127.0.0.1:14366";
export { DEFAULT_OCR_ENGINE };

/** What the questions collect, before it becomes settings. */
export interface SetupAnswers {
  /** Absent when the environment already says where to listen (as a container's does). */
  port?: string;
  /** Whether other devices may reach it. Absent when the environment already sets HOST. */
  reachable?: boolean;
  ocr: string;
  translator: string;
  deeplKey?: string;
  sugoiUrl?: string;
  /** Text detection, cleaning and bubble detection: the three whole-page translation needs. */
  wholePages: boolean;
}

/** What is wrong with a port, or undefined. */
export function portProblem(value: string | undefined): string | undefined {
  const port = Number(value);
  if (!value?.trim() || !Number.isInteger(port) || port < 1 || port > 65535) return "A port is a whole number between 1 and 65535.";
  return undefined;
}

/**
 * Whether a value holds a control character (a line break, a tab, NUL): nothing a key or an address has, and a line
 * break would end its line in the settings file, letting what follows be read as a setting of its own.
 */
const hasControl = (value: string): boolean => /[\u0000-\u001f\u007f]/.test(value);

/** What is wrong with a DeepL key, or undefined. */
export function deeplKeyProblem(value: string | undefined): string | undefined {
  if (!value?.trim()) return "A key is needed to use DeepL.";
  if (hasControl(value.trim())) return "A DeepL key is letters, digits and punctuation, on one line.";
  return undefined;
}

/** What is wrong with a Sugoi server's address, or undefined. */
export function sugoiUrlProblem(value: string | undefined): string | undefined {
  // The URL parser drops tabs and line breaks rather than refusing them, so they are looked for first
  if (hasControl(value?.trim() ?? "")) return `An address is one line, with no tabs — try something like ${DEFAULT_SUGOI_URL}`;
  try {
    // "localhost:14366" parses too, with "localhost:" as its scheme: only http and https reach a server
    const { protocol } = new URL(value?.trim() ?? "");
    if (protocol === "http:" || protocol === "https:") return undefined;
  } catch {
    // Not an address at all: said below
  }
  return `That isn't an address — try something like ${DEFAULT_SUGOI_URL}`;
}

const isTranslator = (value: string): value is TranslatorChoice => TRANSLATOR_CHOICES.some((choice) => choice.value === value);
const isOcrEngine = (value: string): value is OcrEngineName => Object.hasOwn(OCR_ENGINES, value);

/** The answers' problems by question (empty when there are none), and the settings they make when there are none. */
export function settingsFromAnswers(answers: SetupAnswers): { settings: Settings; problems: Record<string, string> } {
  const problems: Record<string, string> = {};
  const settings: Settings = {};

  if (answers.port !== undefined) {
    const problem = portProblem(answers.port);
    if (problem) problems.port = problem;
    else settings.PORT = String(Number(answers.port));
  }
  if (answers.reachable !== undefined) settings.HOST = answers.reachable ? "0.0.0.0" : "127.0.0.1";

  if (isOcrEngine(answers.ocr)) settings.OCR_ENGINE = answers.ocr;
  else problems.ocr = "Choose one of the OCR readers offered.";

  if (!isTranslator(answers.translator)) {
    problems.translator = "Choose one of the translators offered.";
  } else {
    settings.PREFERRED_TRANSLATION_ENGINE = answers.translator;
    if (answers.translator === "deepl") {
      const problem = deeplKeyProblem(answers.deeplKey);
      if (problem) problems.deeplKey = problem;
      else settings.DEEPL_API_KEY = answers.deeplKey?.trim() ?? "";
    } else if (answers.translator === "sugoi") {
      const problem = sugoiUrlProblem(answers.sugoiUrl);
      if (problem) problems.sugoiUrl = problem;
      else settings.SUGOI_URL = answers.sugoiUrl?.trim() ?? "";
    }
  }

  const wanted = answers.wholePages ? "true" : "false";
  settings.TEXT_SEG_MODEL_ENABLED = wanted;
  settings.INPAINT_MODEL_ENABLED = wanted;
  settings.BUBBLE_MODEL_ENABLED = wanted;
  return { settings, problems };
}
