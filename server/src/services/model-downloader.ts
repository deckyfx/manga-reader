/**
 * Downloads files over HTTPS with:
 *  - streaming + atomic temp-file rename (no partial writes on disk)
 *  - a console progress bar
 *  - progress reported into BootState.downloadProgress for /health
 *
 * Which files, and whether they may replace what is there, is services/model-installer.ts's business.
 */

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { bootState } from "@/boot-state";
import { childLogger } from "@/lib/logger";

const log = childLogger("download");

/** A download that says nothing for this long is dead: the server isn't listening until it ends, one way or another. */
const IDLE_MS = 60_000;

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Download a single file from any HTTPS URL. Skips if dest already exists. The address it came from in the end (after
 * redirects), or null when it was there already.
 */
export async function downloadFile(url: string, dest: string, label: string): Promise<string | null> {
  if (existsSync(dest)) {
    log.debug(`${label} already present — skipping`);
    return null;
  }
  return fetchFile(url, dest, label);
}

/**
 * Downloads to a temporary file beside `dest`, lets `verify` refuse it, and only then gives it its name. `size` is for
 * the progress bar, when it is known better than the response's own header knows it. Answers with the address the
 * file came from in the end, after redirects: a "latest" link says there which release it was.
 */
export async function fetchFile(
  url: string, dest: string, label: string, options: { size?: number; verify?: (path: string) => Promise<void> } = {},
): Promise<string> {
  mkdirSync(dirname(dest), { recursive: true });
  log.info({ dest }, `Downloading ${label}`);

  const temporary = `${dest}.${Math.random().toString(36).slice(2)}.tmp`;
  const idle = new AbortController();
  const giveUp = (): void => idle.abort(new Error(`nothing received for ${IDLE_MS / 1000}s from ${url}`));
  let timer = setTimeout(giveUp, IDLE_MS);

  let done = 0;
  let printed = false;
  let from = url;
  let writer: Bun.FileSink | undefined;
  try {
    const res = await fetch(url, { signal: idle.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} fetching ${url}`);
    if (res.url) from = res.url;
    const total = options.size ?? Number(res.headers.get("content-length") ?? 0);

    writer = Bun.file(temporary).writer();
    const reader = res.body.getReader();
    for (;;) {
      const { done: eof, value } = await reader.read();
      if (eof) break;
      clearTimeout(timer);
      timer = setTimeout(giveUp, IDLE_MS);
      writer.write(value);
      done += value.byteLength;
      printProgress(label, done, total);
      printed = true;
      bootState.setDownloadProgress(label, total > 0 ? Math.round((done / total) * 100) : -1);
    }
    await writer.end();
    writer = undefined;
    flush(temporary);
    await options.verify?.(temporary);

    renameSync(temporary, dest);
    bootState.setDownloadProgress(label, 100);
  } catch (err) {
    // Closed before it is removed, which Windows insists on; why the download failed is what there is to tell
    try {
      await writer?.end();
    } catch { /* the sink failed with the download */ }
    rmSync(temporary, { force: true });
    // Nothing is being downloaded any more, and /health lists what is
    bootState.clearDownloadProgress(label);
    throw err;
  } finally {
    clearTimeout(timer);
    if (printed) process.stdout.write("\n");
  }
  log.info(`${label} done (${formatBytes(done)})`);
  return from;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024)      return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

// ── Internals ─────────────────────────────────────────────────────────────────

/** Puts the bytes on the disk before the file gets its name, so a power cut can't leave the name on an empty file. */
export function flush(path: string): void {
  const file = openSync(path, "r+");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

function printProgress(label: string, done: number, total: number): void {
  const BAR = 30;
  if (total > 0) {
    const pct = Math.min(1, done / total);
    const filled = Math.round(pct * BAR);
    const bar = "█".repeat(filled) + "░".repeat(BAR - filled);
    process.stdout.write(`\r[Boot]   [${bar}] ${Math.round(pct * 100).toString().padStart(3)}%  ${formatBytes(done)} / ${formatBytes(total)}  `);
  } else {
    process.stdout.write(`\r[Boot]   ${formatBytes(done)} downloaded...  `);
  }
}
