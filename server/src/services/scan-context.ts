/**
 * What a region scan's translation is told about where it was taken: the scans the same account took on the same web
 * page just before it, and — for a page of a chapter imported into the library — that series' notes.
 *
 * A bubble read by itself is a sentence without a speaker; the three before it on the page are most of a conversation.
 * So they go as a page's surroundings go: their Japanese as the lines before it (DeepL reads them as `context`), and,
 * for the language model, those already translated as a question it has answered, with the English they were given —
 * what a page's settled lines are (services/llm-translate.ts). A scan with no page, or the first on its page, with no
 * series either, is translated exactly as a text alone always was.
 */
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, workspaces, type RegionScan } from "@/db/schema";
import { childLogger } from "@/lib/logger";
import type { TranslatedLine, TranslationContext } from "@/services/translation-context";
import { normalisePageUrl } from "@/shared/page-url";
import type { SeriesNotes } from "@/shared/series-brief";
import { ScanStore } from "@/stores/scan-store";
import { SeriesNotesStore } from "@/stores/series-notes-store";

const log = childLogger("scan-context");

/** How many scans before it come along, and from how long before it. */
export const EARLIER_SCANS = 5;
export const EARLIER_SCAN_HOURS = 6;

/** What a scan is placed by: whose it is, on what page, and when. A scan not written yet (POST /ocr asked to translate) has no id. */
export type ScanPlace = Pick<RegionScan, "userId" | "pageUrl" | "createdAt"> & { id?: number };

/** `datetime('now')` as SQLite writes it, for a scan that isn't written yet. */
const sqliteNow = (): string => new Date().toISOString().replace("T", " ").slice(0, 19);

/** A scan being taken now, by this account, on this page. */
export const scanTakenNow = (userId: number, pageUrl: string | null): ScanPlace => ({ userId, pageUrl, createdAt: sqliteNow() });

/**
 * The series a web page is a chapter of: one imported from that address into a workspace that works on a chapter of a
 * series. Matched on the address alone, as {@link normalisePageUrl} writes it on both sides; nothing guessed.
 *
 * An import keeps the address as it was given (`https://manga.example`, a host in capitals, a fragment), which is the
 * same page as the scan's normalised one, so the database only narrows it to imports from the same host — SQLite's LIKE
 * ignores ASCII case, as host names do — and each is normalised here before it is compared.
 */
export async function seriesOfPageUrl(pageUrl: string): Promise<number | null> {
  const host = new URL(pageUrl).hostname;
  const rows = await db
    .select({ sourceUrl: workspaces.sourceUrl, seriesId: chapters.seriesId })
    .from(workspaces)
    .innerJoin(chapters, eq(chapters.id, workspaces.chapterId))
    .where(and(isNotNull(workspaces.chapterId), sql`${workspaces.sourceUrl} LIKE ${`%${host.replace(/[\\%_]/g, (c) => `\\${c}`)}%`} ESCAPE '\\'`))
    .all();
  const match = rows.find((row) => row.seriesId !== null && normalisePageUrl(row.sourceUrl) === pageUrl);
  return match?.seriesId ?? null;
}

/** The series' notes for a page of it, or null; never anything when the notes can't be read. */
async function seriesNotesFor(pageUrl: string): Promise<SeriesNotes | null> {
  try {
    const seriesId = await seriesOfPageUrl(pageUrl);
    return seriesId === null ? null : SeriesNotesStore.read(seriesId);
  } catch (err) {
    log.warn({ err }, "The series of a scan's page couldn't be read; translating without its notes");
    return null;
  }
}

/**
 * The context a scan's text is translated in, or undefined when there is nothing around it: no page, or nothing earlier
 * on it and no series. Never fails a translation: what can't be read is left out.
 */
export async function scanContext(scan: ScanPlace, text: string): Promise<TranslationContext | undefined> {
  if (scan.pageUrl === null || scan.userId === null) return undefined;
  let earlier: RegionScan[] = [];
  try {
    earlier = await ScanStore.earlierOnPage(
      { id: scan.id ?? Number.MAX_SAFE_INTEGER, userId: scan.userId, pageUrl: scan.pageUrl, createdAt: scan.createdAt },
      { limit: EARLIER_SCANS, withinHours: EARLIER_SCAN_HOURS },
    );
  } catch (err) {
    log.warn({ err }, "The scans before this one couldn't be read; translating it alone");
  }
  // The same bubble scanned again says nothing new about itself
  const lines = earlier.map((row) => ({ ja: row.sourceText.trim(), en: row.translatedText?.trim() ?? "" })).filter((line) => line.ja && line.ja !== text.trim());
  const notes = await seriesNotesFor(scan.pageUrl);
  if (lines.length === 0 && notes === null) return undefined;

  const settled: TranslatedLine[] = lines.flatMap((line, i) => (line.en ? [{ place: i + 1, ja: line.ja, en: line.en }] : []));
  return {
    page: [text],
    previous: lines.map((line) => line.ja),
    at: [0],
    story: {
      places: [lines.length + 1],
      settled,
      earlier: async () => [],
      notes: async () => notes,
    },
  };
}
