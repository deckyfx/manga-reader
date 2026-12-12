import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { explainText } from "../api";
import type { Definition } from "../../src/services/dictionary-service";
import type { TokenInfo } from "../../src/services/analyze-service";
import type { GlossaryEntry } from "../../src/shared/glossary";

/** How many senses of a word are shown; the dictionary's first few are the ones that matter. */
const MEANINGS_SHOWN = 3;

/** A word of the text with the dictionary's entry for it. */
interface Word {
  token: TokenInfo;
  definition: Definition;
}

/**
 * The words the text has an entry for, each once, in the order the text has them. A token the dictionary skips
 * (particles, punctuation) or doesn't know has no entry, and the same word written twice is told about once.
 */
function wordsOf(tokens: readonly TokenInfo[], definitions: readonly (Definition | null)[]): Word[] {
  const seen = new Set<string>();
  const words: Word[] = [];
  tokens.forEach((token, i) => {
    const definition = definitions[i];
    if (!definition || seen.has(token.dictionary_form)) return;
    seen.add(token.dictionary_form);
    words.push({ token, definition });
  });
  return words;
}

/**
 * What a Japanese text's words are, as the extension's Explain shows it: the server glossary's entries first (what
 * this server has decided those words are), then each word the dictionary has, with its reading and first senses.
 * Asked for when it is shown, never before: the dictionary is loaded by its first use.
 */
export function ExplainPanel({ text }: { text: string }) {
  const explainQ = useQuery({
    queryKey: ["explain", text],
    queryFn: () => explainText(text),
    enabled: text.trim() !== "",
    // The same text explains the same way until the dictionary or the glossary changes, which is rare
    staleTime: 5 * 60_000,
  });

  if (!text.trim()) return <p className="text-xs text-gray-500">Nothing to explain.</p>;
  if (explainQ.isLoading) return <Loader2 size={14} className="animate-spin text-gray-500" aria-label="Looking the words up" />;
  if (explainQ.isError) {
    return (
      <p className="text-xs text-red-400">
        Couldn't explain it: {explainQ.error.message}{" "}
        <button type="button" onClick={() => void explainQ.refetch()} className="text-gray-300 underline hover:text-gray-50">Try again</button>
      </p>
    );
  }
  const glossary: GlossaryEntry[] = explainQ.data?.glossary ?? [];
  const words = wordsOf(explainQ.data?.tokens ?? [], (explainQ.data?.definitions ?? []) as (Definition | null)[]);
  if (glossary.length === 0 && words.length === 0) return <p className="text-xs text-gray-500">No dictionary entries found.</p>;

  return (
    <ul className="space-y-1.5" aria-label="What the words mean">
      {glossary.map((entry) => (
        <li key={`glossary-${entry.ja}`} className="rounded-md border-l-2 border-amber-300 bg-gray-900 px-2.5 py-1.5">
          <div className="flex items-baseline gap-2">
            <span className="text-sm text-gray-100">{entry.ja}</span>
            <span className="rounded bg-amber-300/15 px-1.5 text-[10px] text-amber-300">glossary</span>
          </div>
          <p className="text-xs text-gray-300">{entry.en}</p>
          {entry.note && <p className="text-xs text-gray-500">{entry.note}</p>}
        </li>
      ))}
      {words.map(({ token, definition }) => (
        <li key={token.dictionary_form} className="rounded-md bg-gray-900 px-2.5 py-1.5">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-sm text-gray-100">{definition.word || token.surface}</span>
            {definition.reading && definition.reading !== definition.word && <span className="text-xs text-gray-400">{definition.reading}</span>}
            {definition.romaji && <span className="text-xs text-gray-500">{definition.romaji}</span>}
            {definition.is_common && <span className="rounded bg-emerald-400/15 px-1.5 text-[10px] text-emerald-300">common</span>}
          </div>
          {definition.meanings.slice(0, MEANINGS_SHOWN).map((meaning, i) => (
            <p key={i} className="text-xs text-gray-300">{meaning}</p>
          ))}
        </li>
      ))}
    </ul>
  );
}
