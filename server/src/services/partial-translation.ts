/**
 * A translation that got most of the way: some texts came back and some didn't. Thrown rather than returned, since a
 * page with holes in it is not a translated page; but it carries what did come back, so the page keeps those and only
 * the missing ones are asked for again (services/page-pipeline.ts).
 */
import type { SentNotes } from "@/shared/sent-notes";

/**
 * What is said of texts left untranslated: how many of how many, the first of them to find it by, and, when a failure
 * ended the translation rather than the engine leaving them out, that failure's message.
 */
export function untranslatedMessage(who: string, missing: readonly string[], of: number, because?: string): string {
  const first = (missing[0] ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
  const failed = because ? `, when it failed: ${because.replace(/[.\s]+$/, "")}.` : ".";
  return `${who} left ${missing.length} of ${of} texts untranslated, the first of them 「${first}」${failed} Run it again, or translate them by hand`;
}

/** What else a partial translation says besides its texts. */
export interface PartialDetails {
  /** The engine that translated the texts that did come back, as a translation names it ("llm"). */
  engine?: string;
  /** What went with the requests that were answered (glossary entries, dictionary notes), for the page's record. */
  told?: SentNotes;
  /** The failure that ended the translation before every text was tried; absent when the engine left them out. */
  cause?: unknown;
}

/** Some texts were translated and some weren't. */
export class PartialTranslation extends Error {
  /** The engine that translated the texts that did come back. */
  readonly engine?: string;
  /** What went with the requests that were answered. */
  readonly told?: SentNotes;
  /** The message of the failure that ended the translation, when one did; part of this error's own message too. */
  readonly because?: string;

  constructor(
    /** Every text's translation, in the order they were given; empty where there is none. */
    readonly translations: string[],
    /** The Japanese of the texts left untranslated, in order. */
    readonly missing: string[],
    /** How many texts there were to translate (empty ones aren't). */
    readonly of: number,
    /** Who left them, as the message says it: "The language model". */
    readonly who: string,
    details: PartialDetails = {},
  ) {
    const because = details.cause === undefined ? undefined : details.cause instanceof Error ? details.cause.message : String(details.cause);
    super(untranslatedMessage(who, missing, of, because), details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "PartialTranslation";
    this.engine = details.engine;
    this.told = details.told;
    this.because = because;
  }
}
