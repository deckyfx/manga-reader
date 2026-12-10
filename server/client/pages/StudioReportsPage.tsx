import { useEffect } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Flag, Loader2, RotateCcw } from "lucide-react";
import { listReports, setReportStatus, type LineReport } from "../api";
import { toast } from "../components/Toast";
import { when } from "../lib/format";

type Status = "open" | "resolved" | "all";
/** Reports on one page of the list. */
const PAGE_SIZE = 100;
const STATUSES: { value: Status; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
  { value: "all", label: "All" },
];

/**
 * Lines readers said are wrong, by series and chapter in reading order. Clicking one opens its page in the editor
 * with the block selected; resolving it takes it off the open list.
 */
export function StudioReportsPage() {
  const [params, setParams] = useSearchParams();
  const status = STATUSES.find((entry) => entry.value === params.get("status"))?.value ?? "open";
  const requestedPage = Number(params.get("page"));
  const page = Number.isInteger(requestedPage) && requestedPage > 1 ? requestedPage : 1;
  const navigate = useNavigate();
  const reportsQ = useQuery({
    queryKey: ["reports", status, page],
    queryFn: () => listReports({ status, offset: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE }),
  });
  const reports = reportsQ.data?.reports ?? [];
  const total = reportsQ.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  /** Another page of the list, keeping the status shown. */
  const goToPage = (target: number, replace = false) => {
    const next = new URLSearchParams(params);
    if (target > 1) next.set("page", String(target));
    else next.delete("page");
    setParams(next, { replace });
  };
  // Resolving the last report of the last page leaves that page empty: go back to the last page that has some
  const lastPage = reportsQ.isSuccess ? Math.max(1, Math.ceil(total / PAGE_SIZE)) : null;
  useEffect(() => {
    if (lastPage !== null && page > lastPage) goToPage(lastPage, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastPage, page]);

  // Grouped by chapter (a page taken out of its chapter has none), in the order the server gives
  const groups: { key: string; title: string; reports: LineReport[] }[] = [];
  for (const report of reports) {
    const key = report.chapter_id === null ? "none" : String(report.chapter_id);
    const last = groups[groups.length - 1];
    if (last?.key === key) last.reports.push(report);
    else groups.push({ key, title: report.chapter_id === null ? "Not in a chapter" : `${report.series_title} · ${report.chapter_title}`, reports: [report] });
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-800 px-4 py-3">
        <Link to="/studio" className="text-gray-400 hover:text-gray-50" title="Back to the Studio">
          <ArrowLeft size={18} />
        </Link>
        <Flag size={16} className="text-gray-400" />
        <h1 className="text-base font-semibold">Reported lines</h1>
        <div className="flex rounded-lg border border-gray-800 bg-gray-900 p-0.5">
          {STATUSES.map((entry) => (
            <button
              key={entry.value}
              onClick={() => setParams(entry.value === "open" ? {} : { status: entry.value }, { replace: true })}
              aria-pressed={status === entry.value}
              className={`rounded-md px-2.5 py-1 text-xs ${status === entry.value ? "bg-gray-700 text-gray-50" : "text-gray-400 hover:text-gray-50"}`}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-gray-500">
          {total > 0 ? `${(page - 1) * PAGE_SIZE + 1}–${(page - 1) * PAGE_SIZE + reports.length} of ${total}` : "none"} · {reportsQ.data?.open ?? 0} open
        </span>
        {(pages > 1 || page > 1) && (
          <div className="ml-auto flex items-center gap-1 text-xs">
            <button onClick={() => goToPage(page - 1)} disabled={page <= 1} className="rounded-md px-2 py-1 text-gray-300 hover:bg-gray-800 disabled:opacity-40">← Previous</button>
            <span className="text-gray-500 tabular-nums">{page} / {pages}</span>
            <button onClick={() => goToPage(page + 1)} disabled={page >= pages} className="rounded-md px-2 py-1 text-gray-300 hover:bg-gray-800 disabled:opacity-40">Next →</button>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto hud-clear px-4 py-3">
        {reportsQ.isLoading ? (
          <Loader2 className="animate-spin text-gray-500" />
        ) : reportsQ.error ? (
          <p className="text-sm text-red-400">{reportsQ.error.message}</p>
        ) : groups.length === 0 ? (
          <p className="text-sm text-gray-500">{status === "open" ? "Nobody has reported a line that is still open." : "No reports."}</p>
        ) : (
          <div className="space-y-5">
            {groups.map((group) => (
              <section key={group.key}>
                <h2 className="mb-1.5 text-xs font-medium text-gray-400">{group.title}</h2>
                <ul className="divide-y divide-gray-800/70 rounded-lg border border-gray-800">
                  {group.reports.map((report) => (
                    <ReportRow key={report.id} report={report} onOpen={() => navigate(`/studio/pages/${report.page_id}?block=${report.block}`)} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** A page's open reports in the editor, a list page at a time, with the count of them all. */
export function PageReportsList({ pageId, onSelect }: { pageId: string; onSelect: (blockId: number) => void }) {
  // A page of the list at a time, each asked for by where it starts, and added below the ones already here; a page
  // that fails to come leaves those as they were
  const reportsQ = useInfiniteQuery({
    queryKey: ["reports", "page", pageId],
    queryFn: ({ pageParam }) => listReports({ page_id: pageId, offset: pageParam, limit: PAGE_SIZE }),
    initialPageParam: 0,
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((sum, part) => sum + part.reports.length, 0);
      return last.reports.length > 0 && loaded < last.total ? loaded : undefined;
    },
  });
  const parts = reportsQ.data?.pages ?? [];
  // One that moved between pages while they were fetched is shown once
  const reports = [...new Map(parts.flatMap((part) => part.reports).map((report) => [report.id, report])).values()];
  const total = parts[parts.length - 1]?.total ?? 0;
  if (total === 0) return null;
  return (
    <div className="rounded-lg border border-amber-800/60">
      <div className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-amber-300">
        <Flag size={12} /> {total} line{total === 1 ? "" : "s"} reported by readers
      </div>
      <ul className="divide-y divide-gray-800/70 border-t border-amber-800/40">
        {reports.map((report) => <ReportRow key={report.id} report={report} onOpen={() => onSelect(report.block)} />)}
      </ul>
      {reportsQ.isFetchNextPageError && <p className="border-t border-amber-800/40 px-3 py-1.5 text-xs text-red-400">{reportsQ.error?.message}</p>}
      {reportsQ.hasNextPage && (
        <button
          onClick={() => void reportsQ.fetchNextPage()}
          disabled={reportsQ.isFetchingNextPage}
          className="w-full border-t border-amber-800/40 px-3 py-1.5 text-left text-xs text-gray-400 hover:bg-gray-900 disabled:opacity-50"
        >
          Show more ({Math.max(0, total - reports.length)} not shown)
        </button>
      )}
    </div>
  );
}

/** One report: the line as the reader saw it, their note, and resolving it. Used here and in the page editor. */
export function ReportRow({ report, onOpen }: { report: LineReport; onOpen: () => void }) {
  const qc = useQueryClient();
  const statusM = useMutation({
    mutationFn: (status: "open" | "resolved") => setReportStatus(report.id, status),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["reports"] }),
    onError: (error: Error) => toast.error(error.message),
  });
  const resolved = report.status === "resolved";
  return (
    <li className="flex items-start gap-3 px-3 py-2">
      <button onClick={onOpen} className="min-w-0 flex-1 text-left" title="Open the page on this block">
        <div className="flex flex-wrap items-baseline gap-x-3 text-xs text-gray-500">
          <span>Block #{report.block} · line {report.place} · revision {report.revision}</span>
          <span>{report.reported_by ?? "a deleted account"}, {when(report.created_at)}</span>
          {resolved && report.resolved_by && <span className="text-emerald-400/80">resolved by {report.resolved_by}</span>}
        </div>
        <p lang="ja" className="mt-0.5 text-sm text-gray-100">{report.ja}</p>
        <p lang="en" className="text-sm text-gray-400">{report.en ?? <i>not translated</i>}</p>
        {report.note && <p className="mt-1 rounded bg-amber-900/20 px-2 py-1 text-sm text-amber-200">“{report.note}”</p>}
      </button>
      <button
        onClick={() => statusM.mutate(resolved ? "open" : "resolved")}
        disabled={statusM.isPending}
        className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50"
        title={resolved ? "Open it again" : "Dealt with: take it off the open list"}
      >
        {resolved ? <RotateCcw size={12} /> : <Check size={12} />} {resolved ? "Reopen" : "Resolve"}
      </button>
    </li>
  );
}
