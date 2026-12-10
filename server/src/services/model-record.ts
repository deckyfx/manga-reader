/**
 * Which models this server is set up to use, and what is known about the files it has.
 *
 * Beside the files of each model sits a small record: the revision they were checked against, and each file's size,
 * time and hashes. It is what lets a start-up look at four file dates instead of hashing a gigabyte, and what tells a
 * file the server downloaded from one somebody put there.
 *
 * Nothing here logs or writes unless asked to: `--doctor` reads the same record, and describes the machine without
 * changing it.
 */
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { env } from "@/env";
import { runtime } from "@/runtime-config";
import { llmModelPin, PINNED_MODELS, TEXT_SEG_RELEASE } from "@/shared/model-pins";

/** A model the server may download, and where its files go. */
export interface ModelSource {
  /** What the log and /health call it. */
  label: string;
  /** The Hugging Face repo, or the address of a single file. What the record is filed under. */
  origin: string;
  /** The commit, tag or branch asked for; for a single file, the sha256 it must have ("" when nobody gave one). */
  revision: string;
  /** Set when the origin is an address to download as it is rather than a Hugging Face repo. */
  direct: boolean;
  /**
   * Set for the models the server chose itself, whose files it may therefore replace: the other revisions it knows.
   * Without it the model is somebody's own choice, and files are only ever added.
   */
  knownRevisions?: readonly string[];
  dir: string;
  /** Paths in the repo. They are stored flat, under their last part. */
  files: string[];
}

/** One model as --doctor and the boot both see it. */
export interface ConfiguredModel {
  area: string;
  enabled: boolean;
  source: ModelSource;
}

function hubModel(label: string, repo: string, revision: string, dir: string, files: string[]): ModelSource {
  const pin = PINNED_MODELS[repo];
  return { label, origin: repo, revision, direct: false, knownRevisions: pin && [pin.revision, ...pin.supersedes], dir, files };
}

/**
 * The language model of the `llm` translator. Not among {@link configuredModels}: those a start-up waits for, and this one
 * is gigabytes that only arrive when somebody asks for them (services/llm-install.ts).
 */
export const llmModelSource = (): ModelSource => {
  // The one chosen in Settings, from the catalogue; its revision is its pin
  const model = llmModelPin(runtime.LLM_LOCAL_MODEL);
  return hubModel("LLM", model.repo, model.revision, env.LLM_MODELS_DIR, [model.file]);
};

/** Every model the settings name, switched on or not. */
export function configuredModels(): ConfiguredModel[] {
  const ours = env.TEXT_SEG_MODEL_URL === TEXT_SEG_RELEASE.url;
  return [
    { area: `ocr (${runtime.OCR_ENGINE})`, enabled: runtime.OCR_MODEL_ENABLED, source: hubModel("OCR", env.OCR_MODEL_REPO, env.OCR_MODEL_REVISION, env.OCR_MODELS_DIR, env.OCR_MODEL_FILES) },
    { area: "translate", enabled: runtime.TRANSLATE_MODEL_ENABLED, source: hubModel("Translate", env.TRANSLATE_MODEL_REPO, env.TRANSLATE_MODEL_REVISION, env.TRANSLATE_MODELS_DIR, env.TRANSLATE_MODEL_FILES) },
    { area: "inpaint", enabled: runtime.INPAINT_MODEL_ENABLED, source: hubModel("Inpaint", env.INPAINT_MODEL_REPO, env.INPAINT_MODEL_REVISION, env.INPAINT_MODELS_DIR, env.INPAINT_MODEL_FILES) },
    { area: "bubble", enabled: runtime.BUBBLE_MODEL_ENABLED, source: hubModel("Bubble", env.BUBBLE_MODEL_REPO, env.BUBBLE_MODEL_REVISION, env.BUBBLE_MODELS_DIR, env.BUBBLE_MODEL_FILES) },
    {
      area: "text_seg",
      enabled: runtime.TEXT_SEG_MODEL_ENABLED,
      source: {
        label: "TextSeg",
        origin: env.TEXT_SEG_MODEL_URL,
        revision: env.TEXT_SEG_MODEL_SHA256 ?? "",
        direct: true,
        ...(ours ? { knownRevisions: [TEXT_SEG_RELEASE.sha256] } : {}),
        dir: env.TEXT_SEG_MODELS_DIR,
        files: env.TEXT_SEG_MODEL_FILES.slice(0, 1),
      },
    },
  ];
}

// ── The record ───────────────────────────────────────────────────────────────

/** A file as it was when it was last hashed. */
export interface FileRecord {
  size: number;
  mtimeMs: number;
  sha256: string;
  /** The hash git gives the same bytes, which is all Hugging Face says about a small file. */
  gitOid: string;
  /** The revision of the model this file was found to belong to; null for a file nobody's revision has. */
  revision: string | null;
}

/** What is known about one model's files. */
export interface ModelRecord {
  /** The revision that was asked for, as it was written: a tag stays a tag here. */
  requested: string;
  /** The commit it meant. */
  revision: string;
  files: Record<string, FileRecord>;
}

/** Filed by origin, since nothing stops two models from sharing a folder. */
export type FolderRecord = Record<string, ModelRecord>;

const RECORD_FILE = ".models.json";

/** What was parsed, before anything is known about its fields. */
type Loose<T> = { [K in keyof T]?: T[K] | null } | null;

const isFileRecord = (file: Loose<FileRecord>): boolean =>
  typeof file?.size === "number" && typeof file.mtimeMs === "number" && typeof file.sha256 === "string" && typeof file.gitOid === "string"
  && (file.revision === null || typeof file.revision === "string");

const isModelRecord = (record: Loose<ModelRecord>): boolean =>
  typeof record?.requested === "string" && typeof record.revision === "string"
  && typeof record.files === "object" && record.files !== null && Object.values(record.files).every(isFileRecord);

/**
 * The folder's record, without the models whose entry isn't one: those are checked again, as all of them are when there
 * is no record or it can't be read.
 */
export function readRecord(dir: string): FolderRecord {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, RECORD_FILE), "utf8")) as FolderRecord | null;
    return Object.fromEntries(Object.entries(parsed ?? {}).filter(([, record]) => isModelRecord(record)));
  } catch {
    return {};
  }
}

export function writeRecord(dir: string, record: FolderRecord): void {
  const temporary = join(dir, `${RECORD_FILE}.${process.pid}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(temporary, join(dir, RECORD_FILE));
}

/** The names a model's files are stored under. */
export const fileNames = (source: ModelSource): string[] => source.files.map((file) => basename(file));

/** Whether a file is still the one that was hashed. Cheap: its size and its time, not its contents. */
export function unchanged(dir: string, name: string, known: FileRecord | undefined): known is FileRecord {
  if (!known) return false;
  const stat = statSync(join(dir, name), { throwIfNoEntry: false });
  return stat !== undefined && stat.size === known.size && stat.mtimeMs === known.mtimeMs;
}

/**
 * How a model's files stand against what is asked for, from the record alone:
 *  - `missing`: at least one file isn't there;
 *  - `current`: every file was verified to be the revision asked for, and hasn't changed since;
 *  - `foreign`: checked against the revision asked for, and at least one file is nobody's but the user's;
 *  - `unknown`: anything else — never checked, changed since, or another revision was asked for.
 */
export type ModelState = "missing" | "current" | "foreign" | "unknown";

export function modelState(source: ModelSource, record: ModelRecord | undefined): ModelState {
  const names = fileNames(source);
  if (names.some((name) => !existsSync(join(source.dir, name)))) return "missing";
  if (!record || record.requested !== source.revision) return "unknown";
  if (!names.every((name) => unchanged(source.dir, name, record.files[name]))) return "unknown";
  if (names.some((name) => record.files[name].revision === null)) return "foreign";
  return names.every((name) => record.files[name].revision === record.revision) ? "current" : "unknown";
}
