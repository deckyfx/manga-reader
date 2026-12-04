/**
 * Brings a model's files to the revision asked for, without ever leaving the server with a set that doesn't work.
 *
 * A model is several files that belong together: an encoder from one version with a decoder from another loads
 * happily and reads nonsense. So files change as a set. What is missing or out of date is downloaded into a folder
 * beside the old files, each one checked against the hash its repo publishes, and the old set gives way only when the
 * whole new one is there. A start-up without a network, or a download that fails, leaves the old files working and a
 * warning in the log; the next start tries again, keeping whatever had already arrived.
 *
 * Only a model the server chose itself is moved, and only files that are known to be that model's: from an earlier
 * revision, or downloaded here. Anything else was put there by somebody, and is left alone.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { env } from "@/env";
import { childLogger } from "@/lib/logger";
import { fetchFile, flush, formatBytes } from "@/services/model-downloader";
import {
  fileNames, modelState, readRecord, unchanged, writeRecord,
  type FileRecord, type FolderRecord, type ModelRecord, type ModelSource,
} from "@/services/model-record";

const log = childLogger("models");

/** Asking what a repo holds is a small question; a start-up shouldn't hang on a network that swallows it. */
const ASK_TIMEOUT_MS = 10_000;

/** Where a new set collects before it replaces the old one; one folder per revision, inside the model's own. */
const INCOMING = ".incoming-";
/** Written once a set is complete: from here on, finishing the swap is right and abandoning it is not. */
const READY_FILE = "ready.json";

// ── What a repo says its files are ───────────────────────────────────────────

/** A file as its repo describes it. Large ones carry a sha256, small ones the hash git gives them. */
interface PublishedFile {
  name: string;
  url: string;
  size?: number;
  sha256?: string;
  gitOid?: string;
}

interface Manifest {
  /** The commit the revision asked for turned out to be. */
  revision: string;
  files: Map<string, PublishedFile>;
}

/** What `/api/models/<repo>/paths-info/<revision>` answers, in the parts used here. */
interface HubPathInfo {
  type: string;
  path: string;
  oid: string;
  size: number;
  lfs?: { oid: string };
}

async function askHub<T>(path: string, body?: { paths: string[] }): Promise<T> {
  const url = `${env.HF_ENDPOINT}${path}`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} asking ${url}`);
  return (await res.json()) as T;
}

/** What the model's files are at a revision. Throws when one of them isn't in the repo there. */
async function manifestAt(source: ModelSource, revision: string, files: string[] = source.files): Promise<Manifest> {
  if (source.direct) {
    const [file] = files;
    const name = basename(file);
    return { revision, files: new Map([[name, { name, url: source.origin, ...(revision ? { sha256: revision } : {}) }]]) };
  }
  // A name can move between two requests, so it is turned into a commit first and everything is asked of that
  const commit = /^[0-9a-f]{40}$/.test(revision)
    ? revision
    : (await askHub<{ sha: string }>(`/api/models/${source.origin}/revision/${encodeURIComponent(revision)}`)).sha;
  const found = await askHub<HubPathInfo[]>(`/api/models/${source.origin}/paths-info/${commit}`, { paths: files });
  return {
    revision: commit,
    files: new Map(files.map((path) => {
      const info = found.find((entry) => entry.path === path && entry.type === "file");
      if (!info) throw new Error(`${path} is not in ${source.origin} at ${short(commit)}`);
      return [basename(path), {
        name: basename(path),
        url: `${env.HF_ENDPOINT}/${source.origin}/resolve/${commit}/${path}`,
        size: info.size,
        ...(info.lfs ? { sha256: info.lfs.oid } : { gitOid: info.oid }),
      }];
    })),
  };
}

// ── What is on the disk ──────────────────────────────────────────────────────

/** Reads a file once for both of the hashes a repo may publish. */
async function hashFile(path: string): Promise<Omit<FileRecord, "revision">> {
  const { size, mtimeMs } = statSync(path);
  const sha256 = new Bun.CryptoHasher("sha256");
  const git = new Bun.CryptoHasher("sha1").update(`blob ${size}\0`);
  for await (const chunk of Bun.file(path).stream()) {
    sha256.update(chunk);
    git.update(chunk);
  }
  return { size, mtimeMs, sha256: sha256.digest("hex"), gitOid: git.digest("hex") };
}

/** Whether a file is the published one. A file nobody published a hash for can't be, or not be, anything. */
function matches(file: Omit<FileRecord, "revision">, published: PublishedFile): boolean {
  if (published.sha256) return file.sha256 === published.sha256;
  return published.gitOid !== undefined && file.gitOid === published.gitOid;
}

const short = (revision: string): string => revision.slice(0, 12) || "an unpinned address";

// ── Changing the set ─────────────────────────────────────────────────────────

interface ReadyFile {
  names: string[];
  origin: string;
  record: ModelRecord;
}

/** Downloads the files into the folder beside the model, checking each. Ones that arrived last time are kept. */
async function collect(source: ModelSource, manifest: Manifest, names: string[]): Promise<{ staging: string; files: Record<string, FileRecord> }> {
  const id = new Bun.CryptoHasher("sha1").update(`${source.origin}@${manifest.revision}`).digest("hex").slice(0, 12);
  const staging = join(source.dir, `${INCOMING}${id}`);
  mkdirSync(staging, { recursive: true });
  const files: Record<string, FileRecord> = {};
  for (const name of names) {
    const published = manifest.files.get(name);
    if (!published) throw new Error(`${name} is not part of ${source.origin}`);
    const path = join(staging, name);
    const checkable = Boolean(published.sha256 || published.gitOid);
    let hashed = checkable && existsSync(path) ? await hashFile(path) : null;
    if (!hashed || !matches(hashed, published)) {
      rmSync(path, { force: true });
      await fetchFile(published.url, path, `${source.label}/${name}`, {
        ...(published.size === undefined ? {} : { size: published.size }),
        verify: async (temporary) => {
          hashed = await hashFile(temporary);
          if (checkable && !matches(hashed, published)) throw new Error(`${name} arrived damaged: its hash is not the one ${source.origin} publishes`);
        },
      });
    }
    if (!hashed) throw new Error(`${name} was not downloaded`);
    files[name] = { ...hashed, revision: manifest.revision };
  }
  return { staging, files };
}

/**
 * Puts a complete set in place of the old one. Several renames can't be one step, so the old files wait in the staging
 * folder until the last is done: a rename that fails puts them all back, and a server that dies in between finds the
 * ready file on its next start and finishes (see {@link finishInterrupted}).
 */
function swapIn(source: ModelSource, staging: string, names: string[], record: ModelRecord): void {
  const ready: ReadyFile = { names, origin: source.origin, record };
  const marker = join(staging, READY_FILE);
  writeFileSync(`${marker}.tmp`, JSON.stringify(ready));
  flush(`${marker}.tmp`);
  renameSync(`${marker}.tmp`, marker);

  const old = join(staging, "old");
  mkdirSync(old, { recursive: true });
  const undo: (() => void)[] = [];
  const move = (from: string, to: string): void => {
    renameSync(from, to);
    undo.push(() => renameSync(to, from));
  };
  try {
    for (const name of names) {
      if (existsSync(join(source.dir, name))) move(join(source.dir, name), join(old, name));
      move(join(staging, name), join(source.dir, name));
    }
  } catch (err) {
    for (const step of undo.reverse()) step();
    // Back where it was, and nothing to finish: the next start makes up its own mind
    rmSync(marker, { force: true });
    throw err;
  }
  remember(source.dir, source.origin, record);
  for (const entry of readdirSync(source.dir)) {
    // Ours, and any half-downloaded set this one overtook
    if (entry.startsWith(INCOMING)) rmSync(join(source.dir, entry), { recursive: true, force: true });
  }
}

/**
 * Finishes a swap the server died in the middle of. Everything it needs is already on the disk. One that can't be
 * finished is no reason not to start: the files are then looked at like any others, and put right if they are a mix.
 */
function finishInterrupted(dir: string): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const staging = join(dir, entry);
    const marker = join(staging, READY_FILE);
    if (!entry.startsWith(INCOMING) || !existsSync(marker)) continue;
    try {
      const ready = JSON.parse(readFileSync(marker, "utf8")) as ReadyFile;
      for (const name of ready.names) {
        if (existsSync(join(staging, name))) renameSync(join(staging, name), join(dir, name));
      }
      remember(dir, ready.origin, ready.record);
      rmSync(staging, { recursive: true, force: true });
      log.info({ dir }, `Finished replacing the files of ${ready.origin}, which the last shutdown interrupted`);
    } catch (err) {
      log.warn({ err, dir: staging }, "Couldn't finish replacing a model's files, which the last shutdown interrupted; they will be checked instead");
    }
  }
}

/** Notes what was found. Only ever a saving of work, so a folder that can't be written costs a warning. */
function remember(dir: string, origin: string, record: ModelRecord): void {
  try {
    writeRecord(dir, { ...readRecord(dir), [origin]: record });
  } catch (err) {
    log.warn({ err, dir }, "Couldn't note which model files were checked; they will be checked again on the next start");
  }
}

// ── The decision ─────────────────────────────────────────────────────────────

/**
 * Makes sure a model's files are there, and are the revision asked for where that is the server's to decide.
 *
 * Throws only when the model can't be used: files are missing and couldn't be had. Failing to *change* files that are
 * all there is a warning, since the old set still works.
 */
export async function installModel(source: ModelSource): Promise<void> {
  if (!source.origin) return;
  finishInterrupted(source.dir);
  const folder = readRecord(source.dir);
  const record = folder[source.origin];
  const state = modelState(source, record);
  if (state === "current") return;
  if (state === "foreign") {
    warnForeign(source, fileNames(source).filter((name) => record?.files[name]?.revision === null));
    return;
  }
  try {
    if (source.knownRevisions) await bringUpToDate(source, record);
    else await addMissing(source, folder);
  } catch (err) {
    if (state === "missing") throw err;
    log.warn({ err, dir: source.dir },
      `${source.label}: couldn't check or fetch ${source.origin} at ${short(source.revision)}. The files already here are kept and used; the next start tries again`);
  }
}

/** Says up front what a first start is about to download, so nobody wonders how long the list is. */
export function printDownloadPlan(sources: ModelSource[]): void {
  const missing = sources.flatMap((source) => fileNames(source)
    .filter((name) => !existsSync(join(source.dir, name)))
    .map((name) => `  ↓ ${source.label}/${name}`));
  if (missing.length === 0) return;
  log.info("Models to download:");
  for (const line of missing) log.info(line);
}

/** A model the server chose: its files become the revision asked for, unless one of them is somebody else's. */
async function bringUpToDate(source: ModelSource, record: ModelRecord | undefined): Promise<void> {
  const wanted = await manifestAt(source, source.revision);
  const names = fileNames(source);
  const here = names.filter((name) => existsSync(join(source.dir, name)));

  const files: Record<string, FileRecord> = {};
  for (const name of here) {
    const known = record?.files[name];
    // The name of the revision can have been worked out before; the hashing needn't be done twice either way
    files[name] = unchanged(source.dir, name, known) ? { ...known } : { ...(await hashFile(join(source.dir, name))), revision: null };
    const published = wanted.files.get(name);
    if (published && matches(files[name], published)) files[name].revision = wanted.revision;
  }

  // Not what was asked for: one of the model's other revisions, or nothing this server knows?
  let unrecognised = here.filter((name) => files[name].revision === null);
  for (const revision of source.knownRevisions ?? []) {
    if (unrecognised.length === 0) break;
    if (revision === wanted.revision) continue;
    const earlier = await manifestAt(source, revision);
    for (const name of unrecognised) {
      const published = earlier.files.get(name);
      if (published && matches(files[name], published)) files[name].revision = revision;
    }
    unrecognised = unrecognised.filter((name) => files[name].revision === null);
  }

  const next: ModelRecord = { requested: source.revision, revision: wanted.revision, files };
  if (unrecognised.length > 0) {
    if (here.length < names.length) {
      throw new Error(`${source.dir} has ${unrecognised.join(", ")}, which is not from ${source.origin}, and lacks ${names.filter((name) => !here.includes(name)).join(", ")}. `
        + "Files of two models don't work together, so nothing was added: complete the folder, or empty it");
    }
    remember(source.dir, source.origin, next);
    warnForeign(source, unrecognised);
    return;
  }

  const stale = names.filter((name) => files[name]?.revision !== wanted.revision);
  if (stale.length === 0) {
    remember(source.dir, source.origin, next);
    log.info(`${source.label}: the files here are ${source.origin} at ${short(wanted.revision)}`);
    return;
  }
  // Kept even if the download fails: the old files are recognised without reading them again
  if (here.length > 0) remember(source.dir, source.origin, { requested: record?.requested ?? "", revision: record?.revision ?? "", files });
  announce(source, wanted, stale, here.length > 0);
  const incoming = await collect(source, wanted, stale);
  swapIn(source, incoming.staging, stale, { ...next, files: { ...files, ...incoming.files } });
  log.info(`${source.label}: now ${source.origin} at ${short(wanted.revision)}`);
}

/** Somebody's own model: what is there stays as it is, and only what isn't is fetched. */
async function addMissing(source: ModelSource, folder: FolderRecord): Promise<void> {
  const record = folder[source.origin];
  const names = fileNames(source);
  const missing = names.filter((name) => !existsSync(join(source.dir, name)));
  warnOtherModel(source, folder, names);
  // What was fetched before says which revision the rest has to be, whatever `main` is today
  const downloadedHere = record && names.some((name) => unchanged(source.dir, name, record.files[name]));
  if (downloadedHere && record.requested !== source.revision) {
    log.warn({ dir: source.dir },
      `${source.label}: the files here are ${source.origin} at ${short(record.revision)}, not the ${source.revision} asked for. Files of a model you chose are never replaced: empty the folder to fetch it again`);
  }
  if (missing.length === 0) return;
  const paths = source.files.filter((path) => missing.includes(basename(path)));
  const wanted = await manifestAt(source, downloadedHere ? record.revision : source.revision, paths);
  announce(source, wanted, missing, false);
  const incoming = await collect(source, wanted, missing);
  swapIn(source, incoming.staging, missing, {
    requested: downloadedHere ? record.requested : source.revision,
    revision: wanted.revision,
    files: { ...record?.files, ...incoming.files },
  });
}

/** Says when the files about to be used were downloaded as another model's: the names can be the same. */
function warnOtherModel(source: ModelSource, folder: FolderRecord, names: string[]): void {
  for (const [origin, record] of Object.entries(folder)) {
    if (origin === source.origin) continue;
    const theirs = names.filter((name) => unchanged(source.dir, name, record.files[name]) && record.files[name].revision !== null);
    if (theirs.length > 0) {
      log.warn({ dir: source.dir }, `${source.label}: ${theirs.join(", ")} came from ${origin}, not ${source.origin}. Empty the folder, or give this model one of its own`);
    }
  }
}

function warnForeign(source: ModelSource, names: string[]): void {
  log.warn({ dir: source.dir },
    `${source.label}: ${names.join(", ")} is not from any version of ${source.origin} this server knows, so the folder is left as it is. To use ${short(source.revision)}, empty it and start again`);
}

function announce(source: ModelSource, manifest: Manifest, names: string[], replacing: boolean): void {
  const bytes = names.reduce((sum, name) => sum + (manifest.files.get(name)?.size ?? 0), 0);
  log.info(`${source.label}: ${replacing ? "moving to" : "fetching"} ${source.origin} at ${short(manifest.revision)} (${names.join(", ")}${bytes > 0 ? `; ${formatBytes(bytes)}` : ""})`);
}
