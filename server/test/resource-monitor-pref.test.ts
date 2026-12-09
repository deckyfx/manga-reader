/**
 * Each account's choice of the server resource monitor on its pages, kept with the account, and who the monitor is
 * for at all: the client offers it only to an account the server lets read `/api/resources`.
 */
import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import { authGuard, ruleFor } from "@/plugins/auth/guard";
import { authPlugin } from "@/plugins/auth/index";
import { routeResources } from "@/plugins/route-resources";
import { SESSION_COOKIE } from "@/services/auth";
import { call, signedIn } from "./harness";

interface Me { user: { show_adult: boolean; resource_monitor: boolean } | null }

const me = async (cookie: string) => (await call<Me>("GET", "/auth/api/me", undefined, { cookie })).body.user!;

test("is on for a new account, and each account switches its own", async () => {
  const { cookie } = await signedIn("contributor");
  const other = await signedIn("contributor");
  expect((await me(cookie)).resource_monitor).toBe(true);

  const off = await call<Me>("PATCH", "/auth/api/me", { resource_monitor: false }, { cookie });
  expect(off.status).toBe(200);
  expect(off.body.user?.resource_monitor).toBe(false);
  expect((await me(cookie)).resource_monitor).toBe(false);
  expect((await me(other.cookie)).resource_monitor).toBe(true);

  expect((await call("PATCH", "/auth/api/me", { resource_monitor: true })).status).toBe(401);
});

test("one switch saved leaves the other as it was", async () => {
  const { cookie } = await signedIn("contributor");
  await call("PATCH", "/auth/api/me", { show_adult: true }, { cookie });
  await call("PATCH", "/auth/api/me", { resource_monitor: false }, { cookie });
  expect(await me(cookie)).toMatchObject({ show_adult: true, resource_monitor: false });
  await call("PATCH", "/auth/api/me", { show_adult: false }, { cookie });
  expect(await me(cookie)).toMatchObject({ show_adult: false, resource_monitor: false });
});

test("the monitor's stream is a contributor's, in a browser: a reader is never offered it", async () => {
  expect(ruleFor("/api/resources/events")).toEqual({ needs: "contributor", sessionOnly: true });
  const reader = await signedIn("reader");
  // The stream itself, behind the guard as the server mounts it; a contributor's would stay open, so only a reader asks
  const served = new Elysia().use(authGuard).use(authPlugin).use(routeResources);
  const asked = await served.handle(new Request("http://localhost/api/resources/events", { headers: { cookie: `${SESSION_COOKIE}=${reader.cookie}` } }));
  expect(asked.status).toBe(403);
});
