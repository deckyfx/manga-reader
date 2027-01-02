/**
 * The page editor's block list: a text block's editor, a sound effect's row, whether each is cleaned, and what each
 * is waiting for. Split out of pages/StudioPageEditor.tsx.
 */
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { BookMarked, BookOpen, CheckCircle2, Languages, Loader2, Megaphone, PencilLine, ScanText, Trash2, TriangleAlert, Type, WandSparkles } from "lucide-react";
import { runStage, type TextStyle, type StudioBlock, type StudioPageDetail } from "../../api";
import { Toggle } from "../../components/Toggle";
import { ExplainPanel } from "../../components/ExplainPanel";
import { isTyping } from "../canvas/config";
import { useSaveBlock } from "./block-save";
import { StyleEditor, IconButton } from "./StyleEditor";
import { useGlossaryTarget } from "./AddToGlossary";
import { MarkupTools } from "./MarkupTools";
import { stripRichText } from "../../../src/shared/rich-text";
import { CLEANED_BY, INK_LEFT } from "../../../src/shared/page-checks";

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

/** A textarea that saves when it loses focus, and follows the server value when that changes. */
export function useSavedText(saved: string) {
  const [text, setText] = useState(saved);
  const previous = useRef(saved);
  useEffect(() => {
    // The server's new value replaces the draft only while the draft is still the old value, or is the new one: text
    // changed since the save went (a markup button pressed while it was on its way) stays, to be saved next. The old
    // value is taken now, not when the update runs, which may be after the ref has moved on
    const before = previous.current;
    setText((current) => (current === before || current === saved ? saved : current));
    previous.current = saved;
  }, [saved]);
  return { text, setText, dirty: text !== saved };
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
function useKindChange(pageId: string, block: StudioBlock, onChanged: (detail: StudioPageDetail) => void) {
  const saveBlock = useSaveBlock(pageId);
  return useMutation({
    mutationFn: (kind: "text" | "sfx") => saveBlock(block.id, { kind }, { label: kind === "text" ? "Make it text" : "Make it a sound effect" }),
    onSuccess: onChanged,
  });
}

/** One text block: editable source text and translation, plus per-block OCR and translation re-runs. */
export function BlockEditor({ pageId, block, disabled, onChanged, trackSave, afterSaves, queued, quick, selected, picked, onSelect, onPick, setBlockStyle, onDelete }: {
  pageId: string;
  block: StudioBlock;
  disabled: boolean;
  onChanged: (detail: StudioPageDetail) => void;
  /** Registers an in-flight save so page actions wait for it. */
  trackSave: (save: Promise<unknown>) => void;
  /** Runs the action once every pending save has succeeded; a second call with the same key while queued is ignored. */
  afterSaves: (key: string, action: () => void) => void;
  /** Keys of actions currently waiting on saves. */
  queued: ReadonlySet<string>;
  quick: QuickClean;
  /** Selected on the canvas: highlighted and scrolled into view. */
  selected: boolean;
  /** One of several blocks chosen together. */
  picked: boolean;
  onSelect: () => void;
  onPick: () => void;
  setBlockStyle: (blockId: number, style: TextStyle | null) => void;
  onDelete: () => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) cardRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selected]);
  const ocrKey = `block:${block.id}:ocr`;
  const translateKey = `block:${block.id}:translate`;
  const source = useSavedText(block.source_text ?? "");
  const translation = useSavedText(block.translated_text ?? "");
  const translationField = useRef<HTMLTextAreaElement>(null);
  /** The Japanese's words, explained under it; looked up only while shown. */
  const [explaining, setExplaining] = useState(false);
  const saveBlock = useSaveBlock(pageId);
  const saveM = useMutation({
    mutationFn: (text: { source_text: string } | { translated_text: string }) => "source_text" in text
      ? saveBlock(block.id, text, { label: "Edit source text" })
      : saveBlock(block.id, text, { label: "Edit translation" }),
    onSuccess: onChanged,
  });
  const runM = useMutation({
    mutationFn: (stage: "ocr" | "translate") => runStage(pageId, stage, [block.id]),
    onSuccess: onChanged,
  });
  const kindM = useKindChange(pageId, block, onChanged);
  const quickRunning = quick.running === block.id;
  // While its kind changes too: the answer replaces this row, and a draft typed meanwhile (saved only on blur) would go
  const locked = disabled || runM.isPending || quickRunning || kindM.isPending;
  const error = saveM.error ?? runM.error ?? kindM.error;

  return (
    <div
      ref={cardRef}
      onClick={cardClick(onSelect, onPick)}
      className={`bg-gray-900 border rounded-lg p-2.5 space-y-1.5 transition-colors ${selected ? "border-sky-400" : picked ? "border-amber-300" : "border-gray-800"}`}
    >
      <div className="flex items-center gap-2 text-xs">
        <span className="font-semibold text-sky-400">#{block.id}</span>
        <BlockNeeds block={block} />
        <ByHand block={block} />
        {block.confirmed && (
          <span className="flex items-center gap-1 text-emerald-400" title="Confirmed in the script; changing its text takes that back">
            <CheckCircle2 size={12} aria-hidden /> confirmed
          </span>
        )}
        {block.render && !block.render.fits && (
          <span className="flex items-center gap-1 text-amber-400" title="The text did not fit its area">
            <TriangleAlert size={12} /> overflow
          </span>
        )}
        {block.render && <span className="text-gray-500">{block.render.font_size}px</span>}
        {(saveM.isPending || runM.isPending || quickRunning || kindM.isPending) && <Loader2 size={12} className="animate-spin text-gray-500" />}
        {(source.dirty || translation.dirty) && !saveM.isPending && <span className="text-amber-400">unsaved</span>}
        <IncludeToggle pageId={pageId} block={block} disabled={locked} onChanged={onChanged} trackSave={trackSave} title="Remove this block's lettering when the text is cleaned" />
        <span className="ml-auto flex gap-1">
          <IconButton title="Read the text again (OCR)" disabled={locked || queued.has(ocrKey)} onClick={() => afterSaves(ocrKey, () => runM.mutate("ocr"))}>
            <ScanText size={13} />
          </IconButton>
          <IconButton title="Translate again" disabled={locked || queued.has(translateKey) || !source.text.trim()} onClick={() => afterSaves(translateKey, () => runM.mutate("translate"))}>
            <Languages size={13} />
          </IconButton>
          <IconButton title="Read, translate, clean: read this block again, translate it, then clean the page's text" disabled={locked || quick.busy} onClick={() => quick.run(block.id)}>
            <WandSparkles size={13} />
          </IconButton>
          <IconButton title={explaining ? "Hide what the words mean" : "Explain the Japanese: what its words mean"} disabled={!(block.source_text ?? "").trim()} onClick={() => setExplaining(!explaining)}>
            <BookOpen size={13} />
          </IconButton>
          <AddToGlossaryButton cardRef={cardRef} sourceText={source.text} translatedText={translation.text} />
          <IconButton title="It's a sound effect: make it one (removed by Clean SFX, not read or translated; Ctrl+Z takes it back)" disabled={locked} onClick={() => void trackSave(kindM.mutateAsync("sfx"))}>
            <Megaphone size={13} />
          </IconButton>
          <IconButton title="Delete this region" disabled={locked} onClick={onDelete}>
            <Trash2 size={13} />
          </IconButton>
        </span>
      </div>
      <textarea
        value={source.text}
        disabled={locked}
        onChange={(e) => source.setText(e.target.value)}
        onBlur={() => source.dirty && trackSave(saveM.mutateAsync({ source_text: source.text }))}
        rows={Math.min(4, Math.max(1, Math.ceil(source.text.length / 20)))}
        placeholder="Source text"
        className="w-full resize-y bg-gray-950/60 border border-gray-800 rounded-md px-2 py-1 text-sm text-gray-400 focus:outline-none focus:border-indigo-500"
      />
      {/* The text as saved, not as typed: a lookup at every key would be one request a character */}
      {explaining && (block.source_text ?? "").trim() && <ExplainPanel text={block.source_text ?? ""} />}
      <textarea
        ref={translationField}
        value={translation.text}
        disabled={locked}
        onChange={(e) => translation.setText(e.target.value)}
        onBlur={() => translation.dirty && trackSave(saveM.mutateAsync({ translated_text: translation.text }))}
        rows={Math.min(6, Math.max(2, Math.ceil(translation.text.length / 40)))}
        placeholder="Translation"
        title="Enter starts a new line in the lettering; otherwise the text wraps to the bubble"
        className="w-full resize-y bg-gray-950 border border-gray-700 rounded-md px-2 py-1.5 text-sm focus:outline-none focus:border-indigo-500"
      />
      <MarkupTools field={translationField} disabled={locked} onChange={translation.setText} />
      <StyleEditor pageId={pageId} block={block} disabled={locked} onChanged={onChanged} trackSave={trackSave} setBlockStyle={setBlockStyle} />
      {error && <p className="text-xs text-red-400">{error.message}</p>}
    </div>
  );
}

/** Whether the clean pass removes a block; saved right away (the server marks the clean stages stale). */
export function IncludeToggle({ pageId, block, disabled, onChanged, trackSave, title }: {
  pageId: string;
  block: StudioBlock;
  disabled: boolean;
  onChanged: (detail: StudioPageDetail) => void;
  /** Registers the save so Clean text / Clean SFX wait for it and clean with the new setting. */
  trackSave: (save: Promise<unknown>) => void;
  title: string;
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
      <span className={includeM.error ? "text-red-400" : undefined}>clean</span>
    </Toggle>
  );
}

/**
 * What this block is waiting for since it changed: a new translation, or just burning again. The page's stage tags
 * say a stage is out of date; this says which blocks made it so.
 */
export function BlockNeeds({ block }: { block: StudioBlock }) {
  const check = blockCheck(block);
  if (check) {
    return <span className="rounded-full bg-amber-900/50 px-1.5 text-[10px] text-amber-300" title={check.detail}>{check.label}</span>;
  }
  if (block.needs_translate) {
    return <span className="rounded-full bg-amber-900/50 px-1.5 text-[10px] text-amber-300" title="Its text changed since it was translated">translate</span>;
  }
  if (block.needs_render) {
    return <span className="rounded-full bg-amber-900/50 px-1.5 text-[10px] text-amber-300" title="Changed since the page was last burned">re-burn</span>;
  }
  return null;
}

/** Marks a text block holding text a person wrote, which reading or translating the whole page leaves alone. */
function ByHand({ block }: { block: StudioBlock }) {
  if (!block.source_edited && !block.translation_edited) return null;
  const label = block.source_edited && block.translation_edited ? "by hand" : block.source_edited ? "source by hand" : "translation by hand";
  return (
    <span className="flex items-center gap-1 text-gray-500" title="Kept until this block is run again, or the page starts over">
      <PencilLine size={12} aria-hidden /> {label}
    </span>
  );
}

/** One sound-effect region: selectable, with its include-in-cleaning toggle and optional new lettering. */
export function SfxBlockRow({ pageId, block, disabled, onChanged, trackSave, quick, selected, picked, onSelect, onPick, setBlockStyle, onDelete }: {
  pageId: string;
  block: StudioBlock;
  disabled: boolean;
  onChanged: (detail: StudioPageDetail) => void;
  trackSave: (save: Promise<unknown>) => void;
  quick: QuickClean;
  selected: boolean;
  picked: boolean;
  onSelect: () => void;
  onPick: () => void;
  setBlockStyle: (blockId: number, style: TextStyle | null) => void;
  onDelete: () => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) rowRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selected]);
  const lettering = useSavedText(block.translated_text ?? "");
  const saveBlock = useSaveBlock(pageId);
  const saveM = useMutation({
    mutationFn: (text: string) => saveBlock(block.id, { translated_text: text }, { label: "Edit lettering" }),
    onSuccess: onChanged,
  });
  const kindM = useKindChange(pageId, block, onChanged);
  // Made text, this row gives way to a text block's editor; the read, translate and clean that follows is the editor's,
  // queued behind the change, so it runs only once the block is text
  const makeText = (thenClean: boolean) => {
    void trackSave(kindM.mutateAsync("text"));
    if (thenClean) quick.run(block.id);
  };
  // Held while the kind changes: the answer replaces this row with a text block's, and a draft typed meanwhile would go
  const locked = disabled || kindM.isPending;
  return (
    <div
      ref={rowRef}
      onClick={cardClick(onSelect, onPick)}
      className={`bg-gray-900 border rounded-lg px-2.5 py-1.5 text-xs space-y-1.5 cursor-pointer transition-colors ${selected ? "border-orange-400" : picked ? "border-amber-300" : "border-gray-800"}`}
    >
      <div className="flex items-center gap-2">
        <span className="font-semibold text-orange-400">#{block.id}</span>
        <BlockNeeds block={block} />
        <span className="text-gray-500 tabular-nums">{block.w}×{block.h}</span>
        {(saveM.isPending || kindM.isPending) && <Loader2 size={12} className="animate-spin text-gray-500" />}
        <span className="ml-auto">
          <IncludeToggle pageId={pageId} block={block} disabled={locked} onChanged={onChanged} trackSave={trackSave} title="Remove this sound effect when SFX are cleaned" />
        </span>
        <IconButton title="It's text, not a sound effect: make it a text block (read, translated, removed by Clean text; Ctrl+Z takes it back)" disabled={locked} onClick={() => makeText(false)}>
          <Type size={13} />
        </IconButton>
        <IconButton title="Make it text, then read it, translate it and clean the page's text" disabled={locked || quick.busy} onClick={() => makeText(true)}>
          <WandSparkles size={13} />
        </IconButton>
        <IconButton title="Delete this region" disabled={locked} onClick={onDelete}>
          <Trash2 size={13} />
        </IconButton>
      </div>
      <textarea
        value={lettering.text}
        disabled={locked}
        onChange={(e) => lettering.setText(e.target.value)}
        onBlur={() => lettering.dirty && trackSave(saveM.mutateAsync(lettering.text))}
        rows={1}
        placeholder="New lettering (optional)"
        className="w-full resize-y bg-gray-950 border border-gray-800 rounded-md px-2 py-1 text-sm focus:outline-none focus:border-indigo-500"
      />
      {(saveM.error ?? kindM.error) && <p className="text-red-400">{(saveM.error ?? kindM.error)?.message}</p>}
      {lettering.text.trim() !== "" && (
        <StyleEditor pageId={pageId} block={block} disabled={locked} onChanged={onChanged} trackSave={trackSave} setBlockStyle={setBlockStyle} />
      )}
    </div>
  );
}

/**
 * What the last clean and read left worth checking on this block: lettering the clean didn't remove, or a text block
 * OCR found nothing in. Null when there is nothing to say.
 */
export function blockCheck(block: StudioBlock): { label: string; detail: string } | null {
  if (block.clean && block.clean.ink > INK_LEFT) {
    return {
      label: "ink left",
      detail: `About ${Math.round(block.clean.ink * 100)}% of this block's lettering still shows after the clean (${
        CLEANED_BY[block.clean.method] ?? "redrawn by LaMa"
      }). Paint the missed strokes with the mask brush and re-clean, or check the region.`,
    };
  }
  if (block.kind === "text" && block.include && (block.source_text ?? "").trim() === "" && block.clean) {
    return { label: "no text read", detail: "This block was cleaned, but reading it found no text. Check the region, or read it again." };
  }
  return null;
}

/** The selected part of a text box, or all of it when nothing is selected. */
function selectedOr(box: HTMLTextAreaElement | undefined, whole: string): string {
  if (!box) return whole;
  const part = box.value.slice(box.selectionStart, box.selectionEnd).trim();
  return part || whole.trim();
}

/**
 * Adds a word of this block to the series' notes: the Japanese and the English as selected in the block's two text
 * boxes (or the whole of each). Offered only for a page that has a series to add to.
 */
function AddToGlossaryButton({ cardRef, sourceText, translatedText }: { cardRef: React.RefObject<HTMLDivElement | null>; sourceText: string; translatedText: string }) {
  const target = useGlossaryTarget();
  if (!target) return null;
  return (
    <IconButton
      title={`Add to ${target.seriesTitle}'s glossary or characters (select part of the text first to add just that)`}
      disabled={!sourceText.trim()}
      onClick={() => {
        // The first box is the Japanese, the second the English; their selections outlast the click that blurs them
        const [source, translation] = Array.from(cardRef.current?.querySelectorAll("textarea") ?? []);
        // The English as it reads: markup ([b], [size=…]) is how a line is lettered, not what it says
        // A selection can cut through markup ("Black Cat[/b]"): stripped, and whatever pieces of tags it cut are dropped too
        const english = stripRichText(selectedOr(translation, translatedText)).replace(/\[\/?(?:b|i|size(?:=[\d.]+%)?|br\s*\/?)\]/gi, " ").replace(/\s+/g, " ").trim();
        target.add(selectedOr(source, sourceText), english);
      }}
    >
      <BookMarked size={13} />
    </IconButton>
  );
}
