/** Something holding resources until it is let go, as an onnxruntime session does until `release()`. */
export interface Releasable {
  release(): Promise<void>;
}

/**
 * Creates every one, or none: when one fails, the ones that were made are released before the first failure is
 * thrown, so a failed load leaves nothing behind for the next attempt to pile on top of.
 */
export async function allOrRelease<T extends Releasable>(creations: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(creations);
  const failure = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (!failure) return settled.map((s) => (s as PromiseFulfilledResult<T>).value);
  await Promise.allSettled(settled.flatMap((s) => (s.status === "fulfilled" ? [s.value.release()] : [])));
  throw failure.reason;
}
