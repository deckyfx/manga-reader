/**
 * A scan read first and translated after it: the extension asks for the text alone (shown at once) and its translation
 * in a second request, and the scan's entry in the activity log is to end up with both.
 *
 * Nothing is read or translated for real: the inference queue answers for both, so no model and no network are needed.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { authGuard } from "@/plugins/auth/guard";
import { authPlugin } from "@/plugins/auth/index";
import { routeOcr } from "@/plugins/route-ocr";
import { routeTranslate } from "@/plugins/route-translate";
import { bootState } from "@/boot-state";
import { db } from "@/db/index";
import { regionScans } from "@/db/schema";
import { inferenceQueue } from "@/queue/inference-queue";
import type { TranslateManyInput, TranslateManyOutput } from "@/services/translate-service";
import { ScanStore } from "@/stores/scan-store";
import { runtimeSettings } from "@/stores/settings-store";
import { call, signedIn } from "./harness";

const before = { ocr: bootState.ocrReady, translate: bootState.translateReady, engine: runtimeSettings.preferredTranslationEngine };
const queue = spyOn(inferenceQueue, "enqueue").mockImplementation((async (kind: string, payload: unknown) => {
  if (kind === "ocr") return { text: "ねこ", processingTimeMs: 5 };
  const { texts } = payload as TranslateManyInput;
  return { translations: texts.map((text) => `EN:${text}`), engine: "local", processingTimeMs: 1 } satisfies TranslateManyOutput;
}) as typeof inferenceQueue.enqueue);

beforeAll(() => {
  bootState.ocrReady = true;
  bootState.translateReady = true;
  // The built-in engine, answered by the queue above: a stored DeepL key must not make this a real request
  runtimeSettings.preferredTranslationEngine = "local";
});
afterAll(() => {
  queue.mockRestore();
  bootState.ocrReady = before.ocr;
  bootState.translateReady = before.translate;
  runtimeSettings.preferredTranslationEngine = before.engine;
});

/** A contributor's API key, which is what the extension holds. */
async function contributor(): Promise<{ id: number; key: string }> {
  const account = await signedIn("contributor");
  const made = await call("POST", "/auth/api/keys", { name: "extension" }, { cookie: account.cookie });
  return { id: account.id, key: made.body.key as string };
}

/** The routes a scan goes through, mounted as src/api.ts mounts them, behind the same guard. */
const app = new Elysia().use(authGuard).use(authPlugin).use(routeOcr).use(routeTranslate);

/** A JSON request with an API key, as the extension makes it. */
async function ask(path: string, body: unknown, key: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify(body),
  }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const logged = async (id: number) => (await db.select().from(regionScans).where(eq(regionScans.id, id)))[0];

describe("a scan translated after it was read", () => {
  test("the text comes back alone, with the scan's id, and the translation asked for after it is logged on that scan", async () => {
    const me = await contributor();
    const read = await ask("/ocr", { image: "aGVsbG8=", translate: false }, me.key);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ text: "ねこ", translation: null });
    const scanId = read.body.scan_id as number;
    expect(typeof scanId).toBe("number");
    expect(await logged(scanId)).toMatchObject({ translatedText: null, translateEngine: "none" });

    const translated = await ask("/translate", { text: "ねこ", scan_id: scanId }, me.key);
    expect(translated.status).toBe(200);
    expect(translated.body.translation).toBe("EN:ねこ");
    expect(translated.body.scan_saved).toBe(true);
    expect(await logged(scanId)).toMatchObject({ translatedText: "EN:ねこ", translateEngine: "local" });
  });

  test("somebody else's scan is translated for the asker but never written to", async () => {
    const owner = await contributor();
    const other = await contributor();
    const scan = await ScanStore.insert({ userId: owner.id, username: "owner", sourceText: "ねこ", translatedText: null, translateEngine: "none", elapsedMs: 5 });

    const translated = await ask("/translate", { text: "ねこ", scan_id: scan.id }, other.key);
    expect(translated.status).toBe(200);
    expect(translated.body.scan_saved).toBe(false);
    expect((await logged(scan.id))!.translatedText).toBeNull();
  });

  test("a scan already translated keeps its translation", async () => {
    const me = await contributor();
    const scan = await ScanStore.insert({ userId: me.id, username: "me", sourceText: "ねこ", translatedText: "a cat", translateEngine: "deepl", elapsedMs: 5 });

    const translated = await ask("/translate", { text: "ねこ", scan_id: scan.id }, me.key);
    // Not written, but the scan has a translation: nothing for the asker to be told
    expect(translated.body.scan_saved).toBe(true);
    expect(await logged(scan.id)).toMatchObject({ translatedText: "a cat", translateEngine: "deepl" });
  });

  test("a write that fails is said in the answer, and the translation still comes back", async () => {
    const me = await contributor();
    const scan = await ScanStore.insert({ userId: me.id, username: "me", sourceText: "ねこ", translatedText: null, translateEngine: "none", elapsedMs: 5 });
    const fill = spyOn(ScanStore, "fillTranslation").mockRejectedValueOnce(new Error("disk full"));
    try {
      const translated = await ask("/translate", { text: "ねこ", scan_id: scan.id }, me.key);
      expect(translated.status).toBe(200);
      expect(translated.body).toMatchObject({ translation: "EN:ねこ", scan_saved: false });
    } finally {
      fill.mockRestore();
    }
  });

  test("a scan another request translated meanwhile counts as saved", async () => {
    const me = await contributor();
    const scan = await ScanStore.insert({ userId: me.id, username: "me", sourceText: "ねこ", translatedText: null, translateEngine: "none", elapsedMs: 5 });
    // The other tab's write lands first, so this one's conditional update finds the scan taken
    const fill = spyOn(ScanStore, "fillTranslation").mockImplementationOnce(async () => {
      await db.update(regionScans).set({ translatedText: "a cat", translateEngine: "deepl" }).where(eq(regionScans.id, scan.id));
      return false;
    });
    try {
      const translated = await ask("/translate", { text: "ねこ", scan_id: scan.id }, me.key);
      expect(translated.body.scan_saved).toBe(true);
    } finally {
      fill.mockRestore();
    }
  });

  test("without a scan the answer says nothing of one", async () => {
    const me = await contributor();
    const translated = await ask("/translate", { text: "ねこ" }, me.key);
    expect(translated.body).not.toHaveProperty("scan_saved");
  });

  test("a client that asks for both at once, as the desktop does, still gets and logs both in one go", async () => {
    const me = await contributor();
    const read = await ask("/ocr", { image: "aGVsbG8=", translate: true }, me.key);
    expect(read.body).toMatchObject({ text: "ねこ", translation: "EN:ねこ" });
    expect(await logged(read.body.scan_id as number)).toMatchObject({ translatedText: "EN:ねこ", translateEngine: "local" });
  });
});
