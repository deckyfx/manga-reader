/**
 * Checking for a newer Jitendex and putting it in, from Settings. GitHub is never asked: `fetch` answers for it, with a
 * release listing and a zip made here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { zipSync, strToU8 } from "fflate";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootState } from "@/boot-state";
import { analyzeService } from "@/services/analyze-service";
import { dictionaryService, JITENDEX_INDEX, JITENDEX_ZIP } from "@/services/dictionary-service";
import { loadDictionary, withDictionary } from "@/services/dictionary-memory";
import { JITENDEX_RECORD, recordBuild, resetJitendexUpdate, settledJitendexUpdate, tagFromUrl } from "@/services/jitendex-update";
import { releaseModel } from "@/services/model-memory";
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
const before = { dict: Bun.env.DICT_DIR, kuromoji: Bun.env.KUROMOJI_DICT_DIR, api: Bun.env.JITENDEX_RELEASE_API, ready: bootState.dictionaryReady };

/** What the stubbed GitHub answers with: the zip a download gets, whether the listing fails, and a gate a download waits at. */
let served: { zip: Uint8Array; listing: "ok" | "fails"; gate: Promise<void> | null };
const realFetch = globalThis.fetch;
const fetchStub = spyOn(globalThis, "fetch").mockImplementation((async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === API) {
    if (served.listing === "fails") return new Response("rate limited", { status: 403 });
    return Response.json({ tag_name: TAG, published_at: "2026-12-01T00:00:00Z", assets: [{ name: JITENDEX_ZIP, browser_download_url: DOWNLOAD, size: served.zip.byteLength }] });
  }
  if (url === DOWNLOAD) {
    if (served.gate) await served.gate;
    return new Response(new Blob([served.zip.slice()]), { headers: { "content-length": String(served.zip.byteLength) } });
  }
  return realFetch(input, init);
}) as typeof fetch);

beforeAll(async () => {
  Bun.env.DICT_DIR = dir;
  Bun.env.KUROMOJI_DICT_DIR = join(import.meta.dir, "../node_modules/@patdx/kuromoji/dict");
  Bun.env.JITENDEX_RELEASE_API = API;
});
beforeEach(async () => {
  await releaseModel("dictionary");
  analyzeService.unload();
  dictionaryService.unload();
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true });
  await Bun.write(join(dir, JITENDEX_ZIP), OLD_ZIP);
  await loadDictionary();
  served = { zip: NEW_ZIP, listing: "ok", gate: null };
  resetJitendexUpdate();
});
afterAll(async () => {
  fetchStub.mockRestore();
  await releaseModel("dictionary");
  analyzeService.unload();
  dictionaryService.unload();
  for (const [name, value] of [["DICT_DIR", before.dict], ["KUROMOJI_DICT_DIR", before.kuromoji], ["JITENDEX_RELEASE_API", before.api]] as const) {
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
    expect(status.installed).toMatchObject({ tag: null, size: OLD_ZIP.byteLength });
    expect(await Bun.file(join(dir, JITENDEX_ZIP)).bytes()).toEqual(OLD_ZIP);
    expect(readdirSync(dir).filter((name) => name.endsWith(".new") || name.endsWith(".tmp"))).toEqual([]);
    await releaseModel("dictionary");
    expect(await meaning("古い")).toEqual(["old"]);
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
