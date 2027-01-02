import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, BookMarked, BookOpen, Check, CheckSquare, FolderInput, Library, Loader2, Lock, LockOpen, Pencil, Play, Plus, ScrollText, Square, Trash2 } from "lucide-react";
import {
  deleteWorkspace,
  getWorkspace,
  getWorkspaceChecks,
  getWorkspaceRun,
  publishWorkspace,
  renameWorkspace,
  startWorkspaceRun,
  stopWorkspaceRun,
  translateWorkspaceAgain,
} from "../api";
import { AddPagesDialog, type Placer } from "../components/AddPagesDialog";
import { ChapterPicker } from "../components/ChapterPicker";
import { FinalizeDialog } from "../components/FinalizeDialog";
import { SelectionBar } from "../components/SelectionBar";
import { usePageSelection } from "../stores/selection";
import { LoadFailure } from "../components/LoadFailure";
import { Modal } from "../components/Modal";
import { forgetWorkspace } from "../lib/optimistic";
import { StudioPageCard } from "../components/StudioPageCard";
import { useToast } from "../components/Toast";
import { useConfirm } from "../components/ConfirmDialog";
import { publishWarning } from "../studio/editor/ChecksPanel";
import { Toggle } from "../components/Toggle";
import { SeriesNotesPanel } from "../components/SeriesNotesPanel";
import { SeriesSelect } from "../components/SeriesSelect";
import { useLockToggle } from "../hooks/useLockToggle";

/** A run is going, so progress is worth asking for often; otherwise the counts are enough. */
const RUN_POLL_MS = 1500;

/** One workspace: its pages in import order, what a run is doing, and the ways to add to or close it. */
/** The most pages one Re-run can take (the run route's limit). */
const MAX_RERUN_PAGES = 5000;

export function StudioWorkspacePage() {
  const { id: rawId } = useParams();
  const id = Number(rawId);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [filing, setFiling] = useState(false);
  const [adding, setAdding] = useState(false);
  /** The series' notes, characters and glossary, open beside the pages. */
  const [notesOpen, setNotesOpen] = useState(false);
  /** The series being chosen for the workspace, while the dialog is open (undefined: shut). */
  const [choosingSeries, setChoosingSeries] = useState<number | null | undefined>(undefined);
  const [makingSeries, setMakingSeries] = useState(false);
  const selection = usePageSelection(`workspace:${id}`);
  const [finalizingIds, setFinalizingIds] = useState<string[] | null>(null);
  // Where the last pick's first send started, so sending the same pick again fills the same positions
  // One per workspace, as nextIndex is: another workspace's import can't move where this one's pick is sent again
  const pickStart = useRef(new Map<number, number>());
  // Where the next batch goes (files or addresses), from the last import's own answer: the cached workspace may not
  // have refetched yet, and a batch started at a filled position is skipped as a retry
  // One per workspace: this page stays mounted when the route moves to another, and a batch still going in the one
  // left behind must not move the new one's cursor
  const nextIndex = useRef(new Map<number, number>());
  /** The first free position: the last import's answer, or the workspace's if pages arrived some other way since. */
  const startIndex = () =>
    Math.max(nextIndex.current.get(id) ?? 0, workspaceQ.data?.workspace.next_index ?? 0);
  const noteNextIndex = (index: number) => {
    nextIndex.current.set(id, Math.max(startIndex(), index));
  };
  // Uploads and address imports take turns: each picks its start only after the one before has answered, so two
  // batches can never claim the same positions (the later one would be skipped as a retry)
  // One queue per workspace: moving to another workspace doesn't wait behind this one's imports
  const importQueues = useRef(new Map<number, Promise<unknown>>());
  const inTurn = <T,>(task: () => Promise<T>): Promise<T> => {
    const run = (importQueues.current.get(id) ?? Promise.resolve()).then(task, task);
    importQueues.current.set(id, run.catch(() => undefined));
    return run;
  };
  /**
   * Where the add dialog's pages go: after the pages here, in their turn. The same pick sent again goes back to where
   * it went the first time, so what landed then is skipped rather than added twice.
   */
  const place: Placer = (resend, send) =>
    inTurn(async () => {
      // Only this workspace's first send: the dialog can outlive a route change (browser back with it open)
      const first = pickStart.current.get(id) ?? null;
      const start = resend && first !== null ? first : startIndex();
      pickStart.current.set(id, start);
      const answer = await send(id, start, noteNextIndex);
      noteNextIndex(answer.next);
      return answer;
    });
  // The close dialog, holding whether the loose pages stay; null while it's shut
  const [closing, setClosing] = useState<{ keepPages: boolean } | null>(null);
  const confirm = useConfirm();
  const lock = useLockToggle();
  // The add dialog belongs to one workspace: moving to another (the page stays mounted) closes it, so a pick half sent
  // here can't be sent again into there
  useEffect(() => {
    setAdding(false);
    // …and so do the series dialog and the notes panel: a choice made for one workspace mustn't be saved to another
    setChoosingSeries(undefined);
    setNotesOpen(false);
    openNotesAfter.current = false;
  }, [id]);
  /** Asking how many checks are open, before a publish. */
  const [askingChecks, setAskingChecks] = useState(false);

  const workspaceQ = useQuery({ queryKey: ["workspace", id], queryFn: () => getWorkspace(id), enabled: Number.isInteger(id) });
  const runQ = useQuery({
    queryKey: ["workspace-run", id],
    queryFn: () => getWorkspaceRun(id),
    enabled: Number.isInteger(id),
    refetchInterval: (query) => ("running" in (query.state.data ?? {}) && (query.state.data as { running: boolean }).running ? RUN_POLL_MS : false),
  });

  // What a run would take is asked again whenever the pages are read again (a page unlocked, added or edited), so Run
  // all isn't left disabled, or counting, by what was true before. A run going reports its own count
  const pagesRead = workspaceQ.dataUpdatedAt;
  useEffect(() => {
    if (pagesRead === 0 || (runQ.data && "running" in runQ.data && runQ.data.running)) return;
    void qc.invalidateQueries({ queryKey: ["workspace-run", id] });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the pages were read again, not on every poll of the run
  }, [pagesRead, id, qc]);

  // Polling stops the moment a run reports itself finished, so the page data it changed is reloaded once, here
  const seenFinish = useRef<string | null>(null);
  const finishedAt = runQ.data && "finishedAt" in runQ.data ? runQ.data.finishedAt : null;
  useEffect(() => {
    if (finishedAt === null || seenFinish.current === finishedAt) return;
    seenFinish.current = finishedAt;
    void qc.invalidateQueries({ queryKey: ["workspace", id] });
    void qc.invalidateQueries({ queryKey: ["workspaces"] });
  }, [finishedAt, id, qc]);

  // While a run goes, pages are queued one at a time as their turn comes, so the grid is reloaded each time the run
  // moves on (a page starts, one finishes or fails), showing each page's state and thumbnail as it changes rather
  // than only once the whole run is over
  const progress = runQ.data && "running" in runQ.data && runQ.data.running
    ? `${id}:${runQ.data.currentPageId ?? ""}:${runQ.data.done}:${runQ.data.failed}`
    : null;
  const seenProgress = useRef<string | null>(null);
  useEffect(() => {
    if (progress === null || seenProgress.current === progress) return;
    seenProgress.current = progress;
    void qc.invalidateQueries({ queryKey: ["workspace", id] });
  }, [progress, id, qc]);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["workspace", id] });
    void qc.invalidateQueries({ queryKey: ["workspaces"] });
    void qc.invalidateQueries({ queryKey: ["workspace-run", id] });
  };

  /** The workspace shown now, for answers that arrive after the route has moved on. */
  const shownWorkspace = useRef(id);
  shownWorkspace.current = id;
  /** The picks as they are now (each change makes a new set), for the same reason. */
  const selectedNow = useRef(selection.selected);
  selectedNow.current = selection.selected;
  const runM = useMutation({
    mutationFn: () => startWorkspaceRun(id),
    onSuccess: refresh,
    onError: (error) => toast.error(error.message),
  });
  /**
   * Stops the run: the page it is on ends "Stopped" and none after it starts. Nothing is asked first: what the run
   * finished is kept, and Run all carries on from there. The workspace goes in with the call, as for publishing.
   */
  const stopRunM = useMutation({
    mutationFn: (workspaceId: number) => stopWorkspaceRun(workspaceId),
    onSuccess: (_, workspaceId) => void qc.invalidateQueries({ queryKey: ["workspace-run", workspaceId] }),
    onError: (error) => toast.error(error.message),
  });
  /** The picked pages started over from their originals; the workspace goes in with the call, as for publishing. */
  const rerunM = useMutation({
    mutationFn: ({ workspaceId, pageIds }: { workspaceId: number; pageIds: string[]; picks: ReadonlySet<string> }) =>
      startWorkspaceRun(workspaceId, { force: true, page_ids: pageIds }),
    onSuccess: (state, { workspaceId, picks }) => {
      void qc.invalidateQueries({ queryKey: ["workspace", workspaceId] });
      void qc.invalidateQueries({ queryKey: ["workspaces"] });
      void qc.invalidateQueries({ queryKey: ["workspace-run", workspaceId] });
      // Nothing started (the pages were locked or finalized meanwhile, or couldn't be read): said, and the picks kept
      if (state.error) return void toast.error(`Re-run didn't start: ${state.error}`);
      if (state.total === 0) return void toast.info("No page was run again: the picked pages are locked or finalized now");
      // Only the picks it was asked for are this answer's to clear: not another workspace's (the page stays mounted
      // when the route moves on), nor picks made since it was asked
      if (workspaceId === shownWorkspace.current && selectedNow.current === picks) selection.stop();
    },
    onError: (error) => toast.error(error.message),
  });
  // The workspace goes in with the call: the page stays mounted when the route moves to another workspace, and a
  // publish asked for (and confirmed) on one must not land on the next
  const publishM = useMutation({
    mutationFn: ({ workspaceId, pageIds }: { workspaceId: number; pageIds: string[] }) => publishWorkspace(workspaceId, pageIds),
    onSuccess: (result, { workspaceId }) => {
      void qc.invalidateQueries({ queryKey: ["workspace", workspaceId] });
      void qc.invalidateQueries({ queryKey: ["workspaces"] });
      void qc.invalidateQueries({ queryKey: ["workspace-run", workspaceId] });
      void qc.invalidateQueries({ queryKey: ["studio-pages"] });
      toast.info(`Published ${result.published} page${result.published === 1 ? "" : "s"}`);
      for (const entry of result.skipped) toast.error(entry.reason);
    },
    onError: (error) => toast.error(error.message),
  });
  const seriesM = useMutation({
    mutationFn: (seriesId: number | null) => renameWorkspace(id, { series_id: seriesId }),
    onSuccess: (detail) => {
      setChoosingSeries(undefined);
      refresh();
      // Chosen to work on its notes: they open at once
      if (detail.workspace.series_id !== null && openNotesAfter.current) setNotesOpen(true);
      openNotesAfter.current = false;
    },
    onError: (error) => toast.error(error.message),
  });
  /** Whether choosing a series was the way to its notes, so they open once it is chosen. */
  const openNotesAfter = useRef(false);
  /** The machine's translations asked again, then the run that does them. */
  const againM = useMutation({
    // The workspace goes in with the call: the page stays mounted when the route moves on, and the run that follows
    // must be the one asked for, not whichever workspace is open when the answer comes
    mutationFn: async (target: number) => {
      const asked = await translateWorkspaceAgain(target);
      if (asked.blocks > 0) await startWorkspaceRun(target);
      return asked;
    },
    onSuccess: (asked, target) => {
      void qc.invalidateQueries({ queryKey: ["workspace", target] });
      void qc.invalidateQueries({ queryKey: ["workspaces"] });
      void qc.invalidateQueries({ queryKey: ["workspace-run", target] });
      toast.info(asked.blocks === 0
        ? "Nothing to translate again: every line is a person's, or the pages are locked"
        : `Translating ${asked.blocks} line${asked.blocks === 1 ? "" : "s"} on ${asked.pages} page${asked.pages === 1 ? "" : "s"} again`);
    },
    onError: (error) => toast.error(error.message),
  });
  const renameM = useMutation({
    mutationFn: (name: string) => renameWorkspace(id, { name }),
    onSuccess: () => {
      setRenaming(null);
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });

  if (!Number.isInteger(id)) return <LoadFailure message="That isn't a workspace address." onRetry={() => navigate("/studio")} />;
  if (workspaceQ.isLoading) {
    return (
      <div className="flex min-h-full items-center justify-center">
        <Loader2 className="animate-spin text-gray-600" />
      </div>
    );
  }
  if (workspaceQ.isError) return <LoadFailure message={workspaceQ.error.message} onRetry={() => void workspaceQ.refetch()} />;

  const detail = workspaceQ.data;
  if (!detail) return <LoadFailure message="This workspace is gone." onRetry={() => navigate("/studio")} />;
  const { workspace, pages } = detail;
  // Only picks still in the workspace count: a page deleted meanwhile mustn't be sent to finalize
  const picked = pages.filter((page) => selection.selected.has(page.id)).map((page) => page.id);
  const run = runQ.data && "running" in runQ.data ? runQ.data : null;
  const pending = runQ.data && "pending" in runQ.data ? runQ.data.pending : null;
  // A draft's badge is measured against the chapter page it replaces, so this counts what readers can't see yet
  const pickedToPublish = pages.filter((page) => selection.selected.has(page.id) && page.has_edits).map((page) => page.id);
  /**
   * Of the picked pages, those a re-run would start over: not locked, not finalized (a batch never takes a finalized
   * page; one with its original is redone from its own editor, with Redo job).
   */
  const pickedToRerun = pages.filter((page) => selection.selected.has(page.id) && !page.locked && !page.finalized);
  /**
   * Publishes the picked pages that have something new for readers, first saying how many checks are open on them.
   * Never refused for them: the person decides, and a failure to ask is no reason to hold the publish back either.
   */
  const publishPicked = async () => {
    // This render's workspace and pages: what the checks are read for is what gets published
    const target = id;
    const going = new Set(pickedToPublish);
    setAskingChecks(true);
    const listed = await getWorkspaceChecks(target).catch(() => null);
    setAskingChecks(false);
    const open = listed?.pages.filter((page) => going.has(page.page_id)).reduce((sum, page) => sum + page.open, 0) ?? 0;
    if (open > 0 && !(await confirm(publishWarning(open, `${going.size} page${going.size === 1 ? "" : "s"}`)))) return;
    // Exactly the pages counted: one edited since this was shown isn't published without its checks being told
    publishM.mutate({ workspaceId: target, pageIds: [...going] });
  };
  /** Starts the picked pages over, once it is confirmed what that replaces. */
  const rerunPicked = async () => {
    const target = id;
    const going = pickedToRerun.map((page) => page.id);
    const skipped = picked.length - going.length;
    const ok = await confirm({
      title: going.length === 1 ? "Run this page again?" : `Run ${going.length} pages again?`,
      message: `Every stage runs again from the original image. Regions you drew, text you edited and lettering styles are replaced by what the run finds. What readers see doesn't change until you publish.${
        skipped > 0 ? ` ${skipped} picked page${skipped === 1 ? " is" : "s are"} locked or finalized, and left as ${skipped === 1 ? "it is" : "they are"} (a finalized page that kept its original is redone from its own editor, with Redo job).` : ""
      }`,
      confirmLabel: "Run again",
      danger: true,
    });
    if (ok) rerunM.mutate({ workspaceId: target, pageIds: going, picks: selection.selected });
  };
  /** Nothing left to run: every page is processed (the button is disabled, and its tooltip says how to start pages over). */
  const allProcessed = pending === 0 && pages.length > 0;

  /**
   * Closes the workspace and goes back to the Studio at once, with the workspace already off the list: deleting its
   * pages can take a while, and there's nothing to wait for. A refusal (a page still running) puts it back.
   */
  const close = async (keepPages: boolean) => {
    const name = workspace.name;
    await qc.cancelQueries({ queryKey: ["workspaces"] });
    const restore = forgetWorkspace(qc, id);
    navigate("/studio");
    try {
      await deleteWorkspace(id, keepPages);
      qc.removeQueries({ queryKey: ["workspace", id] });
    } catch (error) {
      restore();
      toast.error(`“${name}” wasn't closed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      void qc.invalidateQueries({ queryKey: ["workspaces"] });
      void qc.invalidateQueries({ queryKey: ["studio-pages"] });
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-800 px-4 py-3">
        <Link to="/studio" className="flex items-center gap-1.5 text-sm text-gray-400 hover:text-gray-50">
          <ArrowLeft size={16} /> Studio
        </Link>

        {renaming === null ? (
          <h1 className="flex min-w-0 max-w-[min(36rem,60vw)] items-center gap-2 text-base font-semibold" title={workspace.name}>
            <span className="truncate">{workspace.name}</span>
            <button onClick={() => setRenaming(workspace.name)} aria-label="Rename workspace" className="text-gray-500 hover:text-gray-50">
              <Pencil size={14} />
            </button>
          </h1>
        ) : (
          <form
            className="flex min-w-0 flex-1 items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (renaming.trim()) renameM.mutate(renaming.trim());
            }}
          >
            <input
              value={renaming}
              onChange={(e) => setRenaming(e.target.value)}
              maxLength={200}
              autoFocus
              aria-label="Workspace name"
              className="w-full max-w-[40rem] rounded-lg border border-gray-700 bg-gray-900 px-2 py-1 text-sm focus:border-indigo-500 focus:outline-none"
            />
            <button type="submit" disabled={!renaming.trim()} aria-label="Save name" className="text-gray-300 hover:text-gray-50 disabled:opacity-40">
              <Check size={16} />
            </button>
          </form>
        )}

        <span className="text-xs text-gray-500">
          {workspace.pages} page{workspace.pages === 1 ? "" : "s"}
          {workspace.done > 0 && ` · ${workspace.done} done`}
          {workspace.stale > 0 && ` · ${workspace.stale} stale`}
          {workspace.error > 0 && ` · ${workspace.error} failed`}
        </span>
        <button
          type="button"
          onClick={() => setChoosingSeries(workspace.series_id)}
          disabled={workspace.chapter_id !== null}
          title={workspace.chapter_id !== null
            ? "This workspace works on a chapter of this series"
            : "The series these pages are translated for: its notes, characters and glossary"}
          className="flex max-w-[16rem] items-center gap-1.5 rounded-full border border-gray-700 px-2.5 py-0.5 text-xs text-gray-300 hover:bg-gray-800 disabled:cursor-default disabled:hover:bg-transparent"
        >
          <Library size={12} className="shrink-0" />
          <span className="truncate">{workspace.series_title ?? "No series"}</span>
        </button>
        <button
          type="button"
          onClick={() => {
            if (workspace.series_id !== null) setNotesOpen(true);
            else {
              // Notes belong to a series: the series first, then its notes
              openNotesAfter.current = true;
              setChoosingSeries(null);
            }
          }}
          title="The series' notes, characters and glossary, to edit beside these pages"
          className="flex items-center gap-1.5 rounded-full border border-gray-700 px-2.5 py-0.5 text-xs text-gray-300 hover:bg-gray-800"
        >
          <BookMarked size={12} /> Glossary & characters
        </button>
        {workspace.source_url && (
          <a href={workspace.source_url} target="_blank" rel="noreferrer" className="truncate text-xs text-gray-500 hover:text-gray-300" title={workspace.source_url}>
            {workspace.source_provider ?? "source"}
          </a>
        )}

        <div className="ml-auto flex items-center gap-2">
          <Link
            to={`/studio/w/${workspace.id}/script`}
            aria-disabled={pages.length === 0}
            title="Every line of these pages in reading order, to read through and confirm"
            className={`flex items-center gap-2 rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-300 transition-colors hover:bg-gray-800 ${pages.length === 0 ? "pointer-events-none opacity-40" : ""}`}
          >
            <ScrollText size={14} /> Script
          </Link>
          <button
            onClick={() => (selection.selecting ? selection.stop() : selection.start())}
            aria-pressed={selection.selecting}
            disabled={pages.length === 0}
            title="Pick pages to publish, run again or finalize together"
            className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition-colors disabled:opacity-40 ${
              selection.selecting ? "border-indigo-500 text-indigo-300" : "border-gray-700 text-gray-300 hover:bg-gray-800"
            }`}
          >
            <CheckSquare size={14} /> Select
          </button>
          <button
            onClick={() => setAdding(true)}
            title="Images, an archive, a folder or image addresses, added after the pages here"
            // The Studio's own way to add, drawn as its "+ New" is
            className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-indigo-500"
          >
            <Plus size={14} /> Add pages
          </button>
          {workspace.chapter_id === null ? (
            <button
              onClick={() => setFiling(true)}
              disabled={pages.length === 0}
              title="Move these pages into a chapter, publishing the translated ones"
              className="flex items-center gap-2 rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-300 transition-colors hover:bg-gray-800 disabled:opacity-40"
            >
              <FolderInput size={14} /> File into chapter
            </button>
          ) : (
            <Link
              to={`/manage/chapters/${workspace.chapter_id}`}
              title="The chapter this workspace is filed into, in Manage"
              className="flex items-center gap-2 rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-300 transition-colors hover:bg-gray-800"
            >
              <BookOpen size={14} /> Filed chapter
            </Link>
          )}
          {/* The tooltip is on a wrapper: some browsers show none for a disabled button */}
          <span
            title={run?.running
              ? "A run is going"
              : allProcessed
                ? "All pages have been processed. To start some over from their originals, pick them with Select and use Re-run"
                : "Translate the pages that need it, keeping edits made to them. To start finished pages over, pick them with Select and use Re-run"}
          >
            <button
              onClick={() => runM.mutate()}
              disabled={runM.isPending || run?.running === true || pages.length === 0 || allProcessed}
              className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:opacity-40"
            >
              <Play size={14} /> Run all{pending ? ` (${pending})` : ""}
            </button>
          </span>
          <button
            onClick={() => setClosing({ keepPages: false })}
            aria-label="Close workspace"
            title="Close this workspace"
            className="rounded-lg p-1.5 text-gray-400 transition-colors hover:bg-gray-800 hover:text-red-400"
          >
            <Trash2 size={16} />
          </button>
        </div>
      </div>

      {run?.running && (
        <div className="flex items-center gap-3 border-b border-gray-800 bg-gray-900/60 px-4 py-2 text-xs text-gray-300">
          <Loader2 size={14} className="animate-spin text-indigo-400" />
          {run.stopped ? "Stopping…" : `Translating page ${run.done + run.failed + 1} of ${run.total}`}
          {run.failed > 0 && <span className="text-amber-400">· {run.failed} failed</span>}
          {run.error && !run.stopped && <span className="truncate text-gray-500" title={run.error}>· {run.error}</span>}
          <button
            type="button"
            onClick={() => stopRunM.mutate(id)}
            // Once asked, the run says so itself (`stopped`) until it has ended
            disabled={run.stopped || stopRunM.isPending}
            title="Stop the run: the page it is on stops, and no page after it starts. What it finished is kept"
            className="ml-auto flex shrink-0 items-center gap-1 rounded-md border border-gray-700 px-2 py-0.5 text-gray-300 hover:border-red-500/60 hover:text-red-300 disabled:opacity-50"
          >
            <Square size={10} className="fill-current" />
            Stop all
          </button>
        </div>
      )}
      {run && !run.running && run.finishedAt && (run.done > 0 || run.failed > 0 || run.stopped) && (
        <div className="border-b border-gray-800 bg-gray-900/60 px-4 py-2 text-xs text-gray-400">
          Last run: {run.done} translated{run.failed > 0 && `, ${run.failed} failed`}{run.stopped && ", then stopped"}
          {run.error && !run.stopped && <span className="text-gray-500"> · {run.error}</span>}
        </div>
      )}

      {selection.selecting && (
        <SelectionBar
          count={picked.length}
          total={pages.length}
          onSelectAll={() => selection.selectAll(pages.map((page) => page.id))}
          onFinalize={() => setFinalizingIds(picked)}
          onCancel={selection.stop}
          publish={{
            onSelect: () => void publishPicked(),
            count: pickedToPublish.length,
            pending: publishM.isPending || askingChecks,
            unavailable: workspace.chapter_id === null
              ? "File this workspace into a chapter first; readers only see pages that belong to one"
              : picked.length > 0 && pickedToPublish.length === 0 ? "None of the picked pages has anything new to publish" : null,
          }}
          rerun={{
            onSelect: () => void rerunPicked(),
            pending: rerunM.isPending,
            unavailable: run?.running ? "A run is going"
              : picked.length > 0 && pickedToRerun.length === 0 ? "The picked pages are locked or finalized (a finalized page that kept its original is redone from its own editor, with Redo job)"
              : pickedToRerun.length > MAX_RERUN_PAGES ? `At most ${MAX_RERUN_PAGES} pages at a time` : null,
          }}
        />
      )}

      <div className="flex-1 overflow-y-auto hud-clear p-4">
        {pages.length === 0 ? (
          <p className="text-sm text-gray-500">No pages yet. Add some with “Add pages”, or import a chapter from the extension.</p>
        ) : (
          <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(240px,1fr))]">
            {pages.map((page, index) => (
              <StudioPageCard
                key={page.id}
                page={page}
                caption={`page ${index + 1} of ${pages.length}`}
                selecting={selection.selecting}
                selected={selection.selected.has(page.id)}
                onToggleSelect={() => selection.toggle(page.id)}
                actions={
                  <button
                    type="button"
                    onClick={() => lock.toggle(page)}
                    disabled={lock.pendingId === page.id || page.status === "queued" || page.status === "running" || (page.finalized && !page.locked)}
                    aria-pressed={page.locked}
                    aria-label={page.locked ? "Unlock this page" : "Lock this page"}
                    title={page.locked ? "Unlock: runs and edits may change it again (it stays as it is until they do)" : "Lock: nothing changes it, no run and no edit, until it is unlocked (a credit page, a cover)"}
                    className={`rounded-md p-1.5 disabled:opacity-40 ${page.locked ? "bg-indigo-600 text-white hover:bg-indigo-500" : "bg-gray-900/90 text-gray-400 hover:bg-gray-800 hover:text-gray-50"}`}
                  >
                    {lock.pendingId === page.id ? <Loader2 size={14} className="animate-spin" /> : page.locked ? <Lock size={14} /> : <LockOpen size={14} />}
                  </button>
                }
              />
            ))}
          </div>
        )}
      </div>

      {filing && (
        <ChapterPicker
          workspaceId={id}
          pageLabel={workspace.name}
          suggestedTags={workspace.tags}
          adult={workspace.adult}
          initialSeriesId={workspace.series_id}
          onClose={() => setFiling(false)}
          onFiled={(_chapterId, skipped) => {
            setFiling(false);
            refresh();
            void qc.invalidateQueries({ queryKey: ["studio-pages"] });
            toast.info("Filed into the chapter");
            // Pages that moved but couldn't be published, or were left behind: say so rather than look complete
            for (const entry of skipped ?? []) toast.error(entry.reason);
          }}
        />
      )}

      {finalizingIds && (
        <FinalizeDialog
          pageIds={finalizingIds}
          onClose={() => setFinalizingIds(null)}
          onDone={(report) => {
            setFinalizingIds(null);
            selection.stop();
            refresh();
            const done = report.pages.filter((page) => page.ok).length;
            toast.info(`Finalized ${done} page${done === 1 ? "" : "s"}`);
          }}
        />
      )}

      {adding && (
        <AddPagesDialog
          target={{ kind: "workspace", name: workspace.name, place }}
          onClose={() => {
            setAdding(false);
            refresh();
          }}
          onAdded={(report) => {
            refresh();
            if (report.skipped.length === 0) toast.info(`Added ${report.imported} page${report.imported === 1 ? "" : "s"}`);
          }}
        />
      )}

      {notesOpen && workspace.series_id !== null && (
        <SeriesNotesPanel
          seriesId={workspace.series_id}
          seriesTitle={workspace.series_title ?? "this series"}
          onClose={() => setNotesOpen(false)}
          onTranslateAgain={pages.length > 0 ? () => againM.mutate(id) : undefined}
          translatingAgain={againM.isPending || runM.isPending || run?.running === true}
        />
      )}

      {choosingSeries !== undefined && (
        <Modal
          title="Series"
          onClose={() => {
            openNotesAfter.current = false;
            setChoosingSeries(undefined);
          }}
          footer={
            <>
              <button type="button" onClick={() => { openNotesAfter.current = false; setChoosingSeries(undefined); }} className="rounded-lg px-3 py-1.5 text-sm text-gray-400 hover:bg-gray-800">Cancel</button>
              <button
                type="button"
                onClick={() => seriesM.mutate(choosingSeries)}
                disabled={seriesM.isPending || makingSeries || choosingSeries === workspace.series_id}
                className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {seriesM.isPending && <Loader2 size={14} className="animate-spin" />} Save
              </button>
            </>
          }
        >
          <div className="space-y-2 text-sm">
            <label htmlFor="workspace-series" className="block text-xs text-gray-400">The series these pages are translated for</label>
            <SeriesSelect id="workspace-series" value={choosingSeries} onChange={setChoosingSeries} disabled={seriesM.isPending} onMaking={setMakingSeries} />
            <p className="text-xs text-gray-500">
              These pages are translated with the series' notes, characters and glossary. Pages translated already keep
              what they have until they are translated again.
            </p>
          </div>
        </Modal>
      )}

      {closing && (
        <Modal
          title={`Close “${workspace.name}”?`}
          onClose={() => setClosing(null)}
          footer={
            <>
              <button
                onClick={() => setClosing(null)}
                className="rounded-lg px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800"
              >
                Cancel
              </button>
              <button
                onClick={() => void close(closing.keepPages)}
                className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-500"
              >
                {closing.keepPages ? "Close workspace" : "Close and delete pages"}
              </button>
            </>
          }
        >
          <div className="space-y-3 text-sm text-gray-300">
            <p>
              {closing.keepPages
                ? "The workspace goes; its pages stay in the Studio as loose drafts, with everything done to them so far."
                : "The workspace goes, and so do its pages and their images. This can't be undone."}
            </p>
            {workspace.chapter_id !== null && (
              <p className="text-xs text-gray-500">Pages already in its chapter stay there either way; only drafts are affected.</p>
            )}
            <Toggle checked={closing.keepPages} onChange={(keepPages) => setClosing({ keepPages })} className="text-sm">
              Keep the pages as loose drafts
            </Toggle>
          </div>
        </Modal>
      )}
    </div>
  );
}
