/**
 * The app over a real connection.
 *
 * Every other test calls `app.handle()`, which is Elysia's router. A listening server is Bun's router in front of the
 * same handlers, and what that one hands over is not the same: see plugins/plugin-plain-params.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { app } from "@/app";
import { SESSION_COOKIE } from "@/services/auth";
import { call, png, signedIn } from "./harness";

let base = "";
beforeAll(() => {
  app.listen({ hostname: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${app.server!.port}`;
});
afterAll(async () => {
  await app.stop(true);
});

const get = (path: string, cookie: string) =>
  fetch(`${base}${path}`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}`, accept: "application/json" } });

describe("a path with a parameter in it, served", () => {
  test("a number: a workspace and its run", async () => {
    const { cookie } = await signedIn("contributor");
    const made = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: "Served" }, { cookie });

    const workspace = await get(`/studio/api/workspaces/${made.body.id}`, cookie);
    expect(workspace.status).toBe(200);
    expect(await workspace.json()).toMatchObject({ workspace: { id: made.body.id, name: "Served" } });
    expect((await get(`/studio/api/workspaces/${made.body.id}/run`, cookie)).status).toBe(200);
  });

  test("text: a page's image", async () => {
    const { cookie } = await signedIn("contributor");
    const made = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: "Served image" }, { cookie });
    const form = new FormData();
    form.append("files", new File([await png()], "1.png", { type: "image/png" }));
    form.append("start_index", "0");
    const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${made.body.id}/pages`, form, { cookie });

    const image = await get(`/studio/api/pages/${upload.body.pages[0]!.id}/files/original.png`, cookie);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toContain("image/png");
  });

  test("text and a query: a page at reading size, its headers and a browser revalidating it", async () => {
    const { cookie } = await signedIn("contributor");
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Served ${crypto.randomUUID()}` }, { cookie });
    const chapter = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie });
    const chapterId = chapter.body.unsorted[0]!.id;
    const form = new FormData();
    form.append("files", new File([await png("#3366cc", 900, 1200)], "1.png", { type: "image/png" }));
    await call("POST", `/manage/api/chapters/${chapterId}/pages`, form, { cookie });
    const read = await call<{ pages: { id: string }[] }>("GET", `/read/api/chapters/${chapterId}`, undefined, { cookie });
    const path = `/read/api/pages/${read.body.pages[0]!.id}/image?w=720&v=0`;

    const image = await get(path, cookie);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/webp");
    expect(image.headers.get("cache-control")).toBe("private, no-cache");
    const etag = image.headers.get("etag");
    expect(etag).toMatch(/^"[^"]+"$/);
    expect((await image.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const again = await fetch(`${base}${path}`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}`, "if-none-match": etag! } });
    expect(again.status).toBe(304);
    expect(again.headers.get("etag")).toBe(etag);
    // An unknown width is refused over a socket too, not served as the PNG
    expect((await get(path.replace("w=720", "w=500"), cookie)).status).toBe(422);
  });

  test("one that isn't what the route takes is refused, not a fault", async () => {
    const { cookie } = await signedIn("contributor");
    const status = (await get("/studio/api/workspaces/not-a-number", cookie)).status;
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
  });
});
