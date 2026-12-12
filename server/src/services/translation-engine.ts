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
 * The engine the setting names, set up or not; otherwise, for `auto`, the first that is set up: Sugoi, then DeepL,
 * then the built-in model.
 *
 * An engine somebody chose is the answer whether or not it is set up: a page quietly translated by another would not
 * be what they asked for, and they'd never learn their key was missing. Whether it can work yet is
 * `translatorNotReady`'s to say, and the work is refused with that, as the language model always was. `auto` never
 * picks the language model: it takes gigabytes of memory, and only the setting can start it.
 *
 * What a request asks for (older clients name an engine) is taken only when that engine is set up; otherwise the
 * setting decides, as above. A request can never ask for the language model.
 */
export function resolveTranslationEngine(requested?: string): TranslationEngine {
  const available = { sugoi: !!runtime.SUGOI_URL, deepl: !!runtime.DEEPL_API_KEY, local: true } as const;
  const setting = runtimeSettings.preferredTranslationEngine;
  const asked = requested?.toLowerCase();
  if (asked === "local") return "local";
  if ((asked === "sugoi" || asked === "deepl") && available[asked]) return asked;
  if (setting === "llm" || setting === "sugoi" || setting === "deepl" || setting === "local") return setting;
  return available.sugoi ? "sugoi" : available.deepl ? "deepl" : "local";
}

/** Why an engine that was chosen isn't set up, in words that say where to set it up; null when it is. */
export function engineNotSetUp(engine: TranslationEngine): string | null {
  if (engine === "deepl" && !runtime.DEEPL_API_KEY) return "DeepL needs an API key (Settings → Translation)";
  if (engine === "sugoi" && !runtime.SUGOI_URL) return "Sugoi needs its server's address (Settings → Translation)";
  return null;
}
