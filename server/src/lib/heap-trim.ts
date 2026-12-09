/**
 * Handing freed memory back to the system.
 *
 * onnxruntime allocates through the C library's malloc, and glibc keeps what is freed for the next allocation rather
 * than returning it: measured, releasing the text detector's session took the process from 310 MB to 310 MB, and only
 * `malloc_trim` brought it to 131. So a model given back is followed by a trim, and so is a spell with no model in use,
 * where the work's own scratch memory is left over (LaMa's run left ~270 MB behind it).
 *
 * glibc on Linux only: elsewhere there is no such call (macOS hands freed pages back itself), and on musl the library
 * isn't there to open. Either way it is quietly nothing.
 */
import { childLogger } from "@/lib/logger";

const log = childLogger("models");

/** How long the models must have been left alone before the leftovers of their work are trimmed. */
const QUIET_MS = 5_000;

type Trim = (pad: number) => number;

let trim: Trim | null | undefined;

/** `malloc_trim` from glibc, or null where there is none. Opened once, on first need. */
async function mallocTrim(): Promise<Trim | null> {
  if (trim !== undefined) return trim;
  trim = null;
  if (process.platform !== "linux") return trim;
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const libc = dlopen("libc.so.6", { malloc_trim: { args: [FFIType.u64], returns: FFIType.i32 } });
    trim = (pad) => libc.symbols.malloc_trim(pad);
  } catch (err) {
    log.debug({ err }, "No malloc_trim here; freed memory is left to the allocator");
  }
  return trim;
}

/**
 * Returns what the allocator holds unused to the system, now. `collect` runs the garbage collector first, for memory
 * that was JavaScript's (the dictionary's index is a Map of 280,000 entries): it is nobody's, but not yet free.
 */
export async function trimHeap({ collect = false }: { collect?: boolean } = {}): Promise<void> {
  if (collect) Bun.gc(true);
  const fn = await mallocTrim();
  if (!fn) return;
  const start = performance.now();
  fn(0);
  log.debug(`Heap trimmed in ${Math.round(performance.now() - start)} ms`);
}

let pending: ReturnType<typeof setTimeout> | undefined;

/** Trims once things have been quiet for a few seconds: a page uses a model many times over, and one trim will do. */
export function trimHeapSoon(): void {
  clearTimeout(pending);
  pending = setTimeout(() => void trimHeap(), QUIET_MS);
  pending.unref();
}
