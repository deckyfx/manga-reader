/**
 * The server's glossary (`/api/settings/glossary`): words and the English they are always given, for every series.
 * Mounted inside routeSettings. Reading and exporting are any contributor's; changing it is an admin's, in a browser
 * (plugins/auth/guard.ts, by method).
 *
 * GET    /api/settings/glossary?q=             the entries, by Japanese; `q` searches Japanese, English and note
 * POST   /api/settings/glossary                add one (409 when its Japanese is there already)
 * PUT    /api/settings/glossary/:id            change one
 * DELETE /api/settings/glossary/:id            remove one
 * GET    /api/settings/glossary/export?format= the whole glossary as CSV or as GalTransl / LinguaGacha JSON
 * POST   /api/settings/glossary/import         add a file's entries; `mode` says what becomes of a word already there
 */
import Elysia, { t } from "elysia";
import { ErrBody, requiredEnum } from "@/lib/schemas";
import { childLogger } from "@/lib/logger";
import { IdParam } from "@/plugins/read/index";
import {
  GLOSSARY_EN_MAX,
  GLOSSARY_FORMATS,
  GLOSSARY_JA_MAX,
  GLOSSARY_MAX_ENTRIES,
  GLOSSARY_NOTE_MAX,
  glossaryEntry,
  parseGlossary,
  writeGlossary,
} from "@/shared/glossary";
import { GlossaryStore, IMPORT_MODES } from "@/stores/glossary-store";

const log = childLogger("glossary");

/** What an entry may be sent as; {@link glossaryEntry} then tidies it and checks it is still something. */
const EntryBody = t.Object({
  ja: t.String({ minLength: 1, maxLength: GLOSSARY_JA_MAX }),
  en: t.String({ minLength: 1, maxLength: GLOSSARY_EN_MAX }),
  note: t.Optional(t.Nullable(t.String({ maxLength: GLOSSARY_NOTE_MAX }))),
});

const EntrySchema = t.Object({
  id: t.Integer(),
  ja: t.String(),
  en: t.String(),
  note: t.Nullable(t.String()),
  updated_at: t.String(),
});

const ListSchema = t.Object({
  entries: t.Array(EntrySchema),
  /** How many the glossary has in all, whatever the search. */
  total: t.Integer(),
  max: t.Integer(),
});

/** A file of up to the most entries the glossary holds, with room for long notes: some 2 MB. */
const MAX_IMPORT_CHARS = 2_000_000;

const duplicate = (ja: string) => ({ error: `「${ja}」 is in the glossary already; edit that entry instead` });

export const routeGlossary = new Elysia({ prefix: "/glossary" })
  .get(
    "/",
    ({ query }) => ({ entries: GlossaryStore.list(query.q), total: GlossaryStore.count(), max: GLOSSARY_MAX_ENTRIES }),
    { query: t.Object({ q: t.Optional(t.String({ maxLength: 200 })) }), response: { 200: ListSchema } },
  )
  .post(
    "/",
    ({ body, status }) => {
      const entry = glossaryEntry(body);
      if (typeof entry === "string") return status(422, { error: entry });
      if (GlossaryStore.count() >= GLOSSARY_MAX_ENTRIES) return status(422, { error: `The glossary holds ${GLOSSARY_MAX_ENTRIES} entries at most` });
      const added = GlossaryStore.add(entry);
      if (added === "duplicate" || added === "missing") return status(409, duplicate(entry.ja));
      return status(201, added.item);
    },
    { body: EntryBody, response: { 201: EntrySchema, 409: ErrBody, 422: ErrBody } },
  )
  .put(
    "/:id",
    ({ params, body, status }) => {
      const entry = glossaryEntry(body);
      if (typeof entry === "string") return status(422, { error: entry });
      const changed = GlossaryStore.update(params.id, entry);
      if (changed === "missing") return status(404, { error: "no such glossary entry" });
      if (changed === "duplicate") return status(409, duplicate(entry.ja));
      return changed.item;
    },
    { params: t.Object({ id: IdParam }), body: EntryBody, response: { 200: EntrySchema, 404: ErrBody, 409: ErrBody, 422: ErrBody } },
  )
  .delete(
    "/:id",
    ({ params, status }) => (GlossaryStore.remove(params.id) ? { deleted: true } : status(404, { error: "no such glossary entry" })),
    { params: t.Object({ id: IdParam }), response: { 200: t.Object({ deleted: t.Boolean() }), 404: ErrBody } },
  )
  .get(
    "/export",
    ({ query }) => {
      const format = query.format ?? "csv";
      const body = writeGlossary(format, GlossaryStore.list());
      return new Response(body, {
        headers: {
          "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="glossary.${format}"`,
        },
      });
    },
    { query: t.Object({ format: t.Optional(requiredEnum(GLOSSARY_FORMATS)) }) },
  )
  .post(
    "/import",
    ({ body, status }) => {
      const parsed = parseGlossary(body.format, body.text);
      if ("errors" in parsed) return status(422, { error: `Nothing was imported: ${parsed.errors.join("; ")}` });
      const result = GlossaryStore.import(parsed.entries, body.mode ?? "skip", GLOSSARY_MAX_ENTRIES);
      if ("over" in result) return status(422, { error: `Nothing was imported: the glossary would hold ${result.over} entries, more than ${GLOSSARY_MAX_ENTRIES}` });
      log.info(result, "Glossary imported");
      return result;
    },
    {
      body: t.Object({
        format: requiredEnum(GLOSSARY_FORMATS),
        text: t.String({ maxLength: MAX_IMPORT_CHARS }),
        /** What becomes of a word the glossary has already: kept as it is (the default), or given the file's English and note. */
        mode: t.Optional(requiredEnum(IMPORT_MODES)),
      }),
      response: { 200: t.Object({ added: t.Integer(), replaced: t.Integer(), skipped: t.Integer() }), 422: ErrBody },
    },
  );
