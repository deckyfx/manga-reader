/** Whether this extension and a server agree, from `/health`, and what a 426 from any call says. */
import { describe, expect, test } from "bun:test";
import { errorMessage } from "../src/api";
import { UPDATE_HINT, compatNotice, compatVerdict, refusalFromResponse, refusalMessage } from "../src/server-compat";

const current = { api: 1, min_client: { extension: "0.0.0", desktop: "0.0.0" } };

describe("compatVerdict", () => {
  test("ok: the API this extension speaks, and a minimum it meets", () => {
    expect(compatVerdict(current, "0.2.1")).toEqual({ state: "ok" });
    expect(compatVerdict({ ...current, min_client: { extension: "0.2.1" } }, "0.2.1")).toEqual({ state: "ok" });
  });

  test("a server from before the contract sends no api at all: older than this extension", () => {
    expect(compatVerdict({}, "0.2.1")).toEqual({ state: "server-older", api: null });
  });

  test("a server speaking an older API is older too", () => {
    expect(compatVerdict({ api: 0 }, "0.2.1")).toEqual({ state: "server-older", api: 0 });
  });

  test("a junk api is read as none", () => {
    expect(compatVerdict({ api: 1.5 }, "0.2.1")).toEqual({ state: "server-older", api: null });
  });

  test("a server speaking a newer API: this extension may be missing things", () => {
    expect(compatVerdict({ ...current, api: 2 }, "0.2.1")).toEqual({ state: "server-newer", api: 2 });
  });

  test("below the server's minimum: too old", () => {
    expect(compatVerdict({ ...current, min_client: { extension: "0.3.0" } }, "0.2.1"))
      .toEqual({ state: "extension-too-old", version: "0.2.1", minVersion: "0.3.0" });
  });

  test("too old outranks a newer API, since nothing else works until it updates", () => {
    expect(compatVerdict({ api: 2, min_client: { extension: "1.0.0" } }, "0.2.1").state).toBe("extension-too-old");
  });

  test("a prerelease sorts below its release, so it is too old for a minimum of that release", () => {
    expect(compatVerdict({ ...current, min_client: { extension: "0.2.1" } }, "0.2.1-beta.1"))
      .toEqual({ state: "extension-too-old", version: "0.2.1-beta.1", minVersion: "0.2.1" });
    expect(compatVerdict({ ...current, min_client: { extension: "0.2.0" } }, "0.2.1-beta.1")).toEqual({ state: "ok" });
  });

  test("a version that can't be compared decides nothing, rather than throwing", () => {
    // Chrome allows a fourth number, which semver doesn't
    expect(compatVerdict({ ...current, min_client: { extension: "9.0.0" } }, "0.2.1.4")).toEqual({ state: "ok" });
    expect(compatVerdict({ ...current, min_client: { extension: "latest" } }, "0.2.1")).toEqual({ state: "ok" });
  });
});

describe("compatNotice", () => {
  test("nothing to say when they agree", () => {
    expect(compatNotice({ state: "ok" })).toBeNull();
  });

  test("too old is the loud one, names both versions and says how to update", () => {
    const notice = compatNotice({ state: "extension-too-old", version: "0.2.1", minVersion: "0.3.0" });
    expect(notice?.tone).toBe("bad");
    expect(notice?.text).toContain("0.3.0");
    expect(notice?.text).toContain("0.2.1");
    expect(notice?.text).toContain(UPDATE_HINT);
  });

  test("the update line covers both ways the extension is installed", () => {
    expect(UPDATE_HINT).toContain("Chrome Web Store");
    expect(UPDATE_HINT).toContain("unpacked");
    expect(UPDATE_HINT).toContain("reload the extension");
  });

  test("too old says region scan works only with reading and translating both in the browser", () => {
    const notice = compatNotice({ state: "extension-too-old", version: "0.2.1", minVersion: "0.3.0" });
    expect(notice?.text).toContain("both reading and translating set to This browser");
  });

  test("an older server promises nothing is greyed out, only that it may ask for an update", () => {
    const notice = compatNotice({ state: "server-older", api: null });
    expect(notice?.text).not.toContain("greyed out");
    expect(notice?.text).toContain("say the server needs updating");
  });

  test("an older or newer server is a soft warning", () => {
    expect(compatNotice({ state: "server-older", api: null })).toMatchObject({ tone: "warn", title: "Your server is older than this extension" });
    const newer = compatNotice({ state: "server-newer", api: 2 }, 1);
    expect(newer).toMatchObject({ tone: "warn", title: "Your server is newer than this extension" });
    expect(newer?.text).toContain("version 2 of the API and this extension version 1");
  });
});

describe("a 426 from the server", () => {
  const refusal = {
    error: "This extension (0.2.1) is too old for this server; update it to 0.3.0 or later.",
    client: "extension",
    version: "0.2.1",
    min_version: "0.3.0",
  };

  test("says the server's words and how to update", () => {
    expect(refusalMessage(426, refusal)).toBe(`${refusal.error} ${UPDATE_HINT}`);
  });

  test("a body without words still says what happened", () => {
    expect(refusalMessage(426, null)).toBe(`This extension is too old for this server. ${UPDATE_HINT}`);
    expect(refusalMessage(426, "<html>")).toBe(`This extension is too old for this server. ${UPDATE_HINT}`);
  });

  test("any other status is not its business", () => {
    expect(refusalMessage(401, refusal)).toBeNull();
    expect(refusalMessage(500, refusal)).toBeNull();
  });

  test("every Eden call's message goes through it", () => {
    expect(errorMessage({ status: 426, value: refusal })).toBe(`${refusal.error} ${UPDATE_HINT}`);
    // Anything else is told as before
    expect(errorMessage({ status: 401, value: { error: "Unauthorized" } })).toBe("Unauthorized");
  });

  test("a raw response's body is read only when it is a 426", async () => {
    expect(await refusalFromResponse(Response.json(refusal, { status: 426 }))).toBe(`${refusal.error} ${UPDATE_HINT}`);
    expect(await refusalFromResponse(Response.json(refusal, { status: 403 }))).toBeNull();
  });
});
