/**
 * What makes two lines of a script "the same line", for offering one's translation to the other. Shared by the server,
 * which gathers what earlier chapters of the series said, and the Studio's script view, which matches within the
 * chapter as it is edited. Browser-safe.
 */

/**
 * The key a line's Japanese is matched by: NFKC, so a full-width ！ and a half-width ｶﾅ read as what they are, and
 * no whitespace, which a reader puts wherever a bubble's lines break. Empty for a line with nothing in it.
 */
export function lineKey(text: string | null | undefined): string {
  return (text ?? "").normalize("NFKC").replace(/\s+/gu, "");
}

/** A translation a line was given somewhere else in the series, as the script view is told of it. */
export interface RememberedTranslation {
  /** The {@link lineKey} of the Japanese it translates. */
  key: string;
  /** The English. */
  en: string;
  /** Somebody confirmed it on at least one of those lines. */
  confirmed: boolean;
  /** On how many lines it stands. */
  count: number;
}
