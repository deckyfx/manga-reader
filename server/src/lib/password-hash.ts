/**
 * How a password is kept: argon2id through Bun.password, with Bun's defaults.
 *
 * A module of its own so the first-run setup, which runs before the server's imports (and so before the stores and
 * the logger), hashes exactly as the auth routes do. `services/auth.ts` re-exports it.
 */

/** The stored form of a password. Nothing reads it back; `Bun.password.verify` compares against it. */
export const hashPassword = (password: string): Promise<string> => Bun.password.hash(password);
