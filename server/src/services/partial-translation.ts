/**
 * A translation that got most of the way: some texts came back and some didn't. Thrown rather than returned, since a
 * page with holes in it is not a translated page; but it carries what did come back, so the page keeps those and only
 * the missing ones are asked for again (services/page-pipeline.ts).
 */

/** What is said of texts left untranslated: how many of how many, and the first of them to find it by. */
export function untranslatedMessage(who: string, missing: readonly string[], of: number): string {
  const first = (missing[0] ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
  return `${who} left ${missing.length} of ${of} texts untranslated, the first of them 「${first}」. Run it again, or translate them by hand`;
}

/** Some texts were translated and some weren't. */
export class PartialTranslation extends Error {
  constructor(
    /** Every text's translation, in the order they were given; empty where there is none. */
    readonly translations: string[],
    /** The Japanese of the texts left untranslated, in order. */
    readonly missing: string[],
    /** How many texts there were to translate (empty ones aren't). */
    readonly of: number,
    /** Who left them, as the message says it: "The language model". */
    readonly who: string,
  ) {
    super(untranslatedMessage(who, missing, of));
    this.name = "PartialTranslation";
  }
}
