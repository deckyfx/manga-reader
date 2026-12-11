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

/** The longest display name, in characters (code points, so a name in kana counts as many as it shows). */
export const DISPLAY_NAME_MAX = 80;

/** The longest address the mail standards allow (RFC 5321's path less its brackets), and the longest local part. */
export const EMAIL_MAX = 254;
const EMAIL_LOCAL_MAX = 64;

/**
 * Characters no name or address should hold: control characters (line breaks and tabs among them), the line and
 * paragraph separators, and the bidirectional overrides and isolates, which can make a name read backwards beside
 * somebody else's.
 */
const UNSHOWABLE = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;

/** One part of an address, as most mail systems take it: no spaces, no second @, at least one dot in the domain. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

/** What a profile field became, or why it can't be: `value` null means "not set". */
export type FieldOutcome = { value: string | null; problem?: undefined } | { value?: undefined; problem: string };

/**
 * A display name as it is kept: trimmed, in NFC (so the same name typed two ways is one), empty meaning none. Refused,
 * said for a person, when too long or holding something that can't be shown.
 */
export function displayNameValue(raw: string | null): FieldOutcome {
  const name = (raw ?? "").normalize("NFC").trim();
  if (name === "") return { value: null };
  if (UNSHOWABLE.test(name)) return { problem: "A display name can't hold line breaks, tabs or other control characters." };
  if ([...name].length > DISPLAY_NAME_MAX) return { problem: `A display name is ${DISPLAY_NAME_MAX} characters at most.` };
  return { value: name };
}

/**
 * An email address as it is kept: trimmed and lower-cased, so the unique index can't hold one address twice in two
 * cases; empty meaning none. Only its shape is checked — nothing is ever sent to it.
 */
export function emailValue(raw: string | null): FieldOutcome {
  const email = (raw ?? "").trim().toLowerCase();
  if (email === "") return { value: null };
  if (UNSHOWABLE.test(email)) return { problem: "An email address can't hold control characters." };
  if (email.length > EMAIL_MAX) return { problem: `An email address is ${EMAIL_MAX} characters at most.` };
  if (!EMAIL_PATTERN.test(email) || email.indexOf("@") > EMAIL_LOCAL_MAX) {
    return { problem: "That doesn't look like an email address (name@example.com)." };
  }
  return { value: email };
}
