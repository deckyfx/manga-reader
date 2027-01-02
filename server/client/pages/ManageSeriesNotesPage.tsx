import { useEffect } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Loader2, Save } from "lucide-react";
import { getSeries } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { EngineReferenceNotice } from "../components/EngineReferenceNotice";
import { SeriesNotesForm, useSeriesNotes } from "../components/SeriesNotesEditor";

/**
 * While `dirty`, following a link inside the app asks first, and closing or reloading the tab is left to the browser's
 * own question. The browser's Back and Forward buttons are not caught: the app's router (a declarative BrowserRouter)
 * offers no way to hold them, and undoing a history step after the fact is a guess about where it went.
 *
 * Links are caught before the router sees them, by listening on the document in the capture phase.
 */
function useLeaveGuard(dirty: boolean, confirm: ReturnType<typeof useConfirm>): void {
  const navigate = useNavigate();
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    const intercept = (e: MouseEvent) => {
      // Only a plain left click, in this tab, to a page of this app that isn't the one open
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!(link instanceof HTMLAnchorElement) || (link.target && link.target !== "_self") || link.hasAttribute("download")) return;
      const to = new URL(link.href, window.location.href);
      if (to.origin !== window.location.origin) return;
      const path = `${to.pathname}${to.search}${to.hash}`;
      if (path === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
      e.preventDefault();
      e.stopPropagation();
      void confirm({ title: "Leave without saving?", message: "The changes to the notes made since the last save are lost.", confirmLabel: "Leave", danger: true })
        .then((leave) => {
          if (leave) navigate(path);
        });
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", intercept, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", intercept, true);
    };
  }, [dirty, confirm, navigate]);
}

/**
 * What the translator is told about a series: free notes, a character sheet and a glossary. The language model reads
 * all of it with every page of the series; the other engines have nowhere to put it.
 */
export function ManageSeriesNotesPage() {
  const { id = "" } = useParams();
  const seriesId = Number(id);
  const confirm = useConfirm();

  const seriesQ = useQuery({ queryKey: ["series", seriesId, "library"], queryFn: () => getSeries(seriesId, true), enabled: Number.isFinite(seriesId) });
  const { notesQ, draft, setDraft, dirty, blocked, save, saveM, discard } = useSeriesNotes(seriesId);
  useLeaveGuard(dirty, confirm);

  if (seriesQ.isLoading || notesQ.isLoading) return <Loader2 className="m-4 animate-spin text-gray-500" />;
  if (!seriesQ.data || !notesQ.data) return <p className="m-4 text-sm text-red-400">{(seriesQ.error ?? notesQ.error)?.message ?? "Series not found"}</p>;
  if (!draft) return null;

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-800 px-4 py-3">
        <Link to={`/manage/series/${seriesId}`} className="text-gray-400 hover:text-gray-50" title="Back to the series">
          <ArrowLeft size={18} />
        </Link>
        <h1 className="max-w-[min(36rem,60vw)] truncate text-base font-semibold" title={seriesQ.data.series.title}>
          Translation notes · {seriesQ.data.series.title}
        </h1>
        {saveM.isPending && <Loader2 size={14} className="animate-spin text-gray-500" />}
        {saveM.error && <span className="truncate text-xs text-red-400">{saveM.error.message}</span>}
        {!saveM.error && blocked && <span className="truncate text-xs text-amber-300">{blocked}</span>}

        <div className="ml-auto flex items-center gap-2">
          {dirty && (
            <button onClick={() => void discard()} className="rounded-lg px-3 py-1.5 text-sm text-gray-400 hover:bg-gray-800 hover:text-gray-100">
              Discard
            </button>
          )}
          <button
            onClick={save}
            disabled={!dirty || blocked !== null || saveM.isPending}
            className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Save size={14} />
            Save
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto hud-clear">
        <div className="mx-auto max-w-6xl space-y-6 p-4">
          <EngineReferenceNotice kept="series-notes" />
          <p className="text-sm text-gray-400">
            Given to the language model with every page of this series, before the pages that came earlier, so it knows who
            is who and what things are called. The model treats them as reference, not as instructions. DeepL, Sugoi and the
            built-in model don't use them. Pages already translated keep what they have; translate them again to use new notes.
          </p>
          <SeriesNotesForm seriesId={seriesId} draft={draft} setDraft={setDraft} fileStem={seriesQ.data.series.title} />
        </div>
      </div>
    </div>
  );
}
