/**
 * What an account without a picture is shown as: its initials on a colour of its own. The colour comes from the
 * account's id, not its name, so it stays put when the name changes and two people called "K" still differ.
 */

/** Up to two letters for a name: the first of its first two words, or the first two of a single word. */
export function initials(name: string): string {
  // Words split on spaces and the punctuation usernames are made of (decky.fx, mai_k)
  const words = name.trim().split(/[\s._-]+/u).filter(Boolean);
  // Code points rather than UTF-16 units, so a name beginning in an emoji or a rare kanji isn't cut in half
  const letters = words.length >= 2
    ? [Array.from(words[0]!)[0], Array.from(words[1]!)[0]]
    : Array.from(words[0] ?? "?").slice(0, 2);
  return letters.join("").toLocaleUpperCase() || "?";
}

/**
 * A hue for an account id, spread round the wheel by the golden angle: neighbouring ids (accounts made one after
 * another) land far apart rather than in shades of one colour.
 */
export function avatarHue(id: number): number {
  return Math.floor((((id * 137.508) % 360) + 360) % 360);
}
