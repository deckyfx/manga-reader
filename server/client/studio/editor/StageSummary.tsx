import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { pageStatus, StatusBadge } from "../../components/StatusBadge";

/** At most this many chips are shown; the rest are folded behind a count. */
const SHOWN_MAX = 2;

/** The pipeline's stages in the order they run, with the names a list shows. */
const ORDER = ["detect", "ocr", "translate", "clean_text", "clean_sfx", "render"] as const;
const LABELS: Record<string, string> = { detect: "detect", ocr: "read", translate: "translate", clean_text: "clean text", clean_sfx: "clean SFX", render: "render" };

interface StageRow {
  stage: string;
  status: string;
  error: string | null;
  updated_at: string;
}

/** What the page is, as far as its chips say: its state, whether readers have its latest burn, and its stages. */
interface PageFacts {
  status: string;
  has_result: boolean;
  locked: boolean;
  published: boolean;
  has_edits: boolean;
  revision: number;
}

/** One thing the strip can show: as a chip, or as a row of the folded list. */
interface StatusItem {
  key: string;
  /** What it is, in the folded list ("page", "readers", a stage's name). */
  name: string;
  /** What its chip says, and its badge in the list. */
  value: string;
  /** The badge colour (see StatusBadge). */
  tone: string;
  /** How much it wants to be seen: higher first; 0 is calm, and only shown when nothing else wants attention. */
  weight: number;
  title: string;
  /** Why it failed, for a failed stage: listed when the strip is opened, whether it is a chip or folded. */
  error?: string | null;
}

/** The page's chips in the order they are read: its state, then readers, then the stages in pipeline order. */
function statusItems(page: PageFacts, stages: readonly StageRow[]): StatusItem[] {
  const state = pageStatus(page);
  const items: StatusItem[] = [{
    key: "page",
    name: "page",
    value: state,
    tone: state,
    weight: { error: 5, running: 4, queued: 4, locked: 3, raw: 2 }[state] ?? 0,
    title: state === "locked" ? "Locked: nothing changes it, no run and no edit, until it is unlocked" : `The page is ${state}`,
  }];
  items.push(page.has_edits
    ? {
      key: "readers",
      name: "readers",
      value: page.published ? "edited since publish" : "unpublished",
      tone: "stale",
      weight: 2,
      title: page.published
        ? "Burned since the last publish — readers still get the published version until you publish again"
        : "This page has never been published, so nobody is reading it yet",
    }
    : {
      key: "readers",
      name: "readers",
      value: page.published ? `rev ${page.revision}` : "not published",
      tone: page.published ? "fresh" : "queued",
      weight: 0,
      title: page.published ? "Readers are seeing this revision" : "Not published yet",
    });
  for (const s of [...stages].sort((a, b) => rank(a.stage) - rank(b.stage))) {
    items.push({
      key: `stage:${s.stage}`,
      name: LABELS[s.stage] ?? s.stage,
      value: s.status,
      tone: s.status,
      weight: s.status === "error" ? 4 : s.status === "fresh" ? 0 : 1,
      title: s.error ?? `${LABELS[s.stage] ?? s.stage}: ${s.status}, last run ${s.updated_at}`,
      error: s.error,
    });
  }
  return items;
}

/**
 * A page's state, publish state and stages in little room: at most two chips, the ones that most want attention
 * (a failure, a run going, a lock, unpublished work, a stage out of date), else the page's state alone; the rest are
 * folded behind a count. Pressing it lists what is folded away — never again a chip already shown.
 */
export function StageSummary({ page, stages }: { page: PageFacts; stages: readonly StageRow[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const items = statusItems(page, stages);
  // Most wanting attention first; an equal weight keeps reading order (the sort is stable)
  const wanting = items.filter((item) => item.weight > 0).sort((a, b) => b.weight - a.weight);
  const shown = wanting.length > 0 ? wanting.slice(0, SHOWN_MAX) : items.slice(0, 1);
  const folded = items.filter((item) => !shown.includes(item));
  const foldedWanting = folded.some((item) => item.weight > 0);
  // Why stages failed is read in the list, not only in a tooltip (which keyboard and touch don't reach)
  const failures = items.filter((item) => item.error);
  const foldable = folded.length > 0 || failures.length > 0;

  // A press anywhere else, or Escape, closes the list
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => foldable && setOpen((v) => !v)}
        aria-expanded={foldable ? open : undefined}
        title={items.map((item) => `${item.name}: ${item.value}`).join(" · ")}
        // A click here isn't a text selection: without this, a double click highlighted the chips
        className={`flex select-none items-center gap-1.5 rounded-full ${foldable ? "" : "cursor-default"}`}
      >
        {shown.map((item) => (
          <span key={item.key} title={item.title}>
            <StatusBadge status={item.tone} label={item.key.startsWith("stage:") ? item.name : item.value} />
          </span>
        ))}
        {folded.length > 0 && (
          <span className={`text-xs ${foldedWanting ? "text-amber-400" : "text-gray-500"}`}>+{folded.length}</span>
        )}
        {foldable && <ChevronDown size={12} className={`text-gray-500 transition-transform ${open ? "rotate-180" : ""}`} />}
      </button>
      {open && foldable && (
        <ul className="absolute left-0 top-full z-30 mt-1 w-60 space-y-1 rounded-lg border border-gray-700 bg-gray-900 p-2 shadow-xl">
          {folded.map((item) => (
            <li key={item.key} className="flex items-center justify-between gap-2 text-xs" title={item.title}>
              <span className="text-gray-300">{item.name}</span>
              <StatusBadge status={item.tone} label={item.value} />
            </li>
          ))}
          {failures.map((item) => (
            <li key={`error:${item.key}`} className={`text-[11px] text-red-300 ${folded.length > 0 ? "border-t border-gray-800 pt-1" : ""}`}>
              {item.name}: {item.error}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Where a stage comes in the pipeline; an unknown one last. */
function rank(stage: string): number {
  const at = (ORDER as readonly string[]).indexOf(stage);
  return at < 0 ? ORDER.length : at;
}
