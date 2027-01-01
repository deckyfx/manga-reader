import { useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronDown } from "lucide-react";
import { StatusBadge } from "../../components/StatusBadge";

/** The pipeline's stages in the order they run, with the names a list shows. */
const ORDER = ["detect", "ocr", "translate", "clean_text", "clean_sfx", "render"] as const;
const LABELS: Record<string, string> = { detect: "detect", ocr: "read", translate: "translate", clean_text: "clean text", clean_sfx: "clean SFX", render: "render" };

interface StageRow {
  stage: string;
  status: string;
  error: string | null;
  updated_at: string;
}

/**
 * A page's stages in little room: one badge while every stage is fresh, else only the stages that want attention (out
 * of date, failed) with a count of the rest. Pressing it lists what is folded away: every stage behind the one badge,
 * the fresh ones behind the count — never again a stage already shown. With nothing folded there is nothing to open.
 */
export function StageSummary({ stages }: { stages: readonly StageRow[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const ordered = [...stages].sort((a, b) => rank(a.stage) - rank(b.stage));
  const attention = ordered.filter((s) => s.status !== "fresh");
  const fresh = ordered.length - attention.length;
  /** What the badges don't show: all of it behind the one "stages" badge, else the fresh stages behind their count. */
  const folded = attention.length === 0 ? ordered : ordered.filter((s) => s.status === "fresh");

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

  if (ordered.length === 0) return null;
  const foldable = folded.length > 0;
  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => foldable && setOpen((v) => !v)}
        aria-expanded={foldable ? open : undefined}
        title={ordered.map((s) => `${LABELS[s.stage] ?? s.stage}: ${s.status}${s.error ? ` (${s.error})` : ""}`).join(" · ")}
        // A click here isn't a text selection: without this, a double click highlighted the badges
        className={`flex select-none items-center gap-1.5 rounded-full ${foldable ? "" : "cursor-default"}`}
      >
        {attention.length === 0 ? (
          <span className="flex items-center gap-1 rounded-full bg-emerald-900/60 px-2 py-0.5 text-xs font-medium text-emerald-300">
            <CheckCircle2 size={12} /> stages
          </span>
        ) : (
          <>
            {attention.map((s) => <StatusBadge key={s.stage} status={s.status} label={LABELS[s.stage] ?? s.stage} />)}
            {fresh > 0 && <span className="text-xs text-gray-500">+{fresh} fresh</span>}
          </>
        )}
        {foldable && <ChevronDown size={12} className={`text-gray-500 transition-transform ${open ? "rotate-180" : ""}`} />}
      </button>
      {open && foldable && (
        <ul className="absolute left-0 top-full z-30 mt-1 w-56 space-y-1 rounded-lg border border-gray-700 bg-gray-900 p-2 shadow-xl">
          {folded.map((s) => (
            <li key={s.stage} className="flex items-center justify-between gap-2 text-xs" title={s.error ?? `Last run ${s.updated_at}`}>
              <span className="text-gray-300">{LABELS[s.stage] ?? s.stage}</span>
              <StatusBadge status={s.status} />
            </li>
          ))}
          {folded.some((s) => s.error) && (
            <li className="border-t border-gray-800 pt-1 text-[11px] text-red-300">
              {folded.filter((s) => s.error).map((s) => `${LABELS[s.stage] ?? s.stage}: ${s.error}`).join(" · ")}
            </li>
          )}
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
