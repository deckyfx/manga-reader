import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { Elysia } from "elysia";
import { SERVER_REVISION, SERVER_VERSION } from "@/lib/server-version";
import { routeHealth } from "@/plugins/route-health";
import { API_VERSION } from "@/shared/client-compat";

/**
 * A `server-v1.2.3` release builds with `--version=1.2.3`, which build.ts hands to `define`. What the binary then
 * reports — `--version`, `--doctor`, `/health` — must be the tag's, or the release says one thing and the server
 * another. Bundled here with the same `define` rather than compiled, which takes a minute and proves nothing more.
 */
/** server-version.ts bundled with the `define`s build.ts would give it, and imported. */
async function bundled(define: Record<string, string>): Promise<{ SERVER_VERSION: string; SERVER_REVISION: string | null }> {
  const dir = await mkdtemp(join(tmpdir(), "server-version-"));
  try {
    const result = await Bun.build({
      entrypoints: [join(import.meta.dir, "../src/lib/server-version.ts")],
      outdir: dir,
      target: "bun",
      define,
    });
    expect(result.success).toBe(true);
    return (await import(result.outputs[0]!.path)) as { SERVER_VERSION: string; SERVER_REVISION: string | null };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("the server's version", () => {
  test("a run from source reports package.json's", () => {
    expect(SERVER_VERSION).toBe(pkg.version);
  });

  test("a stamped build reports the stamp, not package.json's", async () => {
    const built = await bundled({ MANGA_READER_VERSION: JSON.stringify("9.8.7-rc.1") });
    expect(built.SERVER_VERSION).toBe("9.8.7-rc.1");
  });

  test("a run from source knows no commit; a build reports the one it was given, and \"\" as none", async () => {
    expect(SERVER_REVISION).toBeNull();
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect((await bundled({ MANGA_READER_REVISION: JSON.stringify(sha) })).SERVER_REVISION).toBe(sha);
    expect((await bundled({ MANGA_READER_REVISION: JSON.stringify(`${sha}-dirty`) })).SERVER_REVISION).toBe(`${sha}-dirty`);
    expect((await bundled({ MANGA_READER_REVISION: JSON.stringify("") })).SERVER_REVISION).toBeNull();
  });

  test("the build refuses a --revision that isn't a commit id", async () => {
    for (const bad of ["main", "HEAD~1", "$(whoami)", "0123456789ABCDEF", "abc"]) {
      const run = Bun.spawnSync(["bun", "build.ts", `--revision=${bad}`], { cwd: join(import.meta.dir, ".."), stderr: "pipe" });
      expect(run.exitCode).toBe(1);
      expect(run.stderr.toString()).toContain(`--revision=${bad} won't do`);
    }
  });

  /** What the About page is made of: /health's version, which answers anyone. */
  test("/health says the version, the Bun, the API, when it started and the commit (none from source)", async () => {
    const health = new Elysia().use(routeHealth);
    const answer = await health.handle(new Request("http://localhost/health"));
    const body = (await answer.json()) as { api: number; version: Record<string, unknown> };
    expect(body.api).toBe(API_VERSION);
    expect(body.version).toEqual({ server: pkg.version, bun: Bun.version, started_at: expect.any(String), revision: null });
    expect(Number.isNaN(Date.parse(body.version.started_at as string))).toBe(false);
  });

  // build.ts refuses before it builds anything, so asking it is quick. A tag the client check couldn't read, or a
  // Docker tag couldn't hold, is never stamped into a release
  test("the build refuses a --version that isn't semver without leading zeros or +build", async () => {
    for (const bad of ["01.2.3", "1.2.3-rc.01", "1.2.3+abc", "1.2"]) {
      const run = Bun.spawnSync(["bun", "build.ts", `--version=${bad}`], { cwd: join(import.meta.dir, ".."), stderr: "pipe" });
      expect(run.exitCode).toBe(1);
      expect(run.stderr.toString()).toContain(`--version=${bad} won't do`);
    }
  });
});
