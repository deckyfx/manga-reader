import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { FolderOpen, ImageUp, Link2, Loader2 } from "lucide-react";
import { createPage, createWorkspace, importWorkspacePageUrls, renameWorkspace, uploadWorkspaceArchive, uploadWorkspacePages } from "../api";
import { usePageJobEvents } from "../hooks/usePageJobEvents";
import { pickFromDrop, pickFromFiles, pickFromFolderInput, pickCount, type PagePick } from "../lib/page-picks";
import { splitUrls } from "./AddPageUrlsDialog";
import { useConfirm } from "./ConfirmDialog";
import { JobProgress } from "./JobProgress";
import { Modal } from "./Modal";
import { SeriesSelect } from "./SeriesSelect";
import { SfxLevelSelect } from "./SfxLevelSelect";
import { Toggle } from "./Toggle";
import type { SfxLevel } from "../../src/shared/sfx-level";

/** Addresses downloaded in one request: the server's limit. */
const MAX_URLS = 50;
/** Files sent in one request, and their size together, so one request never outgrows what the server accepts. */
const BATCH_FILES = 20;
const BATCH_BYTES = 64 * 1024 * 1024;

type Source = "files" | "addresses";

/** One import's answer, in the terms every kind of source shares. */
export interface AddReport {
  imported: number;
  skipped: { name: string; reason: string }[];
  /** What the source said beside the pages (the folder an archive's came from, files it left out). */
  note: string | null;
}

/**
 * Runs one import into a workspace in its turn. `send` gets the workspace and the first position to fill, and answers
 * with the workspace's next free position. `resend` says this is the pick sent last time, which goes back to the
 * positions it went to then, so what landed is skipped rather than added twice.
 */
export type Placer = <T extends { next: number }>(resend: boolean, send: (workspaceId: number, start: number, note: (next: number) => void) => Promise<T>) => Promise<T>;

/**
 * Where the pages go. From the Studio, one image or address is a page of its own, translated at once, and more become
 * a new workspace, named here. From a workspace they are added to it, after its pages, and nothing is asked.
 */
export type PagesTarget = { kind: "studio" } | { kind: "workspace"; name: string; place: Placer };

/** Reads a file as a data URL (the server accepts base64 with or without the prefix). */
function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("could not read the file"));
    reader.readAsDataURL(file);
  });
}

/** A name for a workspace made from addresses: the folder they share, else the day. */
export function workspaceNameFromUrls(urls: readonly string[]): string {
  try {
    const first = urls[0];
    if (first) {
      const folder = new URL(first).pathname.split("/").filter(Boolean).at(-2);
      if (folder) return decodeURIComponent(folder).slice(0, 80);
    }
  } catch {
    // Not an address a folder can be read out of; the date will do
  }
  return `Imported ${new Date().toLocaleDateString()}`;
}

/** Cuts files into requests of at most {@link BATCH_FILES} files and {@link BATCH_BYTES} together (a bigger file goes alone). */
function batches(files: readonly File[]): File[][] {
  const out: File[][] = [];
  let current: File[] = [];
  let bytes = 0;
  for (const file of files) {
    if (current.length > 0 && (current.length >= BATCH_FILES || bytes + file.size > BATCH_BYTES)) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(file);
    bytes += file.size;
  }
  if (current.length > 0) out.push(current);
  return out;
}

/**
 * Adding pages, from files (images, a zip or tar archive, or a folder) or from image addresses. A folder and an
 * archive give the images at their top, or directly inside their one folder; nothing deeper.
 */
export function AddPagesDialog({
  target,
  onClose,
  onPage,
  onWorkspace,
  onAdded,
}: {
  target: PagesTarget;
  /** Closed, with the workspace made from the Studio if one was (its pages may have partly landed). */
  onClose: (madeWorkspace: number | null) => void;
  /** From the Studio: the one page made, once it is translated (or was already). */
  onPage?: (pageId: string) => void;
  /** From the Studio: the workspace made, once every page of it has landed. */
  onWorkspace?: (workspaceId: number) => void;
  /** From a workspace: pages were added (a report with failures stays open; this is called either way). */
  onAdded?: (report: AddReport) => void;
}) {
  const [source, setSource] = useState<Source>("files");
  const [pick, setPick] = useState<PagePick | null>(null);
  const [pickProblem, setPickProblem] = useState<string | null>(null);
  const [text, setText] = useState("");
  /** The name typed for the new workspace, or null while the suggestion from the pick stands. */
  const [typedName, setTypedName] = useState<string | null>(null);
  /** The series a new workspace is translated for, so its pages get that series' notes, characters and glossary. */
  const [seriesId, setSeriesId] = useState<number | null>(null);
  /** A new series is being named or made: the workspace waits for it, or it would be made without. */
  const [makingSeries, setMakingSeries] = useState(false);
  const [sfxLevel, setSfxLevel] = useState<SfxLevel | "">("");
  const [force, setForce] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const confirm = useConfirm();
  /** What was sent last (the pick, or the address text), so the same again is known for a resend. */
  const lastSent = useRef<PagePick | string | null>(null);
  /**
   * The workspace the Studio made, with the pick it was made for: only that pick, sent again, goes back into it (at 0,
   * where it started). Set once the workspace exists, so a pick whose workspace failed to be made never borrows another's.
   */
  const made = useRef<{ sent: PagePick | string; id: number; series: number | null } | null>(null);
  /** Which choice of files is the latest: a folder still being read when another is chosen is dropped when it's done. */
  const pickSeq = useRef(0);
  const [reading, setReading] = useState(false);
  /** Set when the dialog closes, so a long upload stops after the request it is in. */
  const closed = useRef(false);
  // Taken away without Close (its workspace left for another): the same, with nothing told to anyone. Open again at
  // each setup, since React's development mode sets it up, takes it down and sets it up again
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);

  const studio = target.kind === "studio";
  const { urls, rejected, duplicates } = splitUrls(text);
  const count = source === "files" ? (pick ? pickCount(pick) : 0) : urls.length;
  // One page from the Studio is a page of its own, translated now; an archive is always a batch, whatever it holds
  const single = studio && count === 1 && (source === "addresses" || pick?.kind === "images");
  const suggestedName = source === "files" ? (pick?.name ?? "") : urls.length > 0 ? workspaceNameFromUrls(urls) : "";
  const name = (typedName ?? suggestedName).trim();
  const needsName = studio && !single;
  const tooManyUrls = source === "addresses" && urls.length > MAX_URLS;

  const job = usePageJobEvents(jobId, (outcome) => {
    if (outcome === "done" && jobId) onPage?.(jobId);
  });
  const translating = jobId !== null && (job.status === "idle" || job.status === "running");

  /** The Studio's placer for `sent`: a new workspace for a new pick, the one it made before for the same pick again. */
  const studioPlace = (sent: PagePick | string): Placer => async (resend, send) => {
    const reuse = resend && made.current?.sent === sent ? made.current.id : null;
    // The same pick again goes back into its workspace, with the series chosen now: always said, since an earlier
    // answer may have been lost with the series saved all the same
    if (reuse !== null) await renameWorkspace(reuse, { series_id: seriesId });
    const workspaceId = reuse ?? (await createWorkspace({ name, series_id: seriesId })).id;
    made.current = { sent, id: workspaceId, series: seriesId };
    return send(workspaceId, 0, () => {});
  };

  const addM = useMutation({
    mutationFn: async (): Promise<AddReport> => {
      const sending: PagePick | string | null = source === "files" ? pick : text;
      const resend = sending !== null && sending === lastSent.current;
      // Recorded as it goes, not when it answers: a send that fails part-way has stored what it got through, so only
      // the same pick again may go back to the same positions
      lastSent.current = sending;
      const place: Placer = target.kind === "workspace" ? target.place : studioPlace(sending ?? "");
      if (source === "addresses") {
        return place(resend, async (workspaceId, start) => {
          const answer = await importWorkspacePageUrls(workspaceId, urls, start);
          return {
            next: answer.workspace.next_index,
            imported: answer.imported,
            skipped: answer.skipped.map((entry) => ({ name: entry.name, reason: entry.reason })),
            note: null,
          };
        });
      }
      if (!pick) throw new Error("choose files first");
      if (pick.kind === "archive") {
        return place(resend, async (workspaceId, start) => {
          const answer = await uploadWorkspaceArchive(workspaceId, pick.file, start);
          const parts = [answer.folder ? `read from its folder “${answer.folder}”` : null, answer.left > 0 ? `${answer.left} image${answer.left === 1 ? "" : "s"} left out (beside its pages, in a folder not read)` : null];
          return { next: answer.workspace.next_index, imported: answer.imported, skipped: answer.skipped, note: parts.filter(Boolean).join("; ") || null };
        });
      }
      const files = pick.files;
      return place(resend, async (workspaceId, start, note) => {
        const report = { next: start, imported: 0, skipped: [] as AddReport["skipped"], note: pick.kind === "folder" && pick.left > 0 ? `${pick.left} file${pick.left === 1 ? "" : "s"} in the folder left out (not images, or deeper)` : null };
        let offset = 0;
        setProgress({ done: 0, total: files.length });
        for (const batch of batches(files)) {
          // Closed: what is sent so far stays, and the same pick sent again fills in the rest
          if (closed.current) break;
          const answer = await uploadWorkspacePages(workspaceId, batch, start + offset);
          offset += batch.length;
          report.next = answer.workspace.next_index;
          // Recorded at once: a later request that fails must not leave the next pick starting on these pages
          note(answer.workspace.next_index);
          report.imported += answer.imported;
          report.skipped.push(...answer.skipped);
          setProgress({ done: offset, total: files.length });
        }
        return report;
      });
    },
    onSettled: () => setProgress(null),
    onSuccess: (report) => {
      // Closed while it went: what landed stays, but this is no finished import to report or open
      if (closed.current) return;
      onAdded?.(report);
      if (report.skipped.length > 0) return;
      if (studio && made.current !== null) onWorkspace?.(made.current.id);
      else close();
    },
  });

  /** One page from the Studio: made and translated at once, as a page of the Inbox. */
  const translateM = useMutation({
    mutationFn: async () => {
      if (force) {
        // Which page the image belongs to is only known once it is sent, so this can't say whether there are edits to lose
        const confirmed = await confirm({
          title: "Start over if this image is already in the Studio?",
          message: "Its page runs again from the original image: regions you drew, text you edited and lettering styles are replaced by what the run finds.",
          confirmLabel: "Start over",
          danger: true,
        });
        if (!confirmed) return;
      }
      // A failed page sent again is the same job: let go of the old one's events first, so the new run is followed
      setJobId(null);
      const options = { force, ...(sfxLevel ? { sfx_level: sfxLevel } : {}) };
      const image = pick?.kind === "images" ? pick.files[0] : undefined;
      const body = source === "files" && image ? { image: await fileToDataUrl(image), ...options } : { url: urls[0] ?? "", ...options };
      const { job_id, cached } = await createPage(body);
      // Already translated with these options: nothing to wait for
      if (cached) onPage?.(job_id);
      else setJobId(job_id);
    },
  });

  const busy = addM.isPending || translateM.isPending || translating;
  const report = addM.data;
  const error = addM.error ?? translateM.error;
  const canSubmit = !busy && !reading && !(needsName && makingSeries) && count !== 0 && !tooManyUrls && (!needsName || name !== "") && !(source === "files" && pick === null);

  const close = () => {
    closed.current = true;
    onClose(made.current?.id ?? null);
  };

  const choose = (result: ReturnType<typeof pickFromFiles>) => {
    // Any choice made now is the latest, and outdates a folder still being read
    pickSeq.current++;
    setReading(false);
    if ("problem" in result) {
      setPick(null);
      setPickProblem(result.problem);
    } else {
      setPick(result);
      setPickProblem(null);
    }
  };

  const tab = (value: Source, icon: ReactNode, label: string) => (
    <button
      type="button"
      onClick={() => setSource(value)}
      disabled={busy}
      aria-pressed={source === value}
      className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors disabled:opacity-50 ${
        source === value ? "bg-gray-800 font-medium text-gray-100" : "text-gray-400 hover:text-gray-100"
      }`}
    >
      {icon} {label}
    </button>
  );

  const submitLabel = single
    ? translating ? "Translating…" : "Translate"
    : count === null
      ? "Add the archive's pages"
      : studio
        ? `Make a workspace of ${count} page${count === 1 ? "" : "s"}`
        : `Add ${count} page${count === 1 ? "" : "s"}`;

  return (
    <Modal
      title={studio ? "Add pages" : `Add pages to “${target.name}”`}
      onClose={close}
      width="max-w-xl"
      footer={
        <>
          {error && <span className="mr-auto self-center text-xs text-red-400">{error.message}</span>}
          <button type="button" onClick={close} className="rounded-lg px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800">
            {report || translating ? "Close" : "Cancel"}
          </button>
          {studio && made.current !== null && (report !== undefined || addM.isError) && (
            <button type="button" onClick={() => made.current !== null && onWorkspace?.(made.current.id)} disabled={busy} className="rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-800 disabled:opacity-50">
              Open the workspace
            </button>
          )}
          <button
            type="button"
            onClick={() => (single ? translateM.mutate() : addM.mutate())}
            disabled={!canSubmit}
            className="flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {busy && <Loader2 size={14} className="animate-spin" />}
            {submitLabel}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex gap-1">
          {tab("files", <ImageUp size={14} />, "Files")}
          {tab("addresses", <Link2 size={14} />, "Addresses")}
        </div>

        {source === "files" ? (
          <div className="space-y-2">
            <div
              role="button"
              tabIndex={busy ? -1 : 0}
              onClick={() => !busy && fileRef.current?.click()}
              onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && !busy && (e.preventDefault(), fileRef.current?.click())}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                if (busy) return;
                // Read after the drop: a choice made meanwhile is the latest, and this one is dropped when it's done
                const seq = ++pickSeq.current;
                setReading(true);
                const settle = (result: ReturnType<typeof pickFromFiles>) => {
                  if (seq === pickSeq.current) choose(result);
                };
                void pickFromDrop(e.dataTransfer).then(settle, (err: unknown) => settle({ problem: err instanceof Error ? err.message : String(err) }));
              }}
              className={`flex h-32 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed px-4 text-center text-sm transition-colors ${
                dragOver ? "border-indigo-500 bg-indigo-500/10" : "border-gray-700 hover:border-gray-500"
              }`}
            >
              <ImageUp size={20} className="text-gray-500" />
              {reading
                ? <span className="flex items-center gap-1.5 text-gray-400"><Loader2 size={14} className="animate-spin" /> Reading the folder…</span>
                : pick ? <PickSummary pick={pick} /> : <span className="text-gray-400">Drop images, an archive or a folder, or click to choose files</span>}
              <input
                ref={fileRef}
                type="file"
                multiple
                accept="image/*,.zip,.cbz,.tar,.cbt,.tgz,.gz"
                hidden
                onChange={(e) => {
                  choose(pickFromFiles(Array.from(e.target.files ?? [])));
                  e.target.value = "";
                }}
              />
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => folderRef.current?.click()}
                disabled={busy}
                className="flex items-center gap-1.5 rounded-lg border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50"
              >
                <FolderOpen size={13} /> Choose a folder
              </button>
              <span className="text-xs text-gray-500">A folder or an archive gives the images at its top, or inside its one folder; nothing deeper.</span>
              <input
                ref={folderRef}
                type="file"
                hidden
                // Not in React's types, and the only way a file picker chooses a folder
                {...({ webkitdirectory: "" } as Record<string, string>)}
                onChange={(e) => {
                  choose(pickFromFolderInput(Array.from(e.target.files ?? [])));
                  e.target.value = "";
                }}
              />
            </div>
            {pickProblem && <p className="text-xs text-amber-400">Nothing to add: {pickProblem}.</p>}
          </div>
        ) : (
          <div className="space-y-2">
            <label className="block space-y-1">
              <span className="text-xs text-gray-400">One image address per line, in reading order</span>
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={6}
                disabled={busy}
                placeholder={"https://host.example/chapter/001.png\nhttps://host.example/chapter/002.png"}
                className="w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 font-mono text-xs text-gray-100 focus:border-indigo-500 focus:outline-none"
              />
            </label>
            {tooManyUrls && <p className="text-xs text-amber-400">{urls.length} addresses — {MAX_URLS} at a time is the limit. Split the list.</p>}
            {duplicates > 0 && <p className="text-xs text-gray-500">{duplicates} repeated address{duplicates === 1 ? "" : "es"} will be downloaded once.</p>}
            {rejected.length > 0 && (
              <p className="text-xs text-amber-400">
                Ignored {rejected.length} line{rejected.length === 1 ? "" : "s"} that {rejected.length === 1 ? "isn't" : "aren't"} a web address.
              </p>
            )}
          </div>
        )}

        {needsName && count !== 0 && (
          <label className="block space-y-1">
            <span className="text-xs text-gray-400">New workspace</span>
            <input
              value={typedName ?? suggestedName}
              onChange={(e) => setTypedName(e.target.value)}
              disabled={busy}
              maxLength={200}
              placeholder="Chapter 12"
              className="w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100 focus:border-indigo-500 focus:outline-none"
            />
          </label>
        )}
        {needsName && count !== 0 && (
          <div className="space-y-1">
            <label htmlFor="add-pages-series" className="block text-xs text-gray-400">Series</label>
            <SeriesSelect id="add-pages-series" value={seriesId} onChange={setSeriesId} disabled={busy} onMaking={setMakingSeries} />
            <span className="block text-xs text-gray-500">Its notes, characters and glossary are what these pages are translated with.</span>
          </div>
        )}
        {studio && !single && count !== 0 && (
          <p className="text-xs text-gray-500">More than one page becomes a workspace, opened once they are in: run it there.</p>
        )}

        {single && (
          <div className="flex flex-wrap items-center gap-4 text-sm text-gray-300">
            <SfxLevelSelect value={sfxLevel} onChange={setSfxLevel} disabled={busy} />
            <Toggle checked={force} onChange={setForce} title="Translate again even if this image was translated before">
              Run again if already translated
            </Toggle>
          </div>
        )}

        {jobId && <JobProgress job={job} />}
        {progress && <p className="text-xs text-gray-500">Sent {progress.done} of {progress.total}…</p>}
        {addM.isPending && source === "addresses" && <p className="text-xs text-gray-500">Downloading one at a time, so the host isn't hammered — this can take a moment.</p>}
        {addM.isError && <p className="text-xs text-amber-400">That stopped part-way. Sending the same again picks up where it left off — the pages already in keep their places.</p>}

        {report && (
          <div className="space-y-1 rounded-lg border border-gray-800 bg-gray-950 p-3 text-xs">
            <p className="text-gray-200">Added {report.imported} page{report.imported === 1 ? "" : "s"}{report.note ? ` (${report.note})` : ""}.</p>
            {report.skipped.length > 0 && (
              <>
                <ul className="space-y-0.5 text-amber-400">
                  {report.skipped.map((entry, i) => <li key={`${entry.name}-${i}`}>{entry.name}: {entry.reason}</li>)}
                </ul>
                <p className="text-gray-500">Sending the same again fills the gaps: the pages already in keep their places.</p>
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

/** What was picked, in a line. */
function PickSummary({ pick }: { pick: PagePick }) {
  const size = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (pick.kind === "archive") return <span className="max-w-full truncate text-gray-200">{pick.file.name} · {size(pick.file.size)}</span>;
  const bytes = pick.files.reduce((sum, file) => sum + file.size, 0);
  const [only] = pick.files;
  if (pick.files.length === 1 && only) return <span className="max-w-full truncate text-gray-200">{only.name} · {size(bytes)}</span>;
  return (
    <span className="max-w-full truncate text-gray-200">
      {pick.files.length} images{pick.kind === "folder" ? ` from “${pick.name}”` : ""} · {size(bytes)}
    </span>
  );
}
