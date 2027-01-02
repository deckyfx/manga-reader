/**
 * Named lettering styles: a workspace's dialogue, shout, thought and so on. A block lettered in one draws with its look
 * and its own fields on top; changing the style outdates the render of every page using it (without burning it), and
 * deleting it leaves its blocks looking as they did.
 */
import { describe, expect, test } from "bun:test";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { env } from "@/env";
import { withPageLock } from "@/queue/page-queue";
import { PagePipeline } from "@/services/page-pipeline";
import { FONT_FILES, getTypesetter, installedFontFile } from "@/services/typeset-service";
import { bakeStyle, lookOverride, overriddenFields, resolveStyle } from "@/shared/text-styles";
import { pageMaxFontSize, rectArea, typesetBlock, typesetPage, type FontChoice, type InstalledFont, type TypesetEntry } from "@/shared/typeset";
import { pageDir, PageStore } from "@/stores/page-store";
import { SESSION_COOKIE } from "@/services/auth";
import type { StudioPageDetail } from "../client/api";
import { addInstalledFonts, buildLettering } from "../client/studio/text/typesetter";
import { holdsHandEdits } from "@/services/hand-edits";
import { app, call, png, signedIn } from "./harness";

interface Style {
  id: number;
  workspace_id: number;
  name: string;
  style: Record<string, unknown>;
  sort_order: number;
  blocks: number;
  pages: number;
}

interface Detail {
  blocks: { id: number; style: Record<string, unknown> | null; style_id: number | null; needs_render: boolean }[];
  styles: Style[];
}

/** Pages made here so far: each gets an image of its own (see below). */
let pagesMade = 0;

/**
 * A workspace with one 200×300 near-white page holding one sound-effect block with lettering; its render marked fresh.
 * Each page's image is a colour no other test file uses: closing a workspace here leaves its pages loose, and a loose
 * page with the same image as another file's would be handed back to that file by the extension's image lookup.
 */
async function workspacePage(cookie: string): Promise<{ workspaceId: number; pageId: string }> {
  const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Styles ${crypto.randomUUID()}` }, { cookie });
  const form = new FormData();
  const colour = `#f0${(++pagesMade).toString(16).padStart(2, "0")}f7`;
  form.append("files", new File([await png(colour, 200, 300)], "1.png", { type: "image/png" }));
  form.append("start_index", "0");
  const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
  const pageId = upload.body.pages[0]!.id;
  const made = await call("POST", `/studio/api/pages/${pageId}/blocks`, {
    kind: "sfx", x: 20, y: 20, w: 160, h: 100, translated_text: "BOOM",
  }, { cookie });
  expect(made.status).toBe(200);
  await PageStore.setStage(pageId, "render", "fresh");
  await settle(pageId);
  return { workspaceId: workspace.body.id, pageId };
}

/** Clears the blocks' render flags, as a render would. */
async function settle(pageId: string): Promise<void> {
  const job = await PageStore.readJob(pageId);
  for (const b of job!.blocks) b.needs_render = false;
  PageStore.writeJob(pageId, job!);
}

const renderStatus = async (pageId: string) => (await PageStore.listStages(pageId)).find((s) => s.stage === "render")?.status;
const detail = async (pageId: string, cookie: string) => (await call<Detail>("GET", `/studio/api/pages/${pageId}`, undefined, { cookie })).body;
const newStyle = async (workspaceId: number, cookie: string, name: string, style: Record<string, unknown> = {}) =>
  call<Style>("POST", `/studio/api/workspaces/${workspaceId}/styles`, { name, style }, { cookie });

describe("a workspace's styles", () => {
  test("are made, listed in order, renamed, given a new look and deleted", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId } = await workspacePage(cookie);
    const shout = await newStyle(workspaceId, cookie, "Shout", { font: "bold", scale: 1.3 });
    expect(shout.status).toBe(201);
    expect(shout.body).toMatchObject({ name: "Shout", style: { font: "bold", scale: 1.3 }, blocks: 0, pages: 0 });
    // A field nobody sent stays absent: no alignment turns up from the enum's first value
    expect(Object.keys(shout.body.style).sort()).toEqual(["font", "scale"]);
    const thought = await newStyle(workspaceId, cookie, " Thought ", { font: "italic" });
    expect(thought.body.name).toBe("Thought");

    const listed = await call<Style[]>("GET", `/studio/api/workspaces/${workspaceId}/styles`, undefined, { cookie });
    expect(listed.body.map((s) => s.name)).toEqual(["Shout", "Thought"]);

    const renamed = await call<{ style: Style }>("PATCH", `/studio/api/workspaces/${workspaceId}/styles/${thought.body.id}`, { name: "Thinking", sort_order: 0 }, { cookie });
    expect(renamed.status).toBe(200);
    expect(renamed.body.style).toMatchObject({ name: "Thinking", style: { font: "italic" } });
    expect((await call<Style[]>("GET", `/studio/api/workspaces/${workspaceId}/styles`, undefined, { cookie })).body.map((s) => s.name)).toEqual(["Thinking", "Shout"]);

    const deleted = await call("DELETE", `/studio/api/workspaces/${workspaceId}/styles/${shout.body.id}`, undefined, { cookie });
    expect(deleted.body).toEqual({ deleted: shout.body.id, blocks_detached: 0 });
    expect((await call<Style[]>("GET", `/studio/api/workspaces/${workspaceId}/styles`, undefined, { cookie })).body.map((s) => s.name)).toEqual(["Thinking"]);
  });

  test("names are unique within a workspace, not across them", async () => {
    const { cookie } = await signedIn("contributor");
    const a = await workspacePage(cookie);
    const b = await workspacePage(cookie);
    const first = await newStyle(a.workspaceId, cookie, "Dialogue");
    expect((await newStyle(a.workspaceId, cookie, "Dialogue")).status).toBe(409);
    expect((await newStyle(b.workspaceId, cookie, "Dialogue")).status).toBe(201);
    const other = await newStyle(a.workspaceId, cookie, "Other");
    expect((await call("PATCH", `/studio/api/workspaces/${a.workspaceId}/styles/${other.body.id}`, { name: "Dialogue" }, { cookie })).status).toBe(409);
    // Another workspace's style is not found through this one
    expect((await call("PATCH", `/studio/api/workspaces/${b.workspaceId}/styles/${first.body.id}`, { name: "Mine" }, { cookie })).status).toBe(404);
    expect((await call("DELETE", `/studio/api/workspaces/${b.workspaceId}/styles/${first.body.id}`, undefined, { cookie })).status).toBe(404);
    expect((await call("GET", "/studio/api/workspaces/999999/styles", undefined, { cookie })).status).toBe(404);
  });

  test("the usual six are added once, beside styles of other names", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId } = await workspacePage(cookie);
    await newStyle(workspaceId, cookie, "shout", { font: "italic" });
    const first = await call<{ added: number; styles: Style[] }>("POST", `/studio/api/workspaces/${workspaceId}/styles/presets`, undefined, { cookie });
    expect(first.body.added).toBe(5);
    expect(first.body.styles.map((s) => s.name)).toEqual(["shout", "Dialogue", "Whisper", "Thought", "Narration", "SFX"]);
    // The one already there is left as it was
    expect(first.body.styles[0]!.style).toEqual({ font: "italic" });
    const again = await call<{ added: number }>("POST", `/studio/api/workspaces/${workspaceId}/styles/presets`, undefined, { cookie });
    expect(again.body.added).toBe(0);
  });

  test("need a contributor: nobody gets a 401, a reader a 403", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId } = await workspacePage(cookie);
    const style = await newStyle(workspaceId, cookie, "Dialogue");
    const reader = await signedIn("reader");
    const routes: [string, string, unknown?][] = [
      ["GET", `/studio/api/workspaces/${workspaceId}/styles`],
      ["POST", `/studio/api/workspaces/${workspaceId}/styles`, { name: "Mine" }],
      ["POST", `/studio/api/workspaces/${workspaceId}/styles/presets`],
      ["PATCH", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`, { name: "Mine" }],
      ["DELETE", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`],
      ["GET", "/studio/api/fonts"],
    ];
    for (const [method, path, body] of routes) {
      expect([method, path, (await call(method, path, body)).status]).toEqual([method, path, 401]);
      expect([method, path, (await call(method, path, body, { cookie: reader.cookie })).status]).toEqual([method, path, 403]);
    }
    expect((await call<Style[]>("GET", `/studio/api/workspaces/${workspaceId}/styles`, undefined, { cookie })).body.map((s) => s.name)).toEqual(["Dialogue"]);
  });

  test("a bad body is a 422", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const style = await newStyle(workspaceId, cookie, "Dialogue");
    const base = `/studio/api/workspaces/${workspaceId}/styles`;
    const refused: [string, string, unknown][] = [
      ["POST", base, {}],
      ["POST", base, { name: "" }],
      ["POST", base, { name: "   " }],
      ["POST", base, { name: "x".repeat(61) }],
      ["POST", base, { name: "Bad font", style: { font: "comic-sans" } }],
      ["POST", base, { name: "Bad path", style: { font: "../secret.ttf" } }],
      ["POST", base, { name: "Bad align", style: { align: "justify" } }],
      ["POST", base, { name: "Bad colour", style: { fill: "red" } }],
      ["POST", base, { name: "Bad scale", style: { scale: 9 } }],
      ["PATCH", `${base}/${style.body.id}`, {}],
      ["PATCH", `${base}/${style.body.id}`, { name: " " }],
      ["PATCH", `${base}/${style.body.id}`, { style: { uppercase: "yes" } }],
      ["PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: 0 }],
      ["PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: "Dialogue" }],
      ["PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: 999999 }],
      ["PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style: { font: "nope" } }],
    ];
    for (const [method, path, body] of refused) {
      expect([method, path, body, (await call(method, path, body, { cookie })).status]).toEqual([method, path, body, 422]);
    }
    // A style can't be stored with placement: a box belongs to a block
    const placed = await call<Style>("POST", base, { name: "Placed", style: { font: "italic", box: { x: 0, y: 0, w: 10, h: 10 } } }, { cookie });
    // Taken, with the box dropped by the body's normalisation: a look has no such field
    expect(placed.status).toBe(201);
    expect(Object.keys(placed.body.style)).toEqual(["font"]);
  });
});

describe("a block in a style", () => {
  test("is lettered in it, with its own fields over it, and the burn draws exactly that", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const red = await newStyle(workspaceId, cookie, "Red", { fill: "#ff0000", stroke_width: 0, font_size: 40 });
    const applied = await call<Detail>("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: red.body.id }, { cookie });
    expect(applied.status).toBe(200);
    expect(applied.body.blocks[0]).toMatchObject({ style_id: red.body.id, style: null, needs_render: true });
    expect(applied.body.styles.find((s) => s.id === red.body.id)).toMatchObject({ blocks: 1, pages: 1 });
    expect(await renderStatus(pageId)).toBe("stale");

    // The burn, on a white cleaned page
    await sharp({ create: { width: 200, height: 300, channels: 3, background: "#ffffff" } }).png().toFile(join(pageDir(pageId), "clean-text.png"));
    const burn = async () => {
      const job = await PageStore.readJob(pageId);
      await new PagePipeline(pageDir(pageId), () => {}, PageStore.repository(pageId)).render(job!);
      return inkColours(join(pageDir(pageId), "result.png"));
    };
    expect(await burn()).toEqual({ red: true, blue: false });

    // Changing the style changes the block: the render goes stale, and the next burn is in the new look
    await settle(pageId);
    await PageStore.setStage(pageId, "render", "fresh");
    const changed = await call<{ pages_marked: number }>("PATCH", `/studio/api/workspaces/${workspaceId}/styles/${red.body.id}`, {
      style: { fill: "#0000ff", stroke_width: 0, font_size: 40 },
    }, { cookie });
    expect(changed.body.pages_marked).toBe(1);
    expect(await renderStatus(pageId)).toBe("stale");
    expect((await detail(pageId, cookie)).blocks[0]!.needs_render).toBe(true);
    expect(await burn()).toEqual({ red: false, blue: true });

    // The block's own colour wins over the style's
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style: { fill: "#ff0000" } }, { cookie });
    expect(await burn()).toEqual({ red: true, blue: false });
  });

  test("a page being burned while its style changes is stale once the burn is done", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const style = await newStyle(workspaceId, cookie, "Calm", { font: "regular" });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: style.body.id }, { cookie });
    // A run holds the page: it read the old look, and will mark its render fresh when it is done
    let finish = (): void => {};
    const run = withPageLock(pageId, () => new Promise<void>((resolve) => {
      finish = resolve;
    }));
    await call("PATCH", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`, { style: { font: "italic" } }, { cookie });
    await settle(pageId);
    await PageStore.setStage(pageId, "render", "fresh");
    finish();
    await run;
    await withPageLock(pageId, async () => {});
    expect(await renderStatus(pageId)).toBe("stale");
    expect((await detail(pageId, cookie)).blocks[0]!.needs_render).toBe(true);
  });

  test("a style's new name, or the same look again, outdates nothing", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const style = await newStyle(workspaceId, cookie, "Calm", { font: "regular", fill: "#333333" });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: style.body.id }, { cookie });
    await settle(pageId);
    await PageStore.setStage(pageId, "render", "fresh");
    const renamed = await call<{ pages_marked: number }>("PATCH", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`, {
      name: "Quiet", style: { fill: "#333333", font: "regular" },
    }, { cookie });
    expect(renamed.body.pages_marked).toBe(0);
    expect(await renderStatus(pageId)).toBe("fresh");
    expect((await detail(pageId, cookie)).blocks[0]!.needs_render).toBe(false);
  });

  test("a style that letters the block the same as before outdates nothing; one that doesn't, does", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const plain = await newStyle(workspaceId, cookie, "Dialogue", {});
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: plain.body.id }, { cookie });
    expect(await renderStatus(pageId)).toBe("fresh");
    const italic = await newStyle(workspaceId, cookie, "Thought", { font: "italic" });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: italic.body.id }, { cookie });
    expect(await renderStatus(pageId)).toBe("stale");
  });

  test("is a person's choice even when it draws the block the same, so starting over warns about it", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const plain = await newStyle(workspaceId, cookie, "Dialogue", {});
    await PageStore.update(pageId, { handEdited: false });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: plain.body.id }, { cookie });
    expect(await renderStatus(pageId)).toBe("fresh");
    expect((await PageStore.findById(pageId))?.handEdited).toBe(true);
    // A page from before this was recorded shows it by the style alone: nothing else on it is a person's
    await PageStore.update(pageId, { handEdited: false });
    const job = await PageStore.readJob(pageId);
    for (const b of job!.blocks) b.translation_edited = false;
    PageStore.writeJob(pageId, job!);
    expect(await holdsHandEdits((await PageStore.findById(pageId))!)).toBe(true);
  });

  test("can only be in its own workspace's styles", async () => {
    const { cookie } = await signedIn("contributor");
    const here = await workspacePage(cookie);
    const there = await workspacePage(cookie);
    const theirs = await newStyle(there.workspaceId, cookie, "Theirs");
    const refused = await call<{ error: string }>("PATCH", `/studio/api/pages/${here.pageId}/blocks/1`, { style_id: theirs.body.id }, { cookie });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toContain("another workspace");
    const drawn = await call("POST", `/studio/api/pages/${here.pageId}/blocks`, { kind: "sfx", x: 0, y: 0, w: 10, h: 10, style_id: theirs.body.id }, { cookie });
    expect(drawn.status).toBe(422);
  });

  test("a region restored by undo comes back in its style", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const style = await newStyle(workspaceId, cookie, "Thought", { font: "italic" });
    const made = await call<Detail>("POST", `/studio/api/pages/${pageId}/blocks`, {
      kind: "sfx", x: 30, y: 150, w: 100, h: 60, translated_text: "HM", style_id: style.body.id, style: { fill: "#00ff00" },
    }, { cookie });
    expect(made.body.blocks.at(-1)).toMatchObject({ style_id: style.body.id, style: { fill: "#00ff00" } });
  });

  test("comes back from undoing its deletion in its style, or with that style's look when it can't be named again", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const kept = await newStyle(workspaceId, cookie, "Kept", { font: "italic" });
    const gone = await newStyle(workspaceId, cookie, "Gone", { font: "regular", fill: "#ff0000" });
    await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "sfx", x: 30, y: 150, w: 100, h: 60, translated_text: "HM" }, { cookie });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: kept.body.id, style: { rotation: 5 } }, { cookie });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/2`, { style_id: gone.body.id, style: { fill: "#00ff00" } }, { cookie });
    const deleted = await call<{ deleted: Record<string, unknown>[] }>("POST", `/studio/api/pages/${pageId}/blocks/delete`, { ids: [1, 2] }, { cookie });
    expect(deleted.body.deleted.map((b) => b.named_style)).toEqual([{ font: "italic" }, { font: "regular", fill: "#ff0000" }]);
    // The second style goes while the regions are deleted, so it found no block to give its look to
    await call("DELETE", `/studio/api/workspaces/${workspaceId}/styles/${gone.body.id}`, undefined, { cookie });
    const restorable = deleted.body.deleted.map((b) => ({
      idx: b.id, kind: b.kind, x: b.x, y: b.y, w: b.w, h: b.h, include: b.include, include_edited: b.include_edited,
      source_text: b.source_text, translated_text: b.translated_text, source_edited: b.source_edited,
      translation_edited: b.translation_edited, style: b.style, style_id: b.style_id, named_style: b.named_style,
    }));
    const restored = await call("POST", `/studio/api/pages/${pageId}/blocks/restore`, { blocks: restorable }, { cookie });
    expect(restored.status).toBe(200);
    const blocks = (await detail(pageId, cookie)).blocks;
    expect(blocks.find((b) => b.id === 1)).toMatchObject({ style_id: kept.body.id, style: { rotation: 5 } });
    expect(blocks.find((b) => b.id === 2)).toMatchObject({ style_id: null, style: { font: "regular", fill: "#00ff00" } });
  });

  test("comes back from undoing its deletion with the look another workspace's style had then, not the one it has now", async () => {
    const { cookie } = await signedIn("contributor");
    const here = await workspacePage(cookie);
    const there = await workspacePage(cookie);
    const theirs = await newStyle(there.workspaceId, cookie, "Theirs", { font: "regular" });
    // As a page copied from that workspace keeps it
    await PageStore.updateBlock(here.pageId, 1, { styleId: theirs.body.id });
    const deleted = await call<{ deleted: Record<string, unknown>[] }>("POST", `/studio/api/pages/${here.pageId}/blocks/delete`, { ids: [1] }, { cookie });
    expect(deleted.body.deleted[0]!.named_style).toEqual({ font: "regular" });
    await call("PATCH", `/studio/api/workspaces/${there.workspaceId}/styles/${theirs.body.id}`, { style: { font: "italic" } }, { cookie });
    const b = deleted.body.deleted[0]!;
    const restored = await call("POST", `/studio/api/pages/${here.pageId}/blocks/restore`, { blocks: [{
      idx: b.id, kind: b.kind, x: b.x, y: b.y, w: b.w, h: b.h, include: b.include, include_edited: b.include_edited,
      source_text: b.source_text, translated_text: b.translated_text, source_edited: b.source_edited,
      translation_edited: b.translation_edited, style: b.style, style_id: b.style_id, named_style: b.named_style,
    }] }, { cookie });
    expect(restored.status).toBe(200);
    expect((await detail(here.pageId, cookie)).blocks[0]).toMatchObject({ style_id: null, style: { font: "regular" } });
  });

  test("several at once go through the batch edit with the same rules: their own workspace's styles, stale only when the look changes", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const there = await workspacePage(cookie);
    await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "sfx", x: 30, y: 150, w: 100, h: 60, translated_text: "HM" }, { cookie });
    await PageStore.setStage(pageId, "render", "fresh");
    const theirs = await newStyle(there.workspaceId, cookie, "Theirs", { font: "italic" });
    const refused = await call<{ error: string }>("POST", `/studio/api/pages/${pageId}/blocks/edit`, {
      edits: [{ idx: 1, style_id: theirs.body.id }, { idx: 2, style_id: theirs.body.id }],
    }, { cookie });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toContain("another workspace");
    const plain = await newStyle(workspaceId, cookie, "Dialogue", {});
    const applied = await call<{ page: Detail; before: { style_id: number | null }[] }>("POST", `/studio/api/pages/${pageId}/blocks/edit`, {
      edits: [{ idx: 1, style_id: plain.body.id, style: null }, { idx: 2, style_id: plain.body.id, style: null }],
    }, { cookie });
    expect(applied.status).toBe(200);
    expect(applied.body.page.blocks.map((b) => b.style_id)).toEqual([plain.body.id, plain.body.id]);
    // What an undo puts back
    expect(applied.body.before.map((b) => b.style_id)).toEqual([null, null]);
    expect(await renderStatus(pageId)).toBe("fresh");
    const italic = await newStyle(workspaceId, cookie, "Thought", { font: "italic" });
    await call("POST", `/studio/api/pages/${pageId}/blocks/edit`, { edits: [{ idx: 1, style_id: italic.body.id }] }, { cookie });
    expect(await renderStatus(pageId)).toBe("stale");
  });

  test("choosing a style can leave the server to keep where the text sits, as it has it then", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const thought = await newStyle(workspaceId, cookie, "Thought", { font: "italic" });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style: { fill: "#ff0000", offset: { x: 4, y: 2 }, rotation: 5 } }, { cookie });
    const both = await call("POST", `/studio/api/pages/${pageId}/blocks/edit`, { edits: [{ idx: 1, style_id: thought.body.id, clear_look: true, style: null }] }, { cookie });
    expect(both.status).toBe(422);
    const chosen = await call<{ page: Detail }>("POST", `/studio/api/pages/${pageId}/blocks/edit`, { edits: [{ idx: 1, style_id: thought.body.id, clear_look: true }] }, { cookie });
    expect(chosen.status).toBe(200);
    expect(chosen.body.page.blocks[0]).toMatchObject({ style_id: thought.body.id, style: { offset: { x: 4, y: 2 }, rotation: 5 } });
    expect(chosen.body.page.blocks[0]!.style).not.toHaveProperty("fill");
  });

  test("a look set over a style is stored only where it differs from what the block would have anyway", () => {
    expect(lookOverride({ font: "bold" }, undefined)).toEqual({ font: undefined });
    expect(lookOverride({ font: "bold" }, { font: "italic" })).toEqual({ font: "bold" });
    expect(lookOverride({ font: "italic", align: "left" }, { font: "italic" })).toEqual({ font: undefined, align: "left" });
    expect(lookOverride({ uppercase: true, rotation: 4 }, { uppercase: false })).toEqual({ uppercase: true, rotation: 4 });
    expect(lookOverride({ font_size: undefined }, { font_size: 30 })).toEqual({ font_size: undefined });
    // The typesetter's own line height is what an unset one is; another one set by the style is overridden by it
    expect(lookOverride({ line_height: 1.1 }, undefined)).toEqual({ line_height: undefined });
    // …unless only the style's value counts (a number being stepped through in the form stays set)
    expect(lookOverride({ line_height: 1.1 }, undefined, false)).toEqual({ line_height: 1.1 });
    expect(lookOverride({ line_height: 1.3 }, { line_height: 1.3 }, false)).toEqual({ line_height: undefined });
    expect(lookOverride({ line_height: 1.1 }, { line_height: 1.4 })).toEqual({ line_height: 1.1 });
    // A colour in another case is the same colour
    expect(lookOverride({ fill: "#ff0000", stroke: "#00FF00" }, { fill: "#FF0000", stroke: "#00ff00" })).toEqual({ fill: undefined, stroke: undefined });
    expect(lookOverride({ fill: "#ff0001" }, { fill: "#FF0000" })).toEqual({ fill: "#ff0001" });
  });

  test("shows which of its fields override the style, and those can be cleared", () => {
    const named = { font: "italic" as const, fill: "#ff0000", scale: 1.3 };
    const own = { fill: "#0000ff", offset: { x: 4, y: 0 } };
    expect(resolveStyle(named, own)).toEqual({ font: "italic", fill: "#0000ff", scale: 1.3, offset: { x: 4, y: 0 } });
    expect(overriddenFields(own)).toEqual(["fill"]);
    // Without a named style a block letters exactly as it always did
    expect(resolveStyle(null, own)).toEqual(own);
    expect(resolveStyle(undefined, null)).toEqual({});
  });
});

describe("the Studio's preview", () => {
  test("letters a block in its named style with its own fields over it, as the burn does", async () => {
    const typesetter = await getTypesetter();
    const detail = (styleId: number | null, styles: { id: number; style: Record<string, unknown> }[]) => ({
      page: { width: 400, height: 600 },
      blocks: [{
        id: 1, kind: "sfx", include: true, x: 20, y: 20, w: 200, h: 100, source_text: null, translated_text: "BOOM",
        style: { stroke: "#00ff00" }, style_id: styleId, area: null,
      }],
      styles,
    }) as unknown as StudioPageDetail;
    const look = { fill: "#ff0000", stroke: "#0000ff", font: "italic" as const };
    const plan = buildLettering(detail(5, [{ id: 5, style: look }]), typesetter);
    const styled = plan.items[0]!.paths!;
    expect([styled.fill, styled.stroke]).toEqual(["#ff0000", "#00ff00"]);
    // The same glyphs the burn's resolution gives
    const page = typesetPage(typesetter, [{
      id: 1, text: "BOOM", area: rectArea({ x: 20, y: 20, w: 200, h: 100 }, false), style: resolveStyle(look, { stroke: "#00ff00" }),
    }], { width: 400, height: 600 });
    expect(styled.d).toBe(page.blocks[0]!.paths!.d);
    // Without the style, its own fields alone
    const plain = buildLettering(detail(null, []), typesetter).items[0]!.paths!;
    expect([plain.fill, plain.stroke]).toEqual(["#000000", "#00ff00"]);
  });
});

describe("deleting a style in use", () => {
  test("leaves its blocks looking as they did: its look becomes theirs, under their own fields", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const style = await newStyle(workspaceId, cookie, "Shout", { font: "bold", scale: 1.3, fill: "#ff0000" });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: style.body.id, style: { fill: "#0000ff", rotation: 10 } }, { cookie });
    await settle(pageId);
    await PageStore.setStage(pageId, "render", "fresh");

    const deleted = await call("DELETE", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`, undefined, { cookie });
    expect(deleted.body).toEqual({ deleted: style.body.id, blocks_detached: 1 });
    const after = await detail(pageId, cookie);
    expect(after.blocks[0]).toMatchObject({ style_id: null, style: { font: "bold", scale: 1.3, fill: "#0000ff", rotation: 10 } });
    expect(after.styles).toEqual([]);
    // The same lettering, so nothing to burn again
    expect(await renderStatus(pageId)).toBe("fresh");
  });

  test("while a run holds the page, the run's write keeps the look too", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const style = await newStyle(workspaceId, cookie, "Thought", { font: "italic" });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: style.body.id }, { cookie });
    // A run read the page before the style went, and writes it back after
    const job = await PageStore.readJob(pageId);
    await call("DELETE", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`, undefined, { cookie });
    PageStore.writeJob(pageId, job!);
    expect((await detail(pageId, cookie)).blocks[0]).toMatchObject({ style_id: null, style: { font: "italic" } });
  });

  test("a run that read the style before it was changed and deleted keeps the look it had when it went", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const style = await newStyle(workspaceId, cookie, "Calm", { font: "regular" });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: style.body.id }, { cookie });
    // The run reads the page while the style is still regular…
    const job = await PageStore.readJob(pageId);
    await call("PATCH", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`, { style: { font: "italic" } }, { cookie });
    await call("DELETE", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`, undefined, { cookie });
    // …and writes it back after: the italic the deletion gave the block stays
    PageStore.writeJob(pageId, job!);
    expect((await detail(pageId, cookie)).blocks[0]).toMatchObject({ style_id: null, style: { font: "italic" } });
  });

  test("a burn under way while its style is changed and deleted leaves the page stale, in the new look", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const style = await newStyle(workspaceId, cookie, "Calm", { font: "regular" });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: style.body.id }, { cookie });
    let finish = (): void => {};
    let hasRead = (): void => {};
    const read = new Promise<void>((resolve) => {
      hasRead = resolve;
    });
    const burn = withPageLock(pageId, async () => {
      // The burn reads the old look, and when done writes its blocks back as burned, with the render fresh
      const job = await PageStore.readJob(pageId);
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      hasRead();
      await finished;
      for (const b of job!.blocks) b.needs_render = false;
      PageStore.writeJob(pageId, job!);
      await PageStore.setStage(pageId, "render", "fresh");
    });
    await read;
    await call("PATCH", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`, { style: { font: "italic" } }, { cookie });
    await call("DELETE", `/studio/api/workspaces/${workspaceId}/styles/${style.body.id}`, undefined, { cookie });
    finish();
    await burn;
    await withPageLock(pageId, async () => {});
    expect(await renderStatus(pageId)).toBe("stale");
    expect((await detail(pageId, cookie)).blocks[0]).toMatchObject({ style_id: null, style: { font: "italic" }, needs_render: true });
  });

  test("closing the workspace keeps the look of the pages it leaves behind", async () => {
    const { cookie } = await signedIn("contributor");
    const { workspaceId, pageId } = await workspacePage(cookie);
    const style = await newStyle(workspaceId, cookie, "Thought", { font: "italic" });
    await call("PATCH", `/studio/api/pages/${pageId}/blocks/1`, { style_id: style.body.id }, { cookie });
    const closed = await call("DELETE", `/studio/api/workspaces/${workspaceId}?keep_pages=true`, undefined, { cookie });
    expect(closed.status).toBe(200);
    expect((await detail(pageId, cookie)).blocks[0]).toMatchObject({ style_id: null, style: { font: "italic" } });
  });

  test("bakes nothing it doesn't need to", () => {
    expect(bakeStyle({}, null)).toBeNull();
    expect(bakeStyle({ font: "italic" }, null)).toEqual({ font: "italic" });
  });
});

describe("size against the page", () => {
  test("a style's scale letters a block larger or smaller than the page's shared size, which it leaves alone", async () => {
    const typesetter = await getTypesetter();
    const page = { width: 2000, height: 3000 };
    const entry = (id: number, scale?: number): TypesetEntry => ({
      id, text: "Is that so", area: rectArea({ x: 0, y: 0, w: 600, h: 400 }, false), style: scale === undefined ? {} : { scale },
    });
    const plain = typesetPage(typesetter, [entry(1), entry(2), entry(3)], page);
    const styled = typesetPage(typesetter, [entry(1), entry(2, 1.3), entry(3, 0.8)], page);
    expect(styled.pageFontSize).toBe(plain.pageFontSize);
    const size = (id: number) => styled.blocks.find((b) => b.id === id)!.layout.fontSize;
    expect(size(1)).toBe(plain.pageFontSize);
    expect(size(2)).toBe(Math.round(plain.pageFontSize * 1.3));
    expect(size(3)).toBe(Math.round(plain.pageFontSize * 0.8));
    expect(plain.pageFontSize).toBeLessThanOrEqual(pageMaxFontSize(page.height));
    // A fixed size is still somebody's decision
    const fixed = typesetPage(typesetter, [entry(1), { ...entry(2), style: { scale: 1.3, font_size: 30 } }], page);
    expect(fixed.blocks.find((b) => b.id === 2)!.layout.fontSize).toBe(30);
  });
});

describe("installed fonts", () => {
  test("are listed, served and lettered in; a name outside the folder is refused", () => withFontsDir(async (dir) => {
    const { cookie } = await signedIn("contributor");
    // Anime Ace's italic under another name stands in for a font somebody installed
    await copyFile(FONT_FILES.italic, join(dir, "Test Face.ttf"));
    await Bun.write(join(dir, "notes.txt"), "not a font");

    const listed = await call<{ installed: { file: string; bytes: number }[] }>("GET", "/studio/api/fonts", undefined, { cookie });
    expect(listed.body.installed.map((f) => f.file)).toContain("Test Face.ttf");
    expect(listed.body.installed.map((f) => f.file)).not.toContain("notes.txt");

    const raw = (path: string) => app.handle(new Request(`http://localhost${path}`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }));
    const served = await raw("/studio/api/fonts/installed/Test%20Face.ttf");
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("font/ttf");
    expect((await raw("/studio/api/fonts/installed/Missing.ttf")).status).toBe(404);
    for (const name of ["..%2Fsecret.key", "..%2F..%2Fx.ttf", ".hidden.ttf", "notes.txt"]) {
      expect([name, (await raw(`/studio/api/fonts/installed/${name}`)).status === 200]).toEqual([name, false]);
    }

    const { workspaceId } = await workspacePage(cookie);
    expect((await newStyle(workspaceId, cookie, "Installed", { font: "Test Face.ttf" })).status).toBe(201);

    // Lettered in the installed font once it is added; until then (or if it can't be read) in the default
    const area = rectArea({ x: 0, y: 0, w: 400, h: 200 }, false);
    const draw = async (font: FontChoice | undefined, installed: InstalledFont[] = []) => {
      const typesetter = await getTypesetter(installed);
      const entry: TypesetEntry = { id: 1, text: "WHAT", area, style: font ? { font } : {} };
      return typesetBlock(typesetter, entry, { width: 1000, height: 1000 }, 40)!.paths!.d;
    };
    expect(await draw("Gone.ttf", ["Gone.ttf"])).toBe(await draw(undefined));
    expect(await draw("Test Face.ttf", ["Test Face.ttf"])).toBe(await draw("italic"));
    expect(await draw("Test Face.ttf")).not.toBe(await draw(undefined));
  }));

  test("one a style named before it was installed is lettered in once it is", () => withFontsDir(async (dir) => {
    const name = `Late ${crypto.randomUUID().slice(0, 8)}.ttf` as InstalledFont;
    expect((await getTypesetter([name])).hasFont(name)).toBe(false);
    // Asked again with nothing changed, it isn't read again
    expect((await getTypesetter([name])).hasFont(name)).toBe(false);
    await copyFile(FONT_FILES.regular, join(dir, name));
    expect((await getTypesetter([name])).hasFont(name)).toBe(true);
  }));
});

describe("Comic Neue, which comes with the server", () => {
  const FAMILY: InstalledFont[] = ["ComicNeue-Bold.ttf", "ComicNeue-BoldItalic.ttf", "ComicNeue-Italic.ttf", "ComicNeue-Regular.ttf"];

  test("is listed, served with its licence and lettered in with an empty fonts folder", () => withFontsDir(async () => {
    const { cookie } = await signedIn("contributor");
    const listed = await call<{ installed: { file: string; bytes: number; bundled: boolean }[] }>("GET", "/studio/api/fonts", undefined, { cookie });
    expect(listed.body.installed.filter((f) => f.bundled).map((f) => f.file)).toEqual(FAMILY);
    expect(listed.body.installed.every((f) => f.bytes > 10_000)).toBe(true);

    const served = await app.handle(new Request("http://localhost/studio/api/fonts/installed/ComicNeue-Regular.ttf", { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }));
    expect(served.status).toBe(200);
    expect(served.headers.get("link")).toContain("OFL.txt");
    expect((await served.arrayBuffer()).byteLength).toBe(listed.body.installed.find((f) => f.file === "ComicNeue-Regular.ttf")!.bytes);

    // Its regular face loads the rest of its family, so a bold or italic run letters in the family's own face
    const typesetter = await getTypesetter(["ComicNeue-Regular.ttf"]);
    for (const face of FAMILY) expect([face, typesetter.hasFont(face)]).toEqual([face, true]);
  }));

  test("letters lower case where Anime Ace, which has capitals only, can't", async () => {
    const typesetter = await getTypesetter(["ComicNeue-Regular.ttf"]);
    const area = rectArea({ x: 0, y: 0, w: 600, h: 200 }, false);
    const draw = (font: FontChoice, uppercase: boolean, text: string) =>
      typesetBlock(typesetter, { id: 1, text, area, style: { font, uppercase } }, { width: 1000, height: 1000 }, 40)!.paths!.d;
    expect(draw("ComicNeue-Regular.ttf", false, "Hello there")).not.toBe(draw("ComicNeue-Regular.ttf", false, "HELLO THERE"));
    expect(draw("ComicNeue-Regular.ttf", true, "Hello there")).toBe(draw("ComicNeue-Regular.ttf", false, "HELLO THERE"));
    expect(draw("ComicNeue-Regular.ttf", false, "Hello there")).not.toBe(draw("regular", false, "Hello there"));
  });

  test("says which file it read, not by the file's name (a compiled executable's is bare)", () => withFontsDir(async (dir) => {
    const bundled = await installedFontFile("ComicNeue-Regular.ttf");
    expect(bundled?.bundled).toBe(true);
    await copyFile(FONT_FILES.italic, join(dir, "ComicNeue-Regular.ttf"));
    const folder = await installedFontFile("ComicNeue-Regular.ttf");
    expect(folder?.bundled).toBe(false);
    expect(folder?.file.size).toBe(Bun.file(FONT_FILES.italic).size);
    expect(await installedFontFile("Nowhere.ttf")).toBeNull();
  }));

  test("gives way to a file of the same name in the fonts folder", () => withFontsDir(async (dir) => {
    const { cookie } = await signedIn("contributor");
    await copyFile(FONT_FILES.italic, join(dir, "ComicNeue-Regular.ttf"));
    const listed = await call<{ installed: { file: string; bytes: number; bundled: boolean }[] }>("GET", "/studio/api/fonts", undefined, { cookie });
    const regular = listed.body.installed.filter((f) => f.file === "ComicNeue-Regular.ttf");
    expect(regular).toEqual([{ file: "ComicNeue-Regular.ttf", bytes: Bun.file(FONT_FILES.italic).size, bundled: false }]);
    const served = await app.handle(new Request("http://localhost/studio/api/fonts/installed/ComicNeue-Regular.ttf", { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }));
    expect(served.headers.get("link")).toBeNull();
    expect((await served.arrayBuffer()).byteLength).toBe(Bun.file(FONT_FILES.italic).size);
  }));
});

describe("the Studio's installed fonts", () => {
  test("a font that failed to load is asked for again; one that loaded is not", async () => {
    const typesetter = await getTypesetter();
    const name = `Flaky ${crypto.randomUUID().slice(0, 8)}.ttf` as InstalledFont;
    const bytes = await Bun.file(FONT_FILES.bold).arrayBuffer();
    const real = globalThis.fetch;
    let asked = 0, up = false;
    globalThis.fetch = (async () => {
      asked++;
      return up ? new Response(bytes) : new Response("down", { status: 503 });
    }) as unknown as typeof fetch;
    try {
      expect(await addInstalledFonts(typesetter, [name])).toBe(false);
      up = true;
      expect(await addInstalledFonts(typesetter, [name])).toBe(true);
      expect(await addInstalledFonts(typesetter, [name])).toBe(false);
      expect(asked).toBe(2);
      expect(typesetter.hasFont(name)).toBe(true);
    } finally {
      globalThis.fetch = real;
    }
  });
});

/** Runs `body` with FONTS_DIR pointed at a folder of its own under the test data folder, put back afterwards. */
async function withFontsDir(body: (dir: string) => Promise<void>): Promise<void> {
  const previous = Bun.env.FONTS_DIR;
  const dir = join(env.DATA_DIR, `fonts-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  try {
    Bun.env.FONTS_DIR = dir;
    await body(dir);
  } finally {
    if (previous === undefined) delete Bun.env.FONTS_DIR;
    else Bun.env.FONTS_DIR = previous;
  }
}

describe("the doctor", () => {
  test("says which installed fonts load, and which letter as Anime Ace because they can't be read", async () => {
    const { fonts } = await import("@/commands/doctor");
    const previous = Bun.env.FONTS_DIR;
    const dir = join(env.DATA_DIR, `fonts-${crypto.randomUUID()}`);
    try {
      Bun.env.FONTS_DIR = dir;
      expect((await fonts()).at(-1)).toMatchObject({ state: "ok", detail: expect.stringContaining("none installed") });
      expect(await fonts()).toContainEqual({ area: "fonts", state: "ok", detail: expect.stringContaining("4 built in beside Anime Ace") });
      await mkdir(dir, { recursive: true });
      await copyFile(FONT_FILES.regular, join(dir, "Good.ttf"));
      expect((await fonts()).at(-1)).toMatchObject({ state: "ok", detail: expect.stringContaining("1 installed") });
      await Bun.write(join(dir, "Broken.otf"), "not a font at all");
      expect((await fonts()).at(-1)).toMatchObject({ state: "warn", detail: expect.stringContaining("Broken.otf") });
    } finally {
      if (previous === undefined) delete Bun.env.FONTS_DIR;
      else Bun.env.FONTS_DIR = previous;
    }
  });
});

/** Whether the image holds clearly red and clearly blue pixels. */
async function inkColours(path: string): Promise<{ red: boolean; blue: boolean }> {
  const { data } = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let red = false, blue = false;
  for (let p = 0; p < data.length; p += 3) {
    const [r, g, b] = [data[p]!, data[p + 1]!, data[p + 2]!];
    if (r > 200 && g < 60 && b < 60) red = true;
    if (b > 200 && r < 60 && g < 60) blue = true;
  }
  return { red, blue };
}
