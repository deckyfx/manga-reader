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

describe("the Komga API, served", () => {
  test("a password over Basic, then the cookie it set: a list, a book's pages and a page image", async () => {
    const { ChapterStore, SeriesStore } = await import("@/stores/library-store");
    const { PageStore, pageDir } = await import("@/stores/page-store");
    const { historyFile } = await import("@/services/page-history");
    const { UserStore } = await import("@/stores/user-store");
    const { hashPassword } = await import("@/services/auth");
    const { join } = await import("node:path");

    const word = `served${crypto.randomUUID().slice(0, 8)}`;
    const series = await SeriesStore.insert({ title: `${word} series` });
    const chapter = await ChapterStore.insert({ seriesId: series.id, title: "One", number: "1", sortOrder: 1 });
    const page = await PageStore.createInChapter(crypto.randomUUID(), "test", chapter.id, 1, null);
    await Bun.write(join(pageDir(page.id), "original.png"), await png());
    await Bun.write(historyFile(page.id, 1), await png("#00aa00"));
    const username = `served-komga-${process.pid}`;
    await UserStore.insert({ username, passwordHash: await hashPassword("a long enough password"), role: "reader" });

    // As the extension does it: no credentials first, then Basic once the server says 401
    const anonymous = await fetch(`${base}/api/v1/libraries`);
    expect(anonymous.status).toBe(401);
    const basic = `Basic ${Buffer.from(`${username}:a long enough password`).toString("base64")}`;
    const signedIn = await fetch(`${base}/api/v1/libraries`, { headers: { authorization: basic } });
    expect(signedIn.status).toBe(200);
    const cookie = /^[^;]+/.exec(signedIn.headers.get("set-cookie") ?? "")?.[0] ?? "";
    expect(cookie).toStartWith(`${SESSION_COOKIE}=`);

    const list = await fetch(`${base}/api/v1/series/list?page=0&sort=metadata.titleSort,asc`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ condition: { allOf: [{ deleted: { operator: "isFalse" } }] }, fullTextSearch: word }),
    });
    expect(list.status).toBe(200);
    expect(((await list.json()) as { content: { id: string }[] }).content.map((entry) => entry.id)).toEqual([String(series.id)]);

    const pages = await fetch(`${base}/api/v1/books/${chapter.id}/pages`, { headers: { cookie } });
    expect(await pages.json()).toMatchObject([{ number: 1, mediaType: "image/png" }]);
    const image = await fetch(`${base}/api/v1/books/${chapter.id}/pages/1`, { headers: { cookie, accept: "image/*,*/*;q=0.8" } });
    expect([image.status, image.headers.get("content-type")]).toEqual([200, "image/png"]);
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

describe("X-Client, served", () => {
  const origin = "chrome-extension://abcdefghijklmnop";

  test("a preflight that asks to send it is allowed to", async () => {
    const res = await fetch(`${base}/api/settings`, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "GET", "access-control-request-headers": "x-api-key, x-client" },
    });
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get("access-control-allow-origin")).toBeTruthy();
    expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("x-client");
  });

  // Nothing ships below 0.0.0, but its prerelease is older still: the one client the app's own minimums refuse
  test("the app refuses a client below its minimum before it asks for a key, and /health still answers it", async () => {
    const refused = await fetch(`${base}/api/settings`, { headers: { origin, "x-client": "extension/0.0.0-old" } });
    expect(refused.status).toBe(426);
    expect(refused.headers.get("access-control-allow-origin")).toBeTruthy();
    expect(await refused.json()).toMatchObject({ client: "extension", version: "0.0.0-old", min_version: "0.0.0" });

    const health = await fetch(`${base}/health`, { headers: { origin, "x-client": "extension/0.0.0-old" } });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ api: 1, min_client: { extension: "0.0.0", desktop: "0.0.0" } });
  });

  test("no header and a junk one are served as before", async () => {
    const cases: Record<string, string>[] = [{}, { "x-client": "extension/not-a-version" }, { "x-client": "extension/0.2.1" }];
    for (const headers of cases) {
      // 401: past the client check, to the key check
      expect((await fetch(`${base}/api/settings`, { headers: { origin, accept: "application/json", ...headers } })).status).toBe(401);
    }
  });
});
