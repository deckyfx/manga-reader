/** Where the options page's "Open server" link goes. */
import { describe, expect, test } from "bun:test";
import { serverHomeUrl } from "../src/server-link";

describe("the Open server link", () => {
  test("goes to the address as typed, once it is a web address", () => {
    expect(serverHomeUrl("http://manga-reader.home.lan")).toBe("http://manga-reader.home.lan/");
    expect(serverHomeUrl("  https://example.org:3579/  ")).toBe("https://example.org:3579/");
  });

  test("isn't there for an empty, half-typed or non-web address", () => {
    for (const raw of ["", "   ", "manga-reader.home.lan", "http://", "javascript:alert(1)", "file:///etc/passwd", "ftp://example.org"]) {
      expect(serverHomeUrl(raw)).toBeNull();
    }
  });

  test("isn't there for an address carrying a name or password", () => {
    expect(serverHomeUrl("http://me:secret@example.org")).toBeNull();
  });
});
