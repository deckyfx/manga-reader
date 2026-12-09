/**
 * What the server tells a client it can do. The extension reads this before it imports a chapter, so the flag is a
 * contract: dropping it silently would make an up-to-date extension refuse to import.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { loadRuntimeSettings, runtimeSettings, setSfxLevel } from "@/stores/settings-store";
import { call, signedIn } from "./harness";

describe("GET /api/settings", () => {
  test("reports the workspaces capability", async () => {
    const { cookie } = await signedIn("contributor");
    const settings = await call<{ capabilities: { workspaces: boolean } }>("GET", "/api/settings", undefined, { cookie });
    expect(settings.status).toBe(200);
    // Without it the popup says to update the server, rather than failing halfway through an import
    expect(settings.body.capabilities).toEqual({ workspaces: true });
  });
});

describe("choosing an engine", () => {
  const before = { ...runtimeSettings };
  afterAll(async () => {
    await call("PATCH", "/api/settings/engine", { engine: before.preferredTranslationEngine }, { cookie: (await signedIn("admin")).cookie });
    Object.assign(runtimeSettings, before);
  });

  test("is remembered, so a restart doesn't undo it", async () => {
    const { cookie } = await signedIn("admin");
    const changed = await call("PATCH", "/api/settings/engine", { engine: "local" }, { cookie });
    expect(changed.status).toBe(200);
    expect(runtimeSettings.preferredTranslationEngine).toBe("local");

    // As a restart reads it back
    runtimeSettings.preferredTranslationEngine = "auto";
    await loadRuntimeSettings();
    const remembered: string = runtimeSettings.preferredTranslationEngine;
    expect(remembered).toBe("local");
  });

  test("says which engine translates now, not only which is preferred", async () => {
    const { cookie } = await signedIn("admin");
    // The built-in model chosen: that is the one in use
    await call("PATCH", "/api/settings/engine", { engine: "local" }, { cookie });
    const local = await call<{ translation_engine_in_use: string }>("GET", "/api/settings", undefined, { cookie });
    expect(local.body.translation_engine_in_use).toBe("local");
    // The language model chosen: it is the answer whether or not it is installed, so the built-in one is not in use
    await call("PATCH", "/api/settings/engine", { engine: "llm" }, { cookie });
    const llm = await call<{ translation_engine_in_use: string }>("GET", "/api/settings", undefined, { cookie });
    expect(llm.body.translation_engine_in_use).toBe("llm");
    // `auto` is a preference, never an answer: it is worked out to one of the engines there are
    await call("PATCH", "/api/settings/engine", { engine: "auto" }, { cookie });
    const auto = await call<{ translation_engine_in_use: string }>("GET", "/api/settings", undefined, { cookie });
    expect(auto.status).toBe(200);
    expect(["local", "deepl", "sugoi"]).toContain(auto.body.translation_engine_in_use);
    await call("PATCH", "/api/settings/engine", { engine: "local" }, { cookie });
  });

  test("there is no cleaning engine to choose: the cleaning picks its method per area by itself", async () => {
    // The setting it replaced was stored and shown but never read when a page was cleaned
    const { cookie } = await signedIn("admin");
    expect((await call("PATCH", "/api/settings/inpaint-engine", { engine: "lama" }, { cookie })).status).toBe(404);
    const settings = await call<Record<string, unknown>>("GET", "/api/settings", undefined, { cookie });
    expect(settings.body).not.toHaveProperty("inpaint_engine");
  });

  test("is an admin's to change, though anyone may read the settings", async () => {
    const { cookie } = await signedIn("contributor");
    const refused = await call("PATCH", "/api/settings/engine", { engine: "deepl" }, { cookie });
    expect(refused.status).toBe(403);
    // …and the engine is unchanged by the attempt
    const unchanged: string = runtimeSettings.preferredTranslationEngine;
    expect(unchanged).toBe("local");
    expect((await call("GET", "/api/settings", undefined, { cookie })).status).toBe(200);
  });

  test("and so is how sound effects are cleaned", async () => {
    const { cookie: admin } = await signedIn("admin");
    const { cookie } = await signedIn("contributor");
    const usual = runtimeSettings.sfxLevel;
    expect((await call("PATCH", "/api/settings/sfx-level", { sfx_level: "mild" }, { cookie })).status).toBe(403);
    expect((await call("PATCH", "/api/settings/sfx-level", { sfx_level: "some" }, { cookie: admin })).status).toBe(422);
    // Saying nothing is no level: not the first one there is, which is "off"
    expect((await call("PATCH", "/api/settings/sfx-level", {}, { cookie: admin })).status).toBe(422);
    expect(runtimeSettings.sfxLevel).toBe(usual);
    expect((await call("PATCH", "/api/settings/sfx-level", { sfx_level: "mild" }, { cookie: admin })).status).toBe(200);
    // As a restart reads it back
    runtimeSettings.sfxLevel = usual;
    await loadRuntimeSettings();
    expect((await call("GET", "/api/settings", undefined, { cookie })).body.sfx_level).toBe("mild");
    await setSfxLevel(usual);
  });

  test("refuses an engine that isn't one", async () => {
    const { cookie } = await signedIn("admin");
    const refused = await call("PATCH", "/api/settings/engine", { engine: "google" }, { cookie });
    expect(refused.status).toBe(400);
    const unchanged: string = runtimeSettings.preferredTranslationEngine;
    expect(unchanged).toBe("local");
  });
});
