/**
 * Checks before publishing that somebody let stand. Only the dismissals are stored: the checks themselves are worked
 * out from the page each time they are asked for (services/page-checks.ts).
 */
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { pageCheckDismissals, pages, pageStages } from "@/db/schema";

/** One check on one block (0 = the page itself). */
export interface CheckTarget {
  blockIdx: number;
  checkKey: string;
}

/** Where a dismissal is looked up: the block and the check, as one string. */
export const dismissalKey = (target: CheckTarget): string => `${target.blockIdx}:${target.checkKey}`;

const hash = (text: string): string => Bun.hash(text).toString(36);

/** What a stage found stale or failed is, for dismissing it: the stage, its state, its error, and which time it is. */
export const stageFingerprint = (stage: string, status: string, errorMessage: string | null, finding: string | null): string =>
  hash(`${stage}|${status}|${errorMessage ?? ""}|${finding ?? ""}`);

/** What a failed run is, for dismissing it: its error, and which failure it is. */
export const runFingerprint = (errorMessage: string | null, finding: string | null): string =>
  hash(`run|${errorMessage ?? ""}|${finding ?? ""}`);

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

  /**
   * Lets a check stand as it was seen (`fingerprint`), replacing an earlier dismissal of it. False when it is a stage's
   * (or the run's) and that is no longer what the stage says: once it has run fresh, what it reported is over, and a
   * dismissal stored now would hide the next time it goes stale. Read and written in one transaction, so the stage
   * can't change in between, and its cleanup (`forgetStageChecks`, after the stage is written) can't come before it.
   */
  static async dismiss(pageId: string, target: CheckTarget, fingerprint: string, userId: number | null): Promise<boolean> {
    const values = { fingerprint, dismissedBy: userId, createdAt: sql`(datetime('now'))` };
    return db.transaction((tx) => {
      const subject = target.blockIdx === 0 && target.checkKey.startsWith("stage:") ? target.checkKey.slice("stage:".length) : null;
      if (subject === "run") {
        const page = tx.select({ status: pages.status, errorMessage: pages.errorMessage, runFinding: pages.runFinding }).from(pages).where(eq(pages.id, pageId)).get();
        if (page?.status !== "error" || runFingerprint(page.errorMessage, page.runFinding) !== fingerprint) return false;
      } else if (subject !== null) {
        const stage = tx.select().from(pageStages).where(and(eq(pageStages.pageId, pageId), eq(pageStages.stage, subject))).get();
        if (!stage || stage.status === "fresh" || stageFingerprint(stage.stage, stage.status, stage.errorMessage, stage.finding) !== fingerprint) return false;
      }
      tx.insert(pageCheckDismissals)
        .values({ pageId, ...target, ...values })
        .onConflictDoUpdate({ target: [pageCheckDismissals.pageId, pageCheckDismissals.blockIdx, pageCheckDismissals.checkKey], set: values })
        .run();
      return true;
    });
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
