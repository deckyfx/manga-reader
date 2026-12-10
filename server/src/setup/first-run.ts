/**
 * Whether this start is the first: nothing set up yet, so the setup runs before the server does.
 *
 * Kept as one small rule over plain facts, so it can be tested without a disk, and gathered from the disk apart from
 * it. An install that has anything — a settings file, a database, or a database named in the environment — is never
 * asked again, so an existing server or a development checkout with data starts as it always did.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { dataDirOf, dataDirSettingsPath, envFilePath, type Environment } from "@/setup/settings-file";

/** What the rule looks at. */
export interface FirstRunFacts {
  /** A `.env` in the directory the server was started from. */
  envFile: boolean;
  /** A `settings.env` in the data folder. */
  dataDirSettings: boolean;
  /** The SQLite database, at the path the server would open. */
  database: boolean;
  /** `DATABASE_URL` set in the environment: somebody chose a database on purpose. */
  databaseUrl: boolean;
  /**
   * `MANGA_READER_SETUP=skip`: a scripted or headless install that starts on its defaults and environment, and makes
   * its admin at the keyed `/setup` page (whose setup key the boot logs) rather than wait for the setup.
   */
  skipped: boolean;
}

/** The setting that skips the first-run setup, and the value that does it. */
export const SKIP_SETUP = { name: "MANGA_READER_SETUP", value: "skip" } as const;

/**
 * Not set up means none of them: no settings file of either kind, no database file, and no database named. And the
 * setup runs only when it wasn't skipped on purpose.
 */
export const needsFirstRunSetup = (facts: FirstRunFacts): boolean =>
  !facts.skipped && !facts.envFile && !facts.dataDirSettings && !facts.database && !facts.databaseUrl;

/** The database file env.ts would open (`DATABASE_URL`, else `<DATA_DIR>/ocr.db`), without its `file:` prefix. */
export const databasePath = (environment: Environment = Bun.env): string =>
  (environment.DATABASE_URL ?? join(dataDirOf(environment), "ocr.db")).replace(/^file:/, "");

/** The facts, read from this machine. Reads only: nothing is created. */
export function firstRunFacts(environment: Environment = Bun.env, cwd = process.cwd()): FirstRunFacts {
  return {
    envFile: existsSync(envFilePath(cwd)),
    dataDirSettings: existsSync(dataDirSettingsPath(dataDirOf(environment))),
    database: existsSync(databasePath(environment)),
    databaseUrl: Boolean(environment.DATABASE_URL?.trim()),
    skipped: environment[SKIP_SETUP.name]?.trim().toLowerCase() === SKIP_SETUP.value,
  };
}
