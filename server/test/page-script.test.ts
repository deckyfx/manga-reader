/**
 * The page pipeline's command-line tool (scripts/page.ts), run as somebody runs it: in a folder of its own, since it
 * works under `data/pages/work` of wherever it is started.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "@/lib/sharp";
import { maskToPng } from "@/lib/mask";
import type { PageJob } from "@/services/page-pipeline";

const home = mkdtempSync(join(tmpdir(), "page-script-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("excluding or including a block is a decision, which a sound-effect level then leaves alone", async () => {
  const folder = join(home, "data", "pages", "work", "one");
  const [W, H] = [40, 40];
  const effect = (id: number) => ({ id, kind: "sfx" as const, x: 0, y: id * 10, w: 10, h: 10, include: true, include_edited: false, source_text: null, translated_text: null });
  const job: PageJob = { source: "test", width: W, height: H, blocks: [effect(1), effect(2), effect(3)] };
  await Bun.write(join(folder, "blocks.json"), JSON.stringify(job));
  await sharp({ create: { width: W, height: H, channels: 3, background: "#ffffff" } }).png().toFile(join(folder, "original.png"));
  await Bun.write(join(folder, "mask.png"), await maskToPng(new Uint8Array(W * H), W, H));

  const script = join(import.meta.dir, "..", "scripts", "page.ts");
  const cli = Bun.spawn([process.execPath, script, "blocks", "one", "--exclude", "1", "--include", "2"], { cwd: home, stdout: "pipe", stderr: "pipe" });
  const [code, complaint] = await Promise.all([cli.exited, new Response(cli.stderr).text()]);
  expect({ code, complaint }).toEqual({ code: 0, complaint: "" });

  const after = (await Bun.file(join(folder, "blocks.json")).json()) as PageJob;
  expect(after.blocks.map((b) => [b.id, b.include, b.include_edited])).toEqual([[1, false, true], [2, true, true], [3, true, false]]);
});
