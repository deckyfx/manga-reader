/**
 * Checks before publishing that somebody let stand. Only the dismissals are stored: the checks themselves are worked
 * out from the page each time they are asked for (services/page-checks.ts).
 */
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { pageCheckDismissals } from "@/db/schema";

/** One check on one block (0 = the page itself). */
export interface CheckTarget {
  blockIdx: number;
  checkKey: string;
}

/** Where a dismissal is looked up: the block and the check, as one string. */
export const dismissalKey = (target: CheckTarget): string => `${target.blockIdx}:${target.checkKey}`;

export class CheckStore {
  /** The fingerprints dismissed on each of these pages, by {@link dismissalKey}. */
  static async dismissed(pageIds: readonly string[]): Promise<Map<string, Map<string, string>>> {
    const byPage = new Map<string, Map<string, string>>();
    if (pageIds.length === 0) return byPage;
    const rows = await db.select().from(pageCheckDismissals).where(inArray(pageCheckDismissals.pageId, [...pageIds]));
    for (const row of rows) {
      const page = byPage.get(row.pageId) ?? new Map<string, string>();
      page.set(dismissalKey(row), row.fingerprint);
      byPage.set(row.pageId, page);
    }
    return byPage;
  }

  /** Lets a check stand as it was seen (`fingerprint`), replacing an earlier dismissal of it. */
  static async dismiss(pageId: string, target: CheckTarget, fingerprint: string, userId: number | null): Promise<void> {
    const values = { fingerprint, dismissedBy: userId, createdAt: sql`(datetime('now'))` };
    await db
      .insert(pageCheckDismissals)
      .values({ pageId, ...target, ...values })
      .onConflictDoUpdate({ target: [pageCheckDismissals.pageId, pageCheckDismissals.blockIdx, pageCheckDismissals.checkKey], set: values });
  }

  /**
   * Forgets what was dismissed of the page's own checks on its stages (`stage:<name>`, `stage:run` for the run), or of
   * all of them: called when what they reported is over — a stage that has run fresh, a run started again — so that the
   * next time it goes stale or fails it is a new finding, not one already let stand.
   */
  static async forgetStageChecks(pageId: string, subjects: readonly string[] | "all"): Promise<void> {
    if (subjects !== "all" && subjects.length === 0) return;
    await db.delete(pageCheckDismissals).where(and(
      eq(pageCheckDismissals.pageId, pageId),
      eq(pageCheckDismissals.blockIdx, 0),
      subjects === "all"
        ? like(pageCheckDismissals.checkKey, "stage:%")
        : inArray(pageCheckDismissals.checkKey, subjects.map((subject) => `stage:${subject}`)),
    ));
  }

  /** Shows a dismissed check again. False when it wasn't dismissed. */
  static async restore(pageId: string, target: CheckTarget): Promise<boolean> {
    const rows = await db
      .delete(pageCheckDismissals)
      .where(and(
        eq(pageCheckDismissals.pageId, pageId),
        eq(pageCheckDismissals.blockIdx, target.blockIdx),
        eq(pageCheckDismissals.checkKey, target.checkKey),
      ))
      .returning({ pageId: pageCheckDismissals.pageId });
    return rows.length > 0;
  }
}
