import { Fragment, useEffect, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Languages, Loader2, RefreshCw, Search, Trash2, X } from "lucide-react";
import { countScans, deleteScan, deleteScans, listScans, translateScan, type RegionScan } from "../api";
import { useAuth } from "../auth/AuthProvider";
import { useConfirm } from "./ConfirmDialog";
import { toast } from "./Toast";
import { ExplainPanel } from "./ExplainPanel";
import { ListError } from "./ListError";
import { when } from "../lib/format";
import { fieldClass } from "../lib/styles";

const PAGE_SIZE = 50;
/** How long typing has to pause before the list is searched: long enough not to ask at every key. */
const SEARCH_PAUSE_MS = 300;

const scansWord = (n: number): string => `${n} scan${n === 1 ? "" : "s"}`;

/** How the scan ran: through a tool's key, or from a signed-in browser. */
function Origin({ scan }: { scan: RegionScan }) {
  return (
    <span className="rounded bg-gray-900 px-1.5 py-0.5 text-[11px] text-gray-400">
      {scan.via_key ? "key" : "browser"}
    </span>
  );
}

/**
 * The region scans the extension and the desktop app sent here: who ran each one, and what came back.
 * `userId` pins the list to one account; without it an admin sees everyone.
 */
export function ScanList({ userId, showWho }: { userId?: number; showWho?: boolean }) {
  const [term, setTerm] = useState("");
  const [search, setSearch] = useState("");
  /** The scan whose words are being explained, under its row. */
  const [explaining, setExplaining] = useState<number | null>(null);
  /** The rows ticked for "Delete selected", by id. */
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const confirm = useConfirm();
  const qc = useQueryClient();
  const { account } = useAuth();
  /**
   * Whether a scan is this account's own. Only those can be translated here: the server writes a translation to the
   * asker's own scan alone, so an admin translating somebody else's would change nothing in the list.
   */
  const mine = (scan: RegionScan): boolean => account !== null && scan.user_id === account.id;

  const translateM = useMutation({
    mutationFn: ({ scan, fresh }: { scan: RegionScan; fresh: boolean }) => translateScan(scan, fresh),
    // The server answers 200 even when nothing reached the scan: an empty translation isn't kept, and a failed write
    // is only logged there, so both are said here rather than left as a row that didn't change
    onSuccess: ({ translation, scan_saved }) => {
      if (!translation.trim()) toast.error("Not translated: the translator gave back nothing for this text");
      else if (scan_saved === false) toast.error("Translated, but the translation couldn't be saved to the scan");
      return qc.invalidateQueries({ queryKey: ["scans"] });
    },
    onError: (err) => toast.error(`Not translated: ${err.message}`),
  });
  const translating = (scan: RegionScan): boolean => translateM.isPending && translateM.variables?.scan.id === scan.id;

  // Whatever went, the list is read again, and nothing gone stays ticked
  const afterDelete = (deleted: number) => {
    setSelected(new Set());
    toast.success(`Deleted ${scansWord(deleted)}`);
    return qc.invalidateQueries({ queryKey: ["scans"] });
  };
  const deleteOneM = useMutation({ mutationFn: deleteScan, onSuccess: ({ deleted }) => afterDelete(deleted) });
  // A failure part-way through a large selection still deleted some: the list is read again either way
  const deleteManyM = useMutation({
    mutationFn: deleteScans,
    onSuccess: ({ deleted }) => afterDelete(deleted),
    onError: () => void qc.invalidateQueries({ queryKey: ["scans"] }),
  });
  const deleting = deleteOneM.isPending || deleteManyM.isPending;
  const deleteError = deleteOneM.error ?? deleteManyM.error;

  // Searched as somebody types, once they pause, rather than at a button
  useEffect(() => {
    const wanted = term.trim();
    if (wanted === search) return;
    const timer = setTimeout(() => setSearch(wanted), SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [term, search]);

  const scansQ = useInfiniteQuery({
    queryKey: ["scans", userId ?? "all", search],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => listScans({
      ...(userId !== undefined ? { user: userId } : {}),
      ...(search ? { q: search } : {}),
      ...(pageParam !== undefined ? { beforeId: pageParam } : {}),
      limit: PAGE_SIZE,
    }),
    // A short page is the end of the list; otherwise carry on below the last row
    getNextPageParam: (last) => (last.length < PAGE_SIZE ? undefined : last[last.length - 1]?.id),
  });

  const scans = scansQ.data?.pages.flat() ?? [];
  // Ticked rows a new search no longer shows aren't deleted unseen
  const shownSelected = scans.filter((scan) => selected.has(scan.id)).map((scan) => scan.id);
  const allTicked = scans.length > 0 && shownSelected.length === scans.length;
  const toggle = (id: number) => setSelected((now) => {
    const next = new Set(now);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const deleteOne = async (scan: RegionScan) => {
    const ok = await confirm({
      title: "Delete this scan?",
      message: `「${scan.source_text.slice(0, 40)}${scan.source_text.length > 40 ? "…" : ""}」 goes from the log for good.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (ok) {
      // Only the latest delete's failure is worth showing
      deleteManyM.reset();
      deleteOneM.mutate(scan.id);
    }
  };
  const deleteSelected = async () => {
    const ok = await confirm({
      title: `Delete ${scansWord(shownSelected.length)}?`,
      message: "The ticked scans go from the log for good.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (ok) {
      deleteOneM.reset();
      deleteManyM.mutate({ ids: shownSelected });
    }
  };
  const deleteMatching = async () => {
    const filter = { ...(userId !== undefined ? { user: userId } : {}), ...(search ? { q: search } : {}) };
    // Counted over every page, not only those loaded: it is what the server will delete
    let count: number;
    try {
      count = (await countScans(filter)).count;
    } catch (err) {
      toast.error(`Couldn't count the scans: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (count === 0) return;
    const ok = await confirm({
      title: search ? `Delete ${scansWord(count)} matching “${search}”?` : `Delete all ${scansWord(count)}?`,
      message: search
        ? "Every scan this search finds goes from the log for good, not only those on screen."
        : userId === undefined && showWho
          ? "Everyone's scans go from the log for good."
          : "Every scan in the log goes for good.",
      confirmLabel: search ? "Delete matching" : "Delete all",
      danger: true,
    });
    if (ok) {
      deleteOneM.reset();
      deleteManyM.mutate({ matching: filter });
    }
  };

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1 md:max-w-sm">
          <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-gray-500" />
          <input
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            type="search"
            placeholder="Search the text or its translation"
            aria-label="Search scans"
            className={`${fieldClass} w-full pl-8`}
          />
          {term && (
            <button
              type="button"
              onClick={() => {
                setTerm("");
                setSearch("");
              }}
              aria-label="Clear the search"
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-gray-500 hover:text-gray-50"
            >
              <X size={13} />
            </button>
          )}
        </div>
        {(scansQ.isFetching || deleting) && <Loader2 size={14} className="animate-spin text-gray-500" />}
        <span className="ml-auto flex gap-2">
          {shownSelected.length > 0 && (
            <button
              type="button"
              onClick={() => void deleteSelected()}
              disabled={deleting}
              className="flex items-center gap-1.5 rounded-lg bg-red-600/80 px-3 py-1.5 text-sm text-white hover:bg-red-600 disabled:opacity-50"
            >
              <Trash2 size={13} aria-hidden /> Delete selected ({shownSelected.length})
            </button>
          )}
          {scans.length > 0 && (
            <button
              type="button"
              onClick={() => void deleteMatching()}
              disabled={deleting}
              className="flex items-center gap-1.5 rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800 disabled:opacity-50"
            >
              <Trash2 size={13} aria-hidden /> {search ? "Delete all matching" : "Delete all"}
            </button>
          )}
        </span>
      </div>
      {deleteError && <p className="mb-2 text-sm text-red-400">{deleteError.message}</p>}

      {scansQ.isError ? (
        <ListError error={scansQ.error} onRetry={() => void scansQ.refetch()} />
      ) : scansQ.isLoading ? (
        <Loader2 size={16} className="animate-spin text-gray-500" />
      ) : scans.length === 0 ? (
        <p className="text-sm text-gray-500">
          {search ? "No scan matches that." : "No scans yet. They appear here as the extension or the desktop app sends them."}
        </p>
      ) : (
        <>
          <div className="overflow-x-auto rounded-lg border border-gray-800">
            <table className="w-full text-sm">
              <thead className="bg-gray-900 text-left text-xs text-gray-400">
                <tr>
                  <th className="w-8 px-3 py-2">
                    <input
                      type="checkbox"
                      checked={allTicked}
                      onChange={() => setSelected(allTicked ? new Set() : new Set(scans.map((scan) => scan.id)))}
                      aria-label={allTicked ? "Untick every scan shown" : "Tick every scan shown"}
                    />
                  </th>
                  <th className="px-3 py-2 font-medium whitespace-nowrap">When</th>
                  {showWho && <th className="px-3 py-2 font-medium">Who</th>}
                  <th className="px-3 py-2 font-medium">Text</th>
                  <th className="px-3 py-2 font-medium">Translation</th>
                  <th className="px-3 py-2 font-medium whitespace-nowrap">Engine</th>
                  <th className="px-3 py-2 text-right font-medium whitespace-nowrap">Took</th>
                  <th className="w-8 px-3 py-2"><span className="sr-only">Delete</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800 bg-gray-950">
                {scans.map((scan) => (
                  <Fragment key={scan.id}>
                  <tr className="align-top">
                    <td className="px-3 py-2">
                      <input type="checkbox" checked={selected.has(scan.id)} onChange={() => toggle(scan.id)} aria-label="Tick this scan" />
                    </td>
                    <td className="px-3 py-2 text-xs whitespace-nowrap text-gray-500">{when(scan.created_at)}</td>
                    {showWho && (
                      <td className="px-3 py-2 whitespace-nowrap">
                        <span className="text-gray-300">{scan.username}</span> <Origin scan={scan} />
                      </td>
                    )}
                    <td className="max-w-md px-3 py-2 text-gray-200">
                      {scan.source_text || <span className="text-gray-600">nothing read</span>}
                      {scan.source_text.trim() && (
                        <button
                          type="button"
                          onClick={() => setExplaining(explaining === scan.id ? null : scan.id)}
                          aria-expanded={explaining === scan.id}
                          className="mt-1 flex items-center gap-1 text-xs text-gray-500 hover:text-gray-200"
                        >
                          <BookOpen size={12} aria-hidden /> {explaining === scan.id ? "Hide the words" : "Explain"}
                        </button>
                      )}
                    </td>
                    <td className="max-w-md px-3 py-2 text-gray-400">
                      {scan.translated_text ?? <span className="text-gray-600">—</span>}
                      {mine(scan) && scan.source_text.trim() && (
                        <button
                          type="button"
                          onClick={() => translateM.mutate({ scan, fresh: scan.translated_text !== null })}
                          disabled={translateM.isPending}
                          className="mt-1 flex items-center gap-1 text-xs text-gray-500 hover:text-gray-200 disabled:opacity-50"
                        >
                          {translating(scan) ? (
                            <Loader2 size={12} className="animate-spin" aria-hidden />
                          ) : scan.translated_text !== null ? (
                            <RefreshCw size={12} aria-hidden />
                          ) : (
                            <Languages size={12} aria-hidden />
                          )}
                          {translating(scan) ? "Translating…" : scan.translated_text !== null ? "Translate again" : "Translate"}
                        </button>
                      )}
                    </td>
                    <td className="px-3 py-2 text-xs whitespace-nowrap text-gray-500">{scan.translate_engine}</td>
                    <td className="px-3 py-2 text-right text-xs whitespace-nowrap text-gray-500">{scan.elapsed_ms} ms</td>
                    <td className="px-3 py-2">
                      <button
                        type="button"
                        onClick={() => void deleteOne(scan)}
                        disabled={deleting}
                        title="Delete this scan"
                        aria-label="Delete this scan"
                        className="rounded p-1 text-gray-500 hover:bg-gray-800 hover:text-red-400 disabled:opacity-50"
                      >
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                  {explaining === scan.id && (
                    <tr>
                      <td colSpan={showWho ? 8 : 7} className="px-3 pb-3">
                        <ExplainPanel text={scan.source_text} />
                      </td>
                    </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>

          {scansQ.hasNextPage && (
            <button
              onClick={() => void scansQ.fetchNextPage()}
              disabled={scansQ.isFetchingNextPage}
              className="mt-3 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-50"
            >
              {scansQ.isFetchingNextPage ? <Loader2 size={14} className="animate-spin" /> : "Show older"}
            </button>
          )}
        </>
      )}
    </div>
  );
}
