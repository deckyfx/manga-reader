/**
 * The setup's questions as data: the choices offered, what makes an answer acceptable, and what the answers become.
 * The terminal (`commands/setup.ts`) and the browser wizard (`setup/wizard-server.ts`) both ask through this, so the two
 * can't drift into accepting different things.
 *
 * The answers become two things. Where the server listens is a boot setting, written to the settings file. Everything
 * else — the reader, the translator and its keys, the models switched on, the sound-effect level — is a runtime setting,
 * kept in Settings (`server_settings`) and checked by the very rules Settings checks with (`settingProblem`), through
 * the same save (`saveRuntimeSettings`), once the database exists.
 */
import { settingProblem, normalisedSetting, type RuntimeSettingName, type SettingChanges } from "@/runtime-config";
import { DEFAULT_LLM_MODEL, DEFAULT_OCR_ENGINE, LLM_MODELS, OCR_ENGINES, type OcrEngineName } from "@/shared/model-pins";
import { DEFAULT_SFX_LEVEL, SFX_LEVEL_LABELS, SFX_LEVELS } from "@/shared/sfx-level";
import type { Settings } from "@/setup/settings-file";

/** A choice as both askers show it. */
export interface Choice<T extends string> {
  value: T;
  label: string;
  hint: string;
}

/** The translators a first run can pick. `auto` is offered too, for a server with more than one set up. */
export type TranslatorChoice = "local" | "deepl" | "sugoi" | "llm" | "auto";

export const TRANSLATOR_CHOICES: readonly Choice<TranslatorChoice>[] = [
  { value: "local", label: "The built-in model", hint: "needs nothing: downloaded on first run, and nothing leaves this machine" },
  { value: "deepl", label: "DeepL", hint: "needs a DeepL API key; best general prose" },
  { value: "sugoi", label: "A Sugoi server of your own", hint: "needs its address; tuned for fiction, research use only" },
  {
    value: "llm",
    label: "A language model",
    hint: "keeps to the story so far; on this machine (about 6 GB to download, 7 GB of memory while it works) or a server's address",
  },
  { value: "auto", label: "Whichever is set up", hint: "Sugoi when its address is given, else DeepL when its key is, else the built-in model" },
];

const formatSize = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

export const OCR_CHOICES: readonly Choice<OcrEngineName>[] = (Object.keys(OCR_ENGINES) as OcrEngineName[]).map((value) => ({
  value,
  label: OCR_ENGINES[value].name,
  hint: `${OCR_ENGINES[value].hint}; about ${formatSize(OCR_ENGINES[value].bytes)}`,
}));

/** The catalogue's models, for the server's own language model. */
export const LLM_MODEL_CHOICES: readonly Choice<string>[] = Object.entries(LLM_MODELS).map(([value, model]) => ({
  value,
  label: model.name,
  hint: `${model.description} ${formatSize(model.bytes)} to download, when it is first needed.`,
}));

export const SFX_CHOICES: readonly Choice<string>[] = SFX_LEVELS.map((value) => ({ value, label: SFX_LEVEL_LABELS[value].label, hint: SFX_LEVEL_LABELS[value].hint }));

/** The models that can be switched on and off, as the setup offers them, with what each is for. */
export const MODEL_SWITCHES = [
  { part: "ocr", name: "OCR_MODEL_ENABLED", label: "Text reader (OCR)", hint: "reads the Japanese; nearly everything needs it", on: true },
  { part: "translate", name: "TRANSLATE_MODEL_ENABLED", label: "Built-in translator", hint: "about 430 MB; needed when it is the translator", on: true },
  { part: "dictionary", name: "DICT_MODEL_ENABLED", label: "Dictionary", hint: "about 90 MB; word lookups, and notes for the language model", on: true },
  { part: "text_seg", name: "TEXT_SEG_MODEL_ENABLED", label: "Text detector", hint: "about 95 MB; finds the lettering on a whole page", on: true },
  { part: "inpaint", name: "INPAINT_MODEL_ENABLED", label: "Cleaner (LaMa)", hint: "about 210 MB; redraws the art under lettering", on: true },
  { part: "bubble", name: "BUBBLE_MODEL_ENABLED", label: "Bubble detector", hint: "about 11 MB; groups lettering by bubble", on: true },
] as const satisfies readonly { part: string; name: RuntimeSettingName; label: string; hint: string; on: boolean }[];

export type ModelSwitch = (typeof MODEL_SWITCHES)[number]["part"];

export const DEFAULT_PORT = "3579";

/** The settings the listening answers decide, so an environment that already sets one can be pointed out. */
export const ANSWERED_SETTINGS = ["PORT", "HOST"] as const;
export const DEFAULT_SUGOI_URL = "http://127.0.0.1:14366";
export { DEFAULT_LLM_MODEL, DEFAULT_OCR_ENGINE, DEFAULT_SFX_LEVEL };

/** What the questions collect, before it becomes settings. */
export interface SetupAnswers {
  /** Absent when the environment already says where to listen (as a container's does). */
  port?: string;
  /** Whether other devices may reach it. Absent when the environment already sets HOST. */
  reachable?: boolean;
  ocr: string;
  translator: string;
  /** Each optional, unless the translator chosen needs it. */
  deeplKey?: string;
  sugoiUrl?: string;
  /** A language-model server elsewhere: its address, the model to ask for there, and a key, all optional. */
  llmUrl?: string;
  llmModel?: string;
  llmKey?: string;
  /** Which of the catalogue's models the server runs itself. */
  llmLocalModel?: string;
  /** Which models are switched on; one not named keeps its default. */
  models?: Partial<Record<ModelSwitch, boolean>>;
  /** How many sound effects a page's cleaning removes. */
  sfxLevel?: string;
}

/** The answers' own field for each runtime setting, so a problem is said beside the question that caused it. */
const FIELDS: Partial<Record<RuntimeSettingName, keyof SetupAnswers>> = {
  OCR_ENGINE: "ocr",
  PREFERRED_TRANSLATION_ENGINE: "translator",
  DEEPL_API_KEY: "deeplKey",
  SUGOI_URL: "sugoiUrl",
  LLM_URL: "llmUrl",
  LLM_MODEL: "llmModel",
  LLM_API_KEY: "llmKey",
  LLM_LOCAL_MODEL: "llmLocalModel",
  SFX_LEVEL: "sfxLevel",
};

/** Which step of the wizard asks each answer, for a problem the server finds after the page moved on. */
export const ANSWER_STEPS: Record<string, number> = {
  username: 1, password: 1, port: 1, reachable: 1,
  ocr: 2,
  translator: 3, deeplKey: 3, sugoiUrl: 3, llmUrl: 3, llmModel: 3, llmKey: 3, llmLocalModel: 3,
  models: 4, sfxLevel: 4,
};

/** What is wrong with a port, or undefined. */
export function portProblem(value: string | undefined): string | undefined {
  const port = Number(value);
  if (!value?.trim() || !Number.isInteger(port) || port < 1 || port > 65535) return "A port is a whole number between 1 and 65535.";
  return undefined;
}

/** What is wrong with a DeepL key the chosen translator needs, or undefined. */
export function deeplKeyProblem(value: string | undefined): string | undefined {
  if (!value?.trim()) return "A key is needed to use DeepL.";
  return settingProblem("DEEPL_API_KEY", normalisedSetting("DEEPL_API_KEY", value));
}

/** What is wrong with a Sugoi server's address the chosen translator needs, or undefined. */
export function sugoiUrlProblem(value: string | undefined): string | undefined {
  if (!value?.trim()) return `An address is needed to use Sugoi — try something like ${DEFAULT_SUGOI_URL}`;
  return settingProblem("SUGOI_URL", normalisedSetting("SUGOI_URL", value));
}

/** What is wrong with an optional answer for a runtime setting (empty is fine), or undefined. */
export const optionalProblem = (name: RuntimeSettingName, value: string | undefined): string | undefined =>
  value?.trim() ? settingProblem(name, normalisedSetting(name, value)) : undefined;

const isTranslator = (value: string): value is TranslatorChoice => TRANSLATOR_CHOICES.some((choice) => choice.value === value);

/**
 * The answers' problems by question (empty when there are none), the boot settings for the settings file, and the
 * runtime settings for Settings.
 */
export function settingsFromAnswers(answers: SetupAnswers): { settings: Settings; choices: SettingChanges; problems: Record<string, string> } {
  const problems: Record<string, string> = {};
  const settings: Settings = {};
  const choices: SettingChanges = {};

  if (answers.port !== undefined) {
    const problem = portProblem(answers.port);
    if (problem) problems.port = problem;
    else settings.PORT = String(Number(answers.port));
  }
  if (answers.reachable !== undefined) settings.HOST = answers.reachable ? "0.0.0.0" : "127.0.0.1";

  // Every runtime answer is checked by Settings' own rule; an empty optional one is left out, not stored empty
  const offer = (name: RuntimeSettingName, value: string | undefined): void => {
    const field = FIELDS[name] ?? name;
    if (!value?.trim()) return;
    const problem = settingProblem(name, normalisedSetting(name, value));
    if (problem) problems[field] = problem;
    else choices[name] = normalisedSetting(name, value);
  };

  if (Object.hasOwn(OCR_ENGINES, answers.ocr)) choices.OCR_ENGINE = answers.ocr;
  else problems.ocr = "Choose one of the OCR readers offered.";

  if (!isTranslator(answers.translator)) problems.translator = "Choose one of the translators offered.";
  else choices.PREFERRED_TRANSLATION_ENGINE = answers.translator;

  offer("DEEPL_API_KEY", answers.deeplKey);
  offer("SUGOI_URL", answers.sugoiUrl);
  offer("LLM_URL", answers.llmUrl);
  offer("LLM_MODEL", answers.llmModel);
  offer("LLM_API_KEY", answers.llmKey);
  offer("LLM_LOCAL_MODEL", answers.llmLocalModel);
  offer("SFX_LEVEL", answers.sfxLevel);
  // What the chosen translator can't do without
  if (answers.translator === "deepl" && !problems.deeplKey) {
    const problem = deeplKeyProblem(answers.deeplKey);
    if (problem) problems.deeplKey = problem;
  }
  if (answers.translator === "sugoi" && !problems.sugoiUrl) {
    const problem = sugoiUrlProblem(answers.sugoiUrl);
    if (problem) problems.sugoiUrl = problem;
  }

  for (const model of MODEL_SWITCHES) {
    const wanted = answers.models?.[model.part];
    choices[model.name] = String(typeof wanted === "boolean" ? wanted : model.on);
  }
  return { settings, choices, problems };
}
