import { sqliteTable, text, integer, real, index, uniqueIndex, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import type { SfxLevel } from "../shared/sfx-level";
import type { CharacterPronoun } from "../shared/series-brief";

// ── OCR / Translate logs (mirrors C# OcrLog / TranslateLog) ────────────────

export const ocrLogs = sqliteTable("ocr_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  imageHash: text("image_hash").notNull(),
  sourceText: text("source_text").notNull(),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  modelRepo: text("model_repo").notNull(),
  processingTimeMs: integer("processing_time_ms"),
});

export const translateLogs = sqliteTable("translate_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceText: text("source_text").notNull(),
  translatedText: text("translated_text").notNull(),
  sourceLang: text("source_lang").notNull().default("ja"),
  targetLang: text("target_lang").notNull().default("en"),
  engine: text("engine").notNull().default("local"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  processingTimeMs: integer("processing_time_ms"),
});

/**
 * Every region scan the extension and the desktop app send here: who ran it and what came back. It's an activity
 * log, not a cache — `ocr_logs` above keeps the result keyed by image, this keeps the act keyed by time. Neither the
 * page address nor the crop is stored: what somebody was reading is theirs, and a crop is a picture of it.
 */
export const regionScans = sqliteTable("region_scans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** Who scanned. Null once the account is gone; the row stays, so what the server did is still on record. */
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  /** Which key it came through, when it wasn't a browser. Null for a signed-in session. */
  apiKeyId: integer("api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
  /** What the account was called at the time, so a deleted account still reads as somebody. */
  username: text("username").notNull(),
  sourceText: text("source_text").notNull(),
  translatedText: text("translated_text"),
  /** none | local | deepl, as resolved for this request. */
  translateEngine: text("translate_engine").notNull().default("none"),
  elapsedMs: integer("elapsed_ms").notNull().default(0),
  /**
   * The web page the scan was taken on (shared/page-url.ts: no fragment, http(s) only), when the client said. The scans
   * before it on the same page are what its translation is told about. Null for a client that didn't say.
   */
  pageUrl: text("page_url"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  // The daily sweep reads by age; one account's listing pages by id, which is the order the list shows
  scanCreatedIdx: index("region_scans_created_idx").on(table.createdAt),
  scanUserIdx: index("region_scans_user_id_idx").on(table.userId, table.id),
  // The scans an account took before this one on the same page
  scanPageIdx: index("region_scans_user_page_idx").on(table.userId, table.pageUrl, table.id),
}));

/**
 * Translations of single texts (a region scan's, a selection's), kept so the same bubble scanned again costs nothing.
 * Keyed by a hash of the text *and* of everything that made its translation (services/translation-cache.ts): the
 * engine and its model, the glossary entries and dictionary notes sent with it, the scans before it on the page, and
 * the series' notes. A change to any of them is another key, so a better recipe is never answered with an old result.
 * Never by the image: the same text from another picture is the same question.
 */
export const translationCache = sqliteTable("translation_cache", {
  key: text("key").primaryKey(),
  translation: text("translation").notNull(),
  engine: text("engine").notNull(),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  // The daily sweep drops them by age
  translationCacheCreatedIdx: index("translation_cache_created_idx").on(table.createdAt),
}));

// ── Manga library ────────────────────────────────────────────────────────────

// ── Library: series → volume (optional) → chapter → page ────────────────────

export const series = sqliteTable("series", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  synopsis: text("synopsis"),
  /** @deprecated moved to `series_covers`; migration 0015 copied every value into a row there. Nothing reads it. */
  coverPath: text("cover_path"),
  /**
   * The cover to show instead of the newest one, when somebody has picked one. Nothing enforces that it points at a
   * row of this series' covers — the column is added by ALTER TABLE, and SQLite can't add a foreign key that way —
   * so `CoverStore` clears it when that cover goes, and resolving it falls back to the newest if it dangles.
   */
  coverId: integer("cover_id"),
  author: text("author"),
  /** ongoing | completed | hiatus */
  status: text("status").notNull().default("ongoing"),
  /**
   * Adult work, hidden from readers who haven't asked to see it. Set by hand, or carried over from a workspace
   * whose extractor said so (exhentai and the like).
   */
  adult: integer("adult", { mode: "boolean" }).notNull().default(false),
  /** How the reader pages through this series: rtl (manga, default) | ltr */
  readingDirection: text("reading_direction").notNull().default("rtl"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

/**
 * Cover art of a series: several per series, newest first. A series shows the pinned one (`series.coverId`) when it
 * has one, else the most recent, else the first page of its first chapter.
 *
 * Only the file name is stored; the file itself lives in the covers folder, like the single cover this replaced.
 */
export const seriesCovers = sqliteTable("series_covers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  seriesId: integer("series_id").notNull().references(() => series.id, { onDelete: "cascade" }),
  /** File name inside the covers folder. */
  path: text("path").notNull(),
  /** What this one is, in the contributor's words ("volume 3", "colour spread"). */
  label: text("label"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  // The gallery and the "newest" rule both read one series' covers in id order
  seriesCoverIdx: index("series_covers_series_idx").on(table.seriesId, table.id),
}));

/** Tags of a series, one row each, so searches can include and exclude them without scanning strings. */
export const seriesTags = sqliteTable("series_tags", {
  seriesId: integer("series_id").notNull().references(() => series.id, { onDelete: "cascade" }),
  tag: text("tag").notNull(),
}, (table) => ({
  seriesTagIdx: uniqueIndex("series_tags_series_tag_idx").on(table.seriesId, table.tag),
  tagIdx: index("series_tags_tag_idx").on(table.tag),
}));

/**
 * What a translator should know about a series, written by the people translating it: free notes, then a character
 * sheet and a glossary (the next two tables). The language model is given all of it with every page of the series
 * (services/llm-translate.ts); the other engines have nowhere to put it.
 *
 * Its own table rather than columns on `series`, so nothing that reads a series for the reader can hand it out.
 */
export const seriesNotes = sqliteTable("series_notes", {
  seriesId: integer("series_id").primaryKey().references(() => series.id, { onDelete: "cascade" }),
  notes: text("notes").notNull().default(""),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

/** One character of a series, as the translator should render them. Kept in the order they were written. */
export const seriesCharacters = sqliteTable("series_characters", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  seriesId: integer("series_id").notNull().references(() => series.id, { onDelete: "cascade" }),
  sortOrder: integer("sort_order").notNull().default(0),
  /** The name as the page writes it (美香, ミカ). */
  jaName: text("ja_name").notNull(),
  enName: text("en_name").notNull(),
  /** he | she | they | it; null when nobody said. */
  pronoun: text("pronoun").$type<CharacterPronoun>(),
  /** How they talk: "rough, clipped", "polite keigo", "old-fashioned". */
  speech: text("speech"),
  /** The word they call themselves: 俺, 私, 僕, わし… */
  firstPerson: text("first_person"),
  /** What they call others: "お兄ちゃん for Kuro", "-san to everyone". */
  callsOthers: text("calls_others"),
  note: text("note"),
}, (table) => ({
  seriesCharacterIdx: index("series_characters_series_idx").on(table.seriesId, table.sortOrder),
}));

/** A term of a series and the English it is always given. */
export const seriesTerms = sqliteTable("series_terms", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  seriesId: integer("series_id").notNull().references(() => series.id, { onDelete: "cascade" }),
  sortOrder: integer("sort_order").notNull().default(0),
  ja: text("ja").notNull(),
  en: text("en").notNull(),
  note: text("note"),
}, (table) => ({
  seriesTermIdx: index("series_terms_series_idx").on(table.seriesId, table.sortOrder),
}));

/**
 * The server's own glossary: a word and the English it is always given, whatever the series. The language model is
 * told the entries whose Japanese a page has, in that page's question (services/llm-translate.ts); a series' own term
 * for the same word wins. Edited by admins in Settings → Glossary. One entry per Japanese.
 */
export const glossaryTerms = sqliteTable("glossary_terms", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ja: text("ja").notNull(),
  en: text("en").notNull(),
  note: text("note"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  glossaryJaIdx: uniqueIndex("glossary_terms_ja_idx").on(table.ja),
}));

/** A volume groups chapters of a series; chapters may also sit directly under the series. */
export const volumes = sqliteTable("volumes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  seriesId: integer("series_id").notNull().references(() => series.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  /** Volume number as shown ("1", "2"); free text so half volumes work. */
  number: text("number"),
  sortOrder: integer("sort_order").notNull().default(0),
  coverPath: text("cover_path"),
  /** @deprecated moved to the series; dropped in a later migration once no data depends on it. */
  readingDirection: text("reading_direction").notNull().default("rtl"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  volumeSeriesIdx: index("volumes_series_sort_idx").on(table.seriesId, table.sortOrder),
}));

export const chapters = sqliteTable("chapters", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  seriesId: integer("series_id").notNull().references(() => series.id, { onDelete: "cascade" }),
  /** Volume it belongs to, or null when the series has no volumes (or it isn't sorted into one yet). */
  volumeId: integer("volume_id").references(() => volumes.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  /** Chapter number as shown ("1", "1.5"); free text, ordering uses sort_order. */
  number: text("number"),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  chapterSeriesIdx: index("chapters_series_sort_idx").on(table.seriesId, table.sortOrder),
}));

/**
 * What readers think of a series or one of its chapters: a rating, and optionally a few words. One per account per
 * thing, so an average is an average of people rather than of opinions typed twice.
 *
 * `target` says which table `targetId` points into. A foreign key can't span two tables, so the routes check the
 * series or chapter exists before writing, and deleting one clears its reviews (see `ReviewStore.forgetTarget`).
 */
export const REVIEW_TARGETS = ["series", "chapter"] as const;
export type ReviewTarget = (typeof REVIEW_TARGETS)[number];

export const reviews = sqliteTable("reviews", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** series | chapter */
  target: text("target").notNull(),
  targetId: integer("target_id").notNull(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** 1–5, as whole stars. */
  rating: integer("rating").notNull(),
  body: text("body"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  // One review per account per thing: a second one edits the first rather than stacking up
  reviewOnceIdx: uniqueIndex("reviews_target_user_idx").on(table.target, table.targetId, table.userId),
  // Listing a thing's reviews, newest first, and averaging them
  reviewTargetIdx: index("reviews_target_idx").on(table.target, table.targetId, table.id),
}));

/**
 * Where each account is in each chapter: one row per account per chapter. `page` is where the latest reading got
 * to, not the furthest any reading got — reading a chapter again moves it back — and `finished` says the chapter has
 * been read to its end at least once, which reading it again doesn't undo (marking it unread does, by removing the row).
 *
 * Both foreign keys cascade: a deleted chapter (or its series) takes everybody's place in it along, and a deleted
 * account takes all of its own.
 */
export const readingProgress = sqliteTable("reading_progress", {
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  chapterId: integer("chapter_id").notNull().references(() => chapters.id, { onDelete: "cascade" }),
  /** 1-based page of the latest reading. */
  page: integer("page").notNull(),
  finished: integer("finished", { mode: "boolean" }).notNull().default(false),
  /** When the latest reading was saved: what "latest wins" and the continue-reading order go by. */
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  progressOnceIdx: uniqueIndex("reading_progress_user_chapter_idx").on(table.userId, table.chapterId),
  // An account's chapters, most recent first, for continue reading
  progressRecentIdx: index("reading_progress_user_updated_idx").on(table.userId, table.updatedAt),
  // Deleting a chapter finds its rows without a scan
  progressChapterIdx: index("reading_progress_chapter_idx").on(table.chapterId),
}));

/**
 * How far each browser tab's saves to a chapter have got, per account. A tab numbers its saves in the order it made
 * them, so a save that arrives after a later one from the same tab — a request slower than the next, or a keepalive
 * save sent as the tab closes — is recognised as older and its page isn't applied. Kept apart from the progress row,
 * so a save from another tab in between doesn't wipe what this tab had got to.
 *
 * Tabs are per page load and only matter while their requests can still be in flight, so rows not touched for a day
 * are removed (see `ProgressStore.save`).
 */
export const readingTabOrder = sqliteTable("reading_tab_order", {
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  chapterId: integer("chapter_id").notNull().references(() => chapters.id, { onDelete: "cascade" }),
  tab: text("tab").notNull(),
  /** The highest number applied from this tab. */
  seq: integer("seq").notNull(),
  /**
   * `seq` as it stood when the chapter was last marked unread by hand: this tab's saves numbered up to here were made
   * before that, so the mark outranks them — an older one arriving late doesn't mark the chapter read again.
   */
  unreadFloor: integer("unread_floor"),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  tabOrderIdx: uniqueIndex("reading_tab_order_user_chapter_tab_idx").on(table.userId, table.chapterId, table.tab),
  // Pruning an account's old tabs
  tabOrderAgeIdx: index("reading_tab_order_user_updated_idx").on(table.userId, table.updatedAt),
  tabOrderChapterIdx: index("reading_tab_order_chapter_idx").on(table.chapterId),
}));

/**
 * When each account read what: one row per sitting with a chapter. Saves close together extend the newest row; a
 * save after a long enough gap starts a new one (see `ProgressStore`), so reading a chapter twice is two entries.
 */
export const readingHistory = sqliteTable("reading_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  chapterId: integer("chapter_id").notNull().references(() => chapters.id, { onDelete: "cascade" }),
  /** The page this sitting was last at. */
  page: integer("page").notNull(),
  /** This sitting reached the chapter's last page. */
  finished: integer("finished", { mode: "boolean" }).notNull().default(false),
  startedAt: text("started_at").notNull().default(sql`(datetime('now'))`),
  /** The last save of this sitting. */
  readAt: text("read_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  historyRecentIdx: index("reading_history_user_read_idx").on(table.userId, table.readAt),
  historyChapterIdx: index("reading_history_chapter_idx").on(table.chapterId),
}));

// ── Studio page-translation pipeline ────────────────────────────────────────

export const pageTranslationJobs = sqliteTable("page_translation_jobs", {
  id: text("id").primaryKey(),
  imageHash: text("image_hash").notNull().unique(),
  /** Original image path or URL */
  sourcePath: text("source_path").notNull(),
  status: text("status").notNull().default("pending"),
  totalBubbles: integer("total_bubbles").notNull().default(0),
  processedBubbles: integer("processed_bubbles").notNull().default(0),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
  errorMessage: text("error_message"),
  /** Serialised TextSeg blocks (JSON) */
  textSegBlocks: text("text_seg_blocks"),
  inpaintEnabled: integer("inpaint_enabled", { mode: "boolean" }).notNull().default(false),
  bubbleEnabled: integer("bubble_enabled", { mode: "boolean" }).notNull().default(false),
});

export const pageTranslationLogs = sqliteTable("page_translation_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: text("job_id")
    .notNull()
    .references(() => pageTranslationJobs.id, { onDelete: "cascade" }),
  bubbleIndex: integer("bubble_index").notNull(),
  x: real("x").notNull(),
  y: real("y").notNull(),
  width: real("width").notNull(),
  height: real("height").notNull(),
  rotation: real("rotation").notNull().default(0),
  sourceText: text("source_text"),
  translatedText: text("translated_text"),
  ocrLogId: integer("ocr_log_id").references(() => ocrLogs.id),
  translateLogId: integer("translate_log_id").references(() => translateLogs.id),
  inpaintedImagePath: text("inpainted_image_path"),
  patchImagePath: text("patch_image_path"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
  /** Serialised style JSON (font size, color, alignment …) */
  styleJson: text("style_json"),
}, (table) => ({
  bubbleJobIdx: uniqueIndex("page_translation_logs_job_bubble_idx").on(table.jobId, table.bubbleIndex),
}));

// ── Studio pages (stage state per page) ─────────────────────────────────────

/** One manga page; stage images live in data/jobs/<id>/, everything else is here. */
export const pages = sqliteTable("pages", {
  id: text("id").primaryKey(),
  /** Not unique: the same image can sit in several chapters. The extension's reuse cache looks up Inbox pages. */
  imageHash: text("image_hash").notNull(),
  /** Chapter this page belongs to; null = Inbox (extension jobs and uploads not filed yet). */
  chapterId: integer("chapter_id").references(() => chapters.id, { onDelete: "set null" }),
  /** Reading order inside the chapter. */
  sortOrder: integer("sort_order").notNull().default(0),
  /** Shown in the reader and used for export file names; falls back to the page number. */
  name: text("name"),
  /** Where the page came from ("upload" or the page URL). */
  source: text("source").notNull(),
  width: integer("width").notNull().default(0),
  height: integer("height").notNull().default(0),
  /** queued | running | done | error */
  status: text("status").notNull().default("queued"),
  errorMessage: text("error_message"),
  /**
   * Which failure this is, while the page is in error: new each time it fails anew, kept while it stays failed. A
   * dismissal of the failure names it, so one sent late from an earlier failure doesn't hide this one.
   */
  runFinding: text("run_finding"),
  /** Whether sound effects were cleaned, as it was asked before there were levels. Only read, where `sfxLevel` is null. */
  cleanSfx: integer("clean_sfx", { mode: "boolean" }).notNull().default(false),
  /** How its sound effects were cleaned (shared/sfx-level.ts); null when no run has decided that yet. */
  sfxLevel: text("sfx_level").$type<SfxLevel>(),
  /** Threshold overrides for this page (shared/page-tuning.ts) as JSON; null means every default. */
  tuningJson: text("tuning_json"),
  /**
   * Somebody has worked on this page in the Studio since it was last run from its original: edited a block, drew,
   * moved or removed a region, painted the mask. Starting over would undo that, so it is what a person is warned about
   * first. Pages worked on before this was recorded read false — see services/hand-edits.ts, which looks further.
   */
  handEdited: integer("hand_edited", { mode: "boolean" }).notNull().default(false),
  /** The last block text revision handed out on this page (see `page_blocks.text_rev`); only ever goes up. */
  textSeq: integer("text_seq").notNull().default(0),
  /** Bumped on every publish so open extension tabs reload the result. */
  revision: integer("revision").notNull().default(0),
  /**
   * Bumped whenever this page's result.png changes: a render, a rollback, a copy onto it. Together with
   * `publishedSeq` it answers "has this page got work readers can't see yet" as a recorded fact rather than by
   * comparing file times.
   */
  resultSeq: integer("result_seq").notNull().default(0),
  /**
   * The `resultSeq` that was last published — from this page, or, for a Studio draft, over the chapter page it
   * replaces. Null when this result has never been published. Unpublished work = a result exists and the two differ.
   */
  publishedSeq: integer("published_seq"),
  /**
   * When the page was finalized: its working files, stage state and blocks were removed, keeping the final image (and
   * the original unless `rawDeleted`). A flag, not a status — a finalized page is still "done". Null = a working page.
   */
  finalizedAt: text("finalized_at"),
  /**
   * Finalized with its original deleted too: read-only for good — no edit, re-run or publish — and no longer matched by
   * image hash, so the same image sent again starts a new page. With the original kept, "Redo job" runs it again.
   */
  rawDeleted: integer("raw_deleted", { mode: "boolean" }).notNull().default(false),
  /**
   * Locked: nothing changes it — no run, no edit — until it is unlocked. One locked before it was worked on was made a
   * finished page with nothing found (its original as its result); one worked on keeps its work. Publishing, filing,
   * deleting and discarding its work still work (see services/page-lock.ts).
   */
  locked: integer("locked", { mode: "boolean" }).notNull().default(false),
  /**
   * What a finalized page said, kept when its blocks go: a JSON array of `{ place, ja, en }`, one per block it was
   * taken to say something with, in reading order (services/translation-context.ts, `TranscriptLine`). The pages after
   * it read it as they would its blocks, for the translator's context. Null for a working page, and for one finalized
   * before this was kept.
   */
  transcriptJson: text("transcript_json"),
  /**
   * What went with the page's last translation by the language model besides its lines: the server glossary's entries
   * and the dictionary's notes, as a JSON `SentNotes` (shared/sent-notes.ts). Replaced by every translation of the page,
   * and null after one by an engine that takes none, or when none went. Nothing reads it but the Studio, which lists it.
   */
  translationNotesJson: text("translation_notes_json"),
  /**
   * The Studio workspace this page is being worked on in; null = loose. Deleting a workspace never deletes its pages:
   * they fall back to loose. Within a workspace, `sortOrder` is the order the pages were imported in.
   */
  workspaceId: integer("workspace_id").references((): AnySQLiteColumn => workspaces.id, { onDelete: "set null" }),
  /**
   * For a draft copy made by "Send chapter to Studio": the chapter page it will replace when it is published. The
   * chapter keeps serving the original until then.
   */
  originPageId: text("origin_page_id").references((): AnySQLiteColumn => pages.id, { onDelete: "set null" }),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  pageHashIdx: index("pages_image_hash_idx").on(table.imageHash),
  pageChapterIdx: index("pages_chapter_sort_idx").on(table.chapterId, table.sortOrder),
  pageWorkspaceIdx: index("pages_workspace_sort_idx").on(table.workspaceId, table.sortOrder),
  pageOriginIdx: index("pages_origin_idx").on(table.originPageId),
}));

/**
 * A folder of Studio pages: a chapter imported from the browser, a batch of uploads, or a chapter sent to the Studio
 * to be worked on as drafts. Pages belong to at most one.
 */
export const workspaces = sqliteTable("workspaces", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  /** Set when the workspace works on a chapter's pages (sent to the Studio, or filed into one). */
  chapterId: integer("chapter_id").references(() => chapters.id, { onDelete: "set null" }),
  /**
   * The series it is translated for, before it works on a chapter: its pages get that series' notes, characters and
   * glossary. Once it works on a chapter, the chapter's series is the one that counts (and filing sets this to it).
   */
  seriesId: integer("series_id").references((): AnySQLiteColumn => series.id, { onDelete: "set null" }),
  /** Who made it. Kept when the account goes, as a nameless workspace rather than a lost one. */
  createdBy: integer("created_by").references((): AnySQLiteColumn => users.id, { onDelete: "set null" }),
  /** The page an import came from, so importing the same chapter again can offer to extend this one. */
  sourceUrl: text("source_url"),
  /** Which extractor read it ("rawkuma", "generic", …). */
  sourceProvider: text("source_provider"),
  /** Set by extractors for adult sites, and carried into a series filed from it. */
  adult: integer("adult", { mode: "boolean" }).notNull().default(false),
  /**
   * The site's own tags for what was imported (a JSON array of `namespace:tag`), offered as suggestions when a series
   * is made from the workspace. Suggestions only: nothing is tagged until someone saves a series with them.
   */
  tagsJson: text("tags_json").notNull().default("[]"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  workspacesSourceIdx: index("workspaces_source_url_idx").on(table.sourceUrl),
  workspacesChapterIdx: index("workspaces_chapter_idx").on(table.chapterId),
}));

/**
 * A named lettering style kept by a workspace (dialogue, shout, thought, …). A block that uses one draws with its look,
 * and the block's own style JSON applies on top as overrides; changing the style changes every block that uses it.
 * Only the look is stored here (font, size, colours, outline, alignment, spacing, capitals, scale): where a block's text
 * sits — its offset, box and rotation — stays with the block.
 */
export const textStyles = sqliteTable("text_styles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** Deleting a workspace deletes its styles; WorkspaceStore.delete first gives their look to the blocks using them. */
  workspaceId: integer("workspace_id").notNull().references((): AnySQLiteColumn => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** The look as JSON (`StyleLook` in shared/text-styles.ts); `{}` is the automatic lettering under a name. */
  styleJson: text("style_json").notNull().default("{}"),
  /** Order in the Studio's list; the first nine are applied with the keys 1–9. */
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  textStylesNameIdx: uniqueIndex("text_styles_workspace_name_idx").on(table.workspaceId, table.name),
}));

export const pageStages = sqliteTable("page_stages", {
  pageId: text("page_id").notNull().references(() => pages.id, { onDelete: "cascade" }),
  /** detect | ocr | translate | clean_text | clean_sfx | render */
  stage: text("stage").notNull(),
  /** fresh | stale | error */
  status: text("status").notNull(),
  /** Output image inside the page folder, if the stage produces one. */
  file: text("file"),
  errorMessage: text("error_message"),
  /**
   * Which time the stage went stale or failed: new each time it does from another state (or with another error), kept
   * while it stays so, null while fresh. A dismissal names it, so one sent late from an earlier time doesn't hide this.
   */
  finding: text("finding"),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  pageStageIdx: uniqueIndex("page_stages_page_stage_idx").on(table.pageId, table.stage),
}));

export const pageBlocks = sqliteTable("page_blocks", {
  pageId: text("page_id").notNull().references(() => pages.id, { onDelete: "cascade" }),
  /** Block number within the page (1-based, as shown on overlays). */
  idx: integer("idx").notNull(),
  /** text | sfx */
  kind: text("kind").notNull(),
  x: integer("x").notNull(),
  y: integer("y").notNull(),
  w: integer("w").notNull(),
  h: integer("h").notNull(),
  include: integer("include", { mode: "boolean" }).notNull().default(true),
  /**
   * A person decided `include`: the level a run cleans sound effects at leaves it alone. Null means nobody knows, as it
   * was decided before this was recorded (see `sfxChosen` in services/page-pipeline.ts).
   */
  includeEdited: integer("include_edited", { mode: "boolean" }),
  sourceText: text("source_text"),
  translatedText: text("translated_text"),
  /** Typeset result JSON (font size, lines, area, fits) from the last render. */
  renderJson: text("render_json"),
  /** Region shape JSON for ellipse / polygon regions drawn in the Studio; null means a plain rectangle. */
  shapeJson: text("shape_json"),
  /**
   * Lettering style overrides JSON (font, size, colours, alignment, rotation, text box); null means automatic, or just
   * the named style when there is one.
   */
  styleJson: text("style_json"),
  /**
   * The named style it is lettered in, under `styleJson`'s overrides; null for none. Deleting the style gives its look
   * to the block and clears this first (see TextStyleStore.delete), so the lettering doesn't change. No `ON DELETE`
   * action: SQLite can't add one to an existing table's new column, so a style still in use can't be deleted at all.
   */
  styleId: integer("style_id").references((): AnySQLiteColumn => textStyles.id),
  /** Text area JSON from the last render (bound, dark, run-length mask), reused by the Studio's live preview. */
  areaJson: text("area_json"),
  /** How the last clean went for this block: `{ method, ink }` — see services/clean-check.ts. Null before a clean. */
  cleanJson: text("clean_json"),
  /**
   * This block changed since the page was last translated / rendered — its source text, or its translation, style,
   * shape or cleaning. The page's stage state says *that* a stage is out of date; these say *which blocks* made it so.
   */
  needsTranslate: integer("needs_translate", { mode: "boolean" }).notNull().default(false),
  needsRender: integer("needs_render", { mode: "boolean" }).notNull().default(false),
  /** The region moved or changed shape since its text was read. */
  needsOcr: integer("needs_ocr", { mode: "boolean" }).notNull().default(false),
  /** A person wrote the source text: reading the whole page again leaves it alone. */
  sourceEdited: integer("source_edited", { mode: "boolean" }).notNull().default(false),
  /**
   * A person wrote the translation: translating the whole page again leaves it alone. Null means nobody knows — it was
   * written before this was recorded — and is told apart from false because such a block may hold a hand-written
   * translation that is still waiting to be burned (see `awaitsTranslation` in services/page-pipeline.ts).
   */
  translationEdited: integer("translation_edited", { mode: "boolean" }),
  /**
   * A person read this line in the chapter's script and said its translation is right. It vouches for the text as it
   * is: any change to the source text or the translation, by a person or a run, takes it back.
   */
  confirmed: integer("confirmed", { mode: "boolean" }).notNull().default(false),
  /**
   * The revision of this block's texts: a new one, from the page's `text_seq`, whenever the source text or the
   * translation changes by any path — an edit, a run, a block recreated by detection. A writer names the revision it
   * read, and is refused when the block has moved on, so nobody overwrites text they never saw. Taken from the page's
   * counter rather than counted per block, so a block made again under an old number never repeats an old revision.
   */
  textRev: integer("text_rev").notNull().default(0),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  pageBlockIdx: uniqueIndex("page_blocks_page_idx_idx").on(table.pageId, table.idx),
  pageBlockStyleIdx: index("page_blocks_style_idx").on(table.styleId),
}));

/**
 * Checks before publishing that somebody looked at and let stand (see services/page-checks.ts). A dismissal holds for
 * what was seen: `fingerprint` is the check's own, made from the block's content and what the check found, so once
 * either changes the check shows again. One row per check on a block (`blockIdx` 0 for the page itself); dismissing it
 * again replaces the row. Kept with the page: deleting it deletes these.
 */
export const pageCheckDismissals = sqliteTable("page_check_dismissals", {
  pageId: text("page_id").notNull().references(() => pages.id, { onDelete: "cascade" }),
  /** The block it is about, 0 for the page. */
  blockIdx: integer("block_idx").notNull(),
  /** Which check, with what it is about where a page has several (`stage:render`). */
  checkKey: text("check_key").notNull(),
  fingerprint: text("fingerprint").notNull(),
  /** Who let it stand; null once the account is gone. */
  dismissedBy: integer("dismissed_by").references((): AnySQLiteColumn => users.id, { onDelete: "set null" }),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  checkDismissalIdx: uniqueIndex("page_check_dismissals_idx").on(table.pageId, table.blockIdx, table.checkKey),
}));

/**
 * What a publish put in front of readers, bubble by bubble: each included text block's box, its place in reading
 * order, and both texts, as they stood when the page was published. The reader's study mode, "this line is wrong" and
 * the dialogue search read these, never `page_blocks`: blocks are the Studio's working state, they change before
 * anybody publishes, and finalizing a page deletes them.
 *
 * Kept per revision, as the published images are, so rolling back to a revision puts its bubbles back with it; the
 * reader is served the rows of the page's current `revision`. `page_bubbles_fts` (migration 0033) indexes the two
 * texts for search, kept in step by triggers, which is why the row has an integer id of its own.
 */
export const pageBubbles = sqliteTable("page_bubbles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  pageId: text("page_id").notNull().references(() => pages.id, { onDelete: "cascade" }),
  /** The publish these belong to (`pages.revision` at the time). */
  revision: integer("revision").notNull(),
  /** Where it stands in reading order on the page, from 1. */
  place: integer("place").notNull(),
  /** The Studio block it was published from (`page_blocks.idx`), so a report can land on it. */
  blockIdx: integer("block_idx").notNull(),
  x: integer("x").notNull(),
  y: integer("y").notNull(),
  w: integer("w").notNull(),
  h: integer("h").notNull(),
  sourceText: text("source_text").notNull(),
  translatedText: text("translated_text"),
}, (table) => ({
  pageBubblePlaceIdx: uniqueIndex("page_bubbles_page_revision_place_idx").on(table.pageId, table.revision, table.place),
}));

export const LINE_REPORT_STATUSES = ["open", "resolved"] as const;
export type LineReportStatus = (typeof LINE_REPORT_STATUSES)[number];

/**
 * "This line is wrong": a signed-in reader's note on one published bubble, for contributors to see in the Studio on
 * that block. It keeps both texts as the reader saw them, because the page may be edited and published again before
 * anybody looks, and the report has to still say what it was about.
 */
export const lineReports = sqliteTable("line_reports", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  pageId: text("page_id").notNull().references(() => pages.id, { onDelete: "cascade" }),
  /** The Studio block (`page_blocks.idx`) the bubble was published from. */
  blockIdx: integer("block_idx").notNull(),
  /** The bubble's place in reading order and the revision the reader was looking at. */
  place: integer("place").notNull(),
  revision: integer("revision").notNull(),
  sourceText: text("source_text").notNull(),
  translatedText: text("translated_text"),
  /** What the reader said, if anything: a short note, not a review. */
  note: text("note"),
  /** Who reported it. Kept when the account goes, as an anonymous report rather than a lost one. */
  userId: integer("user_id").references((): AnySQLiteColumn => users.id, { onDelete: "set null" }),
  /** open | resolved */
  status: text("status").$type<LineReportStatus>().notNull().default("open"),
  resolvedBy: integer("resolved_by").references((): AnySQLiteColumn => users.id, { onDelete: "set null" }),
  resolvedAt: text("resolved_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  lineReportsPageIdx: index("line_reports_page_status_idx").on(table.pageId, table.status),
  // Counting what one account sent lately (the rate limit) and whether it already reported a line
  lineReportsUserIdx: index("line_reports_user_created_idx").on(table.userId, table.createdAt),
  // One open report per reader per line: a second is refused, and so is reopening one while another is open. A
  // constraint rather than a check before writing, so two requests at once can't both get through
  lineReportsOpenIdx: uniqueIndex("line_reports_open_once_idx")
    .on(table.userId, table.pageId, table.blockIdx)
    .where(sql`${table.status} = 'open'`),
}));

// ── Type exports ─────────────────────────────────────────────────────────────

export type Page = typeof pages.$inferSelect;
export type NewPage = typeof pages.$inferInsert;

export type PageStageRow = typeof pageStages.$inferSelect;

/**
 * Server-level settings an admin can change at runtime, as key/value text. A table rather than env vars, because a
 * switch flipped in /admin has to survive a restart, and because the values are policy rather than deployment.
 */
export const serverSettings = sqliteTable("server_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

// ── Accounts ────────────────────────────────────────────────────────────────

/** admin manages people and keys; contributor manages the library and the Studio; reader only reads. */
export const USER_ROLES = ["admin", "contributor", "reader"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** Lower-cased on the way in, so names are unique regardless of how they were typed. */
  username: text("username").notNull(),
  displayName: text("display_name"),
  /** Argon2id, from Bun.password. */
  passwordHash: text("password_hash").notNull(),
  /**
   * The account's own address, lower-cased; unique when present. Shown on the profile and nothing else: no sign-in
   * reads it and nothing is sent to it (an identity linked at a sign-in provider keeps its own in `oauth_accounts`).
   */
  email: text("email"),
  /**
   * The stem of the account's picture under `<DATA_DIR>/avatars` (`<id>-<hash>`, with `.webp` and `-64.webp` beside
   * it), or null for the initials. A new picture is a new stem, so its address changes and no cache keeps the old one.
   */
  avatar: text("avatar"),
  role: text("role").notNull().default("reader"),
  /** Whether this account wants adult series in the reader. Off until somebody turns it on; guests never see them. */
  showAdult: integer("show_adult", { mode: "boolean" }).notNull().default(false),
  /**
   * Whether this account is shown the monitor of what the server's machine is doing, on every page. Only an account
   * that may read it (`/api/resources`, contributors and admins) is offered it. On until somebody turns it off: the
   * monitor starts closed, and samples only while it is open.
   */
  showResourceMonitor: integer("show_resource_monitor", { mode: "boolean" }).notNull().default(true),
  /** Set when the account is suspended: it keeps its work but can't sign in. */
  disabledAt: text("disabled_at"),
  lastSeenAt: text("last_seen_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  usersUsernameIdx: uniqueIndex("users_username_idx").on(table.username),
  usersEmailIdx: uniqueIndex("users_email_idx").on(table.email),
}));

/** Browser sessions. Only the hash of the cookie's token is stored, so the table is useless if it leaks. */
export const sessions = sqliteTable("sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  userAgent: text("user_agent"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  lastSeenAt: text("last_seen_at").notNull().default(sql`(datetime('now'))`),
  expiresAt: text("expires_at").notNull(),
}, (table) => ({
  sessionsUserIdx: index("sessions_user_idx").on(table.userId),
  sessionsExpiryIdx: index("sessions_expiry_idx").on(table.expiresAt),
}));

/**
 * Authenticator apps, one row per device: a phone and a laptop can both hold a code for the same account, each with
 * its own secret, so losing one doesn't mean re-enrolling the other. A device guards nothing until `confirmedAt`.
 */
export const totpDevices = sqliteTable("totp_devices", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** Base32, as the app stores it. */
  secret: text("secret").notNull(),
  confirmedAt: text("confirmed_at"),
  /** The 30-second step this device last signed in with; a code is good once, not for its whole window. */
  lastStep: integer("last_step"),
  lastUsedAt: text("last_used_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  totpDevicesUserIdx: index("totp_devices_user_idx").on(table.userId),
}));

/** Single-use codes for getting back in when the authenticator is gone. Stored hashed, like every other secret. */
export const recoveryCodes = sqliteTable("recovery_codes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  codeHash: text("code_hash").notNull(),
  usedAt: text("used_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  recoveryCodesUserIdx: index("recovery_codes_user_idx").on(table.userId),
}));

/**
 * The gap between "the password was right" and "you are signed in", while a second factor is checked. Short-lived,
 * stored hashed, and useless on its own: it can only be exchanged for a session by passing the second step.
 */
export const mfaChallenges = sqliteTable("mfa_challenges", {
  tokenHash: text("token_hash").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** WebAuthn assertion challenge, once one has been asked for. */
  webauthnChallenge: text("webauthn_challenge"),
  userAgent: text("user_agent"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  expiresAt: text("expires_at").notNull(),
});

/** Registered passkeys. Second factor: a passkey confirms a password, it doesn't replace one. */
export const credentials = sqliteTable("credentials", {
  /** The credential id from the authenticator (base64url). */
  id: text("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  publicKey: text("public_key").notNull(),
  /** Signature counter, to notice a cloned authenticator. */
  counter: integer("counter").notNull().default(0),
  transports: text("transports"),
  lastUsedAt: text("last_used_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  credentialsUserIdx: index("credentials_user_idx").on(table.userId),
}));

/**
 * An identity at an OpenID Connect provider (any: Pocket ID, Authelia, Keycloak, Google…) linked to an account, so
 * signing in there signs in here. `provider` is the issuer, `provider_account_id` the identity's `sub`: the pair is
 * the identity, never its email, which providers don't always vouch for. `email` holds what the provider called it
 * (email, preferred username or name), for showing only.
 */
export const oauthAccounts = sqliteTable("oauth_accounts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  providerAccountId: text("provider_account_id").notNull(),
  email: text("email"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  oauthProviderIdx: uniqueIndex("oauth_provider_account_idx").on(table.provider, table.providerAccountId),
  oauthUserIdx: index("oauth_user_idx").on(table.userId),
}));

/** Keys for the extension and the desktop app (`X-Api-Key`). Stored hashed; the prefix is shown to identify one. */
export const apiKeys = sqliteTable("api_keys", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** First characters of the key, for telling keys apart in the list. */
  prefix: text("prefix").notNull(),
  keyHash: text("key_hash").notNull(),
  lastUsedAt: text("last_used_at"),
  revokedAt: text("revoked_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  apiKeysHashIdx: uniqueIndex("api_keys_hash_idx").on(table.keyHash),
  apiKeysUserIdx: index("api_keys_user_idx").on(table.userId),
}));

export type PageBlockRow = typeof pageBlocks.$inferSelect;
export type NewPageBlockRow = typeof pageBlocks.$inferInsert;

export type OcrLog = typeof ocrLogs.$inferSelect;
export type NewOcrLog = typeof ocrLogs.$inferInsert;

export type TranslateLog = typeof translateLogs.$inferSelect;
export type NewTranslateLog = typeof translateLogs.$inferInsert;

export type Series = typeof series.$inferSelect;
export type SeriesCharacter = typeof seriesCharacters.$inferSelect;
export type SeriesTerm = typeof seriesTerms.$inferSelect;
export type GlossaryTermRow = typeof glossaryTerms.$inferSelect;
export type NewSeries = typeof series.$inferInsert;
export type Review = typeof reviews.$inferSelect;
export type NewReview = typeof reviews.$inferInsert;

export type SeriesCover = typeof seriesCovers.$inferSelect;
export type NewSeriesCover = typeof seriesCovers.$inferInsert;
export type SeriesTag = typeof seriesTags.$inferSelect;

export type Volume = typeof volumes.$inferSelect;
export type NewVolume = typeof volumes.$inferInsert;

export type Chapter = typeof chapters.$inferSelect;
export type NewChapter = typeof chapters.$inferInsert;

export type PageTranslationJob = typeof pageTranslationJobs.$inferSelect;
export type NewPageTranslationJob = typeof pageTranslationJobs.$inferInsert;

export type PageTranslationLog = typeof pageTranslationLogs.$inferSelect;
export type NewPageTranslationLog = typeof pageTranslationLogs.$inferInsert;

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;

export type ApiKey = typeof apiKeys.$inferSelect;
export type NewApiKey = typeof apiKeys.$inferInsert;

export type TotpDevice = typeof totpDevices.$inferSelect;
export type RecoveryCode = typeof recoveryCodes.$inferSelect;
export type MfaChallenge = typeof mfaChallenges.$inferSelect;
export type Credential = typeof credentials.$inferSelect;
export type NewCredential = typeof credentials.$inferInsert;
export type OauthAccount = typeof oauthAccounts.$inferSelect;

export type ServerSetting = typeof serverSettings.$inferSelect;

export type Workspace = typeof workspaces.$inferSelect;
export type TextStyleRow = typeof textStyles.$inferSelect;
export type NewWorkspace = typeof workspaces.$inferInsert;

export type RegionScan = typeof regionScans.$inferSelect;
export type NewRegionScan = typeof regionScans.$inferInsert;
export type TranslationCacheRow = typeof translationCache.$inferSelect;

export type PageBubble = typeof pageBubbles.$inferSelect;
export type NewPageBubble = typeof pageBubbles.$inferInsert;
export type LineReport = typeof lineReports.$inferSelect;
export type NewLineReport = typeof lineReports.$inferInsert;
export type ReadingProgress = typeof readingProgress.$inferSelect;
export type ReadingHistoryEntry = typeof readingHistory.$inferSelect;
