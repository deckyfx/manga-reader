/**
 * Accounts, browser sessions and API keys. Secrets are only ever stored hashed: a session cookie's token and an API
 * key are both kept as SHA-256, so this table tells an attacker nothing they could sign in with.
 */
import { and, desc, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { isSealed, open, seal } from "@/lib/secret-box";
import {
  apiKeys,
  credentials,
  mfaChallenges,
  oauthAccounts,
  recoveryCodes,
  sessions,
  totpDevices,
  users,
  type ApiKey,
  type Credential,
  type MfaChallenge,
  type NewApiKey,
  type NewCredential,
  type NewUser,
  type OauthAccount,
  type Session,
  type TotpDevice,
  type User,
  type UserRole,
} from "@/db/schema";

/** Usernames are matched lower-cased, so "Decky" and "decky" are the same account. */
export const normaliseUsername = (name: string): string => name.trim().toLowerCase();

/** Whether an insert failed on the users' unique username (Drizzle wraps the SQLite error in `cause`). */
function isUsernameConflict(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (/UNIQUE constraint failed: users\.username/.test(e.message)) return true;
  }
  return false;
}

/** Whether a write failed on the users' unique email. */
function isEmailConflict(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (/UNIQUE constraint failed: users\.email/.test(e.message)) return true;
  }
  return false;
}

export class UserStore {
  /** Whether anyone has an account yet; false means the server is still waiting to be set up. */
  static async count(): Promise<number> {
    const row = await db.select({ count: sql<number>`count(*)` }).from(users).get();
    return row?.count ?? 0;
  }

  static async list(): Promise<User[]> {
    return db.select().from(users).orderBy(users.username);
  }

  static async findById(id: number): Promise<User | undefined> {
    return db.query.users.findFirst({ where: eq(users.id, id) });
  }

  static async findByUsername(username: string): Promise<User | undefined> {
    return db.query.users.findFirst({ where: eq(users.username, normaliseUsername(username)) });
  }

  /**
   * Creates the first admin, or answers null when somebody got there first. The count and the insert happen in one
   * transaction, so two requests arriving together can't each see an empty table and make an admin apiece.
   */
  static async insertFirstAdmin(user: NewUser): Promise<User | null> {
    return db.transaction((tx) => {
      const existing = tx.select({ count: sql<number>`count(*)` }).from(users).get();
      if ((existing?.count ?? 0) > 0) return null;
      const rows = tx.insert(users).values({ ...user, username: normaliseUsername(user.username), role: "admin" }).returning().all();
      return rows[0] ?? null;
    });
  }

  /**
   * `insert`, or null when the username is already taken. The unique index is what decides: a check beforehand can't,
   * since two requests for the same name can both pass it.
   */
  static async insertIfFree(user: NewUser): Promise<User | null> {
    try {
      return await UserStore.insert(user);
    } catch (err) {
      if (isUsernameConflict(err)) return null;
      throw err;
    }
  }

  static async insert(user: NewUser): Promise<User> {
    const [row] = await db.insert(users).values({ ...user, username: normaliseUsername(user.username) }).returning();
    if (!row) throw new Error("failed to create the user");
    return row;
  }

  static async update(id: number, fields: Partial<Omit<NewUser, "id" | "username">>): Promise<void> {
    await db.update(users).set({ ...fields, updatedAt: sql`(datetime('now'))` }).where(eq(users.id, id));
  }

  /**
   * Changes what an account says about itself. The unique index decides whether an email is free, so two accounts
   * claiming one address at the same instant can't both have it: the second answers `email-taken`.
   */
  static async updateProfile(
    id: number,
    fields: Partial<Omit<NewUser, "id" | "username">>,
  ): Promise<"updated" | "email-taken"> {
    if (Object.keys(fields).length === 0) return "updated";
    try {
      await UserStore.update(id, fields);
      return "updated";
    } catch (err) {
      if (isEmailConflict(err)) return "email-taken";
      throw err;
    }
  }

  /**
   * Puts a picture on an account (a stem), or takes it off (null), and answers the stem it had: the caller removes
   * that one's files. Read and written in one transaction, so of two changes at once each is told the picture the
   * other replaced, and no file is left that no row names. Null when there is no such account.
   */
  static async swapAvatar(id: number, stem: string | null): Promise<{ previous: string | null } | null> {
    return db.transaction((tx) => {
      const row = tx.select({ avatar: users.avatar }).from(users).where(eq(users.id, id)).get();
      if (!row) return null;
      tx.update(users).set({ avatar: stem, updatedAt: sql`(datetime('now'))` }).where(eq(users.id, id)).run();
      return { previous: row.avatar };
    });
  }

  /** Every picture stem an account names, for the sweep of the avatars folder. */
  static async avatarStems(): Promise<Set<string>> {
    const rows = await db.select({ avatar: users.avatar }).from(users).where(isNotNull(users.avatar));
    return new Set(rows.flatMap((row) => (row.avatar ? [row.avatar] : [])));
  }

  static async touch(id: number): Promise<void> {
    await db.update(users).set({ lastSeenAt: sql`(datetime('now'))` }).where(eq(users.id, id));
  }

  /** Deletes the account with its sessions and keys (both cascade). */
  static async delete(id: number): Promise<boolean> {
    const rows = await db.delete(users).where(eq(users.id, id)).returning({ id: users.id });
    return rows.length > 0;
  }

  /**
   * Applies a change that may cost the account its admin rights, refusing when it would leave the server with none.
   * Counting and writing happen in one transaction: two admins demoting each other at the same instant would
   * otherwise both see two admins and both go through.
   */
  static async updateGuardingLastAdmin(
    id: number,
    fields: Partial<Omit<NewUser, "id" | "username">>,
    costsAdmin: boolean,
    linkedAt: () => string | null = () => null,
  ): Promise<"updated" | "last-admin" | "last-linked-admin" | "missing"> {
    return db.transaction((tx) => {
      const user = tx.select().from(users).where(eq(users.id, id)).get();
      if (!user) return "missing";
      // Only an admin who can still sign in counts: a suspended one leaving changes nobody's access
      if (costsAdmin && user.role === "admin" && user.disabledAt === null) {
        const lost = UserStore.adminLost(id, linkedAt());
        if (lost) return lost;
      }
      tx.update(users).set({ ...fields, updatedAt: sql`(datetime('now'))` }).where(eq(users.id, id)).run();
      return "updated";
    });
  }

  /**
   * Deletes an account unless it is the last admin, again as one transaction. A deleted account answers the picture
   * it had, whose files the caller removes.
   */
  static async deleteGuardingLastAdmin(
    id: number,
    linkedAt: () => string | null = () => null,
  ): Promise<{ outcome: "deleted"; avatar: string | null } | { outcome: "last-admin" | "last-linked-admin" } | { outcome: "missing" }> {
    return db.transaction((tx) => {
      const user = tx.select().from(users).where(eq(users.id, id)).get();
      if (!user) return { outcome: "missing" } as const;
      if (user.role === "admin" && user.disabledAt === null) {
        const lost = UserStore.adminLost(id, linkedAt());
        if (lost) return { outcome: lost } as const;
      }
      tx.delete(users).where(eq(users.id, id)).run();
      return { outcome: "deleted", avatar: user.avatar } as const;
    });
  }

  /**
   * What taking this active admin away would cost, read inside the caller's transaction: the last active admin, or —
   * while passwords are switched off, `issuer` naming the provider — the last active admin with an identity there, who
   * is the only one able to sign in. Null when it costs neither. An admin with no identity there may still go while
   * another admin stays: they couldn't sign in anyway.
   */
  private static adminLost(id: number, issuer: string | null): "last-admin" | "last-linked-admin" | null {
    const active = and(eq(users.role, "admin"), isNull(users.disabledAt));
    const admins = db.select({ count: sql<number>`count(*)` }).from(users).where(active).get();
    if ((admins?.count ?? 0) <= 1) return "last-admin";
    if (issuer === null || !UserStore.isLinkedNow(id, issuer)) return null;
    const linked = db.select({ count: sql<number>`count(distinct ${users.id})` }).from(users)
      .innerJoin(oauthAccounts, and(eq(oauthAccounts.userId, users.id), eq(oauthAccounts.provider, issuer)))
      .where(active).get();
    return (linked?.count ?? 0) <= 1 ? "last-linked-admin" : null;
  }

  private static isLinkedNow(userId: number, issuer: string): boolean {
    return db.select({ id: oauthAccounts.id }).from(oauthAccounts)
      .where(and(eq(oauthAccounts.userId, userId), eq(oauthAccounts.provider, issuer))).get() !== undefined;
  }

  /** Whether the account is an active admin, read at once: for a check inside a transaction. */
  static isActiveAdminNow(userId: number): boolean {
    return db.select({ id: users.id }).from(users)
      .where(and(eq(users.id, userId), eq(users.role, "admin"), isNull(users.disabledAt))).get() !== undefined;
  }

  /** How many admins are left, so the last one can't lock everybody out. */
  static async adminCount(): Promise<number> {
    const row = await db
      .select({ count: sql<number>`count(*)` })
      .from(users)
      .where(and(eq(users.role, "admin"), isNull(users.disabledAt)))
      .get();
    return row?.count ?? 0;
  }
}

export class SessionStore {
  /** Writes a session in one transaction with `allowed()`, checked at that moment: false, and nothing written, if not. */
  static createIf(tokenHash: string, userId: number, expiresAt: string, userAgent: string | null, allowed: () => boolean): boolean {
    return db.transaction((tx) => {
      if (!allowed()) return false;
      tx.insert(sessions).values({ tokenHash, userId, expiresAt, userAgent }).run();
      return true;
    });
  }

  static async create(tokenHash: string, userId: number, expiresAt: string, userAgent: string | null): Promise<Session> {
    const [row] = await db.insert(sessions).values({ tokenHash, userId, expiresAt, userAgent }).returning();
    if (!row) throw new Error("failed to create the session");
    return row;
  }

  /**
   * Whether this session is there, unexpired and this account's, and the account is not suspended (and has `role`, when
   * one is named), read at once: for a check that must not await, inside a transaction with what it allows.
   */
  static holdsNow(tokenHash: string, userId: number, role?: UserRole): boolean {
    const session = db.select().from(sessions).where(eq(sessions.tokenHash, tokenHash)).get();
    if (!session || session.userId !== userId || new Date(session.expiresAt).getTime() <= Date.now()) return false;
    const user = db.select({ disabledAt: users.disabledAt, role: users.role }).from(users).where(eq(users.id, userId)).get();
    return user !== undefined && user.disabledAt === null && (role === undefined || user.role === role);
  }

  /** This account's sessions, newest first. */
  static async listByUser(userId: number): Promise<Session[]> {
    return db.select().from(sessions).where(eq(sessions.userId, userId)).orderBy(desc(sessions.lastSeenAt));
  }

  /** Every session on the server, for an admin to look through. */
  static async listAll(): Promise<{ session: Session; username: string }[]> {
    const rows = await db
      .select({ session: sessions, username: users.username })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .orderBy(desc(sessions.lastSeenAt));
    return rows;
  }

  static async find(tokenHash: string): Promise<Session | undefined> {
    return db.query.sessions.findFirst({ where: eq(sessions.tokenHash, tokenHash) });
  }

  static async touch(tokenHash: string): Promise<void> {
    await db.update(sessions).set({ lastSeenAt: sql`(datetime('now'))` }).where(eq(sessions.tokenHash, tokenHash));
  }

  static async delete(tokenHash: string): Promise<void> {
    await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
  }

  /** Signs an account out everywhere: after a password change, or when it is suspended. */
  static async deleteForUser(userId: number): Promise<void> {
    await db.delete(sessions).where(eq(sessions.userId, userId));
  }

  /** Drops sessions that have run out; called at startup and then every 15 minutes. */
  static async purgeExpired(): Promise<number> {
    const rows = await db
      .delete(sessions)
      .where(lt(sessions.expiresAt, sql`datetime('now')`))
      .returning({ tokenHash: sessions.tokenHash });
    return rows.length;
  }
}

export class ApiKeyStore {
  static async create(key: NewApiKey): Promise<ApiKey> {
    const [row] = await db.insert(apiKeys).values(key).returning();
    if (!row) throw new Error("failed to create the API key");
    return row;
  }

  static async listByUser(userId: number): Promise<ApiKey[]> {
    return db.select().from(apiKeys).where(eq(apiKeys.userId, userId)).orderBy(desc(apiKeys.createdAt));
  }

  static async findByHash(keyHash: string): Promise<ApiKey | undefined> {
    return db.query.apiKeys.findFirst({ where: eq(apiKeys.keyHash, keyHash) });
  }

  static async findById(id: number): Promise<ApiKey | undefined> {
    return db.query.apiKeys.findFirst({ where: eq(apiKeys.id, id) });
  }

  static async touch(id: number): Promise<void> {
    await db.update(apiKeys).set({ lastUsedAt: sql`(datetime('now'))` }).where(eq(apiKeys.id, id));
  }

  /** Revoked keys are kept, so a key that turns up in a log can still be identified. */
  static async revoke(id: number): Promise<boolean> {
    const rows = await db
      .update(apiKeys)
      .set({ revokedAt: sql`(datetime('now'))` })
      .where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });
    return rows.length > 0;
  }

  static async delete(id: number): Promise<boolean> {
    const rows = await db.delete(apiKeys).where(eq(apiKeys.id, id)).returning({ id: apiKeys.id });
    return rows.length > 0;
  }
}

export class RecoveryCodeStore {
  /** Replaces the whole set: turning TOTP on, or asking for new codes, invalidates the old ones. */
  static async replace(userId: number, hashes: string[]): Promise<void> {
    db.transaction((tx) => {
      tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).run();
      for (const codeHash of hashes) tx.insert(recoveryCodes).values({ userId, codeHash }).run();
    });
  }

  static async listUnused(userId: number): Promise<{ id: number; codeHash: string }[]> {
    return db
      .select({ id: recoveryCodes.id, codeHash: recoveryCodes.codeHash })
      .from(recoveryCodes)
      .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)));
  }

  /** Marks one code used; false when it was already spent, so a code can't be replayed. */
  static async consume(id: number): Promise<boolean> {
    const rows = await db
      .update(recoveryCodes)
      .set({ usedAt: sql`(datetime('now'))` })
      .where(and(eq(recoveryCodes.id, id), isNull(recoveryCodes.usedAt)))
      .returning({ id: recoveryCodes.id });
    return rows.length > 0;
  }

  static async clear(userId: number): Promise<void> {
    await db.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
  }
}

export class MfaChallengeStore {
  static async create(tokenHash: string, userId: number, expiresAt: string, userAgent: string | null): Promise<void> {
    await db.insert(mfaChallenges).values({ tokenHash, userId, expiresAt, userAgent });
  }

  static async find(tokenHash: string): Promise<MfaChallenge | undefined> {
    return db.query.mfaChallenges.findFirst({ where: eq(mfaChallenges.tokenHash, tokenHash) });
  }

  /** Stores the challenge a passkey has to sign, once the browser has asked for one. */
  static async setWebauthnChallenge(tokenHash: string, challenge: string): Promise<void> {
    await db.update(mfaChallenges).set({ webauthnChallenge: challenge }).where(eq(mfaChallenges.tokenHash, tokenHash));
  }

  /**
   * Spends the challenge. True only for the caller that actually removed it: two requests racing the same
   * challenge — a double-clicked button, a replayed form — must not both end up with a session.
   */
  static async delete(tokenHash: string): Promise<boolean> {
    const rows = await db
      .delete(mfaChallenges)
      .where(eq(mfaChallenges.tokenHash, tokenHash))
      .returning({ tokenHash: mfaChallenges.tokenHash });
    return rows.length > 0;
  }

  static async purgeExpired(): Promise<number> {
    const rows = await db
      .delete(mfaChallenges)
      .where(lt(mfaChallenges.expiresAt, sql`datetime('now')`))
      .returning({ tokenHash: mfaChallenges.tokenHash });
    return rows.length;
  }
}

export class CredentialStore {
  static async listByUser(userId: number): Promise<Credential[]> {
    return db.select().from(credentials).where(eq(credentials.userId, userId)).orderBy(desc(credentials.createdAt));
  }

  static async findById(id: string): Promise<Credential | undefined> {
    return db.query.credentials.findFirst({ where: eq(credentials.id, id) });
  }

  static async insert(credential: NewCredential): Promise<Credential> {
    const [row] = await db.insert(credentials).values(credential).returning();
    if (!row) throw new Error("failed to store the passkey");
    return row;
  }

  /**
   * Moves the signature counter on. It only ever goes up: a counter that didn't advance is how a cloned
   * authenticator shows itself, so the write is conditional and says whether it happened.
   */
  static async touch(id: string, counter: number): Promise<boolean> {
    const rows = await db
      .update(credentials)
      .set({ counter, lastUsedAt: sql`(datetime('now'))` })
      .where(and(eq(credentials.id, id), lt(credentials.counter, counter)))
      .returning({ id: credentials.id });
    if (rows.length === 0) {
      // A device that reports 0 forever (many platform authenticators do) still counts as used
      await db.update(credentials).set({ lastUsedAt: sql`(datetime('now'))` }).where(eq(credentials.id, id));
    }
    return rows.length > 0;
  }

  static async delete(id: string, userId: number): Promise<boolean> {
    const rows = await db
      .delete(credentials)
      .where(and(eq(credentials.id, id), eq(credentials.userId, userId)))
      .returning({ id: credentials.id });
    return rows.length > 0;
  }
}

export class OauthAccountStore {
  static async find(provider: string, providerAccountId: string): Promise<OauthAccount | undefined> {
    return db.query.oauthAccounts.findFirst({
      where: and(eq(oauthAccounts.provider, provider), eq(oauthAccounts.providerAccountId, providerAccountId)),
    });
  }

  static async listByUser(userId: number): Promise<OauthAccount[]> {
    return db.select().from(oauthAccounts).where(eq(oauthAccounts.userId, userId));
  }

  static async link(userId: number, provider: string, providerAccountId: string, email: string | null): Promise<OauthAccount> {
    const [row] = await db.insert(oauthAccounts).values({ userId, provider, providerAccountId, email }).returning();
    if (!row) throw new Error("failed to link the account");
    return row;
  }

  /**
   * Starts a session for the account an identity is linked to, in one transaction with everything that must still
   * hold: the link is there and this account's, the account isn't suspended, and `allowed()` (the provider still
   * switched on and set up as the sign-in started). Nothing is awaited inside, so no unlink, suspension or change of
   * settings can land between the checks and the session. False when one of them failed.
   */
  static startSessionIfLinked(
    provider: string,
    providerAccountId: string,
    session: { tokenHash: string; userId: number; expiresAt: string; userAgent: string | null },
    allowed: () => boolean,
  ): boolean {
    return db.transaction((tx) => {
      const link = tx.select({ userId: oauthAccounts.userId }).from(oauthAccounts)
        .where(and(eq(oauthAccounts.provider, provider), eq(oauthAccounts.providerAccountId, providerAccountId))).get();
      if (link?.userId !== session.userId) return false;
      const user = tx.select({ disabledAt: users.disabledAt }).from(users).where(eq(users.id, session.userId)).get();
      if (!user || user.disabledAt !== null || !allowed()) return false;
      tx.insert(sessions).values(session).run();
      return true;
    });
  }

  /**
   * Links an identity to an account, in one transaction with everything that must still hold: the session that asked
   * is there, unexpired and the account's, and `allowed()` (the provider set up as the link started). Nothing is
   * awaited inside, so no sign-out or change of settings can land between the checks and the link, and a link is never
   * written only to be taken back. `taken` when another account has the identity; `existing` when this one had it
   * (its label refreshed); `refused` when a check failed.
   */
  static linkWhileSessionHolds(
    userId: number,
    provider: string,
    providerAccountId: string,
    label: string | null,
    sessionHash: string,
    allowed: () => boolean,
  ): "created" | "existing" | "taken" | "refused" {
    return db.transaction((tx) => {
      const session = tx.select().from(sessions).where(eq(sessions.tokenHash, sessionHash)).get();
      if (!session || session.userId !== userId || new Date(session.expiresAt).getTime() <= Date.now() || !allowed()) return "refused";
      // A suspended account gets no new way in, even through a session its suspension failed to end
      const user = tx.select({ disabledAt: users.disabledAt }).from(users).where(eq(users.id, userId)).get();
      if (!user || user.disabledAt !== null) return "refused";
      const existing = tx.select().from(oauthAccounts)
        .where(and(eq(oauthAccounts.provider, provider), eq(oauthAccounts.providerAccountId, providerAccountId))).get();
      if (existing) {
        if (existing.userId !== userId) return "taken";
        tx.update(oauthAccounts).set({ email: label }).where(eq(oauthAccounts.id, existing.id)).run();
        return "existing";
      }
      tx.insert(oauthAccounts).values({ userId, provider, providerAccountId, email: label }).run();
      return "created";
    });
  }

  /**
   * Unlinks one of the account's identities, in one transaction with the check `keep` asks for: when it names an issuer
   * (passwords are switched off), an identity there may go only while another one there stays, so the account keeps a
   * way in. Identities at another issuer sign nobody in and always go. `missing` when it isn't this account's.
   */
  static unlinkKeepingOne(id: number, userId: number, keep: () => string | null): "unlinked" | "missing" | "last" {
    return db.transaction((tx) => {
      const row = tx.select().from(oauthAccounts).where(and(eq(oauthAccounts.id, id), eq(oauthAccounts.userId, userId))).get();
      if (!row) return "missing";
      // Asked here, inside the transaction, so a save switching passwords off can't land between the check and the unlink
      const keepIssuer = keep();
      if (keepIssuer !== null && row.provider === keepIssuer) {
        const others = tx.select({ id: oauthAccounts.id }).from(oauthAccounts)
          .where(and(eq(oauthAccounts.userId, userId), eq(oauthAccounts.provider, keepIssuer))).all();
        if (others.length <= 1) return "last";
      }
      tx.delete(oauthAccounts).where(eq(oauthAccounts.id, id)).run();
      return "unlinked";
    });
  }

  /** Whether the account has an identity at this issuer, read at once: for a check inside a transaction. */
  static hasLinkNow(userId: number, issuer: string): boolean {
    return db.select({ id: oauthAccounts.id }).from(oauthAccounts)
      .where(and(eq(oauthAccounts.userId, userId), eq(oauthAccounts.provider, issuer))).get() !== undefined;
  }

  static async unlink(id: number, userId: number): Promise<boolean> {
    const rows = await db
      .delete(oauthAccounts)
      .where(and(eq(oauthAccounts.id, id), eq(oauthAccounts.userId, userId)))
      .returning({ id: oauthAccounts.id });
    return rows.length > 0;
  }
}

export class TotpDeviceStore {
  /** Rows keep their secret sealed; the rest of the server only ever sees it opened. */
  private static unseal(device: TotpDevice): TotpDevice {
    return { ...device, secret: open(device.secret) };
  }

  /** Every device, confirmed or not, newest last. */
  static async listByUser(userId: number): Promise<TotpDevice[]> {
    const rows = await db.select().from(totpDevices).where(eq(totpDevices.userId, userId)).orderBy(totpDevices.createdAt);
    return rows.map((row) => TotpDeviceStore.unseal(row));
  }

  /** Only the devices that finished enrolling: these are the ones that can sign somebody in. */
  static async listConfirmed(userId: number): Promise<TotpDevice[]> {
    const rows = await db
      .select()
      .from(totpDevices)
      .where(and(eq(totpDevices.userId, userId), isNotNull(totpDevices.confirmedAt)));
    return rows.map((row) => TotpDeviceStore.unseal(row));
  }

  static async findById(id: number): Promise<TotpDevice | undefined> {
    const row = await db.query.totpDevices.findFirst({ where: eq(totpDevices.id, id) });
    return row ? TotpDeviceStore.unseal(row) : undefined;
  }

  /**
   * Seals any secret still stored in the clear (authenticators enrolled before secrets were sealed at rest). Safe to
   * run on every start: sealed rows are left alone. Returns how many were sealed.
   */
  static async sealLegacy(): Promise<number> {
    const rows = await db.select({ id: totpDevices.id, secret: totpDevices.secret }).from(totpDevices);
    let sealed = 0;
    for (const row of rows.filter((r) => !isSealed(r.secret))) {
      // Only if it is still the plain value read above, so a concurrent change isn't overwritten
      const updated = await db
        .update(totpDevices)
        .set({ secret: seal(row.secret) })
        .where(and(eq(totpDevices.id, row.id), eq(totpDevices.secret, row.secret)))
        .returning({ id: totpDevices.id });
      sealed += updated.length;
    }
    return sealed;
  }

  static async insert(userId: number, name: string, secret: string): Promise<TotpDevice> {
    const [row] = await db.insert(totpDevices).values({ userId, name, secret: seal(secret) }).returning();
    if (!row) throw new Error("failed to store the authenticator");
    return TotpDeviceStore.unseal(row);
  }

  static async confirm(id: number): Promise<void> {
    await db.update(totpDevices).set({ confirmedAt: sql`(datetime('now'))` }).where(eq(totpDevices.id, id));
  }

  /**
   * Claims a time step for this device. False when the step is not newer than the last one used, which is what makes
   * a code single-use: the update only lands if nothing has claimed that step or a later one.
   */
  static async claimStep(id: number, step: number): Promise<boolean> {
    const rows = await db
      .update(totpDevices)
      .set({ lastStep: step, lastUsedAt: sql`(datetime('now'))` })
      .where(and(eq(totpDevices.id, id), or(isNull(totpDevices.lastStep), lt(totpDevices.lastStep, step))))
      .returning({ id: totpDevices.id });
    return rows.length > 0;
  }

  static async delete(id: number, userId: number): Promise<boolean> {
    const rows = await db
      .delete(totpDevices)
      .where(and(eq(totpDevices.id, id), eq(totpDevices.userId, userId)))
      .returning({ id: totpDevices.id });
    return rows.length > 0;
  }

  /** Half-finished enrolments left lying around; replaced whenever a new one starts. */
  static async deleteUnconfirmed(userId: number): Promise<void> {
    await db.delete(totpDevices).where(and(eq(totpDevices.userId, userId), isNull(totpDevices.confirmedAt)));
  }
}
