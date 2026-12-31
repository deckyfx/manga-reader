/**
 * The setup questions in a terminal, and the settings file they write.
 *
 * Only what someone must decide is asked, in the browser wizard's five steps, and everything has a default that works.
 * Where to listen goes to the settings file; the rest — reader, translator, keys, models, sound effects — is kept in
 * Settings (`server_settings`), where an admin changes it later. The questions are skipped entirely when nobody is watching — a service that starts at boot must come
 * up on its own, not wait at a prompt nobody will ever see (the browser wizard, `setup/wizard-server.ts`, is for that).
 * What is asked, and what makes an answer acceptable, is `setup/answers.ts`, shared with the wizard.
 */
import * as p from "@clack/prompts";
import { existsSync } from "node:fs";
import { passwordProblem, usernameProblem } from "@/shared/account-rules";
import { hashPassword } from "@/lib/password-hash";
import {
  DEFAULT_LLM_MODEL,
  DEFAULT_OCR_ENGINE,
  DEFAULT_PORT,
  DEFAULT_SFX_LEVEL,
  DEFAULT_SUGOI_URL,
  deeplKeyProblem,
  LLM_MODEL_CHOICES,
  MODEL_SWITCHES,
  OCR_CHOICES,
  optionalProblem,
  portProblem,
  settingsFromAnswers,
  SFX_CHOICES,
  sugoiUrlProblem,
  TRANSLATOR_CHOICES,
  type ModelSwitch,
  type SetupAnswers,
} from "@/setup/answers";
import type { SettingChanges } from "@/runtime-config";
import type { HeldAdmin } from "@/setup/pending-admin";
import { keepSetupChoices } from "@/setup/keep-choices";
import { envFilePath, quoteSetting, settingsTarget, writeSettingsFile, type Environment, type Settings, type SettingsTarget } from "@/setup/settings-file";

export { applySettings, type Settings } from "@/setup/settings-file";

/** Whether anybody is there to answer. */
export const interactive = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY);

/** The `.env` this run would read. */
export const envPath = (dir = process.cwd()): string => envFilePath(dir);

/** The listening settings the environment already gives, which the questions leave out: its answer would win anyway. */
export const fixedListening = (environment: Environment = Bun.env): string[] =>
  ["PORT", "HOST"].filter((name) => environment[name] !== undefined);

/** How a file is written: a `.env` beside the server, or the data folder's `settings.env`. */
export interface RenderOptions {
  kind?: SettingsTarget["kind"];
  /** Names the environment sets, written as a comment rather than a default the environment would override. */
  fixed?: readonly string[];
}

/**
 * The file, as text. Kept apart from the asking so it can be tested, and commented so the file explains itself to
 * whoever opens it next — usually the same person, months later.
 */
export function renderEnv(settings: Settings, options: RenderOptions = {}): string {
  const { kind = "env", fixed = [] } = options;
  const line = (name: string, fallback: string): string =>
    settings[name] === undefined && fixed.includes(name)
      ? `# ${name} is set by the environment, which wins over this file`
      : `${name}=${quoteSetting(settings[name] ?? fallback)}`;
  const lines = [
    "# manga-reader settings, written by the setup questions. Anything here can be edited by hand;",
    kind === "env"
      ? "# what is absent falls back to a default, and the environment wins over both."
      : "# what is absent falls back to a default. The environment, then a .env beside the server, win over this file.",
    "",
    "# Where to listen. 127.0.0.1 answers only this machine; 0.0.0.0 answers the network,",
    "# which over plain http sends passwords and keys across it in clear.",
    line("PORT", DEFAULT_PORT),
    line("HOST", "127.0.0.1"),
  ];
  // The data folder's own file is inside it, so it can't say where it is
  if (kind === "env") lines.push("", "# Everything the server keeps: database, models, pages, logs.", line("DATA_DIR", "./data"));
  lines.push(
    "",
    "# The reader, the translator and its keys, which models are switched on and how sound effects are cleaned",
    "# are not set here: they are kept in the database, and an admin changes them in Settings.",
    "",
  );
  return lines.join("\n");
}

/**
 * Writes the settings where this install keeps them, saying so if the file couldn't be made the owner's alone.
 *
 * Two environments, for two questions. `environment` is the one without `.env`'s own values (`startingEnvironment`):
 * what it sets is pinned over the file, so PORT and HOST it sets are written as comments. `effective` is the process as
 * the server runs it, `.env` included and its references expanded: the data folder is taken from there, because the
 * database is in it and the rewritten `.env` must still lead there — whether it came from the environment, from `.env`
 * itself, or from a `${ROOT}/library` Bun expanded, which is written as the path it became.
 */
export async function saveSettings(
  settings: Settings,
  target: SettingsTarget,
  environment: Environment = Bun.env,
  effective: Environment = Bun.env,
): Promise<void> {
  const written = target.kind === "env" && effective.DATA_DIR !== undefined ? { ...settings, DATA_DIR: effective.DATA_DIR } : settings;
  const narrowed = await writeSettingsFile(target.path, renderEnv(written, { kind: target.kind, fixed: fixedListening(environment) }));
  if (!narrowed) console.warn(`Could not restrict ${target.path} to your account — check its permissions if it holds a key.`);
}

/** A cancelled question cancels the lot: nothing is written. */
function keep<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) {
    p.cancel("Nothing was written. Run it again when you are ready, or start it as it is to use the defaults.");
    process.exit(0);
  }
  return value as Exclude<T, symbol>;
}

/** The steps, as the browser wizard numbers them, so the two feel the same. */
const STEPS = ["Admin account", "Reading", "Translation", "Models and cleaning", "Review"] as const;
const step = (n: number, title: string = STEPS[n - 1] ?? ""): void => p.log.step(`Step ${n} of ${STEPS.length}: ${title}`);

/** An optional answer: empty is fine, anything else must pass Settings' own check. */
const optional = (name: Parameters<typeof optionalProblem>[0]) => (value: string | undefined): string | undefined => optionalProblem(name, value);

/** Where to listen. The questions the environment already answers are skipped. */
async function askListening(environment: Environment, answers: SetupAnswers): Promise<void> {
  const fixed = fixedListening(environment);
  if (fixed.includes("PORT")) {
    p.log.info(`Listening on port ${environment.PORT}, as the environment says.`);
  } else {
    // What it listens on now (from .env, when this asks again) is the answer most likely wanted
    answers.port = keep(await p.text({ message: "Which port should it listen on?", initialValue: Bun.env.PORT ?? DEFAULT_PORT, validate: portProblem }));
  }

  if (fixed.includes("HOST")) {
    p.log.info(`Listening on ${environment.HOST}, as the environment says.`);
  } else {
    const everyInterface = Bun.env.HOST === "0.0.0.0" || Bun.env.HOST === "::";
    answers.reachable = keep(await p.confirm({ message: "Reach it from other devices on your network?", initialValue: everyInterface }));
    if (answers.reachable) {
      p.log.warn("Over plain http anyone on that network can read the passwords, session cookies and API keys that cross it. Put TLS in front of it before it matters.");
    }
  }
}

/** Steps 2 to 4: the reader, the translator and what it needs, the models and the sound effects. */
async function askChoices(answers: SetupAnswers): Promise<void> {
  step(2);
  answers.ocr = keep(await p.select({ message: "Which OCR reader?", initialValue: DEFAULT_OCR_ENGINE, options: [...OCR_CHOICES] }));

  step(3);
  answers.translator = keep(await p.select({ message: "Which translator?", initialValue: "local", options: [...TRANSLATOR_CHOICES] }));
  if (answers.translator === "deepl") {
    answers.deeplKey = keep(await p.password({ message: "DeepL API key (…:fx for a free key)", validate: deeplKeyProblem }));
  } else if (answers.translator === "sugoi") {
    answers.sugoiUrl = keep(await p.text({ message: "Where is the Sugoi server?", initialValue: DEFAULT_SUGOI_URL, validate: sugoiUrlProblem }));
  } else if (answers.translator === "llm") {
    const where = keep(await p.select({
      message: "Where does the language model run?",
      initialValue: "here",
      options: [
        { value: "here", label: "On this machine", hint: "downloaded when it is first needed, or from Settings" },
        { value: "elsewhere", label: "On a server of its own", hint: "any OpenAI-compatible address, such as Ollama's" },
      ],
    }));
    if (where === "here") {
      answers.llmLocalModel = keep(await p.select({ message: "Which model?", initialValue: DEFAULT_LLM_MODEL, options: [...LLM_MODEL_CHOICES] }));
      // The server's own: an address given by an earlier setup would win over it, so it goes, with its model and key
      answers.llmUrl = "";
      answers.llmModel = "";
      answers.llmKey = "";
    } else {
      answers.llmUrl = keep(await p.text({
        message: "Its address, up to /v1",
        placeholder: "http://127.0.0.1:11434/v1",
        validate: (value) => (value?.trim() ? optionalProblem("LLM_URL", value) : "An address is needed for a server of its own."),
      }));
      answers.llmModel = keep(await p.text({ message: "The model to ask for there (empty for its default)", defaultValue: "", validate: optional("LLM_MODEL") }));
      answers.llmKey = keep(await p.password({ message: "Its API key (empty for none)", validate: optional("LLM_API_KEY") }));
    }
  }
  // The others can be set up later in Settings; asking for all of them here would make the setup long for nothing
  p.log.info("The other translators can be set up later, in Settings → Translation.");

  step(4);
  const switched = keep(await p.multiselect({
    message: "Which models to download and switch on? (space to toggle)",
    initialValues: MODEL_SWITCHES.filter((model) => model.on).map((model) => model.part),
    options: MODEL_SWITCHES.map((model) => ({ value: model.part, label: model.label, hint: model.hint })),
    required: false,
  })) as ModelSwitch[];
  answers.models = Object.fromEntries(MODEL_SWITCHES.map((model) => [model.part, switched.includes(model.part)]));
  answers.sfxLevel = keep(await p.select({ message: "Sound effects to clean off a page", initialValue: DEFAULT_SFX_LEVEL, options: [...SFX_CHOICES] }));
}

/** Step 5: what was chosen, with keys hidden, and the chance to go back no further than starting again. */
async function review(answers: SetupAnswers, admin: string | null): Promise<void> {
  step(5);
  const hidden = (value: string | undefined): string => (value?.trim() ? "set (hidden)" : "none");
  const label = (choices: readonly { value: string; label: string }[], value: string | undefined): string =>
    choices.find((choice) => choice.value === value)?.label ?? value ?? "—";
  const lines = [
    ...(admin ? [`Admin account   ${admin}`] : []),
    ...(answers.port !== undefined ? [`Port            ${answers.port}`] : []),
    ...(answers.reachable !== undefined ? [`Reachable from  ${answers.reachable ? "the network" : "this machine only"}`] : []),
    `OCR reader      ${label(OCR_CHOICES, answers.ocr)}`,
    `Translator      ${label(TRANSLATOR_CHOICES, answers.translator)}`,
    ...(answers.deeplKey ? [`DeepL key       ${hidden(answers.deeplKey)}`] : []),
    ...(answers.sugoiUrl ? [`Sugoi           ${answers.sugoiUrl}`] : []),
    ...(answers.llmUrl ? [`Language model  ${answers.llmUrl}${answers.llmModel ? `, ${answers.llmModel}` : ""}, key ${hidden(answers.llmKey)}`] : []),
    ...(answers.llmLocalModel ? [`Language model  ${label(LLM_MODEL_CHOICES, answers.llmLocalModel)}, on this machine`] : []),
    `Models          ${MODEL_SWITCHES.filter((model) => answers.models?.[model.part]).map((model) => model.label).join(", ") || "none"}`,
    `Sound effects   ${label(SFX_CHOICES, answers.sfxLevel)}`,
  ];
  p.note(lines.join("\n"), "Your choices");
  const right = keep(await p.confirm({ message: "Save these?", initialValue: true }));
  if (!right) {
    p.cancel("Nothing was written. Run it again to answer differently.");
    process.exit(0);
  }
}

/** The answers, checked as they were given, become settings here, as the wizard's do. */
function settled(answers: SetupAnswers): { settings: Settings; choices: SettingChanges } {
  const { settings, choices } = settingsFromAnswers(answers);
  return { settings, choices };
}

/** The first admin's name and password, checked by the same rules as the auth routes. */
async function askAdmin(): Promise<{ username: string; password: string }> {
  p.log.info("The admin account manages the library and everyone else. Everyone signs in, readers too.");
  const username = keep(await p.text({
    message: "Admin user name",
    validate: (value) => usernameProblem((value ?? "").trim()) ?? undefined,
  })).trim();
  const password = keep(await p.password({ message: "Password (eight characters or more)", validate: (value) => passwordProblem(value ?? "") ?? undefined }));
  keep(await p.password({ message: "Password again", validate: (value) => (value === password ? undefined : "These two don't match.") }));
  return { username, password };
}

/** Where the server will answer, for the closing note. */
export function address(settings: Settings, environment: Environment): string {
  const host = settings.HOST ?? environment.HOST ?? "127.0.0.1";
  const port = settings.PORT ?? environment.PORT ?? DEFAULT_PORT;
  // Every interface is reached by this machine's own address; any other is reached by itself, an IPv6 one in brackets
  const shown = host === "0.0.0.0" || host === "::" ? "this-machine" : host.includes(":") ? `[${host}]` : host;
  return `http://${shown}:${port}`;
}

/**
 * `--setup`: asks, writes where to listen, and hands back what was chosen; boot.ts keeps the rest in Settings. The admin
 * account is not asked here: an install that runs this again has one, and one that doesn't makes it at `/setup` with
 * the setup key the server prints.
 */
export async function runSetup(dir = process.cwd(), thenStarting = true, environment: Environment = Bun.env): Promise<{ settings: Settings; choices: SettingChanges }> {
  p.intro("manga-reader — setting up");
  const target = settingsTarget(environment, dir);
  if (existsSync(target.path)) {
    const overwrite = keep(await p.confirm({ message: `${target.path} already exists. Write over it?`, initialValue: false }));
    if (!overwrite) {
      p.cancel("Left as it was.");
      process.exit(0);
    }
  }
  const answers: SetupAnswers = { ocr: DEFAULT_OCR_ENGINE, translator: "local" };
  step(1, "Where it listens");
  await askListening(environment, answers);
  await askChoices(answers);
  await review(answers, null);
  const result = settled(answers);
  await saveSettings(result.settings, target, environment);
  p.note(
    [
      `Written to ${target.path}`,
      "",
      "The models download on the next start, which takes a few minutes.",
      `Then open ${address(result.settings, environment)} and sign in.`,
    ].join("\n"),
    "Ready",
  );
  p.outro(thenStarting ? "Starting." : "Run ./app to start.");
  return result;
}

/**
 * A first run answered in the terminal: the admin account and where to listen, then the reader, the translator, the
 * models and a review. Where to listen is written now; the account (its password already hashed) and the runtime
 * choices are handed back, to be kept once the database exists.
 */
export async function runTerminalFirstRun(target: SettingsTarget, environment: Environment = Bun.env): Promise<{ settings: Settings; choices: SettingChanges; admin: HeldAdmin }> {
  step(1);
  const { username, password } = await askAdmin();
  const answers: SetupAnswers = { ocr: DEFAULT_OCR_ENGINE, translator: "local" };
  await askListening(environment, answers);
  await askChoices(answers);
  await review(answers, username);
  const passwordHash = await hashPassword(password);
  const { settings, choices } = settled(answers);
  // Kept in Settings before the file says the server is set up, so a crash between can't lose them
  await keepSetupChoices(choices);
  await saveSettings(settings, target, environment);
  p.note(
    [
      `Settings written to ${target.path}; your choices are kept in Settings.`,
      "",
      "The models download now, which takes a few minutes.",
      `Then open ${address(settings, environment)} and sign in as ${username}.`,
    ].join("\n"),
    "Ready",
  );
  p.outro("Starting.");
  return { settings, choices, admin: { username, passwordHash } };
}
