import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Eraser, FolderMinus, Loader2, RotateCcw, Trash2 } from "lucide-react";
import { deletePage, resetPage, rollbackPage, unfilePage } from "../api";
import { forgetPage, type Restore } from "../lib/optimistic";
import { Modal } from "./Modal";

interface DiscardPageDialogProps {
  page: {
    id: string;
    revision: number;
    published?: boolean;
    has_edits?: boolean;
    /** It has a finished image: there is work on it to discard. */
    has_result?: boolean;
    /** Finalized: its work is gone already, and "Redo" is its way back. */
    finalized?: boolean;
    /** Locked: nothing changes it, so its edits can't be rolled back until it is unlocked. */
    locked?: boolean;
    /** Whether there is work on it to discard, when the caller knows better than a result's being there (regions, stages). */
    worked?: boolean;
    location?: { chapter_title: string; series_title: string; index: number; total: number } | null;
  };
  onClose: () => void;
  /** `deleted` tells the caller the page is gone, so it can navigate away instead of refetching it. */
  onDone: (outcome: { deleted: boolean; reset?: boolean }) => void;
  /** Runs the reset after what the canvas was still doing, when there is a canvas: a region queued before it lands first. */
  inCanvasTurn?: <T>(task: () => Promise<T>) => Promise<T>;
}

/**
 * What "discard" means depends on where the page lives. A page with work on it can have just the work discarded, going
 * back to its untouched original; otherwise a draft in the Inbox is simply deleted. A page inside a chapter is part of
 * what people read, so the choice is spelled out: drop the unpublished edits, discard the work, take the page out of the
 * chapter, or delete it and its images for good.
 */
export function DiscardPageDialog({ page, onClose, onDone, inCanvasTurn }: DiscardPageDialogProps) {
  const qc = useQueryClient();
  const filed = page.location ?? null;

  const refresh = (deleted: boolean) => {
    void qc.invalidateQueries({ queryKey: ["studio-pages"] });
    void qc.invalidateQueries({ queryKey: ["inbox"] });
    if (filed) void qc.invalidateQueries({ queryKey: ["chapter"] });
    if (!deleted) {
      void qc.invalidateQueries({ queryKey: ["page", page.id] });
      void qc.invalidateQueries({ queryKey: ["studio-page", page.id] });
      for (const key of ["workspace", "workspaces"]) void qc.invalidateQueries({ queryKey: [key] });
    }
    onDone({ deleted });
  };

  const rollbackM = useMutation({ mutationFn: () => rollbackPage(page.id, page.revision), onSuccess: () => refresh(false) });
  const unfileM = useMutation({ mutationFn: () => unfilePage(page.id), onSuccess: () => refresh(false) });
  const resetM = useMutation({
    mutationFn: () => (inCanvasTurn ? inCanvasTurn(() => resetPage(page.id)) : resetPage(page.id)),
    onSuccess: () => {
      refresh(false);
      // Said apart from the other outcomes: the editor shows the original again and forgets what undo could bring back
      onDone({ deleted: false, reset: true });
    },
  });
  const deleteM = useMutation({
    mutationFn: () => deletePage(page.id, filed !== null),
    // Gone from every list at once rather than after the next fetch; put back if the server refuses
    onMutate: async (): Promise<Restore> => {
      // Every list forgetPage edits: a fetch still landing would put the page back
      await qc.cancelQueries({ queryKey: ["studio-pages"] });
      await qc.cancelQueries({ queryKey: ["inbox"] });
      await qc.cancelQueries({ queryKey: ["workspace"] });
      return forgetPage(qc, page.id);
    },
    onError: (_error, _vars, restore) => restore?.(),
    onSuccess: () => {
      for (const key of ["workspace", "workspaces"]) void qc.invalidateQueries({ queryKey: [key] });
      refresh(true);
    },
  });
  const busy = rollbackM.isPending || unfileM.isPending || resetM.isPending || deleteM.isPending;
  const error = rollbackM.error ?? unfileM.error ?? resetM.error ?? deleteM.error;
  const worked = (page.worked ?? page.has_result === true) && page.finalized !== true;
  const resetChoice = (
    <Choice
      icon={<Eraser size={16} />}
      title="Discard the work"
      description={filed
        ? "The page goes back to its untouched original, to be translated again. Readers keep the published version until the next publish."
        : "The page goes back to its untouched original, to be translated again: regions, text, cleaning and lettering are deleted."}
      pending={resetM.isPending}
      disabled={busy}
      onClick={() => resetM.mutate()}
    />
  );

  if (!filed && worked) {
    return (
      <Modal title="Discard this page?" onClose={onClose}>
        <div className="space-y-2">
          {resetChoice}
          <Choice
            icon={<Trash2 size={16} />}
            title="Delete the page"
            description="Its translation, edits, publish history and all its images are deleted. This can't be undone."
            danger
            pending={deleteM.isPending}
            disabled={busy}
            onClick={() => deleteM.mutate()}
          />
        </div>
        {error && <p className="mt-3 text-sm text-red-400">{error.message}</p>}
      </Modal>
    );
  }

  if (!filed) {
    return (
      <Modal
        title="Discard this page?"
        onClose={onClose}
        footer={
          <>
            <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800">Cancel</button>
            <button
              onClick={() => deleteM.mutate()}
              disabled={busy}
              className="flex items-center gap-2 rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-500 disabled:opacity-50"
            >
              {deleteM.isPending ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
              Discard page
            </button>
          </>
        }
      >
        <p className="text-sm text-gray-400">Its translation, edits, publish history and all its images are deleted. This can't be undone.</p>
        {error && <p className="mt-3 text-sm text-red-400">{error.message}</p>}
      </Modal>
    );
  }

  return (
    <Modal title={`This page is page ${filed.index} of ${filed.chapter_title}`} onClose={onClose}>
      <p className="text-sm text-gray-400">
        It belongs to {filed.series_title}, so people reading the chapter would notice it go. What would you like to do?
      </p>
      <div className="mt-4 space-y-2">
        {page.published && page.has_edits && !page.locked && (
          <Choice
            icon={<RotateCcw size={16} />}
            title="Discard the edits"
            description="Puts the published version back as the working image. Readers see no change — they already have it."
            pending={rollbackM.isPending}
            disabled={busy}
            onClick={() => rollbackM.mutate()}
          />
        )}
        {worked && resetChoice}
        <Choice
          icon={<FolderMinus size={16} />}
          title="Remove from the chapter"
          description="The page and all its images survive and return to the Inbox; the chapter loses this page."
          pending={unfileM.isPending}
          disabled={busy}
          onClick={() => unfileM.mutate()}
        />
        <Choice
          icon={<Trash2 size={16} />}
          title="Delete the page and its images"
          description="The page leaves the chapter and everything it holds is deleted. This can't be undone."
          danger
          pending={deleteM.isPending}
          disabled={busy}
          onClick={() => deleteM.mutate()}
        />
      </div>
      {error && <p className="mt-3 text-sm text-red-400">{error.message}</p>}
    </Modal>
  );
}

function Choice({ icon, title, description, onClick, pending, disabled, danger }: {
  icon: React.ReactNode;
  title: string;
  description: string;
  onClick: () => void;
  pending: boolean;
  disabled: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors disabled:opacity-50 ${
        danger ? "border-red-900/60 bg-red-950/20 hover:border-red-500" : "border-gray-800 bg-gray-950 hover:border-indigo-500"
      }`}
    >
      <span className={`mt-0.5 ${danger ? "text-red-300" : "text-gray-400"}`}>{pending ? <Loader2 size={16} className="animate-spin" /> : icon}</span>
      <span className="min-w-0">
        <span className="block text-sm font-medium text-gray-100">{title}</span>
        <span className="block text-xs text-gray-400">{description}</span>
      </span>
    </button>
  );
}
