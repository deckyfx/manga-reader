/**
 * A chapter's script: every line of its pages in reading order, for the Studio's script view. Mounted inside the
 * Studio plugin, so under `/studio/api`.
 *
 * GET /studio/api/script?workspace_id=…   the lines of a workspace's pages, in its order
 * GET /studio/api/script?chapter_id=…     the lines of a chapter's pages, in reading order
 *
 * Read only: a line is edited and confirmed through PATCH /studio/api/pages/:id/blocks/:idx, the route the page editor
 * uses, so an edit here marks the same stages stale and records the same authorship as one made on the canvas.
 */
import Elysia, { t } from "elysia";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@/db/schema";
import { ErrBody } from "@/lib/schemas";
import { readingOrder } from "@/lib/mask";
import { editBlocker } from "@/plugins/studio/editable";
import { awaitsStartOver } from "@/services/page-batch";
import { lineKey, type RememberedTranslation } from "@/shared/script-line";
import { ChapterStore } from "@/stores/library-store";
import { pageDir, PageStore } from "@/stores/page-store";
import { ScriptStore, type ScriptBlockRow, type SeriesLineRow } from "@/stores/script-store";
import { WorkspaceStore } from "@/stores/workspace-store";

/** Translations offered per line from the rest of the series: the likeliest few, not every variant ever typed. */
const REMEMBERED_PER_LINE = 3;

const ScriptLine = t.Object({
  /** The block's number on its page, as the canvas shows it. */
  id: t.Integer(),
  x: t.Integer(),
  y: t.Integer(),
  w: t.Integer(),
  h: t.Integer(),
  /** Left out of cleaning (and so of translation and lettering): shown dimmed, and skipped if the reader wants. */
  include: t.Boolean(),
  source_text: t.Nullable(t.String()),
  translated_text: t.Nullable(t.String()),
  /** Its source text changed since it was translated. */
  needs_translate: t.Boolean(),
  source_edited: t.Boolean(),
  translation_edited: t.Boolean(),
  confirmed: t.Boolean(),
  /** The revision of its texts, which a save or confirmation from the script names (see `rev` on the block PATCH). */
  text_rev: t.Integer(),
});

const ScriptPage = t.Object({
  id: t.String(),
  /** Its place in the script, from 1. */
  number: t.Integer(),
  name: t.Nullable(t.String()),
  width: t.Integer(),
  height: t.Integer(),
  status: t.String(),
  finalized: t.Boolean(),
  /** original.png is there to crop each line's picture from. */
  has_original: t.Boolean(),
  /** Why its lines can't be changed now (running, finalized, about to start over); null when they can. */
  read_only: t.Nullable(t.String()),
  /** A forced run has claimed it and will start it over: read-only for now, and worth asking again soon. */
  awaits_start_over: t.Boolean(),
  /** Its text lines in reading order, excluded ones included. A finalized page shows none, whatever blocks it still holds. */
  lines: t.Array(ScriptLine),
});

const Script = t.Object({
  scope: t.Object({
    kind: t.UnionEnum(["workspace", "chapter"]),
    id: t.Integer(),
    name: t.String(),
    /** The series it belongs to, whose other chapters the remembered translations come from; null for a loose import. */
    series_id: t.Nullable(t.Integer()),
  }),
  pages: t.Array(ScriptPage),
  /** What the rest of the series translated lines of this script as, by their Japanese (see shared/script-line.ts). */
  remembered: t.Array(t.Object({ key: t.String(), en: t.String(), confirmed: t.Boolean(), count: t.Integer() })),
});

/** One page of the script. */
function scriptPage(page: Page, number: number, blocks: ScriptBlockRow[]) {
  // A finalized page has no lines to work on, even when a draft published over it copied blocks in: those are kept for
  // the readers of its transcript and context, not for editing or confirming here
  const working = page.finalizedAt !== null ? [] : blocks;
  const lines = [...working].sort(readingOrder).map((b) => ({
    id: b.idx,
    x: b.x,
    y: b.y,
    w: b.w,
    h: b.h,
    include: b.include,
    source_text: b.sourceText,
    translated_text: b.translatedText,
    needs_translate: b.needsTranslate,
    source_edited: b.sourceEdited,
    translation_edited: b.translationEdited ?? false,
    confirmed: b.confirmed,
    text_rev: b.textRev,
  }));
  return {
    id: page.id,
    number,
    name: page.name,
    width: page.width,
    height: page.height,
    status: page.status,
    finalized: page.finalizedAt !== null,
    has_original: existsSync(join(pageDir(page.id), "original.png")),
    read_only: editBlocker(page)?.error ?? null,
    awaits_start_over: awaitsStartOver(page.id),
    lines,
  };
}

/**
 * What the series' other pages translated the script's lines as: per Japanese, each English it was given, confirmed
 * ones first, then the commonest.
 */
export function rememberedTranslations(rows: readonly SeriesLineRow[], wanted: ReadonlySet<string>, exclude: ReadonlySet<string>): RememberedTranslation[] {
  const byKey = new Map<string, Map<string, RememberedTranslation>>();
  for (const row of rows) {
    if (exclude.has(row.pageId)) continue;
    const key = lineKey(row.sourceText);
    const en = row.translatedText?.trim() ?? "";
    if (!key || !en || !wanted.has(key)) continue;
    const variants = byKey.get(key) ?? new Map<string, RememberedTranslation>();
    byKey.set(key, variants);
    const known = variants.get(en);
    if (known) {
      known.count++;
      known.confirmed ||= row.confirmed;
    } else {
      variants.set(en, { key, en, confirmed: row.confirmed, count: 1 });
    }
  }
  return [...byKey.values()].flatMap((variants) =>
    [...variants.values()]
      .sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || b.count - a.count)
      .slice(0, REMEMBERED_PER_LINE));
}

export const scriptPlugin = new Elysia()
  .get(
    "/script",
    async ({ query, status }) => {
      if ((query.workspace_id === undefined) === (query.chapter_id === undefined)) {
        return status(422, { error: "give either a workspace_id or a chapter_id" });
      }
      let scope: { kind: "workspace" | "chapter"; id: number; name: string; series_id: number | null };
      let pages: Page[];
      if (query.workspace_id !== undefined) {
        const workspace = await WorkspaceStore.findById(query.workspace_id);
        if (!workspace) return status(404, { error: "workspace not found" });
        const chapter = workspace.chapterId !== null ? await ChapterStore.findById(workspace.chapterId) : undefined;
        scope = { kind: "workspace", id: workspace.id, name: workspace.name, series_id: chapter?.seriesId ?? null };
        pages = await WorkspaceStore.pages(workspace.id);
      } else {
        const chapter = await ChapterStore.findById(query.chapter_id ?? 0);
        if (!chapter) return status(404, { error: "chapter not found" });
        scope = { kind: "chapter", id: chapter.id, name: chapter.title, series_id: chapter.seriesId };
        pages = await PageStore.listByChapter(chapter.id);
      }

      const blocks = await ScriptStore.textBlocks(pages.map((page) => page.id));
      const byPage = Map.groupBy(blocks, (block) => block.pageId);
      const scriptPages = pages.map((page, i) => scriptPage(page, i + 1, byPage.get(page.id) ?? []));

      const wanted = new Set(scriptPages.flatMap((page) => page.lines.map((line) => lineKey(line.source_text))).filter(Boolean));
      const remembered = scope.series_id !== null && wanted.size > 0
        ? rememberedTranslations(await ScriptStore.seriesLines(scope.series_id), wanted, new Set(pages.map((page) => page.id)))
        : [];
      return { scope, pages: scriptPages, remembered };
    },
    {
      query: t.Object({
        workspace_id: t.Optional(t.Integer({ minimum: 1 })),
        chapter_id: t.Optional(t.Integer({ minimum: 1 })),
      }),
      response: { 200: Script, 404: ErrBody, 422: ErrBody },
    },
  );
