import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Loader2, MessagesSquare, Search, X } from "lucide-react";
import { getSeries, searchDialogue, type DialogueSearch } from "../api";
import { useAuth } from "../auth/AuthProvider";

/** How long typing has to pause before the search runs. */
const TYPING_PAUSE_MS = 300;

type Hit = DialogueSearch["hits"][number];

/** `text` with each occurrence of `query` marked, ignoring case as the server does for English. */
function marked(text: string, query: string): ReactNode {
  const needle = query.trim().toLowerCase();
  if (!needle) return text;
  const parts: ReactNode[] = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, from)) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={at} className="rounded-sm bg-amber-400/30 text-inherit">{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

/**
 * Search in what the published chapters say, in Japanese or English: `/read/search?q=…&series=…`. Each line found
 * links to its page in the reader. Adult series are left out unless the reader asked for them, as everywhere else.
 */
export function DialogueSearchPage() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const seriesParam = Number(params.get("series"));
  const seriesId = Number.isInteger(seriesParam) && seriesParam > 0 ? seriesParam : undefined;
  const [typed, setTyped] = useState(q);
  /** The query this page last put in the address, to tell its own writes from Back, Forward and links. */
  const written = useRef(q);

  // The address changed under the box (Back, Forward, a link to another search): the box shows what it now says.
  // Its own writes are told apart, so text typed since one was sent isn't overwritten by it
  useEffect(() => {
    if (q === written.current) return;
    written.current = q;
    setTyped(q);
  }, [q]);

  // The address follows the box once typing pauses, so Back and a shared link find the same search. A change of
  // address clears a write still waiting, which was for the address as it was
  useEffect(() => {
    if (typed === q) return;
    const timer = setTimeout(() => {
      const value = typed.trim() ? typed : "";
      if (value === q) return;
      const next = new URLSearchParams(params);
      if (value) next.set("q", value);
      else next.delete("q");
      written.current = value;
      setParams(next, { replace: true });
    }, TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [typed, q, params, setParams]);

  const seriesQ = useQuery({ queryKey: ["series", seriesId], queryFn: () => getSeries(seriesId!), enabled: seriesId !== undefined });
  // Whether adult series count is part of the question: results fetched before the reader turned them off must not
  // answer it after
  const { account, loading: whoLoading, error: whoError, retry: retryWho } = useAuth();
  const adult = account?.show_adult === true;
  // Held until it is known who is asking: the server answers by the session's current preference, and whether adult
  // series count is part of the key, so a search is sent only while the account is confirmed. A background lookup that
  // fails holds new searches but keeps the answer on screen; only a search with nothing to show says why
  const whoKnown = !whoLoading && account !== null && whoError === null;
  const searchQ = useQuery({
    queryKey: ["dialogue-search", q.trim(), seriesId, adult],
    queryFn: () => searchDialogue(q.trim(), seriesId),
    enabled: q.trim() !== "" && whoKnown,
  });

  const everywhere = () => {
    const next = new URLSearchParams(params);
    next.delete("series");
    setParams(next);
  };

  // Hits come in reading order; grouped by chapter, so a run of lines from one chapter reads as one
  const groups: { key: string; title: string; hits: Hit[] }[] = [];
  for (const hit of searchQ.data?.hits ?? []) {
    const last = groups[groups.length - 1];
    if (last?.key === String(hit.chapter_id)) last.hits.push(hit);
    else groups.push({ key: String(hit.chapter_id), title: `${hit.series_title} · ${hit.chapter_title}`, hits: [hit] });
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-800 px-4 py-3">
        <Link to={seriesId ? `/read/series/${seriesId}` : "/read"} className="text-gray-400 hover:text-gray-50" title="Back">
          <ArrowLeft size={18} />
        </Link>
        <MessagesSquare size={18} className="text-gray-400" />
        <h1 className="text-base font-semibold">Search the dialogue</h1>
        {seriesId !== undefined && (
          <span className="flex items-center gap-1 rounded-full border border-gray-700 px-2 py-0.5 text-xs text-gray-300">
            in {seriesQ.data?.series.title ?? "this series"}
            <button onClick={everywhere} aria-label="Search every series" title="Search every series" className="text-gray-500 hover:text-gray-100">
              <X size={12} />
            </button>
          </span>
        )}
        <label className="ml-auto flex items-center gap-2 rounded-lg border border-gray-700 bg-gray-900 px-2 py-1.5">
          <Search size={14} className="text-gray-500" />
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            maxLength={100}
            autoFocus
            placeholder="お前 / who are you"
            aria-label="Search the dialogue"
            className="w-56 bg-transparent text-sm focus:outline-none"
          />
        </label>
      </div>

      <div className="flex-1 overflow-y-auto hud-clear px-4 py-3">
        {/* Held, the answer on screen stays; what holds new searches is said above it, with a way to ask again */}
        {whoError && q.trim() !== "" && searchQ.data !== undefined && (
          <p className="mb-3 flex flex-wrap items-center gap-2 text-sm text-amber-300">
            Couldn't ask the server who you are ({whoError.message}), so new searches wait until it answers.
            <button type="button" onClick={() => void retryWho()} className="rounded bg-gray-800 px-2 py-0.5 text-gray-100 hover:bg-gray-700">
              Retry
            </button>
          </p>
        )}
        {q.trim() === "" ? (
          <p className="text-sm text-gray-500">Type a word or a line, in Japanese or English. Only published pages are searched.</p>
        ) : whoError && searchQ.data === undefined ? (
          <p className="flex flex-wrap items-center gap-2 text-sm text-red-400">
            Couldn't ask the server who you are: {whoError.message}
            <button type="button" onClick={() => void retryWho()} className="rounded bg-gray-800 px-2 py-0.5 text-gray-100 hover:bg-gray-700">
              Retry
            </button>
          </p>
        ) : whoLoading || searchQ.isLoading ? (
          <Loader2 className="animate-spin text-gray-500" />
        ) : searchQ.error ? (
          <p className="text-sm text-red-400">{searchQ.error.message}</p>
        ) : groups.length === 0 ? (
          <p className="text-sm text-gray-500">Nothing says “{q.trim()}”.</p>
        ) : (
          <div className="space-y-5">
            {groups.map((group) => (
              <section key={group.key}>
                <h2 className="mb-1.5 text-xs font-medium text-gray-400">{group.title}</h2>
                <ul className="divide-y divide-gray-800/70 rounded-lg border border-gray-800">
                  {group.hits.map((hit) => (
                    <li key={`${hit.page_id}:${hit.bubble.place}`}>
                      <Link
                        to={`/read/chapters/${hit.chapter_id}/pages/${hit.page_number}`}
                        className="grid gap-x-4 gap-y-0.5 px-3 py-2 hover:bg-gray-900 sm:grid-cols-[3.5rem_1fr_1fr]"
                      >
                        <span className="text-xs text-gray-500 tabular-nums">p. {hit.page_number}</span>
                        <span lang="ja" className="text-sm text-gray-100">{marked(hit.bubble.ja, q)}</span>
                        <span lang="en" className="text-sm text-gray-400">{hit.bubble.en ? marked(hit.bubble.en, q) : <i className="text-gray-600">not translated</i>}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {searchQ.data?.more && <p className="text-xs text-gray-500">There are more than these; a longer search narrows it down.</p>}
          </div>
        )}
      </div>
    </div>
  );
}
