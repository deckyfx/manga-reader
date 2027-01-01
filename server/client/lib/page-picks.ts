/**
 * What was chosen to become pages: images, one archive, or a folder. A folder is read here, one level at a time, by the
 * same rule the server applies to an archive (`shared/page-files.ts`): the images at its top, or directly inside its one
 * folder. An archive is sent whole; the server unpacks it.
 */
import { NO_PAGE_FILES, PAGE_ARCHIVE, PAGE_IMAGE, naturalCompare, pageLevel, pickPageFiles } from "../../src/shared/page-files";

export type PagePick =
  /** Images chosen or dropped one by one, in name order. */
  | { kind: "images"; files: File[]; name: string }
  /** One zip or tar archive, unpacked by the server. */
  | { kind: "archive"; file: File; name: string }
  /** The pages of a folder, in name order, with how many of its files were left out. */
  | { kind: "folder"; files: File[]; name: string; left: number };

export type PickResult = PagePick | { problem: string };

/** An archive's name without its archive extension (`.tar.gz` as one), for a workspace's name: "Chapter.12.tar.gz" is "Chapter.12". */
function stem(name: string): string {
  return name.replace(PAGE_ARCHIVE, "") || name;
}

/** A name for loose images: there is no folder to go by, so the day. */
function importedToday(): string {
  return `Imported ${new Date().toLocaleDateString()}`;
}

/** Files chosen in the file picker or dropped one by one: images, or exactly one archive. */
export function pickFromFiles(files: readonly File[]): PickResult {
  if (files.length === 0) return { problem: "nothing was chosen" };
  const archives = files.filter((file) => PAGE_ARCHIVE.test(file.name));
  if (archives.length > 0) {
    const [archive] = archives;
    if (archives.length > 1 || files.length > 1 || !archive) return { problem: "choose one archive by itself, or images without one" };
    return { kind: "archive", file: archive, name: stem(archive.name) };
  }
  const images = files.filter((file) => PAGE_IMAGE.test(file.name) || file.type.startsWith("image/"));
  if (images.length === 0) return { problem: "none of those are images or an archive" };
  return { kind: "images", files: [...images].sort((a, b) => naturalCompare(a.name, b.name)), name: importedToday() };
}

/**
 * A folder from the folder picker: every file beneath it, each with its path from the folder's parent
 * (`webkitRelativePath`, "Chapter 3/001.png"), of which only the rule's level is kept.
 */
export function pickFromFolderInput(files: readonly File[]): PickResult {
  const byPath = new Map<string, File>();
  let top = "";
  for (const file of files) {
    const [first = "", ...rest] = file.webkitRelativePath.split("/");
    top ||= first;
    if (rest.length > 0) byPath.set(rest.join("/"), file);
  }
  const picked = pickPageFiles([...byPath.keys()]);
  if (picked.pages.length === 0) return { problem: `that folder has ${NO_PAGE_FILES}` };
  const pages = picked.pages.map((path) => byPath.get(path)).filter((file): file is File => file !== undefined);
  return { kind: "folder", files: pages, name: picked.folder ?? (top || importedToday()), left: picked.left };
}

/** Everything directly in a dropped folder; a reader hands entries over in pieces until it hands over none. */
async function listFolder(folder: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = folder.createReader();
  const all: FileSystemEntry[] = [];
  for (;;) {
    const part = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (part.length === 0) return all;
    all.push(...part);
  }
}

const asFile = (entry: FileSystemFileEntry): Promise<File> => new Promise((resolve, reject) => entry.file(resolve, reject));

/**
 * What was dropped: loose files are {@link pickFromFiles}'s; one folder is read a level at a time (its top, and its one
 * folder when the top holds no image), never deeper, so a dropped folder of chapters isn't read through.
 */
export async function pickFromDrop(data: DataTransfer): Promise<PickResult> {
  const entries = Array.from(data.items)
    .map((item) => item.webkitGetAsEntry())
    .filter((entry): entry is FileSystemEntry => entry !== null);
  const folders = entries.filter((entry): entry is FileSystemDirectoryEntry => entry.isDirectory);
  if (folders.length === 0) return pickFromFiles(Array.from(data.files));
  const [folder] = folders;
  if (folders.length > 1 || entries.length > 1 || !folder) return { problem: "drop one folder by itself" };

  const inside = await listFolder(folder);
  const fileEntries = (list: FileSystemEntry[]) => list.filter((entry): entry is FileSystemFileEntry => entry.isFile);
  const topFiles = fileEntries(inside).map((entry) => entry.name);
  // A folder counts only when it holds images itself, as the rule reads a picked folder or an archive: each is looked
  // into one level, and only when the top has no images of its own
  const listed = new Map<string, FileSystemEntry[]>();
  // Through the rule's own filter, so a resource fork (`._1.png`) beside the folder is no image of the top
  if (pickPageFiles(topFiles).pages.length === 0) {
    for (const entry of inside) {
      if (entry.isDirectory) listed.set(entry.name, await listFolder(entry as FileSystemDirectoryEntry));
    }
  }
  const imageFolders = [...listed].filter(([, list]) => pickPageFiles(fileEntries(list).map((entry) => entry.name)).pages.length > 0).map(([name]) => name);
  const level = pageLevel(topFiles, imageFolders);
  let chosen: FileSystemFileEntry[] = [];
  let source = inside;
  let name = folder.name;
  if (level.take === "top") chosen = fileEntries(inside);
  else if (level.take === "folder") {
    source = listed.get(level.folder) ?? [];
    chosen = fileEntries(source);
    name = level.folder;
  }
  // The same filter the rule applies (hidden files, resource forks, what isn't an image), through the rule itself
  const kept = new Set(pickPageFiles(chosen.map((entry) => entry.name)).pages);
  const pages = chosen.filter((entry) => kept.has(entry.name)).sort((a, b) => naturalCompare(a.name, b.name));
  if (pages.length === 0) return { problem: `that folder has ${NO_PAGE_FILES}` };
  return { kind: "folder", files: await Promise.all(pages.map(asFile)), name, left: source.length - pages.length };
}

/** How many pages a pick holds, when that is known here (an archive's is only known once the server has read it). */
export function pickCount(pick: PagePick): number | null {
  return pick.kind === "archive" ? null : pick.files.length;
}
