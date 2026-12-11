/**
 * The first admin, as the setup collected it, held in memory until the database exists to put it in.
 *
 * The setup runs before the server's imports, so before migrations; the account can only be made after them. The
 * password is already hashed here (`lib/password-hash.ts`, as the auth routes hash), and neither it nor its hash is
 * ever written to a settings file: they live in this process until `services/first-admin.ts` takes them.
 */

/** An account waiting for the database. */
export interface HeldAdmin {
  username: string;
  passwordHash: string;
}

let held: HeldAdmin | null = null;

/** Keeps the account until the boot can make it. */
export function holdFirstAdmin(admin: HeldAdmin): void {
  held = admin;
}

/** Hands the account over, once: a second call answers null. */
export function takeFirstAdmin(): HeldAdmin | null {
  const admin = held;
  held = null;
  return admin;
}

