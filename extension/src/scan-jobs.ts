/**
 * What a region scan the server read does once its text is in. Such a scan is three jobs — read, translate, explain —
 * and only reading starts by itself: translating and explaining wait for their buttons in the result panel unless the
 * options page says to start them as soon as the text is in. The two don't wait for each other. (A scan read in this
 * browser translates by itself, as it always has, and has no Explain.)
 */
import type { Settings } from "./types";

/** The jobs to start by themselves after a scan the server read. */
export interface AfterScan {
  translate: boolean;
  explain: boolean;
}

/** Which jobs start by themselves for a scan the server read as `text`; nothing does for a scan that read nothing. */
export function jobsAfterScan(settings: Pick<Settings, "autoTranslate" | "autoExplain">, text: string): AfterScan {
  const hasText = text.trim() !== "";
  return { translate: hasText && settings.autoTranslate, explain: hasText && settings.autoExplain };
}
