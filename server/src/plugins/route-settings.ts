import Elysia, { t } from "elysia";
import { env } from "@/env";
import { bootState } from "@/boot-state";
import { ErrBody, ModelInfoSchema, requiredEnum } from "@/lib/schemas";
import { llamaServer } from "@/services/llama-server";
import { modelLoaded } from "@/services/model-memory";
import { installLlm, llmStatus } from "@/services/llm-install";
import { runtimeSettings, setDictionaryNotes, setRuntimeEngine, setSfxLevel, TRANSLATION_ENGINES } from "@/stores/settings-store";
import { SFX_LEVELS } from "@/shared/sfx-level";
import { resolveTranslationEngine } from "@/services/translation-engine";
import { NOTE_CATEGORIES } from "@/shared/dictionary-notes";
import { notesAvailable } from "@/services/translation-notes";
import { routeGlossary } from "@/plugins/route-glossary";
import { API_VERSION } from "@/shared/client-compat";

const LlmSchema = t.Object({
  /** Whether pages can be translated with it. */
  ready: t.Boolean(),
  /** The address it is at when somebody else runs it (LLM_URL); empty for the server's own. */
  url: t.String(),
  model: t.String(),
  /** Whether the server's own can run on this kind of machine at all. */
  supported: t.Boolean(),
  /** Bytes still to download before it can be used. */
  download_bytes: t.Integer(),
  installing: t.Boolean(),
  /** 0–100 while it downloads, null otherwise. */
  progress: t.Nullable(t.Integer()),
  /** Why the last attempt to install it failed. */
  error: t.Nullable(t.String()),
});

const DictionaryNotesSchema = t.Object({
  /** Whether a page goes to the language model with notes on its slang, vulgar and sexual words. DeepL never gets them. */
  enabled: t.Boolean(),
  /** Which kinds of sense count. */
  categories: t.Array(t.UnionEnum(NOTE_CATEGORIES)),
  /**
   * Whether the tokenizer and dictionary they are made with are there: ready to be loaded by the page that needs them,
   * or loaded already (a command-line tool loads them itself). Without them a page goes without notes.
   */
  available: t.Boolean(),
});

const dictionaryNotes = () => ({ enabled: runtimeSettings.dictionaryNotes, categories: runtimeSettings.noteCategories, available: bootState.dictionaryReady || notesAvailable() });

const SettingsSchema = t.Object({
  ocr: ModelInfoSchema,
  translate: ModelInfoSchema,
  inpaint: ModelInfoSchema,
  bubble: ModelInfoSchema,
  text_seg: ModelInfoSchema,
  preferred_translation_engine: t.String(),
  /**
   * The engine that translates now: the preference worked out against what is configured (`auto` is never an answer).
   * The settings page marks the model it uses, so a model that is only installed doesn't read as the one translating.
   */
  translation_engine_in_use: t.UnionEnum(["local", "deepl", "sugoi", "llm"]),
  /** Which OCR engine the `ocr` model is for (OCR_ENGINE). */
  ocr_engine: t.String(),
  sugoi_configured: t.Boolean(),
  sugoi_url: t.String(),
  /** The language model of the `llm` engine, which is only there once somebody asked for it. */
  llm: LlmSchema,
  /** How sound effects are cleaned when neither the request nor the page says. */
  sfx_level: t.UnionEnum(SFX_LEVELS),
  dictionary_notes: DictionaryNotesSchema,
  deepl_configured: t.Boolean(),
  /**
   * What this build can do, so a client can tell a missing feature from a broken one. The extension reads this
   * before a chapter import: an older server has no `workspaces`, and the popup says to update it rather than
   * failing halfway through uploading.
   */
  capabilities: t.Object({ workspaces: t.Boolean() }),
  /** The API version (shared/client-compat.ts), as /health reports it; a new feature goes in `capabilities` instead. */
  api: t.Integer(),
});

function llm() {
  const { downloadBytes, ...status } = llmStatus();
  return { ...status, download_bytes: downloadBytes };
}

function currentSettings() {
  return {
    ocr: {
      repo: env.OCR_MODEL_REPO,
      dir: env.OCR_MODELS_DIR,
      enabled: env.OCR_MODEL_ENABLED,
      files: env.OCR_MODEL_FILES,
      ready: bootState.reportedReady("ocr"),
      present: bootState.ocrReady,
      loaded: modelLoaded("ocr"),
    },
    translate: {
      repo: env.TRANSLATE_MODEL_REPO,
      dir: env.TRANSLATE_MODELS_DIR,
      enabled: env.TRANSLATE_MODEL_ENABLED,
      files: env.TRANSLATE_MODEL_FILES,
      ready: bootState.reportedReady("translate"),
      present: bootState.translateReady,
      loaded: modelLoaded("translate"),
    },
    inpaint: {
      repo: env.INPAINT_MODEL_REPO,
      dir: env.INPAINT_MODELS_DIR,
      enabled: env.INPAINT_MODEL_ENABLED,
      files: env.INPAINT_MODEL_FILES,
      ready: bootState.reportedReady("inpaint"),
      present: bootState.inpaintReady,
      loaded: modelLoaded("inpaint"),
    },
    bubble: {
      repo: env.BUBBLE_MODEL_REPO,
      dir: env.BUBBLE_MODELS_DIR,
      enabled: env.BUBBLE_MODEL_ENABLED,
      files: env.BUBBLE_MODEL_FILES,
      ready: bootState.reportedReady("bubble"),
      present: bootState.bubbleReady,
      loaded: modelLoaded("bubble"),
    },
    text_seg: {
      repo: env.TEXT_SEG_MODEL_REPO,
      dir: env.TEXT_SEG_MODELS_DIR,
      enabled: env.TEXT_SEG_MODEL_ENABLED,
      files: env.TEXT_SEG_MODEL_FILES,
      ready: bootState.reportedReady("text_seg"),
      present: bootState.textSegReady,
      loaded: modelLoaded("text_seg"),
    },
    preferred_translation_engine: runtimeSettings.preferredTranslationEngine,
    translation_engine_in_use: resolveTranslationEngine(),
    ocr_engine: env.OCR_ENGINE,
    sfx_level: runtimeSettings.sfxLevel,
    dictionary_notes: dictionaryNotes(),
    deepl_configured: !!env.DEEPL_API_KEY,
    /** A self-hosted Sugoi server is configured (SUGOI_URL); its address, for the settings page to show. */
    sugoi_configured: !!env.SUGOI_URL,
    sugoi_url: env.SUGOI_URL,
    llm: llm(),
    capabilities: { workspaces: true },
    api: API_VERSION,
  };
}

export const routeSettings = new Elysia({ prefix: "/api/settings" })
  .use(routeGlossary)
  .get("/", () => currentSettings(), { response: { 200: SettingsSchema } })
  .patch(
    "/engine",
    async ({ body, status: error }) => {
      if (!TRANSLATION_ENGINES.includes(body.engine as (typeof TRANSLATION_ENGINES)[number]))
        return error(400, { error: `engine must be one of: ${TRANSLATION_ENGINES.join(", ")}` });
      await setRuntimeEngine("translation", body.engine);
      // Another engine was chosen: the language model gives its memory back now rather than in ten minutes
      if (body.engine !== "llm") llamaServer.release();
      return { preferred_translation_engine: body.engine };
    },
    { body: t.Object({ engine: t.String() }) },
  )
  .patch(
    "/sfx-level",
    async ({ body }) => {
      await setSfxLevel(body.sfx_level);
      return { sfx_level: body.sfx_level };
    },
    // Not t.UnionEnum, whose default would make an empty body set "off"
    { body: t.Object({ sfx_level: requiredEnum(SFX_LEVELS) }) },
  )
  .patch(
    "/dictionary-notes",
    async ({ body }) => {
      await setDictionaryNotes(body);
      return dictionaryNotes();
    },
    {
      body: t.Object({ enabled: t.Optional(t.Boolean()), categories: t.Optional(t.Array(requiredEnum(NOTE_CATEGORIES))) }),
      response: { 200: DictionaryNotesSchema },
    },
  )
  // Starts the download and answers at once: it takes minutes, and GET /api/settings says how it goes
  .post(
    "/llm/download",
    ({ status: error }) => {
      const before = llmStatus();
      if (before.url) return error(409, { error: "LLM_URL names a language model somewhere else, so there is none to download" });
      if (!before.supported) return error(409, { error: `There is no llama.cpp build for ${process.platform} ${process.arch}; set LLM_URL instead` });
      // What goes wrong is in the log, and in the settings this answers with from then on
      if (!before.ready) installLlm().catch(() => {});
      return llm();
    },
    { response: { 200: LlmSchema, 409: ErrBody } },
  );
