/**
 * Which translation engine is told what people wrote for it: the server glossary, a series' notes, character sheet and
 * glossary, and the dictionary's notes. Browser-safe, so the server's choice (services/translator.ts) and what Settings
 * and the series notes say about it are the same rule.
 *
 * Only the language model takes them. DeepL takes no glossary (decided: its glossaries match words literally, so the
 * other spellings and forms can't go, and one per series would be rebuilt and uploaded on every change), and a note in
 * its `context` made it keep the word as a name rather than translate it; it still gets the page's surrounding lines.
 * Sugoi and the built-in model have nowhere to put any of it.
 */

/** An engine a text is translated by, `auto` resolved: what `/api/settings` calls `translation_engine_in_use`. */
export type TranslatorEngine = "sugoi" | "deepl" | "local" | "llm";

/** Whether an engine is told the glossaries, the series' notes and the dictionary's notes. */
export function takesReference(engine: TranslatorEngine): boolean {
  return engine === "llm";
}

/** What each engine is called in a sentence. */
export const TRANSLATOR_NAMES: Record<TranslatorEngine, string> = {
  sugoi: "Sugoi",
  deepl: "DeepL",
  local: "the built-in model",
  llm: "the language model",
};
