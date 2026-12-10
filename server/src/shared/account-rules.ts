/**
 * What an account's name and password must be. One set of rules for every place an account is made: the auth routes
 * build their schemas from these, and the first-run setup (which runs before the server, so before Elysia validates
 * anything) checks its answers with `accountProblem`.
 *
 * Browser-safe and free of side effects: the setup path imports it before the database or the logger exist.
 */

/** A user name: two to forty letters, digits, dots, dashes or underscores. */
export const USERNAME_RULE = { minLength: 2, maxLength: 40, pattern: "^[A-Za-z0-9._-]+$" } as const;

/** A password: eight characters at least, and not so long that hashing it is a way to waste the server's time. */
export const PASSWORD_RULE = { minLength: 8, maxLength: 200 } as const;

const USERNAME_PATTERN = new RegExp(USERNAME_RULE.pattern);

/** What is wrong with a user name, said for a person; null when nothing is. */
export function usernameProblem(username: string): string | null {
  if (username.length < USERNAME_RULE.minLength || username.length > USERNAME_RULE.maxLength) {
    return `A user name is ${USERNAME_RULE.minLength} to ${USERNAME_RULE.maxLength} characters.`;
  }
  if (!USERNAME_PATTERN.test(username)) return "A user name is letters, digits, dots, dashes and underscores.";
  return null;
}

/** What is wrong with a password, said for a person; null when nothing is. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_RULE.minLength) return `A password is ${PASSWORD_RULE.minLength} characters at least.`;
  if (password.length > PASSWORD_RULE.maxLength) return `A password is ${PASSWORD_RULE.maxLength} characters at most.`;
  return null;
}
