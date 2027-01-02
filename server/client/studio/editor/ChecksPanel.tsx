/**
 * Checks before publishing in the page editor: this page's list, and the list across the pages read with it (its
 * chapter, else its workspace). Clicking one selects its block; each can be dismissed, and comes back by itself once its
 * block changes. The server works them out (services/page-checks.ts); this only shows them.
 */
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Eye, EyeOff, ListChecks, Loader2 } from "lucide-react";
import { dismissCheck, getChapterChecks, getWorkspaceChecks, restoreCheck, type CheckIssue, type PageChecks } from "../../api";
import type { ConfirmOptions } from "../../components/ConfirmDialog";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import type { CheckGroup, CheckKind } from "../../../src/shared/page-checks";

/** A check's name in a list. */
export const CHECK_LABELS: Record<CheckKind, string> = {
  reader_loop: "reader looped",
  untranslated: "no translation",
  japanese: "Japanese left",
  doubled_word: "doubled word",
  interrobang: "!? for ?!",
  inconsistent: "two translations",
  glossary: "glossary not followed",
  overflow: "overflow",
  smallest_size: "smallest size",
  missing_glyph: "missing character",
  odd_size: "odd size",
  overlap: "overlap",
  stage: "stage",
  ink_left: "ink left",
  empty_bubble: "empty bubble",
};

const GROUP_COLOURS: Record<CheckGroup, string> = {
  text: "bg-sky-900/50 text-sky-300",
  lettering: "bg-violet-900/50 text-violet-300",
  page: "bg-amber-900/50 text-amber-300",
};

/**
 * What to ask before publishing with checks open; publishing goes on either way once the person says so. `what` names
 * what is being published ("this page", "4 pages").
 */
export function publishWarning(open: number, what: string): ConfirmOptions {
  return {
    title: `Publish with ${open} check${open === 1 ? "" : "s"} open?`,
    message: `Readers get ${what} as it is. Look through the checks in the Studio first, or dismiss the ones that are fine as they are.`,
    confirmLabel: "Publish anyway",
  };
}

/** One check as a row: its block, its name and what it found. */
function IssueRow({ issue, selected, onOpen, action }: {
  issue: CheckIssue;
  selected?: boolean;
  onOpen: () => void;
  action?: ReactNode;
}) {
  return (
    <li className={`group flex items-start gap-1.5 rounded-md px-1.5 py-1 text-xs ${selected ? "bg-gray-800" : "hover:bg-gray-900"}`}>
      <button onClick={onOpen} className="flex min-w-0 flex-1 items-start gap-1.5 text-left" title={issue.message}>
        <span className="w-7 shrink-0 font-semibold text-sky-400 tabular-nums">{issue.block_id !== null ? `#${issue.block_id}` : "page"}</span>
        <span className={`shrink-0 rounded-full px-1.5 text-[10px] ${GROUP_COLOURS[issue.group]}`}>{CHECK_LABELS[issue.check]}</span>
        <span className={`min-w-0 ${issue.dismissed ? "text-gray-600 line-through" : "text-gray-400"}`}>{issue.message}</span>
      </button>
      {action}
    </li>
  );
}

/** Dismissing a check, and showing one again, with the checks as the server has them after either. */
function useCheckActions(pageId: string, onChanged: (checks: PageChecks) => void) {
  const qc = useQueryClient();
  const changed = (next: PageChecks) => {
    onChanged(next);
    // The list across pages counts this page's too
    void qc.invalidateQueries({ queryKey: ["studio-group-checks"] });
  };
  const dismissM = useMutation({
    mutationFn: (issue: CheckIssue) => dismissCheck(pageId, issue),
    onSuccess: changed,
    // Refused when the stage it was about has moved on: show the checks as they are now
    onError: () => void qc.invalidateQueries({ queryKey: ["studio-checks", pageId] }),
  });
  const restoreM = useMutation({ mutationFn: (issue: CheckIssue) => restoreCheck(pageId, issue), onSuccess: changed });
  return { dismissM, restoreM };
}

/**
 * One block's checks, for the block window: what is open, with dismiss, and what was dismissed, with show again. The
 * page's list (ChecksPanel) holds the same checks; both are read from the one page query.
 */
export function BlockChecks({ pageId, blockId, checks, loading, onChanged }: {
  pageId: string;
  blockId: number;
  checks: PageChecks | undefined;
  loading: boolean;
  onChanged: (checks: PageChecks) => void;
}) {
  const { dismissM, restoreM } = useCheckActions(pageId, onChanged);
  const mine = (checks?.issues ?? []).filter((issue) => issue.block_id === blockId);
  const busy = dismissM.isPending || restoreM.isPending;
  const failure = dismissM.error ?? restoreM.error;
  const row = (issue: CheckIssue) => (
    <li key={issue.key} className="flex items-start gap-1.5 rounded-md px-1.5 py-1 text-xs hover:bg-gray-900">
      <span className={`shrink-0 rounded-full px-1.5 text-[10px] ${GROUP_COLOURS[issue.group]}`}>{CHECK_LABELS[issue.check]}</span>
      <span className={`min-w-0 flex-1 ${issue.dismissed ? "text-gray-600 line-through" : "text-gray-300"}`}>{issue.message}</span>
      <button
        type="button"
        onClick={() => (issue.dismissed ? restoreM : dismissM).mutate(issue)}
        disabled={busy}
        title={issue.dismissed ? "Show this check again" : "Fine as it is: hide this until the block changes"}
        aria-label={`${issue.dismissed ? "Show again" : "Dismiss"}: ${issue.message}`}
        className="flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-gray-400 hover:bg-gray-800 hover:text-gray-50 disabled:opacity-40"
      >
        {issue.dismissed ? <Eye size={12} /> : <EyeOff size={12} />}
        {issue.dismissed ? "Show" : "Dismiss"}
      </button>
    </li>
  );
  return (
    <div className="space-y-1.5">
      {loading && <Loader2 size={12} className="animate-spin text-gray-500" aria-label="Checking" />}
      {failure && <p className="text-xs text-red-400">{failure.message}</p>}
      {checks?.pending && <p className="text-xs text-gray-500">Checked after the run.</p>}
      {checks && !checks.pending && mine.length === 0 && <p className="text-xs text-gray-500">Nothing to look at on this block.</p>}
      <ul className="space-y-0.5">
        {mine.filter((issue) => !issue.dismissed).map(row)}
        {mine.filter((issue) => issue.dismissed).map(row)}
      </ul>
    </div>
  );
}

/** This page's checks. */
export function ChecksPanel({ pageId, checks, loading, error, selectedBlock, onSelectBlock, onChanged }: {
  pageId: string;
  checks: PageChecks | undefined;
  loading: boolean;
  error: Error | null;
  selectedBlock: number | null;
  onSelectBlock: (blockId: number) => void;
  /** The checks as the server has them after a dismissal or a restore. */
  onChanged: (checks: PageChecks) => void;
}) {
  const [showDismissed, setShowDismissed] = useState(false);
  const { dismissM, restoreM } = useCheckActions(pageId, onChanged);
  const issues = checks?.issues ?? [];
  const open = issues.filter((issue) => !issue.dismissed);
  const dismissed = issues.filter((issue) => issue.dismissed);
  const busy = dismissM.isPending || restoreM.isPending;
  // Every save asks for the checks again; a spinner only for an answer that takes a while
  const loadingShown = useDelayedFlag(loading);
  const failure = error ?? dismissM.error ?? restoreM.error;

  return (
    <div className="space-y-1.5" aria-label="Checks before publishing">
      <div className="flex items-center gap-2 text-xs text-gray-400">
        <ListChecks size={13} /> Checks before publishing
        {loadingShown && <Loader2 size={12} className="animate-spin text-gray-500" />}
        <span className={`ml-auto ${open.length > 0 ? "text-amber-300" : "text-gray-500"}`}>
          {checks?.pending ? "after the run" : `${open.length} open`}
        </span>
      </div>
      {failure && <p className="text-xs text-red-400">{failure.message}</p>}
      {checks && !checks.pending && open.length === 0 && <p className="text-xs text-gray-600">Nothing to look at.</p>}
      <ul className="space-y-0.5">
        {open.map((issue) => (
          <IssueRow
            key={`${issue.block_id}:${issue.key}`}
            issue={issue}
            selected={issue.block_id !== null && issue.block_id === selectedBlock}
            onOpen={() => issue.block_id !== null && onSelectBlock(issue.block_id)}
            action={(
              <button
                onClick={() => dismissM.mutate(issue)}
                disabled={busy}
                title="Fine as it is: hide this until the block changes"
                aria-label={`Dismiss: ${issue.message}`}
                className="shrink-0 rounded p-0.5 text-gray-500 hover:text-gray-50 disabled:opacity-40"
              >
                <EyeOff size={12} />
              </button>
            )}
          />
        ))}
      </ul>
      {dismissed.length > 0 && (
        <div>
          <button onClick={() => setShowDismissed((shown) => !shown)} className="flex items-center gap-1 text-[11px] text-gray-500 hover:text-gray-300">
            {showDismissed ? <ChevronDown size={11} /> : <ChevronRight size={11} />} {dismissed.length} dismissed
          </button>
          {showDismissed && (
            <ul className="space-y-0.5">
              {dismissed.map((issue) => (
                <IssueRow
                  key={`${issue.block_id}:${issue.key}`}
                  issue={issue}
                  onOpen={() => issue.block_id !== null && onSelectBlock(issue.block_id)}
                  action={(
                    <button
                      onClick={() => restoreM.mutate(issue)}
                      disabled={busy}
                      title="Show this check again"
                      aria-label={`Show again: ${issue.message}`}
                      className="shrink-0 rounded p-0.5 text-gray-500 hover:text-gray-50 disabled:opacity-40"
                    >
                      <Eye size={12} />
                    </button>
                  )}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** The pages a page is read with: its chapter's, else its workspace's. */
export type CheckScope = { kind: "workspace" | "chapter"; id: number };

/**
 * The open checks of every page read with this one, asked for only while it is unfolded: lettering a whole chapter
 * takes the server a second or so.
 */
export function GroupChecks({ scope, currentPageId, onOpen }: {
  scope: CheckScope;
  currentPageId: string;
  /** Go to a page (this one or another), selecting the block when there is one. */
  onOpen: (pageId: string, blockId: number | null) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const listQ = useQuery({
    queryKey: ["studio-group-checks", scope.kind, scope.id],
    queryFn: () => (scope.kind === "workspace" ? getWorkspaceChecks(scope.id) : getChapterChecks(scope.id)),
    enabled: expanded,
  });
  const pages = (listQ.data?.pages ?? []).filter((page) => page.open > 0);
  const fetchingShown = useDelayedFlag(listQ.isFetching);

  return (
    <div className="space-y-1.5">
      <button onClick={() => setExpanded((shown) => !shown)} className="flex w-full items-center gap-2 text-xs text-gray-400 hover:text-gray-200">
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        Checks across the {scope.kind}
        {fetchingShown && <Loader2 size={12} className="animate-spin text-gray-500" />}
        {listQ.data && (
          <span className={`ml-auto ${listQ.data.open > 0 ? "text-amber-300" : "text-gray-500"}`}>
            {listQ.data.open} open on {pages.length} page{pages.length === 1 ? "" : "s"}
          </span>
        )}
      </button>
      {expanded && listQ.error && <p className="text-xs text-red-400">{listQ.error.message}</p>}
      {expanded && listQ.data && pages.length === 0 && <p className="text-xs text-gray-600">Nothing to look at on any page.</p>}
      {expanded && pages.map((page) => (
        <div key={page.page_id} className="space-y-0.5">
          <button
            onClick={() => onOpen(page.page_id, null)}
            className={`text-[11px] font-medium hover:text-gray-50 ${page.page_id === currentPageId ? "text-indigo-300" : "text-gray-400"}`}
          >
            Page {page.index}{page.name ? ` · ${page.name}` : ""} · {page.open}
          </button>
          <ul className="space-y-0.5">
            {page.issues.filter((issue) => !issue.dismissed).map((issue) => (
              <IssueRow key={`${issue.block_id}:${issue.key}`} issue={issue} onOpen={() => onOpen(page.page_id, issue.block_id)} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
