/**
 * Named lettering styles: a workspace's dialogue, shout, thought and so on. A style holds only the look of lettering;
 * a block that uses one is drawn with that look and its own style on top, so a field the block sets overrides the
 * style's, and where its text sits (offset, box, rotation) is always the block's. Shared by the server's burn and the
 * Studio's preview, so both resolve a block's lettering the same way.
 */
import type { TextStyle } from "./typeset";

/** The fields a named style may set: how lettering looks, never where it goes. */
export const LOOK_FIELDS = ["font", "font_size", "scale", "fill", "stroke", "stroke_width", "align", "line_height", "uppercase", "orientation"] as const;
export type LookField = (typeof LOOK_FIELDS)[number];

/** A named style's look. */
export type StyleLook = Pick<TextStyle, LookField>;

/** What a look field is when nothing sets it: the automatic lettering. */
export const AUTOMATIC_LOOK: StyleLook = { font: "bold", align: "center", uppercase: true, line_height: 1.1, orientation: "auto" };

/**
 * A change of a block's own look fields, over `base` (its named style's look, or none): a value it would have anyway
 * without setting it — the style's, or the automatic one — is left unset, so the block keeps following its style there.
 * Other fields, and unset ones, pass as they are. With `automatic` false only the style's value counts: a number being
 * stepped through (the line height) stays set at the automatic value, rather than the field going blank under the
 * person stepping it.
 */
export function lookOverride(patch: Partial<TextStyle>, base: StyleLook | null | undefined, automatic = true): Partial<TextStyle> {
  const out: Record<string, unknown> = { ...patch };
  // Colours are #rrggbb in either case: the same colour in another case is the same colour
  const same = (field: LookField, a: unknown, b: unknown): boolean =>
    (field === "fill" || field === "stroke") && typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
  for (const field of LOOK_FIELDS) {
    const would = automatic ? base?.[field] ?? AUTOMATIC_LOOK[field] : base?.[field];
    if (patch[field] !== undefined && would !== undefined && same(field, patch[field], would)) out[field] = undefined;
  }
  return out as Partial<TextStyle>;
}

/** The fields that place a block's lettering, which a named style never touches. */
export const PLACEMENT_FIELDS = ["rotation", "box", "offset"] as const;

const isLookField = (key: string): key is LookField => (LOOK_FIELDS as readonly string[]).includes(key);

/** Only the look of a style, set fields only. */
export function lookOf(style: TextStyle | null | undefined): StyleLook {
  const look: Record<string, TextStyle[LookField]> = {};
  for (const [key, value] of Object.entries(style ?? {})) if (isLookField(key) && value !== undefined) look[key] = value;
  return look as StyleLook;
}

/** Only where a block's lettering sits (offset, box, rotation), or null when it is where it was found. */
export function placementOf(style: TextStyle | null | undefined): TextStyle | null {
  if (!style) return null;
  const placed: TextStyle = {};
  if (style.rotation !== undefined) placed.rotation = style.rotation;
  if (style.box !== undefined) placed.box = style.box;
  if (style.offset !== undefined) placed.offset = style.offset;
  return Object.keys(placed).length > 0 ? placed : null;
}

/**
 * What a block is lettered with: the named style's look, then the block's own fields over it. With no named style
 * this is the block's style as it always was.
 */
export function resolveStyle(named: StyleLook | null | undefined, own: TextStyle | null | undefined): TextStyle {
  const resolved: Record<string, unknown> = { ...lookOf(named) };
  for (const [key, value] of Object.entries(own ?? {})) if (value !== undefined) resolved[key] = value;
  return resolved as TextStyle;
}

/** The look fields a block sets on top of its named style: its overrides, which the Studio shows and can clear. */
export function overriddenFields(own: TextStyle | null | undefined): LookField[] {
  return LOOK_FIELDS.filter((field) => own?.[field] !== undefined);
}

/**
 * The block's own style once its named style is gone, so it keeps exactly the lettering it had: the style's look with
 * the block's fields over it. Null when that is the automatic lettering.
 */
export function bakeStyle(named: StyleLook | null | undefined, own: TextStyle | null | undefined): TextStyle | null {
  const baked = resolveStyle(named, own);
  return Object.keys(baked).length > 0 ? baked : null;
}

/**
 * The usual six, offered to a workspace that has none of them yet. Sizes are against the page's lettering (`scale`),
 * so they suit any page size; colours are left to the background except where the convention is a colour.
 */
export const PRESET_STYLES: readonly { name: string; look: StyleLook }[] = [
  { name: "Dialogue", look: {} },
  { name: "Shout", look: { font: "bold", scale: 1.3 } },
  { name: "Whisper", look: { font: "regular", scale: 0.8 } },
  { name: "Thought", look: { font: "italic" } },
  { name: "Narration", look: { font: "regular" } },
  { name: "SFX", look: { font: "bold", scale: 1.5, fill: "#000000", stroke: "#ffffff" } },
];
