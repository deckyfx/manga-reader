/**
 * Readers' "this line is wrong" reports, for contributors: listed by page and chapter, opened on the block they are
 * about, and closed once dealt with. Readers send them through /manage/api/reports.
 *
 * GET   /studio/api/reports        reports, by status, page or chapter, in reading order
 * PATCH /studio/api/reports/:id    resolve a report, or open it again
 */
import Elysia, { t } from "elysia";
import { LINE_REPORT_STATUSES } from "@/db/schema";
import { ErrBody } from "@/lib/schemas";
import { authContext } from "@/plugins/auth/index";
import { AlreadyReported, LineReportStore, type ReportWithPlace } from "@/stores/report-store";

/** How many reports one page of the list holds unless asked otherwise, and at most. */
export const REPORTS_PAGE = 100;
const REPORTS_PAGE_MAX = 500;

export const ReportSchema = t.Object({
  id: t.Integer(),
  page_id: t.String(),
  /** The Studio block the line was published from: the editor opens with it selected (`?block=`). */
  block: t.Integer(),
  /** Its place in reading order, and the revision the reader was looking at. */
  place: t.Integer(),
  revision: t.Integer(),
  /** Both texts as the reader saw them, which may since have changed. */
  ja: t.String(),
  en: t.Nullable(t.String()),
  note: t.Nullable(t.String()),
  /** Null when the account has gone. */
  reported_by: t.Nullable(t.String()),
  status: t.UnionEnum([...LINE_REPORT_STATUSES]),
  resolved_by: t.Nullable(t.String()),
  resolved_at: t.Nullable(t.String()),
  created_at: t.String(),
  chapter_id: t.Nullable(t.Integer()),
  chapter_title: t.Nullable(t.String()),
  series_id: t.Nullable(t.Integer()),
  series_title: t.Nullable(t.String()),
});

const toReport = (entry: ReportWithPlace) => ({
  id: entry.report.id,
  page_id: entry.report.pageId,
  block: entry.report.blockIdx,
  place: entry.report.place,
  revision: entry.report.revision,
  ja: entry.report.sourceText,
  en: entry.report.translatedText,
  note: entry.report.note,
  reported_by: entry.username,
  status: entry.report.status,
  resolved_by: entry.resolvedByName,
  resolved_at: entry.report.resolvedAt,
  created_at: entry.report.createdAt,
  chapter_id: entry.chapterId,
  chapter_title: entry.chapterTitle,
  series_id: entry.seriesId,
  series_title: entry.seriesTitle,
});

export const reportsPlugin = new Elysia({ name: "studio-reports" })
  .use(authContext)
  .get(
    "/reports",
    async ({ query }) => {
      const status = query.status === "all" ? undefined : (query.status ?? "open");
      const filter = { status, pageId: query.page_id, chapterId: query.chapter_id };
      const [list, total, open] = await Promise.all([
        LineReportStore.list({ ...filter, limit: query.limit ?? REPORTS_PAGE, offset: query.offset ?? 0 }),
        LineReportStore.count(filter),
        LineReportStore.openCount(),
      ]);
      return { reports: list.map(toReport), total, open };
    },
    {
      query: t.Object({
        /** open (the default), resolved, or all */
        status: t.Optional(t.UnionEnum([...LINE_REPORT_STATUSES, "all"])),
        page_id: t.Optional(t.String({ pattern: "^[A-Za-z0-9-]+$", maxLength: 64 })),
        chapter_id: t.Optional(t.Integer({ minimum: 1 })),
        /** A page of the list: how many to skip, in the list's order, and how many to give. */
        offset: t.Optional(t.Integer({ minimum: 0 })),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: REPORTS_PAGE_MAX })),
      }),
      /** `total`: how many match, over every page of the list; `open`: how many are open anywhere. */
      response: { 200: t.Object({ reports: t.Array(ReportSchema), total: t.Integer(), open: t.Integer() }) },
    },
  )
  .patch(
    "/reports/:id",
    async ({ params, body, principal, status }) => {
      if (!principal) return status(401, { error: "sign in first" });
      let updated;
      try {
        updated = await LineReportStore.setStatus(params.id, body.status, principal.user.id);
      } catch (err) {
        // Its reader has reported the line again since this one was resolved: that newer report is the open one
        if (err instanceof AlreadyReported) return status(409, { error: "the same reader has another open report on this line — deal with that one" });
        throw err;
      }
      if (!updated) return status(404, { error: "no such report" });
      const [entry] = await LineReportStore.list({ id: updated.id, limit: 1 });
      return entry ? toReport(entry) : status(404, { error: "no such report" });
    },
    {
      params: t.Object({ id: t.Integer({ minimum: 1 }) }),
      body: t.Object({ status: t.UnionEnum([...LINE_REPORT_STATUSES]) }),
      response: { 200: ReportSchema, 401: ErrBody, 404: ErrBody, 409: ErrBody },
    },
  );
