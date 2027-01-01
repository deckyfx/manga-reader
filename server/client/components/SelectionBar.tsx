import { Archive, CheckSquare, Loader2, RotateCcw, Send, X } from "lucide-react";

/** An action on the picked pages that only some lists offer (publish, run again). */
export interface PickedAction {
  onSelect: () => void;
  /** Why it can't be done now; the button is disabled and says so. */
  unavailable?: string | null;
  pending?: boolean;
  /** How many of the picked pages it would act on, when that isn't all of them (shown on the button). */
  count?: number;
}

interface SelectionBarProps {
  /** How many are picked, out of how many shown. */
  count: number;
  total: number;
  onSelectAll: () => void;
  onFinalize: () => void;
  onCancel: () => void;
  /** Publish the picked pages that have something new for readers. Safe: drawn in blue. */
  publish?: PickedAction;
  /** Start the picked pages over from their originals (asks first). */
  rerun?: PickedAction;
}

/**
 * What can be done with the picked pages, shown above a grid in selection mode. Colours say what is at stake: blue is
 * safe (publishing), yellow deletes working files but keeps what readers get (finalizing), red is for deleting.
 */
export function SelectionBar({ count, total, onSelectAll, onFinalize, onCancel, publish, rerun }: SelectionBarProps) {
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-indigo-900/60 bg-indigo-950/40 px-4 py-2 text-sm">
      <span className="text-gray-300">
        {count} of {total} picked
      </span>
      <button
        onClick={onSelectAll}
        disabled={count === total}
        className="flex items-center gap-1.5 text-xs text-indigo-300 hover:text-indigo-200 disabled:opacity-40"
      >
        <CheckSquare size={13} /> All
      </button>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {publish && (
          <button
            onClick={publish.onSelect}
            disabled={count === 0 || !!publish.unavailable || publish.pending}
            title={publish.unavailable ?? "Send the picked pages' latest burn to readers (those with something new)"}
            className="flex items-center gap-2 rounded-lg bg-blue-600 px-3 py-1 text-sm font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
          >
            {publish.pending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
            Publish{publish.count !== undefined && publish.count !== count ? ` ${publish.count}` : ""}
          </button>
        )}
        {rerun && (
          <button
            onClick={rerun.onSelect}
            disabled={count === 0 || !!rerun.unavailable || rerun.pending}
            title={rerun.unavailable ?? "Run the picked pages again from their originals, replacing regions, edited text and styles (locked pages are left as they are)"}
            className="flex items-center gap-2 rounded-lg border border-gray-700 px-3 py-1 text-sm text-gray-200 transition-colors hover:bg-gray-800 disabled:opacity-40"
          >
            {rerun.pending ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
            Re-run…
          </button>
        )}
        <button
          onClick={onFinalize}
          disabled={count === 0}
          title="Finalize: delete the working files (regions, masks, cleaned passes, history) and keep only the final image readers get. With the original kept the page can be redone later"
          className="flex items-center gap-2 rounded-lg border border-amber-600/70 px-3 py-1 text-sm text-amber-300 transition-colors hover:bg-amber-900/30 disabled:opacity-40"
        >
          <Archive size={14} /> Finalize…
        </button>
      </div>
      <button onClick={onCancel} aria-label="Stop picking pages" className="rounded-lg p-1 text-gray-400 hover:bg-gray-800 hover:text-gray-50">
        <X size={16} />
      </button>
    </div>
  );
}
