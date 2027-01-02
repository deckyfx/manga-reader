import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router";
import { ExternalLink, Languages, Loader2, Save, X } from "lucide-react";
import { useConfirm } from "./ConfirmDialog";
import { EngineReferenceNotice } from "./EngineReferenceNotice";
import { NotesLoading, SeriesNotesForm, useSeriesNotes } from "./SeriesNotesEditor";

/**
 * A series' notes, character sheet and glossary beside the work they are for: a panel over the right of the page, so
 * the pages stay in sight while a name is fixed. Saving offers to translate the pages again with what was saved.
 */
export function SeriesNotesPanel({
  seriesId,
  seriesTitle,
  onClose,
  onTranslateAgain,
  translatingAgain = false,
}: {
  seriesId: number;
  seriesTitle: string;
  onClose: () => void;
  /** Asks the pages' machine translations again; offered once something is saved. */
  onTranslateAgain?: () => void;
  translatingAgain?: boolean;
}) {
  const confirm = useConfirm();
  const navigate = useNavigate();
  const { notesQ, draft, setDraft, dirty, blocked, save, saveM, discard } = useSeriesNotes(seriesId);
  const [savedOnce, setSavedOnce] = useState(false);
  const frameRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (saveM.isSuccess) setSavedOnce(true);
  }, [saveM.isSuccess]);

  /** Closes, asking first when there are changes nobody saved. */
  const close = async () => {
    if (dirty && !(await confirm({ title: "Close without saving?", message: "The changes to the notes made since the last save are lost.", confirmLabel: "Close", danger: true }))) return;
    onClose();
  };
  // Read by the key handler, so it is always the latest
  const closeRef = useRef(close);
  closeRef.current = close;

  // Focus comes in when it opens, stays in while it is open, and goes back to what opened it when it closes
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    frameRef.current?.focus();
    const focusable = (): HTMLElement[] => Array.from(frameRef.current?.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea") ?? [])
      .filter((el) => el.offsetParent !== null && !el.matches(":disabled"));
    const onKeyDown = (e: KeyboardEvent) => {
      // A dialog over the panel (the close question, an import's question) takes its own keys
      if (document.querySelector("[role='alertdialog']")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        void closeRef.current();
      } else if (e.key === "Tab") {
        const items = focusable();
        if (items.length === 0) return;
        const at = items.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        items[(at + (e.shiftKey ? items.length - 1 : 1) + (at < 0 && e.shiftKey ? 1 : 0)) % items.length]?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      opener?.focus();
    };
  }, []);

  return createPortal(
    <div className="fixed inset-0 z-[90] flex justify-end bg-black/30" onMouseDown={(e) => e.target === e.currentTarget && void close()}>
      <div
        ref={frameRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`Glossary and characters of ${seriesTitle}`}
        className="flex h-full w-full max-w-3xl flex-col border-l border-gray-800 bg-gray-900 shadow-2xl outline-none"
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-gray-800 px-4 py-3">
          <h2 className="min-w-0 truncate text-sm font-semibold text-gray-100" title={seriesTitle}>Glossary & characters · {seriesTitle}</h2>
          <Link
            to={`/manage/series/${seriesId}/notes`}
            // Through the same question as closing: leaving for the full page would drop what isn't saved here
            onClick={(e) => {
              if (!dirty) return;
              e.preventDefault();
              void confirm({ title: "Leave without saving?", message: "The changes to the notes made here since the last save are lost.", confirmLabel: "Leave", danger: true })
                .then((leave) => leave && navigate(`/manage/series/${seriesId}/notes`));
            }}
            className="text-gray-500 hover:text-gray-200"
            title="Open on the series' notes page, with every column"
          >
            <ExternalLink size={14} />
          </Link>
          <div className="ml-auto flex items-center gap-2">
            {dirty && (
              <button type="button" onClick={() => void discard()} className="rounded-lg px-2.5 py-1.5 text-sm text-gray-400 hover:bg-gray-800 hover:text-gray-100">
                Discard
              </button>
            )}
            <button
              type="button"
              onClick={save}
              disabled={!dirty || blocked !== null || saveM.isPending}
              className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              {saveM.isPending ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save
            </button>
            <button type="button" onClick={() => void close()} aria-label="Close" className="rounded-md p-1 text-gray-400 hover:bg-gray-800 hover:text-gray-50">
              <X size={16} />
            </button>
          </div>
        </div>

        {(saveM.error || blocked) && (
          <p className={`border-b border-gray-800 px-4 py-2 text-xs ${saveM.error ? "text-red-400" : "text-amber-300"}`}>{saveM.error?.message ?? blocked}</p>
        )}
        {savedOnce && !dirty && onTranslateAgain && (
          <div className="flex flex-wrap items-center gap-3 border-b border-gray-800 bg-indigo-950/30 px-4 py-2 text-sm text-gray-200">
            <span>Pages already translated keep what they have.</span>
            <button
              type="button"
              onClick={onTranslateAgain}
              disabled={translatingAgain}
              className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {translatingAgain ? <Loader2 size={13} className="animate-spin" /> : <Languages size={13} />} Translate again with these notes
            </button>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <EngineReferenceNotice kept="series-notes" newTab className="mb-3" />
          <p className="mb-4 text-xs text-gray-500">
            Given to the language model with every page of this series, as reference. DeepL, Sugoi and the built-in model
            don't use them.
          </p>
          {draft ? <SeriesNotesForm seriesId={seriesId} draft={draft} setDraft={setDraft} fileStem={seriesTitle} compact /> : <NotesLoading error={notesQ.error} />}
        </div>
      </div>
    </div>,
    document.body,
  );
}
