/** Who translates what this browser read, as the settings and the server address decide it. */
import { describe, expect, test } from "bun:test";
import { engineTranslation, translationRoute } from "../src/translation-route";

describe("translationRoute", () => {
  test("never chosen: the server when one is set, as before the choice existed", () => {
    expect(translationRoute({ translateWith: "", serverUrl: "http://localhost:3579" })).toEqual({ by: "server" });
  });

  test("never chosen and no server: Chrome's translator", () => {
    expect(translationRoute({ translateWith: "", serverUrl: "  " })).toEqual({ by: "browser" });
  });

  test("this browser, even with a server set", () => {
    expect(translationRoute({ translateWith: "browser", serverUrl: "http://localhost:3579" })).toEqual({ by: "browser" });
  });

  test("the server chosen but none set: nobody, and the reason says so", () => {
    const route = translationRoute({ translateWith: "server", serverUrl: "" });
    expect(route.by).toBe("none");
    expect(route.by === "none" && route.reason).toContain("no server address");
  });
});

describe("engineTranslation", () => {
  test("the engine's translation, when it was asked for one", () => {
    expect(engineTranslation({ translateAsked: true, translation: "Sorry but it's time", translationNote: null }))
      .toEqual({ translation: "Sorry but it's time", translationNote: null });
  });

  test("its reason, when it was asked and couldn't", () => {
    expect(engineTranslation({ translateAsked: true, translation: null, translationNote: "Chrome is still downloading" }))
      .toEqual({ translation: null, translationNote: "Chrome is still downloading" });
  });

  test("never a blank: the choice changed to this browser while the scan read, so it says to scan again", () => {
    const answer = engineTranslation({ translateAsked: false, translation: null, translationNote: null });
    expect(answer.translation).toBeNull();
    expect(answer.translationNote).toContain("scan again");
  });
});
