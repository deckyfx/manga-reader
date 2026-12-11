/**
 * Bringing model files to a pinned revision: what is downloaded, what is replaced, and above all what is not.
 *
 * Hugging Face here is a server in this process with a few words for weights. Nothing leaves the machine.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { OCR_ENGINES, PINNED_MODELS } from "@/shared/model-pins";
import { installModel } from "@/services/model-installer";
import { configuredModels, modelState, readRecord, writeRecord, type ModelSource } from "@/services/model-record";
import { heldSetting, holdSetting } from "@/runtime-config";
import { readValue, writeValue } from "./settings-values";

// ── A Hugging Face of one's own ──────────────────────────────────────────────

const REPO = "somebody/ocr";
const V1 = "1".repeat(40);
const V2 = "2".repeat(40);
const V3 = "3".repeat(40);
const PATHS = ["onnx/encoder.onnx", "onnx/decoder.onnx", "tokenizer/vocab.json"];

/** The encoder and decoder change with each version, the vocabulary never does. */
const contents = (version: string): Record<string, string> => ({
  "onnx/encoder.onnx": `encoder ${version}`,
  "onnx/decoder.onnx": `decoder ${version}`,
  "tokenizer/vocab.json": `["あ","い"]`,
});
const REVISIONS: Record<string, Record<string, string>> = { [V1]: contents("one"), [V2]: contents("two"), [V3]: contents("three") };

const hub = {
  main: V3,
  asked: 0,
  downloaded: [] as string[],
  /** A path that answers with an error, or with the wrong bytes. */
  failing: "",
  damaged: "",
  down: false,
};

const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const gitOid = (text: string): string => new Bun.CryptoHasher("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    hub.asked++;
    if (hub.down) return new Response("no", { status: 503 });
    if (pathname === "/release/detector.onnx") return new Response("the detector");
    const revision = pathname.match(/^\/api\/models\/somebody\/ocr\/revision\/(.+)$/)?.[1];
    if (revision) return revision === "main" ? Response.json({ sha: hub.main }) : new Response("no", { status: 404 });
    const listed = REVISIONS[pathname.match(/^\/api\/models\/somebody\/ocr\/paths-info\/(.+)$/)?.[1] ?? ""];
    if (listed) {
      const { paths } = (await request.json()) as { paths: string[] };
      return Response.json(paths.filter((path) => path in listed).map((path) => ({
        type: "file", path, size: Buffer.byteLength(listed[path]), oid: gitOid(listed[path]),
        // Large files are the ones with a sha256; for those, git only knows a pointer
        ...(path.endsWith(".onnx") ? { oid: gitOid("pointer"), lfs: { oid: sha256(listed[path]) } } : {}),
      })));
    }
    const [, at, path] = pathname.match(/^\/somebody\/ocr\/resolve\/([^/]+)\/(.+)$/) ?? [];
    const body = REVISIONS[at ?? ""]?.[path ?? ""];
    if (body === undefined || path === hub.failing) return new Response("no", { status: 500 });
    hub.downloaded.push(`${path}@${at?.[0]}`);
    return new Response(path === hub.damaged ? "garbage" : body);
  },
});

const endpointBefore = Bun.env.HF_ENDPOINT;
Bun.env.HF_ENDPOINT = `http://127.0.0.1:${server.port}`;
afterAll(async () => {
  if (endpointBefore === undefined) delete Bun.env.HF_ENDPOINT;
  else Bun.env.HF_ENDPOINT = endpointBefore;
  await server.stop(true);
});

// ── A model folder ───────────────────────────────────────────────────────────

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "model-install-"));
  Object.assign(hub, { main: V3, asked: 0, downloaded: [], failing: "", damaged: "", down: false });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A model the server chose, pinned; `known` are the revisions it may find on an older install. */
const pinned = (revision: string, known: string[] = [V1, V2]): ModelSource =>
  ({ label: "OCR", origin: REPO, revision, direct: false, knownRevisions: known, dir, files: PATHS });
/** The same repo as somebody's own choice. */
const custom = (revision = "main"): ModelSource => ({ label: "OCR", origin: REPO, revision, direct: false, dir, files: PATHS });

const read = (name: string): string => readFileSync(join(dir, name), "utf8");
const set = (): string[] => ["encoder.onnx", "decoder.onnx", "vocab.json"].map(read);
const version = (name: string): string[] => Object.values(contents(name));
/** An install from before there was a record: the files, and nothing else. */
function oldInstall(name: string): void {
  for (const [path, body] of Object.entries(contents(name))) writeFileSync(join(dir, path.split("/")[1]), body);
}
const leftovers = (): string[] => readdirSync(dir).filter((entry) => entry.startsWith(".incoming") || entry.endsWith(".tmp"));

// ── Tests ────────────────────────────────────────────────────────────────────

describe("a model the server chose", () => {
  test("is downloaded at its pin, whatever main is", async () => {
    await installModel(pinned(V2));
    expect(set()).toEqual(version("two"));
    expect(hub.downloaded).toEqual(PATHS.map((path) => `${path}@2`));
    expect(leftovers()).toEqual([]);
  });

  test("is not asked about or hashed again once it has been verified", async () => {
    await installModel(pinned(V2));
    const [name, stat] = [join(dir, "encoder.onnx"), statSync(join(dir, "encoder.onnx"))];
    // Other bytes with the same size and time: only somebody who read the file would notice
    writeFileSync(name, "ENCODER TWO");
    utimesSync(name, stat.atimeMs / 1000, stat.mtimeMs / 1000);
    writeRecord(dir, { [REPO]: { ...readRecord(dir)[REPO], files: { ...readRecord(dir)[REPO].files, "encoder.onnx": { ...readRecord(dir)[REPO].files["encoder.onnx"], mtimeMs: statSync(name).mtimeMs } } } });
    hub.asked = 0;
    await installModel(pinned(V2));
    expect(hub.asked).toBe(0);
    expect(read("encoder.onnx")).toBe("ENCODER TWO");
  });

  test("is checked again, not given up on, when its record is JSON but not a record", async () => {
    await installModel(pinned(V2));
    const good = readRecord(dir)[REPO];
    const { files, ...noFiles } = good;
    const broken = [
      null, [], "text", { [REPO]: null }, { [REPO]: noFiles }, { [REPO]: { ...good, files: null } }, { [REPO]: { ...good, revision: 2 } },
      { [REPO]: { ...good, files: { ...files, "encoder.onnx": { ...files["encoder.onnx"], revision: undefined } } } },
    ];
    for (const record of broken) {
      writeFileSync(join(dir, ".models.json"), JSON.stringify(record));
      expect(readRecord(dir)).toEqual({});
      await installModel(pinned(V2));
      expect(readRecord(dir)).toEqual({ [REPO]: good });
    }
    // Another model's entry in the same folder is no worse for it
    writeFileSync(join(dir, ".models.json"), JSON.stringify({ [REPO]: good, "somebody/else": { files: null } }));
    expect(readRecord(dir)).toEqual({ [REPO]: good });
    expect(hub.downloaded).toHaveLength(PATHS.length);
  });

  test("moves an older install to the new pin, downloading only what changed", async () => {
    oldInstall("one");
    await installModel(pinned(V2));
    expect(set()).toEqual(version("two"));
    expect(hub.downloaded).toEqual(["onnx/encoder.onnx@2", "onnx/decoder.onnx@2"]);
    expect(modelState(pinned(V2), readRecord(dir)[REPO])).toBe("current");
    expect(leftovers()).toEqual([]);
  });

  test("downloads nothing when the files an older install has are already the pin's", async () => {
    oldInstall("two");
    await installModel(pinned(V2));
    expect(hub.downloaded).toEqual([]);
    expect(modelState(pinned(V2), readRecord(dir)[REPO])).toBe("current");
  });

  test("mends a set that was put together from two versions", async () => {
    oldInstall("one");
    writeFileSync(join(dir, "decoder.onnx"), "decoder two");
    await installModel(pinned(V2));
    expect(set()).toEqual(version("two"));
    expect(hub.downloaded).toEqual(["onnx/encoder.onnx@2"]);
  });

  test("goes back when an older revision is asked for", async () => {
    await installModel(pinned(V2));
    await installModel(pinned(V1));
    expect(set()).toEqual(version("one"));
  });
});

describe("when the new version can't be had", () => {
  test("a download that fails halfway leaves the old set whole, and is picked up where it stopped", async () => {
    oldInstall("one");
    hub.failing = "onnx/decoder.onnx";
    await installModel(pinned(V2));
    expect(set()).toEqual(version("one"));

    hub.failing = "";
    await installModel(pinned(V2));
    expect(set()).toEqual(version("two"));
    // The encoder had arrived the first time
    expect(hub.downloaded).toEqual(["onnx/encoder.onnx@2", "onnx/decoder.onnx@2"]);
  });

  test("a file that arrives damaged is refused", async () => {
    oldInstall("one");
    hub.damaged = "onnx/decoder.onnx";
    await installModel(pinned(V2));
    expect(set()).toEqual(version("one"));
    // It stopped short, and /health shouldn't go on saying it is on its way
    expect(bootState.activeDownloads).toEqual({});
  });

  test("without a network the old files are used", async () => {
    oldInstall("one");
    hub.down = true;
    await installModel(pinned(V2));
    expect(set()).toEqual(version("one"));
  });

  test("with nothing to fall back on, it says so", async () => {
    hub.down = true;
    await expect(installModel(pinned(V2))).rejects.toThrow(/HTTP 503/);
    hub.down = false;
    hub.damaged = "onnx/decoder.onnx";
    await expect(installModel(pinned(V2))).rejects.toThrow(/arrived damaged/);
    expect(existsSync(join(dir, "encoder.onnx"))).toBe(false);
  });

  test("a swap that can't be finished is undone", async () => {
    oldInstall("one");
    hub.failing = "onnx/decoder.onnx";
    await installModel(pinned(V2));
    hub.failing = "";
    // Something in the way of the second file's old copy: the first has been replaced by then
    const staging = join(dir, leftovers()[0]);
    mkdirSync(join(staging, "old", "decoder.onnx", "in the way"), { recursive: true });
    await installModel(pinned(V2));
    expect(set()).toEqual(version("one"));

    rmSync(join(staging, "old"), { recursive: true });
    await installModel(pinned(V2));
    expect(set()).toEqual(version("two"));
  });

  test("a swap the server died in is finished on the next start, without a network", async () => {
    // As it was left: the encoder moved, the decoder not yet, everything the rest needs in the staging folder
    await installModel(pinned(V2));
    const record = readRecord(dir)[REPO];
    rmSync(join(dir, ".models.json"));
    const staging = join(dir, ".incoming-abc");
    mkdirSync(staging);
    writeFileSync(join(staging, "decoder.onnx"), "decoder two");
    const { atimeMs, mtimeMs } = statSync(join(dir, "decoder.onnx"));
    utimesSync(join(staging, "decoder.onnx"), atimeMs / 1000, mtimeMs / 1000);
    writeFileSync(join(dir, "decoder.onnx"), "decoder one");
    writeFileSync(join(staging, "ready.json"), JSON.stringify({ names: ["encoder.onnx", "decoder.onnx"], origin: REPO, record }));

    hub.down = true;
    await installModel(pinned(V2));
    expect(set()).toEqual(version("two"));
    expect(leftovers()).toEqual([]);
  });

  test("a swap whose note can't be read stops nothing: the files are checked and put right", async () => {
    oldInstall("one");
    const staging = join(dir, ".incoming-abc");
    mkdirSync(staging);
    writeFileSync(join(staging, "ready.json"), "");
    // Half swapped: a new encoder beside an old decoder
    writeFileSync(join(dir, "encoder.onnx"), "encoder two");

    await installModel(pinned(V2));
    expect(set()).toEqual(version("two"));
    expect(hub.downloaded).toEqual(["onnx/decoder.onnx@2"]);
    expect(leftovers()).toEqual([]);
  });
});

describe("files that are somebody's own", () => {
  test("a file from no known version keeps the whole folder as it is", async () => {
    oldInstall("one");
    writeFileSync(join(dir, "decoder.onnx"), "my own fine-tune");
    await installModel(pinned(V2));
    expect(set()).toEqual(["encoder one", "my own fine-tune", `["あ","い"]`]);
    expect(hub.downloaded).toEqual([]);

    // And that is remembered too: the next start neither asks nor hashes
    hub.asked = 0;
    await installModel(pinned(V2));
    expect(hub.asked).toBe(0);
    expect(modelState(pinned(V2), readRecord(dir)[REPO])).toBe("foreign");
  });

  test("a downloaded file somebody changed since is theirs now", async () => {
    await installModel(pinned(V1));
    writeFileSync(join(dir, "encoder.onnx"), "my own encoder");
    await installModel(pinned(V2));
    expect(set()).toEqual(["my own encoder", "decoder one", `["あ","い"]`]);
  });

  test("a folder half filled by hand isn't completed with another model's files", async () => {
    writeFileSync(join(dir, "encoder.onnx"), "my own encoder");
    await expect(installModel(pinned(V2))).rejects.toThrow(/nothing was added/);
    expect(readdirSync(dir)).toEqual(["encoder.onnx"]);
  });

  test("a repo of one's own follows main when it is fetched, and stays there when main moves", async () => {
    hub.main = V1;
    await installModel(custom());
    expect(set()).toEqual(version("one"));

    hub.main = V2;
    hub.asked = 0;
    await installModel(custom());
    expect(set()).toEqual(version("one"));
    expect(hub.asked).toBe(0);
  });

  test("a file missing from it comes from the version of the others", async () => {
    hub.main = V1;
    await installModel(custom());
    hub.main = V2;
    rmSync(join(dir, "decoder.onnx"));
    await installModel(custom());
    expect(set()).toEqual(version("one"));
  });

  test("a revision can be named for it", async () => {
    await installModel(custom(V2));
    expect(set()).toEqual(version("two"));
    // Another one later is not a reason to replace what is there
    await installModel(custom(V1));
    expect(set()).toEqual(version("two"));
  });
});

describe("a single file from an address", () => {
  const detector = (hash: string): ModelSource =>
    ({ label: "TextSeg", origin: `${env.HF_ENDPOINT}/release/detector.onnx`, revision: hash, direct: true, knownRevisions: [hash], dir, files: ["detector.onnx"] });

  test("has to be the file it was when it was checked", async () => {
    await installModel(detector(sha256("the detector")));
    expect(read("detector.onnx")).toBe("the detector");
    rmSync(join(dir, "detector.onnx"));
    await expect(installModel(detector(sha256("another detector")))).rejects.toThrow(/arrived damaged/);
    expect(existsSync(join(dir, "detector.onnx"))).toBe(false);
  });
});

describe("what the settings ask for", () => {
  const NAMES = ["OCR_ENGINE", "OCR_MODEL_REPO", "OCR_MODEL_REVISION", "TEXT_SEG_MODEL_URL", "TEXT_SEG_MODEL_SHA256"];
  const before = Object.fromEntries(NAMES.map((name) => [name, readValue(name)]));
  const reset = (): void => { for (const name of NAMES) writeValue(name, undefined); };
  beforeEach(reset);
  afterAll(() => {
    reset();
    for (const [name, value] of Object.entries(before)) if (value !== undefined) writeValue(name, value);
  });
  const source = (label: string): ModelSource => {
    const found = configuredModels().find((model) => model.source.label === label);
    if (!found) throw new Error(`no ${label}`);
    return found.source;
  };

  test("every default model is pinned to a commit, and is the server's to update", () => {
    for (const engine of Object.keys(OCR_ENGINES)) {
      holdSetting("OCR_ENGINE", engine);
      for (const { source: model } of configuredModels()) {
        expect(model.revision).toMatch(model.direct ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/);
        expect(model.knownRevisions).toContain(model.revision);
      }
    }
  });

  test("a revision in the environment wins", () => {
    holdSetting("OCR_ENGINE", "baberu");
    Bun.env.OCR_MODEL_REVISION = "v1.0";
    expect(source("OCR")).toMatchObject({ origin: "genshiai-daichi/baberu-ocr", revision: "v1.0" });
    expect(source("OCR").knownRevisions).toContain(PINNED_MODELS["genshiai-daichi/baberu-ocr"].revision);
  });

  test("a repo of one's own follows main, and is nobody else's to update", () => {
    Bun.env.OCR_MODEL_REPO = "me/my-ocr";
    expect(source("OCR").revision).toBe("main");
    expect(source("OCR").knownRevisions).toBeUndefined();
  });

  test("the detector from another address isn't held to the release's hash", () => {
    Bun.env.TEXT_SEG_MODEL_URL = "https://example.com/mine.onnx";
    expect(source("TextSeg")).toMatchObject({ origin: "https://example.com/mine.onnx", revision: "" });
    expect(source("TextSeg").knownRevisions).toBeUndefined();
  });
});
