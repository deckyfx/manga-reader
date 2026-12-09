/** Who translates what this browser read, as the settings and the server address decide it. */
import { describe, expect, test } from "bun:test";
import { translationRoute } from "../src/translation-route";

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
