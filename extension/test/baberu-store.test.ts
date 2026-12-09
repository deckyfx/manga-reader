/**
 * The check a downloaded model file has to pass before it is kept: the size and hash its revision published. The
 * cache itself is Chrome's, so only the check runs here.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { matchesPublished, megabytes } from "../src/baberu-store";

const content = new TextEncoder().encode("[\"あ\",\"い\"]");
const sha256 = createHash("sha256").update(content).digest("hex");
const gitOid = createHash("sha1").update(`blob ${content.byteLength}\0`).update(content).digest("hex");

describe("matchesPublished", () => {
  test("a large file is checked by its sha256", async () => {
    expect(await matchesPublished({ name: "vision", path: "x", bytes: content.byteLength, sha256 }, content)).toBe(true);
  });

  test("a small file is checked by git's blob hash", async () => {
    expect(await matchesPublished({ name: "vocab", path: "x", bytes: content.byteLength, gitOid }, content)).toBe(true);
  });

  test("one changed byte is refused", async () => {
    const changed = content.slice();
    changed[3] = changed[3]! ^ 1;
    expect(await matchesPublished({ name: "vision", path: "x", bytes: content.byteLength, sha256 }, changed)).toBe(false);
    expect(await matchesPublished({ name: "vocab", path: "x", bytes: content.byteLength, gitOid }, changed)).toBe(false);
  });

  test("a short download is refused before anything is hashed", async () => {
    expect(await matchesPublished({ name: "vision", path: "x", bytes: content.byteLength + 1, sha256 }, content)).toBe(false);
  });

  test("a file with no published hash is never taken on trust", async () => {
    expect(await matchesPublished({ name: "vision", path: "x", bytes: content.byteLength }, content)).toBe(false);
  });
});

test("sizes are said in decimal megabytes, as downloads are", () => {
  expect(megabytes(122_273_309)).toBe("122 MB");
});
