/**
 * An account's own profile: the display name and email it sets itself, checked and kept tidy, an email no two
 * accounts share, and nobody else's profile within reach.
 */
import { describe, expect, test } from "bun:test";
import { ruleFor } from "@/plugins/auth/guard";
import { createApiKey } from "@/services/auth";
import { displayNameValue, emailValue } from "@/shared/account-rules";
import { call, signedIn } from "./harness";

interface Me { user: { id: number; display_name: string | null; email: string | null; show_adult: boolean } }

const me = async (cookie: string) => (await call<{ user: Me["user"] }>("GET", "/auth/api/me", undefined, { cookie })).body.user;
const patch = (cookie: string, body: Record<string, unknown>) => call<Me & { error?: string }>("PATCH", "/auth/api/me", body, { cookie });

/** An address nobody else in this run has. */
const address = () => `someone.${crypto.randomUUID().slice(0, 8)}@example.com`;

describe("editing your own profile", () => {
  test("sets the name and email, trimmed, the email lower-cased; empty takes them off", async () => {
    const { cookie } = await signedIn("reader");
    const mail = address();
    const set = await patch(cookie, { display_name: "  Mai Kobayashi ", email: `  ${mail.toUpperCase()} ` });
    expect(set.status).toBe(200);
    expect(set.body.user).toMatchObject({ display_name: "Mai Kobayashi", email: mail });
    expect(await me(cookie)).toMatchObject({ display_name: "Mai Kobayashi", email: mail });

    const cleared = await patch(cookie, { display_name: "", email: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.user).toMatchObject({ display_name: null, email: null });
  });

  test("changes only what was sent: a switch saved alone leaves the profile, and the profile the switch", async () => {
    const { cookie } = await signedIn("reader");
    await patch(cookie, { display_name: "Kept", show_adult: true });
    await patch(cookie, { email: address() });
    expect(await me(cookie)).toMatchObject({ display_name: "Kept", show_adult: true });
    await patch(cookie, { show_adult: false });
    expect((await me(cookie)).display_name).toBe("Kept");
  });

  test("refuses a name too long or holding what can't be shown, and saves nothing of that request", async () => {
    const { cookie } = await signedIn("reader");
    await patch(cookie, { display_name: "Before" });
    for (const bad of ["x".repeat(81), "two\nlines", "tab\there", "bell\u0007", "rtl\u202Eevil"]) {
      const refused = await patch(cookie, { display_name: bad, email: address() });
      expect(refused.status).toBe(422);
      expect(refused.body.error).toMatch(/display name/);
    }
    // Eighty characters of kana are eighty, not counted in UTF-16 units
    expect((await patch(cookie, { display_name: "あ".repeat(80) })).status).toBe(200);
    expect((await me(cookie)).email).toBeNull();
  });

  test("refuses an address that isn't one, and keeps the old one", async () => {
    const { cookie } = await signedIn("reader");
    const mail = address();
    await patch(cookie, { email: mail });
    for (const bad of ["plainly", "no@dot", "two@@example.com", "a b@example.com", "x@exa\u0007mple.com", `${"a".repeat(65)}@example.com`, `a@${"b".repeat(250)}.com`]) {
      const refused = await patch(cookie, { email: bad });
      expect(refused.status).toBe(422);
      expect(refused.body.error).toMatch(/email/i);
    }
    expect((await me(cookie)).email).toBe(mail);
  });

  test("one address is one account's: a second claim, in any case, is a 409 and changes nothing", async () => {
    const first = await signedIn("reader");
    const second = await signedIn("reader");
    const mail = address();
    expect((await patch(first.cookie, { email: mail })).status).toBe(200);
    await patch(second.cookie, { display_name: "Second" });

    const taken = await patch(second.cookie, { display_name: "Renamed", email: mail.toUpperCase() });
    expect(taken.status).toBe(409);
    expect(taken.body.error).toContain("already uses that email");
    // The name beside it went nowhere either
    expect(await me(second.cookie)).toMatchObject({ display_name: "Second", email: null });

    // Saving your own address again isn't a clash with yourself
    expect((await patch(first.cookie, { email: mail, display_name: "Again" })).status).toBe(200);
    // Once it's let go, somebody else may have it
    await patch(first.cookie, { email: "" });
    expect((await patch(second.cookie, { email: mail })).status).toBe(200);
  });

  test("is a person's in a browser: a guest is refused, and so is a tool's key", async () => {
    expect((await call("PATCH", "/auth/api/me", { display_name: "Nobody" })).status).toBe(401);
    const owner = await signedIn("contributor");
    const { key } = await createApiKey(owner.id, "extension");
    const byKey = await call("PATCH", "/auth/api/me", { display_name: "Through a key" }, { key });
    expect(byKey.status).toBe(403);
    expect((await me(owner.cookie)).display_name).toBeNull();
    // Reading who you are stays open, to a key as to anyone
    expect((await call("GET", "/auth/api/me", undefined, { key })).status).toBe(200);
    expect(ruleFor("/auth/api/me", "PATCH")).toEqual({ needs: "reader", sessionOnly: true });
    expect(ruleFor("/auth/api/me", "GET")).toEqual({ needs: "public", sessionOnly: false });
  });

  test("somebody else's profile is out of reach: only an admin edits another account, and not its email", async () => {
    const reader = await signedIn("reader");
    const other = await signedIn("reader");
    // The account routes that take an id are an admin's
    expect((await call("PUT", `/manage/api/users/${other.id}`, { display_name: "Hijacked" }, { cookie: reader.cookie })).status).toBe(403);
    const contributor = await signedIn("contributor");
    expect((await call("PUT", `/manage/api/users/${other.id}`, { display_name: "Hijacked" }, { cookie: contributor.cookie })).status).toBe(403);
    expect((await me(other.cookie)).display_name).toBeNull();

    // An admin may rename, by the same rules, but an email is the account's own to give
    const admin = await signedIn("admin");
    expect((await call("PUT", `/manage/api/users/${other.id}`, { display_name: "bad\nname" }, { cookie: admin.cookie })).status).toBe(422);
    const renamed = await call<{ display_name: string; email: string | null }>("PUT", `/manage/api/users/${other.id}`, { display_name: " Moderated ", email: address() }, { cookie: admin.cookie });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ display_name: "Moderated", email: null });
  });

  test("a self-registered or admin-made account is held to the same name rules", async () => {
    const admin = await signedIn("admin");
    const made = await call("POST", "/manage/api/users", { username: `named-${process.pid}`, password: "a long enough password", role: "reader", display_name: "line\nbreak" }, { cookie: admin.cookie });
    expect(made.status).toBe(422);
  });
});

describe("the field rules, which the account page uses too", () => {
  test("a display name", () => {
    expect(displayNameValue("  \uFF21\u3000name ")).toEqual({ value: "\uFF21\u3000name" });
    expect(displayNameValue("   ")).toEqual({ value: null });
    expect(displayNameValue(null)).toEqual({ value: null });
    // NFC: the same name typed with a combining accent is kept as the composed one
    expect(displayNameValue("Jose\u0301")).toEqual({ value: "Jos\u00E9" });
    expect(displayNameValue("a\u2028b").problem).toBeDefined();
  });

  test("an email address", () => {
    expect(emailValue(" Mai@Example.COM ")).toEqual({ value: "mai@example.com" });
    expect(emailValue("")).toEqual({ value: null });
    expect(emailValue("mai@example").problem).toBeDefined();
    expect(emailValue("mai@.example.com").problem).toBeDefined();
    expect(emailValue("mai@example..com").problem).toBeDefined();
    expect(emailValue("mai+manga@mail.example.co.jp")).toEqual({ value: "mai+manga@mail.example.co.jp" });
  });
});
