/**
 * Sign-in with an OpenID Connect provider, end to end against a fake one (fake-oidc.ts): the browser's part is played
 * here, with the Origin, Host and cookies a browser would send, through `app.handle()`; the provider's redirect is
 * followed by hand.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { policyFor, ruleFor } from "@/plugins/auth/guard";
import { oidcStartsPerAddress, safeNext } from "@/plugins/auth/index";
import { heldSetting, holdSetting } from "@/runtime-config";
import { hashSecret, SESSION_COOKIE } from "@/services/auth";
import { OidcFlows, type OidcFlow } from "@/services/oidc-flows";
import { forgetOidcProof, markOidcVerified, oidcClientIdentity, oidcConfig, oidcSettingsGeneration, retireOidcProof } from "@/services/oidc-settings";
import { oidcClient } from "@/services/oidc-client";
import { saveRuntimeSettings, ServerSettingStore } from "@/stores/settings-store";
import { OauthAccountStore, SessionStore, UserStore } from "@/stores/user-store";
import { FakeOidcProvider } from "./fake-oidc";
import { app, signedIn } from "./harness";

const HOST = "manga.test";
const ORIGIN = `http://${HOST}`;
const PASSWORD = "a long enough password";

const provider = new FakeOidcProvider();

/** Cookies as a browser keeps them: name → value, set and cleared by each answer's Set-Cookie. */
class Jar {
  readonly values = new Map<string, string>();
  take(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair!.indexOf("=");
      const name = pair!.slice(0, at).trim();
      const value = pair!.slice(at + 1).trim();
      if (value === "" || /max-age=0/i.test(line) || /expires=Thu, 01 Jan 1970/i.test(line)) this.values.delete(name);
      else this.values.set(name, value);
    }
  }
  header(): string {
    return [...this.values].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

/** A request from one of the server's pages, as a browser sends it. */
async function fromPage(jar: Jar, method: string, path: string, body?: unknown, origin = ORIGIN): Promise<Response> {
  const headers: Record<string, string> = { host: HOST, cookie: jar.header() };
  if (origin) headers.origin = origin;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.handle(new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
  jar.take(res);
  return res;
}

/** Follows the provider's address to where it sends the browser back, and lands there: the callback's page. */
async function throughProvider(jar: Jar, url: string): Promise<{ status: number; html: string }> {
  const atProvider = await fetch(url, { redirect: "manual" });
  const back = new URL(atProvider.headers.get("location")!);
  const res = await app.handle(new Request(back.toString(), { headers: { host: HOST, cookie: jar.header() } }));
  jar.take(res);
  return { status: res.status, html: await res.text() };
}

/** A browser signed in as a fresh account (by its session cookie), with that account. */
async function browserFor(role: "admin" | "contributor" | "reader" = "contributor") {
  const account = await signedIn(role);
  const jar = new Jar();
  jar.values.set(SESSION_COOKIE, account.cookie);
  return { account, jar };
}

/** Another session for an account, as its cookie token. */
async function browserForAccount(userId: number): Promise<{ token: string }> {
  const { startSession } = await import("@/services/auth");
  return startSession(userId, "bun test");
}

/** Links the provider's current user to an account, through the account page's flow. */
async function link(jar: Jar): Promise<{ status: number; html: string }> {
  const start = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
  expect(start.status).toBe(200);
  return throughProvider(jar, ((await start.json()) as { url: string }).url);
}

/** Signs in through the provider from a fresh browser. */
async function signIn(next?: string): Promise<{ jar: Jar; status: number; html: string }> {
  const jar = new Jar();
  const start = await fromPage(jar, "POST", "/auth/api/oidc/login", next ? { next } : {});
  expect(start.status).toBe(200);
  const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
  return { jar, ...done };
}

/** Who a browser is signed in as, by asking /me with its cookies. */
async function whoIs(jar: Jar): Promise<string | null> {
  const res = await fromPage(jar, "GET", "/auth/api/me");
  return ((await res.json()) as { user: { username: string } | null }).user?.username ?? null;
}

function setUp(enabled = true): void {
  holdSetting("OIDC_ENABLED", enabled ? "true" : "false");
  holdSetting("OIDC_ISSUER", provider.issuer);
  holdSetting("OIDC_CLIENT_ID", provider.clientId);
  holdSetting("OIDC_CLIENT_SECRET", provider.clientSecret);
}

/** Proves the settings as they are, as a test round trip would. */
const prove = () => markOidcVerified(oidcClientIdentity());

beforeAll(async () => {
  await provider.start();
});
afterAll(() => {
  provider.stop();
  for (const name of ["OIDC_ENABLED", "OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_BUTTON_TEXT", "OIDC_ONLY"] as const) holdSetting(name, undefined);
});
beforeEach(async () => {
  provider.reset();
  // A different person at the provider each time, so links made by one test never sign another in
  provider.user = { sub: `sub-${crypto.randomUUID()}`, email: "reader@example.com", username: "reader" };
  oidcClient.forget();
  // Every request here comes from the same (unknown) address: each test starts with that address's sign-ins unspent
  oidcStartsPerAddress.reset("unknown");
  setUp();
  holdSetting("OIDC_ONLY", undefined);
  await ServerSettingStore.set("oidc_verified", "");
  forgetOidcProof();
});

describe("the policy table", () => {
  test("anyone may start a sign-in and come back; testing is an admin's; the rest an account's, in a browser", () => {
    expect(policyFor("/auth/api/oidc/login")).toBe("public");
    expect(policyFor("/auth/api/oidc/callback")).toBe("public");
    expect(ruleFor("/auth/api/oidc/test", "POST")).toEqual({ needs: "admin", sessionOnly: true });
    expect(ruleFor("/auth/api/oidc/link", "POST")).toEqual({ needs: "reader", sessionOnly: true });
    expect(ruleFor("/auth/api/oidc/links/3", "DELETE")).toEqual({ needs: "reader", sessionOnly: true });
  });

  test("a route's address with a trailing slash meets the route's own rule", async () => {
    expect(ruleFor("/auth/api/oidc/test/", "POST")).toEqual({ needs: "admin", sessionOnly: true });
    const { jar } = await browserFor("reader");
    expect((await fromPage(jar, "POST", "/auth/api/oidc/test/")).status).toBe(403);
  });
});

describe("before it is proven", () => {
  test("the sign-in screen offers nothing, and a sign-in can't be started, until a test has worked", async () => {
    const jar = new Jar();
    const me = await fromPage(jar, "GET", "/auth/api/me");
    expect(((await me.json()) as { oidc: unknown }).oidc).toBeNull();
    expect((await fromPage(jar, "POST", "/auth/api/oidc/login", {})).status).toBe(403);
  });

  test("an admin's test proves the settings, and the button appears with its text", async () => {
    holdSetting("OIDC_BUTTON_TEXT", "Sign in with Pocket ID");
    const { jar } = await browserFor("admin");
    const start = await fromPage(jar, "POST", "/auth/api/oidc/test");
    expect(start.status).toBe(200);
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.status).toBe(200);
    expect(done.html).toContain("The test worked");

    const me = await fromPage(new Jar(), "GET", "/auth/api/me");
    expect(((await me.json()) as { oidc: unknown }).oidc).toEqual({ button_text: "Sign in with Pocket ID", only: false });
  });

  test("switched off, a proven provider is still not offered", async () => {
    await prove();
    setUp(false);
    const me = await fromPage(new Jar(), "GET", "/auth/api/me");
    expect(((await me.json()) as { oidc: unknown }).oidc).toBeNull();
  });

  test("a changed secret undoes the proof", async () => {
    await prove();
    holdSetting("OIDC_CLIENT_SECRET", "another secret");
    expect((await fromPage(new Jar(), "POST", "/auth/api/oidc/login", {})).status).toBe(403);
  });

  test("settings changed and changed back still need a test of their own", async () => {
    await prove();
    const { jar } = await browserFor("admin");
    const patch = (changes: Record<string, string>) => fromPage(jar, "PATCH", "/api/settings/runtime", changes);
    expect((await patch({ OIDC_CLIENT_ID: "another-client" })).status).toBe(200);
    expect((await patch({ OIDC_CLIENT_ID: provider.clientId })).status).toBe(200);
    expect((await fromPage(new Jar(), "POST", "/auth/api/oidc/login", {})).status).toBe(403);
    forgetOidcProof();
    expect((await fromPage(new Jar(), "POST", "/auth/api/oidc/login", {})).status).toBe(403);
  });

  test("a contributor can't run the test", async () => {
    const { jar } = await browserFor("contributor");
    expect((await fromPage(jar, "POST", "/auth/api/oidc/test")).status).toBe(403);
  });
});

describe("linking and signing in", () => {
  test("an identity linked from the account page signs that account in, with no second factor asked", async () => {
    const { account, jar } = await browserFor("reader");
    const linked = await link(jar);
    expect(linked.html).toContain("Linked");
    // Linking is a round trip too: it proves the settings
    const signed = await signIn("/read/series/3");
    expect(signed.status).toBe(200);
    expect(signed.html).toContain("/read/series/3");
    expect(await whoIs(signed.jar)).toBe(account.username);
  });

  test("the account page lists the link, and unlinking it stops the sign-in", async () => {
    const { jar } = await browserFor("reader");
    await link(jar);
    const listed = (await (await fromPage(jar, "GET", "/auth/api/oidc/links")).json()) as { configured: boolean; usable: boolean; links: { id: number; label: string; current: boolean }[] };
    expect(listed.configured).toBe(true);
    expect(listed.usable).toBe(true);
    expect(listed.links).toEqual([expect.objectContaining({ label: "reader@example.com", current: true })]);

    expect((await fromPage(jar, "DELETE", `/auth/api/oidc/links/${listed.links[0]!.id}`)).status).toBe(200);
    const signed = await signIn();
    expect(signed.status).toBe(400);
    expect(signed.html).toContain("linked to an account here");
    expect(await whoIs(signed.jar)).toBeNull();
  });

  test("an identity nobody linked signs nobody in, whatever its email", async () => {
    await prove();
    const existing = await signedIn("reader");
    await UserStore.update(existing.id, { email: "reader@example.com" });
    const signed = await signIn();
    expect(signed.status).toBe(400);
    expect(await whoIs(signed.jar)).toBeNull();
  });

  test("linking asks for the password", async () => {
    const { jar } = await browserFor("reader");
    expect((await fromPage(jar, "POST", "/auth/api/oidc/link", { password: "not the password" })).status).toBe(401);
  });

  test("an identity linked to one account can't be linked to another", async () => {
    const first = await browserFor("reader");
    await link(first.jar);
    const second = await browserFor("reader");
    const again = await link(second.jar);
    expect(again.status).toBe(400);
    expect(again.html).toContain("already linked to another account");
  });

  test("a suspended account isn't signed in", async () => {
    const { account, jar } = await browserFor("reader");
    await link(jar);
    await UserStore.update(account.id, { disabledAt: new Date().toISOString() });
    const signed = await signIn();
    expect(signed.status).toBe(400);
    expect(signed.html).toContain("suspended");
    expect(await whoIs(signed.jar)).toBeNull();
  });

  test("a sign-in goes on only to a page on this server", async () => {
    const { jar } = await browserFor("reader");
    await link(jar);
    const signed = await signIn("//elsewhere.example/steal");
    expect(signed.status).toBe(200);
    expect(signed.html).not.toContain("elsewhere.example");
  });
});

describe("where a sign-in goes on to", () => {
  test("a path on this server, as a browser would read it, or the start page", () => {
    expect(safeNext("/read/series/3?page=2#top")).toBe("/read/series/3?page=2#top");
    expect(safeNext(undefined)).toBe("/");
    expect(safeNext("https://evil.example/")).toBe("/");
    expect(safeNext("//evil.example/")).toBe("/");
    expect(safeNext("/\\evil.example/")).toBe("/");
    // A browser drops tabs and line breaks: these would be //evil.example to it
    expect(safeNext("/\t/evil.example/")).toBe("/");
    expect(safeNext("/\n/evil.example/")).toBe("/");
    // Dot segments resolve to a path starting with two slashes, which is another site too
    expect(safeNext("/.//evil.example/x")).toBe("/");
    expect(safeNext("/a/..//evil.example")).toBe("/");
  });
});

describe("how many may start", () => {
  test("starts arriving while nothing is discovered share one request to the provider", async () => {
    oidcClient.forget();
    const before = provider.discoveries;
    const found = await Promise.all(Array.from({ length: 10 }, () => oidcClient.discover(provider.issuer)));
    expect(new Set(found.map((m) => m.token_endpoint)).size).toBe(1);
    expect(provider.discoveries - before).toBe(1);
    // Kept once read, and read afresh once forgotten
    await oidcClient.discover(provider.issuer);
    expect(provider.discoveries - before).toBe(1);
    oidcClient.forget();
    await oidcClient.discover(provider.issuer);
    expect(provider.discoveries - before).toBe(2);
  });

  test("a discovery under way when the settings change isn't waited on by the next start", async () => {
    oidcClient.forget();
    const before = provider.discoveries;
    const first = oidcClient.discover(provider.issuer);
    oidcClient.forget();
    await Promise.all([first, oidcClient.discover(provider.issuer)]);
    expect(provider.discoveries - before).toBe(2);
  });

  test("sign-ins, links and tests each have room of their own: a flood of one pushes out none of another", () => {
    const flows = new OidcFlows(Date.now, 60_000, 3);
    const flow = (intent: OidcFlow["intent"]) => ({ intent, issuer: "i", clientId: "c", secret: "s", redirectUri: "r", codeVerifier: "v", nonce: "n", browserHash: "b", generation: 0 });
    flows.hold("test", flow("test"));
    flows.hold("link", flow("link"));
    for (let i = 0; i < 10; i++) flows.hold(`link-${i}`, flow("link"));
    for (let i = 0; i < 10; i++) flows.hold(`login-${i}`, flow("login"));
    expect(flows.take("test")).not.toBeNull();
    expect(flows.take("link")).toBeNull();
    expect(flows.take("link-9")).not.toBeNull();
  });

  test("one address can start only so many sign-ins, so it can't push out somebody else's", async () => {
    await prove();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await fromPage(new Jar(), "POST", "/auth/api/oidc/login", {})).status);
    expect(statuses.slice(0, 20).every((code) => code === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});

describe("what a flow is bound to", () => {
  test("only one of this server's pages can start one", async () => {
    await prove();
    expect((await fromPage(new Jar(), "POST", "/auth/api/oidc/login", {}, "")).status).toBe(400);
    expect((await fromPage(new Jar(), "POST", "/auth/api/oidc/login", {}, "http://evil.example")).status).toBe(400);
  });

  test("the callback refuses a browser that didn't start the flow", async () => {
    const { jar } = await browserFor("reader");
    await link(jar);
    const victim = new Jar();
    const start = await fromPage(new Jar(), "POST", "/auth/api/oidc/login", {});
    const done = await throughProvider(victim, ((await start.json()) as { url: string }).url);
    expect(done.status).toBe(400);
    expect(done.html).toContain("started elsewhere");
    expect(await whoIs(victim)).toBeNull();
  });

  test("a flow is finished once", async () => {
    const { jar } = await browserFor("reader");
    await link(jar);
    const browser = new Jar();
    const start = await fromPage(browser, "POST", "/auth/api/oidc/login", {});
    const atProvider = await fetch(((await start.json()) as { url: string }).url, { redirect: "manual" });
    const back = atProvider.headers.get("location")!;
    const binding = browser.header();
    const first = await app.handle(new Request(back, { headers: { host: HOST, cookie: binding } }));
    browser.take(first);
    // The first time it signs in, so the second is refused for being spent and nothing else
    expect(first.status).toBe(200);
    expect(await whoIs(browser)).not.toBeNull();
    const again = await app.handle(new Request(back, { headers: { host: HOST, cookie: binding } }));
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("expired");
  });

  test("settings changed while the provider was asked: the callback refuses", async () => {
    const { jar } = await browserFor("reader");
    const start = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
    holdSetting("OIDC_CLIENT_ID", "another-client");
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.status).toBe(400);
    expect(done.html).toContain("changed meanwhile");
  });

  test("a link whose session ended meanwhile links nothing", async () => {
    const { account, jar } = await browserFor("reader");
    const start = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
    jar.values.delete(SESSION_COOKIE);
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.html).toContain("signed out meanwhile");
    expect(await OauthAccountStore.listByUser(account.id)).toEqual([]);
  });

  test("a sign-out while the provider is asked links nothing", async () => {
    const { account, jar } = await browserFor("reader");
    const start = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
    // The session ends on the server while the token request waits; the browser still sends its cookie
    provider.tamper = { duringToken: () => SessionStore.delete(hashSecret(jar.values.get(SESSION_COOKIE)!)) };
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.html).toContain("Not linked");
    expect(await OauthAccountStore.listByUser(account.id)).toEqual([]);
  });

  test("an unlink while a link of the same identity is at the provider: it isn't put back", async () => {
    const { account, jar } = await browserFor("reader");
    await link(jar);
    const start = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
    const [row] = await OauthAccountStore.listByUser(account.id);
    expect((await fromPage(jar, "DELETE", `/auth/api/oidc/links/${row!.id}`)).status).toBe(200);
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.status).toBe(400);
    expect(await OauthAccountStore.listByUser(account.id)).toEqual([]);
  });

  test("an unlink while a link of the same identity is exchanging its code: it isn't put back", async () => {
    const { account, jar } = await browserFor("reader");
    await link(jar);
    const start = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
    const [row] = await OauthAccountStore.listByUser(account.id);
    // From another tab of the same account, once the callback has taken its flow
    provider.tamper = { duringToken: async () => void (await fromPage(jar, "DELETE", `/auth/api/oidc/links/${row!.id}`)) };
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.html).toContain("Not linked");
    expect(await OauthAccountStore.listByUser(account.id)).toEqual([]);
  });

  test("an unlink landing while the link's password is checked cancels that link too", async () => {
    const { account, jar } = await browserFor("reader");
    await link(jar);
    const [row] = await OauthAccountStore.listByUser(account.id);
    const verify = Bun.password.verify.bind(Bun.password);
    const spy = spyOn(Bun.password, "verify").mockImplementationOnce(async (password, hash) => {
      expect((await fromPage(jar, "DELETE", `/auth/api/oidc/links/${row!.id}`)).status).toBe(200);
      return verify(password, hash);
    });
    let start: Response;
    try {
      start = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
    } finally {
      spy.mockRestore();
    }
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.html).toContain("Not linked");
    expect(await OauthAccountStore.listByUser(account.id)).toEqual([]);
  });

  test("a callback leaves the browser's binding alone, so a flow started since in another tab still finishes", async () => {
    const { jar } = await browserFor("reader");
    const first = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
    // A second tab starts its own link while the first is back from the provider and exchanging its code
    let secondUrl = "";
    provider.tamper = {
      duringToken: async () => {
        provider.tamper = {};
        secondUrl = ((await (await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD })).json()) as { url: string }).url;
      },
    };
    expect((await throughProvider(jar, ((await first.json()) as { url: string }).url)).html).toContain("Linked");
    const second = await throughProvider(jar, secondUrl);
    expect(second.html).not.toContain("started elsewhere");
    expect(second.status).toBe(200);
  });

  test("a change of client while the provider is asked links and proves nothing", async () => {
    const { account, jar } = await browserFor("reader");
    const start = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
    provider.tamper = { duringToken: () => holdSetting("OIDC_CLIENT_ID", "another-client") };
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.html).toContain("changed meanwhile");
    expect(await OauthAccountStore.listByUser(account.id)).toEqual([]);
    expect(await ServerSettingStore.get("oidc_verified")).toBe("");
  });
});

describe("what the provider answers is checked", () => {
  const cases: [string, Partial<FakeOidcProvider["tamper"]>, string][] = [
    ["an ID token signed with a key the provider doesn't publish", { foreignKey: true }, "signature"],
    ["an ID token for another sign-in", { nonce: "someone else's" }, "nonce"],
    ["an ID token for another client", { audience: "another-client" }, "aud"],
    ["an ID token for this client and another", { audience: [provider.clientId, "another-client"] }, "other clients as well"],
    ["an expired ID token", { expiresIn: -600 }, "expired"],
    ["a refused token request", { tokenError: "invalid_grant" }, "refused the sign-in"],
  ];
  for (const [what, tamper, said] of cases) {
    test(`${what} is refused`, async () => {
      const { jar } = await browserFor("reader");
      await link(jar);
      provider.tamper = tamper;
      const signed = await signIn();
      expect(signed.status).toBe(400);
      expect(signed.html).toContain(said);
      expect(await whoIs(signed.jar)).toBeNull();
    });
  }

  test("a provider calling itself by another name isn't trusted", async () => {
    await prove();
    provider.tamper = { discoveryIssuer: "http://127.0.0.1:1" };
    const res = await fromPage(new Jar(), "POST", "/auth/api/oidc/login", {});
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain("calls itself");
  });
});

describe("races with the callback", () => {
  test("settings changed in a pause before the exchange: nothing is sent to the provider", async () => {
    const { jar } = await browserFor("reader");
    const start = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
    let exchanged = false;
    provider.tamper = { duringToken: () => { exchanged = true; } };
    // The session check just before the exchange is the pause: the client changes while it runs. It is the second
    // session lookup of the callback's request; the first is the guard's, before the callback has checked anything
    let lookups = 0;
    const touch = spyOn(SessionStore, "touch").mockImplementation(async () => {
      if (++lookups === 2) holdSetting("OIDC_CLIENT_ID", "another-client");
    });
    try {
      const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
      expect(done.html).toContain("changed meanwhile");
      expect(exchanged).toBe(false);
    } finally {
      touch.mockRestore();
    }
  });

  test("an unlink landing after the link was looked up signs nobody in", async () => {
    const { account, jar } = await browserFor("reader");
    await link(jar);
    const [row] = await OauthAccountStore.listByUser(account.id);
    // The account is read after the link: the unlink lands there, between the lookup and the session's transaction
    const findById = UserStore.findById.bind(UserStore);
    const spy = spyOn(UserStore, "findById").mockImplementationOnce(async (id: number) => {
      await OauthAccountStore.unlink(row!.id, account.id);
      return findById(id);
    });
    try {
      const signed = await signIn();
      expect(signed.status).toBe(400);
      expect(signed.html).toContain("changed while you were signing in");
      expect(await whoIs(signed.jar)).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test("switched off after the last check before the session: nobody is signed in", async () => {
    const { jar } = await browserFor("reader");
    await link(jar);
    const findById = UserStore.findById.bind(UserStore);
    const spy = spyOn(UserStore, "findById").mockImplementationOnce(async (id: number) => {
      const user = await findById(id);
      holdSetting("OIDC_ENABLED", "false");
      return user;
    });
    try {
      const signed = await signIn();
      expect(signed.status).toBe(400);
      expect(await whoIs(signed.jar)).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test("a link and the session it needs are one write: a session gone by then links nothing", () => {
    const linked = OauthAccountStore.linkWhileSessionHolds(1, "https://id.example.com", "sub-x", null, "no such session", () => true);
    expect(linked).toBe("refused");
  });

  test("a suspended account gets no link, even through a session its suspension left", async () => {
    const { account } = await browserFor("reader");
    const sessionHash = hashSecret((await browserForAccount(account.id)).token);
    await UserStore.update(account.id, { disabledAt: new Date().toISOString() });
    expect(OauthAccountStore.linkWhileSessionHolds(account.id, "https://id.example.com", "sub-z", null, sessionHash, () => true)).toBe("refused");
  });

  test("a test whose settings are changed and changed back while it is at the provider proves nothing", async () => {
    const { jar } = await browserFor("admin");
    const start = await fromPage(jar, "POST", "/auth/api/oidc/test");
    const patch = (changes: Record<string, string>) => fromPage(jar, "PATCH", "/api/settings/runtime", changes);
    expect((await patch({ OIDC_CLIENT_ID: "another-client" })).status).toBe(200);
    expect((await patch({ OIDC_CLIENT_ID: provider.clientId })).status).toBe(200);
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.html).toContain("changed meanwhile");
    expect(await ServerSettingStore.get("oidc_verified")).toBe("");
  });

  test("a link whose settings are changed and changed back while it is at the provider links nothing", async () => {
    const { account, jar } = await browserFor("reader");
    const { jar: admin } = await browserFor("admin");
    const start = await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD });
    const patch = (changes: Record<string, string>) => fromPage(admin, "PATCH", "/api/settings/runtime", changes);
    expect((await patch({ OIDC_CLIENT_ID: "another-client" })).status).toBe(200);
    expect((await patch({ OIDC_CLIENT_ID: provider.clientId })).status).toBe(200);
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.html).toContain("changed meanwhile");
    expect(await OauthAccountStore.listByUser(account.id)).toEqual([]);
    expect(await ServerSettingStore.get("oidc_verified")).toBe("");
  });

  test("settings changed and changed back during the exchange stop it after the exchange", async () => {
    const { jar } = await browserFor("admin");
    const start = await fromPage(jar, "POST", "/auth/api/oidc/test");
    const finish = oidcClient.finish.bind(oidcClient);
    const spy = spyOn(oidcClient, "finish").mockImplementationOnce(async (...args: Parameters<typeof oidcClient.finish>) => {
      const identity = await finish(...args);
      retireOidcProof();
      return identity;
    });
    try {
      const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
      expect(done.html).toContain("changed meanwhile");
      expect(await ServerSettingStore.get("oidc_verified")).toBe("");
    } finally {
      spy.mockRestore();
    }
  });

  test("an admin who is one no longer when the test comes back proves nothing, even with the session kept", async () => {
    const { account, jar } = await browserFor("admin");
    const start = await fromPage(jar, "POST", "/auth/api/oidc/test");
    await UserStore.update(account.id, { role: "reader" });
    const done = await throughProvider(jar, ((await start.json()) as { url: string }).url);
    expect(done.html).toContain("Not proven");
    expect(await ServerSettingStore.get("oidc_verified")).toBeFalsy();
  });

  test("a proof from a round trip begun before the settings changed is never recorded, even with them changed back", async () => {
    const begun = oidcSettingsGeneration();
    retireOidcProof();
    expect(markOidcVerified(oidcClientIdentity(), { generation: begun })).toBe(false);
    expect(await ServerSettingStore.get("oidc_verified")).toBe("");
    expect(markOidcVerified(oidcClientIdentity(), { generation: oidcSettingsGeneration() })).toBe(true);
  });

  test("the proof and the session it needs are one write: a session gone by then proves nothing", () => {
    const proven = markOidcVerified(oidcClientIdentity(), { generation: oidcSettingsGeneration(), allowed: () => SessionStore.holdsNow("no such session", 1, "admin") });
    expect(proven).toBe(false);
  });

  test("starting links with the right password never uses up the account's password sign-ins", async () => {
    const { jar } = await browserFor("reader");
    for (let i = 0; i < 12; i++) expect((await fromPage(jar, "POST", "/auth/api/oidc/link", { password: PASSWORD })).status).toBe(200);
  });

  test("the transactions write nothing when the settings no longer allow it", async () => {
    const { account } = await browserFor("reader");
    const sessionHash = hashSecret((await browserForAccount(account.id)).token);
    expect(OauthAccountStore.linkWhileSessionHolds(account.id, "https://id.example.com", "sub-y", null, sessionHash, () => false)).toBe("refused");
    expect(await OauthAccountStore.listByUser(account.id)).toEqual([]);
    expect(OauthAccountStore.linkWhileSessionHolds(account.id, "https://id.example.com", "sub-y", null, sessionHash, () => true)).toBe("created");

    const row = { tokenHash: hashSecret(`made-up-${crypto.randomUUID()}`), userId: account.id, expiresAt: new Date(Date.now() + 60_000).toISOString(), userAgent: null };
    expect(OauthAccountStore.startSessionIfLinked("https://id.example.com", "sub-y", row, () => false)).toBe(false);
    expect(await SessionStore.find(row.tokenHash)).toBeUndefined();
    expect(OauthAccountStore.startSessionIfLinked("https://id.example.com", "sub-y", row, () => true)).toBe(true);
    expect(await SessionStore.find(row.tokenHash)).toBeDefined();
  });
});

describe("the settings", () => {
  test("a change of client removes the proof in the same write: a restart after it, changed back, needs a test", async () => {
    await prove();
    // Saved as the route saves them, but nothing after the write runs: as if the server stopped there
    await saveRuntimeSettings({ OIDC_CLIENT_ID: "another-client" });
    expect(await ServerSettingStore.get("oidc_verified")).toBeUndefined();
    await saveRuntimeSettings({ OIDC_CLIENT_ID: provider.clientId });
    forgetOidcProof();
    expect((await fromPage(new Jar(), "POST", "/auth/api/oidc/login", {})).status).toBe(403);
  });

  test("a save that changes nothing the proof is of keeps it", async () => {
    await prove();
    await saveRuntimeSettings({ OIDC_BUTTON_TEXT: "Sign in with Pocket ID" });
    await saveRuntimeSettings({ OIDC_CLIENT_ID: provider.clientId });
    expect(await ServerSettingStore.get("oidc_verified")).toBeTruthy();
  });

  test("another issuer saved without a secret forgets the old secret; with one, or the same issuer, keeps it", async () => {
    await saveRuntimeSettings({ OIDC_ISSUER: "https://one.example.com", OIDC_CLIENT_SECRET: "first secret" });
    await saveRuntimeSettings({ OIDC_ISSUER: "https://one.example.com" });
    expect(heldSetting("OIDC_CLIENT_SECRET")).toBe("first secret");
    await saveRuntimeSettings({ OIDC_ISSUER: "https://two.example.com" });
    expect(heldSetting("OIDC_CLIENT_SECRET")).toBeUndefined();
    // What a flow would send: runtime settings are never read from the environment, so nothing else fills it in
    Bun.env.OIDC_CLIENT_SECRET = "from the environment";
    try {
      expect(oidcConfig().clientSecret).toBe("");
    } finally {
      delete Bun.env.OIDC_CLIENT_SECRET;
    }
    await saveRuntimeSettings({ OIDC_ISSUER: "https://three.example.com", OIDC_CLIENT_SECRET: "third secret" });
    expect(heldSetting("OIDC_CLIENT_SECRET")).toBe("third secret");
  });

  test("a secret is saved only with the issuer it is for, so a page from before an issuer change can't pair them wrongly", async () => {
    await saveRuntimeSettings({ OIDC_ISSUER: "https://one.example.com", OIDC_CLIENT_SECRET: "first secret" });
    await saveRuntimeSettings({ OIDC_ISSUER: "https://two.example.com" });
    await expect(saveRuntimeSettings({ OIDC_CLIENT_SECRET: "first secret" })).rejects.toThrow("issuer");
    expect(heldSetting("OIDC_CLIENT_SECRET")).toBeUndefined();
    // What the older page sends: the secret with the issuer it showed, so the two go together
    await saveRuntimeSettings({ OIDC_ISSUER: "https://one.example.com", OIDC_CLIENT_SECRET: "first secret" });
    expect(oidcConfig()).toMatchObject({ issuer: "https://one.example.com", clientSecret: "first secret" });
    // Clearing it needs no issuer
    await saveRuntimeSettings({ OIDC_CLIENT_SECRET: "" });
    expect(heldSetting("OIDC_CLIENT_SECRET")).toBeUndefined();
  });

  test("an issuer must be https, or http on this machine", async () => {
    const { settingProblem } = await import("@/runtime-config");
    expect(settingProblem("OIDC_ISSUER", "https://id.example.com")).toBeUndefined();
    expect(settingProblem("OIDC_ISSUER", "http://127.0.0.1:1411")).toBeUndefined();
    expect(settingProblem("OIDC_ISSUER", "http://id.example.com")).toContain("https");
    expect(settingProblem("OIDC_ISSUER", "https://id.example.com/?x=1")).toContain("query");
    expect(settingProblem("OIDC_BUTTON_TEXT", "x".repeat(61))).toContain("at most");
  });
});

describe("signing in with the provider only", () => {
  /** A password sign-in from a fresh browser, as the sign-in screen sends it. */
  const passwordSignIn = (username: string, password = PASSWORD) => fromPage(new Jar(), "POST", "/auth/api/login", { username, password });

  test("refuses every password, an admin's too, while the provider works; a linked account signs in through it", async () => {
    const { account: reader, jar } = await browserFor("reader");
    // Linking proves the settings, so the provider is usable from here
    await link(jar);
    const admin = await signedIn("admin");
    holdSetting("OIDC_ONLY", "true");
    for (const who of [reader, admin]) {
      const refused = await passwordSignIn(who.username);
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error: string }).error).toContain("passwords are switched off");
    }
    // A wrong password is answered the same: the refusal says nothing about the account or its password
    expect((await passwordSignIn(reader.username, "not the password at all")).status).toBe(403);
    const signed = await signIn();
    expect(await whoIs(signed.jar)).toBe(reader.username);
    // The sign-in screen is told, so it offers the provider alone
    const me = (await (await fromPage(new Jar(), "GET", "/auth/api/me")).json()) as { oidc: { only: boolean } | null };
    expect(me.oidc?.only).toBe(true);
  });

  test("gives passwords back as soon as the provider stops being usable", async () => {
    const reader = await signedIn("reader");
    await prove();
    holdSetting("OIDC_ONLY", "true");
    expect((await passwordSignIn(reader.username)).status).toBe(403);
    holdSetting("OIDC_ENABLED", "false");
    expect((await passwordSignIn(reader.username)).status).toBe(200);
    // Switched on again but changed since the test: untested, so passwords still work
    holdSetting("OIDC_ENABLED", "true");
    retireOidcProof();
    expect((await passwordSignIn(reader.username)).status).toBe(200);
  });

  test("is switched on only by an admin linked at a provider that works", async () => {
    const { jar } = await browserFor("admin");
    const patch = async (changes: Record<string, string>) => {
      const res = await fromPage(jar, "PATCH", "/api/settings/runtime", changes);
      return { status: res.status, error: res.status === 200 ? "" : ((await res.json()) as { error: string }).error };
    };
    // Untested
    expect(await patch({ OIDC_ONLY: "true" })).toEqual({ status: 400, error: expect.stringContaining("test them first") });
    await prove();
    // Tested, but this admin couldn't sign in to switch it off again
    expect(await patch({ OIDC_ONLY: "true" })).toEqual({ status: 400, error: expect.stringContaining("Link your own identity") });
    // …read as the save would write it: a value padded to look like something else is still "true"
    expect(await patch({ OIDC_ONLY: " true " })).toEqual({ status: 400, error: expect.stringContaining("Link your own identity") });
    await link(jar);
    // A save that changes the client, or switches the provider off, leaves nothing that works
    expect((await patch({ OIDC_ONLY: "true", OIDC_CLIENT_ID: "another-client" })).status).toBe(400);
    expect((await patch({ OIDC_ONLY: "true", OIDC_ENABLED: "false" })).status).toBe(400);
    expect(heldSetting("OIDC_ONLY")).toBeUndefined();
    expect(await patch({ OIDC_ONLY: "true" })).toEqual({ status: 200, error: "" });
    expect(heldSetting("OIDC_ONLY")).toBe("true");
    // Switching it off needs nothing
    expect((await patch({ OIDC_ONLY: "false" })).status).toBe(200);
  });

  test("refuses a password over Basic too, the Komga API's way in, and lets it in again with passwords", async () => {
    const reader = await signedIn("reader");
    await prove();
    holdSetting("OIDC_ONLY", "true");
    const basic = () => app.handle(new Request("http://localhost/api/v1/libraries", {
      headers: { "user-agent": "TachiyomiKomga/test", authorization: `Basic ${btoa(`${reader.username}:${PASSWORD}`)}` },
    }));
    expect((await basic()).status).toBe(401);
    holdSetting("OIDC_ONLY", undefined);
    expect((await basic()).status).toBe(200);
  });

  test("keeps an account's last identity at the provider while passwords are off; another there, or a stale one, may go", async () => {
    const { account, jar } = await browserFor("reader");
    await link(jar);
    holdSetting("OIDC_ONLY", "true");
    const unlink = (id: number) => fromPage(jar, "DELETE", `/auth/api/oidc/links/${id}`);
    const [first] = await OauthAccountStore.listByUser(account.id);
    expect((await unlink(first!.id)).status).toBe(409);
    // A second identity at the provider: either may go, but not both
    provider.user = { sub: `sub-${crypto.randomUUID()}`, email: "second@example.com", username: "second" };
    await link(jar);
    expect((await unlink(first!.id)).status).toBe(200);
    const [second] = await OauthAccountStore.listByUser(account.id);
    expect((await unlink(second!.id)).status).toBe(409);
    // One left from an earlier provider signs nobody in, and always goes
    expect(OauthAccountStore.linkWhileSessionHolds(account.id, "https://old.example.com", "sub-old", null, hashSecret(account.cookie), () => true)).toBe("created");
    const stale = (await OauthAccountStore.listByUser(account.id)).find((row) => row.provider === "https://old.example.com");
    expect((await unlink(stale!.id)).status).toBe(200);
    // With passwords back, the last one goes too
    holdSetting("OIDC_ONLY", undefined);
    expect((await unlink(second!.id)).status).toBe(200);
  });

  test("refuses a sign-in begun with a password before passwords were switched off, at its second step", async () => {
    const reader = await signedIn("reader");
    await prove();
    const { startMfaChallenge } = await import("@/services/auth");
    const step = async (path: string, body: Record<string, unknown>) => (await fromPage(new Jar(), "POST", path, body)).status;
    // The password was accepted, and the second step is still to come
    const challenge = await startMfaChallenge(reader.id, "bun test");
    holdSetting("OIDC_ONLY", "true");
    // Refused before the code is looked at: no session, whatever the code
    expect(await step("/auth/api/login/totp", { challenge, code: "000000" })).toBe(403);
    expect(await step("/auth/api/login/recovery", { challenge, code: "aaaa-bbbb" })).toBe(403);
    expect(await step("/auth/api/login/passkey/options", { challenge })).toBe(403);
    // With passwords back, the same step goes on to check the code
    holdSetting("OIDC_ONLY", undefined);
    expect(await step("/auth/api/login/totp", { challenge, code: "000000" })).toBe(401);
  });

  test("is switched off by switching the provider off, so switching it back on needs the admin's link again", async () => {
    const { jar } = await browserFor("admin");
    await link(jar);
    const patch = (changes: Record<string, string>) => fromPage(jar, "PATCH", "/api/settings/runtime", changes);
    expect((await patch({ OIDC_ONLY: "true" })).status).toBe(200);
    expect((await patch({ OIDC_ENABLED: "false" })).status).toBe(200);
    expect(heldSetting("OIDC_ONLY")).toBeUndefined();
    // Back on, the provider is offered again but passwords still work, until the switch is turned on through its check
    expect((await patch({ OIDC_ENABLED: "true" })).status).toBe(200);
    expect(heldSetting("OIDC_ONLY")).toBeUndefined();
  });

  test("the switch's last check and the unlink's are made inside their writes, so a race leaves one of them refused", async () => {
    const { account, jar } = await browserFor("admin");
    await link(jar);
    const [row] = await OauthAccountStore.listByUser(account.id);
    // The switch's last word, as the save makes it at commit: the admin's identity gone by then refuses the save
    const { oidcOnlyLastWord, issuerToKeepNow } = await import("@/services/oidc-settings");
    const lastWord = oidcOnlyLastWord({ OIDC_ONLY: "true" }, account.id)!;
    expect(lastWord()).toBeNull();
    await OauthAccountStore.unlink(row!.id, account.id);
    expect(lastWord()).toEqual({ OIDC_ONLY: expect.stringContaining("Link your own identity") });
    await expect(saveRuntimeSettings({ OIDC_ONLY: "true" }, lastWord)).rejects.toThrow("Link your own identity");
    // …and so is an admin demoted while the save was on its way, linked or not
    const { account: other, jar: otherJar } = await browserFor("admin");
    await link(otherJar);
    const otherWord = oidcOnlyLastWord({ OIDC_ONLY: "true" }, other.id)!;
    expect(otherWord()).toBeNull();
    await UserStore.update(other.id, { role: "contributor" });
    expect(otherWord()).toEqual({ OIDC_ONLY: expect.stringContaining("active admin") });
    expect(await ServerSettingStore.get("oidc_only")).not.toBe("true");
    // The unlink's own check reads the switch as stored, not only as held: a save committed a moment ago counts
    await ServerSettingStore.set("oidc_only", "true");
    expect(heldSetting("OIDC_ONLY")).toBeUndefined();
    expect(issuerToKeepNow()).toBe(provider.issuer);
    await ServerSettingStore.set("oidc_only", "false");
    expect(issuerToKeepNow()).toBeNull();
  });

  test("keeps the last admin linked at the provider an admin while passwords are off; an unlinked one may go", async () => {
    // A provider address of this test's own, so identities linked by other tests don't count here
    const issuer = `https://only-${crypto.randomUUID()}.example.com`;
    holdSetting("OIDC_ISSUER", issuer);
    await prove();
    const linked = await signedIn("admin");
    const unlinked = await signedIn("admin");
    expect(OauthAccountStore.linkWhileSessionHolds(linked.id, issuer, "sub-linked", null, hashSecret(linked.cookie), () => true)).toBe("created");
    const { jar } = await browserFor("admin");
    const put = async (id: number, body: Record<string, unknown>) => {
      const res = await fromPage(jar, "PUT", `/manage/api/users/${id}`, body);
      return { status: res.status, error: res.status === 200 ? "" : ((await res.json()) as { error: string }).error };
    };
    holdSetting("OIDC_ONLY", "true");
    expect(await put(linked.id, { role: "reader" })).toEqual({ status: 409, error: expect.stringContaining("last admin linked") });
    expect(await put(linked.id, { disabled: true })).toEqual({ status: 409, error: expect.stringContaining("last admin linked") });
    expect((await fromPage(jar, "DELETE", `/manage/api/users/${linked.id}`)).status).toBe(409);
    // An admin who couldn't sign in through the provider anyway may go, while another admin stays
    expect((await fromPage(jar, "DELETE", `/manage/api/users/${unlinked.id}`)).status).toBe(200);
    // With passwords back, the linked admin is one admin among others again
    holdSetting("OIDC_ONLY", undefined);
    expect((await put(linked.id, { role: "reader" })).status).toBe(200);
  });

  test("a password's session is written only if passwords are still on as it is, the switch read as stored too", async () => {
    const reader = await signedIn("reader");
    const { startPasswordSession } = await import("@/services/auth");
    const { passwordsRefusedNow } = await import("@/services/oidc-settings");
    const refused = startPasswordSession(reader.id, "bun test", () => true);
    expect(refused).toBeNull();
    const started = startPasswordSession(reader.id, "bun test", () => false);
    expect(await SessionStore.find(hashSecret(started!.token))).toBeDefined();
    // A save switching passwords off has committed; what is held hasn't caught up yet
    await prove();
    await ServerSettingStore.set("oidc_only", "true");
    expect(heldSetting("OIDC_ONLY")).toBeUndefined();
    expect(passwordsRefusedNow()).toBe(true);
    await ServerSettingStore.set("oidc_only", "false");
    expect(passwordsRefusedNow()).toBe(false);
  });

  test("is switched off by a change of provider, client or secret, in the same write, and by nothing else", async () => {
    holdSetting("OIDC_ONLY", "true");
    await saveRuntimeSettings({ OIDC_BUTTON_TEXT: "Sign in with Pocket ID" });
    expect(heldSetting("OIDC_ONLY")).toBe("true");
    await saveRuntimeSettings({ OIDC_CLIENT_ID: "another-client" });
    expect(heldSetting("OIDC_ONLY")).toBeUndefined();
    expect(await ServerSettingStore.get("oidc_only")).toBeUndefined();
  });
});
