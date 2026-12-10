import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { clientCompatPlugin } from "@/plugins/plugin-client-compat";
import { routeHealth } from "@/plugins/route-health";
import {
  API_VERSION,
  MIN_CLIENT_VERSIONS,
  clientRefusal,
  compareVersions,
  isReleaseVersion,
  parseClientHeader,
  type ClientId,
} from "@/shared/client-compat";
import { call, signedIn } from "./harness";

describe("the X-Client header", () => {
  test("a known kind and a version", () => {
    expect(parseClientHeader("extension/0.2.1")).toEqual({ kind: "extension", version: "0.2.1" });
    expect(parseClientHeader("desktop/1.2.3")).toEqual({ kind: "desktop", version: "1.2.3" });
    expect(parseClientHeader(" Extension/0.2.1-rc.1 ")).toEqual({ kind: "extension", version: "0.2.1-rc.1" });
    expect(parseClientHeader("desktop/1.2.3+abc")).toEqual({ kind: "desktop", version: "1.2.3+abc" });
    // A word may start with a zero, and a number may be 0
    expect(parseClientHeader("extension/0.0.0-01a.0")).toEqual({ kind: "extension", version: "0.0.0-01a.0" });
  });

  test("anything else is no client at all", () => {
    for (const junk of [null, undefined, "", "extension", "extension/", "extension/1.2", "extension/v1.2.3",
      "extension/1.2.3/4", "phone/1.2.3", "/1.2.3", "extension 1.2.3", `extension/1.2.3-${"x".repeat(80)}`,
      // Leading zeros aren't semver, in the three numbers or in a numeric prerelease identifier
      "extension/01.2.3", "extension/1.02.3", "extension/1.2.03", "extension/0.0.0-01", "extension/1.0.0-rc.01"]) {
      expect(parseClientHeader(junk)).toBeNull();
    }
  });
});

describe("comparing versions", () => {
  test("by number, not by character", () => {
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
    expect(compareVersions("1.0.0", "0.99.99")).toBe(1);
    expect(compareVersions("0.2.1", "0.2.1")).toBe(0);
    expect(compareVersions("0.2.0", "0.2.1")).toBe(-1);
    expect(compareVersions("1.2.3+build.5", "1.2.3")).toBe(0);
  });

  test("a prerelease sorts below its release, in semver's order", () => {
    // semver.org §11's own example, oldest first
    const order = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11",
      "1.0.0-rc.1", "1.0.0"];
    for (let i = 0; i < order.length - 1; i++) {
      expect(compareVersions(order[i]!, order[i + 1]!)).toBe(-1);
      expect(compareVersions(order[i + 1]!, order[i]!)).toBe(1);
    }
    expect(compareVersions("0.2.0-rc.1", "0.1.9")).toBe(1);
    expect(compareVersions("1.0.0-rc.10", "1.0.0-rc.9")).toBe(1);
  });

  test("a numeric prerelease identifier too long for a double still orders exactly", () => {
    // Both are the same Number: 2^53 + 1 rounds to 2^53
    expect(compareVersions("1.0.0-9007199254740992", "1.0.0-9007199254740993")).toBe(-1);
    expect(clientRefusal({ kind: "extension", version: "1.0.0-9007199254740992" },
      { extension: "1.0.0-9007199254740993", desktop: "0.0.0" })?.min_version).toBe("1.0.0-9007199254740993");
  });

  test("something that isn't a version is an error, not a pass", () => {
    expect(() => compareVersions("0.2", "0.2.0")).toThrow("not a version: 0.2");
    expect(() => compareVersions("0.2.0", "latest")).toThrow("not a version: latest");
  });

  test("a release's version: semver without leading zeros or +build", () => {
    for (const good of ["0.1.0", "1.2.3", "10.20.30", "1.2.3-rc.1", "1.0.0-0a.1"]) expect(isReleaseVersion(good)).toBe(true);
    for (const bad of ["01.2.3", "1.02.3", "1.2.03", "1.2.3-01", "1.2.3-rc.01", "1.2.3+abc", "1.2", "v1.2.3"]) {
      expect(isReleaseVersion(bad)).toBe(false);
    }
  });

  test("the shipped minimums are versions", () => {
    for (const min of Object.values(MIN_CLIENT_VERSIONS)) expect(() => compareVersions(min, min)).not.toThrow();
  });
});

describe("refusing an old client", () => {
  const minimums = { extension: "0.2.0", desktop: "0.0.0" };
  const logged: ClientId[] = [];
  /** The plugin held to a raised minimum, beside /health and a route of no importance, as app.ts orders them. */
  const app = new Elysia()
    .use(cors())
    .use(clientCompatPlugin({ minimums, onClient: (client) => logged.push(client) }))
    .use(routeHealth)
    .get("/ping", () => ({ ok: true }));

  const ask = (path: string, client?: string) =>
    app.handle(new Request(`http://localhost${path}`, {
      headers: { origin: "chrome-extension://abcdefgh", ...(client === undefined ? {} : { "x-client": client }) },
    }));

  test("below the minimum: 426, with why and the versions, readable across origins", async () => {
    const res = await ask("/ping", "extension/0.1.0");
    expect(res.status).toBe(426);
    expect(await res.json()).toEqual({
      error: "This extension (0.1.0) is too old for this server; update it to 0.2.0 or later.",
      client: "extension",
      version: "0.1.0",
      min_version: "0.2.0",
    });
    expect(res.headers.get("access-control-allow-origin")).toBeTruthy();
    // Its own prerelease is older than the release it leads to
    expect((await ask("/ping", "extension/0.2.0-rc.1")).status).toBe(426);
  });

  test("/health answers a refused client, with the minimum it needs", async () => {
    const res = await ask("/health", "extension/0.1.0");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.api).toBe(API_VERSION);
    expect(body.min_client).toEqual(MIN_CLIENT_VERSIONS);
  });

  test("at or above the minimum, another kind, no header or a junk one: served", async () => {
    for (const client of ["extension/0.2.0", "extension/1.0.0", "desktop/0.0.1", undefined, "", "extension", "phone/0.0.1",
      "extension/old", "extension/0.1"]) {
      expect((await ask("/ping", client)).status).toBe(200);
    }
  });

  test("each kind and version served is logged once, however often it calls", async () => {
    logged.length = 0;
    for (let i = 0; i < 3; i++) await ask("/ping", "extension/0.3.0");
    await ask("/ping", "extension/0.3.1");
    await ask("/ping", "desktop/0.3.0");
    await ask("/ping", "extension/0.3.0");
    // Refused and unreadable clients aren't "in use"
    await ask("/ping", "extension/0.1.0");
    await ask("/ping", "extension/junk");
    expect(logged).toEqual([
      { kind: "extension", version: "0.3.0" },
      { kind: "extension", version: "0.3.1" },
      { kind: "desktop", version: "0.3.0" },
    ]);
  });

  test("the refusal names the desktop app as such", () => {
    expect(clientRefusal({ kind: "desktop", version: "1.0.0" }, { extension: "0.0.0", desktop: "1.1.0" })?.error)
      .toBe("This desktop app (1.0.0) is too old for this server; update it to 1.1.0 or later.");
    expect(clientRefusal({ kind: "desktop", version: "1.1.0" }, { extension: "0.0.0", desktop: "1.1.0" })).toBeNull();
  });
});

describe("what the server publishes about itself", () => {
  test("/health: the API version and each client's minimum", async () => {
    const res = await new Elysia().use(routeHealth).handle(new Request("http://localhost/health"));
    const body = await res.json();
    expect(body.api).toBe(1);
    expect(body.min_client).toEqual({ extension: "0.0.0", desktop: "0.0.0" });
  });

  test("/api/settings: the API version beside the capabilities", async () => {
    const { cookie } = await signedIn("contributor");
    const settings = await call<{ api: number; capabilities: { workspaces: boolean } }>("GET", "/api/settings", undefined, { cookie });
    expect(settings.status).toBe(200);
    expect(settings.body.api).toBe(API_VERSION);
    expect(settings.body.capabilities.workspaces).toBe(true);
  });
});
