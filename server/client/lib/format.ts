/**
 * Turning what the server sent into something readable.
 *
 * Eden Treaty revives date-like strings into `Date` objects, so a field typed `string` on the server arrives here as
 * a Date. Everything that shows a timestamp goes through this, rather than assuming one shape and crashing on the
 * other — which is exactly what took the account and server pages down.
 */

/** SQLite's `datetime('now')` is UTC without saying so; ISO strings say so themselves. */
function toDate(value: string | Date): Date {
  if (value instanceof Date) return value;

  // A bare date is a calendar day: `new Date("2026-09-18")` is UTC midnight, which reads as the day before in
  // any negative offset
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day) return new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]));

  const sqlite = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value);
  return new Date(sqlite ? `${value.replace(" ", "T")}Z` : value);
}

/** A timestamp in the reader's own timezone, or a word for "it hasn't happened". */
export function when(value: string | Date | null | undefined, never = "never"): string {
  if (!value) return never;
  const date = toDate(value);
  return Number.isNaN(date.getTime()) ? never : date.toLocaleString();
}

/** The same, shortened to a date where the time doesn't matter. */
export function onDay(value: string | Date | null | undefined, never = "never"): string {
  if (!value) return never;
  const date = toDate(value);
  return Number.isNaN(date.getTime()) ? never : date.toLocaleDateString();
}

/** The same as a time ago ("5 minutes ago", "yesterday") up to a week back, a date beyond; `now` for tests. */
export function ago(value: string | Date | null | undefined, never = "never", now = Date.now()): string {
  if (!value) return never;
  const date = toDate(value);
  if (Number.isNaN(date.getTime())) return never;
  const seconds = Math.round((date.getTime() - now) / 1000);
  // A clock a little ahead of the server's still says "just now", not "in 3 seconds"
  if (seconds > -45) return "just now";
  const words = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  const minutes = Math.round(seconds / 60);
  if (minutes > -60) return words.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours > -24) return words.format(hours, "hour");
  const days = Math.round(hours / 24);
  if (days > -7) return words.format(days, "day");
  return date.toLocaleDateString();
}

/** A size in bytes as people read it: "812 B", "4.2 MB". */
export function bytes(size: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
