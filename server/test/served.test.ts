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
