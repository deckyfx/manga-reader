/**
 * A workspace's named lettering styles (see shared/text-styles.ts). Changing a style's look outdates the render of
 * every page with a block in it; deleting a style first gives its look to those blocks, so their lettering stays.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { pageBlocks, pages as pagesTable, textStyles, type TextStyleRow } from "@/db/schema";
import { markStaleIn, type Tx } from "@/stores/page-store";
import { bakeStyle, lookOf, PRESET_STYLES, type StyleLook } from "@/shared/text-styles";
import type { TextStyle } from "@/shared/typeset";

/** A style as the rest of the server uses it: its look parsed. */
export interface NamedStyle {
  id: number;
  workspaceId: number;
  name: string;
  look: StyleLook;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

/** How much lettering a style draws: its blocks, and the pages they are on. */
export interface StyleUsage {
  blocks: number;
  pages: number;
}

/** The look stored for a style. A value that isn't an object (hand-edited, say) reads as the automatic lettering. */
function parseLook(json: string): StyleLook {
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? lookOf(parsed as TextStyle) : {};
  } catch {
    return {};
  }
}

const toNamed = (row: TextStyleRow): NamedStyle => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  look: parseLook(row.styleJson),
  sortOrder: row.sortOrder,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/** Two looks are the same whatever order their keys were written in. */
const sameLook = (a: StyleLook, b: StyleLook): boolean => {
  const canonical = (look: StyleLook) => JSON.stringify(Object.entries(lookOf(look)).sort(([x], [y]) => x.localeCompare(y)));
  return canonical(a) === canonical(b);
};

/**
 * Gives every block lettered in these styles the look it has now, and takes the styles off them — what deleting a
 * style does to the blocks that use it. Their lettering doesn't change, so nothing is marked stale. Returns how many
 * blocks it changed.
 */
export function detachStylesIn(tx: Tx, styleIds: readonly number[]): number {
  if (styleIds.length === 0) return 0;
  const looks = new Map(tx.select().from(textStyles).where(inArray(textStyles.id, [...styleIds])).all().map((row) => [row.id, parseLook(row.styleJson)]));
  const blocks = tx
    .select({ pageId: pageBlocks.pageId, idx: pageBlocks.idx, styleId: pageBlocks.styleId, styleJson: pageBlocks.styleJson })
    .from(pageBlocks)
    .where(inArray(pageBlocks.styleId, [...styleIds]))
    .all();
  for (const block of blocks) {
    const own = block.styleJson ? (JSON.parse(block.styleJson) as TextStyle) : null;
    const baked = bakeStyle(block.styleId === null ? null : looks.get(block.styleId), own);
    tx.update(pageBlocks)
      .set({ styleId: null, styleJson: baked ? JSON.stringify(baked) : null })
      .where(and(eq(pageBlocks.pageId, block.pageId), eq(pageBlocks.idx, block.idx)))
      .run();
  }
  return blocks.length;
}

export class TextStyleStore {
  /** A workspace's styles in their order. */
  static async list(workspaceId: number): Promise<NamedStyle[]> {
    const rows = await db.select().from(textStyles).where(eq(textStyles.workspaceId, workspaceId)).orderBy(asc(textStyles.sortOrder), asc(textStyles.id));
    return rows.map(toNamed);
  }

  static async findById(id: number): Promise<NamedStyle | undefined> {
    const row = await db.query.textStyles.findFirst({ where: eq(textStyles.id, id) });
    return row ? toNamed(row) : undefined;
  }

  /** These styles, wherever they belong (a page copied from another workspace keeps that one's). */
  static async byIds(ids: readonly number[]): Promise<NamedStyle[]> {
    if (ids.length === 0) return [];
    const rows = await db.select().from(textStyles).where(inArray(textStyles.id, [...ids]));
    return rows.map(toNamed);
  }

  /** The workspace's style with this name, if there is one. */
  static async findByName(workspaceId: number, name: string): Promise<NamedStyle | undefined> {
    const row = await db.query.textStyles.findFirst({ where: and(eq(textStyles.workspaceId, workspaceId), eq(textStyles.name, name)) });
    return row ? toNamed(row) : undefined;
  }

  /** How many blocks, on how many pages, each of these styles letters. Every id is present, unused ones with zeros. */
  static async usage(ids: readonly number[]): Promise<Map<number, StyleUsage>> {
    const usage = new Map<number, StyleUsage>(ids.map((id) => [id, { blocks: 0, pages: 0 }]));
    if (ids.length === 0) return usage;
    const rows = await db
      .select({ styleId: pageBlocks.styleId, blocks: sql<number>`count(*)`, pages: sql<number>`count(distinct ${pageBlocks.pageId})` })
      .from(pageBlocks)
      .where(inArray(pageBlocks.styleId, [...ids]))
      .groupBy(pageBlocks.styleId);
    for (const row of rows) if (row.styleId !== null) usage.set(row.styleId, { blocks: Number(row.blocks), pages: Number(row.pages) });
    return usage;
  }

  /** A new style at the end of the workspace's list. Call after checking the name is free. */
  static async create(workspaceId: number, name: string, look: StyleLook): Promise<NamedStyle> {
    return db.transaction((tx) => {
      const last = tx.select({ max: sql<number>`coalesce(max(${textStyles.sortOrder}), 0)` }).from(textStyles).where(eq(textStyles.workspaceId, workspaceId)).get();
      const row = tx.insert(textStyles)
        .values({ workspaceId, name, styleJson: JSON.stringify(lookOf(look)), sortOrder: (last?.max ?? 0) + 1 })
        .returning()
        .get();
      return toNamed(row);
    });
  }

  /** The usual six (shared/text-styles.ts) the workspace doesn't have a style of that name for yet; returns those added. */
  static async addPresets(workspaceId: number): Promise<NamedStyle[]> {
    const taken = new Set((await TextStyleStore.list(workspaceId)).map((style) => style.name.toLowerCase()));
    const added: NamedStyle[] = [];
    for (const preset of PRESET_STYLES) {
      if (taken.has(preset.name.toLowerCase())) continue;
      added.push(await TextStyleStore.create(workspaceId, preset.name, preset.look));
    }
    return added;
  }

  /**
   * Renames, reorders or changes the look of a style. A new look marks `render` stale on every page with a block in
   * it, and those blocks as needing a render, in the same transaction; the pages are returned. Undefined when the
   * style doesn't exist.
   */
  static async update(id: number, fields: { name?: string; look?: StyleLook; sortOrder?: number }): Promise<{ style: NamedStyle; pages: Map<string, number[]> } | undefined> {
    return db.transaction((tx) => {
      const current = tx.select().from(textStyles).where(eq(textStyles.id, id)).get();
      if (!current) return undefined;
      const lookChanged = fields.look !== undefined && !sameLook(parseLook(current.styleJson), fields.look);
      const row = tx.update(textStyles)
        .set({
          name: fields.name,
          sortOrder: fields.sortOrder,
          styleJson: lookChanged && fields.look ? JSON.stringify(lookOf(fields.look)) : undefined,
          updatedAt: sql`(datetime('now'))`,
        })
        .where(eq(textStyles.id, id))
        .returning()
        .get();
      const pages = new Map<string, number[]>();
      if (!lookChanged) return { style: toNamed(row), pages };
      const blocks = tx.update(pageBlocks).set({ needsRender: true }).where(eq(pageBlocks.styleId, id)).returning({ pageId: pageBlocks.pageId, idx: pageBlocks.idx }).all();
      for (const { pageId, idx } of blocks) pages.set(pageId, [...(pages.get(pageId) ?? []), idx]);
      // Not a locked page's: nothing changes it, so it isn't made due (its blocks still say they need a burn, which
      // unlocking it turns into a render out of date)
      const locked = new Set(pages.size === 0 ? [] : tx.select({ id: pagesTable.id }).from(pagesTable).where(and(inArray(pagesTable.id, [...pages.keys()]), eq(pagesTable.locked, true))).all().map((p) => p.id));
      for (const pageId of pages.keys()) if (!locked.has(pageId)) markStaleIn(tx, pageId, ["render"]);
      return { style: toNamed(row), pages };
    });
  }

  /**
   * Marks these blocks — the page's blocks in a style whose look changed — as needing a render, and the page's render
   * stale: again, after a run that read the old look let go of the page. By block rather than by style, since the style
   * may have been deleted meanwhile and its blocks given its new look.
   */
  static async markBlocksStale(pageId: string, idxs: readonly number[]): Promise<void> {
    db.transaction((tx) => {
      const rows = tx.update(pageBlocks)
        .set({ needsRender: true })
        .where(and(eq(pageBlocks.pageId, pageId), inArray(pageBlocks.idx, [...idxs])))
        .returning({ idx: pageBlocks.idx })
        .all();
      const locked = tx.select({ locked: pagesTable.locked }).from(pagesTable).where(eq(pagesTable.id, pageId)).get()?.locked ?? false;
      if (rows.length > 0 && !locked) markStaleIn(tx, pageId, ["render"]);
    });
  }

  /**
   * Deletes a style. The blocks lettered in it keep their look — the style's fields become their own — and use no
   * named style from then on. Returns how many blocks that was, or undefined when the style doesn't exist.
   */
  static async delete(id: number): Promise<number | undefined> {
    return db.transaction((tx) => {
      if (!tx.select({ id: textStyles.id }).from(textStyles).where(eq(textStyles.id, id)).get()) return undefined;
      const detached = detachStylesIn(tx, [id]);
      tx.delete(textStyles).where(eq(textStyles.id, id)).run();
      return detached;
    });
  }

  /** Detaches every block from the workspace's styles (as {@link delete} does), before the workspace goes. */
  static detachWorkspaceIn(tx: Tx, workspaceId: number): number {
    const ids = tx.select({ id: textStyles.id }).from(textStyles).where(eq(textStyles.workspaceId, workspaceId)).all().map((r) => r.id);
    return detachStylesIn(tx, ids);
  }
}
