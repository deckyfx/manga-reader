/**
 * The first admin, and the setup key that guards making one.
 *
 * Two ways in: the first-run setup collects the account before the server starts and holds it (`setup/pending-admin.ts`)
 * until migrations have run; `POST /auth/api/setup` takes it from a browser on a server that has settings but no
 * account (an older install, or a first run whose account couldn't be made). Both make it through
 * `UserStore.insertFirstAdmin`, which refuses once anybody has an account.
 */
import { childLogger } from "@/lib/logger";
import { env } from "@/env";
import { takeFirstAdmin } from "@/setup/pending-admin";
import { setupLinks } from "@/setup/links";
import { inContainer } from "@/setup/settings-file";
import { issueSetupKey, retireSetupKey, setupKeyPath } from "@/setup/setup-key";
import { UserStore } from "@/stores/user-store";
import type { User } from "@/db/schema";

const log = childLogger("setup");

/** Forgets the setup key and removes its file, saying so when the file can't be removed rather than failing. */
function retire(): void {
  if (!retireSetupKey(env.DATA_DIR)) {
    log.warn(`Couldn't remove ${setupKeyPath(env.DATA_DIR)}; the key in it no longer works, but delete the file yourself`);
  }
}

/** The first admin, or null when the server already has an account. */
export async function createFirstAdmin(account: { username: string; passwordHash: string; displayName?: string | null }): Promise<User | null> {
  const user = await UserStore.insertFirstAdmin({
    username: account.username,
    displayName: account.displayName ?? null,
    passwordHash: account.passwordHash,
    role: "admin",
  });
  // Setup is done: the key that guarded it is no use to anyone now
  if (user) retire();
  return user;
}

/**
 * At boot, after migrations: makes the account the first-run setup held, if it did, then settles the setup key. With
 * an account, any key file left from before is removed; without one, a fresh key is made, written to the data folder
 * and logged, for `/setup`.
 */
export async function settleFirstAdmin(): Promise<void> {
  const held = takeFirstAdmin();
  if (held) {
    try {
      const user = await createFirstAdmin(held);
      if (user) log.info({ userId: user.id, username: user.username }, "First admin created from the setup");
      else log.warn("The setup's admin account wasn't made: this server already has one");
    } catch (err) {
      // The settings are saved, so a restart won't ask again: the keyed /setup below is how the admin is made now,
      // as it is after a setup stopped between saving its settings and making the account
      log.error({ err }, "The setup's admin account couldn't be made — make it at /setup with the setup key below");
    }
  }
  if ((await UserStore.count()) > 0) {
    retire();
    return;
  }
  const { key, path } = await issueSetupKey(env.DATA_DIR);
  // A socket has no address to link to; the page is then wherever the proxy in front of it puts it
  const { links, note } = env.SOCKET_PATH
    ? { links: [], note: null }
    : setupLinks({ hostname: env.HOST, port: env.PORT, key, path: "/setup", container: inContainer() });
  log.warn(
    [
      "No accounts yet — open /setup in a browser to create the first admin; the API stays closed until then.",
      ...links.map((link) => `  ${link}`),
      `Setup key: ${key} (also in ${path})`,
      ...(note ? [note] : []),
    ].join("\n"),
  );
}
