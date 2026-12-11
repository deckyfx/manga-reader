/**
 * Getting the language model onto this machine: only when asked, only what is missing, and only what it should be.
 *
 * The release and the repo are a server in this process, with an archive of a few lines for llama.cpp and a few words for
 * the model.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { LLAMA_CPP, LLM_MODEL, PINNED_MODELS } from "@/shared/model-pins";
import { llamaHome, llamaServerPath, llmModelPath } from "@/services/llm-files";
import { installLlm, llmNotReady, llmStatus } from "@/services/llm-install";
import { installLlmIfChosen } from "@/services/translator";
import { runtimeSettings } from "@/stores/settings-store";
import { call, signedIn } from "./harness";
import { heldSetting, holdSetting } from "@/runtime-config";
import { readValue, writeValue } from "./settings-values";

const work = mkdtempSync(join(tmpdir(), "llm-install-"));
const sha256 = (data: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");

/** An archive laid out as the releases are: one folder, with a program and a library that is a link to another file. */
function archiveOf(folder: string): Buffer {
  const root = join(work, folder);
  mkdirSync(root);
  writeFileSync(join(root, "llama-server"), "#!/bin/sh\necho fake\n");
  chmodSync(join(root, "llama-server"), 0o755);
  writeFileSync(join(root, "libllama.so.1"), "library");
  symlinkSync("libllama.so.1", join(root, "libllama.so"));
  const file = `${root}.tar.gz`;
  Bun.spawnSync(["tar", "-czf", file, "-C", work, folder]);
  return readFileSync(file);
}
const archive = archiveOf("llama-b1");
const WEIGHTS = "nine billion weights";
const revision = PINNED_MODELS[LLM_MODEL.repo]!.revision;

const hub = { asked: [] as string[], archive: archive as Buffer, weights: WEIGHTS };
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    hub.asked.push(pathname);
    if (pathname === "/release/llama.tar.gz") return new Response(Uint8Array.from(hub.archive));
    if (pathname === `/api/models/${LLM_MODEL.repo}/paths-info/${revision}`) {
      return Response.json([{ type: "file", path: LLM_MODEL.file, size: WEIGHTS.length, oid: "pointer", lfs: { oid: sha256(WEIGHTS) } }]);
    }
    if (pathname === `/${LLM_MODEL.repo}/resolve/${revision}/${LLM_MODEL.file}`) return new Response(hub.weights);
    return new Response("no", { status: 404 });
  },
});

const here = `${process.platform}-${process.arch}`;
const NAMES = ["HF_ENDPOINT", "LLM_MODELS_DIR", "LLAMA_DIR", "LLM_URL", "SUGOI_URL", "DEEPL_API_KEY"] as const;
const before = { env: NAMES.map((name) => [name, readValue(name)] as const), url: LLAMA_CPP.url, bytes: LLM_MODEL.bytes, sha256: LLM_MODEL.sha256, pinned: LLAMA_CPP.archives[here]!, preferred: runtimeSettings.preferredTranslationEngine };
Object.assign(LLAMA_CPP, { url: `http://127.0.0.1:${server.port}/release` });
Object.assign(LLAMA_CPP.archives, { [here]: { name: "llama.tar.gz", sha256: sha256(archive), bytes: archive.length } });
afterAll(async () => {
  Object.assign(LLAMA_CPP, { url: before.url });
  Object.assign(LLM_MODEL, { bytes: before.bytes, sha256: before.sha256 });
  Object.assign(LLAMA_CPP.archives, { [here]: before.pinned });
  runtimeSettings.preferredTranslationEngine = before.preferred;
  for (const [name, value] of before.env) {
    if (value === undefined) writeValue(name, undefined);
    else writeValue(name, value);
  }
  await server.stop(true);
  rmSync(work, { recursive: true, force: true });
});

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(work, "data-"));
  for (const name of NAMES) writeValue(name, undefined);
  Bun.env.HF_ENDPOINT = `http://127.0.0.1:${server.port}`;
  Bun.env.LLM_MODELS_DIR = join(home, "models");
  Bun.env.LLAMA_DIR = join(home, "llama");
  runtimeSettings.preferredTranslationEngine = "auto";
  // The room for it is asked of the disk, and a temporary folder needn't have gigabytes
  // The catalogue holds the real model's hash; the stand-in's is this
  Object.assign(LLM_MODEL, { bytes: 1_000_000, sha256: sha256(WEIGHTS) });
  Object.assign(hub, { asked: [], archive, weights: WEIGHTS });
});
const asked = (part: string): number => hub.asked.filter((path) => path.includes(part)).length;

describe("installing the language model", () => {
  test("fetches llama.cpp and the model, and then it is ready", async () => {
    expect(llmStatus()).toMatchObject({ ready: false, supported: true, installing: false, downloadBytes: archive.length + LLM_MODEL.bytes });
    expect(llmNotReady()).toMatch(/isn't installed/);
    const going = installLlm();
    // Asking again while it goes on is the same download
    expect(installLlm()).toBe(going);
    expect(llmStatus()).toMatchObject({ installing: true, progress: 0 });
    expect(llmNotReady()).toMatch(/still downloading/);
    await going;
    expect(llmStatus()).toMatchObject({ ready: true, installing: false, progress: null, downloadBytes: 0, error: null });
    expect(llmNotReady()).toBeNull();
    expect(readFileSync(llmModelPath(), "utf8")).toBe(WEIGHTS);
    // Runnable, and with its links: they are how its libraries find each other
    expect(Bun.spawnSync([llamaServerPath()]).stdout.toString()).toBe("fake\n");
    expect(lstatSync(join(llamaHome(), "libllama.so")).isSymbolicLink()).toBe(true);
    expect(readdirSync(join(home, "llama"))).toEqual([basename(llamaHome())]);
    hub.asked = [];
    await installLlm();
    expect(hub.asked).toEqual([]);
  });

  test("takes an archive that isn't the pinned one for damage, and runs none of it", async () => {
    hub.archive = archiveOf("llama-other");
    await expect(installLlm()).rejects.toThrow(/arrived damaged/);
    expect(existsSync(llamaServerPath())).toBe(false);
    expect(readdirSync(join(home, "llama"))).toEqual([]);
    expect(llmStatus()).toMatchObject({ ready: false, installing: false });
    expect(llmNotReady()).toMatch(/arrived damaged/);
    // The next attempt starts clean, and its success is the end of the complaint
    hub.archive = archive;
    await installLlm();
    expect(llmStatus()).toMatchObject({ ready: true, error: null });
  });

  test("refuses a model with the wrong contents", async () => {
    hub.weights = "nine billion weighs!";
    await expect(installLlm()).rejects.toThrow(/arrived damaged/);
    expect(llmStatus().ready).toBe(false);
    // llama.cpp did arrive, and isn't fetched again
    hub.weights = WEIGHTS;
    await installLlm();
    expect(asked("/release/")).toBe(1);
  });

  test("refuses a model the hub vouches for but the catalogue doesn't: its file is not kept", async () => {
    // Hugging Face's hash and the file agree, but neither is the one this server was checked with
    Object.assign(LLM_MODEL, { sha256: sha256("other weights") });
    await expect(installLlm()).rejects.toThrow(/not the file this server was checked with/);
    expect(existsSync(llmModelPath())).toBe(false);
    expect(llmStatus().ready).toBe(false);
  });

  test("says so before it starts when the disk has no room for it", async () => {
    Object.assign(LLM_MODEL, { bytes: 1e18 });
    await expect(installLlm()).rejects.toThrow(/to download and only .* free/);
    expect(hub.asked).toEqual([]);
  });

  test("recognises files that are there already, whoever put them there", async () => {
    mkdirSync(join(home, "models"));
    mkdirSync(llamaHome(), { recursive: true });
    writeFileSync(llamaServerPath(), "#!/bin/sh\n");
    writeFileSync(llmModelPath(), WEIGHTS);
    await installLlm();
    expect(asked("/release/") + asked("/resolve/")).toBe(0);
    expect(llmStatus().ready).toBe(true);
  });

  test("a model somebody put there under the name, not the hub's, is theirs: kept and used, never removed", async () => {
    mkdirSync(join(home, "models"));
    mkdirSync(llamaHome(), { recursive: true });
    writeFileSync(llamaServerPath(), "#!/bin/sh\n");
    // Neither the hub's file nor the catalogue's: their own fine-tune, say
    writeFileSync(llmModelPath(), "somebody's own weights");
    await installLlm();
    expect(readFileSync(llmModelPath(), "utf8")).toBe("somebody's own weights");
    expect(llmStatus().ready).toBe(true);
    expect(asked("/resolve/")).toBe(0);
  });

  test("doesn't take another machine's llama.cpp, left in a shared data folder, for this one's", () => {
    mkdirSync(join(home, "models"));
    writeFileSync(llmModelPath(), WEIGHTS);
    truncateSync(llmModelPath(), LLM_MODEL.bytes);
    const other = process.platform === "darwin" ? "linux" : "darwin";
    for (const folder of [LLAMA_CPP.build, `${LLAMA_CPP.build}-${other}-${process.arch}`]) {
      mkdirSync(join(home, "llama", folder), { recursive: true });
      writeFileSync(join(home, "llama", folder, "llama-server"), "#!/bin/sh\n");
    }
    expect(llmStatus().ready).toBe(false);
    mkdirSync(llamaHome());
    writeFileSync(llamaServerPath(), "#!/bin/sh\n");
    expect(llmStatus().ready).toBe(true);
  });

  test("goes by the size until a file has been looked at", () => {
    mkdirSync(join(home, "models"));
    mkdirSync(llamaHome(), { recursive: true });
    writeFileSync(llamaServerPath(), "#!/bin/sh\n");
    writeFileSync(llmModelPath(), "the beginning of a copy");
    expect(llmStatus().ready).toBe(false);
    // All of it as far as anybody can tell without reading gigabytes; a hole takes no room
    truncateSync(llmModelPath(), LLM_MODEL.bytes);
    expect(llmStatus().ready).toBe(true);
  });
});

describe("when it is fetched", () => {
  test("not by a start of a server that translates with something else, or with a model elsewhere", async () => {
    installLlmIfChosen();
    runtimeSettings.preferredTranslationEngine = "llm";
    holdSetting("LLM_URL", "http://127.0.0.1:1/v1");
    installLlmIfChosen();
    await Bun.sleep(30);
    expect(hub.asked).toEqual([]);
    // Not even tried: what isn't the server's to have isn't an attempt that failed either
    expect(llmStatus()).toMatchObject({ installing: false, error: null });
  });

  test("by a start of one that is set to it", async () => {
    runtimeSettings.preferredTranslationEngine = "llm";
    installLlmIfChosen();
    expect(llmStatus().installing).toBe(true);
    await installLlm();
    expect(llmStatus().ready).toBe(true);
  });

  test("by an admin in Settings, who is answered before it is there", async () => {
    const { cookie } = await signedIn("admin");
    const started = await call<{ installing: boolean; ready: boolean; download_bytes: number }>("POST", "/api/settings/llm/download", undefined, { cookie });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ installing: true, ready: false });
    while (llmStatus().installing) await Bun.sleep(5);
    expect((await call<{ llm: { ready: boolean } }>("GET", "/api/settings", undefined, { cookie })).body.llm.ready).toBe(true);
  });
});
