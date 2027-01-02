import Elysia, { t } from "elysia";
import { oidcClient } from "@/services/oidc-client";
import { oidcOnlyLastWord, oidcOnlyProblem, retireOidcProof } from "@/services/oidc-settings";
import { childLogger } from "@/lib/logger";
import { env } from "@/env";
import { runtime } from "@/runtime-config";
import { bootState } from "@/boot-state";
import { ErrBody, ModelInfoSchema, requiredEnum } from "@/lib/schemas";
import { llamaServer } from "@/services/llama-server";
import { modelLoaded, rearmIdleTimers } from "@/services/model-memory";
import { installLlm, llmStatus } from "@/services/llm-install";
import { runtimeSettings, saveRuntimeSettings, setDictionaryNotes, setRuntimeEngine, setSfxLevel, SettingsRefused, TRANSLATION_ENGINES } from "@/stores/settings-store";
import {
  heldSetting,
  isSecret,
  RUNTIME_SETTING_NAMES,
  secretHint,
  settingProblem,
  settingSource,
  settingText,
  normalisedSetting,
  type RuntimeSettingName,
} from "@/runtime-config";
import { LLM_MODELS, OCR_ENGINES, type OcrEngineName } from "@/shared/model-pins";
import { followSwitch, partActivity, partEnabled, PART_SWITCHES } from "@/services/model-parts";
import { ocrEngineServing } from "@/services/ocr-engine";
import { llmModelFileHere } from "@/services/llm-files";
import { savedBackendValues, testBackend, type Backend } from "@/services/backend-test";
import { ollamaModels, ollamaVersion } from "@/services/ollama";
import { isOcrEngine, ocrBytesOnDisk, ocrDownloaded, ocrRemovalBlocker, removeOcrFiles } from "@/services/ocr-files";
import { llmProcessInfo } from "@/services/llama-server";
import type { ModelPart } from "@/boot-state";
import { authContext } from "@/plugins/auth/index";
import { hasRole, type Principal } from "@/services/auth";
import { SFX_LEVELS } from "@/shared/sfx-level";
import { resolveTranslationEngine } from "@/services/translation-engine";
import { NOTE_CATEGORIES } from "@/shared/dictionary-notes";
import { notesAvailable } from "@/services/translation-notes";
import { routeGlossary } from "@/plugins/route-glossary";
import { routeJitendex } from "@/plugins/route-jitendex";
import { API_VERSION } from "@/shared/client-compat";

const log = childLogger("settings");

/** What an Ollama behind the language model's address has pulled; `ollama` null when what is there isn't one. */
const OllamaModelsSchema = t.Object({
  ollama: t.Nullable(t.Object({ version: t.String() })),
  models: t.Array(t.Object({
    name: t.String(),
    /** Bytes on disk. */
    size: t.Nullable(t.Number()),
    /** As Ollama writes them: `8.2B`, `Q4_K_M`. */
    parameter_size: t.Nullable(t.String()),
    quantization: t.Nullable(t.String()),
  })),
  /** Why there is no list from an Ollama that answered. */
  error: t.Optional(t.String()),
});

const LlmSchema = t.Object({
  /** Whether pages can be translated with it. */
  ready: t.Boolean(),
  /** The address it is at when somebody else runs it (LLM_URL in Settings); empty for the server's own. */
  url: t.String(),
  model: t.String(),
  /** The catalogue entry chosen for the server's own. */
  local_model: t.String(),
  /** The models the server can run itself, from its catalogue, and whether each one's file is here. */
  catalogue: t.Array(t.Object({ id: t.String(), name: t.String(), description: t.String(), bytes: t.Number(), licence: t.String(), downloaded: t.Boolean() })),
  /**
   * What the server's own llama.cpp said about the hardware at its last start: the GPU it used, if any, and how many of the
   * model's layers it put there. Null until it has started once.
   */
  device: t.Nullable(t.Object({ gpu: t.Nullable(t.String()), offloaded: t.Nullable(t.String()), checked_at: t.String() })),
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

const ValueSchema = t.Object({
  value: t.String(),
  source: t.UnionEnum(["settings", "default"]),
  secret: t.Boolean(),
  /** For a secret: whether one is set, and its last four characters when it is long enough to spare them. */
  set: t.Optional(t.Boolean()),
  last4: t.Optional(t.Nullable(t.String())),
});

const EngineStateSchema = t.Object({
  value: t.UnionEnum(TRANSLATION_ENGINES),
  /** Whether it can be chosen now. */
  available: t.Boolean(),
  /** What it is, and when it can't be chosen, why not and what would make it so. */
  detail: t.String(),
});

const OcrEngineSchema = t.Object({
  id: t.String(),
  name: t.String(),
  hint: t.String(),
  repo: t.String(),
  /** About what there is to download. */
  bytes: t.Number(),
  downloaded: t.Boolean(),
  /** What its folder takes on disk now, in bytes: 0 when there is none. */
  bytes_on_disk: t.Number(),
  /** Why its files can't be removed now (it is chosen, it still reads, a reader is arriving); null when they can. */
  removal_blocked: t.Nullable(t.String()),
});

const PartSchema = t.Object({
  enabled: t.Boolean(),
  busy: t.Nullable(t.UnionEnum(["downloading", "readying"])),
  progress: t.Nullable(t.Integer()),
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
  /**
   * Every runtime setting (runtime-config.ts) as Settings holds it, by name: its value and whether it is Settings' own or
   * the default. A secret's value is never sent: only whether one is set and its last four characters.
   */
  values: t.Record(t.String(), ValueSchema),
  /** Each translation engine: whether it can be chosen now, and why not. */
  translation_engines: t.Array(EngineStateSchema),
  /** The OCR readers there are: the one chosen, the one reading now, and whether each is downloaded. */
  ocr_engines: t.Array(OcrEngineSchema),
  /** The reader that answers now: the one before, while a newly chosen one downloads. */
  ocr_engine_serving: t.Nullable(t.String()),
  /** What each model that can be switched on and off is doing about its files. */
  parts: t.Record(t.String(), PartSchema),
});

function llm() {
  const { downloadBytes, localModel, ...status } = llmStatus();
  const device = llmProcessInfo();
  return {
    ...status,
    download_bytes: downloadBytes,
    local_model: localModel,
    catalogue: Object.entries(LLM_MODELS).map(([id, model]) => ({
      id, name: model.name, description: model.description, bytes: model.bytes, licence: model.licence, downloaded: llmModelFileHere(model),
    })),
    device: device && { gpu: device.gpu, offloaded: device.offloaded, checked_at: device.checkedAt },
  };
}

/**
 * Every runtime setting as Settings shows it. A secret is never sent whole: whether one is set, and its last four only
 * to an admin in a browser, who may change it. Anyone else reading the settings (a contributor, a tool's API key) learns
 * only that there is one.
 */
function values(admin: boolean) {
  return Object.fromEntries(RUNTIME_SETTING_NAMES.map((name) => {
    const source = settingSource(name);
    if (!isSecret(name)) return [name, { value: settingText(name), source, secret: false }];
    const hint = secretHint(heldSetting(name) ?? "");
    return [name, { value: "", source, secret: true, set: hint.set, last4: admin ? hint.last4 : null }];
  }));
}

/** Whether whoever asks is an admin signed in with a browser: the one who may see a key's last four. */
const adminInBrowser = (principal: Principal | null): boolean => principal?.via === "session" && hasRole(principal.user, "admin");

function ocrEngines() {
  return (Object.keys(OCR_ENGINES) as OcrEngineName[]).map((id) => ({
    id,
    name: OCR_ENGINES[id].name,
    hint: OCR_ENGINES[id].hint,
    repo: OCR_ENGINES[id].repo,
    bytes: OCR_ENGINES[id].bytes,
    downloaded: ocrDownloaded(id),
    bytes_on_disk: ocrBytesOnDisk(id),
    removal_blocked: ocrRemovalBlocker(id),
  }));
}

/** Whether each translation engine can be chosen now, and why not. */
function translationEngines() {
  const llmNow = llmStatus();
  const localOn = partEnabled("translate");
  const localPresent = bootState.translateReady;
  const inUse = resolveTranslationEngine();
  const names = { local: "the built-in model", deepl: "DeepL", sugoi: "Sugoi", llm: "the language model" } as const;
  return [
    { value: "auto" as const, available: true, detail: `Sugoi when it is set, else DeepL when it is, else the built-in model — now ${names[inUse === "llm" ? "local" : inUse]}` },
    {
      value: "sugoi" as const,
      available: !!runtime.SUGOI_URL,
      detail: runtime.SUGOI_URL ? `Your Sugoi server at ${runtime.SUGOI_URL}` : "Needs a Sugoi server's address (below; tools/sugoi/ sets one up)",
    },
    { value: "deepl" as const, available: !!runtime.DEEPL_API_KEY, detail: runtime.DEEPL_API_KEY ? "DeepL, with the key below" : "Needs a DeepL API key (below)" },
    {
      value: "local" as const,
      available: localOn && localPresent,
      detail: !localOn ? "Switched off in Models"
        : !localPresent ? "Its files aren't here yet (switch it on in Models to download them)"
        : bootState.reportedReady("translate") ? "Runs on this machine; a small model, nothing leaves it"
        : "Its last load failed; the next text tries again",
    },
    {
      value: "llm" as const,
      available: llmNow.ready,
      detail: llmNow.url ? `The language model at ${llmNow.url}`
        : llmNow.ready ? "The language model on this machine"
        : llmNow.installing ? `Downloading (${llmNow.progress ?? 0}%)`
        : !llmNow.supported ? "No llama.cpp build for this machine: needs a language-model server's address (below)"
        : "Not downloaded yet (below), or set a language-model server's address",
    },
  ];
}

/** What each switchable model is doing. */
function parts() {
  return Object.fromEntries((Object.keys(PART_SWITCHES) as ModelPart[]).map((part) => [part, { enabled: partEnabled(part), ...partActivity(part) }]));
}

function currentSettings(admin = false) {
  return {
    ocr: {
      repo: env.OCR_MODEL_REPO,
      dir: env.OCR_MODELS_DIR,
      enabled: runtime.OCR_MODEL_ENABLED,
      files: env.OCR_MODEL_FILES,
      ready: bootState.reportedReady("ocr"),
      present: bootState.ocrReady,
      loaded: modelLoaded("ocr"),
    },
    translate: {
      repo: env.TRANSLATE_MODEL_REPO,
      dir: env.TRANSLATE_MODELS_DIR,
      enabled: runtime.TRANSLATE_MODEL_ENABLED,
      files: env.TRANSLATE_MODEL_FILES,
      ready: bootState.reportedReady("translate"),
      present: bootState.translateReady,
      loaded: modelLoaded("translate"),
    },
    inpaint: {
      repo: env.INPAINT_MODEL_REPO,
      dir: env.INPAINT_MODELS_DIR,
      enabled: runtime.INPAINT_MODEL_ENABLED,
      files: env.INPAINT_MODEL_FILES,
      ready: bootState.reportedReady("inpaint"),
      present: bootState.inpaintReady,
      loaded: modelLoaded("inpaint"),
    },
    bubble: {
      repo: env.BUBBLE_MODEL_REPO,
      dir: env.BUBBLE_MODELS_DIR,
      enabled: runtime.BUBBLE_MODEL_ENABLED,
      files: env.BUBBLE_MODEL_FILES,
      ready: bootState.reportedReady("bubble"),
      present: bootState.bubbleReady,
      loaded: modelLoaded("bubble"),
    },
    text_seg: {
      repo: env.TEXT_SEG_MODEL_REPO,
      dir: env.TEXT_SEG_MODELS_DIR,
      enabled: runtime.TEXT_SEG_MODEL_ENABLED,
      files: env.TEXT_SEG_MODEL_FILES,
      ready: bootState.reportedReady("text_seg"),
      present: bootState.textSegReady,
      loaded: modelLoaded("text_seg"),
    },
    preferred_translation_engine: runtimeSettings.preferredTranslationEngine,
    values: values(admin),
    translation_engines: translationEngines(),
    ocr_engines: ocrEngines(),
    ocr_engine_serving: ocrEngineServing(),
    parts: parts(),
    translation_engine_in_use: resolveTranslationEngine(),
    ocr_engine: runtime.OCR_ENGINE,
    sfx_level: runtimeSettings.sfxLevel,
    dictionary_notes: dictionaryNotes(),
    deepl_configured: !!runtime.DEEPL_API_KEY,
    /** A self-hosted Sugoi server is configured (SUGOI_URL in Settings); its address, for the settings page to show. */
    sugoi_configured: !!runtime.SUGOI_URL,
    sugoi_url: runtime.SUGOI_URL,
    llm: llm(),
    capabilities: { workspaces: true },
    api: API_VERSION,
  };
}

/**
 * What a change of settings sets going, beyond being used from now on: a model switched on is downloaded and readied,
 * one switched off let go, a new OCR reader fetched while the old one goes on reading, and the language model's process
 * ended when what it would run changed (it starts again with the new one at the next page).
 */
function followChanges(changed: readonly RuntimeSettingName[]): void {
  for (const [part, name] of Object.entries(PART_SWITCHES) as [ModelPart, RuntimeSettingName][]) {
    if (changed.includes(name) || (part === "ocr" && changed.includes("OCR_ENGINE") && partEnabled("ocr"))) void followSwitch(part);
  }
  // A model's idle timer runs on the time set when it was last used: set again by the new one
  if (changed.includes("MODEL_IDLE_MINUTES")) rearmIdleTimers();
  if (changed.includes("LLM_URL") || changed.includes("LLM_LOCAL_MODEL") || changed.includes("LLM_IDLE_MINUTES")) llamaServer.release();
  if (changed.includes("PREFERRED_TRANSLATION_ENGINE") && runtimeSettings.preferredTranslationEngine !== "llm") llamaServer.release();
  // Another provider, or the same one set up again: what was read of it (its endpoints, its keys) is read afresh
  if (changed.includes("OIDC_ISSUER")) oidcClient.forget();
  // What was proven was the settings before: a test proves the new ones, and nothing brings the old proof back
  if (changed.some((name) => name === "OIDC_ISSUER" || name === "OIDC_CLIENT_ID" || name === "OIDC_CLIENT_SECRET")) {
    try {
      retireOidcProof();
    } catch (err) {
      log.error({ err }, "Couldn't forget the sign-in provider's proof");
    }
  }
}

export const routeSettings = new Elysia({ prefix: "/api/settings" })
  // For `principal`: the guard decides who may read and change; this only decides how much of a key to show
  .use(authContext)
  .use(routeGlossary)
  .use(routeJitendex)
  .get("/", ({ principal }) => currentSettings(adminInBrowser(principal)), { response: { 200: SettingsSchema } })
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
  .patch(
    "/runtime",
    async ({ body, principal, status: error }) => {
      // Passwords are turned off only by an admin who can still sign in without one (see oidcOnlyProblem)
      const oidcOnly = principal ? await oidcOnlyProblem(body, principal.user.id) : "Sign in first.";
      if (oidcOnly) return error(400, { error: oidcOnly, problems: { OIDC_ONLY: oidcOnly } });
      let changed: RuntimeSettingName[];
      try {
        changed = await saveRuntimeSettings(body, principal ? oidcOnlyLastWord(body, principal.user.id) : undefined);
      } catch (err) {
        if (err instanceof SettingsRefused) return error(400, { error: err.message, problems: err.problems as Record<string, string> });
        throw err;
      }
      followChanges(changed);
      // Only an admin in a browser gets this far (plugins/auth/guard.ts)
      return currentSettings(true);
    },
    {
      body: t.Record(t.String(), t.String()),
      response: { 200: SettingsSchema, 400: t.Object({ error: t.String(), problems: t.Record(t.String(), t.String()) }) },
    },
  )
  // Whether a server somebody else runs answers, with what Settings holds or with what an admin typed and hasn't saved
  .post(
    "/runtime/test",
    async ({ body, status: error }) => {
      const draft: Record<string, string> = body.values ?? {};
      for (const [name, value] of Object.entries(draft)) {
        const problem = (RUNTIME_SETTING_NAMES as string[]).includes(name) ? settingProblem(name as RuntimeSettingName, normalisedSetting(name as RuntimeSettingName, value)) : `${name} is not a setting`;
        if (problem) return error(400, { error: problem });
      }
      const saved = savedBackendValues();
      const typed = (name: RuntimeSettingName, fallback: string): string => (draft[name] === undefined ? fallback : normalisedSetting(name, draft[name]));
      return testBackend(body.backend as Backend, {
        deeplKey: typed("DEEPL_API_KEY", saved.deeplKey),
        sugoiUrl: typed("SUGOI_URL", saved.sugoiUrl),
        llmUrl: typed("LLM_URL", saved.llmUrl),
        llmModel: typed("LLM_MODEL", saved.llmModel),
        llmKey: typed("LLM_API_KEY", saved.llmKey),
      });
    },
    {
      body: t.Object({ backend: t.UnionEnum(["deepl", "sugoi", "llm"] as const), values: t.Optional(t.Record(t.String(), t.String())) }),
      response: { 200: t.Object({ ok: t.Boolean(), detail: t.String(), warning: t.Optional(t.String()) }), 400: ErrBody },
    },
  )
  // What an Ollama at the saved address has pulled, for the model field to offer; nothing for any other server
  .get(
    "/llm/models",
    async () => {
      const url = runtime.LLM_URL;
      const key = runtime.LLM_API_KEY;
      const version = await ollamaVersion(url, key);
      if (!version) return { ollama: null, models: [] };
      const models = await ollamaModels(url, key);
      return {
        ollama: { version },
        models: (models ?? []).map((model) => ({ name: model.name, size: model.size, parameter_size: model.parameterSize, quantization: model.quantization })),
        ...(models ? {} : { error: `Ollama ${version} answers, but didn't list its models` }),
      };
    },
    { response: { 200: OllamaModelsSchema } },
  )
  // Removes a reader's downloaded files, one that isn't chosen and isn't busy: only its own folder under the models
  .delete(
    "/models/ocr/:engine",
    async ({ params, status: error }) => {
      if (!isOcrEngine(params.engine)) return error(404, { error: `There is no reader "${params.engine}": one of ${Object.keys(OCR_ENGINES).join(", ")}` });
      const refused = await removeOcrFiles(params.engine);
      if (refused) return error(409, { error: refused });
      // Only an admin in a browser gets this far (plugins/auth/guard.ts)
      return currentSettings(true);
    },
    { response: { 200: SettingsSchema, 404: ErrBody, 409: ErrBody } },
  )
  // Starts the download and answers at once: it takes minutes, and GET /api/settings says how it goes
  .post(
    "/llm/download",
    ({ status: error }) => {
      const before = llmStatus();
      if (before.url) return error(409, { error: "A language-model server is set in Settings, so there is none to download" });
      if (!before.supported) return error(409, { error: `There is no llama.cpp build for ${process.platform} ${process.arch}; set a language-model server's address instead` });
      // What goes wrong is in the log, and in the settings this answers with from then on
      if (!before.ready) installLlm().catch(() => {});
      return llm();
    },
    { response: { 200: LlmSchema, 409: ErrBody } },
  );
