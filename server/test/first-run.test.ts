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
  quoteSetting,
  settingsTarget,
  startingEnvironment,
  type Environment,
} from "@/setup/settings-file";
import { currentSetupKey, issueSetupKey, newSetupKey, retireSetupKey, setupKeyMatches, setupKeyPath } from "@/setup/setup-key";
import { DEFAULT_OCR_ENGINE, OCR_CHOICES, settingsFromAnswers } from "@/setup/answers";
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
  const nothing: FirstRunFacts = { envFile: false, dataDirSettings: false, database: false, databaseUrl: false, skipped: false };

  test("only when there is nothing at all", () => {
    expect(needsFirstRunSetup(nothing)).toBe(true);
  });

  test("a scripted install can skip it on purpose, and starts on its defaults", () => {
    expect(needsFirstRunSetup({ ...nothing, skipped: true })).toBe(false);
    const cwd = fresh();
    for (const value of ["skip", "SKIP", " skip "]) {
      expect(firstRunFacts({ DATA_DIR: join(cwd, "data"), MANGA_READER_SETUP: value }, cwd).skipped).toBe(true);
    }
    expect(firstRunFacts({ DATA_DIR: join(cwd, "data"), MANGA_READER_SETUP: "yes" }, cwd).skipped).toBe(false);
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
    expect(startingEnvironment({ PORT: "3579", HOST: "0.0.0.0", PATH: "/bin" }, cwd)).toEqual({ HOST: "0.0.0.0", PATH: "/bin" });
  });

  test("what .env.local or the environment sets wins over .env, so it is already answered", () => {
    // Bun reads .env.local over .env: a PORT there is where the server will listen, whatever .env says
    const cwd = fresh();
    writeFileSync(join(cwd, ".env"), "PORT=3579\n");
    expect(fixedListening(startingEnvironment({ PORT: "4000", PATH: "/bin" }, cwd))).toEqual(["PORT"]);
    // With no .env at all (a first start), everything the process has is a pin
    expect(fixedListening(startingEnvironment({ PORT: "4000", HOST: "0.0.0.0" }, fresh()))).toEqual(["PORT", "HOST"]);
  });

  test("a .env value Bun expanded from a reference is still the file's, and a real override still wins", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, ".env"), ['PORT=${BASE_PORT}', "HOST=$BIND", 'NOTE="a\\$B"', "LATE=${FIRST}-x", "FIRST=one", "GONE=${MISSING}x"].join("\n") + "\n");
    // What Bun itself makes of that file, with BASE_PORT and BIND in the environment
    const read = (extra: Record<string, string>): Environment => {
      const result = Bun.spawnSync(["bun", "-e", "console.log(JSON.stringify(process.env))"], {
        cwd,
        env: { PATH: Bun.env.PATH ?? "", BASE_PORT: "4000", BIND: "0.0.0.0", ...extra },
      });
      return JSON.parse(result.stdout.toString()) as Environment;
    };
    const fromFile = read({});
    // A name that is nowhere reads as empty
    expect(fromFile).toMatchObject({ PORT: "4000", HOST: "0.0.0.0", NOTE: "a$B", LATE: "one-x", GONE: "x" });
    const starting = startingEnvironment(fromFile, cwd);
    for (const name of ["PORT", "HOST", "NOTE", "LATE", "FIRST", "GONE"]) expect(starting[name]).toBeUndefined();
    // The variables the references named are the environment's own
    expect(starting).toMatchObject({ BASE_PORT: "4000", BIND: "0.0.0.0" });
    expect(fixedListening(starting)).toEqual([]);
    // A PORT set outside, which Bun keeps over the file's, is pinned
    expect(fixedListening(startingEnvironment(read({ PORT: "5000" }), cwd))).toEqual(["PORT"]);
  });

  test("--setup run again keeps the data folder the server uses, however .env named it", async () => {
    // Literal, or a reference Bun expanded: the rewritten file still leads to the same folder
    for (const line of ["DATA_DIR=${ROOT}/library", "DATA_DIR=/srv/manga/library"]) {
      const cwd = fresh();
      writeFileSync(join(cwd, ".env"), `${line}\nPORT=4000\n`);
      const result = Bun.spawnSync(["bun", "-e", "console.log(JSON.stringify(process.env))"], {
        cwd,
        env: { PATH: Bun.env.PATH ?? "", ROOT: "/srv/manga" },
      });
      const effective = JSON.parse(result.stdout.toString()) as Environment;
      expect(effective.DATA_DIR).toBe("/srv/manga/library");
      const starting = startingEnvironment(effective, cwd);
      // The file's own values, the data folder among them, aren't the environment's: PORT is still asked
      expect(starting.DATA_DIR).toBeUndefined();
      expect(fixedListening(starting)).toEqual([]);
      await saveSettings({ PORT: "4000", OCR_ENGINE: "hayai" }, settingsTarget(starting, cwd), starting, effective);
      expect(parseSettings(readFileSync(join(cwd, ".env"), "utf8"))).toMatchObject({ DATA_DIR: "/srv/manga/library", PORT: "4000" });
    }
  });

  test("--setup run again over a .env keeps its PORT and HOST as settings, not comments", async () => {
    const cwd = fresh();
    writeFileSync(join(cwd, ".env"), "PORT=4000\nHOST=0.0.0.0\n");
    // As the process sees it once Bun has read .env: the same values, whether the start's record has them (bun run
    // passed them on) or not (started directly), or there is no record at all
    const loaded = { PATH: "/bin", PORT: "4000", HOST: "0.0.0.0" };
    {
      const starting = startingEnvironment(loaded, cwd);
      expect(fixedListening(starting)).toEqual([]);
      await saveSettings({ PORT: "4000", HOST: "0.0.0.0", OCR_ENGINE: "hayai" }, settingsTarget(starting, cwd), starting);
      const written = readFileSync(join(cwd, ".env"), "utf8");
      expect(parseSettings(written)).toMatchObject({ PORT: "4000", HOST: "0.0.0.0" });
      expect(written).not.toContain("is set by the environment");
    }
    // A port the environment really pinned is left out of the questions, and out of the file
    expect(fixedListening(startingEnvironment({ ...loaded, PORT: "8080" }, cwd))).toEqual(["PORT"]);
  });

  test("a value is written so that Bun reads back exactly it", async () => {
    const values = ["/srv/manga/data", "/srv/manga #1/data", "/srv/it's here", "C:\\manga\\data", "pa$$word:fx", "it's $5", "with space"];
    const cwd = fresh();
    const lines = values.map((value, index) => `V${index}=${quoteSetting(value)}`).join("\n");
    writeFileSync(join(cwd, ".env"), `${lines}\n`);
    // Our own reader agrees
    expect(Object.values(parseSettings(lines))).toEqual(values);
    // And so does Bun's, which is what reads .env at the next start
    const read = Bun.spawnSync(["bun", "-e", "console.log(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => /^V[0-9]$/.test(k)))))"], {
      cwd,
      env: { PATH: Bun.env.PATH ?? "", HOME: "/nonexistent" },
    });
    const fromBun = JSON.parse(read.stdout.toString()) as Record<string, string>;
    expect(values.map((_, index) => fromBun[`V${index}`])).toEqual(values);
    // A plain value stays plain, so a file people read stays readable
    expect(quoteSetting("/srv/manga/data")).toBe("/srv/manga/data");
    // One that needs both kinds of quoting can't be written safely, and isn't
    expect(() => quoteSetting('say "$5"')).toThrow();
    expect(() => quoteSetting("C:\\$x")).toThrow();
    // Nor one with a line break, which would end the line and start a setting of its own
    for (const value of ["x'\nHOST=0.0.0.0\n'", "a\rb", "a\0b"]) expect(() => quoteSetting(value)).toThrow();
  });

  test("DATA_DIR with a # in it survives the trip through .env", async () => {
    const cwd = fresh();
    const target = settingsTarget({}, cwd);
    await saveSettings({ PORT: "4000" }, target, { DATA_DIR: "/srv/manga #1" }, { DATA_DIR: "/srv/manga #1" });
    expect(parseSettings(readFileSync(target.path, "utf8")).DATA_DIR).toBe("/srv/manga #1");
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
    const file = renderEnv({ HOST: "0.0.0.0" }, { kind: "data-dir", fixed: ["PORT"] });
    expect(file).not.toContain("DATA_DIR=");
    expect(file).not.toMatch(/^PORT=/m);
    expect(file).toContain("# PORT is set by the environment");
    expect(parseSettings(file)).toEqual({ HOST: "0.0.0.0" });
  });

  test("a data folder the environment named is written into .env as it is, and the file is the owner's alone", async () => {
    const cwd = fresh();
    const target = settingsTarget({}, cwd);
    await saveSettings({ PORT: "4000" }, target, { DATA_DIR: "/srv/manga/data" }, { DATA_DIR: "/srv/manga/data" });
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

    expect(retireSetupKey(dataDir)).toBe(true);
    expect(currentSetupKey()).toBeNull();
    expect(() => statSync(second.path)).toThrow();
    // Done twice is no harm
    expect(retireSetupKey(dataDir)).toBe(true);
  });

  test("a key file that can't be removed is reported, not thrown: the account it guarded exists by then", async () => {
    const dataDir = fresh();
    await issueSetupKey(dataDir);
    // Something there that a plain removal refuses: a folder with a file in it
    rmSync(setupKeyPath(dataDir));
    mkdirSync(setupKeyPath(dataDir));
    writeFileSync(join(setupKeyPath(dataDir), "x"), "");
    expect(retireSetupKey(dataDir)).toBe(false);
    // Forgotten all the same
    expect(currentSetupKey()).toBeNull();
  });
});

describe("the answers", () => {
  test("offer CharSpot as the default reader, and say so beside it alone", () => {
    // Both askers start on it (the terminal's initial value, the wizard's defaults), and Settings falls back to it
    expect(DEFAULT_OCR_ENGINE).toBe("charspot");
    const saysDefault = OCR_CHOICES.filter((choice) => choice.hint.startsWith("the default")).map((choice) => choice.value);
    expect(saysDefault).toEqual(["charspot"]);
  });

  test("where it listens goes to the file; everything else to Settings, as Settings keeps it", () => {
    expect(settingsFromAnswers({
      port: "8080",
      reachable: true,
      ocr: "baberu",
      translator: "sugoi",
      sugoiUrl: " http://127.0.0.1:14366/ ",
      llmUrl: "",
      models: { bubble: false },
      sfxLevel: "mild",
    })).toEqual({
      problems: {},
      settings: { PORT: "8080", HOST: "0.0.0.0" },
      choices: {
        OCR_ENGINE: "baberu",
        PREFERRED_TRANSLATION_ENGINE: "sugoi",
        // Trimmed and without its trailing slash, as Settings would keep it
        SUGOI_URL: "http://127.0.0.1:14366",
        // Answered empty: a clear, not left out
        LLM_URL: "",
        SFX_LEVEL: "mild",
        OCR_MODEL_ENABLED: "true",
        TRANSLATE_MODEL_ENABLED: "true",
        DICT_MODEL_ENABLED: "true",
        TEXT_SEG_MODEL_ENABLED: "true",
        INPAINT_MODEL_ENABLED: "true",
        BUBBLE_MODEL_ENABLED: "false",
      },
    });
  });

  test("the optional servers are kept when given, whichever translator is chosen", () => {
    const { choices, problems } = settingsFromAnswers({
      ocr: "hayai", translator: "llm", deeplKey: "abc:fx", llmUrl: "http://127.0.0.1:11434/v1/", llmModel: " qwen ", llmKey: "k", llmLocalModel: "index-translate-9b",
    });
    expect(problems).toEqual({});
    expect(choices).toMatchObject({ DEEPL_API_KEY: "abc:fx", LLM_URL: "http://127.0.0.1:11434/v1", LLM_MODEL: "qwen", LLM_API_KEY: "k", LLM_LOCAL_MODEL: "index-translate-9b" });
    // Not asked, they are left out: whatever Settings holds stays
    expect(settingsFromAnswers({ ocr: "hayai", translator: "local" }).choices).not.toContainAnyKeys(["DEEPL_API_KEY", "SUGOI_URL", "LLM_URL", "LLM_API_KEY"]);
    // Answered empty, they clear it: a setup run again can take back a key or an address given before
    expect(settingsFromAnswers({ ocr: "hayai", translator: "local", deeplKey: " ", sugoiUrl: "", llmKey: "" }).choices)
      .toMatchObject({ DEEPL_API_KEY: "", SUGOI_URL: "", LLM_API_KEY: "" });
  });

  test("an unasked question writes nothing", () => {
    const { settings } = settingsFromAnswers({ ocr: "hayai", translator: "local" });
    expect(settings.PORT).toBeUndefined();
    expect(settings.HOST).toBeUndefined();
  });

  test("each wrong answer is named, by Settings' own rules", () => {
    expect(settingsFromAnswers({ port: "99999", ocr: "tesseract", translator: "deepl", deeplKey: " " }).problems)
      .toEqual({ port: expect.any(String), ocr: expect.any(String), deeplKey: expect.any(String) });
    expect(settingsFromAnswers({ ocr: "hayai", translator: "sugoi", sugoiUrl: "not an address" }).problems)
      .toEqual({ sugoiUrl: expect.any(String) });
    expect(settingsFromAnswers({ ocr: "hayai", translator: "sugoi" }).problems).toEqual({ sugoiUrl: expect.any(String) });
    expect(settingsFromAnswers({ ocr: "hayai", translator: "google" }).problems).toEqual({ translator: expect.any(String) });
    // A host and port without a scheme parses as a URL, but no request could reach it
    expect(settingsFromAnswers({ ocr: "hayai", translator: "sugoi", sugoiUrl: "localhost:14366" }).problems)
      .toEqual({ sugoiUrl: expect.any(String) });
    expect(settingsFromAnswers({ ocr: "hayai", translator: "sugoi", sugoiUrl: "https://sugoi.lan" }).problems).toEqual({});
    // A line break or tab, which the URL parser would quietly drop, and a key over two lines
    expect(settingsFromAnswers({ ocr: "hayai", translator: "sugoi", sugoiUrl: "http://x.test/\nHOST=0.0.0.0" }).problems)
      .toEqual({ sugoiUrl: expect.any(String) });
    expect(settingsFromAnswers({ ocr: "hayai", translator: "deepl", deeplKey: "abc:fx\nHOST=0.0.0.0" }).problems)
      .toEqual({ deeplKey: expect.any(String) });
    // Optional ones too, when given
    expect(settingsFromAnswers({ ocr: "hayai", translator: "local", llmUrl: "ftp://x", llmKey: "a\tb", llmLocalModel: "gpt-9", sfxLevel: "some" }).problems)
      .toEqual({ llmUrl: expect.any(String), llmKey: expect.any(String), llmLocalModel: expect.any(String), sfxLevel: expect.any(String) });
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
