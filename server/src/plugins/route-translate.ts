import Elysia, { t } from "elysia";
import { OcrStore } from "@/stores/ocr-store";
import { ScanStore } from "@/stores/scan-store";
import { authContext } from "@/plugins/auth/index";
import { childLogger } from "@/lib/logger";

const log = childLogger("translate-route");
import { ErrBody } from "@/lib/schemas";
import { resolveTranslationEngine } from "@/services/translation-engine";
import { scanContext } from "@/services/scan-context";
import { translateOne, translatorNotReady } from "@/services/translator";
import { TRANSLATION_ENGINES } from "@/stores/settings-store";

export const routeTranslate = new Elysia()
  // For `principal`: whose scan a `scan_id` may name (the guard is what decides who may translate at all)
  .use(authContext)
  .post(
    "/translate",
    async ({ body, principal, status: error }) => {
      const text = body.text?.trim();
      if (!text) return error(400, { error: "text is required" });

      const requestedEngine = body.translate_engine?.toLowerCase();
      if (requestedEngine !== undefined && !TRANSLATION_ENGINES.includes(requestedEngine as typeof TRANSLATION_ENGINES[number]))
        return error(400, { error: `translate_engine must be one of: ${TRANSLATION_ENGINES.join(", ")}` });

      // One resolver for the whole server, so this answers with the engine that will actually do the work
      const finalEngine = resolveTranslationEngine(requestedEngine);
      const notReady = translatorNotReady(finalEngine);
      if (notReady) return error(503, { error: notReady });

      // A scan's text is translated with what was read before it on the same page, and its series' notes when the page
      // is a chapter in the library (services/scan-context.ts); only the asker's own scan says where it was taken
      const scan = body.scan_id !== undefined && principal ? await ScanStore.find(body.scan_id, principal.user.id).catch(() => null) : null;
      const context = scan ? await scanContext(scan, text) : undefined;
      const fresh = body.fresh === true;
      const result = await translateOne({ text, engine: finalEngine, context, fresh });
      const translation = result.translation;

      OcrStore.insertTranslateLog({
        sourceText: text,
        translatedText: translation,
        sourceLang: "ja",
        targetLang: "en",
        engine: result.engine,
        processingTimeMs: result.processingTimeMs,
      }).catch(() => {});
      // A scan read first and translated after it, as the extension asks so the text shows at once: its log gets the
      // translation too, and "Translate again" replaces it. Only the asker's own scan; like the log above, a failure here
      // never fails the translation
      // An empty answer is no translation: it never replaces one, and leaves an empty entry for a later one to fill
      let scanSaved = false;
      if (body.scan_id !== undefined && principal && translation.trim()) {
        scanSaved = await ScanStore.fillTranslation(body.scan_id, principal.user.id, translation, result.engine, { replace: fresh }).catch((err: unknown) => {
          log.warn({ err }, "The scan's translation couldn't be logged");
          return false;
        });
      }
      // Not written because the scan already had a translation, or another request filled it meanwhile: it has one all
      // the same, so it is read again rather than trusted from before the translation
      if (!scanSaved && !fresh && scan && principal && translation.trim()) {
        const now = await ScanStore.find(scan.id, principal.user.id).catch(() => null);
        scanSaved = now?.translatedText != null;
      }

      return {
        translation,
        engine: result.engine,
        elapsed_ms: result.processingTimeMs,
        cached: result.cached,
        ...(body.scan_id !== undefined ? { scan_saved: scanSaved } : {}),
      };
    },
    {
      body: t.Object({
        text: t.String(),
        translate_engine: t.Optional(t.String()),
        /** The scan this text was read by (`scan_id` from POST /ocr), whose log entry is to get the translation. */
        scan_id: t.Optional(t.Integer({ minimum: 1 })),
        /** "Translate again": not from the cache, and the new translation replaces the cached one and the scan's. */
        fresh: t.Optional(t.Boolean()),
      }),
      response: {
        200: t.Object({
          translation: t.String(),
          engine: t.String(),
          elapsed_ms: t.Integer(),
          /** Answered from the cache: the same text, translated the same way, before. */
          cached: t.Boolean(),
          /**
           * With `scan_id`: whether that scan holds a translation now, this one or (without `fresh`) the one it had.
           * False for somebody else's scan, an empty translation, or a write that failed.
           */
          scan_saved: t.Optional(t.Boolean()),
        }),
        400: ErrBody,
        503: ErrBody,
      },
    },
  );
