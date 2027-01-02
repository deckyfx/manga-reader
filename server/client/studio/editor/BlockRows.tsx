/**
 * The page editor's block list: one read-only row per block, which opens the block window (BlockWindow.tsx), and the
 * pieces of a block's editing the window uses (its cleaning switch, a change of kind, "Read, translate, clean"). Split
 * out of pages/StudioPageEditor.tsx.
 */
import { useEffect, useRef, type MouseEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, EyeOff, Languages, PencilLine, TriangleAlert } from "lucide-react";
import { runStage, type CheckIssue, type NamedStyle, type StudioBlock, type StudioPageDetail } from "../../api";
import { Toggle } from "../../components/Toggle";
import { isTyping } from "../canvas/config";
import { useSaveBlock } from "./block-save";
import { rowChips, rowMarkers, type RowMarker } from "./block-list";
import type { TextDraft } from "./text-drafts";

/**
 * A click on a block's card: Shift or Ctrl (⌘) adds it to the blocks chosen together, or takes it out; a plain click
 * selects it alone. Not a click in one of its fields, where Shift-click selects text.
 */
export function cardClick(onSelect: () => void, onPick: () => void) {
  return (e: MouseEvent) => {
    if (isTyping(e.target)) return;
    if (e.shiftKey || e.ctrlKey || e.metaKey) onPick();
    else onSelect();
  };
}

/** "Read, translate, clean" as the page editor runs it, for one block at a time: every run cleans the page's whole text. */
export interface QuickClean {
  /** Reads the block again, translates it and cleans the page's text, once every save waiting is in. */
  run: (blockId: number) => void;
  /** Whether one can't start now: one is running or waiting for saves, or the page is being cleaned. */
  busy: boolean;
  /** The block one is running on, or null. */
  running: number | null;
}

/** What a "Read, translate, clean" came to: the page as it ended, what to say, and whether every step ran. */
export interface QuickCleanResult {
  detail: StudioPageDetail;
  said: string;
  complete: boolean;
}

/**
 * Reads block `blockId` again, translates it, then cleans the page's text, as its OCR and Translate buttons and the
 * page's Clean text would one after another. Each step's page goes to `onStep` as it comes, so the editor follows along;
 * the first step that fails stops the rest and throws, saying which it was. A block that reads as nothing (reading then
 * leaves it out of cleaning) or that somebody left out has nothing to translate or clean, and stops there too.
 */
export async function readTranslateClean(pageId: string, blockId: number, onStep: (detail: StudioPageDetail) => void): Promise<QuickCleanResult> {
  const step = async (failure: string, run: () => Promise<StudioPageDetail>): Promise<StudioPageDetail> => {
    let detail: StudioPageDetail;
    try {
      detail = await run();
    } catch (err) {
      throw new Error(`${failure}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    onStep(detail);
    return detail;
  };
  const read = await step(`Reading #${blockId} failed`, () => runStage(pageId, "ocr", [blockId]));
  const block = read.blocks.find((b) => b.id === blockId);
  if (block?.kind !== "text") throw new Error(`#${blockId} is no longer a text block`);
  if (!(block.source_text ?? "").trim() || !block.include) {
    const why = (block.source_text ?? "").trim() ? "is left out of cleaning (tick its clean first)" : "reads as no text";
    return { detail: read, complete: false, said: `#${blockId} ${why}, so it was neither translated nor cleaned` };
  }
  await step(`Translating #${blockId} failed`, () => runStage(pageId, "translate", [blockId]));
  const cleaned = await step("Cleaning the page's text failed", () => runStage(pageId, "clean_text"));
  // Cleaning the text again removes the SFX pass built on it, which the page menu then asks for again
  const sfxDue = cleaned.stages.some((stage) => stage.stage === "clean_sfx" && stage.status === "stale");
  return { detail: cleaned, complete: true, said: `#${blockId} read, translated and cleaned${sfxDue ? " · Clean SFX is due again" : ""}` };
}

/** Saves a block's new kind (see the block PATCH's `kind`) as a step Undo takes back. */
export function useKindChange(pageId: string, block: StudioBlock, onChanged: (detail: StudioPageDetail) => void) {
  const saveBlock = useSaveBlock(pageId);
  return useMutation({
    mutationFn: (kind: "text" | "sfx") => saveBlock(block.id, { kind }, { label: kind === "text" ? "Make it text" : "Make it a sound effect" }),
    onSuccess: onChanged,
  });
}

/** Whether the clean pass removes a block; saved right away (the server marks the clean stages stale). */
export function IncludeToggle({ pageId, block, disabled, onChanged, trackSave, title, label = "clean" }: {
  pageId: string;
  block: StudioBlock;
  disabled: boolean;
  onChanged: (detail: StudioPageDetail) => void;
  /** Registers the save so Clean text / Clean SFX wait for it and clean with the new setting. */
  trackSave: (save: Promise<unknown>) => void;
  title: string;
  /** What the switch says beside it. */
  label?: string;
}) {
  const saveBlock = useSaveBlock(pageId);
  const includeM = useMutation({
    mutationFn: (include: boolean) =>
      saveBlock(block.id, { include }, { label: include ? "Clean the region" : "Leave the region uncleaned" }),
    onSuccess: onChanged,
  });
  const checked = includeM.isPending && includeM.variables !== undefined ? includeM.variables : block.include;
  return (
    <Toggle
      size="sm"
      checked={checked}
      disabled={disabled || includeM.isPending}
      onChange={(include) => trackSave(includeM.mutateAsync(include))}
      title={includeM.error ? includeM.error.message : title}
      className="gap-1 text-gray-400"
    >
      <span className={includeM.error ? "text-red-400" : undefined}>{label}</span>
    </Toggle>
  );
}


/** How a row names an orientation chosen for its block. */
const ORIENTATION_CHIPS = { horizontal: "across", sideways: "sideways", stacked: "stacked" } as const;

/** One marker on a row: an icon with what it means said in words (visible or for a screen reader) and in its title. */
function Marker({ marker }: { marker: RowMarker }) {
  switch (marker.kind) {
    case "unsaved":
      return <span className="text-amber-400" title="Typed in the block window and not saved yet">unsaved</span>;
    case "conflict":
      return <span className="text-red-400" title="Its text changed on the page while yours was unsaved: open it to choose">changed</span>;
    case "checks":
      return (
        <span className="flex items-center gap-0.5 text-amber-300" title={`${marker.count} check${marker.count === 1 ? "" : "s"} open on this block`}>
          <TriangleAlert size={11} aria-hidden />{marker.count}<span className="sr-only"> to check</span>
        </span>
      );
    case "translate":
      return <span className="text-amber-300" title="Its text changed since it was translated"><Languages size={11} aria-hidden /><span className="sr-only">translate again</span></span>;
    case "excluded":
      return <span className="text-gray-500" title="Left out of cleaning: its lettering stays on the page"><EyeOff size={11} aria-hidden /><span className="sr-only">not cleaned</span></span>;
    case "by-hand": {
      const what = marker.fields === "both" ? "Its text and translation were" : marker.fields === "source" ? "Its text was" : "Its translation was";
      return <span className="text-gray-400" title={`${what} written by a person: kept until this block is run again, or the page starts over`}><PencilLine size={11} aria-hidden /><span className="sr-only">by hand</span></span>;
    }
    case "confirmed":
      return <span className="text-emerald-400" title="Confirmed in the script; changing its text takes that back"><CheckCircle2 size={11} aria-hidden /><span className="sr-only">confirmed</span></span>;
  }
}

/**
 * One block in the side panel, to read, not to edit: its number, its Japanese and English (two lines each), its named
 * style and orientation, and its markers. A click opens the block window on it; Shift or Ctrl (⌘) adds it to the blocks
 * chosen together instead. What it shows is the block as shown everywhere, typed text included.
 */
export function BlockRow({ block, styles, draft, checks, selected, picked, onOpen, onPick }: {
  block: StudioBlock;
  styles: readonly NamedStyle[];
  draft: TextDraft | undefined;
  checks: readonly CheckIssue[];
  /** Selected (on the canvas, or in the window): highlighted and scrolled into view. */
  selected: boolean;
  /** One of several blocks chosen together. */
  picked: boolean;
  onOpen: () => void;
  onPick: () => void;
}) {
  const rowRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (selected) rowRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selected]);
  const sfx = block.kind !== "text";
  const chips = rowChips(block, styles);
  const markers = rowMarkers(block, { draft, checks });
  const source = (block.source_text ?? "").trim();
  const translation = (block.translated_text ?? "").trim();
  const border = selected ? (sfx ? "border-orange-400" : "border-sky-400") : picked ? "border-amber-300" : "border-gray-800 hover:border-gray-700";
  return (
    <button
      ref={rowRef}
      type="button"
      onClick={cardClick(onOpen, onPick)}
      aria-current={selected || undefined}
      title="Open in the block window (Shift- or Ctrl-click to choose several)"
      className={`block w-full space-y-0.5 rounded-lg border bg-gray-900 px-2.5 py-1.5 text-left text-xs transition-colors ${border}`}
    >
      <span className="flex items-center gap-1.5">
        <span className={`font-semibold tabular-nums ${sfx ? "text-orange-400" : "text-sky-400"}`}>#{block.id}</span>
        {chips.style && <span className="truncate rounded bg-sky-900/40 px-1 text-[10px] text-sky-200" title="Its named style">{chips.style}</span>}
        {chips.custom && <span className="rounded bg-violet-900/40 px-1 text-[10px] text-violet-200" title={chips.style ? "Its own look over the style" : "Its own look"}>custom</span>}
        {chips.orientation && <span className="rounded bg-gray-800 px-1 text-[10px] text-gray-300" title="Its orientation">{ORIENTATION_CHIPS[chips.orientation]}</span>}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {markers.map((marker) => <Marker key={marker.kind} marker={marker} />)}
        </span>
      </span>
      {sfx ? (
        <span className={`block line-clamp-2 ${translation ? "text-gray-200" : "text-gray-600"}`}>{translation || `Sound effect · ${block.w}×${block.h}`}</span>
      ) : (
        <>
          <span className={`block line-clamp-2 ${source ? "text-gray-500" : "italic text-gray-600"}`} lang="ja">{source || "nothing read"}</span>
          <span className={`block line-clamp-2 ${translation ? "text-gray-100" : "italic text-gray-600"}`}>{translation || "no translation"}</span>
        </>
      )}
    </button>
  );
}
