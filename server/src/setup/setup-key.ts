/**
 * The setup key: until the first admin exists, the one thing between the network and that account.
 *
 * Whoever reaches a server that isn't set up could otherwise make themselves its admin. So the server makes a random
 * key, prints it where only the person who started it sees it (the terminal, or `docker compose logs`), and writes it
 * to `<DATA_DIR>/setup-key` for when the logs have rotated, the owner's alone. Every request that sets the server up
 * must carry it. A fresh one replaces the old at every start while setup is pending, and the file is removed once
 * the first admin exists.
 *
 * Free of side effects on import: the first-run setup uses it before the server's own imports run.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { join } from "node:path";

/** The file the key is kept in, inside the data folder. */
export const SETUP_KEY_FILE = "setup-key";

/** The header the setup wizard's requests carry it in. */
export const SETUP_KEY_HEADER = "x-setup-key";

/** The key of this process, while setup is pending; null once it is done or before one was made. */
let current: string | null = null;

/** Where the key file lives for a data folder. */
export const setupKeyPath = (dataDir: string): string => join(dataDir, SETUP_KEY_FILE);

/** A new key: 24 random bytes, URL-safe, so it can ride in a link without escaping. */
export function newSetupKey(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
}

/**
 * Whether what somebody sent is the key, compared in constant time. Both sides are hashed first, so neither their
 * contents nor their lengths show in how long the comparison takes. No key, or nothing sent, never matches.
 */
export function setupKeyMatches(given: string | null | undefined, expected: string | null | undefined): boolean {
  if (!given || !expected) return false;
  const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

/**
 * Makes a fresh key, writes it to the data folder (replacing any earlier one) readable by the owner alone, and keeps
 * it as this process's key. The folder is made if it isn't there: a first start in an empty one has nothing else yet.
 */
export async function issueSetupKey(dataDir: string): Promise<{ key: string; path: string }> {
  const key = newSetupKey();
  const path = setupKeyPath(dataDir);
  mkdirSync(dataDir, { recursive: true });
  // Removed first, so the new file is created with the narrow mode rather than inheriting an old one's
  rmSync(path, { force: true });
  writeFileSync(path, `${key}\n`, { mode: 0o600 });
  // The mode above is narrowed by the umask, never widened; this makes sure of it either way
  await chmod(path, 0o600);
  current = key;
  return { key, path };
}

/** This process's key, while setup is pending. */
export const currentSetupKey = (): string | null => current;

/**
 * Setup is done: the key is forgotten and its file removed. Safe to call when there is neither. A file that can't be
 * removed (a folder that isn't writable) is reported, never thrown: the account it guarded exists by now, and the key
 * is no use anyway, since this process has forgotten it and the next start won't issue one while an account exists.
 * Answers whether the file is gone.
 */
export function retireSetupKey(dataDir: string): boolean {
  current = null;
  const path = setupKeyPath(dataDir);
  try {
    if (existsSync(path)) rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}
