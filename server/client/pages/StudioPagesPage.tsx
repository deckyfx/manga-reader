import { useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, BookOpen, CheckSquare, ChevronRight, ChevronsDownUp, ChevronsUpDown, Flag, FolderInput, FolderPlus, ImageUp, Layers, ListOrdered, Loader2, NotebookPen, Plus, Search, Settings2, Trash2, X } from "lucide-react";
import { createWorkspace, listPages, listReports, listWorkspaces, pageFileUrl, type PageScope, type StudioPageSummary, type StudioWorkspace } from "../api";

type PageLocation = NonNullable<StudioPageSummary["location"]>;
import { ChapterPicker } from "../components/ChapterPicker";
import { useReadingStore } from "../stores/reading";
import { DiscardPageDialog } from "../components/DiscardPageDialog";
import { FinalizeDialog } from "../components/FinalizeDialog";
import { SelectionBar } from "../components/SelectionBar";
import { usePageSelection } from "../stores/selection";
import { Modal } from "../components/Modal";
import { ActionsMenu } from "../components/ActionsMenu";
import { AddPagesDialog } from "../components/AddPagesDialog";
import { SeriesSelect } from "../components/SeriesSelect";
import { StudioPageCard, pageLabel } from "../components/StudioPageCard";
import { useToast } from "../components/Toast";
import { useAuth } from "../auth/AuthProvider";
import { ago, when } from "../lib/format";
import { groupWorkspaces, readFolded, readLayout, saveFolded, saveLayout, sectionOpen, type WorkspaceLayout } from "../lib/workspace-groups";
import { listOriginalVersion } from "../studio/editor/image-versions";

const SCOPES: { value: PageScope; label: string; hint: string }[] = [
  { value: "inbox", label: "Inbox", hint: "Drafts: pages from the extension and uploads, not filed into a chapter yet" },
  { value: "chapter", label: "In chapters", hint: "Pages that belong to a chapter — editing one changes what people read once you publish" },
  { value: "all", label: "All", hint: "Every page" },
];

/** The Studio: the workspaces being worked on, then the loose pages (Inbox drafts and chapter pages). */
export function StudioPagesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const { scope, search } = useReadingStore();
  const { setScope, setSearch } = useReadingStore.getState();
  const [filing, setFiling] = useState<StudioPageSummary | null>(null);
  const [discarding, setDiscarding] = useState<StudioPageSummary | null>(null);
  const selection = usePageSelection("studio");
  /** The picked pages, while the finalize dialog asks about them. */
  const [finalizingIds, setFinalizingIds] = useState<string[] | null>(null);
  const [newWorkspace, setNewWorkspace] = useState<string | null>(null);
  /** The series the new workspace is translated for. */
  const [newSeries, setNewSeries] = useState<number | null>(null);
  const [makingSeries, setMakingSeries] = useState(false);
  const toast = useToast();


  const query = { filed: scope, ...(search.trim() ? { q: search.trim() } : {}) };
  const pagesQ = useQuery({ queryKey: ["studio-pages", query], queryFn: () => listPages(query), refetchInterval: 5000 });
  const pages = pagesQ.data ?? [];
  // Only picks still on screen count: a search or scope change can hide a picked page, and it mustn't be finalized unseen
  const picked = pages.filter((page) => selection.selected.has(page.id)).map((page) => page.id);
  // Workspaces hold their own pages, so they are listed above the loose ones rather than among them
  const workspacesQ = useQuery({ queryKey: ["workspaces"], queryFn: () => listWorkspaces(), refetchInterval: 10_000 });
  const workspaces = workspacesQ.data ?? [];

  const createM = useMutation({
    mutationFn: (name: string) => createWorkspace({ name, series_id: newSeries }),
    onSuccess: (workspace) => {
      setNewWorkspace(null);
      void qc.invalidateQueries({ queryKey: ["workspaces"] });
      navigate(`/studio/w/${workspace.id}`);
    },
    onError: (error) => toast.error(error.message),
  });

  /** One page's card, with what can be done to it from here. */
  const card = (page: StudioPageSummary) => {
    const busy = page.status === "queued" || page.status === "running";
    return (
      <StudioPageCard
        key={page.id}
        page={page}
        selecting={selection.selecting}
        selected={selection.selected.has(page.id)}
        onToggleSelect={() => selection.toggle(page.id)}
        badge={page.worked_in ? <WorkspaceChip workspace={page.worked_in} own={page.workspace_id === page.worked_in.id} /> : undefined}
        actions={
          <>
            {page.location ? (
              <Link
                to={`/manage/chapters/${page.location.chapter_id}`}
                title={`${page.location.series_title} · ${page.location.chapter_title}`}
                aria-label="Open the chapter in Manage"
                className="rounded-md bg-gray-900/90 p-1.5 text-gray-400 hover:bg-gray-800 hover:text-gray-50"
              >
                <BookOpen size={14} />
              </Link>
            ) : (
              <button
                onClick={() => setFiling(page)}
                disabled={busy}
                title="File this draft into a chapter"
                aria-label="File into a chapter"
                className="rounded-md bg-gray-900/90 p-1.5 text-gray-400 hover:bg-gray-800 hover:text-gray-50 disabled:opacity-40"
              >
                <FolderInput size={14} />
              </button>
            )}
            <button
              onClick={() => setDiscarding(page)}
              disabled={busy}
              title={busy ? "Can't discard while the page is being translated" : "Discard page"}
              aria-label="Discard page"
              className="rounded-md bg-gray-900/90 p-1.5 text-gray-400 hover:bg-gray-800 hover:text-red-400 disabled:opacity-40"
            >
              <Trash2 size={14} />
            </button>
          </>
        }
      />
    );
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-800 px-4 py-3">
        <h1 className="text-base font-semibold">Studio</h1>
        <div className="flex rounded-lg border border-gray-800 bg-gray-900 p-0.5">
          {SCOPES.map((entry) => (
            <button
              key={entry.value}
              onClick={() => setScope(entry.value)}
              title={entry.hint}
              aria-pressed={scope === entry.value}
              className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                scope === entry.value ? "bg-gray-700 text-gray-50" : "text-gray-400 hover:text-gray-50"
              }`}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-gray-500">{pages.length} page{pages.length === 1 ? "" : "s"}</span>
        <ReportsLink />

        <label className="ml-auto flex items-center gap-2 rounded-lg border border-gray-700 bg-gray-900 px-2 py-1.5">
          <Search size={14} className="text-gray-500" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search names and sources"
            className="w-48 bg-transparent text-sm focus:outline-none"
          />
          {search && (
            <button onClick={() => setSearch("")} aria-label="Clear search" className="text-gray-500 hover:text-gray-50">
              <X size={13} />
            </button>
          )}
        </label>
        <button
          onClick={() => (selection.selecting ? selection.stop() : selection.start())}
          aria-pressed={selection.selecting}
          title="Pick pages to finalize together"
          className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition-colors ${
            selection.selecting ? "border-indigo-500 text-indigo-300" : "border-gray-700 text-gray-300 hover:bg-gray-800"
          }`}
        >
          <CheckSquare size={14} /> Select
        </button>
        <ActionsMenu
          label="New"
          primary
          icon={<Plus size={14} />}
          actions={[
            {
              key: "pages",
              label: "Pages",
              icon: <ImageUp size={14} />,
              hint: "Images, an archive, a folder or addresses: one is translated now, more become a workspace",
              onSelect: () => setAdding(true),
            },
            {
              key: "workspace",
              label: "Workspace",
              icon: <FolderPlus size={14} />,
              hint: "An empty folder of pages to work on together",
              onSelect: () => {
                setNewSeries(null);
                setNewWorkspace("");
              },
            },
          ]}
        />
      </div>

      {selection.selecting && (
        <SelectionBar
          count={picked.length}
          total={pages.length}
          onSelectAll={() => selection.selectAll(pages.map((page) => page.id))}
          onFinalize={() => setFinalizingIds(picked)}
          onCancel={selection.stop}
        />
      )}

      <div className="flex-1 overflow-y-auto hud-clear p-4">
        {workspacesQ.isError && (
          <p className="mb-4 text-sm text-red-400">
            The workspaces couldn't be loaded: {workspacesQ.error.message}{" "}
            <button type="button" onClick={() => void workspacesQ.refetch()} className="text-gray-300 underline hover:text-gray-50">Try again</button>
          </p>
        )}
        {workspaces.length > 0 && <WorkspaceList workspaces={workspaces} />}

        {pagesQ.isLoading && <Loader2 className="animate-spin text-gray-500" />}
        {pagesQ.error && <p className="text-sm text-red-400">{pagesQ.error.message}</p>}
        {!pagesQ.isLoading && pages.length === 0 && (
          <p className="text-sm text-gray-500">
            {search.trim()
              ? "No pages match that search."
              : scope === "inbox"
                ? "The Inbox is empty. Translate a page from the extension, or add one here."
                : "No pages in chapters yet — import some in Manage."}
          </p>
        )}

        {groupPages(pages).map((group) =>
          group.chapter === null ? (
            <section key="loose" className="mb-6">
              {/* Loose: in no chapter and no workspace. Named only when something else is listed beside them */}
              {(workspaces.length > 0 || pages.length > group.pages.length) && (
                <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">Loose pages</h2>
              )}
              <PageGrid pages={group.pages} card={card} />
            </section>
          ) : (
            <details key={group.chapter.chapter_id} open className="group/chapter mb-6">
              <summary className="mb-2 flex cursor-pointer list-none items-center gap-2 text-xs text-gray-500 hover:text-gray-300 [&::-webkit-details-marker]:hidden">
                <ChevronRight size={13} className="transition-transform group-open/chapter:rotate-90" aria-hidden />
                <span className="font-medium uppercase tracking-wide">{group.chapter.series_title}</span>
                <span className="truncate text-gray-400">· {chapterName(group.chapter)}</span>
                <span>— {group.pages.length} page{group.pages.length === 1 ? "" : "s"}</span>
                <Link
                  to={`/manage/chapters/${group.chapter.chapter_id}`}
                  onClick={(e) => e.stopPropagation()}
                  title="Open the chapter in Manage"
                  aria-label={`Open ${chapterName(group.chapter)} in Manage`}
                  className="rounded p-0.5 text-gray-500 hover:bg-gray-800 hover:text-gray-50"
                >
                  <BookOpen size={13} />
                </Link>
              </summary>
              <PageGrid pages={group.pages} card={card} />
            </details>
          ),
        )}
      </div>
      {adding && (
        <AddPagesDialog
          target={{ kind: "studio" }}
          onClose={(made) => {
            setAdding(false);
            void qc.invalidateQueries({ queryKey: ["studio-pages"] });
            void qc.invalidateQueries({ queryKey: ["workspaces"] });
            // Pages that landed before a failure or a close are in that workspace: it is where they are found
            if (made !== null) navigate(`/studio/w/${made}`);
          }}
          onPage={(pageId) => {
            setAdding(false);
            void qc.invalidateQueries({ queryKey: ["studio-pages"] });
            navigate(`/studio/pages/${pageId}`);
          }}
          onWorkspace={(workspaceId) => {
            setAdding(false);
            void qc.invalidateQueries({ queryKey: ["workspaces"] });
            navigate(`/studio/w/${workspaceId}`);
          }}
        />
      )}

      {filing && (
        <ChapterPicker
          pageId={filing.id}
          pageLabel={pageLabel(filing)}
          onClose={() => setFiling(null)}
          onFiled={() => setFiling(null)}
        />
      )}

      {newWorkspace !== null && (
        <Modal
          title="New workspace"
          onClose={() => setNewWorkspace(null)}
          footer={
            <>
              <button onClick={() => setNewWorkspace(null)} className="rounded-lg px-3 py-1.5 text-sm text-gray-400 hover:bg-gray-800">Cancel</button>
              <button
                onClick={() => createM.mutate(newWorkspace.trim())}
                disabled={!newWorkspace.trim() || createM.isPending || makingSeries}
                className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {createM.isPending && <Loader2 size={14} className="animate-spin" />} Create
              </button>
            </>
          }
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (newWorkspace.trim() && !makingSeries) createM.mutate(newWorkspace.trim());
            }}
          >
            <label className="block text-sm">
              <span className="mb-1 block text-gray-400">Name</span>
              <input
                value={newWorkspace}
                onChange={(e) => setNewWorkspace(e.target.value)}
                placeholder="Chapter 12"
                maxLength={200}
                autoFocus
                className="w-full rounded-lg border border-gray-700 bg-gray-900 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </label>
            <p className="mt-2 text-xs text-gray-500">A folder of pages worked on together: add pages to it, run them all, then file them into a chapter.</p>
            <div className="mt-4 space-y-1 text-sm">
              <label htmlFor="new-workspace-series" className="block text-gray-400">Series</label>
              <SeriesSelect id="new-workspace-series" value={newSeries} onChange={setNewSeries} disabled={createM.isPending} onMaking={setMakingSeries} />
              <span className="block text-xs text-gray-500">Its notes, characters and glossary are what the pages are translated with.</span>
            </div>
          </form>
        </Modal>
      )}

      {finalizingIds && (
        <FinalizeDialog
          pageIds={finalizingIds}
          onClose={() => setFinalizingIds(null)}
          onDone={(report) => {
            setFinalizingIds(null);
            selection.stop();
            const done = report.pages.filter((page) => page.ok).length;
            toast.info(`Finalized ${done} page${done === 1 ? "" : "s"}`);
          }}
        />
      )}

      {discarding && (
        <DiscardPageDialog
          page={discarding}
          onClose={() => setDiscarding(null)}
          onDone={() => setDiscarding(null)}
        />
      )}
    </div>
  );
}

/**
 * The workspaces, grouped by the series they are translated for: a section per series that folds, ordered by when it
 * was last worked on, with those of no series last. What was folded, and whether the list is grouped at all or flat
 * and newest first, is remembered per account in this browser. A section with a page running stays open.
 */
function WorkspaceList({ workspaces }: { workspaces: StudioWorkspace[] }) {
  const { account } = useAuth();
  const owner = account?.id ?? null;
  // Read again when the account changes (it can load after this first renders, or be switched): each keeps its own
  const [stored, setStored] = useState(() => ({ owner, layout: readLayout(owner), folded: readFolded(owner) }));
  if (stored.owner !== owner) setStored({ owner, layout: readLayout(owner), folded: readFolded(owner) });
  const { layout, folded } = stored;
  const groups = useMemo(() => groupWorkspaces(workspaces), [workspaces]);

  const setLayout = (next: WorkspaceLayout) => {
    saveLayout(owner, next);
    setStored((current) => ({ ...current, layout: next }));
  };
  const setFolded = (next: Set<string>) => {
    saveFolded(owner, next);
    setStored((current) => ({ ...current, folded: next }));
  };
  const setOpen = (key: string, open: boolean) => {
    // The toggle event also follows a change made by Expand / Collapse all: the same answer changes nothing
    if (folded.has(key) === !open) return;
    const next = new Set(folded);
    if (open) next.delete(key);
    else next.add(key);
    setFolded(next);
  };

  return (
    <section className="mb-6">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-gray-500">
          <Layers size={13} /> Workspaces
        </h2>
        <div className="ml-auto flex items-center gap-1 text-xs">
          {layout === "series" && (
            <>
              <button type="button" onClick={() => setFolded(new Set())} className="flex items-center gap-1 rounded-md px-2 py-1 text-gray-400 hover:bg-gray-800 hover:text-gray-50">
                <ChevronsUpDown size={13} /> Expand all
              </button>
              <button
                type="button"
                onClick={() => setFolded(new Set([...folded, ...groups.map((group) => group.key)]))}
                title="Sections with a page running stay open"
                className="flex items-center gap-1 rounded-md px-2 py-1 text-gray-400 hover:bg-gray-800 hover:text-gray-50"
              >
                <ChevronsDownUp size={13} /> Collapse all
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setLayout(layout === "newest" ? "series" : "newest")}
            aria-pressed={layout === "newest"}
            title={layout === "newest" ? "Group the workspaces by series again" : "Every workspace in one list, the most recently worked on first"}
            className={`flex items-center gap-1 rounded-md border px-2 py-1 transition-colors ${
              layout === "newest" ? "border-indigo-500 text-indigo-300" : "border-gray-700 text-gray-400 hover:bg-gray-800 hover:text-gray-50"
            }`}
          >
            <ListOrdered size={13} /> Newest first
          </button>
        </div>
      </div>
      {layout === "newest" ? (
        <WorkspaceGrid workspaces={workspaces} />
      ) : (
        <div className="space-y-3">
          {groups.map((group) => {
            const pinned = group.running > 0;
            const name = group.title ?? "No series";
            return (
              <details key={group.key} open={sectionOpen(group, folded)} onToggle={(e) => !pinned && setOpen(group.key, e.currentTarget.open)} className="group/series">
                <summary
                  // Running, it stays open: its progress isn't to be folded away
                  onClick={pinned ? (e) => e.preventDefault() : undefined}
                  title={pinned ? "Kept open while a page in it runs" : undefined}
                  className={`mb-2 flex list-none flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500 hover:text-gray-300 [&::-webkit-details-marker]:hidden ${pinned ? "" : "cursor-pointer"}`}
                >
                  <ChevronRight size={13} className="shrink-0 transition-transform group-open/series:rotate-90" aria-hidden />
                  <span className={`min-w-0 break-words text-sm font-medium ${group.seriesId === null ? "text-gray-400" : "text-gray-200"}`}>{name}</span>
                  <span>
                    {group.workspaces.length} workspace{group.workspaces.length === 1 ? "" : "s"}
                  </span>
                  {group.running > 0 && (
                    <span className="flex items-center gap-1 text-indigo-400">
                      <Loader2 size={11} className="animate-spin" aria-hidden /> {group.running} running
                    </span>
                  )}
                  {group.latest > 0 && <span title={when(new Date(group.latest))}>· worked on {ago(new Date(group.latest))}</span>}
                  {group.seriesId !== null && (
                    <span className="flex items-center gap-0.5">
                      <Link
                        to={`/manage/series/${group.seriesId}/notes`}
                        onClick={(e) => e.stopPropagation()}
                        title="The series' notes, characters and glossary"
                        aria-label={`Notes for ${name}`}
                        className="rounded p-0.5 text-gray-500 hover:bg-gray-800 hover:text-gray-50"
                      >
                        <NotebookPen size={13} />
                      </Link>
                      <Link
                        to={`/manage/series/${group.seriesId}`}
                        onClick={(e) => e.stopPropagation()}
                        title="Open the series in Manage"
                        aria-label={`Open ${name} in Manage`}
                        className="rounded p-0.5 text-gray-500 hover:bg-gray-800 hover:text-gray-50"
                      >
                        <Settings2 size={13} />
                      </Link>
                    </span>
                  )}
                </summary>
                <WorkspaceGrid workspaces={group.workspaces} />
              </details>
            );
          })}
        </div>
      )}
    </section>
  );
}

function WorkspaceGrid({ workspaces }: { workspaces: readonly StudioWorkspace[] }) {
  return (
    <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(320px,1fr))]">
      {workspaces.map((workspace) => <WorkspaceCard key={workspace.id} workspace={workspace} />)}
    </div>
  );
}

/** A workspace's card: its cover, name, series, source and how its pages stand. */
function WorkspaceCard({ workspace }: { workspace: StudioWorkspace }) {
  return (
    <Link
      to={`/studio/w/${workspace.id}`}
      className="flex gap-4 overflow-hidden rounded-xl border border-gray-800 bg-gray-900 p-3 transition-colors hover:border-indigo-500"
    >
      <div className="h-36 w-24 shrink-0 overflow-hidden rounded-lg bg-gray-950">
        {workspace.first_page_id ? (
          // Versioned by the cover page's size, not the workspace's `updated_at`, which a rename or a new series moves
          <img src={pageFileUrl(workspace.first_page_id, "original.png", listOriginalVersion(workspace.first_page_size ?? { width: 0, height: 0 }))} alt="" loading="lazy" className="h-full w-full object-cover" />
        ) : (
          // Nothing to show as its cover yet: said so, rather than a blank that reads as a page still loading
          <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed border-gray-800 text-red-400">
            <Ban size={28} strokeWidth={1.75} aria-hidden />
            <span className="text-[11px] font-medium text-gray-500">No pages</span>
          </div>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="line-clamp-2 break-words text-sm font-medium leading-snug text-gray-200" title={workspace.name}>{workspace.name}</div>
        {workspace.series_title && <div className="truncate text-xs text-gray-400" title={`Translated for ${workspace.series_title}`}>{workspace.series_title}</div>}
        <div className="text-xs text-gray-500">
          {workspace.pages} page{workspace.pages === 1 ? "" : "s"}
          {workspace.running > 0 && <span className="text-indigo-400"> · {workspace.running} running</span>}
        </div>
        <div className="flex flex-wrap gap-1 text-[11px] text-gray-500">
          {workspace.source_provider && <span className="truncate" title={workspace.source_url ?? undefined}>{workspace.source_provider}</span>}
          {workspace.chapter_id !== null && <span className="rounded-full bg-indigo-900/50 px-1.5 text-indigo-300">in a chapter</span>}
          {workspace.adult && <span className="rounded-full bg-rose-900/50 px-1.5 text-rose-300">adult</span>}
        </div>
        <div className="mt-auto flex flex-wrap gap-1 text-[11px]">
          {workspace.done > 0 && <span className="rounded-full bg-emerald-900/50 px-1.5 text-emerald-300">{workspace.done} done</span>}
          {workspace.idle > 0 && <span className="rounded-full bg-gray-800 px-1.5 text-gray-400">{workspace.idle} to do</span>}
          {workspace.stale > 0 && <span className="rounded-full bg-amber-900/50 px-1.5 text-amber-300">{workspace.stale} stale</span>}
          {workspace.error > 0 && <span className="rounded-full bg-red-900/50 px-1.5 text-red-300">{workspace.error} failed</span>}
        </div>
      </div>
    </Link>
  );
}

/** The way to readers' reports on lines, with how many are open; always there, so resolved ones can be found too. */
function ReportsLink() {
  // Only the count is wanted here: one report is the smallest page the list gives
  const reportsQ = useQuery({ queryKey: ["reports", "open-count"], queryFn: () => listReports({ limit: 1 }), refetchInterval: 60_000 });
  const open = reportsQ.data?.open ?? 0;
  return (
    <Link
      to="/studio/reports"
      className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${open > 0 ? "border-amber-700/60 text-amber-300 hover:bg-amber-900/30" : "border-gray-800 text-gray-400 hover:text-gray-50"}`}
      title="Lines readers say are wrong"
    >
      <Flag size={12} /> Reported lines
      {open > 0 && <span className="rounded-full bg-amber-600/30 px-1.5 tabular-nums">{open}</span>}
    </Link>
  );
}

/** Pages grouped for the list: the loose ones (in no chapter) first, then one group per chapter, in the order met. */
function groupPages(pages: StudioPageSummary[]): { chapter: PageLocation | null; pages: StudioPageSummary[] }[] {
  const loose: StudioPageSummary[] = [];
  const chapters = new Map<number, { chapter: PageLocation; pages: StudioPageSummary[] }>();
  for (const page of pages) {
    if (!page.location) {
      loose.push(page);
      continue;
    }
    const group = chapters.get(page.location.chapter_id) ?? { chapter: page.location, pages: [] };
    group.pages.push(page);
    chapters.set(page.location.chapter_id, group);
  }
  // A chapter's pages in reading order
  for (const group of chapters.values()) group.pages.sort((a, b) => (a.location?.index ?? 0) - (b.location?.index ?? 0));
  return [...(loose.length > 0 ? [{ chapter: null, pages: loose }] : []), ...chapters.values()];
}

/** "Ch. 12 · Title", or the title alone when the chapter has no number. */
function chapterName(chapter: PageLocation): string {
  return chapter.chapter_number ? `Ch. ${chapter.chapter_number} · ${chapter.chapter_title}` : chapter.chapter_title;
}

function PageGrid({ pages, card }: { pages: StudioPageSummary[]; card: (page: StudioPageSummary) => ReactNode }) {
  return <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(180px,1fr))]">{pages.map(card)}</div>;
}

/** Where a page is worked on: its own workspace, or the one holding a draft of it. */
function WorkspaceChip({ workspace, own }: { workspace: { id: number; name: string }; own: boolean }) {
  return (
    <Link
      to={`/studio/w/${workspace.id}`}
      title={own ? `In the workspace “${workspace.name}”` : `A draft of it is being worked on in “${workspace.name}”`}
      className="flex max-w-full items-center gap-1 truncate rounded-full bg-gray-900/90 px-2 py-0.5 text-[11px] text-indigo-300 hover:bg-gray-800 hover:text-indigo-200"
    >
      <Layers size={11} className="shrink-0" aria-hidden />
      <span className="truncate">{own ? workspace.name : `draft in ${workspace.name}`}</span>
    </Link>
  );
}
