/**
 * Find and replace over the chapter (or workspace) the page is in: a preview of every text that would change, page by
 * page, each of which can be unticked, then the ticked ones replaced as ordinary block edits — written by hand from
 * then on, with the stages they outdate marked, as if each had been typed.
 */
import { useMemo, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, Search } from "lucide-react";
import { findReplaceApply, findReplacePreview, type FindApplied, type FindMatch, type FindPreview, type FindRequest } from "../../api";
import { Modal } from "../../components/Modal";
import { Toggle } from "../../components/Toggle";
import { replacementSegments, type Segment } from "../../../src/shared/find-replace";

type Field = "translation" | "source";

interface FindReplaceDialogProps {
  /** The pages searched: the workspace's, or the chapter's. */
  scope: { workspace_id: number } | { chapter_id: number };
  /** "workspace" or "chapter", for the words. */
  scopeName: string;
  /** Runs the replace once the editor's pending saves are in, so it searches the text as typed. */
  afterSaves: (action: () => void) => void;
  /**
   * Runs the replace: the editor puts it in the open canvas's queue, so it neither overtakes an undo nor is overtaken
   * by one, and forgets the canvas's undo steps when the replace changed that page.
   */
  runReplace: (apply: () => Promise<FindApplied>) => Promise<FindApplied>;
  onClose: () => void;
}

const keyOf = (match: Pick<FindMatch, "page_id" | "block_id" | "field">) => `${match.page_id}:${match.block_id}:${match.field}`;

const FIELD_LABEL: Record<Field, string> = { translation: "translation", source: "Japanese" };

export function FindReplaceDialog({ scope, scopeName, afterSaves, runReplace, onClose }: FindReplaceDialogProps) {
  const qc = useQueryClient();
  const [find, setFind] = useState("");
  const [replace, setReplace] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [inTranslation, setInTranslation] = useState(true);
  const [inSource, setInSource] = useState(false);
  /** The search the preview below was made with: the replace sends this one, not what the fields say now. */
  const [searched, setSearched] = useState<{ request: FindRequest; preview: FindPreview } | null>(null);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set());
  const [report, setReport] = useState<string | null>(null);

  const fields: Field[] = [...(inTranslation ? ["translation" as const] : []), ...(inSource ? ["source" as const] : [])];
  const request: FindRequest = { ...scope, find, replace, match_case: matchCase, whole_word: wholeWord };

  const previewM = useMutation({
    mutationFn: ({ sent, within }: { sent: FindRequest; within: Field[] }) =>
      findReplacePreview({ ...sent, fields: within }).then((preview) => ({ request: sent, preview })),
    onSuccess: (result) => {
      setSearched(result);
      setUnticked(new Set());
    },
  });

  const applyM = useMutation({
    mutationFn: ({ sent, changes }: { sent: FindRequest; changes: FindMatch[] }) => runReplace(() =>
      findReplaceApply({ ...sent, changes: changes.map(({ page_id, block_id, field, before }) => ({ page_id, block_id, field, before })) })),
    onSuccess: (result) => {
      const pages = new Set(result.applied.map((change) => change.page_id));
      for (const pageId of pages) void qc.invalidateQueries({ queryKey: ["studio-page", pageId] });
      void qc.invalidateQueries({ queryKey: ["workspace"] });
      const left = result.conflicts.length;
      setReport(`Replaced ${result.applied.length} text${result.applied.length === 1 ? "" : "s"} on ${pages.size} page${pages.size === 1 ? "" : "s"}.${
        left > 0 ? ` ${left} left as ${left === 1 ? "it was" : "they were"}: ${[...new Set(result.conflicts.map((c) => c.reason))].join("; ")}.` : ""}`);
      setSearched(null);
    },
  });

  // Any change to the search makes the preview out of date: it goes, rather than showing what another search found
  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setSearched(null);
    setReport(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (find === "" || fields.length === 0) return;
    setReport(null);
    // Pending edits on this page are saved first, so the search sees them
    afterSaves(() => previewM.mutate({ sent: request, within: fields }));
  };

  const matches = useMemo(() => searched?.preview.matches ?? [], [searched]);
  const kept = matches.filter((match) => !unticked.has(keyOf(match)));
  const byPage = useMemo(() => {
    const groups = new Map<string, { number: number; name: string | null; matches: FindMatch[] }>();
    for (const match of matches) {
      const group = groups.get(match.page_id) ?? { number: match.page_number, name: match.page_name, matches: [] };
      group.matches.push(match);
      groups.set(match.page_id, group);
    }
    return [...groups.entries()];
  }, [matches]);
  const skipped = searched?.preview.skipped ?? [];
  const toggle = (key: string) => setUnticked((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  return (
    <Modal
      title={`Find and replace in this ${scopeName}`}
      onClose={onClose}
      width="max-w-3xl"
      footer={
        <>
          {(previewM.error ?? applyM.error) && (
            <span className="mr-auto self-center text-xs text-red-400">{(previewM.error ?? applyM.error)?.message}</span>
          )}
          <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800">Close</button>
          <button
            onClick={() => searched && afterSaves(() => applyM.mutate({ sent: searched.request, changes: kept }))}
            disabled={!searched || kept.length === 0 || applyM.isPending}
            className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {applyM.isPending && <Loader2 size={14} className="animate-spin" />}
            Replace {kept.length > 0 ? kept.length : ""}
          </button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-3 text-sm">
        <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2">
          <label htmlFor="find-text" className="text-gray-400">Find</label>
          <input
            id="find-text"
            value={find}
            maxLength={200}
            onChange={(e) => edit(setFind)(e.target.value)}
            className="bg-gray-950 border border-gray-700 rounded-md px-2 py-1.5 focus:outline-none focus:border-indigo-500"
          />
          <label htmlFor="replace-text" className="text-gray-400">Replace with</label>
          <input
            id="replace-text"
            value={replace}
            maxLength={2000}
            onChange={(e) => edit(setReplace)(e.target.value)}
            className="bg-gray-950 border border-gray-700 rounded-md px-2 py-1.5 focus:outline-none focus:border-indigo-500"
          />
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-300">
          <Toggle size="sm" checked={matchCase} onChange={edit(setMatchCase)}>Match case</Toggle>
          <Toggle size="sm" checked={wholeWord} onChange={edit(setWholeWord)} title="Not inside a longer word: “he” doesn't find “the”">Whole word</Toggle>
          <span className="text-gray-500">In</span>
          <Toggle size="sm" checked={inTranslation} onChange={edit(setInTranslation)} title="Translations, and the lettering typed for sound effects">Translations</Toggle>
          <Toggle size="sm" checked={inSource} onChange={edit(setInSource)} title="The text read from the page; a change there asks for the block to be translated again">Japanese</Toggle>
          <button
            type="submit"
            disabled={find === "" || fields.length === 0 || previewM.isPending}
            className="ml-auto flex items-center gap-1.5 rounded-md bg-gray-800 px-2.5 py-1 text-gray-100 hover:bg-gray-700 disabled:opacity-40"
          >
            {previewM.isPending ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}
            Find
          </button>
        </div>
      </form>

      {report && <p className="mt-3 rounded-md bg-emerald-950/50 px-3 py-2 text-xs text-emerald-300" role="status">{report}</p>}

      {searched && (
        <div className="mt-4 space-y-3">
          <div className="flex items-center gap-3 text-xs text-gray-400">
            <span role="status">
              {matches.length === 0
                ? "Nothing to replace."
                : `${matches.length} text${matches.length === 1 ? "" : "s"} on ${byPage.length} page${byPage.length === 1 ? "" : "s"}; ${kept.length} ticked`}
            </span>
            {matches.length > 0 && (
              <>
                <button type="button" onClick={() => setUnticked(new Set())} className="text-indigo-300 hover:text-indigo-200">Tick all</button>
                <button type="button" onClick={() => setUnticked(new Set(matches.map(keyOf)))} className="text-indigo-300 hover:text-indigo-200">Untick all</button>
              </>
            )}
          </div>
          {byPage.map(([pageId, group]) => (
            <section key={pageId} className="space-y-1">
              <h3 className="text-xs font-semibold text-gray-300">
                Page {group.number}{group.name ? <span className="font-normal text-gray-500"> · {group.name}</span> : null}
              </h3>
              <ul className="space-y-1">
                {group.matches.map((match) => {
                  const key = keyOf(match);
                  const { before, after } = replacementSegments(match.before, searched.request);
                  return (
                    <li key={key}>
                      <label className="flex items-start gap-2 rounded-md bg-gray-950/60 px-2 py-1.5 text-xs">
                        <input
                          type="checkbox"
                          checked={!unticked.has(key)}
                          onChange={() => toggle(key)}
                          className="mt-0.5"
                          aria-label={`Replace in block ${match.block_id}'s ${FIELD_LABEL[match.field]} on page ${match.page_number}`}
                        />
                        <span className="w-24 shrink-0 text-gray-500">#{match.block_id} {FIELD_LABEL[match.field]}</span>
                        <span className="min-w-0 flex-1 space-y-0.5">
                          <Pieces segments={before} hitClass="bg-red-900/60 text-red-200 line-through" />
                          <Pieces segments={after} hitClass="bg-emerald-900/60 text-emerald-200" />
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {skipped.length > 0 && (
            <details className="text-xs text-gray-500">
              <summary className="cursor-pointer select-none">{skipped.length} left out</summary>
              <ul className="mt-1 space-y-0.5">
                {skipped.map((skip) => (
                  <li key={`${skip.page_id}:${skip.block_id ?? ""}:${skip.field ?? ""}`}>
                    Page {skip.page_number}{skip.block_id !== null ? `, #${skip.block_id}` : ""}: {skip.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </Modal>
  );
}

/** A text with its matches marked; line breaks kept, since lettering is often broken by hand. */
function Pieces({ segments, hitClass }: { segments: Segment[]; hitClass: string }) {
  return (
    <span className="block whitespace-pre-wrap break-words text-gray-200">
      {segments.map((segment, i) => (segment.hit ? <mark key={i} className={`rounded-sm ${hitClass}`}>{segment.text}</mark> : <span key={i}>{segment.text}</span>))}
    </span>
  );
}
