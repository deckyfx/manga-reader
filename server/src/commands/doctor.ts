/**
 * What this machine can and cannot run, said plainly.
 *
 * The executable is not self-sufficient: it carries its code and its fonts, but the shared libraries its native
 * parts open live beside it, the models are downloaded, and everything it keeps lives in a directory it must be
 * able to write. Each of those fails in its own way and usually at the worst moment — half a page into a run, or
 * ten minutes into a download. This checks them all before any of that, and says which one is wrong.
 *
 * It exits 0 when the server could run, and 1 when something would stop it — so a machine, not just a person, can
 * read the answer.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { arch, cpus, freemem, platform, release, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { env } from "@/env";
import { archive, llamaServerPath, missingBytes } from "@/services/llm-files";
import { configuredModels, fileNames, modelState, readRecord, type ModelSource } from "@/services/model-record";
import { databasePath, firstRunFacts, needsFirstRunSetup } from "@/setup/first-run";
import { setupKeyPath } from "@/setup/setup-key";
import { dataDirOf, dataDirSettingsPath, envFilePath } from "@/setup/settings-file";

type State = "ok" | "warn" | "bad";

interface Check {
  area: string;
  state: State;
  detail: string;
}

const gb = (bytes: number): string => `${(bytes / 1_073_741_824).toFixed(1)} GB`;
const mb = (bytes: number): string => `${Math.round(bytes / 1_048_576)} MB`;

/** Whether this is the compiled executable rather than a run from source. */
const compiled = (): boolean => Bun.main.startsWith("/$bunfs/");

/** Bytes in a directory, one level deep — enough to say whether a model looks downloaded. */
function sizeOf(dir: string): number {
  try {
    return readdirSync(dir).reduce((sum, entry) => {
      try {
        const stat = statSync(join(dir, entry));
        return sum + (stat.isFile() ? stat.size : 0);
      } catch {
        return sum;
      }
    }, 0);
  } catch {
    return 0;
  }
}

/** The machine, and what this build is. */
function environment(): Check[] {
  const checks: Check[] = [
    { area: "host", state: "ok", detail: `${platform()} ${arch()}, kernel ${release()}, ${cpus().length} cores, ${gb(totalmem())} memory (${gb(freemem())} free)` },
    { area: "runtime", state: "ok", detail: `bun ${Bun.version}${compiled() ? ", compiled executable" : ", from source"}` },
  ];
  // A page's heaviest stage has been measured needing about a gigabyte above the models
  if (totalmem() < 4 * 1_073_741_824) {
    checks.push({ area: "memory", state: "warn", detail: `${gb(totalmem())} is tight — the models alone hold about 2 GB once loaded` });
  }
  return checks;
}

/** The shared libraries the embedded addons open, and whether the addons in fact load. */
async function natives(): Promise<Check[]> {
  const checks: Check[] = [];
  if (compiled()) {
    const dir = join(dirname(process.execPath), "lib");
    const found = existsSync(dir) ? readdirSync(dir).filter((f) => f.includes(".so")) : [];
    checks.push(
      found.length > 0
        ? { area: "libraries", state: "ok", detail: `${found.join(", ")} in ${dir}` }
        : { area: "libraries", state: "bad", detail: `nothing in ${dir} — the executable needs its lib/ directory beside it` },
    );
  }
  try {
    const ort = await import("onnxruntime-node");
    checks.push({ area: "onnxruntime", state: typeof ort.InferenceSession === "function" ? "ok" : "bad", detail: "loads" });
  } catch (err) {
    checks.push({ area: "onnxruntime", state: "bad", detail: err instanceof Error ? err.message : String(err) });
  }
  try {
    const sharp = (await import("@/lib/sharp")).default;
    const { vips } = sharp.versions as { vips?: string };
    await sharp({ create: { width: 8, height: 8, channels: 3, background: "#fff" } }).png().toBuffer();
    checks.push({ area: "sharp", state: "ok", detail: `works${vips ? `, libvips ${vips}` : ""}` });
  } catch (err) {
    checks.push({ area: "sharp", state: "bad", detail: err instanceof Error ? err.message : String(err) });
  }
  return checks;
}

/** The lettering fonts, which travel inside the executable rather than beside it, and any installed beside them. */
export async function fonts(): Promise<Check[]> {
  try {
    const { fontsDir, getTypesetter, listInstalledFonts } = await import("@/services/typeset-service");
    await getTypesetter();
    const checks: Check[] = [{ area: "fonts", state: "ok", detail: "the three Anime Ace faces and their symbols load and parse" }];
    // Fonts somebody put in the fonts folder for lettering styles: one that doesn't parse letters as Anime Ace instead
    const installed = (await listInstalledFonts()).map((font) => font.file);
    const typesetter = await getTypesetter(installed);
    const unread = installed.filter((file) => !typesetter.hasFont(file));
    if (installed.length === 0) checks.push({ area: "fonts", state: "ok", detail: `none installed — .ttf or .otf files in ${fontsDir()} can be chosen for styles` });
    else if (unread.length > 0) checks.push({ area: "fonts", state: "warn", detail: `${unread.join(", ")} in ${fontsDir()} can't be read; lettering in them falls back to Anime Ace` });
    else checks.push({ area: "fonts", state: "ok", detail: `${installed.length} installed in ${fontsDir()}: ${installed.join(", ")}` });
    return checks;
  } catch (err) {
    return [{ area: "fonts", state: "bad", detail: err instanceof Error ? err.message : String(err) }];
  }
}

/** Which version of a model the files are, as far as the record beside them says. Nothing is hashed or asked for. */
function revisionOf(source: ModelSource): { state: State; detail: string } {
  const record = readRecord(source.dir)[source.origin];
  const asked = source.revision.slice(0, 12);
  const theirs = !source.knownRevisions;
  const older = fileNames(source).map((name) => record?.files[name]?.revision).find((revision) => revision && revision !== source.revision);
  switch (modelState(source, record)) {
    case "current":
      return { state: "ok", detail: asked ? `revision ${asked}, verified` : "downloaded here, from an address without a hash to check" };
    case "foreign":
      return { state: "warn", detail: `some of it is not from ${source.origin}, so it is never updated; empty the folder to have revision ${asked}` };
    default:
      if (theirs) return { state: "ok", detail: "your own choice of model, left as it is" };
      return older
        ? { state: "warn", detail: `revision ${older.slice(0, 12)}; the next start moves it to ${asked}` }
        : { state: "ok", detail: `not checked against revision ${asked} yet; the next start does, and fetches what differs` };
  }
}

/** Every model this server is set up to use: is it switched on, is it actually there, and which version is it? */
function models(): Check[] {
  const wanted: { area: string; on: boolean; dir: string; files: string[]; source?: ModelSource }[] = [
    ...configuredModels().map(({ area, enabled, source }) => ({ area, on: enabled, dir: source.dir, files: source.files, source })),
    { area: "dictionary", on: env.DICT_MODEL_ENABLED, dir: env.DICT_DIR, files: [] },
  ];
  return wanted.map(({ area, on, dir, files, source }) => {
    if (!on) return { area, state: "ok" as State, detail: "switched off" };
    const missing = files.filter((file) => !existsSync(join(dir, file.split("/").pop() ?? file)));
    const size = sizeOf(dir);
    if (!existsSync(dir) || size === 0) return { area, state: "warn" as State, detail: `nothing in ${dir} yet — it downloads on the next start` };
    if (missing.length > 0) return { area, state: "warn" as State, detail: `${missing.join(", ")} missing from ${dir} — they download on the next start` };
    const version = source ? revisionOf(source) : { state: "ok" as State, detail: "" };
    return { area, state: version.state, detail: `${mb(size)} in ${dir}${version.detail ? ` — ${version.detail}` : ""}` };
  });
}

/**
 * The language model, when it is what this server translates with. Going by the settings file: a choice made in Settings is
 * in the database, which a question about the machine doesn't open.
 */
function languageModel(): Check[] {
  const area = "language model";
  const chosen = env.PREFERRED_TRANSLATION_ENGINE === "llm";
  if (env.LLM_URL) return [{ area, state: "ok", detail: `at ${env.LLM_URL}${env.LLM_MODEL ? `, ${env.LLM_MODEL}` : ""}` }];
  if (!archive()) return [{ area, state: chosen ? "warn" : "ok", detail: `no llama.cpp build for ${platform()} ${arch()}; LLM_URL can name one elsewhere` }];
  const missing = missingBytes();
  if (missing > 0) {
    return [chosen
      ? { area, state: "warn", detail: `${gb(missing)} still to download — it does in the background after the next start` }
      : { area, state: "ok", detail: "not installed; it can be, in Settings" }];
  }
  // It brings its own libraries and needs a few of the system's, and a missing one only shows when it is run
  let program: ReturnType<typeof Bun.spawnSync>;
  try {
    program = Bun.spawnSync([llamaServerPath(), "--version"], { stdout: "ignore", stderr: "pipe" });
  } catch (err) {
    // One that can't be launched at all (not executable, built for another machine) throws rather than failing
    return [{ area, state: "warn", detail: `llama.cpp can't be run here: ${err instanceof Error ? err.message : String(err)}` }];
  }
  return [program.success
    ? { area, state: "ok", detail: `${mb(sizeOf(env.LLM_MODELS_DIR))} in ${env.LLM_MODELS_DIR}, and llama.cpp runs here` }
    : { area, state: "warn", detail: `llama.cpp doesn't run here: ${program.stderr?.toString().trim().split("\n")[0] || "it said nothing"}` }];
}

/** Where everything is kept, and whether it can be written to. */
async function storage(): Promise<Check[]> {
  const checks: Check[] = [];
  const dir = env.DATA_DIR;
  // Written to only if it is already there: a question about the machine should not leave anything behind
  const probeIn = existsSync(dir) ? dir : dirname(dir) || ".";
  try {
    const probe = join(probeIn, `.doctor-${Math.random().toString(36).slice(2)}`);
    await Bun.write(probe, "");
    await Bun.file(probe).delete();
    checks.push(
      existsSync(dir)
        ? { area: "data dir", state: "ok", detail: `${dir}, writable` }
        : { area: "data dir", state: "ok", detail: `${dir} — not there yet; it is made on the first start, and ${probeIn} can be written` },
    );
  } catch (err) {
    checks.push({ area: "data dir", state: "bad", detail: `${probeIn} cannot be written: ${err instanceof Error ? err.message : String(err)}` });
  }
  const db = env.DATABASE_URL.replace(/^file:/, "");
  checks.push(
    existsSync(db)
      ? { area: "database", state: "ok", detail: `${db}, ${mb(sizeOf(dirname(db)))} in its folder` }
      : { area: "database", state: "warn", detail: `${db} not there yet — it is created, and migrated, on the first start` },
  );
  const secret = env.SECRET_KEY_FILE;
  checks.push({
    area: "secret key",
    state: "ok",
    // Never its contents: it encrypts the authenticator secrets, and this output is the sort of thing people paste
    detail: existsSync(secret) ? `${secret} (keep it with the database — without it, enrolled authenticator apps stop working)` : `${secret} — made on first use`,
  });
  return checks;
}

/**
 * Whether this server is set up: which settings files it reads, whether its database is there, and whether a setup
 * key is waiting. Reads only; the accounts themselves are in the database, which a question about the machine
 * doesn't open.
 */
export function setupState(): Check[] {
  const facts = firstRunFacts();
  const envFile = envFilePath();
  const dataDirFile = dataDirSettingsPath(dataDirOf());
  const found = [facts.envFile ? envFile : null, facts.dataDirSettings ? dataDirFile : null].filter((path) => path !== null);
  const checks: Check[] = [
    found.length > 0
      ? { area: "settings", state: "ok", detail: `read from ${found.join(", then ")} (the environment wins over both)` }
      : { area: "settings", state: "ok", detail: `no settings file (looked for ${envFile} and ${dataDirFile}); the environment and defaults decide` },
    facts.database
      ? { area: "database", state: "ok", detail: `${databasePath()} is there` }
      : { area: "database", state: "ok", detail: `${databasePath()} isn't there yet${facts.databaseUrl ? " (DATABASE_URL names it)" : ""}` },
  ];
  if (needsFirstRunSetup(facts)) {
    checks.push({ area: "set up", state: "warn", detail: "not yet — the next start runs the first-run setup (in the terminal, or a browser page with a setup key)" });
  } else if (needsFirstRunSetup({ ...facts, skipped: false })) {
    checks.push({ area: "set up", state: "ok", detail: "skipped (MANGA_READER_SETUP=skip): it starts on its defaults and environment; make the admin at /setup with the setup key the log prints" });
  } else {
    checks.push({ area: "set up", state: "ok", detail: "yes; the first-run setup won't run" });
  }
  const keyFile = setupKeyPath(dataDirOf());
  if (existsSync(keyFile)) {
    // The file outlives the server that wrote it, and a server that isn't running isn't waiting for anybody: whether
    // the key still works is the running server's to say, not the file's
    checks.push({
      area: "setup key",
      state: "warn",
      detail: `${keyFile} is there: a server started with no admin account wrote it. It works only while that server runs and is still being set up (each start makes a new one, and setup removes it); otherwise it is stale and can be deleted`,
    });
  }
  return checks;
}

const MARK: Record<State, string> = { ok: "ok  ", warn: "warn", bad: "BAD " };

/** Runs every check, prints them, and exits 1 if anything would stop the server. */
export async function runDoctor(): Promise<never> {
  const { SERVER_VERSION } = await import("@/lib/server-version");
  console.log(`manga-reader ${SERVER_VERSION} — checking this machine\n`);

  const groups: [string, Check[]][] = [
    ["Machine", environment()],
    ["Native parts", await natives()],
    ["Fonts", await fonts()],
    ["Models", [...models(), ...languageModel()]],
    ["Storage", await storage()],
    ["Setup", setupState()],
  ];

  let bad = 0;
  let warned = 0;
  for (const [title, checks] of groups) {
    console.log(`${title}`);
    for (const check of checks) {
      if (check.state === "bad") bad++;
      if (check.state === "warn") warned++;
      console.log(`  [${MARK[check.state]}] ${check.area.padEnd(14)} ${check.detail}`);
    }
    console.log("");
  }

  if (bad > 0) console.log(`${bad} thing${bad === 1 ? "" : "s"} would stop the server${warned > 0 ? `, and ${warned} worth knowing about` : ""}.`);
  else if (warned > 0) console.log(`Nothing would stop it; ${warned} thing${warned === 1 ? "" : "s"} worth knowing about.`);
  else console.log("Everything this server needs is here.");

  process.exit(bad > 0 ? 1 : 0);
}
