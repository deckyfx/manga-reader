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

/**
 * Reads a settings file: `NAME=value` lines, `#` comments and blank lines, an optional `export `, and values in single
 * or double quotes (whose quotes are dropped). Enough for what the setup writes and for what people write by hand;
 * no expansion of `${…}`, which the setup never writes.
 */
export function parseSettings(text: string): Settings {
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
    settings[name] = quoted ? (quoted[2] ?? "") : rest.replace(/\s+#.*$/, "").trim();
  }
  return settings;
}

/**
 * The environment this process was started with, as the kernel recorded it at exec (`/proc/self/environ` on Linux):
 * before Bun read `.env` into the process. Null where there is no such record.
 */
export function initialEnvironment(path = "/proc/self/environ"): Environment | null {
  try {
    const initial: Environment = {};
    for (const pair of readFileSync(path, "utf8").split("\0")) {
      const at = pair.indexOf("=");
      if (at > 0) initial[pair.slice(0, at)] = pair.slice(at + 1);
    }
    return initial;
  } catch {
    return null;
  }
}

/**
 * The environment the server was started with, without what Bun read from `.env` by itself before any code ran (it
 * puts those into the same place): what decides which setup questions the environment has already answered, and
 * which settings it pins.
 *
 * Two steps. The start's own record (`initial`), where there is one, leaves out what this process read from any
 * `.env*` file. Then a name whose value is `.env`'s is taken to be the file's, which also covers `bun run dev` and
 * `bun run start`: there `bun run` read `.env` into the environment it started this process with. At worst, a question
 * the environment answered with the very value the file has is asked anyway.
 */
export function startingEnvironment(
  environment: Environment = Bun.env,
  cwd = process.cwd(),
  initial: Environment | null = initialEnvironment(),
): Environment {
  const starting: Environment = { ...(initial ?? environment) };
  const path = envFilePath(cwd);
  if (!existsSync(path)) return starting;
  for (const [name, value] of Object.entries(parseSettings(readFileSync(path, "utf8")))) {
    if (starting[name] === value) delete starting[name];
  }
  return starting;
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
