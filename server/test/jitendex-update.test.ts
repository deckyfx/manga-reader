/**
 * Checking for a newer Jitendex and putting it in, from Settings. GitHub is never asked: `fetch` answers for it, with a
 * release listing and a zip made here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { zipSync, strToU8 } from "fflate";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootState } from "@/boot-state";
import { analyzeService } from "@/services/analyze-service";
import { dictionaryService, indexJitendex, JITENDEX_INDEX, JITENDEX_ZIP } from "@/services/dictionary-service";
import { loadDictionary, withDictionary } from "@/services/dictionary-memory";
import { JITENDEX_RECORD, recordBuild, resetJitendexUpdate, resolveJitendexDownload, settledJitendexUpdate, tagFromUrl } from "@/services/jitendex-update";
import { installPart, notePartError, partActivity } from "@/services/model-parts";
import { heldSetting, holdSetting } from "@/runtime-config";
import { modelLoaded, releaseModel } from "@/services/model-memory";
import { call, signedIn } from "./harness";

/** A one-entry Jitendex term bank: `word` meaning `gloss`. */
const bank = (word: string, gloss: string) => zipSync({
  "index.json": strToU8("{}"),
  "term_bank_1.json": strToU8(JSON.stringify([[word, "", "★", "", 0, [{
    type: "structured-content",
    content: [{ tag: "ul", data: { content: "glossary" }, content: [{ tag: "li", content: gloss }] }],
  }], 1, ""]])),
});

const OLD_ZIP = bank("古い", "old");
const NEW_ZIP = bank("新しい", "new");
const TAG = "2026.12.01.0";
const API = "https://api.example.test/repos/jitendex/releases/latest";
const DOWNLOAD = `https://example.test/jitendex/releases/download/${TAG}/${JITENDEX_ZIP}`;

const dir = mkdtempSync(join(tmpdir(), "jitendex-update-"));
const before = {
  dict: Bun.env.DICT_DIR, kuromoji: Bun.env.KUROMOJI_DICT_DIR, api: Bun.env.JITENDEX_RELEASE_API, zipUrl: Bun.env.JITENDEX_ZIP_URL,
  kuromojiUrl: Bun.env.KUROMOJI_DICT_URL,
  ready: bootState.dictionaryReady, enabled: heldSetting("DICT_MODEL_ENABLED"),
};
/** GitHub's "latest" link, its redirect to the release's own address, and that one's to a storage host. */
const LATEST = `https://example.test/jitendex/releases/latest/download/${JITENDEX_ZIP}`;
const STORAGE = "https://storage.example.test/a1b2c3?token=x";
/** The addresses a HEAD was sent to, in order. */
let headed: string[] = [];
/** Where the tokenizer's files are served from here: what is in node_modules, or nothing (`kuromojiServed` false). */
const KUROMOJI_URL = "https://kuromoji.example.test/dict";
const KUROMOJI_REAL = join(import.meta.dir, "../node_modules/@patdx/kuromoji/dict");
let kuromojiServed = true;
/** Something to do while the first download's release is being worked out: an update racing it, say. */
let whileResolving: (() => Promise<void>) | null = null;

/** What the stubbed GitHub answers with: the zip a download gets, whether the listing fails, and a gate a download waits at. */
let served: { zip: Uint8Array; listing: "ok" | "fails"; gate: Promise<void> | null };
const realFetch = globalThis.fetch;
const fetchStub = spyOn(globalThis, "fetch").mockImplementation((async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith(`${KUROMOJI_URL}/`)) {
    if (!kuromojiServed) return new Response("gone", { status: 404 });
    return new Response(Bun.file(join(KUROMOJI_REAL, url.slice(KUROMOJI_URL.length + 1))));
  }
  if (init?.method === "HEAD") {
    headed.push(url);
    if (whileResolving) await whileResolving();
    if (url === LATEST) return new Response(null, { status: 302, headers: { location: `/jitendex/releases/download/${TAG}/${JITENDEX_ZIP}` } });
    if (url === DOWNLOAD) return new Response(null, { status: 302, headers: { location: STORAGE } });
    return new Response(null, { status: 404 });
  }
  if (url === API) {
    if (served.listing === "fails") return new Response("rate limited", { status: 403 });
    return Response.json({ tag_name: TAG, published_at: "2026-12-01T00:00:00Z", assets: [{ name: JITENDEX_ZIP, browser_download_url: DOWNLOAD, size: served.zip.byteLength }] });
  }
  if (url === DOWNLOAD || url === STORAGE) {
    if (served.gate) await served.gate;
    return new Response(new Blob([served.zip.slice()]), { headers: { "content-length": String(served.zip.byteLength) } });
  }
  return realFetch(input, init);
}) as typeof fetch);

beforeAll(async () => {
  Bun.env.DICT_DIR = dir;
  Bun.env.KUROMOJI_DICT_DIR = KUROMOJI_REAL;
  Bun.env.KUROMOJI_DICT_URL = KUROMOJI_URL;
  Bun.env.JITENDEX_RELEASE_API = API;
});
beforeEach(async () => {
  await releaseModel("dictionary");
  analyzeService.unload();
  dictionaryService.unload();
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
  await Bun.write(join(dir, JITENDEX_ZIP), OLD_ZIP);
  await loadDictionary();
  served = { zip: NEW_ZIP, listing: "ok", gate: null };
  headed = [];
  kuromojiServed = true;
  whileResolving = null;
  Bun.env.KUROMOJI_DICT_DIR = KUROMOJI_REAL;
  holdSetting("DICT_MODEL_ENABLED", "true");
  resetJitendexUpdate();
});
afterAll(async () => {
  fetchStub.mockRestore();
  await releaseModel("dictionary");
  analyzeService.unload();
  dictionaryService.unload();
  holdSetting("DICT_MODEL_ENABLED", before.enabled);
  for (const [name, value] of [["DICT_DIR", before.dict], ["KUROMOJI_DICT_DIR", before.kuromoji], ["JITENDEX_RELEASE_API", before.api], ["JITENDEX_ZIP_URL", before.zipUrl], ["KUROMOJI_DICT_URL", before.kuromojiUrl]] as const) {
    if (value === undefined) delete Bun.env[name];
    else Bun.env[name] = value;
  }
  bootState.dictionaryReady = before.ready;
  rmSync(dir, { recursive: true, force: true });
});

/** What the dictionary says a word means, loading it as any use would. */
const meaning = (word: string) => withDictionary(async () => (await dictionaryService.lookup(word, "local"))?.meanings ?? null);

describe("which build is installed", () => {
  test("a release's tag is read from its download address, and nothing from any other", () => {
    expect(tagFromUrl(DOWNLOAD)).toBe(TAG);
    expect(tagFromUrl("https://example.test/jitendex-yomitan.zip")).toBeNull();
  });

  test("a zip nobody recorded is an unknown build, and a record of another zip says nothing about this one", async () => {
    const { cookie } = await signedIn("admin");
    expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.installed).toMatchObject({ tag: null, size: OLD_ZIP.byteLength });

    await recordBuild("2026.11.23.0");
    expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.installed.tag).toBe("2026.11.23.0");
    // Replaced by hand since it was recorded
    await Bun.write(join(dir, JITENDEX_ZIP), bank("古い", "older still, and longer"));
    expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.installed.tag).toBeNull();
  });

  test("a zip replaced by one of the same length is another build too", async () => {
    const { cookie } = await signedIn("admin");
    await recordBuild(TAG);
    const sameLength = bank("古い", "OLD");
    expect(sameLength.byteLength).toBe(OLD_ZIP.byteLength);
    await Bun.write(join(dir, JITENDEX_ZIP), sameLength);
    // Written in the same millisecond as the record, it could pass for it: a hand's replacement is later than that
    utimesSync(join(dir, JITENDEX_ZIP), new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.installed.tag).toBeNull();
  });

  test("the first download records the release the latest link redirects to, never asking the storage host", async () => {
    expect(await resolveJitendexDownload(LATEST)).toEqual({ url: DOWNLOAD, tag: TAG });
    expect(headed).toEqual([LATEST]);

    rmSync(join(dir, JITENDEX_ZIP));
    Bun.env.JITENDEX_ZIP_URL = LATEST;
    await installPart("dictionary");
    expect(await Bun.file(join(dir, JITENDEX_ZIP)).bytes()).toEqual(NEW_ZIP);
    const { cookie } = await signedIn("admin");
    expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.installed.tag).toBe(TAG);
  });

  test("a first download that finds the zip already put in meanwhile records nothing over it", async () => {
    rmSync(join(dir, JITENDEX_ZIP));
    Bun.env.JITENDEX_ZIP_URL = LATEST;
    // An update puts a build in, with its own record, while this one is still finding out which release it fetches
    whileResolving = async () => {
      whileResolving = null;
      await Bun.write(join(dir, JITENDEX_ZIP), OLD_ZIP);
      await recordBuild("2026.12.05.0");
    };
    await installPart("dictionary");
    const { cookie } = await signedIn("admin");
    expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.installed.tag).toBe("2026.12.05.0");
  });

  test("a link whose redirects name no release is an unknown build, not a failed download", async () => {
    expect(await resolveJitendexDownload("https://example.test/elsewhere/jitendex.zip")).toEqual({ url: "https://example.test/elsewhere/jitendex.zip", tag: null });
  });
});

describe("checking for a newer one", () => {
  test("says what the newest release is, and that it is newer than an unknown build", async () => {
    const { cookie } = await signedIn("admin");
    const shown = await call("GET", "/api/settings/jitendex", undefined, { cookie });
    // Nothing is asked of GitHub until somebody checks
    expect(shown.body).toMatchObject({ latest: null, update_available: false, checked_at: null });

    const checked = await call("GET", "/api/settings/jitendex/check", undefined, { cookie });
    expect(checked.status).toBe(200);
    expect(checked.body).toMatchObject({ latest: { tag: TAG }, update_available: true, check_error: null });

    await recordBuild(TAG);
    expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.update_available).toBe(false);
  });

  test("a check that fails says why, and doesn't fail the request", async () => {
    const { cookie } = await signedIn("admin");
    served.listing = "fails";
    const checked = await call("GET", "/api/settings/jitendex/check", undefined, { cookie });
    expect(checked.status).toBe(200);
    expect(checked.body.check_error).toContain("403");
    expect(checked.body.update_available).toBe(false);
  });

  test("is an admin's, in a browser", async () => {
    const contributor = await signedIn("contributor");
    expect((await call("GET", "/api/settings/jitendex/check", undefined, { cookie: contributor.cookie })).status).toBe(403);
    const admin = await signedIn("admin");
    const made = await call("POST", "/auth/api/keys", { name: "tool" }, { cookie: admin.cookie });
    expect((await call("POST", "/api/settings/jitendex/update", undefined, { key: made.body.key })).status).toBe(403);
  });
});

describe("putting it in", () => {
  test("the new zip and its index replace the old as a set, and the next use of the dictionary is the new one", async () => {
    const { cookie } = await signedIn("admin");
    expect(await meaning("古い")).toEqual(["old"]);

    const started = await call("POST", "/api/settings/jitendex/update", undefined, { cookie });
    expect(started.status).toBe(202);
    await settledJitendexUpdate();

    const status = (await call("GET", "/api/settings/jitendex", undefined, { cookie })).body;
    expect(status).toMatchObject({ installed: { tag: TAG, size: NEW_ZIP.byteLength }, update_available: false, update: { running: false, error: null } });
    // Its index was made before the swap, for the zip as it is now, so the next load has nothing to build
    const cache = (await Bun.file(join(dir, JITENDEX_INDEX)).json()) as { source: { size: number } };
    expect(cache.source.size).toBe(NEW_ZIP.byteLength);
    expect(await meaning("新しい")).toEqual(["new"]);
    expect(await meaning("古い")).toBeNull();
    expect(readdirSync(dir).filter((name) => name.endsWith(".new") || name.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(join(dir, JITENDEX_RECORD))).toBe(true);
  });

  test("a download that is no dictionary is refused, and the old one is left as it was", async () => {
    const { cookie } = await signedIn("admin");
    expect(await meaning("古い")).toEqual(["old"]);
    served.zip = zipSync({ "index.json": strToU8("{}") });

    await call("POST", "/api/settings/jitendex/update", undefined, { cookie });
    await settledJitendexUpdate();

    const status = (await call("GET", "/api/settings/jitendex", undefined, { cookie })).body;
    expect(status.update.error).toContain("term_bank");
    expect(status.update.error).toContain("the dictionary is as it was");
    expect(status.installed).toMatchObject({ tag: null, size: OLD_ZIP.byteLength });
    expect(await Bun.file(join(dir, JITENDEX_ZIP)).bytes()).toEqual(OLD_ZIP);
    expect(readdirSync(dir).filter((name) => name.endsWith(".new") || name.endsWith(".tmp"))).toEqual([]);
    await releaseModel("dictionary");
    expect(await meaning("古い")).toEqual(["old"]);
  });

  test("a record that can't be written after the swap: said as that, and the new dictionary is used all the same", async () => {
    const { cookie } = await signedIn("admin");
    expect(await meaning("古い")).toEqual(["old"]);
    mkdirSync(join(dir, JITENDEX_RECORD));
    await call("POST", "/api/settings/jitendex/update", undefined, { cookie });
    await settledJitendexUpdate();
    const { update } = (await call("GET", "/api/settings/jitendex", undefined, { cookie })).body;
    expect(update.error).toContain(`${TAG} is in, but`);
    expect(update.error).not.toContain("as it was");
    expect(await meaning("新しい")).toEqual(["new"]);
  });

  test("an index that can't be put in after the zip was: the old dictionary is let go all the same", async () => {
    const { cookie } = await signedIn("admin");
    expect(await meaning("古い")).toEqual(["old"]);
    expect(modelLoaded("dictionary")).toBe(true);
    // A rename onto a folder with something in it fails, after the zip's has succeeded
    rmSync(join(dir, JITENDEX_INDEX), { force: true });
    mkdirSync(join(dir, JITENDEX_INDEX, "blocker"), { recursive: true });
    await call("POST", "/api/settings/jitendex/update", undefined, { cookie });
    await settledJitendexUpdate();
    const { update } = (await call("GET", "/api/settings/jitendex", undefined, { cookie })).body;
    expect(update.error).not.toContain("as it was");
    expect(await Bun.file(join(dir, JITENDEX_ZIP)).bytes()).toEqual(NEW_ZIP);
    expect(modelLoaded("dictionary")).toBe(false);
  });

  test("a server whose first download failed gets the tokenizer's files with the update, and a dictionary that works", async () => {
    const { cookie } = await signedIn("admin");
    const empty = mkdtempSync(join(tmpdir(), "kuromoji-"));
    try {
      await releaseModel("dictionary");
      rmSync(join(dir, JITENDEX_ZIP));
      bootState.dictionaryReady = false;
      notePartError("dictionary", new Error("the first download failed"));
      Bun.env.KUROMOJI_DICT_DIR = empty;
      await call("POST", "/api/settings/jitendex/update", undefined, { cookie });
      await settledJitendexUpdate();
      expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.update.error).toBeNull();
      expect(bootState.dictionaryReady).toBe(true);
      // Settings no longer shows the boot's failure beside a dictionary that works
      expect(partActivity("dictionary").error).toBeNull();
      expect(await meaning("新しい")).toEqual(["new"]);
    } finally {
      await releaseModel("dictionary");
      Bun.env.KUROMOJI_DICT_DIR = KUROMOJI_REAL;
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("an update that can't make the dictionary ready doesn't say it is", async () => {
    const { cookie } = await signedIn("admin");
    const empty = mkdtempSync(join(tmpdir(), "kuromoji-"));
    try {
      await releaseModel("dictionary");
      bootState.dictionaryReady = false;
      notePartError("dictionary", new Error("the first download failed"));
      Bun.env.KUROMOJI_DICT_DIR = empty;
      kuromojiServed = false;
      await call("POST", "/api/settings/jitendex/update", undefined, { cookie });
      await settledJitendexUpdate();
      expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.update.error).toContain(`${TAG} is in, but the dictionary isn't ready`);
      expect(bootState.dictionaryReady).toBe(false);
      // A failed repair keeps saying why
      expect(partActivity("dictionary").error).toBe("the first download failed");
    } finally {
      Bun.env.KUROMOJI_DICT_DIR = KUROMOJI_REAL;
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("a server that had no dictionary has one after an update, unless it is switched off", async () => {
    const { cookie } = await signedIn("admin");
    for (const enabled of ["true", "false"]) {
      await releaseModel("dictionary");
      for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
      bootState.dictionaryReady = false;
      holdSetting("DICT_MODEL_ENABLED", enabled);
      await call("POST", "/api/settings/jitendex/update", undefined, { cookie });
      await settledJitendexUpdate();
      expect(bootState.dictionaryReady).toBe(enabled === "true");
    }
  });

  test("one at a time", async () => {
    const { cookie } = await signedIn("admin");
    let open = (): void => {};
    served.gate = new Promise<void>((resolve) => { open = resolve; });

    expect((await call("POST", "/api/settings/jitendex/update", undefined, { cookie })).status).toBe(202);
    const second = await call("POST", "/api/settings/jitendex/update", undefined, { cookie });
    expect(second.status).toBe(409);
    expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.update).toMatchObject({ running: true, step: "downloading" });

    open();
    await settledJitendexUpdate();
    expect((await call("GET", "/api/settings/jitendex", undefined, { cookie })).body.installed.tag).toBe(TAG);
  });
});

describe("an index made while the zip is replaced", () => {
  test("is not written as the cache of a zip it may not be of", async () => {
    const zip = join(dir, JITENDEX_ZIP);
    const cache = join(dir, "race-index.json");
    const realFile = Bun.file;
    // The read gets the old zip's bytes, and an update's swap puts the new one in before the read returns
    const file = spyOn(Bun, "file").mockImplementation(((path: string | URL | ArrayBufferLike | Uint8Array, options?: BlobPropertyBag) => {
      const real = realFile(path as string, options);
      if (path !== zip) return real;
      return Object.assign(Object.create(real) as typeof real, {
        bytes: async () => {
          const old = await real.bytes();
          await Bun.write(`${zip}.swap`, NEW_ZIP);
          (await import("node:fs")).renameSync(`${zip}.swap`, zip);
          return old;
        },
      });
    }) as typeof Bun.file);
    try {
      const index = await indexJitendex(zip, cache);
      expect(index.has("古い")).toBe(true);
      expect(existsSync(cache)).toBe(false);
    } finally {
      file.mockRestore();
    }
    // Left alone, it is written, for the zip as it is
    await indexJitendex(zip, cache);
    expect(((await Bun.file(cache).json()) as { source: { size: number } }).source.size).toBe(NEW_ZIP.byteLength);
  });
});
