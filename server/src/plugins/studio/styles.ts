/**
 * A workspace's named lettering styles. Mounted inside the Studio plugin, so under `/studio/api`.
 *
 * GET    /studio/api/workspaces/:id/styles            its styles in order, with how many blocks each letters
 * POST   /studio/api/workspaces/:id/styles            a new style at the end of the list
 * POST   /studio/api/workspaces/:id/styles/presets    add the usual six (dialogue, shout, …) it has no style of that name for
 * PATCH  /studio/api/workspaces/:id/styles/:styleId   rename, reorder or change the look (marks render stale where it is used)
 * DELETE /studio/api/workspaces/:id/styles/:styleId   delete it; the blocks using it keep their look as their own style
 *
 * A style's look changing is a change to every page with a block in it, so their `render` goes stale — they are not
 * burned again by themselves, as burning is a step somebody takes on purpose.
 */
import Elysia, { t } from "elysia";
import { ErrBody } from "@/lib/schemas";
import { hasPendingLock, withPageLock } from "@/queue/page-queue";
import { LookSchema, NamedStyleSchema, StyleName, toNamedStyle } from "@/plugins/studio/style-schemas";
import { TextStyleStore, type NamedStyle } from "@/stores/text-style-store";
import { WorkspaceStore } from "@/stores/workspace-store";
import { childLogger } from "@/lib/logger";

const log = childLogger("styles");

const WorkspaceParams = t.Object({ id: t.Integer({ minimum: 1 }) });
const StyleParams = t.Object({ id: t.Integer({ minimum: 1 }), styleId: t.Integer({ minimum: 1 }) });

/** These styles as the Studio gets them, with their usage. */
async function present(styles: NamedStyle[]) {
  const usage = await TextStyleStore.usage(styles.map((style) => style.id));
  return styles.map((style) => toNamedStyle(style, usage.get(style.id)));
}

/** The style, if it is this workspace's. */
async function styleOf(workspaceId: number, styleId: number): Promise<NamedStyle | undefined> {
  const style = await TextStyleStore.findById(styleId);
  return style?.workspaceId === workspaceId ? style : undefined;
}

export const stylesPlugin = new Elysia({ prefix: "/workspaces" })
  .get(
    "/:id/styles",
    async ({ params, status }) => {
      if (!(await WorkspaceStore.findById(params.id))) return status(404, { error: "workspace not found" });
      return present(await TextStyleStore.list(params.id));
    },
    { params: WorkspaceParams, response: { 200: t.Array(NamedStyleSchema), 404: ErrBody } },
  )

  .post(
    "/:id/styles",
    async ({ params, body, status }) => {
      if (!(await WorkspaceStore.findById(params.id))) return status(404, { error: "workspace not found" });
      const name = body.name.trim();
      if (!name) return status(422, { error: "give the style a name" });
      if (await TextStyleStore.findByName(params.id, name)) return status(409, { error: `this workspace already has a style called ${name}` });
      const style = await TextStyleStore.create(params.id, name, body.style ?? {});
      return status(201, toNamedStyle(style, undefined));
    },
    {
      params: WorkspaceParams,
      body: t.Object({ name: StyleName, style: t.Optional(LookSchema) }),
      response: { 201: NamedStyleSchema, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .post(
    "/:id/styles/presets",
    async ({ params, status }) => {
      if (!(await WorkspaceStore.findById(params.id))) return status(404, { error: "workspace not found" });
      const added = await TextStyleStore.addPresets(params.id);
      return { added: added.length, styles: await present(await TextStyleStore.list(params.id)) };
    },
    { params: WorkspaceParams, response: { 200: t.Object({ added: t.Integer(), styles: t.Array(NamedStyleSchema) }), 404: ErrBody } },
  )

  .patch(
    "/:id/styles/:styleId",
    async ({ params, body, status }) => {
      if (body.name === undefined && body.style === undefined && body.sort_order === undefined) return status(422, { error: "nothing to update" });
      if (!(await styleOf(params.id, params.styleId))) return status(404, { error: "style not found" });
      const name = body.name?.trim();
      if (name === "") return status(422, { error: "give the style a name" });
      if (name !== undefined) {
        const other = await TextStyleStore.findByName(params.id, name);
        if (other && other.id !== params.styleId) return status(409, { error: `this workspace already has a style called ${name}` });
      }
      const updated = await TextStyleStore.update(params.styleId, { name, look: body.style, sortOrder: body.sort_order });
      if (!updated) return status(404, { error: "style not found" });
      // A page burning right now read the old look, and its render would mark it fresh when done: once it lets go of
      // the page, it is marked again
      for (const pageId of updated.pages) {
        if (!hasPendingLock(pageId)) continue;
        void withPageLock(pageId, () => TextStyleStore.markUsersStale(params.styleId, pageId))
          .catch((err: unknown) => log.warn({ err, pageId, styleId: params.styleId }, "Couldn't mark a page stale after its style changed"));
      }
      const [style] = await present([updated.style]);
      return { style, pages_marked: updated.pages.length };
    },
    {
      params: StyleParams,
      body: t.Object({
        name: t.Optional(StyleName),
        /** The whole look, replacing the stored one. */
        style: t.Optional(LookSchema),
        sort_order: t.Optional(t.Integer({ minimum: 0, maximum: 100000 })),
      }),
      response: {
        200: t.Object({
          style: NamedStyleSchema,
          /** Pages whose render this made stale: the look changed, and they have a block in this style. */
          pages_marked: t.Integer(),
        }),
        404: ErrBody,
        409: ErrBody,
        422: ErrBody,
      },
    },
  )

  .delete(
    "/:id/styles/:styleId",
    async ({ params, status }) => {
      if (!(await styleOf(params.id, params.styleId))) return status(404, { error: "style not found" });
      const detached = await TextStyleStore.delete(params.styleId);
      if (detached === undefined) return status(404, { error: "style not found" });
      return { deleted: params.styleId, blocks_detached: detached };
    },
    {
      params: StyleParams,
      response: {
        200: t.Object({
          deleted: t.Integer(),
          /** Blocks that were lettered in it: they keep its look as their own style. */
          blocks_detached: t.Integer(),
        }),
        404: ErrBody,
      },
    },
  );
