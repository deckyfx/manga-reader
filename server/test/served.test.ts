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

  test("one that isn't what the route takes is refused, not a fault", async () => {
    const { cookie } = await signedIn("contributor");
    const status = (await get("/studio/api/workspaces/not-a-number", cookie)).status;
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
  });
});

describe("reading progress, served", () => {
  // `/read/*` is the reader's own page in Bun's router; the progress routes sit under it, and a save is a PUT sent as
  // the tab closes, so it has to reach Elysia over a socket and not be answered with the page
  test("a save, the series' places and a merge reach their routes", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const series = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Served ${crypto.randomUUID()}` }, { cookie: owner.cookie });
    const chapter = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: series.body.series.id, title: "One" }, { cookie: owner.cookie });
    const chapterId = chapter.body.unsorted[0]!.id;
    const form = new FormData();
    for (const name of ["1.png", "2.png"]) form.append("files", new File([await png()], name, { type: "image/png" }));
    await call("POST", `/manage/api/chapters/${chapterId}/pages`, form, { cookie: owner.cookie });

    const headers = { cookie: `${SESSION_COOKIE}=${reader.cookie}`, accept: "application/json", "content-type": "application/json" };
    const saved = await fetch(`${base}/read/api/progress/chapters/${chapterId}`, { method: "PUT", headers, body: JSON.stringify({ page: 1 }), keepalive: true });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ progress: { chapter_id: chapterId, page: 1, finished: false }, applied: true });

    const places = await get(`/read/api/progress/series/${series.body.series.id}`, reader.cookie);
    expect(await places.json()).toMatchObject([{ chapter_id: chapterId, page: 1 }]);

    const merged = await fetch(`${base}/read/api/progress/merge`, {
      method: "POST", headers, body: JSON.stringify({ entries: [{ chapter_id: chapterId, page: 2, finished: true, read_at: Date.now() }] }),
    });
    expect(await merged.json()).toEqual({ merged: 1, skipped: 0, accepted: [chapterId], gone: [] });
    expect((await get("/read/api/progress/continue", reader.cookie)).status).toBe(200);
  });
});
