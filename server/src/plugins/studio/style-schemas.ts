/**
 * The lettering style schemas the Studio's routes share: a block's own style, a named style's look, and a named style
 * as the Studio gets it.
 */
import { t } from "elysia";
import type { TUnsafe } from "@sinclair/typebox";
import { optionalEnum } from "@/lib/schemas";
import type { NamedStyle, StyleUsage } from "@/stores/text-style-store";
import { FONT_VARIANTS, INSTALLED_FONT_PATTERN, ORIENTATIONS, TEXT_ALIGNS, type FontChoice } from "@/shared/typeset";

const HexColor = t.String({ pattern: "^#[0-9a-fA-F]{6}$" });

/** An Anime Ace variant, or an installed font by its file name (whether that file is there is not checked). */
const FontSchema = t.Union([...FONT_VARIANTS.map((variant) => t.Literal(variant)), t.String({ pattern: INSTALLED_FONT_PATTERN })]) as unknown as TUnsafe<FontChoice>;

/** How lettering looks: what a named style holds, and what a block can override. See TextStyle in @/shared/typeset. */
const LookFields = {
  font: t.Optional(FontSchema),
  font_size: t.Optional(t.Integer({ minimum: 6, maximum: 400 })),
  scale: t.Optional(t.Number({ minimum: 0.3, maximum: 3 })),
  fill: t.Optional(HexColor),
  stroke: t.Optional(HexColor),
  stroke_width: t.Optional(t.Number({ minimum: 0, maximum: 60 })),
  align: optionalEnum(TEXT_ALIGNS),
  line_height: t.Optional(t.Number({ minimum: 0.6, maximum: 3 })),
  uppercase: t.Optional(t.Boolean()),
  orientation: optionalEnum(ORIENTATIONS),
};

/** A named style's look: no placement, which stays with each block. */
export const LookSchema = t.Object(LookFields, { additionalProperties: false });

/** A block's lettering: the look fields (over its named style, if it has one) and where its text sits. */
export const StyleSchema = t.Object({
  ...LookFields,
  rotation: t.Optional(t.Number({ minimum: -180, maximum: 180 })),
  box: t.Optional(t.Object({
    x: t.Integer({ minimum: 0 }),
    y: t.Integer({ minimum: 0 }),
    w: t.Integer({ minimum: 4 }),
    h: t.Integer({ minimum: 4 }),
  })),
  offset: t.Optional(t.Object({
    x: t.Integer({ minimum: -20000, maximum: 20000 }),
    y: t.Integer({ minimum: -20000, maximum: 20000 }),
  })),
}, { additionalProperties: false });

/** A style's name: shown in the picker, unique within its workspace. */
export const StyleName = t.String({ minLength: 1, maxLength: 60 });

/** A named style as the Studio gets it. */
export const NamedStyleSchema = t.Object({
  id: t.Integer(),
  workspace_id: t.Integer(),
  name: t.String(),
  style: LookSchema,
  sort_order: t.Integer(),
  /** Blocks lettered in it, and the pages they are on. */
  blocks: t.Integer(),
  pages: t.Integer(),
  updated_at: t.String(),
});

export function toNamedStyle(style: NamedStyle, usage: StyleUsage | undefined) {
  return {
    id: style.id,
    workspace_id: style.workspaceId,
    name: style.name,
    style: style.look,
    sort_order: style.sortOrder,
    blocks: usage?.blocks ?? 0,
    pages: usage?.pages ?? 0,
    updated_at: style.updatedAt,
  };
}
