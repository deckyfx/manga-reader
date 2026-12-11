/**
 * The two things the `llm` translator needs on this machine: llama.cpp, and the model it runs. Together they are about
 * 6 GB, so they are only ever fetched on purpose — by an admin in Settings, or at a start of a server whose translator is
 * already set to it — and never because a page happened to need them.
 *
 * With a language-model server set in Settings the model is somebody else's to run, and nothing here is needed.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync } from "node:fs";
import { basename, join } from "node:path";
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { runtime } from "@/runtime-config";
import { childLogger } from "@/lib/logger";
import { LLAMA_CPP, type LlamaArchive } from "@/shared/model-pins";
import { archive, chosenLlmModel, LLAMA_SERVER, llamaHome, missingBytes, modelHere, programHere } from "@/services/llm-files";
import { fetchFile, formatBytes } from "@/services/model-downloader";
import { installModel } from "@/services/model-installer";
import { llmModelSource, readRecord } from "@/services/model-record";

const log = childLogger("llm");

/** What the downloads are called in the log and in /health. */
const PROGRAM_LABEL = "LLM/llama.cpp";
const modelLabel = (): string => `LLM/${chosenLlmModel().file}`;

/** Room to leave on the disk besides the files themselves. */
const SPARE_BYTES = 1024 ** 3;

/** What there is to say about the language model, for Settings. */
export interface LlmStatus {
  /** Whether pages can be translated with it. */
  ready: boolean;
  /** The address it is at when somebody else runs it; empty for the server's own. */
  url: string;
  model: string;
  /** The catalogue entry chosen for the server's own (shared/model-pins.ts LLM_MODELS). */
  localModel: string;
  /** Whether the server's own can run on this kind of machine at all. */
  supported: boolean;
  /** What is left to download, in bytes; 0 when it is all here, or isn't the server's to have. */
  downloadBytes: number;
  installing: boolean;
  /** How far the download is, 0–100; null when nothing is being downloaded. */
  progress: number | null;
  /** Why the last attempt to install it failed. */
  error: string | null;
}

let installation: Promise<void> | null = null;
let lastError: string | null = null;

/** The model is all but the last hundredth of it, so its progress is the progress. */
function progress(): number | null {
  if (!installation) return null;
  return Math.max(0, bootState.downloadProgress.get(modelLabel()) ?? 0);
}

export function llmStatus(): LlmStatus {
  const remote = runtime.LLM_URL !== "";
  return {
    ready: remote || (programHere() && modelHere()),
    url: runtime.LLM_URL,
    model: remote ? runtime.LLM_MODEL : chosenLlmModel().repo,
    localModel: runtime.LLM_LOCAL_MODEL,
    supported: remote || archive() !== undefined,
    downloadBytes: remote ? 0 : missingBytes(),
    installing: installation !== null,
    progress: progress(),
    error: lastError,
  };
}

/** Why the server can't translate with its language model yet, in words for whoever asked it to; null when it can. */
export function llmNotReady(): string | null {
  const status = llmStatus();
  if (status.ready) return null;
  if (status.installing) return `The language model is still downloading (${status.progress ?? 0}%)`;
  if (!status.supported) return `There is no llama.cpp build for ${process.platform} ${process.arch}; set a language-model server's address in Settings, or choose another translator`;
  return `The language model isn't installed${status.error ? ` (${status.error})` : ""} — an admin can download it in Settings, or choose another translator`;
}

/**
 * Fetches whatever is missing, and checks what isn't. Asking while it is already being done joins in.
 *
 * Files that are there and whole are recognised rather than fetched again, whoever put them there.
 */
export function installLlm(): Promise<void> {
  installation ??= install()
    .then(() => {
      lastError = null;
    })
    .catch((err: unknown) => {
      lastError = err instanceof Error ? err.message : String(err);
      log.error({ err }, "Installing the language model failed");
      throw err;
    })
    .finally(() => {
      installation = null;
    });
  return installation;
}

async function install(): Promise<void> {
  if (runtime.LLM_URL) throw new Error("A language-model server is set in Settings, so there is none to install here");
  const build = archive();
  if (!build) throw new Error(`there is no llama.cpp build for ${process.platform} ${process.arch}`);
  const needed = missingBytes();
  if (needed > 0) {
    mkdirSync(env.LLM_MODELS_DIR, { recursive: true });
    const disk = statfsSync(env.LLM_MODELS_DIR);
    const free = disk.bavail * disk.bsize;
    if (free < needed + SPARE_BYTES) {
      throw new Error(`${formatBytes(needed)} to download and only ${formatBytes(free)} free in ${env.LLM_MODELS_DIR}`);
    }
    log.info(`Installing the language model: ${formatBytes(needed)} to download`);
  }
  if (!programHere()) await installProgram(build);
  // Both taken now: another model chosen while this one downloads mustn't be checked in its place
  const wanted = chosenLlmModel();
  const source = llmModelSource();
  await installModel(source);
  // Held to Hugging Face's published hash by the installer, and to the catalogue's too: a pin that moved under the same
  // revision, or a hub that answered with another file, is caught here rather than run
  const file = readRecord(source.dir)[source.origin]?.files[wanted.file];
  // A file the server downloaded at its pin is held to the catalogue; one somebody put there under the name (a revision
  // of null: no version of the repo has it) is theirs, kept and used as the installer keeps it, never removed here
  if (file && file.revision !== null && file.sha256 !== wanted.sha256) {
    // Not kept: a file that is there would be taken for the model the next time anything looked
    rmSync(join(source.dir, wanted.file), { force: true });
    throw new Error(`${wanted.file} is not the file this server was checked with (its sha256 differs)`);
  }
  if (needed > 0) log.info("The language model is installed");
}

/** Downloads llama.cpp, holds it to its hash, and unpacks it beside where it goes before giving it its name. */
async function installProgram(build: LlamaArchive): Promise<void> {
  const staging = join(env.LLAMA_DIR, `.incoming-${basename(llamaHome())}`);
  rmSync(staging, { recursive: true, force: true });
  const unpacked = join(staging, "unpacked");
  mkdirSync(unpacked, { recursive: true });
  try {
    const file = join(staging, build.name);
    await fetchFile(`${LLAMA_CPP.url}/${build.name}`, file, PROGRAM_LABEL, {
      size: build.bytes,
      verify: async (path) => {
        const sha256 = new Bun.CryptoHasher("sha256");
        for await (const chunk of Bun.file(path).stream()) sha256.update(chunk);
        if (sha256.digest("hex") !== build.sha256) throw new Error(`${build.name} arrived damaged: its hash is not the one this server expects`);
      },
    });
    await unpack(file, unpacked);
    // The releases for Linux and macOS keep everything in one folder; the ones for Windows don't
    const entries = readdirSync(unpacked);
    const root = entries.includes(LLAMA_SERVER) ? unpacked : join(unpacked, entries[0] ?? "");
    if (!existsSync(join(root, LLAMA_SERVER))) throw new Error(`${build.name} has no ${LLAMA_SERVER} in it`);
    const home = llamaHome();
    // Only ever the remains of something: with the program in it this wouldn't be running
    rmSync(home, { recursive: true, force: true });
    renameSync(root, home);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * The system's own tar, which every system this runs on has and which keeps the links and the modes. Windows' reads zip
 * too, but another tar may come first in the PATH there, and that one doesn't.
 */
async function unpack(file: string, into: string): Promise<void> {
  const program = process.platform === "win32" ? join(Bun.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const tar = Bun.spawn([program, "-xf", file, "-C", into], { stdout: "ignore", stderr: "pipe" });
  const [complaint, code] = await Promise.all([new Response(tar.stderr).text(), tar.exited]);
  if (code !== 0) throw new Error(`couldn't unpack llama.cpp: ${complaint.trim() || `tar exited with ${code}`}`);
}
