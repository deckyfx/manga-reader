/**
 * What a region scan does once its text is read. A scan is three jobs — read, translate, explain — and only reading
 * starts by itself: translating and explaining wait for their buttons in the result panel unless the options page says
 * to start them as soon as the text is in. The two don't wait for each other.
 */
import type { Settings } from "./types";

/** The jobs to start by themselves after a scan. */
export interface AfterScan {
  translate: boolean;
  explain: boolean;
}

/**
 * Which jobs start by themselves for a scan that read `text`. Nothing does for a scan that read nothing. Explain
 * looks words up through the server, so it starts only for a scan the server read (`byServer`); a scan read in this
 * browser has no Explain, whatever the option says.
 */
export function jobsAfterScan(settings: Pick<Settings, "autoTranslate" | "autoExplain">, read: { text: string; byServer: boolean }): AfterScan {
  const hasText = read.text.trim() !== "";
  return {
    translate: hasText && settings.autoTranslate,
    explain: hasText && read.byServer && settings.autoExplain,
  };
}
