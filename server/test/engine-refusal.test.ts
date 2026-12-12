/**
 * An engine somebody chose that isn't set up is refused with what it needs, never swapped for another: a page quietly
 * translated by the built-in model would not be what they chose, and they'd never learn their DeepL key was missing.
 * `auto` alone picks among the engines that are set up.
 *
 * Nothing is translated: every case is refused, or asked only which engine it would be.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { bootState } from "@/boot-state";
import { authGuard } from "@/plugins/auth/guard";
import { authPlugin } from "@/plugins/auth/index";
import { routeOcr } from "@/plugins/route-ocr";
import { routeTranslate } from "@/plugins/route-translate";
import { inferenceQueue } from "@/queue/inference-queue";
import { heldSetting, holdSetting } from "@/runtime-config";
import { enginesNotReady } from "@/services/page-engines";
import { resolveTranslationEngine } from "@/services/translation-engine";
import { translateTexts, translatorNotReady } from "@/services/translator";
import { registerTranslateHandler, type TranslateInput, type TranslateOutput } from "@/services/translate-service";
import { runtimeSettings } from "@/stores/settings-store";
import { call, signedIn } from "./harness";

const before = {
  engine: runtimeSettings.preferredTranslationEngine,
  deepl: heldSetting("DEEPL_API_KEY"),
  sugoi: heldSetting("SUGOI_URL"),
  ocr: bootState.ocrReady,
};
afterEach(() => {
  runtimeSettings.preferredTranslationEngine = before.engine;
  holdSetting("DEEPL_API_KEY", before.deepl);
  holdSetting("SUGOI_URL", before.sugoi);
  bootState.ocrReady = before.ocr;
});
afterAll(() => {
  runtimeSettings.preferredTranslationEngine = before.engine;
});

/** The engines set up as given, every other one not. */
function setUp(engines: { deepl?: boolean; sugoi?: boolean }): void {
  holdSetting("DEEPL_API_KEY", engines.deepl ? "not-a-key:fx" : "");
  holdSetting("SUGOI_URL", engines.sugoi ? "http://127.0.0.1:9" : "");
}

describe("which engine", () => {
  test("a chosen engine is the answer, set up or not, and says what it needs", () => {
    setUp({});
    runtimeSettings.preferredTranslationEngine = "deepl";
    expect(resolveTranslationEngine()).toBe("deepl");
    expect(translatorNotReady("deepl")).toBe("DeepL needs an API key (Settings → Translation)");
    runtimeSettings.preferredTranslationEngine = "sugoi";
    expect(resolveTranslationEngine()).toBe("sugoi");
    expect(translatorNotReady("sugoi")).toBe("Sugoi needs its server's address (Settings → Translation)");

    setUp({ deepl: true, sugoi: true });
    expect(translatorNotReady("deepl")).toBeNull();
    expect(translatorNotReady("sugoi")).toBeNull();
  });

  test("auto takes the first that is set up: Sugoi, DeepL, then the built-in model", () => {
    runtimeSettings.preferredTranslationEngine = "auto";
    setUp({ deepl: true, sugoi: true });
    expect(resolveTranslationEngine()).toBe("sugoi");
    setUp({ deepl: true });
    expect(resolveTranslationEngine()).toBe("deepl");
    setUp({});
    expect(resolveTranslationEngine()).toBe("local");
  });

  test("an engine a request names is taken only when it is set up; otherwise the setting decides", () => {
    runtimeSettings.preferredTranslationEngine = "sugoi";
    setUp({ sugoi: true });
    expect(resolveTranslationEngine("deepl")).toBe("sugoi");
    setUp({ sugoi: true, deepl: true });
    expect(resolveTranslationEngine("deepl")).toBe("deepl");
  });
});

describe("the work is refused with the reason", () => {
  test("by every caller, the command line's and the queue's too, never sent to an address that isn't there", async () => {
    setUp({});
    runtimeSettings.preferredTranslationEngine = "sugoi";
    registerTranslateHandler();
    const sent = spyOn(globalThis, "fetch");
    try {
      // Refused before it is queued, where it would wait its turn behind every model's work only to be refused
      const queued = spyOn(inferenceQueue, "enqueue");
      try {
        await expect(translateTexts({ texts: ["ねこ"] })).rejects.toThrow("Sugoi needs its server's address (Settings → Translation)");
        expect(queued).not.toHaveBeenCalled();
      } finally {
        queued.mockRestore();
      }
      await expect(inferenceQueue.enqueue<TranslateInput, TranslateOutput>("translate", { text: "ねこ" })).rejects.toThrow("Sugoi needs its server's address");
      expect(sent).not.toHaveBeenCalled();
    } finally {
      sent.mockRestore();
    }
  });

  const app = new Elysia().use(authGuard).use(authPlugin).use(routeOcr).use(routeTranslate);
  async function ask(path: string, body: unknown): Promise<{ status: number; body: { error?: string; text?: string } }> {
    const account = await signedIn("contributor");
    const key = (await call("POST", "/auth/api/keys", { name: "tool" }, { cookie: account.cookie })).body.key as string;
    const res = await app.handle(new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify(body),
    }));
    return { status: res.status, body: (await res.json()) as { error?: string; text?: string } };
  }

  test("a translation, a scan that asks for one, and a page alike; a scan that doesn't is read", async () => {
    setUp({ sugoi: true });
    runtimeSettings.preferredTranslationEngine = "deepl";
    bootState.ocrReady = true;
    const reading = spyOn(inferenceQueue, "enqueue").mockImplementation((async () => ({ text: "ねこ", processingTimeMs: 1 })) as typeof inferenceQueue.enqueue);
    try {
      const translated = await ask("/translate", { text: "ねこ" });
      expect(translated).toEqual({ status: 503, body: { error: "DeepL needs an API key (Settings → Translation)" } });

      const scanned = await ask("/ocr", { image: "aGVsbG8=", translate: true });
      expect(scanned).toEqual({ status: 503, body: { error: "DeepL needs an API key (Settings → Translation)" } });
      // Nothing was read for a scan that was refused, and Sugoi, which is set up, was never asked
      expect(reading).not.toHaveBeenCalled();

      const read = await ask("/ocr", { image: "aGVsbG8=", translate: false });
      expect(read.status).toBe(200);
      expect(read.body.text).toBe("ねこ");

      expect(enginesNotReady()).toBe("DeepL needs an API key (Settings → Translation)");
    } finally {
      reading.mockRestore();
    }
  });
});
