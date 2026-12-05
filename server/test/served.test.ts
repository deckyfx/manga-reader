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
