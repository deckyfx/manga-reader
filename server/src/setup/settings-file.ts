/**
 * Where the server's settings are written, and how the one kept in the data folder is read back.
 *
 * Settings come from three places. From strongest to weakest:
 *
 * 1. **The environment** (`PORT=8080 ./app`, compose's `environment:` and `env_file:`). It is what somebody set for
 *    this one run, or what a deployment pins (the container's HOST, PORT and DATA_DIR), so nothing written to a file
 *    may override it.
 * 2. **`.env` in the working directory**: the file people edit by hand, and the one the setup writes outside a
 *    container. Bun reads it itself, before any code runs, and leaves alone what the environment already has.
 * 3. **`<DATA_DIR>/settings.env`**: what the setup writes inside a container, where only the data folder is kept (a
 *    `.env` written to /app would be lost with the container). Read here at boot, filling only what neither of the
 *    others set.
 *
 * Nothing here imports the database or the logger: it runs before the server does.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Settings as a file holds them: names to values, all strings. */
export type Settings = Record<string, string>;

/** The environment as the process sees it, or a stand-in for one in a test. */
export type Environment = Record<string, string | undefined>;

/** The name of the settings file kept in the data folder. */
export const DATA_DIR_SETTINGS = "settings.env";

/**
 * Whether this is the published container image, which says so (`MANGA_READER_IN_CONTAINER=1` in its Dockerfile).
 * There, only the data folder outlives the container.
 */
export const inContainer = (environment: Environment = Bun.env): boolean => environment.MANGA_READER_IN_CONTAINER === "1";

/** The data folder, as env.ts decides it (env.ts itself is not imported, so this stays free of side effects). */
export const dataDirOf = (environment: Environment = Bun.env): string => environment.DATA_DIR ?? "./data";

/** The `.env` this run reads: the one in the directory it was started from. */
export const envFilePath = (dir = process.cwd()): string => join(dir, ".env");

/** The settings file kept in the data folder. */
export const dataDirSettingsPath = (dataDir: string): string => join(dataDir, DATA_DIR_SETTINGS);

/** Which file the setup writes, and what kind it is. */
export interface SettingsTarget {
  path: string;
  /** `env`: the working directory's `.env`. `data-dir`: the data folder's `settings.env`. */
  kind: "env" | "data-dir";
}

/** Where the setup should write: the data folder in a container, `.env` everywhere else. */
export function settingsTarget(environment: Environment = Bun.env, cwd = process.cwd()): SettingsTarget {
  return inContainer(environment)
    ? { path: dataDirSettingsPath(dataDirOf(environment)), kind: "data-dir" }
    : { path: envFilePath(cwd), kind: "env" };
}

/** A `$NAME` or `${NAME}` reference, or a `\$` that stands for a plain `$`. */
const REFERENCE = /\\\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Reads a settings file: `NAME=value` lines, `#` comments and blank lines, an optional `export `, and values in single
 * or double quotes (whose quotes are dropped).
 *
 * With `lookup`, `$NAME` and `${NAME}` are expanded as Bun expands them when it reads `.env` (probed on 1.4.5): in
 * every kind of value, quoted or not, from the names it finds (a missing one is empty), while `\$` in double quotes is a
 * plain `$`. Without it they are left as written, which is what the setup itself reads (it never writes a reference).
 */
export function parseSettings(text: string, lookup?: (name: string) => string | undefined): Settings {
  const settings: Settings = {};
  for (const fileLine of text.split(/\r?\n/)) {
    const line = fileLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    const name = match?.[1];
    if (!name) continue;
    const rest = match[2] ?? "";
    // A quoted value is what is between its quotes, whatever comment follows. An unquoted one ends at a "#" that
    // follows a space, so "KEY= # none" is empty, while "KEY=#abc" is "#abc"; the comment goes before the trimming,
    // which would otherwise take the space that marks it
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(rest.trim());
    const raw = quoted ? (quoted[2] ?? "") : rest.replace(/\s+#.*$/, "").trim();
    const doubleQuoted = quoted?.[1] === '"';
    settings[name] = raw.replace(REFERENCE, (found: string, braced?: string, bare?: string) => {
      if (found === "\\$") return doubleQuoted ? "$" : found;
      return lookup ? (lookup(braced ?? bare ?? "") ?? "") : found;
    });
  }
  return settings;
}

/**
 * The environment as far as `.env` is concerned: what is set anywhere but in `.env` itself, which decides which setup
 * questions are already answered and which settings are pinned over that file. Bun has read `.env` (and `.env.local`,
 * `.env.<NODE_ENV>`, which win over it) into the process by the time any code runs, and `bun run` passes them on to
 * the process it starts, so they can't be told apart by where they came from. A name whose value is `.env`'s is
 * taken to be the file's; the others win over it, the environment's and the other files' alike. At worst a question
 * the environment answered with the very value the file has is asked again.
 */
export function startingEnvironment(environment: Environment = Bun.env, cwd = process.cwd()): Environment {
  const starting: Environment = { ...environment };
  const path = envFilePath(cwd);
  if (!existsSync(path)) return starting;
  // Read as Bun read it, references expanded, or a PORT=${BASE_PORT} in .env would look like the environment's
  for (const [name, value] of Object.entries(parseSettings(readFileSync(path, "utf8"), (other) => environment[other]))) {
    if (starting[name] === value) delete starting[name];
  }
  return starting;
}

/**
 * A value as a settings file line must hold it, so Bun reads back exactly this. Plain when nothing in it means
 * anything to the reader; else in single quotes, which keep a `#` and a backslash; else, for a `$` (which Bun expands
 * even in single quotes), in double quotes with `\$`. A value that needs both forms, or holds a line break, can't be
 * written safely and is refused rather than written as something else.
 */
export function quoteSetting(value: string): string {
  // A line break would end the line, and what follows it would be read as a setting of its own (Bun's reader and
  // parseSettings would not even agree on it); no setting needs one
  if (/[\r\n\0]/.test(value)) throw new Error("a setting can't hold a line break");
  if (/^[^\s#"'$\\`]*$/.test(value)) return value;
  if (!value.includes("$") && !value.includes("'")) return `'${value}'`;
  if (!value.includes('"') && !value.includes("\\")) return `"${value.replaceAll("$", "\\$")}"`;
  throw new Error(`a setting can't hold ${JSON.stringify(value)} safely: it has both a $ and a quote or backslash`);
}

/**
 * What a weaker source adds beneath a stronger one: only the names the stronger one leaves unset. An empty value in
 * the environment counts as set (compose's `SOCKET_PATH: ""` means "none", on purpose).
 */
export function layerUnder(stronger: Environment, weaker: Settings): Settings {
  const added: Settings = {};
  for (const [name, value] of Object.entries(weaker)) {
    if (stronger[name] === undefined) added[name] = value;
  }
  return added;
}

/**
 * Reads `<DATA_DIR>/settings.env`, if there is one, into the process beneath what the environment and `.env` already
 * set. `DATA_DIR` itself is ignored there: the file is inside it, so it can't say where it is. Answers which names it
 * set and from where.
 */
export function loadDataDirSettings(environment: Environment = Bun.env): { path: string; applied: string[] } | null {
  const path = dataDirSettingsPath(dataDirOf(environment));
  if (!existsSync(path)) return null;
  const settings = parseSettings(readFileSync(path, "utf8"));
  delete settings.DATA_DIR;
  const added = layerUnder(environment, settings);
  for (const [name, value] of Object.entries(added)) environment[name] = value;
  return { path, applied: Object.keys(added) };
}

/**
 * The answers, applied to the process about to use them, beneath the environment: a name the environment sets keeps
 * its value here as it will at every later start, so this run isn't the one run that behaves differently.
 */
export function applySettings(settings: Settings, environment: Environment = Bun.env): void {
  for (const [name, value] of Object.entries(layerUnder(environment, settings))) environment[name] = value;
}

/**
 * Writes a settings file and makes it the owner's alone: it may hold a DeepL key. Answers false when the permissions
 * couldn't be narrowed, so the caller can say so.
 */
export async function writeSettingsFile(path: string, text: string): Promise<boolean> {
  mkdirSync(dirname(path), { recursive: true });
  // Written whole to a private file beside it, then renamed over it: nobody reads the key from a file that is still
  // readable by others, or a half-written one after a crash, and an older file's wider mode goes with it
  // A name nobody else has, made here or not at all ("wx"), so it is never a file somebody prepared with wider rights
  const temporary = join(dirname(path), `.${basename(path)}.${crypto.randomUUID()}.tmp`);
  // Opened first and written after, so a write that fails halfway (a full disk) still leaves a file known to be ours,
  // which is removed; a name somebody else had already is never opened, so never removed either
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(descriptor, text);
    } finally {
      closeSync(descriptor);
    }
    const narrowed = await chmod(temporary, 0o600).then(() => true, () => false);
    renameSync(temporary, path);
    return narrowed;
  } finally {
    // Gone already once renamed
    rmSync(temporary, { force: true });
  }
}
