/**
 * The auth boundary: what each kind of caller may reach. These are the invariants that went wrong at least once
 * while phase 5.4 was built, kept here so they can't quietly go wrong again.
 */
import { describe, expect, test } from "bun:test";
import { policyFor } from "@/plugins/auth/guard";
import { call, signedIn } from "./harness";

describe("the policy table", () => {
  test("reading needs an account; only signing in, the site's root and readiness are open", () => {
    expect(policyFor("/read/api/series")).toBe("reader");
    expect(policyFor("/read/api/pages/1/image")).toBe("reader");
    for (const open of [
      "/", "/favicon.ico", "/health",
      "/auth/api/login", "/auth/api/login/totp", "/auth/api/login/recovery", "/auth/api/login/passkey",
      "/auth/api/login/passkey/options", "/auth/api/setup", "/auth/api/register", "/auth/api/logout", "/auth/api/me",
      "/auth/api/oidc/login", "/auth/api/oidc/callback",
    ]) {
      expect(policyFor(open)).toBe("public");
    }
  });

  test("the library, the Studio and the tools need a contributor", () => {
    expect(policyFor("/manage/api/series")).toBe("contributor");
    expect(policyFor("/studio/api/pages")).toBe("contributor");
    expect(policyFor("/ocr")).toBe("contributor");
  });

  test("accounts need an admin, and anything unlisted fails closed", () => {
    expect(policyFor("/manage/api/users")).toBe("admin");
    expect(policyFor("/some/route/nobody/listed")).toBe("admin");
    expect(policyFor("/read/apizzz")).toBe("admin");
  });
});

describe("who may reach what", () => {
  test("a guest is refused reading; a reader may read but not manage", async () => {
    const guest = await call("GET", "/read/api/series");
    expect(guest.status).toBe(401);
    expect(guest.body.error).toBe("Authorization failed");
    const reader = await signedIn("reader");
    expect((await call("GET", "/read/api/series", undefined, { cookie: reader.cookie })).status).toBe(200);
    expect((await call("GET", "/studio/api/pages", undefined, { cookie: reader.cookie })).status).toBe(403);
    const refused = await call("GET", "/studio/api/pages");
    expect(refused.status).toBe(401);
    expect(refused.body.error).toBe("Authorization failed");
  });

  test("a reader may not open the Studio; a contributor may", async () => {
    const reader = await signedIn("reader");
    const contributor = await signedIn("contributor");
    expect((await call("GET", "/studio/api/pages", undefined, { cookie: reader.cookie })).status).toBe(403);
    expect((await call("GET", "/studio/api/pages", undefined, { cookie: contributor.cookie })).status).toBe(200);
  });

  test("an API key runs the tools but can't manage credentials", async () => {
    const contributor = await signedIn("contributor");
    const key = (await call("POST", "/auth/api/keys", { name: "extension" }, { cookie: contributor.cookie })).body.key as string;
    expect((await call("GET", "/api/whoami", undefined, { key })).status).toBe(200);
    expect((await call("POST", "/auth/api/keys", { name: "another" }, { key })).status).toBe(403);
    expect((await call("GET", "/auth/api/sessions", undefined, { key })).status).toBe(403);
  });

  test("an admin's key is still only a key", async () => {
    const admin = await signedIn("admin");
    const key = (await call("POST", "/auth/api/keys", { name: "admin tool" }, { cookie: admin.cookie })).body.key as string;
    expect((await call("GET", "/manage/api/users", undefined, { key })).status).toBe(403);
    expect((await call("GET", "/manage/api/users", undefined, { cookie: admin.cookie })).status).toBe(200);
  });
});
