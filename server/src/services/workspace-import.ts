/**
 * Appending uploaded images to a Studio workspace. The extension downloads a chapter's images itself and uploads them
 * in batches, each batch saying where it starts (`startIndex`), so a batch retried after a dropped connection skips the
 * positions that already hold a page instead of adding them twice.
 */
import { childLogger } from "@/lib/logger";
import { withWorkspaceLock } from "@/queue/page-queue";
import { baseName, MAX_PAGES_PER_IMPORT, storePageImage, type ImportSource } from "@/services/chapter-import";
import { MAX_IMAGE_BYTES } from "@/services/page-jobs";
import { NO_PAGE_FILES, normalisePagePath, PAGE_ARCHIVE_GLOBS, pickPageFiles } from "@/shared/page-files";
import { PageStore } from "@/stores/page-store";
import { WorkspaceStore } from "@/stores/workspace-store";

const log = childLogger("workspace-import");

/** One uploaded image and, when the uploader knows it, the URL it came from. */
export interface WorkspaceUpload extends ImportSource {
  source?: string;
}

export interface WorkspaceImportReport {
  /** Pages stored by this call, with their 0-based position in the workspace. */
  pages: { id: string; name: string; index: number }[];
  /** Positions that already held a page (an earlier attempt of the same batch), left as they were. */
  existing: number[];
  /** Images refused, with why. */
  skipped: { name: string; index: number; reason: string }[];
}

/**
 * Stores `uploads` as the workspace's pages at positions `startIndex`, `startIndex + 1`, … in that order. A page's
 * `sortOrder` is its position + 1, as chapter pages count from 1.
 */
export function importIntoWorkspace(workspaceId: number, startIndex: number, uploads: readonly WorkspaceUpload[]): Promise<WorkspaceImportReport> {
  return withWorkspaceLock(workspaceId, async () => {
    const report: WorkspaceImportReport = { pages: [], existing: [], skipped: [] };
    const taken = await WorkspaceStore.takenPositions(workspaceId, uploads.map((_, offset) => startIndex + offset + 1));
    let total = await WorkspaceStore.pageCount(workspaceId);

    for (const [offset, upload] of uploads.entries()) {
      const index = startIndex + offset;
      if (taken.has(index + 1)) {
        report.existing.push(index);
        continue;
      }
      if (total >= MAX_PAGES_PER_IMPORT) {
        report.skipped.push({ name: upload.name, index, reason: `a workspace holds at most ${MAX_PAGES_PER_IMPORT} pages` });
        continue;
      }
      if (upload.bytes.byteLength > MAX_IMAGE_BYTES) {
        report.skipped.push({ name: upload.name, index, reason: "image too large (max 15 MB)" });
        continue;
      }
      const name = baseName(upload.name);
      const page = await storePageImage(upload, (imageHash) =>
        PageStore.createInWorkspace(imageHash, upload.source ?? "import", workspaceId, index + 1, name));
      if (!page) {
        report.skipped.push({ name: upload.name, index, reason: "not an image, or it could not be stored" });
        continue;
      }
      total++;
      report.pages.push({ id: page.id, name, index });
    }

    if (report.pages.length > 0) await WorkspaceStore.touch(workspaceId);
    log.info({ workspaceId, startIndex, imported: report.pages.length, existing: report.existing.length, skipped: report.skipped.length }, "Imported pages into workspace");
    return report;
  });
}

/** What an archive gave, beside the import's own report: the folder its pages were read from, and what was left. */
export interface ArchiveImportReport extends WorkspaceImportReport {
  folder: string | null;
  left: number;
}

/** Why an archive gave no pages at all; the route answers it with 422. */
export class ArchiveRefused extends Error {}

/** What one archive may expand to in memory: Bun reads its entries whole, and can't say their size before it does. */
const MAX_EXPANDED_BYTES = 1024 * 1024 * 1024;

/** Archives are read one at a time, so two large ones can't be held in memory together. */
let archiveTurn: Promise<unknown> = Promise.resolve();

/** Runs `task` after every archive read before it, whatever became of them. */
function inArchiveTurn<T>(task: () => Promise<T>): Promise<T> {
  const run = archiveTurn.then(task, task);
  // The queue's tail keeps nothing of the task's answer (its images), only that it is over
  archiveTurn = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Reads the images an archive may give pages from: at its top and one folder down (`PAGE_ARCHIVE_GLOBS`), by their
 * paths as the rule reads them. Nothing else is inflated. Refused when they expand past {@link MAX_EXPANDED_BYTES}.
 */
async function archiveImages(archive: ImportSource): Promise<Map<string, File>> {
  let entries: Map<string, File>;
  try {
    entries = await new Bun.Archive(archive.bytes).files(PAGE_ARCHIVE_GLOBS);
  } catch (err) {
    log.warn({ err, archive: archive.name }, "Archive could not be read");
    throw new ArchiveRefused("that isn't an archive this server can read (zip, or tar, maybe gzipped)");
  }
  let expanded = 0;
  for (const file of entries.values()) expanded += file.size;
  if (expanded > MAX_EXPANDED_BYTES) throw new ArchiveRefused("its images expand past 1 GB; split it into smaller archives");
  // Keyed as the rule reads paths: some tar tools write "./" before every name, and Bun keeps it
  return new Map([...entries].map(([path, file]) => [normalisePagePath(path), file]));
}

/**
 * Stores the pages of a zip or tar archive (a tar maybe gzipped; Bun tells them apart) at positions from `startIndex`,
 * as {@link importIntoWorkspace} does with uploads. Only images at the top and one folder down are read out of it,
 * which is all {@link pickPageFiles} looks at, so a deep archive isn't inflated for pages that would be left anyway.
 * The same archive sent again at the same start lands on the same positions, which a retry skips.
 */
export async function importArchiveIntoWorkspace(workspaceId: number, startIndex: number, archive: ImportSource): Promise<ArchiveImportReport> {
  // Read and stored in the same turn: the images stay in memory until they are stored, and the next archive mustn't be
  // read out beside them
  return inArchiveTurn(async () => {
    const images = await archiveImages(archive);
    const picked = pickPageFiles([...images.keys()]);
    if (picked.pages.length === 0) throw new ArchiveRefused(`the archive has ${NO_PAGE_FILES}`);
    const uploads: WorkspaceUpload[] = [];
    for (const path of picked.pages) {
      const file = images.get(path);
      if (file) uploads.push({ name: path, bytes: new Uint8Array(await file.arrayBuffer()) });
    }
    const report = await importIntoWorkspace(workspaceId, startIndex, uploads);
    return { ...report, folder: picked.folder, left: picked.left };
  });
}
