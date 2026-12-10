/**
 * The setup questions in a terminal, and the settings file they write.
 *
 * Only what someone must decide is asked; everything else has a default that works and can be edited in the file
 * afterwards. The questions are skipped entirely when nobody is watching — a service that starts at boot must come
 * up on its own, not wait at a prompt nobody will ever see (the browser wizard, `setup/wizard-server.ts`, is for that).
 * What is asked, and what makes an answer acceptable, is `setup/answers.ts`, shared with the wizard.
 */
import * as p from "@clack/prompts";
import { existsSync } from "node:fs";
import { passwordProblem, usernameProblem } from "@/shared/account-rules";
import { hashPassword } from "@/lib/password-hash";
import {
  DEFAULT_OCR_ENGINE,
  DEFAULT_PORT,
  DEFAULT_SUGOI_URL,
  deeplKeyProblem,
  OCR_CHOICES,
  portProblem,
  settingsFromAnswers,
  sugoiUrlProblem,
  TRANSLATOR_CHOICES,
  type SetupAnswers,
} from "@/setup/answers";
import type { HeldAdmin } from "@/setup/pending-admin";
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
    "# Which reader turns pictures into Japanese.",
    line("OCR_ENGINE", DEFAULT_OCR_ENGINE),
    "",
    "# Which translator turns it into English: auto | local | deepl | sugoi | llm.",
    line("PREFERRED_TRANSLATION_ENGINE", "auto"),
  );
  if (settings.DEEPL_API_KEY) lines.push(line("DEEPL_API_KEY", ""));
  if (settings.SUGOI_URL) lines.push(line("SUGOI_URL", ""));
  lines.push(
    "",
    "# Whole-page translation needs all three: finding the text, cleaning it off, and reading bubbles.",
    "# They are the largest downloads, and a server that only reads regions does not need them.",
    line("TEXT_SEG_MODEL_ENABLED", "false"),
    line("INPAINT_MODEL_ENABLED", "false"),
    line("BUBBLE_MODEL_ENABLED", "false"),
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

/** The settings questions, one after another. Listening questions the environment already answers are skipped. */
async function askSettings(environment: Environment): Promise<Settings> {
  const fixed = fixedListening(environment);
  const answers: SetupAnswers = { ocr: DEFAULT_OCR_ENGINE, translator: "local", wholePages: true };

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

  answers.ocr = keep(await p.select({ message: "Which OCR reader?", initialValue: DEFAULT_OCR_ENGINE, options: [...OCR_CHOICES] }));
  answers.translator = keep(await p.select({ message: "Which translator?", initialValue: "local", options: [...TRANSLATOR_CHOICES] }));
  if (answers.translator === "deepl") {
    answers.deeplKey = keep(await p.text({ message: "DeepL API key", placeholder: "…:fx for a free key", validate: deeplKeyProblem }));
  } else if (answers.translator === "sugoi") {
    answers.sugoiUrl = keep(await p.text({ message: "Where is the Sugoi server?", initialValue: DEFAULT_SUGOI_URL, validate: sugoiUrlProblem }));
  }

  answers.wholePages = keep(await p.confirm({
    message: "Translate whole pages, not just selected regions? (about 700 MB more to download)",
    initialValue: true,
  }));

  // Each answer was checked as it was given; this is where they become settings, as the wizard's do
  return settingsFromAnswers(answers).settings;
}

/** The first admin's name and password, checked by the same rules as the auth routes. */
async function askAdmin(): Promise<{ username: string; password: string }> {
  p.log.step("The admin account: it manages the library and everyone else. Reading stays open to anyone.");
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
 * `--setup`: asks, writes, and hands back what was chosen. The admin account is not asked here: an install that runs
 * this again has one, and one that doesn't makes it at `/setup` with the setup key the server prints.
 */
export async function runSetup(dir = process.cwd(), thenStarting = true, environment: Environment = Bun.env): Promise<Settings> {
  p.intro("manga-reader — setting up");
  const target = settingsTarget(environment, dir);
  if (existsSync(target.path)) {
    const overwrite = keep(await p.confirm({ message: `${target.path} already exists. Write over it?`, initialValue: false }));
    if (!overwrite) {
      p.cancel("Left as it was.");
      process.exit(0);
    }
  }
  const settings = await askSettings(environment);
  await saveSettings(settings, target, environment);
  p.note(
    [
      `Written to ${target.path}`,
      "",
      "The models download on the first start, which takes a few minutes.",
      `Then open ${address(settings, environment)} and sign in.`,
    ].join("\n"),
    "Ready",
  );
  p.outro(thenStarting ? "Starting." : "Run ./app to start.");
  return settings;
}

/**
 * A first run answered in the terminal: the settings, then the admin account. The settings are written now; the
 * account is handed back with its password already hashed, to be made once the database exists.
 */
export async function runTerminalFirstRun(target: SettingsTarget, environment: Environment = Bun.env): Promise<{ settings: Settings; admin: HeldAdmin }> {
  const settings = await askSettings(environment);
  const { username, password } = await askAdmin();
  const passwordHash = await hashPassword(password);
  await saveSettings(settings, target, environment);
  p.note(
    [
      `Settings written to ${target.path}`,
      "",
      "The models download now, which takes a few minutes.",
      `Then open ${address(settings, environment)} and sign in as ${username}.`,
    ].join("\n"),
    "Ready",
  );
  p.outro("Starting.");
  return { settings, admin: { username, passwordHash } };
}
