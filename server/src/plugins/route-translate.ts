import Elysia, { t } from "elysia";
import { OcrStore } from "@/stores/ocr-store";
import { ScanStore } from "@/stores/scan-store";
import { authContext } from "@/plugins/auth/index";
import { childLogger } from "@/lib/logger";

const log = childLogger("translate-route");
import { ErrBody } from "@/lib/schemas";
import { resolveTranslationEngine } from "@/services/translation-engine";
import { translateTexts, translatorNotReady } from "@/services/translator";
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

      const result = await translateTexts({ texts: [text], engine: finalEngine });
      const translation = result.translations[0] ?? "";

      OcrStore.insertTranslateLog({
        sourceText: text,
        translatedText: translation,
        sourceLang: "ja",
        targetLang: "en",
        engine: result.engine,
        processingTimeMs: result.processingTimeMs,
      }).catch(() => {});
      // A scan read first and translated after it, as the extension asks so the text shows at once: its log gets the
      // translation too. Only the asker's own scan; like the log above, a failure here never fails the translation
      if (body.scan_id !== undefined && principal) {
        await ScanStore.fillTranslation(body.scan_id, principal.user.id, translation, result.engine).catch((err: unknown) => {
          log.warn({ err }, "The scan's translation couldn't be logged");
        });
      }

      return {
        translation,
        engine: result.engine,
        elapsed_ms: result.processingTimeMs,
      };
    },
    {
      body: t.Object({
        text: t.String(),
        translate_engine: t.Optional(t.String()),
        /** The scan this text was read by (`scan_id` from POST /ocr), whose log entry is to get the translation. */
        scan_id: t.Optional(t.Integer({ minimum: 1 })),
      }),
      response: {
        200: t.Object({
          translation: t.String(),
          engine: t.String(),
          elapsed_ms: t.Integer(),
        }),
        400: ErrBody,
        503: ErrBody,
      },
    },
  );
