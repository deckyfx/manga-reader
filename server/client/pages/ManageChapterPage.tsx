import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, BookOpen, Download, Inbox, Languages, Layers, Loader2, Play, RefreshCw, ScrollText, Send, SquarePen, Upload, X, Link2 } from "lucide-react";
import {
  chapterExportUrl,
  copyPageIntoChapter,
  getChapter,
  getChapterChecks,
  getChapterHandEdits,
  getChapterRun,
  importChapterPages,
  importChapterPageUrls,
  getPageChecks,
  listInbox,
  publishChapterEdits,
  sendChapterToStudio,
  publishPageEdits,
  readPageImageUrl,
  reorderChapterPages,
  rerunPage,
  startChapterRun,
  unfilePage,
  type ReadPage,
} from "../api";
import { AddPageUrlsDialog } from "../components/AddPageUrlsDialog";
import { useConfirm } from "../components/ConfirmDialog";
import { DeleteWithPurge } from "../components/DeleteWithPurge";
import { publishWarning } from "../studio/editor/ChecksPanel";
import { SfxLevelSelect } from "../components/SfxLevelSelect";
import { pageStatus, StatusBadge } from "../components/StatusBadge";
import { useToast } from "../components/Toast";
import { Toggle } from "../components/Toggle";
import type { SfxLevel } from "../../src/shared/sfx-level";

/** One chapter's pages: importing, reordering, translating the whole chapter and exporting it. */
export function ManageChapterPage() {
  const { id = "" } = useParams();
  const chapterId = Number(id);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  /** Asking how many checks are open, before a publish. */
  const [askingChecks, setAskingChecks] = useState(false);
  const chapterQ = useQuery({
    // As the library: a chapter of an adult series is managed whatever this account reads
    queryKey: ["chapter", chapterId, "library"],
    queryFn: () => getChapter(chapterId, true),
    enabled: Number.isFinite(chapterId),
    // A page translating here or in the Studio rewrites its image: follow along while any of them is working
    refetchInterval: (query) => (query.state.data?.pages.some((page) => page.status === "queued" || page.status === "running") ? 3000 : false),
  });
  const reload = () => {
    void qc.invalidateQueries({ queryKey: ["chapter", chapterId] });
    void qc.invalidateQueries({ queryKey: ["series"], refetchType: "none" });
  };

  // While a chapter run is going, follow its progress and the pages it finishes
  const runQ = useQuery({
    queryKey: ["chapter-run", chapterId],
    queryFn: () => getChapterRun(chapterId),
    enabled: Number.isFinite(chapterId),
    refetchInterval: (query) => ("running" in (query.state.data ?? {}) && (query.state.data as { running: boolean }).running ? 2000 : false),
  });
  const run = runQ.data && "running" in runQ.data ? runQ.data : null;
  const pending = runQ.data && "pending" in runQ.data ? runQ.data.pending : null;
  const running = run?.running ?? false;
  const wasRunning = useRef(false);
  // A finished run rewrote page results: refresh the grid once, after the run stops
  useEffect(() => {
    if (wasRunning.current && !running) reload();
    wasRunning.current = running;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);

  const [sfxLevel, setSfxLevel] = useState<SfxLevel | "">("");
  const asked = sfxLevel ? { sfx_level: sfxLevel } : {};
  const [skipped, setSkipped] = useState<{ name: string; reason: string }[]>([]);
  const [dragId, setDragId] = useState<string | null>(null);
  const [showInbox, setShowInbox] = useState(false);
  const [addingUrls, setAddingUrls] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const importM = useMutation({
    mutationFn: (files: File[]) => importChapterPages(chapterId, files),
    onSuccess: (detail) => {
      setSkipped(detail.skipped);
      qc.setQueryData(["chapter", chapterId, "library"], detail);
      void qc.invalidateQueries({ queryKey: ["chapter-run", chapterId] });
      void qc.invalidateQueries({ queryKey: ["series"], refetchType: "none" });
    },
  });
  const reorderM = useMutation({
    mutationFn: (ids: string[]) => reorderChapterPages(chapterId, ids),
    onSuccess: (detail) => qc.setQueryData(["chapter", chapterId, "library"], detail),
  });
  const unfileM = useMutation({
    mutationFn: (pageId: string) => unfilePage(pageId),
    onSuccess: () => {
      reload();
      void qc.invalidateQueries({ queryKey: ["inbox"] });
    },
  });
  const [keepDrafts, setKeepDrafts] = useState(true);
  const addM = useMutation({
    mutationFn: (pageId: string) => copyPageIntoChapter(chapterId, pageId, { keep_draft: keepDrafts }),
    onSuccess: () => {
      reload();
      void qc.invalidateQueries({ queryKey: ["inbox"] });
    },
  });
  const runM = useMutation({
    mutationFn: (force: boolean) => startChapterRun(chapterId, { force, ...asked }),
    onSuccess: (state) => {
      qc.setQueryData(["chapter-run", chapterId], state);
      void runQ.refetch();
    },
  });
  // Asked at the moment of clicking, not cached: a page may have been edited in the Studio since this one was opened
  const handEditsM = useMutation({ mutationFn: () => getChapterHandEdits(chapterId) });
  const rerunM = useMutation({ mutationFn: (pageId: string) => rerunPage(pageId, asked), onSuccess: reload });
  const publishPageM = useMutation({ mutationFn: (pageId: string) => publishPageEdits(pageId), onSuccess: reload });
  // Working on a chapter in the Studio means draft copies: readers keep the published chapter until a draft goes back
  const toStudioM = useMutation({
    mutationFn: () => sendChapterToStudio(chapterId),
    onSuccess: (report) => {
      void qc.invalidateQueries({ queryKey: ["workspaces"] });
      // A page still in the pipeline has no draft yet; the workspace would otherwise look complete
      for (const entry of report.skipped) toast.error(`A page wasn't copied: ${entry.reason}`);
      if (report.copied === 0 && report.existing > 0) toast.info("Every page already has a draft here");
      navigate(`/studio/w/${report.workspace_id}`);
    },
  });
  // The chapter goes in with the call, as the page does for one page: a publish confirmed for one chapter must not land
  // on the one the route has moved to since
  const publishChapterM = useMutation({
    mutationFn: (target: number) => publishChapterEdits(target),
    onSuccess: (detail, target) => {
      qc.setQueryData(["chapter", target, "library"], detail);
      void qc.invalidateQueries({ queryKey: ["studio-pages"] });
      // Pages edited since their render stay as readers had them, until they are rendered again
      if (detail.skipped.length > 0) {
        toast.info(`${detail.skipped.length} page${detail.skipped.length === 1 ? " wasn't" : "s weren't"} published: ${detail.skipped[0]!.reason}`);
      }
    },
  });

  const chapter = chapterQ.data?.chapter;
  const series = chapterQ.data?.series;
  const pages = chapterQ.data?.pages ?? [];
  const error = chapterQ.error ?? importM.error ?? reorderM.error ?? runM.error ?? handEditsM.error ?? rerunM.error ?? unfileM.error ?? addM.error
    ?? publishPageM.error ?? publishChapterM.error ?? toStudioM.error;

  // Pages holding work readers can't see yet
  const unpublished = pages.filter((page) => page.has_edits).length;

  const importFiles = (files: FileList | null) => {
    const list = Array.from(files ?? []);
    if (list.length > 0) importM.mutate(list);
  };

  /** Drops the dragged page in front of `targetId` and saves the new order. */
  const dropOn = (targetId: string) => {
    if (!dragId || dragId === targetId) return;
    const ids = pages.map((p) => p.id).filter((pageId) => pageId !== dragId);
    const at = ids.indexOf(targetId);
    ids.splice(at < 0 ? ids.length : at, 0, dragId);
    setDragId(null);
    reorderM.mutate(ids);
  };

  /** After a page was purged: gone from the chapter, and from the Studio's lists. */
  const afterPurge = () => {
    reload();
    void qc.invalidateQueries({ queryKey: ["studio-pages"] });
    void qc.invalidateQueries({ queryKey: ["series"] });
  };

  const removePage = async (page: ReadPage) => {
    const confirmed = await confirm({
      title: "Take this page out of the chapter?",
      message: "The page and its translation are kept; it returns to the Inbox.",
      confirmLabel: "Remove from chapter",
    });
    if (confirmed) unfileM.mutate(page.id);
  };

  // Both give up quietly when the question can't be asked: the failed check shows with the page's other errors
  /** Asks before every page starts over, saying how many hold edits that would be lost. */
  const forceAll = async () => {
    const { pages: total, edited } = await handEditsM.mutateAsync();
    const confirmed = await confirm({
      title: "Translate every page again?",
      message: `${total === 1 ? "1 page starts" : `${total} pages start`} over from the original image, and readers get each one as it finishes. ${
        edited.length > 0
          ? `${edited.length} of them ${edited.length === 1 ? "holds" : "hold"} edits made by hand: regions, text, lettering styles or mask work. Those will be lost.`
          : "None of them is known to hold edits made by hand."
      }`,
      confirmLabel: "Start over",
      danger: true,
    });
    if (confirmed) runM.mutate(true);
  };

  /**
   * Publishes the chapter's edited pages (or one of them), first saying how many checks are open on what goes out.
   * Never refused for them, nor for a failure to ask.
   */
  const publishChecked = async (pageId: string | null) => {
    // This render's chapter: what the checks are read for is what gets published
    const target = chapterId;
    setAskingChecks(true);
    const going = pageId !== null ? [pageId] : pages.filter((page) => page.has_edits).map((page) => page.id);
    const open = await (pageId !== null
      ? getPageChecks(pageId).then((checks) => checks.open)
      : getChapterChecks(target).then((listed) => listed.pages.filter((page) => going.includes(page.page_id)).reduce((sum, page) => sum + page.open, 0))
    ).catch(() => 0);
    setAskingChecks(false);
    if (open > 0 && !(await confirm(publishWarning(open, pageId !== null ? "this page" : `${going.length} page${going.length === 1 ? "" : "s"}`)))) return;
    if (pageId !== null) publishPageM.mutate(pageId);
    else publishChapterM.mutate(target);
  };

  /** The same for one page, whose result still waits to be published. */
  const rerun = async (page: ReadPage) => {
    const { edited } = await handEditsM.mutateAsync();
    const confirmed = await confirm({
      title: "Run this page again?",
      message: `Every stage runs again from the original image. ${
        edited.includes(page.id)
          ? "This page holds edits made by hand: regions, text, lettering styles or mask work. Those will be lost."
          : "The page isn't known to hold edits made by hand."
      } What readers see doesn't change until you publish.`,
      confirmLabel: "Run again",
      danger: true,
    });
    if (confirmed) rerunM.mutate(page.id);
  };

  if (chapterQ.isLoading) return <Loader2 className="m-4 animate-spin text-gray-500" />;
  if (!chapter || !series) return <p className="m-4 text-sm text-red-400">{chapterQ.error?.message ?? "Chapter not found"}</p>;

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-800 px-4 py-3">
        <Link to={`/manage/series/${series.id}`} className="text-gray-400 hover:text-gray-50" title="Back to the series">
          <ArrowLeft size={18} />
        </Link>
        <h1 className="max-w-[min(36rem,60vw)] truncate text-base font-semibold" title={chapter.title}>
          {chapter.number ? `${chapter.number}. ` : ""}
          {chapter.title}
        </h1>
        <span className="max-w-[min(20rem,40vw)] truncate text-xs text-gray-500" title={series.title}>{series.title}</span>
        <span className="text-xs text-gray-500">{pages.length} page{pages.length === 1 ? "" : "s"}</span>
        {error && <span className="truncate text-xs text-red-400">{error.message}</span>}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Link
            to={`/manage/series/${series.id}/notes`}
            title="The series' characters, terms and notes, which the language model is given with every page"
            aria-label="Translation notes"
            className="rounded-lg p-2 text-gray-400 hover:bg-gray-800 hover:text-gray-50"
          >
            <Languages size={15} />
          </Link>
          <SfxLevelSelect value={sfxLevel} onChange={setSfxLevel} className="text-xs text-gray-400" />
          <button
            onClick={() => runM.mutate(false)}
            disabled={running || runM.isPending || pages.length === 0}
            title="Translate the pages that still need it, keeping edits made to them"
            className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:opacity-50"
          >
            {running || runM.isPending ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            Translate chapter{pending ? ` (${pending})` : ""}
          </button>
          <button
            onClick={() => void forceAll().catch(() => undefined)}
            disabled={running || runM.isPending || handEditsM.isPending || pages.length === 0}
            title="Run every page again from its original, including finished ones"
            className="rounded-lg bg-gray-800 px-2.5 py-1.5 text-xs text-gray-300 hover:bg-gray-700 disabled:opacity-50"
          >
            Force all
          </button>
          {unpublished > 0 && (
            <button
              onClick={() => void publishChecked(null)}
              disabled={publishChapterM.isPending || askingChecks || running}
              title="Readers get the current version of every page that has been edited since it was published"
              className="flex items-center gap-2 rounded-lg bg-amber-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-500 disabled:opacity-50"
            >
              {publishChapterM.isPending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
              Publish {unpublished} page{unpublished === 1 ? "" : "s"}
            </button>
          )}
          {pages.length > 0 && (
            <button
              onClick={() => toStudioM.mutate()}
              disabled={toStudioM.isPending || running}
              title="Open these pages in the Studio as drafts; readers keep this chapter until a draft is published"
              className="flex items-center gap-2 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-gray-700 disabled:opacity-50"
            >
              {toStudioM.isPending ? <Loader2 size={14} className="animate-spin" /> : <Layers size={14} />}
              Send to Studio
            </button>
          )}
          {pages.length > 0 && (
            <>
              <Link
                to={`/studio/chapters/${chapterId}/script`}
                title="Every line of the chapter in reading order, to read through and confirm"
                className="flex items-center gap-2 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700"
              >
                <ScrollText size={14} />
                Script
              </Link>
              <Link to={`/read/chapters/${chapterId}/pages/1`} className="flex items-center gap-2 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700">
                <BookOpen size={14} />
                Read
              </Link>
              <a
                href={chapterExportUrl(chapterId)}
                className="flex items-center gap-2 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700"
                title="Download the chapter as a ZIP of its published pages"
              >
                <Download size={14} />
                Export
              </a>
            </>
          )}
        </div>
      </div>

      {run && (run.running || run.failed > 0) && (
        <div className="flex items-center gap-3 border-b border-gray-800 bg-gray-900/60 px-4 py-2 text-xs text-gray-400">
          <span>
            {run.running ? "Translating" : "Last run"}: {run.done}/{run.total} done{run.failed > 0 ? `, ${run.failed} failed` : ""}
          </span>
          <div className="h-1.5 flex-1 overflow-hidden rounded bg-gray-800">
            <div
              className="h-full bg-indigo-500 transition-[width]"
              style={{ width: `${run.total === 0 ? 0 : Math.round(((run.done + run.failed) / run.total) * 100)}%` }}
            />
          </div>
          {run.error && <span className="max-w-64 truncate text-amber-400">{run.error}</span>}
        </div>
      )}

      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          importFiles(e.dataTransfer.files);
        }}
        className="flex flex-wrap items-center gap-2 border-b border-gray-800 bg-gray-900/40 px-4 py-3 text-xs text-gray-400"
      >
        <input
          ref={fileRef}
          type="file"
          multiple
          accept="image/*,.zip,.cbz"
          onChange={(e) => {
            importFiles(e.target.files);
            e.target.value = "";
          }}
          className="hidden"
        />
        <button
          onClick={() => fileRef.current?.click()}
          disabled={importM.isPending}
          className="flex items-center gap-2 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-50"
        >
          {importM.isPending ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
          Add pages
        </button>
        <button
          onClick={() => setAddingUrls(true)}
          disabled={importM.isPending}
          className="flex items-center gap-2 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-50"
        >
          <Link2 size={14} />
          From addresses
        </button>
        <span>or drop images, ZIP or CBZ files here — they're appended in file-name order</span>
        <button onClick={() => setShowInbox((open) => !open)} className="ml-auto flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-gray-300 hover:bg-gray-800">
          <Inbox size={14} />
          {showInbox ? "Hide inbox" : "Add from inbox"}
        </button>
      </div>

      {skipped.length > 0 && (
        <div className="flex items-start gap-2 border-b border-gray-800 px-4 py-2 text-xs text-amber-400">
          <span className="flex-1">Skipped: {skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}</span>
          <button onClick={() => setSkipped([])} aria-label="Dismiss" className="rounded p-0.5 hover:bg-gray-800">
            <X size={12} />
          </button>
        </div>
      )}

      {showInbox && (
        <InboxPicker
          onAdd={(pageId) => addM.mutate(pageId)}
          adding={addM.isPending}
          keepDrafts={keepDrafts}
          onKeepDrafts={setKeepDrafts}
        />
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {pages.length === 0 ? (
          <p className="text-sm text-gray-500">No pages yet. Add images or a ZIP / CBZ, or pick pages from the Inbox.</p>
        ) : (
          <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(150px,1fr))]">
            {pages.map((page, index) => (
              <div
                key={page.id}
                draggable
                onDragStart={() => setDragId(page.id)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => dropOn(page.id)}
                onDragEnd={() => setDragId(null)}
                className={`group relative cursor-grab overflow-hidden rounded-lg border bg-gray-900 active:cursor-grabbing ${
                  dragId === page.id ? "border-indigo-500 opacity-60" : "border-gray-800"
                }`}
              >
                <Link to={`/read/chapters/${chapterId}/pages/${index + 1}`} className="block aspect-2/3 bg-gray-950">
                  <img
                    src={readPageImageUrl(page.id, `${page.revision}-${page.updated_at}`, true)}
                    alt={page.name ?? `Page ${index + 1}`}
                    loading="lazy"
                    className="h-full w-full object-contain"
                  />
                </Link>
                <div className="flex items-center gap-1.5 px-2 py-1.5 text-xs">
                  <span className="tabular-nums text-gray-500">{index + 1}</span>
                  <span className="truncate text-gray-300">{page.name ?? "page"}</span>
                  <span className="ml-auto">
                    {page.has_edits ? (
                      <StatusBadge status="stale" label={page.published ? "edited" : "unpublished"} />
                    ) : page.published ? (
                      <StatusBadge status="done" label="published" />
                    ) : page.has_result ? (
                      <StatusBadge status="done" label="translated" />
                    ) : (
                      <StatusBadge status={pageStatus(page)} />
                    )}
                  </span>
                </div>
                <div className="absolute right-1 top-1 flex gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                  <Link
                    to={`/studio/pages/${page.id}`}
                    title="Open in the Studio"
                    aria-label="Open in the Studio"
                    className="rounded bg-gray-900/90 p-1 text-gray-300 hover:text-gray-50"
                  >
                    <SquarePen size={13} />
                  </Link>
                  {page.has_edits && (
                    <button
                      onClick={() => void publishChecked(page.id)}
                      disabled={publishPageM.isPending || askingChecks || running}
                      title="Publish this page, so readers get it"
                      aria-label="Publish this page"
                      className="rounded bg-gray-900/90 p-1 text-amber-300 hover:text-amber-200 disabled:opacity-40"
                    >
                      <Send size={13} />
                    </button>
                  )}
                  <button
                    onClick={() => void rerun(page).catch(() => undefined)}
                    disabled={rerunM.isPending || handEditsM.isPending || running}
                    title="Translate this page again"
                    aria-label="Translate this page again"
                    className="rounded bg-gray-900/90 p-1 text-gray-300 hover:text-gray-50 disabled:opacity-40"
                  >
                    <RefreshCw size={13} />
                  </button>
                  <span className="flex items-center rounded bg-gray-900/90">
                    <DeleteWithPurge kind="page" id={page.id} name={page.name ?? `page ${index + 1}`} onPurged={afterPurge}>
                      <button
                        onClick={() => void removePage(page)}
                        disabled={unfileM.isPending}
                        title="Remove from this chapter"
                        aria-label="Remove from this chapter"
                        className="rounded p-1 text-gray-300 hover:text-red-300 disabled:opacity-40"
                      >
                        <X size={13} />
                      </button>
                    </DeleteWithPurge>
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {addingUrls && (
        <AddPageUrlsDialog
          title="Add pages from addresses"
          onClose={() => setAddingUrls(false)}
          onImport={async (urls) => {
            const detail = await importChapterPageUrls(chapterId, urls);
            setSkipped(detail.skipped);
            qc.setQueryData(["chapter", chapterId, "library"], detail);
            void qc.invalidateQueries({ queryKey: ["chapter-run", chapterId] });
            void qc.invalidateQueries({ queryKey: ["series"], refetchType: "none" });
            return { imported: detail.imported, skipped: detail.skipped };
          }}
        />
      )}
    </div>
  );
}

/** Pages waiting in the Inbox (extension jobs and Studio uploads), to file into this chapter. */
function InboxPicker({ onAdd, adding, keepDrafts, onKeepDrafts }: {
  onAdd: (pageId: string) => void;
  adding: boolean;
  keepDrafts: boolean;
  onKeepDrafts: (keep: boolean) => void;
}) {
  const inboxQ = useQuery({ queryKey: ["inbox"], queryFn: listInbox });
  const pages = inboxQ.data ?? [];

  return (
    <div className="border-b border-gray-800 bg-gray-950/60 px-4 py-3">
      <Toggle
        size="sm"
        checked={keepDrafts}
        onChange={onKeepDrafts}
        title="Off moves the page into the chapter instead of copying it"
        className="mb-2 text-xs text-gray-400"
      >
        Keep the draft in the Inbox (the chapter gets its own copy)
      </Toggle>
      {inboxQ.isLoading ? (
        <Loader2 size={14} className="animate-spin text-gray-500" />
      ) : pages.length === 0 ? (
        <p className="text-xs text-gray-500">The Inbox is empty: pages translated from the extension or uploaded in the Studio show up here.</p>
      ) : (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {pages.map((page) => (
            <button
              key={page.id}
              onClick={() => onAdd(page.id)}
              disabled={adding}
              title={`Add ${page.name ?? page.id.slice(-8)} to this chapter`}
              className="w-24 shrink-0 overflow-hidden rounded-lg border border-gray-800 bg-gray-900 hover:border-indigo-500 disabled:opacity-50"
            >
              <span className="block aspect-2/3 bg-gray-950">
                <img src={readPageImageUrl(page.id, `${page.revision}-${page.updated_at}`, true)} alt="" loading="lazy" className="h-full w-full object-contain" />
              </span>
              <span className="block truncate px-1.5 py-1 text-[11px] text-gray-400">{page.name ?? page.id.slice(-8)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
