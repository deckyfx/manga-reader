/**
 * The first-run setup's rules, apart from any server: when it runs, where its settings go and which win, the setup key
 * and its file, and what the answers become.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firstRunFacts, needsFirstRunSetup, type FirstRunFacts } from "@/setup/first-run";
import {
  applySettings,
  layerUnder,
  loadDataDirSettings,
  parseSettings,
  settingsTarget,
  initialEnvironment,
  startingEnvironment,
  type Environment,
} from "@/setup/settings-file";
import { currentSetupKey, issueSetupKey, newSetupKey, retireSetupKey, setupKeyMatches, setupKeyPath } from "@/setup/setup-key";
import { settingsFromAnswers } from "@/setup/answers";
import { fixedListening, renderEnv, saveSettings } from "@/commands/setup";
import { passwordProblem, usernameProblem } from "@/shared/account-rules";

const scratch = mkdtempSync(join(tmpdir(), "first-run-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
/** A fresh folder of its own for each test. */
const fresh = (): string => {
  const dir = join(scratch, String(++n));
  mkdirSync(dir, { recursive: true });
  return dir;
};

describe("when the first-run setup runs", () => {
  const nothing: FirstRunFacts = { envFile: false, dataDirSettings: false, database: false, databaseUrl: false };

  test("only when there is nothing at all", () => {
    expect(needsFirstRunSetup(nothing)).toBe(true);
  });

  test("any one thing means it is set up already", () => {
    for (const fact of Object.keys(nothing) as (keyof FirstRunFacts)[]) {
      expect(needsFirstRunSetup({ ...nothing, [fact]: true })).toBe(false);
    }
  });

  test("the facts come from the disk and the environment as they are", () => {
    const cwd = fresh();
    const dataDir = join(cwd, "data");
    const environment: Environment = { DATA_DIR: dataDir };
    expect(firstRunFacts(environment, cwd)).toEqual(nothing);

    // A development checkout with a database and no .env is set up
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, "ocr.db"), "");
    expect(firstRunFacts(environment, cwd)).toEqual({ ...nothing, database: true });
    rmSync(join(dataDir, "ocr.db"));

    writeFileSync(join(cwd, ".env"), "PORT=1\n");
    expect(firstRunFacts(environment, cwd).envFile).toBe(true);
    rmSync(join(cwd, ".env"));

    writeFileSync(join(dataDir, "settings.env"), "PORT=1\n");
    expect(firstRunFacts(environment, cwd).dataDirSettings).toBe(true);
    rmSync(join(dataDir, "settings.env"));

    // A database named in the environment is a choice, even before its file exists; and the file is looked for there
    expect(firstRunFacts({ ...environment, DATABASE_URL: join(cwd, "elsewhere.db") }, cwd)).toEqual({ ...nothing, databaseUrl: true });
    writeFileSync(join(cwd, "elsewhere.db"), "");
    expect(firstRunFacts({ ...environment, DATABASE_URL: `file:${join(cwd, "elsewhere.db")}` }, cwd).database).toBe(true);
    // Reading the facts made nothing
    expect(firstRunFacts(environment, cwd)).toEqual(nothing);
  });
});

describe("where the settings go, and which win", () => {
  test("a .env beside the server, except in the container, where only the data folder is kept", () => {
    expect(settingsTarget({ DATA_DIR: "/app/data" }, "/srv/manga")).toEqual({ path: "/srv/manga/.env", kind: "env" });
    expect(settingsTarget({ DATA_DIR: "/app/data", MANGA_READER_IN_CONTAINER: "1" }, "/app")).toEqual({ path: "/app/data/settings.env", kind: "data-dir" });
  });

  test("the environment, then .env, then the data folder's file", () => {
    const cwd = fresh();
    const dataDir = join(cwd, "data");
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, "settings.env"), "PORT=1111\nOCR_ENGINE=baberu\nSUGOI_URL=http://from-file\nDATA_DIR=/nowhere\n");
    // What the process holds once Bun has read .env beneath the environment: PORT from the environment, OCR_ENGINE from .env
    const environment: Environment = { DATA_DIR: dataDir, PORT: "2222", OCR_ENGINE: "manga-ocr" };
    const loaded = loadDataDirSettings(environment);
    expect(loaded?.applied).toEqual(["SUGOI_URL"]);
    expect(environment).toEqual({ DATA_DIR: dataDir, PORT: "2222", OCR_ENGINE: "manga-ocr", SUGOI_URL: "http://from-file" });
  });

  test("an empty value in the environment is still the environment's", () => {
    expect(layerUnder({ SOCKET_PATH: "" }, { SOCKET_PATH: "/tmp/s", PORT: "1" })).toEqual({ PORT: "1" });
  });

  test("no file, nothing loaded", () => {
    expect(loadDataDirSettings({ DATA_DIR: join(fresh(), "data") })).toBeNull();
  });

  test("the setup's answers apply to this run beneath the environment, as they will at every later start", () => {
    const environment: Environment = { PORT: "8080" };
    applySettings({ PORT: "3579", OCR_ENGINE: "baberu" }, environment);
    expect(environment).toEqual({ PORT: "8080", OCR_ENGINE: "baberu" });
  });

  test("what Bun read from .env is told apart from what the server was started with", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, ".env"), "PORT=3579\nHOST=127.0.0.1\n");
    expect(startingEnvironment({ PORT: "3579", HOST: "0.0.0.0", PATH: "/bin" }, cwd, null)).toEqual({ HOST: "0.0.0.0", PATH: "/bin" });
  });

  test("where the start's own record can be read, it is what the server was started with", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, ".env"), "PORT=3579\n");
    // Bun put PORT and SUGOI_URL (from a .env.local, say) into the process; only PATH and HOST were there at the start
    const process = { PORT: "3579", SUGOI_URL: "http://x", PATH: "/bin", HOST: "0.0.0.0" };
    expect(startingEnvironment(process, cwd, { PATH: "/bin", HOST: "0.0.0.0" })).toEqual({ PATH: "/bin", HOST: "0.0.0.0" });
  });

  test("--setup run again over a .env keeps its PORT and HOST as settings, not comments", async () => {
    const cwd = fresh();
    writeFileSync(join(cwd, ".env"), "PORT=4000\nHOST=0.0.0.0\n");
    // As the process sees it once Bun has read .env: the same values, whether the start's record has them (bun run
    // passed them on) or not (started directly), or there is no record at all
    const loaded = { PATH: "/bin", PORT: "4000", HOST: "0.0.0.0" };
    for (const initial of [{ PATH: "/bin" }, { ...loaded }, null]) {
      const starting = startingEnvironment(loaded, cwd, initial);
      expect(fixedListening(starting)).toEqual([]);
      await saveSettings({ PORT: "4000", HOST: "0.0.0.0", OCR_ENGINE: "hayai" }, settingsTarget(starting, cwd), starting);
      const written = readFileSync(join(cwd, ".env"), "utf8");
      expect(parseSettings(written)).toMatchObject({ PORT: "4000", HOST: "0.0.0.0" });
      expect(written).not.toContain("is set by the environment");
    }
    // A port the environment really pinned is left out of the questions, and out of the file
    expect(fixedListening(startingEnvironment(loaded, cwd, { PATH: "/bin", PORT: "8080" }))).toEqual(["PORT"]);
  });

  test("the start's record reads as the kernel writes it", () => {
    const file = join(fresh(), "environ");
    writeFileSync(file, "PATH=/bin\0EMPTY=\0WITH_EQUALS=a=b\0");
    expect(initialEnvironment(file)).toEqual({ PATH: "/bin", EMPTY: "", WITH_EQUALS: "a=b" });
    expect(initialEnvironment(join(fresh(), "missing"))).toBeNull();
  });

  test("a settings file reads as people write them", () => {
    expect(parseSettings([
      "# a comment",
      "",
      "PORT=3579",
      "export HOST=0.0.0.0",
      'DEEPL_API_KEY="abc:fx"',
      "SUGOI_URL='http://x:1' ",
      "OCR_ENGINE=hayai # the default",
      'BUBBLE_MODEL_ENABLED="true" # quoted, then a comment',
      "SOCKET_PATH= # none",
      "LLM_API_KEY=#not-a-comment",
      "not a line",
    ].join("\n"))).toEqual({ PORT: "3579", HOST: "0.0.0.0", DEEPL_API_KEY: "abc:fx", SUGOI_URL: "http://x:1", OCR_ENGINE: "hayai", BUBBLE_MODEL_ENABLED: "true", SOCKET_PATH: "", LLM_API_KEY: "#not-a-comment" });
  });

  test("a settings file is replaced whole, the owner's alone, whatever was there before", async () => {
    const { chmodSync, readdirSync } = await import("node:fs");
    const { writeSettingsFile } = await import("@/setup/settings-file");
    const dir = fresh();
    const path = join(dir, ".env");
    writeFileSync(path, "OLD=1\n");
    chmodSync(path, 0o644);
    expect(await writeSettingsFile(path, "DEEPL_API_KEY=secret\n")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("DEEPL_API_KEY=secret\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // Nothing left beside it
    expect(readdirSync(dir)).toEqual([".env"]);
  });

  test("a settings file that can't be written leaves nothing of itself behind", async () => {
    const { readdirSync } = await import("node:fs");
    const { writeSettingsFile } = await import("@/setup/settings-file");
    const dir = fresh();
    // A destination that is a folder: the temporary file is written, and then can't be renamed over it
    mkdirSync(join(dir, ".env"));
    await expect(writeSettingsFile(join(dir, ".env"), "DEEPL_API_KEY=secret\n")).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([".env"]);
  });

  test("the closing note names the address it will really answer on", async () => {
    const { address } = await import("@/commands/setup");
    expect(address({ HOST: "192.168.1.10", PORT: "8080" }, {})).toBe("http://192.168.1.10:8080");
    expect(address({ HOST: "0.0.0.0" }, {})).toBe("http://this-machine:3579");
    expect(address({}, { HOST: "::1", PORT: "9000" })).toBe("http://[::1]:9000");
    expect(address({}, {})).toBe("http://127.0.0.1:3579");
  });

  test("the data folder's file doesn't name the folder, nor default what the environment fixes", () => {
    const file = renderEnv({ OCR_ENGINE: "baberu" }, { kind: "data-dir", fixed: ["PORT", "HOST"] });
    expect(file).not.toContain("DATA_DIR=");
    expect(file).not.toMatch(/^PORT=/m);
    expect(file).toContain("# PORT is set by the environment");
    expect(parseSettings(file)).toMatchObject({ OCR_ENGINE: "baberu" });
  });

  test("a data folder the environment named is written into .env as it is, and the file is the owner's alone", async () => {
    const cwd = fresh();
    const target = settingsTarget({}, cwd);
    await saveSettings({ OCR_ENGINE: "hayai" }, target, { DATA_DIR: "/srv/manga/data" });
    expect(parseSettings(readFileSync(target.path, "utf8")).DATA_DIR).toBe("/srv/manga/data");
    expect(statSync(target.path).mode & 0o777).toBe(0o600);
  });
});

describe("the setup key", () => {
  test("is long, random and fit for a link", () => {
    const key = newSetupKey();
    expect(key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(newSetupKey()).not.toBe(key);
  });

  test("matches itself only: nothing, something else, or no key at all never do", () => {
    const key = newSetupKey();
    expect(setupKeyMatches(key, key)).toBe(true);
    expect(setupKeyMatches(undefined, key)).toBe(false);
    expect(setupKeyMatches("", key)).toBe(false);
    expect(setupKeyMatches(`${key}x`, key)).toBe(false);
    expect(setupKeyMatches(key.slice(0, -1), key)).toBe(false);
    expect(setupKeyMatches(key, null)).toBe(false);
    expect(setupKeyMatches("", "")).toBe(false);
  });

  test("is written to the data folder for the owner alone, replaced by a fresh one, and removed when setup is done", async () => {
    const dataDir = join(fresh(), "not-there-yet");
    const first = await issueSetupKey(dataDir);
    expect(first.path).toBe(setupKeyPath(dataDir));
    expect(readFileSync(first.path, "utf8").trim()).toBe(first.key);
    expect(statSync(first.path).mode & 0o777).toBe(0o600);
    expect(currentSetupKey()).toBe(first.key);

    // An older file with wider permissions is replaced, not inherited
    const { chmodSync } = await import("node:fs");
    chmodSync(first.path, 0o644);
    const second = await issueSetupKey(dataDir);
    expect(second.key).not.toBe(first.key);
    expect(readFileSync(second.path, "utf8").trim()).toBe(second.key);
    expect(statSync(second.path).mode & 0o777).toBe(0o600);

    retireSetupKey(dataDir);
    expect(currentSetupKey()).toBeNull();
    expect(() => statSync(second.path)).toThrow();
    // Done twice is no harm
    retireSetupKey(dataDir);
  });
});

describe("the answers", () => {
  test("become the settings the terminal's questions always wrote", () => {
    expect(settingsFromAnswers({ port: "8080", reachable: true, ocr: "baberu", translator: "sugoi", sugoiUrl: " http://127.0.0.1:14366 ", wholePages: true })).toEqual({
      problems: {},
      settings: {
        PORT: "8080",
        HOST: "0.0.0.0",
        OCR_ENGINE: "baberu",
        PREFERRED_TRANSLATION_ENGINE: "sugoi",
        SUGOI_URL: "http://127.0.0.1:14366",
        TEXT_SEG_MODEL_ENABLED: "true",
        INPAINT_MODEL_ENABLED: "true",
        BUBBLE_MODEL_ENABLED: "true",
      },
    });
  });

  test("an unasked question writes nothing", () => {
    const { settings } = settingsFromAnswers({ ocr: "hayai", translator: "local", wholePages: false });
    expect(settings.PORT).toBeUndefined();
    expect(settings.HOST).toBeUndefined();
  });

  test("each wrong answer is named", () => {
    expect(settingsFromAnswers({ port: "99999", ocr: "tesseract", translator: "deepl", deeplKey: " ", wholePages: false }).problems)
      .toEqual({ port: expect.any(String), ocr: expect.any(String), deeplKey: expect.any(String) });
    expect(settingsFromAnswers({ ocr: "hayai", translator: "sugoi", sugoiUrl: "not an address", wholePages: false }).problems)
      .toEqual({ sugoiUrl: expect.any(String) });
    expect(settingsFromAnswers({ ocr: "hayai", translator: "google", wholePages: false }).problems).toEqual({ translator: expect.any(String) });
    // A host and port without a scheme parses as a URL, but no request could reach it
    expect(settingsFromAnswers({ ocr: "hayai", translator: "sugoi", sugoiUrl: "localhost:14366", wholePages: false }).problems)
      .toEqual({ sugoiUrl: expect.any(String) });
    expect(settingsFromAnswers({ ocr: "hayai", translator: "sugoi", sugoiUrl: "https://sugoi.lan", wholePages: false }).problems).toEqual({});
  });

  test("an account follows the auth routes' rules", () => {
    expect(usernameProblem("admin")).toBeNull();
    expect(usernameProblem("a")).not.toBeNull();
    expect(usernameProblem("has space")).not.toBeNull();
    expect(usernameProblem("x".repeat(41))).not.toBeNull();
    expect(passwordProblem("12345678")).toBeNull();
    expect(passwordProblem("1234567")).not.toBeNull();
    expect(passwordProblem("x".repeat(201))).not.toBeNull();
  });
});
