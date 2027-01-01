/**
 * Under a translation field: B and I buttons that wrap the selected text in the lettering's markup, and a line listing
 * the tags (see src/shared/rich-text.ts). The field keeps the markup as typed; only the lettering reads it.
 */
import type { RefObject } from "react";
import { RICH_TEXT_TAGS } from "../../../src/shared/rich-text";

export function MarkupTools({ field, disabled, onChange }: {
  field: RefObject<HTMLTextAreaElement | null>;
  disabled: boolean;
  /** Called with the field's new text, as its own change handler would be. */
  onChange: (text: string) => void;
}) {
  const wrap = (open: string, close: string) => {
    const el = field.current;
    if (!el) return;
    const { selectionStart: start, selectionEnd: end, value } = el;
    onChange(value.slice(0, start) + open + value.slice(start, end) + close + value.slice(end));
    // Once the new text is in the field, the same letters are selected again, inside the tags
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + open.length, end + open.length);
    });
  };
  const button = "w-5 rounded border border-gray-700 text-gray-300 hover:bg-gray-800 disabled:opacity-40";
  return (
    <div className="flex items-center gap-1 text-[11px] text-gray-500">
      {/* A press doesn't take the focus from the field: it would save there and lose the selection */}
      <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => wrap("[b]", "[/b]")}
        title="Bold: wrap the selected text in [b]…[/b]" aria-label="Bold" className={`${button} font-bold`}>B</button>
      <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => wrap("[i]", "[/i]")}
        title="Italic: wrap the selected text in [i]…[/i]" aria-label="Italic" className={`${button} italic`}>I</button>
      <button type="button" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => wrap("[br]", "")}
        title="Line break: put [br] where the line should end (the same as a typed line break)" aria-label="Line break" className={button}>↵</button>
      <span className="truncate" title="Tags nest; a size is against the block's (50% to 200%). Anything else in brackets is lettered as typed.">
        {RICH_TEXT_TAGS.join(" ")}
      </span>
    </div>
  );
}
