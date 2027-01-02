/**
 * Lettering in the page editor: a block's style editor, the floating lettering panel, and the small fields they are
 * built from. Split out of pages/StudioPageEditor.tsx.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlignCenter, AlignLeft, AlignRight, Loader2, Trash2, X } from "lucide-react";
import { MarkupTools } from "./MarkupTools";
import {
  type BlockPatch,
  type FontChoice,
  type InstalledFont,
  type LookField,
  type Orientation,
  type StyleLook,
  type TextAlign,
  type TextStyle,
  type StudioBlock,
  type StudioPageDetail,
} from "../../api";
import { Toggle } from "../../components/Toggle";
import { LOOK_FIELDS, lookOverride, overriddenFields, resolveStyle } from "../../../src/shared/text-styles";
import { isInstalledFont, ORIENTATIONS } from "../../../src/shared/typeset";
import { useLettering } from "./lettering-context";
import { nextVisit, STYLE_STEP_MS, useSaveBlock } from "./block-save";
import { SaveQueue } from "./save-queue";

/**
 * Saves the latest value after `delay` ms without changes, one save at a time (see SaveQueue). The save is registered
 * with `trackSave` as soon as it's scheduled, so page actions wait for it; a save still pending when the component
 * goes away is sent right then. `onError` runs when a save fails (e.g. to reload the server's state over optimistic
 * updates). Values whose `group` differs are saved separately, in order.
 */
export function useDebouncedSave<T>(
  delay: number,
  save: (value: T) => Promise<unknown>,
  trackSave: (save: Promise<unknown>) => void,
  onError?: (err: unknown) => void,
  group?: (value: T) => string,
) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef({ save, trackSave, onError, group });
  latest.current = { save, trackSave, onError, group };
  const [queue] = useState(() => new SaveQueue<T>(delay, {
    saving: setSaving,
    error: setError,
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  }));
  const flush = useCallback(() => queue.flush(), [queue]);
  useEffect(() => flush, [flush]);

  const schedule = (value: T) => {
    const { save: saveNow, trackSave: track, onError: failed, group: groupOf } = latest.current;
    queue.schedule(value, saveNow, track, { group: groupOf?.(value), onError: failed });
  };

  return { schedule, flush, saving, error };
}

/** Drops unset fields; an empty style means automatic lettering. */
export function compactStyle(style: TextStyle): TextStyle | null {
  const next = { ...style } as Record<string, unknown>;
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
  return Object.keys(next).length > 0 ? (next as TextStyle) : null;
}


/** How each overridable field is named where the overrides are listed. */
const FIELD_LABELS: Record<LookField, string> = {
  font: "font",
  font_size: "size",
  scale: "scale",
  fill: "fill",
  stroke: "outline",
  stroke_width: "outline width",
  align: "alignment",
  line_height: "line height",
  uppercase: "capitals",
  orientation: "orientation",
};

/** How the editor's shortcuts' modifier is written on this machine. */
const SHORTCUT_MOD = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

/** How each orientation is offered (see ORIENTATIONS in src/shared/typeset.ts). */
const ORIENTATION_LABELS: Record<Orientation, string> = {
  auto: "Auto",
  horizontal: "Horizontal",
  sideways: "Sideways",
  stacked: "Stacked",
};

/** An installed font's name as shown: its file name without the extension. */
export const fontLabel = (file: string): string => file.replace(/\.(ttf|otf)$/i, "");

/**
 * The controls for how lettering looks, shared by a block's style and a named style's. `shown` is what is drawn now and
 * `base` what an unset field falls back to — the block's named style, or nothing for a named style itself — so a value
 * chosen equal to it is left unset rather than stored again.
 */
export function LookFields({ shown, base, onChange, disabled, installedFonts }: {
  shown: StyleLook;
  base: StyleLook;
  onChange: (patch: Partial<StyleLook>) => void;
  disabled: boolean;
  installedFonts: readonly InstalledFont[];
}) {
  const pick = <K extends LookField>(key: K, value: StyleLook[K]) =>
    // A number being stepped through stays set even at the automatic value (see lookOverride)
    onChange(lookOverride({ [key]: value }, base, key !== "line_height" && key !== "font_size") as Partial<StyleLook>);
  const font = shown.font ?? "bold";
  // A font a style names that the folder no longer has is still shown, so it can be seen and changed
  const fonts = installedFonts.includes(font as InstalledFont) || !isInstalledFont(font) ? installedFonts : [...installedFonts, font as InstalledFont];
  return (
    <>
      <label className="flex items-center justify-between gap-2">
        Font
        <select
          value={font}
          disabled={disabled}
          onChange={(e) => pick("font", e.target.value as FontChoice)}
          className="min-w-0 max-w-28 bg-gray-900 border border-gray-700 rounded px-1 py-0.5 text-gray-200"
        >
          <optgroup label="Anime Ace">
            <option value="regular">Regular</option>
            <option value="bold">Bold</option>
            <option value="italic">Italic</option>
          </optgroup>
          {fonts.length > 0 && (
            <optgroup label="Installed">
              {fonts.map((file) => (
                <option key={file} value={file}>{fontLabel(file)}{installedFonts.includes(file) ? "" : " (missing)"}</option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
      <NumberField label="Size" value={shown.font_size} min={6} max={400} step={1} start={12} placeholder="auto" disabled={disabled}
        onChange={(v) => pick("font_size", v === undefined ? undefined : Math.round(v))} />
      <NumberField label="Scale" value={shown.scale} min={0.3} max={3} step={0.05} placeholder="1" disabled={disabled || shown.font_size !== undefined}
        onChange={(v) => pick("scale", v)} />
      <NumberField label="Line height" value={shown.line_height} min={0.6} max={3} step={0.05} start={1} placeholder="1.1" disabled={disabled}
        onChange={(v) => pick("line_height", v)} />
      <ColorField label="Fill" value={shown.fill} fallback="#000000" disabled={disabled} onChange={(v) => pick("fill", v)} />
      <ColorField label="Outline" value={shown.stroke} fallback="#ffffff" disabled={disabled} onChange={(v) => pick("stroke", v)} />
      <NumberField label="Outline px" value={shown.stroke_width} min={0} max={60} step={0.5} placeholder="auto" disabled={disabled}
        onChange={(v) => pick("stroke_width", v)} />
      <div className="flex items-center justify-between gap-2">
        Align
        <span className="flex rounded border border-gray-700 overflow-hidden" role="group" aria-label="Alignment">
          {([["left", <AlignLeft size={12} />], ["center", <AlignCenter size={12} />], ["right", <AlignRight size={12} />]] as [TextAlign, ReactNode][]).map(([value, icon]) => (
            <button
              key={value}
              type="button"
              disabled={disabled}
              aria-pressed={(shown.align ?? "center") === value}
              aria-label={`Align ${value}`}
              onClick={() => pick("align", value)}
              className={`px-1.5 py-1 ${(shown.align ?? "center") === value ? "bg-gray-700 text-gray-50" : "hover:bg-gray-800"}`}
            >
              {icon}
            </button>
          ))}
        </span>
      </div>
      <label
        className="flex items-center justify-between gap-2"
        title={`Auto letters across unless the box is too narrow for its words; Sideways turns the text to read downwards; Stacked puts one letter under another, for a short title or sign. ${SHORTCUT_MOD}← / ${SHORTCUT_MOD}→ turn the selected block to the next one`}
      >
        Orientation
        <select
          value={shown.orientation ?? "auto"}
          disabled={disabled}
          onChange={(e) => pick("orientation", e.target.value as Orientation)}
          className="min-w-0 max-w-28 bg-gray-900 border border-gray-700 rounded px-1 py-0.5 text-gray-200"
        >
          {ORIENTATIONS.map((value) => <option key={value} value={value}>{ORIENTATION_LABELS[value]}</option>)}
        </select>
      </label>
      <Toggle
        size="sm"
        checked={shown.uppercase ?? true}
        disabled={disabled}
        onChange={(on) => pick("uppercase", on)}
        className="gap-1.5"
      >
        Capitals
      </Toggle>
    </>
  );
}

/**
 * Lettering for one block: the named style it is in, and its own fields over that style. Changes show in the canvas
 * preview at once and are saved after a short pause (page actions wait for the save); a save still pending when the
 * panel goes away is sent right then.
 */
export function StyleEditor({ pageId, block, disabled, onChanged, trackSave, setBlockStyle, open = false }: {
  pageId: string;
  block: StudioBlock;
  disabled: boolean;
  onChanged: (detail: StudioPageDetail) => void;
  trackSave: (save: Promise<unknown>) => void;
  setBlockStyle: (blockId: number, style: TextStyle | null) => void;
  /** Starts expanded (the floating lettering panel). */
  open?: boolean;
}) {
  const { styles, workspaceId, installedFonts, applyStyle, choosingStyle, registerFlush, heldStyles, editStamp, afterShortcuts, pressCount } = useLettering();
  // While a style chosen for the block waits to be saved, its look stays as it is: the choice replaces it on landing.
  // So does the look of a block whose style is being deleted, which gives the block the look it has then
  const choosing = choosingStyle.has(block.id) || (block.style_id !== null && heldStyles.has(block.style_id));
  const locked = disabled || choosing;
  /**
   * The fields changed here and not saved yet (an unset one as undefined). What the form shows is the block's style
   * with these over it — not a copy of the whole style, which a page refresh could reset before the save lands, and
   * which would hide a change made meanwhile elsewhere (a shortcut). A save sends these fields alone, over the style as
   * the server has it when its turn comes, so it can't take back such a change either. Cleared once its save is done.
   */
  const draft = useRef<Partial<TextStyle> | null>(null);
  /**
   * Fields sent and not yet answered: shown until they land, but never sent again by a later save, which carries only
   * what changed after them (so a field a shortcut changed meanwhile isn't put back by it).
   */
  const sent = useRef<Partial<TextStyle>>({});
  /** When each draft was last changed, in the order of edits and shortcut presses (see `afterShortcuts`). */
  const stamps = useRef(new WeakMap<Partial<TextStyle>, number>());
  /** How many shortcut presses there had been when each draft began: its save group (see `pressCount`). */
  const pressesAt = useRef(new WeakMap<Partial<TextStyle>, number>());
  const qc = useQueryClient();
  const saveBlock = useSaveBlock(pageId);
  const pending = { ...sent.current, ...(draft.current ?? {}) };
  const style = (Object.keys(pending).length > 0 ? compactStyle({ ...(block.style ?? {}), ...pending }) ?? {} : block.style ?? {}) as TextStyle;
  const { schedule, flush, saving, error } = useDebouncedSave<Partial<TextStyle>>(
    400,
    async (fields) => {
      // From here these are on their way: a later change starts a draft of its own
      sent.current = { ...sent.current, ...fields };
      if (draft.current === fields) draft.current = null;
      // Made after a shortcut press still waiting on an earlier save: it goes after that press, not ahead of it
      await afterShortcuts(stamps.current.get(fields) ?? 0);
      return saveBlock(block.id, (stored) => ({ style: compactStyle({ ...((stored.style ?? {}) as TextStyle), ...fields }) as BlockPatch["style"] }), {
        label: "Change lettering style",
        merge: `style:${block.id}`,
        mergeWithin: STYLE_STEP_MS,
      }).then(onChanged).finally(() => {
        // Answered: what the server has now shows them; one sent again since (another value) stays until it lands
        const left = { ...sent.current } as Record<string, unknown>;
        for (const [key, value] of Object.entries(fields)) if (left[key] === value) delete left[key];
        sent.current = left as Partial<TextStyle>;
      });
    },
    trackSave,
    // The preview showed the unsaved style: go back to what the server has
    () => void qc.invalidateQueries({ queryKey: ["studio-page", pageId] }),
    // A draft begun after a shortcut press is a save of its own, never folded into one from before the press
    (fields) => String(pressesAt.current.get(fields) ?? 0),
  );

  // A style chosen for the block sends this waiting look first, rather than waiting out its pause
  useEffect(() => registerFlush(flush), [registerFlush, flush]);

  const change = (patch: Partial<TextStyle>) => {
    // Every field changed since the last save began; those sent already aren't in it, but still show until they land
    // A press since the draft began: that draft stays a save of its own (the press waits for it), shown as on its
    // way, and this edit begins a new one
    const presses = pressCount();
    const earlier = draft.current;
    const startOver = earlier !== null && (pressesAt.current.get(earlier) ?? 0) !== presses;
    if (startOver) sent.current = { ...sent.current, ...earlier };
    const fields = { ...(startOver ? {} : earlier ?? {}), ...patch };
    draft.current = fields;
    stamps.current.set(fields, editStamp());
    pressesAt.current.set(fields, presses);
    setBlockStyle(block.id, compactStyle({ ...(block.style ?? {}), ...sent.current, ...fields }));
    schedule(fields);
  };

  const named = block.style_id === null ? undefined : styles.find((s) => s.id === block.style_id);
  const base = named?.style ?? {};
  const shown = resolveStyle(base, style);
  const overrides = named ? overriddenFields(style) : [];
  const custom = Object.keys(style).length > 0;
  const previewable = !!style.box || !!block.area || block.kind === "sfx";
  // The workspace's own styles are offered; one from elsewhere (a page copied from another workspace) only as current
  const choices = styles.filter((s) => s.workspace_id === workspaceId || s.id === block.style_id);

  return (
    <details open={open || undefined} className="rounded-md border border-gray-800 bg-gray-950/40">
      <summary className="cursor-pointer select-none px-2 py-1 text-xs text-gray-400 flex items-center gap-2">
        Lettering
        {named && <span className="text-sky-300">{named.name}</span>}
        {(named ? overrides.length > 0 : custom) && <span className="text-violet-300">custom</span>}
        {!previewable && <span className="text-gray-600">· placing…</span>}
        {(saving || choosing) && <Loader2 size={11} className="animate-spin" />}
      </summary>
      <div className="grid grid-cols-2 gap-x-3 gap-y-2 px-2 pb-2 pt-1 text-xs text-gray-400">
        <label className="col-span-2 flex items-center justify-between gap-2">
          Style
          <select
            value={block.style_id ?? ""}
            disabled={disabled || choices.length === 0}
            onChange={(e) => {
              // Whatever was being saved goes first, so this choice isn't undone by it
              // The look being saved goes first, and the choice waits for it (see applyStyle)
              draft.current = null;
              applyStyle(block.id, e.target.value === "" ? null : Number(e.target.value));
            }}
            title={workspaceId === null ? "Styles belong to a workspace; this page isn't in one" : "The keys 1–9 apply the first nine to the selected block"}
            className="min-w-0 flex-1 bg-gray-900 border border-gray-700 rounded px-1 py-0.5 text-gray-200"
          >
            <option value="">{choices.length === 0 ? (workspaceId === null ? "No styles outside a workspace" : "No styles yet") : "None"}</option>
            {choices.map((s, i) => (
              <option key={s.id} value={s.id}>
                {s.workspace_id === workspaceId && i < 9 ? `${i + 1} · ` : ""}{s.name}{s.workspace_id === workspaceId ? "" : " (another workspace)"}
              </option>
            ))}
          </select>
        </label>
        {overrides.length > 0 && (
          <div className="col-span-2 flex flex-wrap items-center gap-1" aria-label="Fields set on this block over its style">
            <span className="text-gray-500">Over {named?.name}:</span>
            {overrides.map((field) => (
              <button
                key={field}
                type="button"
                disabled={locked}
                onClick={() => change({ [field]: undefined })}
                title={`Clear: use the style's ${FIELD_LABELS[field]}`}
                className="flex items-center gap-0.5 rounded bg-violet-900/40 px-1.5 py-0.5 text-violet-200 hover:bg-violet-800/60 disabled:opacity-40"
              >
                {FIELD_LABELS[field]}
                <X size={10} aria-hidden />
              </button>
            ))}
          </div>
        )}
        <LookFields shown={shown} base={base} onChange={change} disabled={locked} installedFonts={installedFonts} />
        <NumberField label="Rotation °" value={style.rotation} min={-180} max={180} step={1} placeholder="0" disabled={locked}
          onChange={(v) => change({ rotation: v === 0 ? undefined : v })} />
        <div className="flex items-center justify-end">
          {style.box || style.offset ? (
            <button type="button" disabled={locked} onClick={() => change({ box: undefined, offset: undefined })} className="text-violet-300 hover:text-violet-200 disabled:opacity-40">
              Back to bubble
            </button>
          ) : (
            <span className="text-gray-600" title="In Lettering mode (L), drag the lettering to move it or its handles to resize and rotate">In bubble</span>
          )}
        </div>
        {named ? (
          <button
            type="button"
            disabled={locked || overrides.length === 0}
            onClick={() => change(Object.fromEntries(LOOK_FIELDS.map((field) => [field, undefined])))}
            className="col-span-2 justify-self-start text-gray-400 hover:text-gray-50 disabled:opacity-40"
          >
            Clear overrides: letter as {named.name}
          </button>
        ) : (
          <button
            type="button"
            disabled={locked || !custom}
            onClick={() => change({ ...Object.fromEntries(LOOK_FIELDS.map((field) => [field, undefined])), rotation: undefined, box: undefined, offset: undefined })}
            className="col-span-2 justify-self-start text-gray-400 hover:text-gray-50 disabled:opacity-40"
          >
            Reset to automatic
          </button>
        )}
      </div>
      {error && <p className="px-2 pb-2 text-xs text-red-400">{error}</p>}
    </details>
  );
}

/**
 * The floating editor next to selected lettering (Lettering mode): its text, drawn live on the page as you type and
 * saved after a short pause, and its style.
 */
export function LetteringPanel({ pageId, block, disabled, onChanged, trackSave, setBlockStyle, setBlockText, onDelete }: {
  pageId: string;
  block: StudioBlock;
  disabled: boolean;
  onChanged: (detail: StudioPageDetail) => void;
  trackSave: (save: Promise<unknown>) => void;
  setBlockStyle: (blockId: number, style: TextStyle | null) => void;
  setBlockText: (blockId: number, text: string) => void;
  onDelete: () => void;
}) {
  const qc = useQueryClient();
  const saved = block.translated_text ?? "";
  const [text, setText] = useState(saved);
  const editing = useRef(false);
  // Follow the server value unless the user is typing here
  useEffect(() => {
    if (!editing.current) setText(saved);
  }, [saved]);
  const saveBlock = useSaveBlock(pageId);
  /**
   * Counts visits to the field: the saves of one visit are one undo step. What that step puts back is read from the
   * server by the canvas when the visit's first save has its turn, so an undo still running when the field was
   * entered is already in it.
   */
  const visit = useRef(0);
  // Each text goes with the visit it was typed in, read when it is scheduled: a save that waits for the one before
  // can run after the field was entered again, and must still count as the visit it came from
  const { schedule: scheduleText, flush: flushText, saving, error } = useDebouncedSave<{ text: string; visit: number }>(
    600,
    (next) => saveBlock(block.id, { translated_text: next.text }, {
      label: "Type lettering",
      merge: `lettering:${block.id}:${next.visit}`,
    }).then(onChanged),
    trackSave,
    // The preview showed the unsaved text: go back to what the server has
    () => void qc.invalidateQueries({ queryKey: ["studio-page", pageId] }),
    (next) => String(next.visit),
  );

  const field = useRef<HTMLTextAreaElement>(null);
  const typed = (next: string) => {
    setText(next);
    setBlockText(block.id, next);
    // Typed without the field having been entered (focus can be put there by script): a visit of its own
    if (visit.current === 0) visit.current = nextVisit();
    scheduleText({ text: next, visit: visit.current });
  };

  const isSfx = block.kind === "sfx";
  return (
    <div className="p-2.5 space-y-2 text-xs">
      <div className="flex items-center gap-2">
        <span className={`font-semibold ${isSfx ? "text-orange-400" : "text-sky-400"}`}>#{block.id}</span>
        <span className="text-gray-400">{isSfx ? "Sound effect lettering" : "Text lettering"}</span>
        {saving && <Loader2 size={11} className="animate-spin text-gray-500" />}
        <button
          type="button"
          onClick={onDelete}
          disabled={disabled}
          title="Delete this region (Ctrl+Z undoes it)"
          className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-gray-400 hover:bg-red-900/50 hover:text-red-200 disabled:opacity-40"
        >
          <Trash2 size={12} />
          Delete
        </button>
      </div>
      <textarea
        ref={field}
        data-lettering-text
        value={text}
        disabled={disabled}
        rows={3}
        onFocus={() => {
          editing.current = true;
          visit.current = nextVisit();
        }}
        onBlur={() => {
          editing.current = false;
          flushText();
        }}
        onChange={(e) => typed(e.target.value)}
        placeholder={isSfx ? "New lettering for this sound effect" : "Translation"}
        title="Enter starts a new line in the lettering; otherwise the text wraps to the bubble"
        className="w-full resize-y bg-gray-950 border border-gray-700 rounded-md px-2 py-1.5 text-sm focus:outline-none focus:border-violet-500"
      />
      <MarkupTools field={field} disabled={disabled} onChange={typed} />
      {error && <p className="text-red-400">{error}</p>}
      {text.trim() === "" && <p className="text-gray-500">Type to letter this {isSfx ? "sound effect" : "block"}.</p>}
      <StyleEditor pageId={pageId} block={block} disabled={disabled} onChanged={onChanged} trackSave={trackSave} setBlockStyle={setBlockStyle} open />
    </div>
  );
}

/** A number input that only reports values inside [min, max]; empty means unset. Shows the saved value on blur. */
export function NumberField({ label, value, min, max, step, start, placeholder, disabled, onChange }: {
  label: string;
  value: number | undefined;
  min: number;
  max: number;
  step: number;
  /**
   * Where stepping an empty (automatic) field starts, with the arrow keys or the spinner: the browser would start from
   * `min`. Left out, the browser decides.
   */
  start?: number;
  placeholder: string;
  disabled: boolean;
  onChange: (value: number | undefined) => void;
}) {
  const shown = value === undefined ? "" : String(value);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const begin = () => {
    if (start === undefined) return;
    setText(String(start));
    onChange(start);
  };
  return (
    <label className="flex items-center justify-between gap-2">
      {label}
      <input
        type="number"
        inputMode="decimal"
        value={text}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        disabled={disabled}
        onKeyDown={(e) => {
          if (text !== "" || start === undefined || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
          e.preventDefault();
          begin();
        }}
        onChange={(e) => {
          const next = e.target.value;
          // The spinner stepping an empty field: typing and pasting say what they insert, a step says nothing
          if (text === "" && next !== "" && start !== undefined && !(e.nativeEvent as InputEvent).inputType) return begin();
          setText(next);
          if (next === "") return onChange(undefined);
          const n = Number(next);
          if (Number.isFinite(n) && n >= min && n <= max) onChange(n);
        }}
        onBlur={() => setText(shown)}
        className="w-16 bg-gray-900 border border-gray-700 rounded px-1 py-0.5 text-right text-gray-200 tabular-nums"
      />
    </label>
  );
}

/** A colour that is automatic (by background brightness) until its box is ticked. */
export function ColorField({ label, value, fallback, disabled, onChange }: {
  label: string;
  value: string | undefined;
  fallback: string;
  disabled: boolean;
  onChange: (value: string | undefined) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <Toggle
        size="sm"
        checked={value !== undefined}
        disabled={disabled}
        onChange={(on) => onChange(on ? fallback : undefined)}
        title="On for a fixed colour; off picks black or white by the background"
        className="gap-1.5"
      >
        {label}
      </Toggle>
      <input
        type="color"
        aria-label={`${label} colour`}
        value={value ?? fallback}
        disabled={disabled || value === undefined}
        onChange={(e) => onChange(e.target.value)}
        className="h-5 w-8 bg-transparent disabled:opacity-40"
      />
    </div>
  );
}

export function IconButton({ title, disabled, onClick, children }: { title: string; disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      title={title}
      disabled={disabled}
      onClick={onClick}
      className="p-1 rounded text-gray-400 hover:text-gray-50 hover:bg-gray-800 disabled:opacity-40"
    >
      {children}
    </button>
  );
}
