/**
 * What a browser asks of the site itself — `/` and the favicon — answers everybody alike, over a real connection,
 * where Bun's static routes for the SPA sit in front of Elysia's. Before these had a rule in the guard's table they
 * fell to its closed default: a guest going to `/` was sent to sign in instead of to /home, and a signed-in reader
 * or contributor was refused both with 403 (the favicon on every page load).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { app } from "@/app";
import { ruleFor } from "@/plugins/auth/guard";
import { SESSION_COOKIE } from "@/services/auth";
import { signedIn } from "./harness";

let base = "";
beforeAll(() => {
  app.listen({ hostname: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${app.server!.port}`;
});
afterAll(async () => {
  await app.stop(true);
});

/** A request as a browser makes it: a page navigation (`/`), or a subresource (the favicon), with or without a session. */
function ask(path: string, cookie: string | null, navigate: boolean): Promise<Response> {
  const headers: Record<string, string> = navigate
    ? { "sec-fetch-mode": "navigate", accept: "text/html" }
    : { "sec-fetch-mode": "no-cors", accept: "image/*" };
  if (cookie) headers.cookie = `${SESSION_COOKIE}=${cookie}`;
  return fetch(`${base}${path}`, { headers, redirect: "manual" });
}

describe("the site's own paths, for everybody", () => {
  const people = async (): Promise<[string, string | null][]> => [
    ["a guest", null],
    ["a reader", (await signedIn("reader")).cookie],
    ["a contributor", (await signedIn("contributor")).cookie],
  ];

  test("/ sends a guest, a reader and a contributor to /home, not to the sign-in screen and not a 403", async () => {
    for (const [, cookie] of await people()) {
      for (const navigate of [true, false]) {
        const answer = await ask("/", cookie, navigate);
        expect(answer.status).toBe(302);
        expect(answer.headers.get("location")).toBe("/home");
      }
    }
  });

  test("the favicon answers them all alike: the extension's icon", async () => {
    const icon = new Uint8Array(await Bun.file(new URL("../assets/icons/favicon-32.png", import.meta.url)).arrayBuffer());
    for (const [, cookie] of await people()) {
      for (const navigate of [false, true]) {
        const answer = await ask("/favicon.ico", cookie, navigate);
        expect(answer.status).toBe(200);
        expect(answer.headers.get("content-type")).toBe("image/png");
        expect(new Uint8Array(await answer.arrayBuffer())).toEqual(icon);
      }
    }
  });

  test("the SPA's own pages, Bun's static routes, were never behind the table and still aren't", async () => {
    for (const [, cookie] of await people()) {
      const page = await ask("/home", cookie, true);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
    }
  });

  test("the rules are exact: nothing under / or the favicon is opened with them", () => {
    expect(ruleFor("/")).toEqual({ needs: "public", sessionOnly: false });
    expect(ruleFor("/favicon.ico")).toEqual({ needs: "public", sessionOnly: false });
    expect(ruleFor("/favicon.ico/x")).toEqual({ needs: "admin", sessionOnly: true });
    expect(ruleFor("/something-new")).toEqual({ needs: "admin", sessionOnly: true });
  });
});
