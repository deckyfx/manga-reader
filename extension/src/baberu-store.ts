/**
 * The manga reader's model files, downloaded once from Hugging Face and kept in the browser's Cache Storage.
 *
 * The extension's own origin owns the cache, so what the options page downloads is what the engine iframe reads, even
 * when the iframe sits inside some site's page. Each file is checked against the hash the pinned revision published
 * before it is kept: a file that is in the cache is a file that was right. The cache is named after the revision, so a
 * raised pin starts a new one and {@link removeBaberu} takes every one away.
 */
import { BABERU_FILES, BABERU_REVISION, BABERU_TOTAL_BYTES, baberuFileUrl, type BaberuFile } from "../../server/src/shared/baberu";

const CACHE_PREFIX = "baberu-";
const CACHE_NAME = `${CACHE_PREFIX}${BABERU_REVISION}`;

/** How much of the model this browser holds. */
export interface BaberuStatus {
  /** Every file is there, so the reader can start. */
  ready: boolean;
  /** Bytes held, of {@link BABERU_TOTAL_BYTES}. */
  bytes: number;
}

export async function baberuStatus(): Promise<BaberuStatus> {
  // Asked without opening, which would make an empty cache again right after a removal
  if (!(await caches.has(CACHE_NAME))) return { ready: false, bytes: 0 };
  const cache = await caches.open(CACHE_NAME);
  let bytes = 0;
  let ready = true;
  for (const file of BABERU_FILES) {
    if (await cache.match(baberuFileUrl(file))) bytes += file.bytes;
    else ready = false;
  }
  return { ready, bytes };
}

/** Lowercase hex of a digest. */
function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether these bytes are the file the revision published: its sha256, or for a small file git's blob hash. */
export async function matchesPublished(file: BaberuFile, bytes: Uint8Array): Promise<boolean> {
  if (bytes.byteLength !== file.bytes) return false;
  if (file.sha256) return hex(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)) === file.sha256;
  if (file.gitOid) {
    // git hashes "blob <size>\0" followed by the content
    const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
    const whole = new Uint8Array(header.byteLength + bytes.byteLength);
    whole.set(header);
    whole.set(bytes, header.byteLength);
    return hex(await crypto.subtle.digest("SHA-1", whole)) === file.gitOid;
  }
  return false;
}

/** Reads a response's body, saying how far it got after every chunk. */
async function readAll(response: Response, onChunk: (bytes: number) => void): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.byteLength;
    onChunk(value.byteLength);
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/**
 * Downloads whatever of the model isn't here yet, file by file, each checked before it is kept: stopping half-way
 * keeps the finished files, and the next try fetches only the rest. `onProgress` hears the bytes held of the total.
 */
export async function downloadBaberu(onProgress: (loaded: number, total: number) => void, signal?: AbortSignal): Promise<void> {
  const cache = await caches.open(CACHE_NAME);
  let loaded = 0;
  onProgress(0, BABERU_TOTAL_BYTES);
  for (const file of BABERU_FILES) {
    const url = baberuFileUrl(file);
    if (await cache.match(url)) {
      loaded += file.bytes;
      onProgress(loaded, BABERU_TOTAL_BYTES);
      continue;
    }
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`${file.path}: Hugging Face answered HTTP ${response.status}`);
    const before = loaded;
    const bytes = await readAll(response, (n) => {
      loaded += n;
      onProgress(Math.min(loaded, before + file.bytes), BABERU_TOTAL_BYTES);
    });
    if (!(await matchesPublished(file, bytes))) {
      throw new Error(`${file.path} isn't the file the pinned revision published (size or hash differs), so it wasn't kept`);
    }
    loaded = before + file.bytes;
    await cache.put(url, new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/octet-stream" } }));
    onProgress(loaded, BABERU_TOTAL_BYTES);
  }
  // A finished download makes older revisions' copies pointless
  for (const name of await caches.keys()) {
    if (name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME) await caches.delete(name);
  }
}

/** Takes the model away, every revision of it. */
export async function removeBaberu(): Promise<void> {
  for (const name of await caches.keys()) {
    if (name.startsWith(CACHE_PREFIX)) await caches.delete(name);
  }
}

/** One downloaded file's bytes, for the reader. */
export async function baberuFileBytes(name: BaberuFile["name"]): Promise<ArrayBuffer> {
  const file = BABERU_FILES.find((f) => f.name === name)!;
  const hit = await (await caches.open(CACHE_NAME)).match(baberuFileUrl(file));
  if (!hit) throw new Error("The manga reader's model isn't downloaded: download it in the extension's options");
  return hit.arrayBuffer();
}

/** "122 MB": decimal megabytes, as a download is usually counted. */
export function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

export { BABERU_TOTAL_BYTES };
