import Elysia, { t } from "elysia";
import { bootState } from "@/boot-state";
import { ErrBody } from "@/lib/schemas";
import { cleanMangaText, splitSentences } from "@/lib/sanitizer";
import { analyzeService, type TokenInfo } from "@/services/analyze-service";
import { dictionaryService, type Definition } from "@/services/dictionary-service";
import { dictionaryFailedToLoad, withDictionary } from "@/services/dictionary-memory";
import { childLogger } from "@/lib/logger";
import { GlossaryStore } from "@/stores/glossary-store";
import type { GlossaryEntry } from "@/shared/glossary";

const log = childLogger("analyze");

/** Caps concurrent lookups so Jisho mode doesn't fan out one HTTP call per token at once. */
const LOOKUP_CONCURRENCY = 5;

const TokenSchema = t.Object({
  surface: t.String(),
  pos: t.String(),
  pos_detail: t.String(),
  conjugation_type: t.String(),
  conjugation_form: t.String(),
  dictionary_form: t.String(),
  reading: t.String(),
  romaji: t.String(),
  is_unknown: t.Boolean(),
});

/** Maps `items` through `fn` with at most `limit` promises in flight, preserving order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * The server glossary's entries for words of the text, so Explain can say what this server has decided they are before
 * what the dictionary says they might be. A glossary that can't be read costs the answer its entries, never the answer.
 */
function glossaryFor(text: string): GlossaryEntry[] {
  try {
    return GlossaryStore.matching([text]);
  } catch (err) {
    log.warn({ err }, "The glossary couldn't be read; explaining without it");
    return [];
  }
}

export const routeAnalyze = new Elysia().post(
  "/analyze",
  async ({ body, status: error }) => {
    if (!bootState.dictionaryReady) return error(503, { error: "Dictionary service not ready" });
    if (!body.text.trim()) return error(400, { error: "text is required" });

    const start = Date.now();
    const sanitized = body.sanitize === false ? body.text : cleanMangaText(body.text);
    const mode = body.mode === "jisho" ? "jisho" : "local";
    // Loaded by the first question in a while, and let go again when nobody has asked for a while
    let found: { tokens: TokenInfo[]; definitions: (Definition | null)[] };
    try {
      found = await withDictionary(async () => {
        const tokens = analyzeService.tokenize(sanitized);
        const definitions = await mapLimit<TokenInfo, Definition | null>(tokens, LOOKUP_CONCURRENCY, async (token) =>
          analyzeService.shouldSkip(token.pos) ? null : dictionaryService.lookup(token.dictionary_form, mode),
        );
        return { tokens, definitions };
      });
    } catch (err) {
      // It failed to load: said as it is when it isn't there, and the next question tries loading it again
      if (dictionaryFailedToLoad()) return error(503, { error: `Dictionary service not ready: ${err instanceof Error ? err.message : String(err)}` });
      throw err;
    }
    const { tokens, definitions } = found;

    return {
      glossary: glossaryFor(sanitized),
      original: body.text,
      sanitized,
      sentences: splitSentences(sanitized),
      tokens,
      definitions,
      elapsed_ms: Date.now() - start,
    };
  },
  {
    body: t.Object({
      text: t.String(),
      sanitize: t.Optional(t.Boolean()),
      mode: t.Optional(t.String()),
    }),
    response: {
      200: t.Object({
        original: t.String(),
        sanitized: t.String(),
        sentences: t.Array(t.String()),
        tokens: t.Array(TokenSchema),
        // Elysia 1.4.30's default normalizer rejects arrays interleaving objects with several nulls,
        // and a plugin-level `normalize` option is ignored once mounted. Shape is enforced by the
        // handler's `Definition | null` type instead.
        definitions: t.Array(t.Nullable(t.Any())),
        /** The server glossary's entries whose Japanese the text has: what this server has decided those words are. */
        glossary: t.Array(t.Object({ ja: t.String(), en: t.String(), note: t.Nullable(t.String()) })),
        elapsed_ms: t.Integer(),
      }),
      400: ErrBody,
      503: ErrBody,
    },
  },
);
