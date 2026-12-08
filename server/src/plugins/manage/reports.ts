/**
 * "This line is wrong", from the reader: a signed-in reader's report on one published bubble. Any account may send
 * one, from a browser (see the policy in plugins/auth/guard.ts); contributors see and close them in the Studio
 * (plugins/studio/reports.ts).
 *
 * POST /manage/api/reports   report a line: the page, the bubble's place in reading order, and an optional note
 */
import Elysia, { t } from "elysia";
import { ErrBody } from "@/lib/schemas";
import { authContext } from "@/plugins/auth/index";
import { visibleChapter } from "@/plugins/read/index";
import { PageBubbleStore } from "@/stores/bubble-store";
import { PageStore } from "@/stores/page-store";
import { AlreadyReported, LineReportStore } from "@/stores/report-store";

/** How many reports one account may send in REPORT_WINDOW_MS: enough for a careful reader, not for a flood. */
export const REPORTS_PER_WINDOW = 20;
export const REPORT_WINDOW_MS = 60 * 60_000;
/** A note is a few words about one line. */
export const REPORT_NOTE_MAX = 500;

/** SQLite's `datetime('now')` format, so a time compares as text against `created_at`. */
const sqliteTime = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

export const ReportCreated = t.Object({ id: t.Integer() });

const PUBLISHED_AGAIN = "this page was published again since you opened it — look at the line again";
const ALREADY_REPORTED = "you've already reported this line, and nobody has dealt with it yet";

export const lineReportPlugin = new Elysia({ prefix: "/manage/api" })
  .use(authContext)
  .post(
    "/reports",
    async ({ body, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to report a line" });
      const page = await PageStore.findById(body.page_id);
      // The same answers as reading it: a page that isn't in a chapter, or is in a series this account doesn't see,
      // isn't there
      if (!page || page.chapterId === null || !(await visibleChapter(page.chapterId, principal))) {
        return status(404, { error: "page not found" });
      }
      // Never published: it has no lines to report, whatever the reader asks
      if (page.revision === 0) return status(404, { error: "that line isn't on the page" });
      // The report is about what the reader saw. Published again since, place N may be another line, the same one
      // already put right, or gone: the reader is told and gets the page's lines again rather than reporting the new
      // text. Asked before the line is looked up, so a line the new publish removed is told the same way
      if (page.revision !== body.revision) return status(409, { error: PUBLISHED_AGAIN });
      const bubble = await PageBubbleStore.currentAt(page.id, body.place);
      if (!bubble || bubble.revision !== body.revision) {
        // A publish can land between the two reads: what the lookup saw is then a newer page, not a missing line
        const now = await PageStore.findById(page.id);
        if (bubble || (now && now.revision !== body.revision)) return status(409, { error: PUBLISHED_AGAIN });
        return status(404, { error: "that line isn't on the page" });
      }

      const userId = principal.user.id;
      if (await LineReportStore.openBy(userId, page.id, bubble.blockIdx)) {
        return status(409, { error: ALREADY_REPORTED });
      }
      if ((await LineReportStore.countSince(userId, sqliteTime(Date.now() - REPORT_WINDOW_MS))) >= REPORTS_PER_WINDOW) {
        return status(429, { error: `that's ${REPORTS_PER_WINDOW} reports in an hour — try again later` });
      }
      try {
        const report = await LineReportStore.create({
          pageId: page.id,
          blockIdx: bubble.blockIdx,
          place: bubble.place,
          revision: bubble.revision,
          sourceText: bubble.sourceText,
          translatedText: bubble.translatedText,
          note: body.note?.trim() || null,
          userId,
        });
        return { id: report.id };
      } catch (err) {
        // The same line reported twice at once: the check above let both through, the index stopped the second
        if (err instanceof AlreadyReported) return status(409, { error: ALREADY_REPORTED });
        throw err;
      }
    },
    {
      body: t.Object({
        page_id: t.String({ pattern: "^[A-Za-z0-9-]+$", maxLength: 64 }),
        place: t.Integer({ minimum: 1 }),
        /** The publish the reader was looking at (the bubbles route says it): a report is about that text. */
        revision: t.Integer({ minimum: 1 }),
        note: t.Optional(t.Nullable(t.String({ maxLength: REPORT_NOTE_MAX }))),
      }),
      response: { 200: ReportCreated, 401: ErrBody, 404: ErrBody, 409: ErrBody, 429: ErrBody },
    },
  );
