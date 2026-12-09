/** Shared Elysia TypeBox schemas for response validation and Eden Treaty type inference. */
import { t } from "elysia";

export const ErrBody = t.Object({ error: t.String() });

export const JobSchema = t.Object({
  id: t.String(),
  imageHash: t.String(),
  sourcePath: t.String(),
  status: t.String(),
  totalBubbles: t.Integer(),
  processedBubbles: t.Integer(),
  createdAt: t.String(),
  updatedAt: t.String(),
  errorMessage: t.Nullable(t.String()),
  textSegBlocks: t.Nullable(t.String()),
  inpaintEnabled: t.Boolean(),
  bubbleEnabled: t.Boolean(),
});

export const BubbleSchema = t.Object({
  id: t.Integer(),
  jobId: t.String(),
  bubbleIndex: t.Integer(),
  x: t.Number(),
  y: t.Number(),
  width: t.Number(),
  height: t.Number(),
  rotation: t.Number(),
  sourceText: t.Nullable(t.String()),
  translatedText: t.Nullable(t.String()),
  ocrLogId: t.Nullable(t.Integer()),
  translateLogId: t.Nullable(t.Integer()),
  inpaintedImagePath: t.Nullable(t.String()),
  patchImagePath: t.Nullable(t.String()),
  createdAt: t.String(),
  updatedAt: t.String(),
  styleJson: t.Nullable(t.String()),
});

export const TextSegBlockSchema = t.Object({
  id: t.String(),
  x: t.Number(),
  y: t.Number(),
  w: t.Number(),
  h: t.Number(),
  source_text: t.Nullable(t.String()),
  translated_text: t.Nullable(t.String()),
});

export const VolumeSchema = t.Object({
  id: t.Integer(),
  title: t.String(),
  coverPath: t.Nullable(t.String()),
  createdAt: t.String(),
  updatedAt: t.String(),
});

export const ChapterSchema = t.Object({
  id: t.Integer(),
  volumeId: t.Integer(),
  title: t.String(),
  sortOrder: t.Integer(),
  pagesDir: t.String(),
  createdAt: t.String(),
  updatedAt: t.String(),
});

export const ModelInfoSchema = t.Object({
  repo: t.String(),
  dir: t.String(),
  enabled: t.Boolean(),
  files: t.Array(t.String()),
  /** Its files are there and it hasn't failed to load: it is in memory, or loads when something needs it. */
  ready: t.Boolean(),
  /**
   * Whether its files are there, so work can be sent to it. Unlike `ready`, a failed load leaves it true: the next piece
   * of work tries loading again, so the model can still be chosen (the built-in translator, as the engine).
   */
  present: t.Optional(t.Boolean()),
  /** Whether it is in memory now. Models load on first use and are let go when idle (services/model-memory.ts). */
  loaded: t.Optional(t.Boolean()),
});

/**
 * An optional enum field that really is absent when the caller omits it.
 *
 * `t.Optional(t.UnionEnum([...]))` does not do this: Elysia hands the handler the **first** value of the enum for a
 * field nobody sent, so "leave this alone" silently becomes "set it to the first option". A union of literals
 * validates identically and stays absent.
 */
export const optionalEnum = <const T extends readonly [string, ...string[]]>(values: T) =>
  t.Optional(t.Union(values.map((value) => t.Literal(value)))) as unknown as
    import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TUnsafe<T[number]>>;

/**
 * A required enum field that fails validation when the caller omits it. `t.UnionEnum([...])` carries a default, its
 * first value, which Elysia fills in for a field nobody sent: a request saying nothing would set the first option.
 */
export const requiredEnum = <const T extends readonly [string, ...string[]]>(values: T) =>
  t.Union(values.map((value) => t.Literal(value))) as unknown as import("@sinclair/typebox").TUnsafe<T[number]>;
