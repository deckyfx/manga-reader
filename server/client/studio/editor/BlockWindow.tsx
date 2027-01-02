/**
 * The block window: one small floating window for the selected block, in tabs — its texts, its lettering, what can be
 * done to it, and its checks. It has no preview of its own: what it changes is drawn on the page as it is typed (the
 * texts through the drafts in text-drafts.ts, the lettering through the style preview), by the typesetter the burn
 * uses. It holds no copy of the block either: it shows the page's block data with the drafts over it, so a change made
 * elsewhere (a run, the script page, undo) shows in it at once, and it writes through the same saves as the canvas.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookMarked,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Eraser,
  Languages,
  Loader2,
  Megaphone,
  ScanText,
  Trash2,
  Type,
  WandSparkles,
  X,
} from "lucide-react";
import { ApiError, getSettings, runStage, type BlockPatch, type PageChecks, type StudioBlock, type StudioPageDetail, type TextStyle } from "../../api";
import { ExplainPanel } from "../../components/ExplainPanel";
import { Tabs } from "../../components/Tabs";
import { BlockWindowFrame, type WindowPlace } from "../canvas/BlockWindowFrame";
import { nextVisit, useSaveBlock } from "./block-save";
import { IncludeToggle, useKindChange, type QuickClean } from "./BlockRows";
import { BlockChecks } from "./ChecksPanel";
import { StyleEditor, useDebouncedSave } from "./StyleEditor";
import { MarkupTools } from "./MarkupTools";
import { useGlossaryTarget } from "./AddToGlossary";
import { useLettering } from "./lettering-context";
import { glossaryUnusedNote, readWindowTab, saveWindowTab, WINDOW_TABS, type EngineInUse, type WindowTab } from "./block-list";
import { useTextDrafts, type DraftField, type TextDraft } from "./text-drafts";
import { stripRichText } from "../../../src/shared/rich-text";

export interface BlockWindowProps {
  place: WindowPlace;
  pageId: string;
  /** The block as it is shown: the page's block data with what is typed over it. */
  block: StudioBlock;
  /** The block as the server last said it was, which a refused save is shown against. */
  saved: StudioBlock;
  draft: TextDraft | undefined;
  /** Nothing can change the page (it is running, or locked). */
  disabled: boolean;
  onChanged: (detail: StudioPageDetail) => void;
  trackSave: (save: Promise<unknown>) => void;
  afterSaves: (key: string, action: () => void) => void;
  queued: ReadonlySet<string>;
  quick: QuickClean;
  setBlockStyle: (blockId: number, style: TextStyle | null) => void;
  onDelete: () => void;
  checks: PageChecks | undefined;
  checksLoading: boolean;
  onChecksChanged: (checks: PageChecks) => void;
  /** The blocks before and after this one in the list, or null at either end. */
  previous: number | null;
  next: number | null;
  /** Switches the window to another block (Previous / Next). */
  onStep: (blockId: number) => void;
  onClose: () => void;
  /** Cleans this block's region again on the cleaned page; null where that can't be done (no canvas, not cleaned). */
  reclean: (() => void) | null;
  /** Bumped when an opening asks for the keyboard (see the editor store's `windowFocus`). */
  focusRequest: number;
}

/** The last focus request a window took, so a window mounted later doesn't take an old one again. */
let focusTaken = 0;

/** A text save's label on the undo stack, by the fields it changes. */
const saveLabel = (patch: Pick<BlockPatch, "source_text" | "translated_text">, sfx: boolean): string =>
  patch.source_text !== undefined && patch.translated_text !== undefined ? "Edit text"
    : patch.source_text !== undefined ? "Edit source text"
    : sfx ? "Edit lettering" : "Edit translation";

/** Each block's text saves, one after another: the next reads the revision the last one made (see useTextSave). */
const textSaves = new Map<string, Promise<void>>();

/**
 * Saving what is typed over a block, after a pause and when the field is left: the drafts' fields, with the text
 * revision they were written over, through the page's block save (the canvas's undo stack while it is open). A save
 * starts only once the block's save before it has landed, so it names the revision that one made; the server refuses it
 * (409) when the block moved on otherwise, and the draft is then kept and marked for a choice rather than written over
 * somebody else's change. A draft there is no longer (taken back) or waiting for that choice saves nothing.
 */
function useTextSave(pageId: string, sfx: boolean, onChanged: (detail: StudioPageDetail) => void, trackSave: (save: Promise<unknown>) => void) {
  const saveBlock = useSaveBlock(pageId);
  const qc = useQueryClient();
  const { registerFlush } = useLettering();
  const send = (target: { blockId: number; visit: number }): Promise<void> => {
    const key = `${pageId}:${target.blockId}`;
    const run = async () => {
      const store = useTextDrafts.getState();
      const draft = store.pageId === pageId ? store.drafts.get(target.blockId) : undefined;
      if (!draft || draft.conflict) return;
      const texts = {
        ...(draft.source_text !== undefined ? { source_text: draft.source_text } : {}),
        ...(draft.translated_text !== undefined ? { translated_text: draft.translated_text } : {}),
      };
      try {
        const detail = await saveBlock(target.blockId, { ...texts, rev: draft.rev }, {
          label: saveLabel(texts, sfx),
          merge: `text:${target.blockId}:${target.visit}`,
        });
        onChanged(detail);
        const answered = detail.blocks.find((b) => b.id === target.blockId);
        if (answered) useTextDrafts.getState().settle(pageId, answered);
      } catch (err) {
        // The block moved on since the typing began: kept, for the person to choose (it still fails, so an action
        // waiting on the saves doesn't run over the page's text as if this had been saved)
        if (err instanceof ApiError && err.status === 409) {
          useTextDrafts.getState().conflict(pageId, target.blockId);
          // What it changed to is read now, so the choice is made looking at it (and Save mine names its revision)
          void qc.invalidateQueries({ queryKey: ["studio-page", pageId] });
        }
        throw err;
      }
    };
    const mine = (textSaves.get(key) ?? Promise.resolve()).then(run);
    const rest = mine.catch(() => {});
    textSaves.set(key, rest);
    void rest.then(() => {
      if (textSaves.get(key) === rest) textSaves.delete(key);
    });
    return mine;
  };
  // A block's visit is a save group: switching blocks closes the last one's, which is then saved without its pause
  const saver = useDebouncedSave<{ blockId: number; visit: number }>(600, send, trackSave, undefined, (target) => `${target.blockId}:${target.visit}`);
  // An action waiting on the saves (Translate again, Burn lettering) sends what waits out its pause first
  useEffect(() => registerFlush(saver.flush), [registerFlush, saver.flush]);
  return { ...saver, saveNow: (target: { blockId: number; visit: number }) => trackSave(send(target)) };
}

/** The selected part of a text box, or all of it when nothing is selected. */
function selectedOr(box: HTMLTextAreaElement | null, whole: string): string {
  if (!box) return whole.trim();
  const part = box.value.slice(box.selectionStart, box.selectionEnd).trim();
  return part || whole.trim();
}

/** The Text tab: the Japanese and the English (a sound effect's new lettering alone), add to glossary, and a refused save's choice. */
function TextTab({ pageId, block, saved, draft, disabled, onChanged, trackSave }: Pick<BlockWindowProps, "pageId" | "block" | "saved" | "draft" | "disabled" | "onChanged" | "trackSave">) {
  const sfx = block.kind !== "text";
  const { schedule, flush, saving, error, saveNow } = useTextSave(pageId, sfx, onChanged, trackSave);
  /** Counts visits to the fields: the saves of one visit to one block are one undo step. */
  const visit = useRef(0);
  const sourceField = useRef<HTMLTextAreaElement>(null);
  const translationField = useRef<HTMLTextAreaElement>(null);
  const glossary = useGlossaryTarget();
  const engine = useQuery({ queryKey: ["settings"], queryFn: getSettings }).data?.translation_engine_in_use as EngineInUse | undefined;
  const unusedNote = glossaryUnusedNote(engine);

  // Another block: its typing is a visit of its own, and what waits for the last one is sent now
  const shownBlock = useRef(block.id);
  useEffect(() => {
    if (shownBlock.current === block.id) return;
    shownBlock.current = block.id;
    visit.current = nextVisit();
    flush();
  }, [block.id, flush]);

  const typed = (field: DraftField, text: string) => {
    // Written over the block as the page has it, not as shown: the draft is what is shown
    useTextDrafts.getState().type(pageId, saved, field, text);
    if (visit.current === 0) visit.current = nextVisit();
    schedule({ blockId: block.id, visit: visit.current });
  };
  const fieldProps = (field: DraftField) => ({
    "data-window-field": field,
    disabled,
    onFocus: () => {
      visit.current = nextVisit();
    },
    onBlur: () => flush(),
    onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => typed(field, e.target.value),
  });
  const source = block.source_text ?? "";
  const translation = block.translated_text ?? "";
  // What the page holds now of the fields typed over, shown beside what was typed when a save was refused
  const theirs = draft?.conflict
    ? [draft.source_text !== undefined ? saved.source_text ?? "" : null, draft.translated_text !== undefined ? saved.translated_text ?? "" : null]
        .filter((text): text is string => text !== null).join(" / ")
    : "";

  return (
    <div className="space-y-2 text-xs text-gray-400">
      {draft?.conflict && (
        <div role="alert" className="space-y-1.5 rounded-md border border-amber-700/60 bg-amber-950/40 p-2 text-amber-200">
          <p>This bubble changed on the page since you began typing (a run, the script, another tab), so your text wasn't saved.</p>
          <p className="text-amber-100/80">Now on the page: {theirs.trim() === "" ? <em>nothing</em> : theirs}</p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                useTextDrafts.getState().keepMine(pageId, block.id, saved.text_rev);
                saveNow({ blockId: block.id, visit: nextVisit() });
              }}
              className="rounded bg-amber-700/70 px-2 py-0.5 text-amber-50 hover:bg-amber-600 disabled:opacity-40"
            >
              Save mine
            </button>
            <button
              type="button"
              onClick={() => useTextDrafts.getState().drop(pageId, block.id)}
              className="rounded border border-amber-700/70 px-2 py-0.5 hover:bg-amber-900/60"
            >
              Take the page's
            </button>
          </div>
        </div>
      )}
      {!sfx && (
        <label className="block space-y-1">
          <span>Japanese</span>
          <textarea
            ref={sourceField}
            value={source}
            {...fieldProps("source_text")}
            rows={Math.min(4, Math.max(2, Math.ceil(source.length / 24)))}
            placeholder="Source text"
            className="w-full resize-y rounded-md border border-gray-800 bg-gray-950/60 px-2 py-1 text-sm text-gray-300 focus:border-indigo-500 focus:outline-none"
          />
        </label>
      )}
      <label className="block space-y-1">
        <span>{sfx ? "New lettering (optional: drawn over the cleaned sound effect)" : "English"}</span>
        <textarea
          ref={translationField}
          value={translation}
          {...fieldProps("translated_text")}
          rows={Math.min(7, Math.max(3, Math.ceil(translation.length / 44)))}
          placeholder={sfx ? "New lettering for this sound effect" : "Translation"}
          title="Enter starts a new line in the lettering; otherwise the text wraps to the bubble. Drawn on the page as you type"
          className="w-full resize-y rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 text-sm text-gray-100 focus:border-indigo-500 focus:outline-none"
        />
      </label>
      <MarkupTools field={translationField} disabled={disabled} onChange={(text) => typed("translated_text", text)} />
      <div className="flex min-h-5 items-center gap-2">
        {saving && <span className="flex items-center gap-1 text-gray-500"><Loader2 size={11} className="animate-spin" /> Saving…</span>}
        {!saving && draft && !draft.conflict && <span className="text-amber-400">Not saved yet</span>}
        {error && !draft?.conflict && <span className="text-red-400">{error}</span>}
      </div>
      {!sfx && glossary && (
        <div className="space-y-1 border-t border-gray-800 pt-2">
          <button
            type="button"
            disabled={!source.trim()}
            title={`Add to ${glossary.seriesTitle}'s glossary or characters (select part of each text first to add just that)`}
            onClick={() => {
              // The selections outlast the click that blurs the fields
              // The English as it reads: markup ([b], [size=…]) is how a line is lettered, not what it says. A selection can
              // cut through markup ("Black Cat[/b]"): stripped, and whatever pieces of tags it cut are dropped too
              const english = stripRichText(selectedOr(translationField.current, translation))
                .replace(/\[\/?(?:b|i|size(?:=[\d.]+%)?|br\s*\/?)\]/gi, " ").replace(/\s+/g, " ").trim();
              glossary.add(selectedOr(sourceField.current, source), english);
            }}
            className="flex items-center gap-1.5 rounded px-1.5 py-1 text-gray-300 hover:bg-gray-800 hover:text-gray-50 disabled:opacity-40"
          >
            <BookMarked size={13} /> Add to glossary
          </button>
          {unusedNote && (
            <p className="text-gray-500">
              {unusedNote}{" "}
              <Link to="/settings/translation" className="text-indigo-300 hover:text-indigo-200">Settings → Translation</Link>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** A labelled action in the Actions tab. */
function Action({ icon, label, title, disabled, onClick, danger = false, busy = false }: {
  icon: ReactNode;
  label: string;
  title: string;
  disabled: boolean;
  onClick: () => void;
  danger?: boolean;
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`flex items-center gap-1.5 rounded-md border border-gray-800 px-2 py-1.5 text-left text-xs disabled:opacity-40 ${
        danger ? "text-red-300 hover:bg-red-900/40" : "text-gray-200 hover:bg-gray-800"
      }`}
    >
      {busy ? <Loader2 size={13} className="animate-spin" /> : icon}
      {label}
    </button>
  );
}

/** The Actions tab: read again, translate again, read-translate-clean, explain, clean again, cleaning, kind, delete. */
function ActionsTab({ pageId, block, disabled, onChanged, trackSave, afterSaves, queued, quick, onDelete, reclean }: Pick<
  BlockWindowProps, "pageId" | "block" | "disabled" | "onChanged" | "trackSave" | "afterSaves" | "queued" | "quick" | "onDelete" | "reclean"
>) {
  const sfx = block.kind !== "text";
  const runM = useMutation({
    mutationFn: (stage: "ocr" | "translate") => runStage(pageId, stage, [block.id]),
    onSuccess: onChanged,
  });
  const kindM = useKindChange(pageId, block, onChanged);
  /** The Japanese's words, explained; looked up only while shown, from the text as saved. */
  const [explaining, setExplaining] = useState(false);
  const ocrKey = `block:${block.id}:ocr`;
  const translateKey = `block:${block.id}:translate`;
  const quickRunning = quick.running === block.id;
  const locked = disabled || runM.isPending || quickRunning || kindM.isPending;
  const error = runM.error ?? kindM.error;
  const source = (block.source_text ?? "").trim();
  // Made text, a sound effect is read, translated and cleaned only once it is text: the run waits for the change
  const makeText = (thenClean: boolean) => {
    void trackSave(kindM.mutateAsync("text"));
    if (thenClean) quick.run(block.id);
  };

  return (
    <div className="space-y-2 text-xs">
      <IncludeToggle
        pageId={pageId}
        block={block}
        disabled={locked}
        onChanged={onChanged}
        trackSave={trackSave}
        label={sfx ? "Removed by Clean SFX" : "Removed by Clean text"}
        title={sfx ? "Remove this sound effect when sound effects are cleaned" : "Remove this block's lettering when the text is cleaned"}
      />
      <div className="grid grid-cols-2 gap-1.5">
        {!sfx && (
          <>
            <Action icon={<ScanText size={13} />} label="Read again" title="Read the text again (OCR)" busy={runM.isPending && runM.variables === "ocr"}
              disabled={locked || queued.has(ocrKey)} onClick={() => afterSaves(ocrKey, () => runM.mutate("ocr"))} />
            <Action icon={<Languages size={13} />} label="Translate again" title="Translate this block again, with the engine in use"
              busy={runM.isPending && runM.variables === "translate"}
              disabled={locked || queued.has(translateKey) || !source} onClick={() => afterSaves(translateKey, () => runM.mutate("translate"))} />
            <Action icon={<WandSparkles size={13} />} label="Read, translate, clean" title="Read this block again, translate it, then clean the page's text"
              busy={quickRunning} disabled={locked || quick.busy} onClick={() => quick.run(block.id)} />
            <Action icon={<BookOpen size={13} />} label={explaining ? "Hide the words" : "Explain"} title="What the Japanese's words mean"
              disabled={!source} onClick={() => setExplaining(!explaining)} />
          </>
        )}
        {sfx && (
          <>
            <Action icon={<Type size={13} />} label="Make it text" title="It's text, not a sound effect: read, translated, removed by Clean text (Ctrl+Z takes it back)"
              busy={kindM.isPending} disabled={locked} onClick={() => makeText(false)} />
            <Action icon={<WandSparkles size={13} />} label="Text, read, clean" title="Make it text, then read it, translate it and clean the page's text"
              disabled={locked || quick.busy} onClick={() => makeText(true)} />
          </>
        )}
        <Action icon={<Eraser size={13} />} label="Clean again" title={reclean ? "Clean this region again on the cleaned page" : "Cleaned again on the canvas, once the page has been cleaned"}
          disabled={disabled || !reclean} onClick={() => reclean?.()} />
        {!sfx && (
          <Action icon={<Megaphone size={13} />} label="Make it a sound effect" title="Removed by Clean SFX, not read or translated (Ctrl+Z takes it back)"
            busy={kindM.isPending} disabled={locked} onClick={() => void trackSave(kindM.mutateAsync("sfx"))} />
        )}
        <Action icon={<Trash2 size={13} />} label="Delete" title="Delete this region (Ctrl+Z undoes it on the canvas)" danger disabled={disabled || kindM.isPending} onClick={onDelete} />
      </div>
      {error && <p className="text-red-400">{error.message}</p>}
      {explaining && source && <ExplainPanel text={block.source_text ?? ""} />}
    </div>
  );
}

/** The block window, in its frame; see the file's comment. */
export function BlockWindow(props: BlockWindowProps) {
  const { place, pageId, block, draft, disabled, onChanged, trackSave, setBlockStyle, checks, checksLoading, onChecksChanged, previous, next, onStep, onClose, focusRequest } = props;
  const [tab, setTab] = useState<WindowTab>(readWindowTab);
  const chooseTab = (next: WindowTab) => {
    setTab(next);
    saveWindowTab(next);
  };
  const body = useRef<HTMLDivElement>(null);
  const sfx = block.kind !== "text";
  const openChecks = (checks?.issues ?? []).filter((issue) => issue.block_id === block.id && !issue.dismissed).length;

  // Opened for the keyboard: it goes to the English (on Text) or to the tab shown
  useLayoutEffect(() => {
    if (focusRequest <= focusTaken) return;
    focusTaken = focusRequest;
    const field = tab === "text" ? body.current?.querySelector<HTMLTextAreaElement>("[data-window-field='translated_text']:not(:disabled)") : null;
    (field ?? body.current?.querySelector<HTMLElement>("[role='tab'][aria-selected='true']"))?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new request moves the keyboard, not a change of tab
  }, [focusRequest]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    // Back to the page: the canvas's keys work again (nothing focused is the page's, see editor-keys.ts)
    e.preventDefault();
    e.stopPropagation();
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && body.current?.contains(focused)) focused.blur();
    onClose();
  };

  const stepButton = (to: number | null, label: string, keys: string, icon: ReactNode) => (
    <button
      type="button"
      disabled={to === null}
      onClick={() => to !== null && onStep(to)}
      title={`${label} (${keys})`}
      aria-label={label}
      className="rounded p-0.5 text-gray-400 hover:bg-gray-800 hover:text-gray-50 disabled:opacity-30"
    >
      {icon}
    </button>
  );

  const tabs = WINDOW_TABS.map((id) => ({
    id,
    label: id === "text" ? "Text" : id === "lettering" ? "Lettering" : id === "actions" ? "Actions" : `Checks${openChecks > 0 ? ` (${openChecks})` : ""}`,
    panel: id === "text" ? (
      <TextTab {...props} />
    ) : id === "lettering" ? (
      sfx && !(block.translated_text ?? "").trim()
        ? <p className="text-xs text-gray-500">A sound effect is lettered only with new lettering: type it in the Text tab first.</p>
        // Its own per block: what it holds back for a save belongs to the block it was typed for
        : <StyleEditor key={block.id} pageId={pageId} block={block} disabled={disabled} onChanged={onChanged} trackSave={trackSave} setBlockStyle={setBlockStyle} open />
    ) : id === "actions" ? (
      <ActionsTab key={block.id} {...props} />
    ) : (
      <BlockChecks pageId={pageId} blockId={block.id} checks={checks} loading={checksLoading} onChanged={onChecksChanged} />
    ),
  }));

  return (
    <div className="contents" onKeyDown={onKeyDown}>
      <BlockWindowFrame
        {...place}
        label={`${sfx ? "Sound effect" : "Text block"} #${block.id}`}
        header={(
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className={`font-semibold ${sfx ? "text-orange-400" : "text-sky-400"}`}>#{block.id}</span>
            <span className="truncate">{sfx ? "Sound effect" : "Text"}</span>
            {draft && <span className={draft.conflict ? "text-red-400" : "text-amber-400"}>{draft.conflict ? "changed on the page" : "unsaved"}</span>}
            <span className="ml-auto flex items-center">
              {stepButton(previous, "Previous block", "Alt+↑", <ChevronUp size={14} />)}
              {stepButton(next, "Next block", "Alt+↓", <ChevronDown size={14} />)}
            </span>
          </span>
        )}
        end={(
          <button
            type="button"
            onClick={onClose}
            title="Close (Esc)"
            aria-label="Close the block window"
            className="shrink-0 rounded p-0.5 text-gray-400 hover:bg-gray-800 hover:text-gray-50"
          >
            <X size={14} />
          </button>
        )}
      >
        <div ref={body}>
          <Tabs label={`Block #${block.id}`} tabs={tabs} selected={tab} onSelect={chooseTab} listClassName="px-2" panelClassName="p-2.5" />
        </div>
      </BlockWindowFrame>
    </div>
  );
}
