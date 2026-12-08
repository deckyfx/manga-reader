import { useState } from "react";
import { Link, useLocation } from "react-router";
import { useMutation } from "@tanstack/react-query";
import { Flag, Loader2, X } from "lucide-react";
import { ApiError, reportLine, type ReaderBubble } from "../api";
import { useAuth } from "../auth/AuthProvider";
import { toast } from "../components/Toast";
import type { Point } from "./layout";

/** Mirrors the server's limit (REPORT_NOTE_MAX), so the box stops where the server would refuse. */
const NOTE_MAX = 500;

interface BubblePopoverProps {
  pageId: string;
  /** The publish the bubble is of: a report is about that text, and refused once the page has been published again. */
  revision: number;
  bubble: ReaderBubble;
  /** Where the bubble was tapped, on the view. */
  at: Point;
  /** The tap was in the lower half of the view: open above it rather than below, so the card stays on screen. */
  above: boolean;
  onClose: () => void;
  /** The page was published again since its bubbles were fetched: they are out of date. */
  onStale: () => void;
}

/**
 * A tapped bubble in study mode: its Japanese as real text — selectable, and readable by a dictionary extension such
 * as Yomitan — with the English beside it, and a way for a signed-in reader to say the line is wrong.
 */
export function BubblePopover({ pageId, revision, bubble, at, above, onClose, onStale }: BubblePopoverProps) {
  const { account } = useAuth();
  const location = useLocation();
  const [reporting, setReporting] = useState(false);
  const [note, setNote] = useState("");
  const reportM = useMutation({
    mutationFn: () => reportLine({ page_id: pageId, place: bubble.place, revision, note: note.trim() || null }),
    onSuccess: () => {
      toast.success("Thanks — the line is with whoever translates this series");
      setReporting(false);
      setNote("");
    },
    onError: (error: Error) => {
      toast.error(error.message);
      // The text on screen is not what the page says any more: show what it does, and let them look again
      if (error instanceof ApiError && error.status === 409 && /published again/.test(error.message)) onStale();
    },
  });

  return (
    <div
      role="dialog"
      aria-label={`Line ${bubble.place}`}
      className="absolute z-20 w-[min(28rem,calc(100%-1rem))] select-text rounded-lg border border-gray-700 bg-gray-900/95 p-3 text-gray-100 shadow-xl backdrop-blur"
      style={{
        // Centred on the tap, kept inside the view
        left: `clamp(0.5rem, calc(${at.x}px - min(14rem, 50% - 0.5rem)), calc(100% - min(28rem, 100% - 1rem) - 0.5rem))`,
        ...(above ? { bottom: `calc(100% - ${Math.round(at.y - 12)}px)` } : { top: Math.round(at.y + 12) }),
      }}
    >
      <div className="mb-2 flex items-center gap-2 text-xs text-gray-500">
        <span>Line {bubble.place}</span>
        <button onClick={onClose} aria-label="Close" title="Close (Esc)" className="ml-auto rounded p-0.5 hover:bg-gray-800 hover:text-gray-200">
          <X size={14} />
        </button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <p lang="ja" className="whitespace-pre-wrap text-lg leading-relaxed">{bubble.ja}</p>
        <p lang="en" className={`whitespace-pre-wrap text-sm leading-relaxed ${bubble.en ? "text-gray-300" : "italic text-gray-500"}`}>
          {bubble.en ?? "Not translated"}
        </p>
      </div>

      <div className="mt-3 border-t border-gray-800 pt-2 text-xs">
        {!account ? (
          <Link to={`/login?next=${encodeURIComponent(location.pathname)}`} className="text-indigo-300 hover:text-indigo-200">
            Sign in to say this line is wrong
          </Link>
        ) : !reporting ? (
          <button onClick={() => setReporting(true)} className="flex items-center gap-1.5 text-gray-400 hover:text-gray-100">
            <Flag size={12} /> This line is wrong
          </button>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              reportM.mutate();
            }}
            className="space-y-2"
          >
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={NOTE_MAX}
              rows={2}
              autoFocus
              placeholder="What's wrong with it? (optional)"
              aria-label="What's wrong with it"
              className="w-full resize-none rounded border border-gray-700 bg-gray-950 px-2 py-1 text-sm text-gray-100"
            />
            <div className="flex items-center gap-2">
              <button type="submit" disabled={reportM.isPending} className="flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-white hover:bg-indigo-500 disabled:opacity-50">
                {reportM.isPending && <Loader2 size={12} className="animate-spin" />} Send
              </button>
              <button type="button" onClick={() => setReporting(false)} className="rounded-md px-2 py-1 text-gray-400 hover:bg-gray-800">
                Cancel
              </button>
              <span className="ml-auto text-gray-600 tabular-nums">{note.length}/{NOTE_MAX}</span>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
