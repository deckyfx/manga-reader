/**
 * Library management API (`/manage/api`): everything that creates or changes the library. Reading stays in
 * `/read/api`, so this whole area can later be put behind a sign-in without touching the reader.
 *
 * POST   /manage/api/series                     create a series (title, synopsis, author, status, direction, tags)
 * POST   /manage/api/series/oneshot             a one-shot: a series tagged `oneshot` and its one chapter, "Oneshot", together
 * PUT    /manage/api/series/:id                 edit it; `tags` replaces the whole set
 * POST   /manage/api/series/:id/covers          add a cover image (multipart); the newest is what shows
 * PUT    /manage/api/series/:id/covers/:coverId/pin  show this one instead of the newest
 * DELETE /manage/api/series/:id/covers/pin      stop pinning, so the newest shows again
 * DELETE /manage/api/series/:id/covers/:coverId  remove one cover
 * DELETE /manage/api/series/:id                 delete a series with its volumes and chapters (pages → Inbox)
 * GET    /manage/api/series/:id/notes           what the translator is told about it: notes, character sheet, glossary
 * PUT    /manage/api/series/:id/notes           replace all three
 * POST   /manage/api/volumes                    add a volume to a series
 * PUT    /manage/api/volumes/:id                rename / renumber / reorder it
 * DELETE /manage/api/volumes/:id                delete it (its chapters stay in the series, unsorted)
 * POST   /manage/api/chapters                   add a chapter to a series (optionally inside a volume)
 * PUT    /manage/api/chapters/:id               rename / renumber / reorder / move between volumes
 * DELETE /manage/api/chapters/:id               delete it (its pages → Inbox)
 * POST   /manage/api/chapters/:id/pages         file images or ZIP / CBZ archives into a chapter (multipart)
 * POST   /manage/api/chapters/:id/pages/urls    download image addresses into a chapter, in the order given
 * POST   /manage/api/chapters/:id/pages/:pageId copy an Inbox draft into the chapter (or move it, keep_draft=false)
 * PUT    /manage/api/chapters/:id/pages/reorder set the chapter's reading order
 * GET    /manage/api/chapters/:id/export        the chapter as a ZIP of published images
 * POST   /manage/api/chapters/:id/run           translate what isn't finished, keeping edits (forced: every page from its original)
 * GET    /manage/api/chapters/:id/run           progress of that run
 * GET    /manage/api/chapters/:id/hand-edits    what a forced run would start over, and which of it holds edits made by hand
 * POST   /manage/api/chapters/:id/publish       publish every page of the chapter that has unpublished edits
 * POST   /manage/api/chapters/:id/to-studio     work on it in the Studio: a workspace of draft copies
 * POST   /manage/api/pages/:id/publish          publish one page, so readers get its current result
 * GET    /manage/api/publish-backfill           what the one-time publish pass would do, and when it ran (admin)
 * POST   /manage/api/publish-backfill           publish those, so the reader never falls back to a burn (admin)
 * PUT    /manage/api/reviews/:target/:id        rate a series or chapter, with optional words (any account)
 * DELETE /manage/api/reviews/:target/:id/:reviewId  remove your own review; an admin may remove anyone's
 * GET    /manage/api/scans                      region scans: your own, or everyone's for an admin
 * GET    /manage/api/scans/count                how many scans the list's filter matches, over all its pages
 * DELETE /manage/api/scans/:id                  delete one of your scans; an admin may delete anyone's (browser)
 * POST   /manage/api/scans/delete               delete these ids, or every scan the search matches (browser)
 * GET    /manage/api/settings                   server policy: registration, default role (admin)
 * PUT    /manage/api/settings                   change it (admin)
 * GET    /manage/api/sessions                   every signed-in session (admin)
 * DELETE /manage/api/sessions/:id               sign one out (admin)
 * GET    /manage/api/users                      the accounts on this server (admin)
 * POST   /manage/api/users                      add an account (admin)
 * PUT    /manage/api/users/:id                  change a role, suspend, rename or reset a password (admin)
 * DELETE /manage/api/users/:id                  delete an account, and its picture (admin)
 * DELETE /manage/api/users/:id/avatar           take somebody's picture down, for moderation (admin)
 * GET    /manage/api/purge/:kind/:id            what "Delete and purge" would remove: pages, chapters, volumes (admin)
 * DELETE /manage/api/purge/:kind/:id            remove a page, chapter, volume or series for good, with every page under it (admin)
 * GET    /manage/api/inbox                      pages not filed into a chapter yet
 * PUT    /manage/api/pages/:id                  move a page between chapters / the Inbox, rename, reorder
 * DELETE /manage/api/pages/:id                  take a page out of its chapter (back to the Inbox)
 */
import Elysia, { t } from "elysia";
import { childLogger } from "@/lib/logger";
import { ErrBody, optionalEnum, requiredEnum } from "@/lib/schemas";
import { MAX_SERIES_TAGS, MAX_TAG_LENGTH, withOneshotTag } from "@/shared/tags";
import { chapterRun, pagesToRun, startChapterRun } from "@/services/chapter-batch";
import { exportChapter } from "@/services/chapter-export";
import { importIntoChapter, type ImportSource } from "@/services/chapter-import";
import { importUrlsIntoChapter, MAX_URLS_PER_IMPORT, tidyUrls } from "@/services/url-import";
import { sendChapterToStudio } from "@/services/chapter-to-studio";
import { hasUnpublishedEdits } from "@/services/page-history";
import { publishWhenFit } from "@/services/draft-publish";
import { withPageLock } from "@/queue/page-queue";
import { CoverTooLargeError, deleteCover, saveCover } from "@/services/library-covers";
import { clearAvatar, discardAvatar, withAvatarLock } from "@/services/avatars";
import { displayNameValue } from "@/shared/account-rules";
import { CoverStore } from "@/stores/cover-store";
import { copyPageIntoChapter } from "@/services/page-copy";
import { ChapterStore, normaliseTags, SeriesStore, SERIES_STATUSES, VolumeStore } from "@/stores/library-store";
import { SeriesNotesStore } from "@/stores/series-notes-store";
import { holdsHandEdits } from "@/services/hand-edits";
import { SessionStore, UserStore } from "@/stores/user-store";
import { issuerToKeepNow, oidcUsable } from "@/services/oidc-settings";

/** Why the last admin who can sign in through the provider stays an admin while passwords are switched off. */
const LAST_LINKED_ADMIN = "passwords are switched off, and this is the last admin linked at the provider: nobody else could sign in to manage the server";
import { hashSecret, SESSION_COOKIE } from "@/services/auth";
import { hashPassword } from "@/services/auth";
import { MAX_SCAN_LOG_DAYS, REGISTRATION_ROLES, serverPolicy, updateServerPolicy } from "@/services/server-settings";
import { ReviewStore } from "@/stores/review-store";
import { ScanStore } from "@/stores/scan-store";
import { backfillPublishes, backfillRanAt, pagesBlockedFromPublish, pagesNeedingPublish } from "@/services/publish-backfill";
import { authContext, SessionSchema, toUser, UserSchema } from "@/plugins/auth/index";
import { REVIEW_TARGETS, USER_ROLES } from "@/db/schema";
import { purge, PURGE_KINDS, purgeScope } from "@/services/library-purge";
import { briefTooLong, CHARACTER_PRONOUNS, type SeriesNotes } from "@/shared/series-brief";
import { PageStore } from "@/stores/page-store";
import {
  chapterDetail,
  ChapterDetail,
  coverList,
  CoverSchema,
  IdParam,
  reviewPage,
  ReviewPage,
  PageIdParam,
  ReadPageSchema,
  READING_DIRECTIONS,
  seriesDetail,
  SeriesDetail,
  toPage,
} from "@/plugins/read/index";
import { requestedSfxLevel, SfxRequest } from "@/lib/sfx-request";

const log = childLogger("manage");

/** What the one chapter of a one-shot is called. */
export const ONESHOT_CHAPTER = "Oneshot";

const Title = t.String({ minLength: 1, maxLength: 200 });
const Tags = t.Array(t.String({ maxLength: MAX_TAG_LENGTH }), { maxItems: MAX_SERIES_TAGS });

/** A field of the character sheet or glossary: short, and absent or null when nobody filled it in. */
const NoteField = t.Optional(t.Nullable(t.String({ maxLength: 300 })));
const Name = t.String({ minLength: 1, maxLength: 100 });

/** What the translator is told about a series, as it is saved; the limits keep it to what a model reads with every page. */
const SeriesNotesSchema = t.Object({
  notes: t.String({ maxLength: 4000 }),
  characters: t.Array(
    t.Object({
      ja_name: Name,
      en_name: Name,
      pronoun: t.Optional(t.Nullable(requiredEnum(CHARACTER_PRONOUNS))),
      speech: NoteField,
      first_person: t.Optional(t.Nullable(t.String({ maxLength: 20 }))),
      calls_others: NoteField,
      note: NoteField,
    }),
    { maxItems: 100 },
  ),
  terms: t.Array(t.Object({ ja: Name, en: Name, note: NoteField }), { maxItems: 300 }),
});

/** The same, as it is read back: every field there, null where nobody filled it in. */
const SeriesNotesReply = t.Object({
  notes: t.String(),
  characters: t.Array(t.Object({
    ja_name: t.String(),
    en_name: t.String(),
    pronoun: t.Nullable(requiredEnum(CHARACTER_PRONOUNS)),
    speech: t.Nullable(t.String()),
    first_person: t.Nullable(t.String()),
    calls_others: t.Nullable(t.String()),
    note: t.Nullable(t.String()),
  })),
  terms: t.Array(t.Object({ ja: t.String(), en: t.String(), note: t.Nullable(t.String()) })),
});

/** Progress of a chapter batch run (in memory; a restart cancels it). */
const ServerPolicySchema = t.Object({
  registration_enabled: t.Boolean(),
  default_role: t.UnionEnum([...REGISTRATION_ROLES]),
  scan_log_days: t.Integer({ minimum: 0, maximum: MAX_SCAN_LOG_DAYS }),
});

/** One region scan, as the activity log shows it. */
const ScanSchema = t.Object({
  id: t.Integer(),
  user_id: t.Nullable(t.Integer()),
  username: t.String(),
  /** Whether it came through an API key (the extension, the desktop app) rather than a browser. */
  via_key: t.Boolean(),
  source_text: t.String(),
  translated_text: t.Nullable(t.String()),
  translate_engine: t.String(),
  elapsed_ms: t.Integer(),
  created_at: t.String(),
});

const ChapterRunSchema = t.Object({
  chapterId: t.Integer(),
  running: t.Boolean(),
  total: t.Integer(),
  done: t.Integer(),
  failed: t.Integer(),
  currentPageId: t.Nullable(t.String()),
  startedAt: t.String(),
  finishedAt: t.Nullable(t.String()),
  error: t.Nullable(t.String()),
  stopped: t.Boolean(),
});

export const managePlugin = new Elysia({ prefix: "/manage/api" })
  // For `principal`: the guard in plugins/auth/guard.ts is what enforces the roles, this is how the handlers see who it is
  .use(authContext)

  // ── Series ─────────────────────────────────────────────────────────────────

  .post(
    "/series",
    async ({ body, status }) => {
      const series = await SeriesStore.insert(
        {
          title: body.title,
          synopsis: body.synopsis ?? null,
          author: body.author ?? null,
          status: body.status ?? "ongoing",
          readingDirection: body.reading_direction ?? "rtl",
          adult: body.adult ?? false,
        },
        body.tags ?? [],
      );
      return (await seriesDetail(series.id)) ?? status(404, { error: "series not found" });
    },
    {
      body: t.Object({
        title: Title,
        synopsis: t.Optional(t.Nullable(t.String({ maxLength: 4000 }))),
        author: t.Optional(t.Nullable(t.String({ maxLength: 200 }))),
        status: optionalEnum(SERIES_STATUSES),
        reading_direction: optionalEnum(READING_DIRECTIONS),
        /** Hidden from readers who haven't asked for adult series. */
        adult: t.Optional(t.Boolean()),
        tags: t.Optional(Tags),
      }),
      response: { 200: SeriesDetail, 404: ErrBody },
    },
  )

  // A series and its one chapter in one transaction, for filing pages straight into it: the File dialog's "Create as
  // one-shot". The pages go in through the same route as any chapter's, so what becomes of them is the same
  .post(
    "/series/oneshot",
    async ({ body, status }) => {
      const tagged = withOneshotTag(normaliseTags(body.tags ?? []));
      const { series, chapterId } = SeriesStore.insertWithChapter(
        {
          title: body.title,
          synopsis: body.synopsis ?? null,
          author: body.author ?? null,
          // As the dialog's "Create series" makes it, so the one-shot ends as that path would with a chapter "Oneshot"
          status: "ongoing",
          readingDirection: body.reading_direction ?? "rtl",
          adult: body.adult ?? false,
        },
        tagged.tags,
        { title: ONESHOT_CHAPTER, number: "1" },
      );
      const detail = await seriesDetail(series.id);
      return detail ? { ...detail, chapter_id: chapterId, oneshot_tag: tagged.added } : status(404, { error: "series not found" });
    },
    {
      body: t.Object({
        title: Title,
        synopsis: t.Optional(t.Nullable(t.String({ maxLength: 4000 }))),
        author: t.Optional(t.Nullable(t.String({ maxLength: 200 }))),
        reading_direction: optionalEnum(READING_DIRECTIONS),
        adult: t.Optional(t.Boolean()),
        tags: t.Optional(Tags),
      }),
      response: {
        200: t.Composite([
          SeriesDetail,
          t.Object({
            chapter_id: t.Integer(),
            /** Whether `oneshot` was added to the tags, was there already, or found no room among the most a series may carry. */
            oneshot_tag: t.UnionEnum(["added", "present", "full"]),
          }),
        ]),
        404: ErrBody,
      },
    },
  )

  .put(
    "/series/:id",
    async ({ params, body, status }) => {
      const updated = await SeriesStore.update(
        params.id,
        {
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.synopsis !== undefined ? { synopsis: body.synopsis } : {}),
          ...(body.author !== undefined ? { author: body.author } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.reading_direction !== undefined ? { readingDirection: body.reading_direction } : {}),
          ...(body.adult !== undefined ? { adult: body.adult } : {}),
        },
        body.tags,
      );
      if (!updated) return status(404, { error: "series not found" });
      return (await seriesDetail(params.id)) ?? status(404, { error: "series not found" });
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({
        title: t.Optional(Title),
        synopsis: t.Optional(t.Nullable(t.String({ maxLength: 4000 }))),
        author: t.Optional(t.Nullable(t.String({ maxLength: 200 }))),
        status: optionalEnum(SERIES_STATUSES),
        reading_direction: optionalEnum(READING_DIRECTIONS),
        /** Hidden from readers who haven't asked for adult series. */
        adult: t.Optional(t.Boolean()),
        /** Replaces the series' whole tag set. */
        tags: t.Optional(Tags),
      }),
      response: { 200: SeriesDetail, 404: ErrBody },
    },
  )

  .post(
    "/series/:id/covers",
    async ({ params, body, status }) => {
      if (!(await SeriesStore.findById(params.id))) return status(404, { error: "series not found" });
      let name: string;
      try {
        name = await saveCover(params.id, new Uint8Array(await body.cover.arrayBuffer()));
      } catch (err) {
        if (err instanceof CoverTooLargeError) return status(422, { error: err.message });
        log.warn({ err, seriesId: params.id }, "Cover could not be stored");
        return status(422, { error: "cover image could not be read" });
      }
      // Newest is what a series shows unless one is pinned, so an upload becomes the cover without being told to
      await CoverStore.add({ seriesId: params.id, path: name, label: body.label?.trim() || null });
      return coverList(params.id);
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({ cover: t.File(), label: t.Optional(t.String({ maxLength: 80 })) }),
      response: { 200: t.Array(CoverSchema), 404: ErrBody, 422: ErrBody },
    },
  )

  .put(
    "/series/:id/covers/:coverId/pin",
    async ({ params, status }) => {
      if (!(await SeriesStore.findById(params.id))) return status(404, { error: "series not found" });
      if (!(await CoverStore.pin(params.id, params.coverId))) return status(404, { error: "no such cover" });
      return coverList(params.id);
    },
    { params: t.Object({ id: IdParam, coverId: IdParam }), response: { 200: t.Array(CoverSchema), 404: ErrBody } },
  )

  .delete(
    "/series/:id/covers/pin",
    async ({ params, status }) => {
      if (!(await SeriesStore.findById(params.id))) return status(404, { error: "series not found" });
      // Unpinned means "show the newest", which is the default a series starts with
      await CoverStore.pin(params.id, null);
      return coverList(params.id);
    },
    { params: t.Object({ id: IdParam }), response: { 200: t.Array(CoverSchema), 404: ErrBody } },
  )

  .delete(
    "/series/:id/covers/:coverId",
    async ({ params, status }) => {
      if (!(await SeriesStore.findById(params.id))) return status(404, { error: "series not found" });
      const removed = await CoverStore.remove(params.id, params.coverId);
      if (removed === null) return status(404, { error: "no such cover" });
      await deleteCover(removed);
      return coverList(params.id);
    },
    { params: t.Object({ id: IdParam, coverId: IdParam }), response: { 200: t.Array(CoverSchema), 404: ErrBody } },
  )

  .delete(
    "/series/:id",
    async ({ params, status }) => {
      const series = await SeriesStore.findById(params.id);
      if (!series) return status(404, { error: "series not found" });
      // The cover files and chapter ids are read before the rows go: deleting the series cascades them away
      const covers = await CoverStore.paths(params.id);
      const chapterIds = (await ChapterStore.listBySeries(params.id)).map((chapter) => chapter.id);
      // Volumes and chapters go with it; the pages keep their images and return to the Inbox
      await SeriesStore.delete(params.id);
      // Reviews point at a series or a chapter by id, with no foreign key to follow, so they are cleared by hand
      await ReviewStore.forgetTarget("series", params.id);
      for (const chapterId of chapterIds) await ReviewStore.forgetTarget("chapter", chapterId);
      for (const cover of covers) await deleteCover(cover);
      return { deleted: true };
    },
    { params: t.Object({ id: IdParam }), response: { 200: t.Object({ deleted: t.Boolean() }), 404: ErrBody } },
  )

  .get(
    "/series/:id/notes",
    async ({ params, status }) => {
      if (!(await SeriesStore.findById(params.id))) return status(404, { error: "series not found" });
      return SeriesNotesStore.read(params.id);
    },
    { params: t.Object({ id: IdParam }), response: { 200: SeriesNotesReply, 404: ErrBody } },
  )

  .post(
    "/series/:id/notes/entry",
    async ({ params, body, status }) => {
      if (!(await SeriesStore.findById(params.id))) return status(404, { error: "series not found" });
      const ja = body.ja.trim(), en = body.en.trim();
      // Blank once trimmed would be dropped by the notes, taking the entry it replaces with it
      if (!ja || !en) return status(422, { error: "give both the Japanese and the English" });
      const outcome = SeriesNotesStore.addEntry(params.id, { kind: body.kind, ja, en, note: body.note?.trim() || null }, body.replace ?? false);
      if (outcome.ok) return outcome.notes;
      if ("existing" in outcome) return status(409, { error: "that word is in the notes already", existing: outcome.existing });
      return status(422, { error: outcome.tooLong });
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({
        kind: t.UnionEnum(["term", "character"]),
        ja: Name,
        en: Name,
        note: NoteField,
        /** Put in place of the entry for the same Japanese; without it, one already there is answered with 409. */
        replace: t.Optional(t.Boolean()),
      }),
      response: { 200: SeriesNotesReply, 404: ErrBody, 409: t.Object({ error: t.String(), existing: t.String() }), 422: ErrBody },
    },
  )

  .put(
    "/series/:id/notes",
    async ({ params, body, status }) => {
      if (!(await SeriesStore.findById(params.id))) return status(404, { error: "series not found" });
      // Measured as it will be kept (normaliseNotes, in briefTokens as in the store): rows the store drops cost nothing
      const next: SeriesNotes = {
        notes: body.notes,
        characters: body.characters.map((c) => ({
          ja_name: c.ja_name,
          en_name: c.en_name,
          pronoun: c.pronoun ?? null,
          speech: c.speech ?? null,
          first_person: c.first_person ?? null,
          calls_others: c.calls_others ?? null,
          note: c.note ?? null,
        })),
        terms: body.terms.map((term) => ({ ja: term.ja, en: term.en, note: term.note ?? null })),
      };
      // Sent with every page of the series: more than this and no page of it would fit beside it
      const tooLong = briefTooLong(next);
      if (tooLong) return status(422, { error: tooLong });
      // Read by the language model from the next page it translates; pages translated already keep what they have
      SeriesNotesStore.replace(params.id, next);
      return SeriesNotesStore.read(params.id);
    },
    { params: t.Object({ id: IdParam }), body: SeriesNotesSchema, response: { 200: SeriesNotesReply, 404: ErrBody, 422: ErrBody } },
  )

  // ── Volumes ────────────────────────────────────────────────────────────────

  .post(
    "/volumes",
    async ({ body, status }) => {
      if (!(await SeriesStore.findById(body.series_id))) return status(404, { error: "series not found" });
      const volume = await VolumeStore.insert({
        seriesId: body.series_id,
        title: body.title,
        number: body.number ?? null,
        sortOrder: body.sort_order ?? (await VolumeStore.nextOrder(body.series_id)),
      });
      const detail = await seriesDetail(body.series_id);
      // As the chapter route answers: the whole series, plus which volume this request made, so the caller can put a
      // chapter straight into it (a volume of the same title made at the same moment would look no different)
      return detail ? { ...detail, volume_id: volume.id } : status(404, { error: "series not found" });
    },
    {
      body: t.Object({
        series_id: IdParam,
        title: Title,
        number: t.Optional(t.Nullable(t.String({ maxLength: 20 }))),
        sort_order: t.Optional(t.Integer({ minimum: 0 })),
      }),
      response: { 200: t.Composite([SeriesDetail, t.Object({ volume_id: t.Integer() })]), 404: ErrBody },
    },
  )

  .put(
    "/volumes/:id",
    async ({ params, body, status }) => {
      const volume = await VolumeStore.findById(params.id);
      if (!volume) return status(404, { error: "volume not found" });
      await VolumeStore.update(params.id, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.number !== undefined ? { number: body.number } : {}),
        ...(body.sort_order !== undefined ? { sortOrder: body.sort_order } : {}),
      });
      return (await seriesDetail(volume.seriesId)) ?? status(404, { error: "series not found" });
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({
        title: t.Optional(Title),
        number: t.Optional(t.Nullable(t.String({ maxLength: 20 }))),
        sort_order: t.Optional(t.Integer({ minimum: 0 })),
      }),
      response: { 200: SeriesDetail, 404: ErrBody },
    },
  )

  .delete(
    "/volumes/:id",
    async ({ params, status }) => {
      const volume = await VolumeStore.findById(params.id);
      if (!volume) return status(404, { error: "volume not found" });
      // Its chapters stay in the series, listed as unsorted
      await VolumeStore.delete(params.id);
      return (await seriesDetail(volume.seriesId)) ?? status(404, { error: "series not found" });
    },
    { params: t.Object({ id: IdParam }), response: { 200: SeriesDetail, 404: ErrBody } },
  )

  // ── Chapters ───────────────────────────────────────────────────────────────

  .post(
    "/chapters",
    async ({ body, status }) => {
      if (!(await SeriesStore.findById(body.series_id))) return status(404, { error: "series not found" });
      if (body.volume_id !== undefined && body.volume_id !== null) {
        const volume = await VolumeStore.findById(body.volume_id);
        if (!volume || volume.seriesId !== body.series_id) return status(404, { error: "volume not found in this series" });
      }
      const chapter = await ChapterStore.insert({
        seriesId: body.series_id,
        volumeId: body.volume_id ?? null,
        title: body.title,
        number: body.number ?? null,
        sortOrder: body.sort_order ?? (await ChapterStore.nextOrder(body.series_id)),
      });
      const detail = await seriesDetail(body.series_id);
      // The whole series, as every other edit answers, plus which chapter this request made — another made at the
      // same moment is in the list too, so the caller can't tell by looking
      return detail ? { ...detail, chapter_id: chapter.id } : status(404, { error: "series not found" });
    },
    {
      body: t.Object({
        series_id: IdParam,
        volume_id: t.Optional(t.Nullable(IdParam)),
        title: Title,
        number: t.Optional(t.Nullable(t.String({ maxLength: 20 }))),
        sort_order: t.Optional(t.Integer({ minimum: 0 })),
      }),
      response: { 200: t.Composite([SeriesDetail, t.Object({ chapter_id: t.Integer() })]), 404: ErrBody },
    },
  )

  .put(
    "/chapters/:id",
    async ({ params, body, status }) => {
      const chapter = await ChapterStore.findById(params.id);
      if (!chapter) return status(404, { error: "chapter not found" });
      if (body.volume_id !== undefined && body.volume_id !== null) {
        const volume = await VolumeStore.findById(body.volume_id);
        if (!volume || volume.seriesId !== chapter.seriesId) return status(404, { error: "volume not found in this series" });
      }
      await ChapterStore.update(params.id, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.number !== undefined ? { number: body.number } : {}),
        ...(body.sort_order !== undefined ? { sortOrder: body.sort_order } : {}),
        ...(body.volume_id !== undefined ? { volumeId: body.volume_id } : {}),
      });
      return (await seriesDetail(chapter.seriesId)) ?? status(404, { error: "series not found" });
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({
        title: t.Optional(Title),
        number: t.Optional(t.Nullable(t.String({ maxLength: 20 }))),
        sort_order: t.Optional(t.Integer({ minimum: 0 })),
        /** null takes the chapter out of its volume, keeping it in the series. */
        volume_id: t.Optional(t.Nullable(IdParam)),
      }),
      response: { 200: SeriesDetail, 404: ErrBody },
    },
  )

  .delete(
    "/chapters/:id",
    async ({ params, status }) => {
      const chapter = await ChapterStore.findById(params.id);
      if (!chapter) return status(404, { error: "chapter not found" });
      // The pages keep their images and return to the Inbox
      await ChapterStore.delete(params.id);
      // Nothing cascades a review away: it points at a chapter by id, with no foreign key to follow
      await ReviewStore.forgetTarget("chapter", params.id);
      return (await seriesDetail(chapter.seriesId)) ?? status(404, { error: "series not found" });
    },
    { params: t.Object({ id: IdParam }), response: { 200: SeriesDetail, 404: ErrBody } },
  )

  // ── Pages of a chapter ─────────────────────────────────────────────────────

  .post(
    "/chapters/:id/pages",
    async ({ params, body, status }) => {
      if (!(await ChapterStore.findById(params.id))) return status(404, { error: "chapter not found" });
      const uploads = Array.isArray(body.files) ? body.files : [body.files];
      const sources: ImportSource[] = [];
      for (const file of uploads) sources.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
      const report = await importIntoChapter(params.id, sources);
      const detail = await chapterDetail(params.id);
      if (!detail) return status(404, { error: "chapter not found" });
      return { ...detail, imported: report.pages.length, skipped: report.skipped };
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({ files: t.Files() }),
      response: {
        200: t.Composite([ChapterDetail, t.Object({ imported: t.Integer(), skipped: t.Array(t.Object({ name: t.String(), reason: t.String() })) })]),
        404: ErrBody,
      },
    },
  )

  .post(
    "/chapters/:id/pages/urls",
    async ({ params, body, status }) => {
      if (!(await ChapterStore.findById(params.id))) return status(404, { error: "chapter not found" });
      const urls = tidyUrls(body.urls);
      if (urls.length === 0) return status(422, { error: "give at least one image address" });
      const report = await importUrlsIntoChapter(params.id, urls);
      const detail = await chapterDetail(params.id);
      if (!detail) return status(404, { error: "chapter not found" });
      return { ...detail, imported: report.pages.length, skipped: report.skipped };
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({ urls: t.Array(t.String({ maxLength: 4096 }), { maxItems: MAX_URLS_PER_IMPORT }) }),
      response: {
        200: t.Composite([ChapterDetail, t.Object({
          imported: t.Integer(),
          /** `url` is the address that failed, so an offer to retry knows exactly which ones to send again. */
          skipped: t.Array(t.Object({ url: t.Nullable(t.String()), name: t.String(), reason: t.String() })),
        })]),
        404: ErrBody,
        422: ErrBody,
      },
    },
  )

  .post(
    "/chapters/:id/pages/:pageId",
    async ({ params, body, status }) => {
      if (!(await ChapterStore.findById(params.id))) return status(404, { error: "chapter not found" });
      const page = await PageStore.findById(params.pageId);
      if (!page) return status(404, { error: "page not found" });
      if (page.chapterId === params.id) return status(409, { error: "this page is already in this chapter" });
      if (page.status === "queued" || page.status === "running") return status(409, { error: "page is still being translated" });
      // Copying out of another chapter is fine; taking a page out of one is a move, and that has its own route
      if (page.chapterId !== null && body?.keep_draft === false) {
        return status(409, { error: "this page belongs to a chapter — move it with PUT /manage/api/pages/:id, or copy it" });
      }

      // A draft is copied by default, so the Studio keeps the original to work from; keep_draft=false moves it instead
      let filed: typeof page;
      if (body?.keep_draft === false) {
        await PageStore.filePage(params.pageId, { chapterId: params.id, sortOrder: (await PageStore.maxSortOrder(params.id)) + 1 });
        filed = (await PageStore.findById(params.pageId)) ?? page;
      } else {
        // Under the source's lock, which a pipeline run holds for its whole duration: the copy then reads one
        // settled state instead of a folder being rewritten around it
        const copied = await withPageLock(params.pageId, async () => {
          const fresh = await PageStore.findById(params.pageId);
          if (!fresh || fresh.status === "queued" || fresh.status === "running") return null;
          return copyPageIntoChapter(fresh, params.id, body?.name);
        });
        if (!copied) return status(409, { error: "page is still being translated" });
        filed = copied;
      }
      // A page that arrives already translated is published at once: readers only ever see published snapshots, and a
      // page nobody has read yet has nothing to protect from a publish
      // Read again: the copy or move just changed what it has and what it has published
      // A page whose render went stale after an edit arrives unpublished, as filing leaves one: publishing it would put
      // out an image the edit isn't in
      const arrived = await PageStore.findById(filed.id);
      if (arrived && hasUnpublishedEdits(arrived)) await publishWhenFit(arrived.id);
      return (await chapterDetail(params.id)) ?? status(404, { error: "chapter not found" });
    },
    {
      params: t.Object({ id: IdParam, pageId: PageIdParam }),
      body: t.Optional(t.Object({
        /** Default true: the page is copied and the draft stays where it is. False moves it, and only from the Inbox. */
        keep_draft: t.Optional(t.Boolean()),
        name: t.Optional(t.Nullable(t.String({ maxLength: 200 }))),
      })),
      response: { 200: ChapterDetail, 404: ErrBody, 409: ErrBody },
    },
  )

  .put(
    "/chapters/:id/pages/reorder",
    async ({ params, body, status }) => {
      if (!(await ChapterStore.findById(params.id))) return status(404, { error: "chapter not found" });
      const pages = await PageStore.listByChapter(params.id);
      const known = new Set(pages.map((page) => page.id));
      if (body.ids.length !== pages.length || body.ids.some((id) => !known.has(id))) {
        return status(422, { error: "the order must list every page of this chapter exactly once" });
      }
      if (new Set(body.ids).size !== body.ids.length) return status(422, { error: "the order repeats a page" });
      await PageStore.reorderChapter(params.id, body.ids);
      return (await chapterDetail(params.id)) ?? status(404, { error: "chapter not found" });
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({ ids: t.Array(PageIdParam, { maxItems: 2000 }) }),
      response: { 200: ChapterDetail, 404: ErrBody, 422: ErrBody },
    },
  )

  .get(
    "/chapters/:id/export",
    async ({ params, status }) => {
      const chapter = await ChapterStore.findById(params.id);
      if (!chapter) return status(404, { error: "chapter not found" });
      const { bytes, pages, missing } = await exportChapter(params.id);
      if (pages === 0) return status(409, { error: "this chapter has no page images to export" });
      if (missing > 0) log.warn({ chapterId: params.id, missing }, "Exported a chapter with missing page images");
      // Control characters would break (or let someone forge) the Content-Disposition header
      // eslint-disable-next-line no-control-regex -- control characters are what it strips, for the header above
      const name = chapter.title.replace(/[\\/:*?"<>|]+/g, "_").replace(/[\u0000-\u001f\u007f]/g, "").trim() || `chapter-${chapter.id}`;
      return new Response(bytes.buffer as ArrayBuffer, {
        headers: {
          "content-type": "application/zip",
          "content-disposition": `attachment; filename="${name}.zip"`,
          "content-length": String(bytes.byteLength),
        },
      });
    },
    { params: t.Object({ id: IdParam }) },
  )

  .post(
    "/chapters/:id/run",
    async ({ params, body, status }) => {
      if (!(await ChapterStore.findById(params.id))) return status(404, { error: "chapter not found" });
      const state = await startChapterRun(params.id, { force: body?.force ?? false, sfxLevel: requestedSfxLevel(body) });
      if (!state) return status(409, { error: "this chapter is already being translated" });
      return status(202, state);
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Optional(t.Object({ force: t.Optional(t.Boolean()), ...SfxRequest })),
      response: { 202: ChapterRunSchema, 404: ErrBody, 409: ErrBody },
    },
  )

  .get(
    "/chapters/:id/run",
    async ({ params, status }) => {
      if (!(await ChapterStore.findById(params.id))) return status(404, { error: "chapter not found" });
      const state = chapterRun(params.id);
      // No run yet: report what one would do now, so the button can show the count
      return state ?? { chapter_id: params.id, pending: (await pagesToRun(params.id, false)).length };
    },
    {
      params: t.Object({ id: IdParam }),
      response: { 200: t.Union([ChapterRunSchema, t.Object({ chapter_id: t.Integer(), pending: t.Integer() })]), 404: ErrBody },
    },
  )

  .get(
    "/chapters/:id/hand-edits",
    async ({ params, status }) => {
      if (!(await ChapterStore.findById(params.id))) return status(404, { error: "chapter not found" });
      const pages = await pagesToRun(params.id, true);
      const edited: string[] = [];
      for (const page of pages) if (await holdsHandEdits(page)) edited.push(page.id);
      return { pages: pages.length, edited };
    },
    {
      params: t.Object({ id: IdParam }),
      /** `edited`: the ids of those pages that starting over would cost somebody's work. */
      response: { 200: t.Object({ pages: t.Integer(), edited: t.Array(t.String()) }), 404: ErrBody },
    },
  )

  .post(
    "/chapters/:id/publish",
    async ({ params, status }) => {
      if (!(await ChapterStore.findById(params.id))) return status(404, { error: "chapter not found" });
      const pages = await PageStore.listByChapter(params.id);
      // Only pages holding work readers can't see yet; a page still in the pipeline is left for the next publish
      const pending = pages.filter((page) => page.status !== "queued" && page.status !== "running" && hasUnpublishedEdits(page));
      let published = 0;
      const skipped: { page_id: string; reason: string }[] = [];
      for (const page of pending) {
        // Each page checked again under its lock: one edited since its render is left out, with why
        const outcome = await publishWhenFit(page.id);
        if (outcome.ok) published++;
        else if (outcome.code === 409) skipped.push({ page_id: page.id, reason: outcome.error });
      }
      // Nothing went out and something was refused: that is the answer, not a chapter that looks published
      if (published === 0 && skipped.length > 0) return status(409, { error: skipped[0]!.reason });
      const detail = await chapterDetail(params.id);
      if (!detail) return status(404, { error: "chapter not found" });
      log.info({ chapterId: params.id, published, skipped: skipped.length }, "Published a chapter's edits");
      return { ...detail, published, skipped };
    },
    {
      params: t.Object({ id: IdParam }),
      response: {
        200: t.Composite([ChapterDetail, t.Object({
          published: t.Integer(),
          /** Pages with unpublished work that weren't fit to publish (a render gone stale), and why. */
          skipped: t.Array(t.Object({ page_id: t.String(), reason: t.String() })),
        })]),
        404: ErrBody,
        409: ErrBody,
      },
    },
  )

  .post(
    "/chapters/:id/to-studio",
    async ({ params, principal, status }) => {
      const chapter = await ChapterStore.findById(params.id);
      if (!chapter) return status(404, { error: "chapter not found" });
      // Drafts, not the chapter's own pages: readers keep the published chapter until a draft is published back
      const report = await sendChapterToStudio(chapter, principal?.user.id ?? null);
      return {
        workspace_id: report.workspace.id,
        name: report.workspace.name,
        copied: report.copied,
        existing: report.existing,
        skipped: report.skipped,
      };
    },
    {
      params: t.Object({ id: IdParam }),
      response: {
        200: t.Object({
          workspace_id: t.Integer(),
          name: t.String(),
          copied: t.Integer(),
          existing: t.Integer(),
          skipped: t.Array(t.Object({ pageId: t.String(), reason: t.String() })),
        }),
        404: ErrBody,
      },
    },
  )

  // ── Server policy (admin) ──────────────────────────────────────────────────

  .get(
    "/settings",
    async () => {
      const policy = await serverPolicy();
      return { registration_enabled: policy.registrationEnabled, default_role: policy.defaultRole, scan_log_days: policy.scanLogDays };
    },
    { response: { 200: ServerPolicySchema } },
  )

  .put(
    "/settings",
    async ({ body }) => {
      const policy = await updateServerPolicy({
        ...(body.registration_enabled !== undefined ? { registrationEnabled: body.registration_enabled } : {}),
        ...(body.default_role !== undefined ? { defaultRole: body.default_role } : {}),
        ...(body.scan_log_days !== undefined ? { scanLogDays: body.scan_log_days } : {}),
      });
      return { registration_enabled: policy.registrationEnabled, default_role: policy.defaultRole, scan_log_days: policy.scanLogDays };
    },
    {
      body: t.Object({
        registration_enabled: t.Optional(t.Boolean()),
        /** What a self-registered account starts as; an admin can still promote it afterwards. Never admin. */
        default_role: optionalEnum(REGISTRATION_ROLES),
        /** How many days of scan history to keep; 0 keeps them for ever. */
        scan_log_days: t.Optional(t.Integer({ minimum: 0, maximum: MAX_SCAN_LOG_DAYS })),
      }),
      response: { 200: ServerPolicySchema },
    },
  )

  // ── Sessions (admin) ───────────────────────────────────────────────────────

  .get(
    "/sessions",
    async ({ cookie }) => {
      const token = cookie[SESSION_COOKIE]?.value;
      const currentHash = typeof token === "string" && token ? hashSecret(token) : null;
      return (await SessionStore.listAll()).map(({ session, username }) => ({
        id: session.tokenHash,
        username,
        current: session.tokenHash === currentHash,
        user_agent: session.userAgent,
        last_seen_at: session.lastSeenAt,
        created_at: session.createdAt,
        expires_at: session.expiresAt,
      }));
    },
    { response: { 200: t.Array(t.Composite([SessionSchema, t.Object({ username: t.String() })])) } },
  )

  .delete(
    "/sessions/:id",
    async ({ params, status }) => {
      if (!(await SessionStore.find(params.id))) return status(404, { error: "no such session" });
      await SessionStore.delete(params.id);
      log.info({ session: params.id.slice(0, 8) }, "Session signed out by an admin");
      return { signed_out: true };
    },
    {
      params: t.Object({ id: t.String({ maxLength: 128 }) }),
      response: { 200: t.Object({ signed_out: t.Boolean() }), 404: ErrBody },
    },
  )

  // ── Accounts (admin; the guard's table is what enforces that) ──────────────

  .get("/users", async () => (await UserStore.list()).map(toUser), { response: { 200: t.Array(UserSchema) } })

  .post(
    "/users",
    async ({ body, status }) => {
      const name = displayNameValue(body.display_name ?? null);
      if (name.problem !== undefined) return status(422, { error: name.problem });
      if (await UserStore.findByUsername(body.username)) return status(409, { error: "that username is taken" });
      const user = await UserStore.insertIfFree({
        username: body.username,
        displayName: name.value,
        passwordHash: await hashPassword(body.password),
        role: body.role,
      });
      // Taken between the check above and here
      if (!user) return status(409, { error: "that username is taken" });
      log.info({ userId: user.id, role: user.role }, "Account created");
      return toUser(user);
    },
    {
      body: t.Object({
        username: t.String({ minLength: 2, maxLength: 40, pattern: "^[A-Za-z0-9._-]+$" }),
        password: t.String({ minLength: 8, maxLength: 200 }),
        role: t.UnionEnum([...USER_ROLES]),
        display_name: t.Optional(t.Nullable(t.String({ maxLength: 80 }))),
      }),
      response: { 200: UserSchema, 409: ErrBody, 422: ErrBody },
    },
  )

  .put(
    "/users/:id",
    async ({ params, body, principal, status }) => {
      const user = await UserStore.findById(params.id);
      if (!user) return status(404, { error: "user not found" });
      if (body.disabled === true && principal?.user.id === params.id) return status(409, { error: "you can't suspend yourself" });
      const name = body.display_name === undefined ? undefined : displayNameValue(body.display_name);
      if (name?.problem !== undefined) return status(422, { error: name.problem });

      // The last admin keeps the keys: counted and applied together, so two demotions can't pass each other
      const costsAdmin = (body.role !== undefined && body.role !== "admin") || body.disabled === true;
      // The provider's proof read first, so the transaction's check of who can still sign in answers at once
      await oidcUsable();
      const outcome = await UserStore.updateGuardingLastAdmin(params.id, {
        ...(body.role !== undefined ? { role: body.role } : {}),
        ...(name !== undefined ? { displayName: name.value } : {}),
        ...(body.password !== undefined ? { passwordHash: await hashPassword(body.password) } : {}),
        ...(body.disabled !== undefined ? { disabledAt: body.disabled ? new Date().toISOString() : null } : {}),
      }, costsAdmin, issuerToKeepNow);
      if (outcome === "missing") return status(404, { error: "user not found" });
      if (outcome === "last-admin") return status(409, { error: "this is the last admin" });
      if (outcome === "last-linked-admin") return status(409, { error: LAST_LINKED_ADMIN });
      // A new password, a lost role or a suspension all end the sessions that were running under the old terms
      if (body.password !== undefined || body.role !== undefined || body.disabled === true) await SessionStore.deleteForUser(params.id);
      const updated = await UserStore.findById(params.id);
      return updated ? toUser(updated) : status(404, { error: "user not found" });
    },
    {
      params: t.Object({ id: IdParam }),
      body: t.Object({
        role: optionalEnum(USER_ROLES),
        display_name: t.Optional(t.Nullable(t.String({ maxLength: 80 }))),
        password: t.Optional(t.String({ minLength: 8, maxLength: 200 })),
        disabled: t.Optional(t.Boolean()),
      }),
      response: { 200: UserSchema, 404: ErrBody, 409: ErrBody, 422: ErrBody },
    },
  )

  .delete(
    "/users/:id",
    async ({ params, principal, status }) => {
      if (principal?.user.id === params.id) return status(409, { error: "you can't delete your own account" });
      // Under the picture's lock, so an upload running beside it can't save a picture after the row has gone
      await oidcUsable();
      const result = await withAvatarLock(params.id, async () => {
        const outcome = await UserStore.deleteGuardingLastAdmin(params.id, issuerToKeepNow);
        // The row is gone, so nothing names the picture any more
        if (outcome.outcome === "deleted") await discardAvatar(outcome.avatar);
        return outcome;
      });
      if (result.outcome === "missing") return status(404, { error: "user not found" });
      if (result.outcome === "last-admin") return status(409, { error: "this is the last admin" });
      if (result.outcome === "last-linked-admin") return status(409, { error: LAST_LINKED_ADMIN });
      log.info({ userId: params.id }, "Account deleted");
      return { deleted: true };
    },
    { params: t.Object({ id: IdParam }), response: { 200: t.Object({ deleted: t.Boolean() }), 404: ErrBody, 409: ErrBody } },
  )

  // An admin can take a picture down (one that shouldn't be shown) but not put one up: an account's picture is its own
  .delete(
    "/users/:id/avatar",
    async ({ params, status }) => {
      if (!(await clearAvatar(params.id))) return status(404, { error: "user not found" });
      log.info({ userId: params.id }, "Account picture removed by an admin");
      const updated = await UserStore.findById(params.id);
      return updated ? toUser(updated) : status(404, { error: "user not found" });
    },
    { params: t.Object({ id: IdParam }), response: { 200: UserSchema, 404: ErrBody } },
  )

  // ── Pages ──────────────────────────────────────────────────────────────────

  .post(
    "/pages/:id/publish",
    async ({ params, status }) => {
      const page = await PageStore.findById(params.id);
      if (!page) return status(404, { error: "page not found" });
      // Refused at once rather than after waiting out the run's lock, when a run would hand it a result nobody asked
      // to publish; `publishWhenFit` asks again under the lock, for a run started since
      if (page.status === "queued" || page.status === "running") return status(409, { error: "page is still being translated" });
      const outcome = await publishWhenFit(params.id);
      if (!outcome.ok) return status(outcome.code, { error: outcome.error });
      const updated = await PageStore.findById(params.id);
      return updated ? toPage(updated) : status(404, { error: "page not found" });
    },
    { params: t.Object({ id: PageIdParam }), response: { 200: ReadPageSchema, 404: ErrBody, 409: ErrBody } },
  )

  .get("/inbox", async () => (await PageStore.listInbox()).map(toPage), { response: { 200: t.Array(ReadPageSchema) } })

  .put(
    "/pages/:id",
    // Under the page's lock, read again there: a purge holds it from reading its scope to deleting, and a page moved in
    // between would be purged from where it went, or left in the Inbox by a chapter purged from under it
    ({ params, body, status }) => withPageLock(params.id, async () => {
      const page = await PageStore.findById(params.id);
      if (!page) return status(404, { error: "page not found" });
      if (body.chapter_id !== undefined && body.chapter_id !== null && !(await ChapterStore.findById(body.chapter_id))) {
        return status(404, { error: "chapter not found" });
      }
      // Moving into a chapter appends it after the pages already there
      const sortOrder = body.sort_order
        ?? (body.chapter_id !== undefined && body.chapter_id !== null && body.chapter_id !== page.chapterId
          ? (await PageStore.maxSortOrder(body.chapter_id)) + 1
          : undefined);
      await PageStore.filePage(params.id, {
        ...(body.chapter_id !== undefined ? { chapterId: body.chapter_id } : {}),
        ...(sortOrder !== undefined ? { sortOrder } : {}),
        ...(body.name !== undefined ? { name: body.name } : {}),
      });
      const updated = await PageStore.findById(params.id);
      return updated ? toPage(updated) : status(404, { error: "page not found" });
    }),
    {
      params: t.Object({ id: PageIdParam }),
      body: t.Object({
        /** null returns the page to the Inbox. */
        chapter_id: t.Optional(t.Nullable(IdParam)),
        sort_order: t.Optional(t.Integer({ minimum: 0 })),
        name: t.Optional(t.Nullable(t.String({ maxLength: 200 }))),
      }),
      response: { 200: ReadPageSchema, 404: ErrBody },
    },
  )

  .delete(
    "/pages/:id",
    // Under the page's lock, as a move is
    ({ params, status }) => withPageLock(params.id, async () => {
      const page = await PageStore.findById(params.id);
      if (!page) return status(404, { error: "page not found" });
      // Only unfiles it: deleting the page and its images is the Studio's "Discard page"
      await PageStore.filePage(params.id, { chapterId: null, sortOrder: 0 });
      const updated = await PageStore.findById(params.id);
      return updated ? toPage(updated) : status(404, { error: "page not found" });
    }),
    { params: t.Object({ id: PageIdParam }), response: { 200: ReadPageSchema, 404: ErrBody } },
  )

  // ── Delete and purge (admin, in a browser) ─────────────────────────────────
  // The plain deletes above return pages to the Inbox; these remove them, and their folders, for good

  .get(
    "/purge/:kind/:id",
    async ({ params, status }) => {
      const scope = purgeScope(params.kind, params.id);
      if (!scope) return status(404, { error: `${params.kind} not found` });
      return {
        kind: scope.kind,
        name: scope.name,
        pages: scope.pageIds.length,
        chapters: scope.chapterIds.length,
        volumes: scope.volumeIds.length,
        blocked: scope.blocked,
        scope: scope.fingerprint,
      };
    },
    {
      params: t.Object({ kind: requiredEnum(PURGE_KINDS), id: t.String({ pattern: "^[A-Za-z0-9-]+$", maxLength: 64 }) }),
      response: {
        200: t.Object({
          kind: t.UnionEnum([...PURGE_KINDS]),
          name: t.String(),
          pages: t.Integer(),
          chapters: t.Integer(),
          volumes: t.Integer(),
          /** Why it can't be purged now (a page being translated, a run going), or null. */
          blocked: t.Nullable(t.String()),
          /** Names exactly what this shows: the DELETE sends it back, and is refused once the scope is any other. */
          scope: t.String(),
        }),
        404: ErrBody,
      },
    },
  )

  .delete(
    "/purge/:kind/:id",
    async ({ params, query, status }) => {
      const result = await purge(params.kind, params.id, query.scope);
      if (!result.ok) return status(result.code, { error: result.error });
      return { pages: result.pages, chapters: result.chapters, volumes: result.volumes, series: result.series, folders_left: result.foldersLeft };
    },
    {
      params: t.Object({ kind: requiredEnum(PURGE_KINDS), id: t.String({ pattern: "^[A-Za-z0-9-]+$", maxLength: 64 }) }),
      /** The `scope` of the preview that was confirmed: what is purged is what was shown, or nothing. */
      query: t.Object({ scope: t.String({ minLength: 1, maxLength: 64 }) }),
      response: {
        200: t.Object({
          pages: t.Integer(),
          chapters: t.Integer(),
          volumes: t.Integer(),
          series: t.Integer(),
          /** Folders that couldn't be removed now; they go at the next server start. */
          folders_left: t.Integer(),
        }),
        404: ErrBody,
        409: ErrBody,
      },
    },
  )

  // ── Reviews (any signed-in account, in a browser) ──────────────────────────

  .put(
    "/reviews/:target/:id",
    async ({ params, body, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to review" });
      const target = params.target;
      const exists = target === "series"
        ? await SeriesStore.findById(params.id)
        : await ChapterStore.findById(params.id);
      if (!exists) return status(404, { error: `${target} not found` });
      await ReviewStore.put({
        target,
        targetId: params.id,
        userId: principal.user.id,
        rating: body.rating,
        body: body.body?.trim() || null,
      });
      // A review points at its subject by id, with no foreign key to cascade, so a delete landing between the check
      // above and the write leaves a row attached to nothing. Asking again is cheaper than a lock, and the window is
      // the only way it can happen
      const stillThere = target === "series" ? await SeriesStore.findById(params.id) : await ChapterStore.findById(params.id);
      if (!stillThere) {
        await ReviewStore.forgetTarget(target, params.id);
        return status(404, { error: `${target} not found` });
      }
      return reviewPage(target, params.id, principal.user.id);
    },
    {
      params: t.Object({ target: t.UnionEnum([...REVIEW_TARGETS]), id: IdParam }),
      body: t.Object({
        rating: t.Integer({ minimum: 1, maximum: 5 }),
        body: t.Optional(t.Nullable(t.String({ maxLength: 4000 }))),
      }),
      response: { 200: ReviewPage, 401: ErrBody, 404: ErrBody },
    },
  )

  .delete(
    "/reviews/:target/:id/:reviewId",
    async ({ params, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to remove a review" });
      // Yours to remove; an admin may remove anyone's, which is what passing no user id means
      const admin = principal.user.role === "admin";
      const removed = await ReviewStore.remove({
        id: params.reviewId,
        target: params.target,
        targetId: params.id,
        ...(admin ? {} : { userId: principal.user.id }),
      });
      if (!removed) return status(404, { error: "no such review of yours, on this one" });
      return reviewPage(params.target, params.id, principal.user.id);
    },
    {
      params: t.Object({ target: t.UnionEnum([...REVIEW_TARGETS]), id: IdParam, reviewId: IdParam }),
      response: { 200: ReviewPage, 401: ErrBody, 404: ErrBody },
    },
  )

  // ── Publish backfill (admin) ───────────────────────────────────────────────

  .get(
    "/publish-backfill",
    async () => {
      const [pending, blocked, ranAt] = await Promise.all([pagesNeedingPublish(), pagesBlockedFromPublish(), backfillRanAt()]);
      return { pending: pending.length, blocked, ran_at: ranAt };
    },
    {
      response: {
        200: t.Object({
          pending: t.Integer(),
          /** Pages holding an unpublished burn that can't be published as they stand, and why. */
          blocked: t.Array(t.Object({ pageId: t.String(), reason: t.String() })),
          /** When the one-time pass ran on this server; null before it has. */
          ran_at: t.Nullable(t.String()),
        }),
      },
    },
  )

  .post(
    "/publish-backfill",
    async () => {
      const report = await backfillPublishes();
      return { published: report.published.length, failed: report.failed };
    },
    {
      response: {
        200: t.Object({
          published: t.Integer(),
          failed: t.Array(t.Object({ pageId: t.String(), error: t.String() })),
        }),
      },
    },
  )

  // ── Region scans (your own; everyone's for an admin) ───────────────────────

  .get(
    "/scans",
    async ({ query, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to read the scan log" });
      const admin = principal.user.role === "admin";
      // Anyone else is pinned to their own scans, whatever they ask for: the filter is the permission
      const userId = admin ? query.user : principal.user.id;
      const rows = await ScanStore.list({
        ...(userId !== undefined ? { userId } : {}),
        ...(query.q !== undefined ? { search: query.q } : {}),
        ...(query.before_id !== undefined ? { beforeId: query.before_id } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
      return rows.map((scan) => ({
        id: scan.id,
        user_id: scan.userId,
        username: scan.username,
        via_key: scan.apiKeyId !== null,
        source_text: scan.sourceText,
        translated_text: scan.translatedText,
        translate_engine: scan.translateEngine,
        elapsed_ms: scan.elapsedMs,
        created_at: scan.createdAt,
      }));
    },
    {
      query: t.Object({
        /** Admins only; anyone else always reads their own. */
        user: t.Optional(t.Integer({ minimum: 1 })),
        q: t.Optional(t.String({ maxLength: 200 })),
        /** Id of the last row of the previous page; the next page carries on below it. */
        before_id: t.Optional(t.Integer({ minimum: 1 })),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 200 })),
      }),
      response: { 200: t.Array(ScanSchema), 401: ErrBody },
    },
  )
  .get(
    "/scans/count",
    async ({ query, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to read the scan log" });
      const userId = principal.user.role === "admin" ? query.user : principal.user.id;
      return { count: await ScanStore.count({ ...(userId !== undefined ? { userId } : {}), ...(query.q ? { search: query.q } : {}) }) };
    },
    {
      query: t.Object({ user: t.Optional(t.Integer({ minimum: 1 })), q: t.Optional(t.String({ maxLength: 200 })) }),
      response: { 200: t.Object({ count: t.Integer() }), 401: ErrBody },
    },
  )
  .delete(
    "/scans/:id",
    async ({ params, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to delete a scan" });
      // Somebody else's scan is as not found to anyone but an admin: whether it exists is theirs too
      const admin = principal.user.role === "admin";
      const deleted = await ScanStore.delete({ ids: [params.id], ...(admin ? {} : { userId: principal.user.id }) });
      if (deleted === 0) return status(404, { error: "scan not found" });
      return { deleted };
    },
    { params: t.Object({ id: IdParam }), response: { 200: t.Object({ deleted: t.Integer() }), 401: ErrBody, 404: ErrBody } },
  )
  .post(
    "/scans/delete",
    async ({ body, principal, status }) => {
      if (!principal) return status(401, { error: "sign in to delete scans" });
      const admin = principal.user.role === "admin";
      // As the list: anyone else deletes among their own scans only, whatever they name; an admin may narrow to one account
      const userId = admin ? body.matching?.user : principal.user.id;
      if (body.ids === undefined && body.matching === undefined) return status(422, { error: "say which scans: ids, or matching" });
      if (body.ids !== undefined && body.matching !== undefined) return status(422, { error: "ids or matching, not both" });
      const deleted = await ScanStore.delete({
        ...(userId !== undefined ? { userId } : {}),
        ...(body.ids !== undefined ? { ids: body.ids } : {}),
        ...(body.matching?.q ? { search: body.matching.q } : {}),
      });
      return { deleted };
    },
    {
      body: t.Object({
        ids: t.Optional(t.Array(t.Integer({ minimum: 1 }), { maxItems: 1000 })),
        /** Every scan the list would show for this search (all of them with none): `matching: {}` is everything. */
        matching: t.Optional(t.Object({
          q: t.Optional(t.String({ maxLength: 200 })),
          /** Admins only, as in the list. */
          user: t.Optional(t.Integer({ minimum: 1 })),
        })),
      }),
      response: { 200: t.Object({ deleted: t.Integer() }), 401: ErrBody, 422: ErrBody },
    },
  );
