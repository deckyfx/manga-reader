/**
 * The strip under the canvas toolbar while several blocks are chosen: one change for all of them — the lettering font,
 * size, alignment, capitals and colours, whether they are cleaned, what they are (text or sound effects), or deleting
 * them. Each is one undo step.
 */
import { useState, type ReactNode } from "react";
import { AlignCenter, AlignLeft, AlignRight, Eraser, Trash2, X } from "lucide-react";
import type { FontVariant, NamedStyle, TextAlign, TextStyle } from "../../api";
import { PICK_COLOR } from "./config";

interface PickedBarProps {
  count: number;
  disabled: boolean;
  /**
   * Sets these style settings on every chosen block; undefined puts one back to automatic, or to its named style's. A
   * value the block would have anyway is stored as nothing (see lookOverride).
   */
  onStyle: (patch: Partial<TextStyle>, label: string) => void;
  /** The workspace's named styles, to letter every chosen block in one of them. */
  styles: readonly Pick<NamedStyle, "id" | "name">[];
  onNamedStyle: (styleId: number | null) => void;
  onInclude: (include: boolean) => void;
  /** Makes every chosen block a text block or a sound effect. */
  onKind: (kind: "text" | "sfx") => void;
  onDelete: () => void;
  onClear: () => void;
}

const button = "flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-gray-800 disabled:opacity-40";

export function PickedBar({ count, disabled, onStyle, styles, onNamedStyle, onInclude, onKind, onDelete, onClear }: PickedBarProps) {
  const [size, setSize] = useState("");
  const sizeValue = Number(size);
  const sizeValid = size !== "" && Number.isInteger(sizeValue) && sizeValue >= 6 && sizeValue <= 400;
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 border-b border-gray-800 bg-gray-900/70 text-xs text-gray-300"
      role="toolbar"
      aria-label={`Change ${count} regions at once`}
    >
      <span className="font-medium" style={{ color: PICK_COLOR }}>{count} regions chosen</span>
      {styles.length > 0 && (
        <label className="flex items-center gap-1">
          Style
          <select
            aria-label="Named style for all chosen regions"
            disabled={disabled}
            value=""
            onChange={(e) => {
              const value = e.target.value;
              if (value === "") return;
              onNamedStyle(value === "none" ? null : Number(value));
              e.currentTarget.blur();
            }}
            title="Their look becomes the style's; where their text sits stays. The keys 1–9 do the same"
            className="bg-gray-900 border border-gray-700 rounded px-1 py-0.5 text-gray-200"
          >
            <option value="">…</option>
            <option value="none">None</option>
            {styles.map((style, i) => (
              <option key={style.id} value={style.id}>{i < 9 ? `${i + 1} · ` : ""}{style.name}</option>
            ))}
          </select>
        </label>
      )}
      <label className="flex items-center gap-1">
        Font
        <select
          aria-label="Font for all chosen regions"
          disabled={disabled}
          value=""
          onChange={(e) => {
            const value = e.target.value;
            if (value === "") return;
            onStyle({ font: value as FontVariant }, `Set the font of ${count} regions`);
            e.currentTarget.blur();
          }}
          className="bg-gray-900 border border-gray-700 rounded px-1 py-0.5 text-gray-200"
        >
          <option value="">…</option>
          <option value="regular">Regular</option>
          <option value="bold">Bold</option>
          <option value="italic">Italic</option>
        </select>
      </label>
      <form
        className="flex items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (sizeValid) onStyle({ font_size: sizeValue }, `Set the size of ${count} regions`);
        }}
      >
        <label className="flex items-center gap-1">
          Size
          <input
            type="number"
            inputMode="numeric"
            min={6}
            max={400}
            step={1}
            placeholder="px"
            value={size}
            disabled={disabled}
            onChange={(e) => setSize(e.target.value)}
            className="w-14 bg-gray-900 border border-gray-700 rounded px-1 py-0.5 text-right tabular-nums text-gray-200"
          />
        </label>
        <button type="submit" disabled={disabled || !sizeValid} className={button}>Set</button>
        <button type="button" disabled={disabled} onClick={() => onStyle({ font_size: undefined }, `Size ${count} regions automatically`)} className={button}>Auto</button>
      </form>
      <span className="flex rounded border border-gray-700 overflow-hidden" role="group" aria-label="Alignment for all chosen regions">
        {([["left", <AlignLeft size={12} />], ["center", <AlignCenter size={12} />], ["right", <AlignRight size={12} />]] as [TextAlign, ReactNode][]).map(([value, icon]) => (
          <button
            key={value}
            type="button"
            disabled={disabled}
            aria-label={`Align ${value}`}
            title={`Align ${value}`}
            onClick={() => onStyle({ align: value }, `Align ${count} regions ${value}`)}
            className="px-1.5 py-1 hover:bg-gray-800 disabled:opacity-40"
          >
            {icon}
          </button>
        ))}
      </span>
      <span className="flex items-center gap-0.5" title="Regions in Anime Ace stay in capitals either way: it has no lower case">
        Capitals
        <button type="button" disabled={disabled} onClick={() => onStyle({ uppercase: true }, `Capitals in ${count} regions`)} className={button}>on</button>
        <button type="button" disabled={disabled} onClick={() => onStyle({ uppercase: false }, `No capitals in ${count} regions`)} className={button}>off</button>
      </span>
      <button
        type="button"
        disabled={disabled}
        title="Every lettering setting of the chosen regions back to automatic"
        onClick={() => onStyle({
          font: undefined, font_size: undefined, fill: undefined, stroke: undefined, stroke_width: undefined, align: undefined,
          line_height: undefined, uppercase: undefined, orientation: undefined, rotation: undefined, box: undefined, offset: undefined,
        }, `Reset the lettering of ${count} regions`)}
        className={button}
      >
        Reset lettering
      </button>
      <span className="flex items-center gap-0.5" title="Whether Clean text / Clean SFX removes them">
        <Eraser size={12} aria-hidden />
        Clean
        <button type="button" disabled={disabled} onClick={() => onInclude(true)} className={button}>on</button>
        <button type="button" disabled={disabled} onClick={() => onInclude(false)} className={button}>off</button>
      </span>
      <span className="flex items-center gap-0.5" title="What they are: text is read, translated and removed by Clean text; sound effects are removed by Clean SFX">
        Make
        <button type="button" disabled={disabled} onClick={() => onKind("text")} className={button}>text</button>
        <button type="button" disabled={disabled} onClick={() => onKind("sfx")} className={button}>SFX</button>
      </span>
      <button
        type="button"
        disabled={disabled}
        onClick={onDelete}
        title="Delete the chosen regions (Delete); Ctrl+Z brings them back"
        className={`${button} hover:bg-red-900/60 hover:text-red-200`}
      >
        <Trash2 size={12} />
        Delete
      </button>
      <button type="button" onClick={onClear} title="Let go of the chosen regions (Esc)" aria-label="Let go of the chosen regions" className={`${button} ml-auto`}>
        <X size={13} />
      </button>
    </div>
  );
}
