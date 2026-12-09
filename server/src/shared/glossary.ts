/**
 * The server's glossary as files: CSV, and the `[{"name", "message"}]` JSON that GalTransl and LinguaGacha read and
 * write. Browser-safe and free of the database, so the limits are the same in the editor and the routes, and the formats
 * can be tested on their own.
 *
 * In the JSON, `name` is the Japanese and `message` the English alone: those tools put `message` in for the word, so a
 * note there would end up in the translation. The note goes in a `note` key of its own, which they ignore, so a file
 * written here reads back whole and a file of theirs reads without one.
 */

/** The longest Japanese an entry may have: a word or a name, not a sentence. */
export const GLOSSARY_JA_MAX = 100;
export const GLOSSARY_EN_MAX = 200;
export const GLOSSARY_NOTE_MAX = 300;
/** The most entries the server keeps. Only those a page has go with it, so this is about the editor, not the model. */
export const GLOSSARY_MAX_ENTRIES = 5_000;

/**
 * The longest file an import takes: a full glossary at every field's limit, written by the format that grows most.
 * JSON writes a control character as `\uXXXX`, six characters for one, and each entry carries its keys and indents;
 * CSV at most doubles a field's quotes. So anything this server exports, and any file within the limits, is taken.
 */
export const GLOSSARY_IMPORT_MAX_CHARS = 64 + GLOSSARY_MAX_ENTRIES * (6 * (GLOSSARY_JA_MAX + GLOSSARY_EN_MAX + GLOSSARY_NOTE_MAX) + 64);

export const GLOSSARY_FORMATS = ["csv", "json"] as const;
export type GlossaryFormat = (typeof GLOSSARY_FORMATS)[number];

/** An entry as it is kept and sent. */
export interface GlossaryEntry {
  ja: string;
  en: string;
  note: string | null;
}

/** Spaces and line breaks inside a field say nothing; a field of nothing but them is empty. */
const tidy = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * An entry as it is kept, or why it can't be: both names there, every field within its length. The one place that
 * decides, for the editor's routes and an import alike.
 */
export function glossaryEntry(input: { ja: string; en: string; note?: string | null }): GlossaryEntry | string {
  const ja = tidy(input.ja);
  const en = tidy(input.en);
  const note = input.note ? tidy(input.note) || null : null;
  if (!ja) return "the Japanese is empty";
  if (!en) return "the English is empty";
  if (ja.length > GLOSSARY_JA_MAX) return `the Japanese is longer than ${GLOSSARY_JA_MAX} characters`;
  if (en.length > GLOSSARY_EN_MAX) return `the English is longer than ${GLOSSARY_EN_MAX} characters`;
  if (note && note.length > GLOSSARY_NOTE_MAX) return `the note is longer than ${GLOSSARY_NOTE_MAX} characters`;
  return { ja, en, note };
}

// ── CSV ──────────────────────────────────────────────────────────────────────

const CSV_HEADER = ["japanese", "english", "note"];

/** A field, quoted when it has to be (RFC 4180). */
const csvField = (value: string): string => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/** The entries as CSV with a header row: `japanese,english,note`, lines ending CRLF as spreadsheets write them. */
export function glossaryCsv(entries: readonly GlossaryEntry[]): string {
  const rows = [CSV_HEADER, ...entries.map((e) => [e.ja, e.en, e.note ?? ""])];
  return rows.map((row) => row.map(csvField).join(",")).join("\r\n") + "\r\n";
}

/**
 * The rows of a CSV text: quoted fields may hold commas, quotes and line breaks. A byte-order mark is dropped. Throws
 * when a quoted field is never closed: everything after its quote would otherwise be read as that one field.
 */
export function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  /** Where the open quoted field began, by line, for the error. */
  let openedOnLine = 0;
  let line = 1;
  const source = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (quoted) {
      if (c === "\n") line++;
      if (c !== '"') field += c;
      else if (source[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') {
      quoted = true;
      openedOnLine = line;
    }
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && source[i + 1] === "\n") i++;
      line++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (quoted) throw new Error(`the quote opened on line ${openedOnLine} is never closed`);
  if (field || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // A blank line is no entry
  return rows.filter((r) => r.some((cell) => cell.trim()));
}

/** What a file gave: the entries, in order, or what is wrong with it, row by row. */
export type ParsedGlossary = { entries: GlossaryEntry[] } | { errors: string[] };

/** Collects entries and the problems of the rows that aren't; the first few problems are enough to fix a file by. */
function collect(rows: { at: string; ja: unknown; en: unknown; note: unknown }[]): ParsedGlossary {
  const entries: GlossaryEntry[] = [];
  const errors: string[] = [];
  const seen = new Map<string, string>();
  for (const { at, ja, en, note } of rows) {
    if (typeof ja !== "string" || typeof en !== "string" || (note !== undefined && note !== null && typeof note !== "string")) {
      errors.push(`${at}: the Japanese and the English must be text`);
      continue;
    }
    const entry = glossaryEntry({ ja, en, note: note as string | null | undefined });
    if (typeof entry === "string") {
      errors.push(`${at}: ${entry}`);
      continue;
    }
    // Two renderings of one word: which one is meant is for whoever wrote the file to say
    const first = seen.get(entry.ja);
    if (first) {
      errors.push(`${at}: 「${entry.ja}」 is already on ${first}`);
      continue;
    }
    seen.set(entry.ja, at);
    entries.push(entry);
  }
  if (errors.length > 0) return { errors: errors.slice(0, 10).concat(errors.length > 10 ? [`and ${errors.length - 10} more`] : []) };
  if (entries.length > GLOSSARY_MAX_ENTRIES) return { errors: [`the file has ${entries.length} entries, more than the ${GLOSSARY_MAX_ENTRIES} a glossary may hold`] };
  return { entries };
}

/**
 * The entries of a CSV file: Japanese, English and an optional note, in that order. A first row whose first field is
 * "japanese" or "ja" (any case) is a header and is skipped.
 */
export function parseGlossaryCsv(text: string): ParsedGlossary {
  let rows: string[][];
  try {
    rows = csvRows(text);
  } catch (err) {
    return { errors: [err instanceof Error ? err.message : String(err)] };
  }
  const headed = rows.length > 0 && /^(japanese|ja)$/i.test(rows[0]![0]!.trim());
  return collect(rows.slice(headed ? 1 : 0).map((row, i) => ({ at: `row ${i + (headed ? 2 : 1)}`, ja: row[0] ?? "", en: row[1] ?? "", note: row[2] })));
}

// ── JSON (GalTransl, LinguaGacha) ────────────────────────────────────────────

/** The entries as `[{"name", "message"}]`, with `note` beside them when there is one. */
export function glossaryJson(entries: readonly GlossaryEntry[]): string {
  return JSON.stringify(entries.map((e) => ({ name: e.ja, message: e.en, ...(e.note ? { note: e.note } : {}) })), null, 2) + "\n";
}

/** The entries of a `[{"name", "message"}]` file; an optional `note` is read too, and other keys are ignored. */
export function parseGlossaryJson(text: string): ParsedGlossary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return { errors: ["the file is not JSON"] };
  }
  if (!Array.isArray(parsed)) return { errors: ['the file must be a list of {"name", "message"} objects'] };
  return collect(parsed.map((item, i) => {
    const at = `entry ${i + 1}`;
    if (!item || typeof item !== "object") return { at, ja: undefined, en: undefined, note: undefined };
    const { name, message, note } = item as Record<string, unknown>;
    return { at, ja: name, en: message, note };
  }));
}

export const parseGlossary = (format: GlossaryFormat, text: string): ParsedGlossary =>
  format === "csv" ? parseGlossaryCsv(text) : parseGlossaryJson(text);

export const writeGlossary = (format: GlossaryFormat, entries: readonly GlossaryEntry[]): string =>
  format === "csv" ? glossaryCsv(entries) : glossaryJson(entries);
