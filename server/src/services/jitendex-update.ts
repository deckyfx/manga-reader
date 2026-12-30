/**
 * Which Jitendex build the dictionary is, and bringing it up to date.
 *
 * Jitendex is published as GitHub releases, several a month. The server downloads one at its first start and, until
 * now, never another. An admin can check for a newer one and have it put in: downloaded beside the old, indexed (which
 * is also what proves it is a dictionary), and swapped in with its index as a set, so a load never finds the new zip
 * with the old index or the other way round. The dictionary in memory is let go once nothing uses it, and the next use
 * loads the new one.
 *
 * What is installed is recorded beside the zip (`jitendex.json`): the release's tag, which the download's address says
 * (a "latest" link redirects to the release's own). A zip without one, from before this was kept or put there by hand,
 * is an unknown build: any release is offered as an update to it.
 */
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { bootState } from "@/boot-state";
import { env } from "@/env";
import { childLogger } from "@/lib/logger";
import { JITENDEX_INDEX, JITENDEX_ZIP, indexJitendex } from "@/services/dictionary-service";
import { fetchFile, flush } from "@/services/model-downloader";
import { releaseModelWhenIdle } from "@/services/model-memory";
import { loadDictionary } from "@/services/dictionary-memory";
import { clearPartError, installPart, partEnabled } from "@/services/model-parts";

const log = childLogger("jitendex");

/** The record of what is installed, beside the zip. */
export const JITENDEX_RECORD = "jitendex.json";

/** How long the release check may take: it is somebody waiting on a button. */
const CHECK_TIMEOUT_MS = 10_000;

/** A Jitendex build: the release it came from, when that is known, and the zip's size. */
export interface JitendexBuild {
  /** The release's tag, e.g. "2026.11.23.0"; null for a zip nobody recorded. */
  tag: string | null;
  size: number;
  /** When it was installed (the record), or the zip's own time when there is none; ISO. */
  installed_at: string;
}

/** The record as kept beside the zip: the build, and the zip's time, which with its size says it is the same file. */
interface BuildRecord extends JitendexBuild {
  mtime_ms: number;
}

/** The newest release, as GitHub lists it. */
export interface JitendexRelease {
  tag: string;
  url: string;
  size: number;
  published_at: string | null;
}

/** Where an update is: running, and at which step, or how the last one ended. */
export interface UpdateState {
  running: boolean;
  step: "downloading" | "indexing" | "swapping" | null;
  /** How much of the download is done, 0–100, while downloading; -1 when its size isn't known. */
  progress: number | null;
  error: string | null;
  finished_at: string | null;
}

/** What Settings shows: what is installed, the newest release last seen, and the update. */
export interface JitendexStatus {
  installed: JitendexBuild | null;
  latest: JitendexRelease | null;
  update_available: boolean;
  checked_at: string | null;
  /** Why the last check found nothing; null when it worked or hasn't run. */
  check_error: string | null;
  update: UpdateState;
}

let lastCheck: { latest: JitendexRelease | null; at: string; error: string | null } | null = null;
let state: UpdateState = { running: false, step: null, progress: null, error: null, finished_at: null };
/** The download's label, under which its progress is kept (bootState.downloadProgress). */
let downloadLabel: string | null = null;

/** The tag in a release download's address (…/releases/download/<tag>/<file>); null for any other address. */
export function tagFromUrl(url: string): string | null {
  const match = /\/releases\/download\/([^/]+)\/[^/]+$/.exec(new URL(url).pathname);
  return match ? decodeURIComponent(match[1]!) : null;
}

/** What is installed, from its record or, without one, from the zip itself; null when there is no zip. */
export async function installedBuild(): Promise<JitendexBuild | null> {
  const zip = join(env.DICT_DIR, JITENDEX_ZIP);
  if (!existsSync(zip)) return null;
  const { size, mtime } = statSync(zip);
  const record = Bun.file(join(env.DICT_DIR, JITENDEX_RECORD));
  if (await record.exists()) {
    try {
      const kept = (await record.json()) as Partial<BuildRecord>;
      // A record of another zip (one replaced by hand since, even one of the same length) says nothing about this one.
      // A rename keeps a file's time, so the update's swap doesn't count as a replacement
      if (kept.size === size && kept.mtime_ms === mtime.getTime() && typeof kept.installed_at === "string")
        return { tag: kept.tag ?? null, size, installed_at: kept.installed_at };
    } catch (err) {
      log.warn({ err }, "The Jitendex record is unreadable; the build is unknown");
    }
  }
  return { tag: null, size, installed_at: mtime.toISOString() };
}

/** Writes down what is installed now: the zip as it is, from `tag`. */
export async function recordBuild(tag: string | null): Promise<void> {
  const zip = join(env.DICT_DIR, JITENDEX_ZIP);
  if (!existsSync(zip)) return;
  const { size, mtime } = statSync(zip);
  const build: BuildRecord = { tag, size, mtime_ms: mtime.getTime(), installed_at: new Date().toISOString() };
  await Bun.write(join(env.DICT_DIR, JITENDEX_RECORD), `${JSON.stringify(build, null, 2)}\n`);
}

/** How many redirects are followed looking for a release's own address. GitHub's "latest" link takes one. */
const MAX_HOPS = 3;

/**
 * The address a Jitendex download link leads to that names its release (…/releases/download/<tag>/…), and that tag;
 * the link itself and no tag when none of its redirects does. GitHub's "latest" link redirects to the release's own
 * address and that to a storage host whose address says nothing of the release, so the redirects are followed by hand
 * and only as far as the first that names it. Asked without a body; a failure costs only the tag.
 */
export async function resolveJitendexDownload(url: string): Promise<{ url: string; tag: string | null }> {
  let at = url;
  try {
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const tag = tagFromUrl(at);
      if (tag) return { url: at, tag };
      if (hop === MAX_HOPS) break;
      const res = await fetch(at, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
      const next = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !next) break;
      at = new URL(next, at).href;
    }
  } catch (err) {
    log.warn({ err }, "Couldn't tell which Jitendex release the download is; it is recorded as an unknown build");
  }
  return { url, tag: null };
}

/** The newest release, as GitHub's API lists it. Throws with what went wrong. */
async function latestRelease(): Promise<JitendexRelease> {
  const res = await fetch(env.JITENDEX_RELEASE_API, {
    headers: { accept: "application/vnd.github+json", "user-agent": "manga-reader-server" },
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const body = (await res.json()) as { tag_name?: unknown; published_at?: unknown; assets?: { name?: unknown; browser_download_url?: unknown; size?: unknown }[] };
  const asset = body.assets?.find((candidate) => candidate.name === JITENDEX_ZIP);
  if (typeof body.tag_name !== "string" || !asset || typeof asset.browser_download_url !== "string")
    throw new Error(`The latest release has no ${JITENDEX_ZIP}`);
  return {
    tag: body.tag_name,
    url: asset.browser_download_url,
    size: typeof asset.size === "number" ? asset.size : 0,
    published_at: typeof body.published_at === "string" ? body.published_at : null,
  };
}

/** Whether `latest` is newer than what is installed: any release is, to an unknown build or to no dictionary. */
const isNewer = (installed: JitendexBuild | null, latest: JitendexRelease | null): boolean =>
  latest !== null && (installed === null || installed.tag === null || installed.tag !== latest.tag);

/** What Settings shows, from the last check: nothing is asked of GitHub. */
export async function jitendexStatus(): Promise<JitendexStatus> {
  const installed = await installedBuild();
  const latest = lastCheck?.latest ?? null;
  return {
    installed,
    latest,
    update_available: isNewer(installed, latest),
    checked_at: lastCheck?.at ?? null,
    check_error: lastCheck?.error ?? null,
    update: { ...state, progress: state.step === "downloading" && downloadLabel ? (bootState.downloadProgress.get(downloadLabel) ?? 0) : null },
  };
}

/** Asks GitHub for the newest release. A failure is reported in the answer, never thrown: the button just says why. */
export async function checkJitendex(): Promise<JitendexStatus> {
  try {
    lastCheck = { latest: await latestRelease(), at: new Date().toISOString(), error: null };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    log.warn({ err }, "Checking for a Jitendex release failed");
    lastCheck = { latest: lastCheck?.latest ?? null, at: new Date().toISOString(), error: `Couldn't check for a newer Jitendex: ${why}` };
  }
  return jitendexStatus();
}

/**
 * Starts putting the newest release in, in the background; false when one is running already. What happens is in
 * {@link jitendexStatus}'s `update`, which Settings polls.
 */
export function startJitendexUpdate(): boolean {
  if (state.running) return false;
  state = { running: true, step: "downloading", progress: null, error: null, finished_at: null };
  void runUpdate().then(
    () => {
      state = { running: false, step: null, progress: null, error: null, finished_at: new Date().toISOString() };
    },
    (err: unknown) => {
      log.warn({ err }, "Updating Jitendex failed");
      state = { running: false, step: null, progress: null, error: err instanceof Error ? err.message : String(err), finished_at: new Date().toISOString() };
    },
  );
  return true;
}

/**
 * The update itself: download, index, swap, record, and let the old dictionary go. A failure before the swap leaves
 * the dictionary as it was, and says so; once the new zip is in, the old dictionary is let go and made ready whatever
 * happens to the record, and a failed record is said as what it is.
 */
async function runUpdate(): Promise<void> {
  const release = await latestRelease();
  lastCheck = { latest: release, at: new Date().toISOString(), error: null };
  const dir = env.DICT_DIR;
  const zip = join(dir, JITENDEX_ZIP);
  const index = join(dir, JITENDEX_INDEX);
  const newZip = `${zip}.new`;
  const newIndex = `${index}.new`;
  let swapped = false;
  let failed: unknown;
  try {
    try {
      // Indexed before it gets the name: a download that is no dictionary is refused, and the old one is never touched
      downloadLabel = `Dict/${JITENDEX_ZIP} ${release.tag}`;
      await fetchFile(release.url, newZip, downloadLabel, {
        ...(release.size > 0 ? { size: release.size } : {}),
        verify: async (downloaded) => {
          state = { ...state, step: "indexing" };
          await indexJitendex(downloaded, newIndex);
          flush(newIndex);
        },
      });
      state = { ...state, step: "swapping" };
      // The zip first, its index after: a load between the two finds the index made for another zip and builds its
      // own, which is slow but right; the other order could pair the new index with the old zip's size by chance only
      renameSync(newZip, zip);
      swapped = true;
      renameSync(newIndex, index);
    } catch (err) {
      if (swapped) throw err;
      throw new Error(`${err instanceof Error ? err.message : String(err)} — the dictionary is as it was`, { cause: err });
    } finally {
      rmSync(newZip, { force: true });
      rmSync(newIndex, { force: true });
      if (downloadLabel) bootState.clearDownloadProgress(downloadLabel);
      downloadLabel = null;
    }
    try {
      await recordBuild(release.tag);
    } catch (err) {
      log.warn({ err }, "The new Jitendex is in, but which build it is couldn't be recorded");
      throw new Error(`${release.tag} is in, but which build it is couldn't be recorded: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    log.info({ tag: release.tag }, "Jitendex updated; the dictionary loads it at its next use");
  } catch (err) {
    failed = err;
  }
  // Whatever failed after the new zip got its name (its index's rename, the record), the old dictionary must go
  const notReady = swapped ? await afterSwap() : null;
  if (failed !== undefined) throw failed;
  if (notReady) throw new Error(`${release.tag} is in, but the dictionary isn't ready: ${notReady}`);
}

/**
 * After the new zip is in, whatever went wrong after it (its index's rename, the record): the old dictionary is let
 * go — never mid-use, a lookup running now finishes on the old index — and a switched-on dictionary that wasn't ready,
 * on a server whose first download failed, is made ready, with the tokenizer files it lacks. Why it couldn't be, if so.
 */
async function afterSwap(): Promise<string | null> {
  await releaseModelWhenIdle("dictionary");
  if (!partEnabled("dictionary") || bootState.dictionaryReady) return null;
  try {
    // What else it needs (the tokenizer's files), which a first download that failed never fetched
    await installPart("dictionary");
    // Switched off while those downloaded: not made ready against the admin's wish
    if (!partEnabled("dictionary")) return null;
    await loadDictionary();
    // What the boot said when its download failed is no longer so
    clearPartError("dictionary");
    return null;
  } catch (err) {
    log.warn({ err }, "The new Jitendex is in, but the dictionary isn't ready");
    return err instanceof Error ? err.message : String(err);
  }
}

/** For tests: forgets the last check and any update's outcome. */
export function resetJitendexUpdate(): void {
  lastCheck = null;
  state = { running: false, step: null, progress: null, error: null, finished_at: null };
}

/** Resolves once no update is running; for tests, which start one and then look at what it did. */
export async function settledJitendexUpdate(): Promise<void> {
  while (state.running) await Bun.sleep(5);
}
