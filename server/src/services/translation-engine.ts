/**
 * Which translator a request ends up on.
 *
 * Its own module so the HTTP route can ask without pulling in onnxruntime: the answer decides between somebody
 * else's server (Sugoi, DeepL), a language model in a process of its own (llm) and the built-in model, and only the
 * last of those needs the runtime loaded.
 */
import { env } from "@/env";
import { runtime } from "@/runtime-config";
import { runtimeSettings } from "@/stores/settings-store";

/** The engines that can actually translate something. `auto` reaches for Sugoi, then DeepL, then the built-in model. */
export type TranslationEngine = "sugoi" | "deepl" | "local" | "llm";

/**
 * What the request asked for when that engine is configured, otherwise the runtime setting, otherwise whatever is
 * there. A request for an engine nobody set up falls through rather than failing — a page still gets translated,
 * just not by the engine that isn't there.
 *
 * The language model is the exception at both ends. It takes gigabytes of memory, so `auto` never picks it and a single
 * request can't start it: only the setting can. And once the setting says so it is the answer, installed or not, because
 * somebody chose it over the others: a page quietly translated by one of those would not be what they asked for. Whether
 * it can work yet is `llmNotReady`'s to say.
 */
export function resolveTranslationEngine(requested?: string): TranslationEngine {
  const available = { sugoi: !!runtime.SUGOI_URL, deepl: !!runtime.DEEPL_API_KEY, local: true } as const;
  const setting = runtimeSettings.preferredTranslationEngine;
  const asked = requested?.toLowerCase();
  const wanted = asked && asked !== "auto" && asked !== "llm" ? asked : setting;
  if (wanted === "local") return "local";
  if ((wanted === "sugoi" || wanted === "deepl") && available[wanted]) return wanted;
  if (setting === "llm") return "llm";
  return available.sugoi ? "sugoi" : available.deepl ? "deepl" : "local";
}
