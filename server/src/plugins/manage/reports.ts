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
import { LineReportStore } from "@/stores/report-store";

/** How many reports one account may send in REPORT_WINDOW_MS: enough for a careful reader, not for a flood. */
export const REPORTS_PER_WINDOW = 20;
export const REPORT_WINDOW_MS = 60 * 60_000;
/** A note is a few words about one line. */
export const REPORT_NOTE_MAX = 500;

/** SQLite's `datetime('now')` format, so a time compares as text against `created_at`. */
const sqliteTime = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

export const ReportCreated = t.Object({ id: t.Integer() });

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
      const bubble = await PageBubbleStore.currentAt(page.id, body.place);
      if (!bubble) return status(404, { error: "that line isn't on the page any more — reload it" });

      const userId = principal.user.id;
      if (await LineReportStore.openBy(userId, page.id, bubble.blockIdx)) {
        return status(409, { error: "you've already reported this line, and nobody has dealt with it yet" });
      }
      if ((await LineReportStore.countSince(userId, sqliteTime(Date.now() - REPORT_WINDOW_MS))) >= REPORTS_PER_WINDOW) {
        return status(429, { error: `that's ${REPORTS_PER_WINDOW} reports in an hour — try again later` });
      }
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
    },
    {
      body: t.Object({
        page_id: t.String({ pattern: "^[A-Za-z0-9-]+$", maxLength: 64 }),
        place: t.Integer({ minimum: 1 }),
        note: t.Optional(t.Nullable(t.String({ maxLength: REPORT_NOTE_MAX }))),
      }),
      response: { 200: ReportCreated, 401: ErrBody, 404: ErrBody, 409: ErrBody, 429: ErrBody },
    },
  );
