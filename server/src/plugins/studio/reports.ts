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
import { LineReportStore, type ReportWithPlace } from "@/stores/report-store";

/** How many reports one list returns at most. */
const LIST_LIMIT = 500;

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
      const list = await LineReportStore.list({ status, pageId: query.page_id, chapterId: query.chapter_id, limit: LIST_LIMIT });
      return { reports: list.map(toReport), open: await LineReportStore.openCount() };
    },
    {
      query: t.Object({
        /** open (the default), resolved, or all */
        status: t.Optional(t.UnionEnum([...LINE_REPORT_STATUSES, "all"])),
        page_id: t.Optional(t.String({ pattern: "^[A-Za-z0-9-]+$", maxLength: 64 })),
        chapter_id: t.Optional(t.Integer({ minimum: 1 })),
      }),
      response: { 200: t.Object({ reports: t.Array(ReportSchema), open: t.Integer() }) },
    },
  )
  .patch(
    "/reports/:id",
    async ({ params, body, principal, status }) => {
      if (!principal) return status(401, { error: "sign in first" });
      const updated = await LineReportStore.setStatus(params.id, body.status, principal.user.id);
      if (!updated) return status(404, { error: "no such report" });
      const [entry] = await LineReportStore.list({ id: updated.id, limit: 1 });
      return entry ? toReport(entry) : status(404, { error: "no such report" });
    },
    {
      params: t.Object({ id: t.Integer({ minimum: 1 }) }),
      body: t.Object({ status: t.UnionEnum([...LINE_REPORT_STATUSES]) }),
      response: { 200: ReportSchema, 401: ErrBody, 404: ErrBody },
    },
  );
