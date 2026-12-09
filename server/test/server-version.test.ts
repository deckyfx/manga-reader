import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { SERVER_VERSION } from "@/lib/server-version";

/**
 * A `server-v1.2.3` release builds with `--version=1.2.3`, which build.ts hands to `define`. What the binary then
 * reports — `--version`, `--doctor`, `/health` — must be the tag's, or the release says one thing and the server
 * another. Bundled here with the same `define` rather than compiled, which takes a minute and proves nothing more.
 */
describe("the server's version", () => {
  test("a run from source reports package.json's", () => {
    expect(SERVER_VERSION).toBe(pkg.version);
  });

  test("a stamped build reports the stamp, not package.json's", async () => {
    const dir = await mkdtemp(join(tmpdir(), "server-version-"));
    try {
      const result = await Bun.build({
        entrypoints: [join(import.meta.dir, "../src/lib/server-version.ts")],
        outdir: dir,
        target: "bun",
        define: { MANGA_READER_VERSION: JSON.stringify("9.8.7-rc.1") },
      });
      expect(result.success).toBe(true);
      const built = (await import(result.outputs[0]!.path)) as { SERVER_VERSION: string };
      expect(built.SERVER_VERSION).toBe("9.8.7-rc.1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
